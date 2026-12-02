/**
 * Closing a year-end count, and the admin's view of it while it runs (Chuy, 12/1).
 *
 * - Close freezes every sheet (every write checks the count is open), freezes Lease / Loan, and records who and when.
 *   Reopen unfreezes it; the next close takes a new snapshot. Both go on the count's history (`activity`).
 * - Progress: each sheet's counted / lines and Done; each location's count span (first line counted to the last sheet
 *   Done, or the last line counted while a sheet isn't Done), flagged past 2 days, since each location is counted in
 *   one stretch with receiving and restocks held; line flags; "Bill these first"; "Needs an item"; "Can't place".
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { getSql, type Sql } from "@/lib/db";
import { canReviewNames, deskMiddleware } from "@/lib/ops/access";
import { locationKey } from "@/lib/ops/billing-rules";
import { CLOSED_MESSAGE } from "@/lib/ops/inventory";
import { actorName, loadSheetSummaries, type SheetSummary } from "@/lib/ops/inventory-api";
import { LEASE_SNAPSHOT_RECORD, leaseLoanFor, leaseLoanNow, leaseSnapshotJson, type LeaseLoan } from "@/lib/ops/inventory-lease";
import { loadModelItems, type ModelRow } from "@/lib/ops/inventory-models";
import { billTheseFirst, loadPulls, type BillFirstRow } from "@/lib/ops/inventory-pulls";
import { FLAGS, changedALot } from "@/lib/ops/inventory-totals";

/** A location counted over more than this many days is flagged (my call, 12/1). */
export const SPAN_FLAG_DAYS = 2;

export type LocationSpan = { location: string; first: string | null; last: string | null; days: number | null; flagged: boolean };
export type LineFlag = { sheetId: number; lineId: number; item: string; text: string };
export type Progress = {
  sheets: SheetSummary[];
  locationSpans: LocationSpan[];
  flags: LineFlag[];
  billTheseFirst: BillFirstRow[];
  /** "Part # · Description" for each part on Bill these first. */
  partLabels: Record<number, string>;
  needsItem: ModelRow[];
  cantPlace: LeaseLoan["cantPlace"];
  notSet: LeaseLoan["notSet"];
};

