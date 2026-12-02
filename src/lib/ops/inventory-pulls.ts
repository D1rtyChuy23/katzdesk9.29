/**
 * Open Pulls on a year-end count (Chuy, 12/1). A pull is a part on a bill whose record has no live NetSuite invoice
 * yet: NetSuite takes the part off when the bill posts, so until then it's off the shelf but still on NetSuite's books.
 * Reading only: nothing here writes.
 *
 * - Pulls are the KatzDesk uses Parts Usage reads (PART_USES_CTE, sources 1–3, with its de-duplication): a ticket's
 *   Charges, the approved invoice of a PM, install or rebuild, and parts logged on a PM's machines. Only `part` items;
 *   deals and equipment lines aren't pulls. A Service Dept. ticket with no bill is shop work, not a pull.
 * - A pull is one part on one record's bill (`bill_type`, `bill_id`): a ticket merged into an install as billed stays
 *   billed on its own invoice, apart from the install's own lines (review, 12/2).
 * - The pull day is the record's completed date, else its received date (a ticket's scheduled date isn't when the part
 *   left; spec): bill lines are rewritten on every save, so a line's own timestamp isn't when the part was used. Only
 *   pulls on or after the count's NetSuite start (`pull_start`) count.
 * - Billed: a ticket with a live NetSuite invoice (LIVE_INVOICE_SQL) or a QuickBooks history work order; a PM or install
 *   with a live `record_ns_invoices` row; a rebuild (refurb) once its invoice is on a Sales Order. Read now, because it's
 *   NetSuite's state when the admin enters the numbers that matters.
 * - Location: the location its latest live invoice bills from, else the tech's warehouse (`warehouseForTech`), else
 *   Houston — the rule Export Billing uses — spelled as the count spells it.
 * - Each pull is compared with the counted day of the line it most likely came from: the tech's vehicle sheet if it
 *   counted the part, else the location's parts room if it counted the part, else none ("uncounted", treated as before).
 */
import type { Sql } from "@/lib/db";
import { LIVE_INVOICE_SQL, locationKey, warehouseForTech } from "@/lib/ops/billing-rules";
import { HOUSTON } from "@/lib/ops/inventory";
import { BILLED_ON_INSTALL } from "@/lib/ops/merged-ticket";
import { PART_USES_CTE } from "@/lib/ops/part-usage-api";
import { sameTech } from "@/lib/ops/tech-match";
import { isServiceDeptAccount } from "@/lib/ops/warehouse-invoice";

type Query = Pick<Sql, "query">;

export type PullWhen = "before" | "after" | "same" | "uncounted";

export type Pull = {
  type: string;
  refId: number;
  label: string | null;
  customer: string | null;
  tech: string | null;
  location: string;
  partId: number;
  qty: number;
  pullDay: string | null;
  billed: boolean;
  sheetId: number | null;
  countedDay: string | null;
  when: PullWhen;
};

export type BillFirstRow = {
  type: string;
  refId: number;
  label: string | null;
  customer: string | null;
  tech: string | null;
  location: string;
  pullDay: string | null;
  parts: { partId: number; qty: number }[];
};

const RECORD_TYPES = ["pm", "install", "rebuild"];
const LIVE_STATUS = (col: string) => `lower(regexp_replace(${col}, '[^A-Za-z]+', '', 'g')) not in ('voided', 'void')`;

/** Where a pull bills from: its invoice's location, else the tech's warehouse, else Houston (Export Billing's rule). */
const billLocation = (r: { bill_location: string | null; tech: string | null }, locations: string[]): string =>
  countLocation(r.bill_location, locations) ?? countLocation(warehouseForTech(r.tech), locations) ?? HOUSTON;

/** The location a bill's own invoice names, spelled as the count spells it (an unknown one stays as written). */
function countLocation(raw: string | null, locations: string[]): string | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  return locations.find((l) => locationKey(l) === locationKey(s)) ?? s;
}

/**
 * For rows of `pl` (type, ref_id): the record's tech, whether NetSuite has billed it, and the location its latest live
 * invoice bills from. `$2` is RECORD_TYPES. QuickBooks history on a duplicate merged into a ticket bills the keeper
 * (review, 12/2).
 */
