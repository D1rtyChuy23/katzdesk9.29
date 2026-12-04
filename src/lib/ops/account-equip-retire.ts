/**
 * Retired machines and duplicate serials (Chuy, 11/9, before the asset load).
 *
 * Remove on an account's Equipment tab used to delete the unit and its inspection history. It still takes the unit
 * off the account (account_equipment), so every reader of an account's machines is unchanged, but first the unit's
 * record and what was linked to it are copied to account_equipment_retired. Put back returns the unit, under its
 * own id, with the links whose install or PM still exists.
 */
import type { Sql } from "@/lib/db";
import { ofAccount, readsById, type ReadArea } from "@/lib/ops/read-by-id";
import { listedAccountSql } from "@/lib/ops/bill-account";

export type RetiredUnit = {
  id: number;
  unitId: number;
  customer: string;
  equipmentName: string;
  catalogModel: string;
  serial: string | null;
  partNumber: string | null;
  ownership: string | null;
  installDate: string | null;
  /** The day it was removed, in Houston's time (YYYY-MM-DD). */
  retiredAt: string;
  retiredName: string | null;
  /** How many inspection, PM and ticket records were kept with it. */
  records: number;
  /** "Moved from <account> to install WO-#### by <user> <date>" when it left by a move to an install (11/17). */
  movedNote: string | null;
  /** Why it was retired, when it says: "Merged into SN …" for a merge (11/19). */
  reason: string | null;
  /** The unit a merge kept, when it was merged. */
  mergedInto: number | null;
  mergedSerial: string | null;
  /** The machine it was (M1): its Machine page. */
  machineId?: number | null;
};

export type RetiredBy = { userId: string | null; name: string | null };

const LINK_KEYS = ["inspection_units", "inspection_items", "inspection_photos", "pm_links", "ticket_links"] as const;

/**
 * Copy a unit and its links to the retired table. $1 unit, $2 who (id), $3 who (name), $4 more to keep with it (a
 * merge's reason and the unit it went into). Run before the unit's links are taken off, so they are all in the copy.
 * Returns the retired row's id, or nothing when the unit isn't there.
 */
export function retireUnitSql(): string {
  return `insert into account_equipment_retired
            (unit_id, customer, customer_id, catalog_model, equipment_name, serial, serial_key, install_date, electrical, ownership, part_number, condition,
             machine_id, unit, links, retired_by, retired_name)
          -- The copy keeps the unit's account with its name (C6).
          select a.id, a.customer, ${listedAccountSql("a.customer_id", "a.customer")}, a.catalog_model, a.equipment_name, a.serial, a.serial_key, a.install_date, a.electrical, a.ownership, a.part_number, a.condition,
                 a.machine_id,
                 to_jsonb(a),
                 jsonb_build_object(
                   'inspection_units', coalesce((select jsonb_agg(to_jsonb(u)) from install_inspection_units u where u.equipment_id = a.id), '[]'::jsonb),
                   'inspection_items', coalesce((select jsonb_agg(to_jsonb(i)) from install_inspection_items i where i.equipment_id = a.id), '[]'::jsonb),
                   'inspection_photos', coalesce((select jsonb_agg(to_jsonb(p)) from install_inspection_photos p where p.equipment_id = a.id), '[]'::jsonb),
                   'pm_links', coalesce((select jsonb_agg(to_jsonb(l)) from pm_runbook_unit_links l where l.account_equipment_id = a.id), '[]'::jsonb),
                   'ticket_links', coalesce((select jsonb_agg(to_jsonb(t)) from ticket_units t where t.account_equipment_id = a.id), '[]'::jsonb),
                   'ticket_dismissals', coalesce((select jsonb_agg(to_jsonb(d)) from ticket_unit_dismissals d where d.account_equipment_id = a.id), '[]'::jsonb),
                   'machine_parts', coalesce((select jsonb_agg(m.id) from machine_parts m where m.account_equipment_id = a.id), '[]'::jsonb))
                   || coalesce($4::jsonb, '{}'::jsonb),
                 $2, $3
            from account_equipment a
           where a.id = $1
          returning id`;
}

