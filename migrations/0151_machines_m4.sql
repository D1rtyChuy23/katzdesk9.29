-- One Record Per Machine, phase M4 (Chuy approved 12/2; docs/superpowers/specs/2026-12-02-machines-m4-design.md).
-- Every machine gets a stored status and a timeline of status events, kept up to date from the old tables:
--   * katz_machine_state(id) reads a machine's records and says where it is and in what state (one rule);
--   * deferred row triggers on account units, retired copies, warehouse records and rebuild machines refresh the
--     machines they touch, and write an event only when the status or place changes;
--   * the fill below sets every machine's state now, with no events (the timeline starts at publish).
-- Additive: new columns on machines, a new machine_events table, new functions and triggers. The triggers only write
-- machines and machine_events, and a failure in them is caught so it never blocks a save (Link Check shows a stale
-- status instead). Nothing about a save changes; M5 turns each move into one step.

set local lock_timeout = '15s';

alter table machines add column if not exists status text;
alter table machines add column if not exists state jsonb;
alter table machines add column if not exists status_at timestamptz;
create index if not exists machines_status_idx on machines (status);

create table if not exists machine_events (
  id           bigserial primary key,
  machine_id   integer not null references machines (id) on delete cascade,
  at           timestamptz not null default now(),
  -- received, placed, moved, put_back, pulled, returned, to_rebuild, from_rebuild, moved_in_warehouse, sold, retired,
  -- removed, gone, merged or changed (katz_machine_event_kind).
  kind         text not null,
  from_state   jsonb,
  to_state     jsonb not null,
  -- Who and what, as equipment history records them (katz.actor, katz.action; System when unset).
  actor        text not null,
  action       text,
  -- The record whose change wrote it.
  source_table text,
  source_id    integer
);
create index if not exists machine_events_machine_idx on machine_events (machine_id, at desc, id desc);

-- Where a machine is and in what state, from its records. First match wins:
--   1. an account unit (the newest by id, if old data has two): account, its customer; also_in_warehouse when an in-stock
--      warehouse record has the machine too;
--   2. a rebuild machine pulled and not yet stocked: rebuild;
--   3. a warehouse record (assigned first, then in place, then sold, then removed): job (assigned), account by its
--      warehouse record (sold_to on a record in place), sold, removed, or stock (site and pallet-level-line);
--   4. a retired copy whose unit isn't back: retired;
--   5. none (every record is gone). A machine merged into another: merged.
create or replace function katz_machine_state(mid integer) returns jsonb language plpgsql stable as $$
declare
  m record;
  u record;
  rb record;
  a record;
  r record;
  in_stock boolean;
begin
  select id, merged_into into m from machines where id = mid;
  if not found then return null; end if;
  if m.merged_into is not null then
    return jsonb_build_object('status', 'merged', 'merged_into', m.merged_into);
  end if;

  in_stock := exists (
    select 1 from assets x
     where x.machine_id = mid and x.status in ('ready', 'deployed') and coalesce(btrim(x.sold_to), '') = ''
       and coalesce(x.site, '') not in ('field', 'sold', 'account', 'removed')
  );

  select e.customer, e.customer_id into u
    from account_equipment e where e.machine_id = mid
   order by e.id desc limit 1;
  if found then
    return jsonb_strip_nulls(jsonb_build_object(
      'status', 'account', 'customer', nullif(btrim(u.customer), ''), 'customer_id', u.customer_id,
      'also_in_warehouse', case when in_stock then true end));
  end if;

  select rm.rebuild_id, b.title into rb
    from rebuild_machines rm left join rebuilds b on b.id = rm.rebuild_id
   where rm.machine_id = mid and rm.pulled_at is not null and rm.stocked_at is null
   order by rm.pulled_at desc, rm.id desc limit 1;
  if found then
    return jsonb_strip_nulls(jsonb_build_object('status', 'rebuild', 'rebuild_id', rb.rebuild_id, 'rebuild', nullif(btrim(rb.title), '')));
  end if;

  select x.status, x.site, x.pallet, x.level, x.line_no, x.sold_to, x.sold_to_id, x.install_id, x.job_id into a
    from assets x where x.machine_id = mid
   order by case
              when x.status = 'assigned' then 0
              when coalesce(x.status, '') not in ('sold', 'removed') and coalesce(x.site, '') not in ('sold', 'removed') then 1
              when x.status = 'sold' or x.site = 'sold' then 2
              else 3
            end,
            x.id desc
   limit 1;
  if found then
    if a.status = 'assigned' then
      return jsonb_strip_nulls(jsonb_build_object('status', 'job', 'install_id', a.install_id, 'job_id', a.job_id));
    end if;
    if a.status = 'sold' or a.site = 'sold' then
      return jsonb_strip_nulls(jsonb_build_object('status', 'sold', 'customer', nullif(btrim(a.sold_to), ''), 'customer_id', a.sold_to_id));
    end if;
    if a.status = 'removed' or a.site = 'removed' then
      return jsonb_build_object('status', 'removed');
    end if;
    if coalesce(btrim(a.sold_to), '') <> '' then
      return jsonb_strip_nulls(jsonb_build_object('status', 'account', 'customer', btrim(a.sold_to), 'customer_id', a.sold_to_id, 'by', 'warehouse'));
    end if;
    return jsonb_strip_nulls(jsonb_build_object(
      'status', 'stock', 'site', nullif(btrim(a.site), ''),
      'spot', nullif(concat_ws('-', nullif(btrim(a.pallet), ''), a.level::text, a.line_no::text), '')));
  end if;

  select x.customer, x.customer_id into r
    from account_equipment_retired x
   where x.machine_id = mid and not exists (select 1 from account_equipment e where e.id = x.unit_id)
   order by x.retired_at desc nulls last, x.id desc limit 1;
  if found then
    return jsonb_strip_nulls(jsonb_build_object('status', 'retired', 'customer', nullif(btrim(r.customer), ''), 'customer_id', r.customer_id));
  end if;

  return jsonb_build_object('status', 'none');