const RECORD_STATE_COLS = `
            coalesce(sj.technician, p.technician, ins.technician, r.owner) as tech,
            case
              when pl.type = 'pm' then exists (select 1 from record_ns_invoices x where x.pm_id = pl.ref_id and ${LIVE_STATUS("x.status")})
              when pl.type = 'install' then exists (select 1 from record_ns_invoices x where x.install_id = pl.ref_id and ${LIVE_STATUS("x.status")})
              when pl.type = 'rebuild' then rebuild_invoice_on_so(pl.ref_id)
              else ${LIVE_INVOICE_SQL("pl.ref_id")}
                or exists (select 1 from wo_history h where h.job_id = pl.ref_id
                              or h.job_id in (select d.id from service_jobs d where d.duplicate_of = pl.ref_id and d.id <> pl.ref_id))
            end as billed,
            case
              when pl.type in ('pm', 'install') then (
                select x.location from record_ns_invoices x
                 where (case when pl.type = 'pm' then x.pm_id else x.install_id end) = pl.ref_id
                   and ${LIVE_STATUS("x.status")} and btrim(coalesce(x.location, '')) <> ''
                 order by x.invoice_date desc nulls first, x.id desc limit 1)
              when pl.type = 'rebuild' then null
              else (
                select ti.location from ticket_invoices ti
                 where ti.job_id = pl.ref_id and ${LIVE_STATUS("ti.status")} and btrim(coalesce(ti.location, '')) <> ''
                 order by ti.invoice_date desc nulls first, ti.id desc limit 1)
            end as bill_location`;
const RECORD_STATE_JOINS = `
       left join service_jobs sj on pl.type <> all($2::text[]) and sj.id = pl.ref_id
       left join pm_jobs p on pl.type = 'pm' and p.id = pl.ref_id
       left join installs ins on pl.type = 'install' and ins.id = pl.ref_id
       left join rebuilds r on pl.type = 'rebuild' and r.id = pl.ref_id`;