/** Keep the unit's record before it leaves the account. */
export async function retireUnitRecord(
  sql: Sql,
  unitId: number,
  by?: RetiredBy | null,
  extra?: { reason?: string; mergedInto?: number; mergedSerial?: string | null } | null,
): Promise<number | null> {
  const keep = extra
    ? JSON.stringify({ reason: extra.reason ?? null, merged_into: extra.mergedInto ?? null, merged_serial: extra.mergedSerial ?? null })
    : null;
  const rows = await sql.query<{ id: number }>(retireUnitSql(), [unitId, by?.userId ?? null, by?.name ?? null, keep]);
  return rows[0] ? Number(rows[0].id) : null;
}

/** The removal didn't go through: the unit is still on the account, so it isn't retired. */
export async function dropRetiredRecord(sql: Sql, retiredId: number): Promise<void> {
  await sql.query("delete from account_equipment_retired where id = $1", [retiredId]);
}

/**
 * An account's retired machines, newest first. A unit that is on the account (again) isn't listed. With `customerId`
 * and the Accounts switch on (phase C5, Link Check), by the account's id (a copy whose id names no listed account by its
 * name); otherwise by the name in any capitals.
 */
export async function listRetiredUnits(sql: Sql, customer: string, customerId: number | null = null, area: ReadArea = "accounts"): Promise<RetiredUnit[]> {
  const name = customer.trim();
  const byId = customerId != null && (await readsById(sql, area));
  const rows = await sql.query<{
    id: number;
    unit_id: number;
    customer: string;
    equipment_name: string;
    catalog_model: string;
    serial: string | null;
    part_number: string | null;
    ownership: string | null;
    install_date: string | null;
    retired_at: string;
    retired_name: string | null;
    records: number;
    moved_note: string | null;
    reason: string | null;
    merged_into: string | null;
    merged_serial: string | null;
    machine_id: number | null;
  }>(
    `select r.id, r.unit_id, r.customer, r.equipment_name, r.catalog_model, r.serial, r.part_number, r.ownership, r.install_date,
            to_char(r.retired_at at time zone 'America/Chicago', 'YYYY-MM-DD') as retired_at, r.retired_name,
            r.links->>'moved_note' as moved_note, r.links->>'reason' as reason, r.links->>'merged_into' as merged_into,
            r.links->>'merged_serial' as merged_serial, r.machine_id,
            (${LINK_KEYS.map((k) => `jsonb_array_length(coalesce(r.links->'${k}', '[]'::jsonb))`).join(" + ")})::int as records
       from account_equipment_retired r
      where ${ofAccount({ name: "r.customer", id: "r.customer_id", match: "lower", byId, nameParam: "$1", idParam: "$2" })}
        and not exists (select 1 from account_equipment a where a.id = r.unit_id)
        -- A machine Return to barn took off (M5 part 2) is in the warehouse, not retired: not listed, no Put back.
        and r.off_kind is distinct from 'returned'
      order by r.retired_at desc, r.id desc`,
    byId ? [name, customerId] : [name],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    unitId: Number(r.unit_id),
    customer: r.customer,
    equipmentName: r.equipment_name,
    catalogModel: r.catalog_model,
    serial: r.serial,
    partNumber: r.part_number,
    ownership: r.ownership,
    installDate: r.install_date,
    retiredAt: r.retired_at,
    retiredName: r.retired_name,
    records: Number(r.records),
    movedNote: r.moved_note ?? null,
    reason: r.reason ?? null,
    mergedInto: r.merged_into ? Number(r.merged_into) : null,
    mergedSerial: r.merged_serial ?? null,
    machineId: r.machine_id == null ? null : Number(r.machine_id),
  }));
}

/**
 * Put a retired machine back, as one statement: the unit under its own id, then the inspection and PM links whose
 * install or PM still exists, and the PM parts lines logged for it, then the retired row is dropped. $1 the retired row, $2 the account's name now,
 * $3 its id.
 */