end $$;

-- Whether two states name the same account: by its id when both have one, else by name in any capitals (a record
-- linked or unlinked under the same name is the same account; a name not in the directory is another one). A customer
-- rename or merge changes the name or the id without moving anything: katz_machine_refresh tells it by its action.
create or replace function katz_machine_same_customer(f jsonb, t jsonb) returns boolean language sql immutable as $$
  select case
           when (f ? 'customer_id') and (t ? 'customer_id') then (f -> 'customer_id') = (t -> 'customer_id')
           else lower(btrim(coalesce(f ->> 'customer', ''))) = lower(btrim(coalesce(t ->> 'customer', '')))
         end
$$;

-- Whether two states put the machine in the same place: the same status and account, and the rest the same (a rebuild
-- by its id). Which record says so, the rebuild's title and also_in_warehouse aren't a place.
create or replace function katz_machine_same_place(f jsonb, t jsonb) returns boolean language plpgsql immutable as $$
declare
  fixed text[] := array['customer', 'customer_id', 'also_in_warehouse', 'by', 'rebuild'];
begin
  if f is null or t is null then return f is null and t is null; end if;
  if coalesce(f ->> 'status', '') <> coalesce(t ->> 'status', '') then return false; end if;
  if not katz_machine_same_customer(f, t) then return false; end if;
  return (f - fixed) = (t - fixed);
end $$;

-- The event a change of state is, or null when the status and place are the same.
create or replace function katz_machine_event_kind(f jsonb, t jsonb) returns text language plpgsql immutable as $$
declare
  fs text := f ->> 'status';
  ts text := t ->> 'status';
begin
  if katz_machine_same_place(f, t) then return null; end if;
  if fs is null then
    return case ts when 'stock' then 'received' when 'account' then 'placed' when 'job' then 'pulled' when 'rebuild' then 'to_rebuild' else 'changed' end;
  end if;
  if ts = 'account' then
    -- Put back only onto the account it was retired from; retired at A and added at B is two events until M5.
    return case when fs = 'account' then 'moved' when fs = 'retired' and katz_machine_same_customer(f, t) then 'put_back' else 'placed' end;
  end if;
  if ts = 'stock' then
    return case fs when 'stock' then 'moved_in_warehouse' when 'rebuild' then 'from_rebuild' when 'none' then 'received' else 'returned' end;
  end if;
  return case ts
    when 'job' then 'pulled' when 'rebuild' then 'to_rebuild' when 'sold' then 'sold' when 'retired' then 'retired'
    when 'removed' then 'removed' when 'none' then 'gone' when 'merged' then 'merged' else 'changed'
  end;
end $$;

-- Stores a machine's fresh state, and writes an event when its status or place changed. Never blocks the save that
-- called it: a failure is logged and the stored status stays as it was (Link Check counts it as different).
create or replace function katz_machine_refresh(mid integer, src_table text, src_id integer) returns void language plpgsql as $$
declare
  cur record;
  fresh jsonb;
  kind text;