export async function loadPulls(sql: Query, countId: number): Promise<Pull[]> {
  const c = (
    await sql.query<{ pull_start: string; locations: unknown }>("select pull_start::text as pull_start, locations from inventory_counts where id = $1", [countId])
  )[0];
  if (!c) throw new Error("That count isn't there.");
  const locations = Array.isArray(c.locations) ? c.locations.map((l) => String(l)) : [];
  const rows = await sql.query<{
    part_id: number;
    type: string;
    ref_id: number;
    used_on: string | null;
    customer: string | null;
    label: string | null;
    qty: number;
    tech: string | null;
    billed: boolean;
    bill_location: string | null;
  }>(
    `with ${PART_USES_CTE},
     bills as (
       select u.part_id, u.bill_type as type, u.bill_id as ref_id, max(u.used_on) as used_on, max(u.customer) as customer,
              max(u.label) as label, sum(u.qty) as qty
         from uses_best u
         join billing_items b on b.id = u.part_id
        where u.rank = u.best and u.source = 'desk' and u.bill_type is not null and u.bill_type <> 'deal' and b.kind = 'part'
        group by u.part_id, u.bill_type, u.bill_id
       having sum(u.qty) > 0
     ),
     pulls as (
       select bl.part_id, bl.type, bl.ref_id, coalesce(t.completed_at, t.received, bl.used_on) as used_on, bl.customer, bl.label, bl.qty
         from bills bl
         left join service_jobs t on bl.type <> all($2::text[]) and t.id = bl.ref_id
     )
     select pl.part_id, pl.type, pl.ref_id, pl.used_on::text as used_on, pl.customer, pl.label, pl.qty::float8 as qty,
            ${RECORD_STATE_COLS}
       from pulls pl
       ${RECORD_STATE_JOINS}
      where pl.used_on >= $1::date
      order by pl.used_on, pl.type, pl.ref_id, pl.part_id`,
    [c.pull_start, RECORD_TYPES],
  );

  // What each vehicle and parts-room sheet counted, and on which Chicago day. A blank line isn't a count.
  const lines = await sql.query<{ sheet_id: number; kind: string; location: string; tech: string | null; part_id: number; day: string }>(
    `select s.id as sheet_id, s.kind, s.location, s.tech, l.billing_item_id as part_id,
            ((l.counted_at at time zone 'America/Chicago')::date)::text as day
       from inventory_sheets s
       join inventory_lines l on l.sheet_id = s.id
      where s.count_id = $1 and s.kind in ('vehicle', 'parts')
        and l.billing_item_id is not null and l.asset_id is null and l.qty is not null and l.counted_at is not null
      order by s.sort, s.id`,
    [countId],
  );
  const vans: { sheetId: number; tech: string; days: Map<number, string> }[] = [];
  const rooms: { sheetId: number; location: string; days: Map<number, string> }[] = [];
  for (const l of lines) {
    const list = l.kind === "vehicle" ? vans : rooms;
    let s = list.find((x) => x.sheetId === Number(l.sheet_id));
    if (!s) {
      s = l.kind === "vehicle" ? { sheetId: Number(l.sheet_id), tech: l.tech ?? "", days: new Map() } : { sheetId: Number(l.sheet_id), location: l.location, days: new Map() };
      (list as (typeof s)[]).push(s);
    }
    s.days.set(Number(l.part_id), l.day);
  }

  const out: Pull[] = [];
  for (const r of rows) {
    const billed = !!r.billed;
    if (r.type !== "rebuild" && !billed && isServiceDeptAccount(r.customer)) continue;
    const partId = Number(r.part_id);
    const location = billLocation(r, locations);
    const van = r.tech ? vans.find((v) => sameTech(v.tech, r.tech) && v.days.has(partId)) : undefined;
    const room = van ? undefined : rooms.find((x) => locationKey(x.location) === locationKey(location) && x.days.has(partId));
    const sheet = van ?? room ?? null;
    const countedDay = sheet?.days.get(partId) ?? null;
    const pullDay = r.used_on ? String(r.used_on).slice(0, 10) : null;
    const when: PullWhen = !countedDay || !pullDay ? "uncounted" : pullDay < countedDay ? "before" : pullDay > countedDay ? "after" : "same";
    out.push({
      type: r.type,
      refId: Number(r.ref_id),
      label: r.label,
      customer: r.customer,
      tech: r.tech,
      location,
      partId,
      qty: Math.round(Number(r.qty) * 100) / 100,
      pullDay,
      billed,
      sheetId: sheet?.sheetId ?? null,
      countedDay,
      when,
    });
  }
  return out;
}

/** A part line on a bill that names no KatzDesk part: listed on the export, never in any total (spec). */
export type UnmatchedPull = {
  type: string;
  refId: number;
  label: string | null;
  customer: string | null;
  tech: string | null;
  location: string;
  /** The line's item as written. */
  item: string;
  qty: number;
  pullDay: string | null;
  billed: boolean;
};

/**
 * Part lines on the same bills Open Pulls reads (a ticket's Charges; an approved PM, install or rebuild invoice) whose
 * item names no KatzDesk part, since the count's NetSuite start. Read the way loadPulls reads its pulls; not totalled.
 */