export function restoreUnitSql(): string {
  return `with r as (select * from account_equipment_retired where id = $1),
          unit as (
            insert into account_equipment
                   (id, customer, customer_id, catalog_model, equipment_name, serial, serial_key, install_date, electrical, ownership, part_number, condition,
                    machine_id, created_by_install, created_at, updated_at)
            select r.unit_id, $2, $3::int, r.catalog_model, r.equipment_name, r.serial, r.serial_key, r.install_date, r.electrical, r.ownership, r.part_number, r.condition,
                   -- The same machine it was (M1): kept on the retired row, or in its copy of the unit.
                   coalesce(r.machine_id, nullif(r.unit->>'machine_id', '')::int),
                   (select i.id from installs i where i.id = (r.unit->>'created_by_install')::int),
                   coalesce((r.unit->>'created_at')::timestamptz, now()), now()
              from r
             where not exists (select 1 from account_equipment a where a.id = r.unit_id)
            returning id
          ),
          units as (
            insert into install_inspection_units
            select x.* from r, jsonb_populate_recordset(null::install_inspection_units, r.links->'inspection_units') x
             where exists (select 1 from unit) and exists (select 1 from installs i where i.id = x.install_id)
            on conflict do nothing
          ),
          items as (
            insert into install_inspection_items
            select x.* from r, jsonb_populate_recordset(null::install_inspection_items, r.links->'inspection_items') x
             where exists (select 1 from unit) and exists (select 1 from installs i where i.id = x.install_id)
            on conflict do nothing
          ),
          photos as (
            insert into install_inspection_photos
            select x.* from r, jsonb_populate_recordset(null::install_inspection_photos, r.links->'inspection_photos') x
             where exists (select 1 from unit) and exists (select 1 from installs i where i.id = x.install_id)
            on conflict do nothing
          ),
          dismissed as (
            -- "Not this one" (11/22) still holds after Put back.
            insert into ticket_unit_dismissals
            select x.* from r, jsonb_populate_recordset(null::ticket_unit_dismissals, coalesce(r.links->'ticket_dismissals', '[]'::jsonb)) x
             where exists (select 1 from unit) and exists (select 1 from service_jobs j where j.id = x.job_id)
            on conflict do nothing
          ),
          tickets as (
            -- The tickets that named it (11/21), where the ticket is still there.
            insert into ticket_units
            select x.* from r, jsonb_populate_recordset(null::ticket_units, coalesce(r.links->'ticket_links', '[]'::jsonb)) x
             -- Only a ticket still on this account: one moved away while the unit was retired doesn't name it again.
             where exists (select 1 from unit) and exists (select 1 from service_jobs j where j.id = x.job_id and lower(btrim(j.customer)) = lower(btrim($2)))
            on conflict do nothing
          ),
          pms as (
            insert into pm_runbook_unit_links
            select x.* from r, jsonb_populate_recordset(null::pm_runbook_unit_links, r.links->'pm_links') x
             where exists (select 1 from unit) and exists (select 1 from pm_jobs p where p.id = x.pm_job_id)
            on conflict do nothing
          ),
          -- Parts logged on a PM for this machine (11/12): the delete set their link to null, so they point at it again.
          -- A line linked to another unit meanwhile keeps that one.
          parts as (
            update machine_parts m set account_equipment_id = (select id from unit)
              from r
             where exists (select 1 from unit) and m.account_equipment_id is null
               and m.id in (select v::int from jsonb_array_elements_text(coalesce(r.links->'machine_parts', '[]'::jsonb)) v)
          ),
          gone as (delete from account_equipment_retired where id = $1 and exists (select 1 from unit))
          select id from unit`;
}

/**
 * Put a retired machine back on its account. Refused when the account is no longer on the customer list, or the
 * serial is on another unit now.
 */