begin
  if mid is null then return; end if;
  begin
    select id, state into cur from machines where id = mid for update;
    if not found then return; end if;
    fresh := katz_machine_state(mid);
    if fresh is null or fresh is not distinct from cur.state then return; end if;
    kind := katz_machine_event_kind(cur.state, fresh);
    -- A customer rename or merge (customer-identity.ts tags its writes 'rename') renames or relinks the account; the
    -- machine stays where it is.
    if kind is not null and current_setting('katz.action', true) = 'rename'
       and (cur.state ->> 'status') is not distinct from (fresh ->> 'status') then
      kind := null;
    end if;
    update machines
       set status = fresh ->> 'status',
           state = fresh,
           status_at = case when kind is not null then now() else status_at end
     where id = mid;
    if kind is not null then
      insert into machine_events (machine_id, kind, from_state, to_state, actor, action, source_table, source_id)
      values (mid, kind, cur.state, fresh, equipment_history_actor(), nullif(current_setting('katz.action', true), ''), src_table, src_id);
    end if;
  exception when others then
    raise warning 'katz_machine_refresh(%): %', mid, sqlerrm;
  end;
end $$;

-- The fill: every machine's state now, no events (status_at stays empty until its first status event).
with s as (select id, katz_machine_state(id) as st from machines)
update machines m set state = s.st, status = s.st ->> 'status' from s where s.id = m.id;

-- A row on one of the record tables changed: refresh the machine it had and the one it has now. On every update, then
-- only when one of the columns the trigger names changed: the record's machine usually changes in its own BEFORE
-- trigger (a serial edit), and an "update of" trigger doesn't see that (as 0147 says).
create or replace function katz_machine_status_follow() returns trigger language plpgsql as $$
declare
  o jsonb;
  n jsonb;
  changed boolean := false;
begin
  if tg_op = 'DELETE' then
    perform katz_machine_refresh(old.machine_id, tg_table_name, old.id);
    return null;
  end if;
  if tg_op = 'UPDATE' then
    o := to_jsonb(old);
    n := to_jsonb(new);
    for i in 0 .. tg_nargs - 1 loop
      if (o -> tg_argv[i]) is distinct from (n -> tg_argv[i]) then
        changed := true;
        exit;
      end if;
    end loop;
    if not changed then return null; end if;
    if old.machine_id is distinct from new.machine_id then
      perform katz_machine_refresh(old.machine_id, tg_table_name, old.id);
    end if;
  end if;
  perform katz_machine_refresh(new.machine_id, tg_table_name, new.id);
  return null;
end $$;

-- A machine merged into another (or taken back): both read again.
create or replace function katz_machine_status_merged() returns trigger language plpgsql as $$
begin
  perform katz_machine_refresh(new.id, 'machines', new.id);
  perform katz_machine_refresh(old.merged_into, 'machines', new.id);
  perform katz_machine_refresh(new.merged_into, 'machines', new.id);
  return null;
end $$;

drop trigger if exists account_equipment_machine_status on account_equipment;
create constraint trigger account_equipment_machine_status
  after insert or update or delete on account_equipment
  deferrable initially deferred for each row execute function katz_machine_status_follow('customer', 'customer_id', 'machine_id');

drop trigger if exists account_equipment_retired_machine_status on account_equipment_retired;
create constraint trigger account_equipment_retired_machine_status
  after insert or update or delete on account_equipment_retired
  deferrable initially deferred for each row execute function katz_machine_status_follow('machine_id', 'unit_id', 'customer', 'customer_id');

drop trigger if exists assets_machine_status on assets;
create constraint trigger assets_machine_status
  after insert or update or delete on assets
  deferrable initially deferred for each row execute function
  katz_machine_status_follow('status', 'site', 'pallet', 'level', 'line_no', 'sold_to', 'sold_to_id', 'install_id', 'job_id', 'machine_id');

drop trigger if exists rebuild_machines_machine_status on rebuild_machines;
create constraint trigger rebuild_machines_machine_status
  after insert or update or delete on rebuild_machines
  deferrable initially deferred for each row execute function katz_machine_status_follow('machine_id', 'rebuild_id', 'pulled_at', 'stocked_at');

drop trigger if exists machines_machine_status on machines;
create constraint trigger machines_machine_status
  after update of merged_into on machines
  deferrable initially deferred for each row execute function katz_machine_status_merged();

-- A rebuild's new title: the machines on it read it (no event; the title isn't a place).
create or replace function katz_machine_status_rebuild() returns trigger language plpgsql as $$
declare
  mid integer;
begin
  if new.title is not distinct from old.title then return null; end if;
  for mid in select distinct r.machine_id from rebuild_machines r where r.rebuild_id = new.id and r.machine_id is not null loop
    perform katz_machine_refresh(mid, 'rebuilds', new.id);
  end loop;
  return null;
end $$;

drop trigger if exists rebuilds_machine_status on rebuilds;
create constraint trigger rebuilds_machine_status
  after update of title on rebuilds
  deferrable initially deferred for each row execute function katz_machine_status_rebuild();