export async function loadUnmatchedPulls(sql: Query, countId: number): Promise<UnmatchedPull[]> {
  const c = (
    await sql.query<{ pull_start: string; locations: unknown }>("select pull_start::text as pull_start, locations from inventory_counts where id = $1", [countId])
  )[0];
  if (!c) throw new Error("That count isn't there.");
  const locations = Array.isArray(c.locations) ? c.locations.map((l) => String(l)) : [];
  const rows = await sql.query<{
    type: string;
    ref_id: number;
    used_on: string | null;
    customer: string | null;
    label: string | null;
    item: string;
    qty: number;
    tech: string | null;
    billed: boolean;
    bill_location: string | null;
  }>(
    `with ${PART_USES_CTE},
     loose as (
       -- Dated like a pull: completed, else received, else (no received date) scheduled.
       select j.kind as type, j.id as ref_id, coalesce(j.completed_at, j.received, j.scheduled) as used_on, j.customer,
              nullif(concat_ws(' · ', nullif(btrim(j.call_id), ''), nullif(btrim(j.wo), '')), '') as label,
              btrim(c.item) as item, c.qty::numeric as qty
         from ticket_charges c
         join service_jobs j on j.id = c.job_id
        where c.kind = 'part' and btrim(coalesce(c.item, '')) <> '' and j.status <> 'Cancelled'
          and (j.duplicate_of is null or ${BILLED_ON_INSTALL("j.id")} is not null)
          and not exists (select 1 from part_keys pk where pk.k = lower(btrim(c.item)))
       union all
       select i.entity_type, i.entity_id,
              coalesce(p.completed_at, ins.completed_at, ins.install_date, r.actual_complete, (i.approved_at at time zone 'America/Chicago')::date),
              i.customer, coalesce(nullif(btrim(p.wo), ''), nullif(btrim(ins.wo), ''), nullif(btrim(r.title), '')),
              btrim(l.item), l.qty::numeric
         from invoice_lines l
         join invoices i on i.id = l.invoice_id
         left join pm_jobs p on i.entity_type = 'pm' and p.id = i.entity_id
         left join installs ins on i.entity_type = 'install' and ins.id = i.entity_id
         left join rebuilds r on i.entity_type = 'rebuild' and r.id = i.entity_id
        where i.approved_at is not null and i.entity_type = any($2::text[]) and l.kind = 'part' and btrim(coalesce(l.item, '')) <> ''
          and coalesce(p.status, '') <> 'Cancelled' and not coalesce(ins.archived, false) and not coalesce(r.archived, false)
          and not exists (select 1 from part_keys pk where pk.k = lower(btrim(l.item)))
     ),
     pl as (
       select type, ref_id, max(used_on) as used_on, max(customer) as customer, max(label) as label, item, sum(qty) as qty
         from loose group by type, ref_id, item having sum(qty) > 0
     )
     select pl.type, pl.ref_id, pl.used_on::text as used_on, pl.customer, pl.label, pl.item, pl.qty::float8 as qty,
            ${RECORD_STATE_COLS}
       from pl
       ${RECORD_STATE_JOINS}
      where pl.used_on >= $1::date
      order by pl.used_on, pl.type, pl.ref_id, pl.item`,
    [c.pull_start, RECORD_TYPES],
  );
  const out: UnmatchedPull[] = [];
  for (const r of rows) {
    const billed = !!r.billed;
    if (r.type !== "rebuild" && !billed && isServiceDeptAccount(r.customer)) continue;
    out.push({
      type: r.type,
      refId: Number(r.ref_id),
      label: r.label,
      customer: r.customer,
      tech: r.tech,
      location: billLocation(r, locations),
      item: r.item,
      qty: Math.round(Number(r.qty) * 100) / 100,
      pullDay: r.used_on ? String(r.used_on).slice(0, 10) : null,
      billed,
    });
  }
  return out;
}

/** The records with unbilled pulls, oldest first (a record with no day last), with their parts. */
export function billTheseFirst(pulls: Pull[]): BillFirstRow[] {
  const byRecord = new Map<string, BillFirstRow>();
  for (const p of pulls) {
    if (p.billed) continue;
    const key = `${p.type}:${p.refId}`;
    let row = byRecord.get(key);
    if (!row) {
      row = { type: p.type, refId: p.refId, label: p.label, customer: p.customer, tech: p.tech, location: p.location, pullDay: p.pullDay, parts: [] };
      byRecord.set(key, row);
    }
    if (p.pullDay && (!row.pullDay || p.pullDay < row.pullDay)) row.pullDay = p.pullDay;
    const part = row.parts.find((x) => x.partId === p.partId);
    if (part) part.qty += p.qty;
    else row.parts.push({ partId: p.partId, qty: p.qty });
  }
  return [...byRecord.values()].sort((a, b) => {
    if (a.pullDay !== b.pullDay) return !a.pullDay ? 1 : !b.pullDay ? -1 : a.pullDay < b.pullDay ? -1 : 1;
    return a.type.localeCompare(b.type) || a.refId - b.refId;
  });
}
