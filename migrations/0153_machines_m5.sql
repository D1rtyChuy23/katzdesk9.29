-- One Record Per Machine, M5 part 1 (Chuy approved 12/3; docs/superpowers/specs/2026-12-03-machines-m5-warehouse-to-account-design.md).
-- M4's status rule (0151), read the M5 way:
--   * a machine pulled for an install reads "pulled" until the install is Installed, even though a pending install
--     already lists its unit on the account; marking it Installed places it, once;
--   * a retired copy beats a warehouse record that's at the same account only by its sold_to (retire doesn't touch
--     the record).
-- A deferred trigger on installs refreshes the machines an install touches when it's marked (or un-marked) Installed.
-- The fill re-reads every machine with no events. Additive: functions and a trigger; no save changes.

set local lock_timeout = '15s';

-- Where a machine is (0151's rule; M5 adds the pending-install check before the account unit, and the retired copy
-- over a stale at-account record).
create or replace function katz_machine_state(mid integer) returns jsonb language plpgsql stable as $$
declare
  m record;
  u record;
  rb record;
  a record;
  r record;
  p record;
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

  -- Pulled for an install that isn't Installed yet (M5): the install lists its unit on the account already, but the
  -- machine is on its way. Only when every account unit on the machine is one that install made.
  select x.install_id, x.job_id into p
    from assets x join installs i on i.id = x.install_id
   where x.machine_id = mid and x.status = 'assigned'
     and not (coalesce(i.complete, false) or coalesce(i.equip_status, '') = 'Installed')
   order by x.id desc limit 1;
  if found and not exists (
    select 1 from account_equipment e where e.machine_id = mid and e.created_by_install is distinct from p.install_id
  ) then
    return jsonb_strip_nulls(jsonb_build_object('status', 'job', 'install_id', p.install_id, 'job_id', p.job_id));
  end if;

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
      -- Retire doesn't touch the warehouse record (M5): a retired copy from the same account beats a record that's
      -- there only by its sold_to. A record sold on to another account since is the newer word.
      select x.customer, x.customer_id into r
        from account_equipment_retired x
       where x.machine_id = mid and not exists (select 1 from account_equipment e where e.id = x.unit_id)
       order by x.retired_at desc nulls last, x.id desc limit 1;
      if found and katz_machine_same_customer(
           jsonb_strip_nulls(jsonb_build_object('customer', btrim(r.customer), 'customer_id', r.customer_id)),
           jsonb_strip_nulls(jsonb_build_object('customer', btrim(a.sold_to), 'customer_id', a.sold_to_id))) then
        return jsonb_strip_nulls(jsonb_build_object('status', 'retired', 'customer', nullif(btrim(r.customer), ''), 'customer_id', r.customer_id));
      end if;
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

-- The fill, before the trigger below (its lock on installs is then held only at the very end): every machine whose state reads differently now, with no events and its status time as it was.
with s as (select id, katz_machine_state(id) as st from machines)
update machines m set state = s.st, status = s.st ->> 'status' from s where s.id = m.id and m.state is distinct from s.st;

-- An install marked (or un-marked) Installed: the machines it pulled and the units it made read again.
create or replace function katz_machine_status_install() returns trigger language plpgsql as $$
declare
  mid integer;
begin
  if old.complete is not distinct from new.complete and old.equip_status is not distinct from new.equip_status then
    return null;
  end if;
  for mid in
    select x.machine_id from assets x where x.install_id = new.id and x.status = 'assigned' and x.machine_id is not null
    union
    select e.machine_id from account_equipment e where e.created_by_install = new.id and e.machine_id is not null
  loop
    perform katz_machine_refresh(mid, 'installs', new.id);
  end loop;
  return null;
end $$;

drop trigger if exists installs_machine_status on installs;
create constraint trigger installs_machine_status
  after update of complete, equip_status on installs
  deferrable initially deferred for each row execute function katz_machine_status_install();