export async function restoreRetiredUnit(sql: Sql, retiredId: number): Promise<{ id: number }> {
  const r = (
    await sql.query<{ unit_id: number; customer: string; customer_id: number | null; serial: string | null; serial_key: string | null; off_kind: string | null }>(
      "select unit_id, customer, customer_id, serial, serial_key, off_kind from account_equipment_retired where id = $1",
      [retiredId],
    )
  )[0];
  if (!r) throw new Error("That machine isn't on the retired list.");
  if (r.off_kind === "returned") throw new Error("That machine went back to the warehouse. Assign it from the warehouse to put it on an account.");
  // Back on the account its id names while that's listed (C6), else the one its name finds in any capitals, as before.
  const account = (
    await sql.query<{ id: number; name: string }>(
      `select d.id, d.name from directory_customers d
        where d.archived = false and (d.id = $2::int or lower(d.name) = lower($1))
        order by (d.id = $2::int) desc nulls last, d.name_locked desc, d.id limit 1`,
      [r.customer, r.customer_id ?? null],
    )
  )[0];
  if (!account) throw new Error(`${r.customer} is no longer on the customer list.`);
  if (r.serial_key) {
    const on = (await sql.query<{ customer: string }>("select customer from account_equipment where serial_key = $1 and id <> $2 order by id limit 1", [r.serial_key, r.unit_id]))[0];
    if (on) throw new Error(`SN ${r.serial ?? r.serial_key} is on ${on.customer} now. Remove it there first, or leave this one retired.`);
  }
  const rows = await sql.query<{ id: number }>(restoreUnitSql(), [retiredId, account.name, Number(account.id)]);
  if (!rows[0]) throw new Error("That machine is already on the account.");
  return { id: Number(rows[0].id) };
}

export type DuplicateSerial = {
  serialKey: string;
  units: {
    id: number;
    customer: string;
    customerId: number | null;
    /** For Merge's rule and dialog on the list (11/23). */
    catalogModel: string;
    equipmentName: string;
    serial: string | null;
    installDate: string | null;
    locked: boolean;
    lockedBy: string | null;
    partNumber: string | null;
    condition: string | null;
    ownership: string | null;
  }[];
};

/** Serials that are on more than one account unit, with every unit that has each. Read only. */
export async function listDuplicateSerials(sql: Sql): Promise<DuplicateSerial[]> {
  const rows = await sql.query<{
    id: number;
    serial_key: string;
    customer: string;
    customer_id: number | null;
    catalog_model: string;
    equipment_name: string;
    locked_by: string | null;
    part_number: string | null;
    condition: string | null;
    ownership: string | null;
    serial: string | null;
    install_date: string | null;
    locked: boolean;
  }>(
    `select e.id, e.serial_key, e.customer, e.catalog_model, e.equipment_name, e.serial, e.install_date, e.locked_at is not null as locked,
            e.locked_by, e.part_number, e.condition, e.ownership,
            (select d.id from directory_customers d where lower(d.name) = lower(e.customer) and d.archived = false order by d.id limit 1) as customer_id
       from account_equipment e
      where coalesce(e.serial_key, '') <> ''
        and e.serial_key in (select serial_key from account_equipment where coalesce(serial_key, '') <> '' group by serial_key having count(*) > 1)
      order by e.serial_key, lower(e.customer), e.id`,
  );
  const out: DuplicateSerial[] = [];
  for (const r of rows) {
    const unit = {
      id: Number(r.id),
      customer: r.customer,
      customerId: r.customer_id == null ? null : Number(r.customer_id),
      catalogModel: r.catalog_model,
      equipmentName: r.equipment_name,
      serial: r.serial,
      installDate: r.install_date,
      locked: !!r.locked,
      lockedBy: r.locked_by ?? null,
      partNumber: r.part_number ?? null,
      condition: r.condition ?? null,
      ownership: r.ownership ?? null,
    };
    const last = out[out.length - 1];
    if (last && last.serialKey === r.serial_key) last.units.push(unit);
    else out.push({ serialKey: r.serial_key, units: [unit] });
  }
  return out;
}