const ISO = (col: string) => `to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

async function requireAdmin(sql: Sql, userId: string, message: string) {
  if (!(await canReviewNames(sql, userId))) throw new Error(message);
}

async function countName(sql: Sql, countId: number): Promise<{ name: string; status: string }> {
  const c = (await sql.query<{ name: string; status: string }>("select name, status from inventory_counts where id = $1", [countId]))[0];
  if (!c) throw new Error("That count isn't there.");
  return c;
}

/** Closes the count (Admin): one statement closes it, replaces its Lease / Loan snapshot and writes its history. */
export async function closeCount(sql: Sql, userId: string, input: { countId: number }): Promise<void> {
  await requireAdmin(sql, userId, "Only an Admin can close the count.");
  const c = await countName(sql, input.countId);
  if (c.status !== "open") throw new Error(CLOSED_MESSAGE);
  const actor = await actorName(sql, userId);
  const snapshot = leaseSnapshotJson(await leaseLoanNow(sql));
  const [r] = await sql.query<{ n: number }>(
    `with closed as (
       update inventory_counts set status = 'closed', closed_at = now(), closed_by = $2, updated_at = now()
        where id = $1 and status = 'open' returning id, name
     ),
     gone as (delete from inventory_lease_snapshot where count_id in (select id from closed)),
     snap as (
       insert into inventory_lease_snapshot (count_id, billing_item_id, units, problem, account, model, serial, part_number)
       select c.id, r.billing_item_id, r.units, r.problem, r.account, r.model, r.serial, r.part_number
         from closed c, jsonb_to_recordset($3::jsonb) as ${LEASE_SNAPSHOT_RECORD}
     ),
     act as (
       insert into activity (entity_type, entity_id, actor_name, action, detail)
       select 'inventory_count', id, $2, 'closed', name from closed
     )
     select count(*)::int as n from closed`,
    [input.countId, actor, snapshot],
  );
  if (!r?.n) throw new Error(CLOSED_MESSAGE);
}

/** Reopens a closed count (Admin), only while no other count is open. */
export async function reopenCount(sql: Sql, userId: string, input: { countId: number }): Promise<void> {
  await requireAdmin(sql, userId, "Only an Admin can reopen the count.");
  const c = await countName(sql, input.countId);
  if (c.status === "open") throw new Error("This count is already open.");
  const other = async () =>
    (await sql.query<{ name: string }>("select name from inventory_counts where status = 'open' and id <> $1 limit 1", [input.countId]))[0]?.name;
  const refuse = (name: string) => new Error(`Another count is open: ${name}. Close it before reopening this one.`);
  const open = await other();
  if (open) throw refuse(open);
  const actor = await actorName(sql, userId);
  try {
    const [r] = await sql.query<{ n: number }>(
      `with up as (
         update inventory_counts set status = 'open', closed_at = null, closed_by = null, updated_at = now()
          where id = $1 and status = 'closed' returning id, name
       ),
       act as (
         insert into activity (entity_type, entity_id, actor_name, action, detail)
         select 'inventory_count', id, $2, 'reopened', name from up
       )
       select count(*)::int as n from up`,
      [input.countId, actor],
    );
    if (!r?.n) throw new Error("This count is already open.");
  } catch (e) {
    if (String((e as Error)?.message ?? e).includes("inventory_counts_one_open")) throw refuse((await other()) ?? "another count");
    throw e;
  }
}

/** Each location's count span, in the count's location order, then any other sheet location. */
export async function locationSpans(sql: Sql, countId: number): Promise<LocationSpan[]> {
  const c = (await sql.query<{ locations: unknown }>("select locations from inventory_counts where id = $1", [countId]))[0];
  const rows = await sql.query<{ location: string; first: string | null; last_count: string | null; all_done: boolean; last_done: string | null }>(
    `select s.location, ${ISO("min(l.counted_at)")} as first, ${ISO("max(l.counted_at)")} as last_count,
            bool_and(s.done_at is not null) as all_done, ${ISO("max(s.done_at)")} as last_done
       from inventory_sheets s
       left join inventory_lines l on l.sheet_id = s.id and l.counted_at is not null
      where s.count_id = $1
      group by s.location`,
    [countId],
  );
  const names = Array.isArray(c?.locations) ? c.locations.map(String) : [];
  for (const r of rows) if (!names.some((n) => locationKey(n) === locationKey(r.location))) names.push(r.location);
  return names.map((location) => {
    const mine = rows.filter((r) => locationKey(r.location) === locationKey(location));
    const first = mine.map((r) => r.first).filter(Boolean).sort()[0] ?? null;
    const allDone = mine.length > 0 && mine.every((r) => r.all_done);
    const last = first ? ((allDone ? mine.map((r) => r.last_done) : mine.map((r) => r.last_count)).filter(Boolean).sort().at(-1) ?? null) : null;
    const ms = first && last ? Date.parse(last) - Date.parse(first) : null;
    return {
      location,
      first,
      last,
      days: ms == null ? null : Math.round((ms / 86_400_000) * 10) / 10,
      flagged: ms != null && ms > SPAN_FLAG_DAYS * 86_400_000,
    };
  });
}

/** Lines the admin checks before closing: 100 or more, or a big move against the workbook's last number. */
async function lineFlags(sql: Sql, countId: number): Promise<LineFlag[]> {
  const rows = await sql.query<{ id: number; sheet_id: number; qty: number; workbook_qty: number | null; item: string | null }>(
    `select l.id, l.sheet_id, l.qty, l.workbook_qty,
            coalesce(nullif(concat_ws(' · ', nullif(btrim(b.sku), ''), nullif(btrim(b.description), '')), ''),
                     nullif(btrim(l.free_description), ''), nullif(btrim(l.machine_model), ''), nullif(btrim(l.found_model), '')) as item
       from inventory_lines l
       join inventory_sheets s on s.id = l.sheet_id
       left join billing_items b on b.id = l.billing_item_id
      where s.count_id = $1 and l.qty is not null and (l.qty >= 100 or l.workbook_qty is not null)
      order by s.sort, s.id, l.id`,
    [countId],
  );
  const out: LineFlag[] = [];
  for (const r of rows) {
    const base = { sheetId: Number(r.sheet_id), lineId: Number(r.id), item: r.item ?? "Item" };
    if (Number(r.qty) >= 100) out.push({ ...base, text: FLAGS.big });
    if (r.workbook_qty != null && changedALot(Number(r.qty), Number(r.workbook_qty))) out.push({ ...base, text: FLAGS.changed });
  }
  return out;
}

/** Machine models on this count with no item yet: their machines don't count toward any item until one is set. */
export async function needsItem(sql: Sql, countId: number): Promise<ModelRow[]> {
  const rows = await sql.query<{ model: string; machines: number }>(
    `select min(m.model) as model, count(*)::int as machines
       from (select btrim(coalesce(a.model, l.machine_model, l.found_model)) as model
               from inventory_lines l
               join inventory_sheets s on s.id = l.sheet_id
               left join assets a on a.id = l.asset_id
              where s.count_id = $1 and l.billing_item_id is null
                and (l.asset_id is not null or l.machine_model is not null or l.state = 'found')) m
      where coalesce(m.model, '') <> ''
        and not exists (select 1 from inventory_model_items mi where lower(btrim(mi.model)) = lower(m.model))
      group by lower(m.model)
      order by lower(min(m.model))`,
    [countId],
  );
  if (!rows.length) return [];
  const suggestions = new Map((await loadModelItems(sql)).map((m) => [m.model.trim().toLowerCase(), m.suggestion]));
  return rows.map((r) => ({ model: r.model, machines: Number(r.machines), itemId: null, itemLabel: null, suggestion: suggestions.get(r.model.toLowerCase()) ?? null }));
}

export async function loadProgress(sql: Sql, countId: number): Promise<Progress> {
  await countName(sql, countId);
  const [sheets, spans, flags, pulls, models, lease] = await Promise.all([
    loadSheetSummaries(sql, countId),
    locationSpans(sql, countId),
    lineFlags(sql, countId),
    loadPulls(sql, countId),
    needsItem(sql, countId),
    leaseLoanFor(sql, countId),
  ]);
  const bill = billTheseFirst(pulls);
  const ids = [...new Set(bill.flatMap((r) => r.parts.map((p) => p.partId)))];
  const partLabels: Record<number, string> = {};
  if (ids.length) {
    for (const p of await sql.query<{ id: number; sku: string; description: string | null }>("select id, sku, description from billing_items where id = any($1::int[])", [ids]))
      partLabels[Number(p.id)] = p.description ? `${p.sku} · ${p.description}` : p.sku;
  }
  return { sheets, locationSpans: spans, flags, billTheseFirst: bill, partLabels, needsItem: models, cantPlace: lease.cantPlace, notSet: lease.notSet };
}

export async function loadProgressFor(sql: Sql, userId: string, input: { countId: number }): Promise<Progress> {
  await requireAdmin(sql, userId, "Only an Admin can see the count's progress.");
  return loadProgress(sql, input.countId);
}

async function ready() {
  const { ensureSeeded } = await import("./seed.server");
  await ensureSeeded();
  return getSql();
}

const countInput = z.object({ countId: z.number().int().positive() });

export const getInventoryProgress = createServerFn({ method: "GET" })
  .middleware([deskMiddleware])
  .validator(countInput)
  .handler(async ({ data, context }) => loadProgressFor(await ready(), context.userId, data));

export const closeInventoryCount = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator(countInput)
  .handler(async ({ data, context }) => closeCount(await ready(), context.userId, data));

export const reopenInventoryCount = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator(countInput)
  .handler(async ({ data, context }) => reopenCount(await ready(), context.userId, data));
