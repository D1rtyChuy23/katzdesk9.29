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
import { CLOSED_MESSAGE, machineStockClass, type SheetKind, type StockClass } from "@/lib/ops/inventory";
import { actorName, loadSheetSummaries, type SheetSummary } from "@/lib/ops/inventory-api";
import { LEASE_SNAPSHOT_RECORD, leaseLoanFor, leaseLoanNow, leaseSnapshotJson, type LeaseLoan } from "@/lib/ops/inventory-lease";
import { loadModelItems, modelItemFor, type ModelRow } from "@/lib/ops/inventory-models";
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

/** One line on the count with what it counts toward: its item, or a machine's model's item, and its stock class. */
export type CountLine = {
  id: number;
  sheetId: number;
  sheetName: string;
  location: string;
  sheetKind: SheetKind;
  billingItemId: number | null;
  assetId: number | null;
  qty: number | null;
  state: string | null;
  recordQty: number | null;
  workbookQty: number | null;
  freeDescription: string | null;
  freePartNumber: string | null;
  foundModel: string | null;
  foundSerial: string | null;
  foundSpot: string | null;
  foundNote: string | null;
  countedBy: string | null;
  countedAt: string | null;
  /** A listed, carried-over or found machine (not an item line). */
  machine: boolean;
  model: string | null;
  serial: string | null;
  spot: string;
  /** What it counts toward: the line's item, or for a machine its model's item (null: "Needs an item"). */
  itemId: number | null;
  stockClass: StockClass | null;
};

const trimmed = (v: unknown) => String(v ?? "").trim();

/**
 * Every line on the count. A machine counts toward its model's item and is Katz stock or not as its warehouse record
 * says now while the count is open, and as they were at the close once it's closed (review, 12/2: a machine sold in
 * January, or a model tied to another item, mustn't change December's numbers).
 */
export async function loadCountLines(sql: Sql, countId: number): Promise<CountLine[]> {
  const c = await countName(sql, countId);
  const frozen = c.status === "closed";
  const rows = await sql.query<Record<string, unknown>>(
    `select l.id, l.sheet_id, s.name as sheet_name, s.location, s.kind as sheet_kind, l.billing_item_id, l.asset_id, l.qty, l.state,
            l.record_qty, l.workbook_qty, l.free_description, l.free_part_number, l.found_model, l.found_serial, l.found_spot,
            l.found_note, l.machine_model, l.machine_serial, l.counted_by, ${ISO("l.counted_at")} as counted_at,
            l.frozen_item_id, l.frozen_stock_class,
            a.model, a.serial, a.pallet, a.level, a.line_no, a.sold_to, a.customer_owned, a.customer_owned_id, a.stock_hold, a.stock_hold_customer
       from inventory_lines l
       join inventory_sheets s on s.id = l.sheet_id
       left join assets a on a.id = l.asset_id
      where s.count_id = $1
      order by s.sort, s.id, l.id`,
    [countId],
  );
  const models = frozen ? new Map<string, number>() : await modelItemFor(sql);
  return rows.map((r) => {
    const billingItemId = r.billing_item_id == null ? null : Number(r.billing_item_id);
    const machine = billingItemId == null && (r.asset_id != null || !!trimmed(r.machine_model) || r.state === "found");
    const model = machine ? trimmed(r.model) || trimmed(r.machine_model) || trimmed(r.found_model) || null : null;
    const liveClass = (): StockClass =>
      r.asset_id != null
        ? machineStockClass({
            sold_to: (r.sold_to as string | null) ?? null,
            customer_owned: (r.customer_owned as string | null) ?? null,
            customer_owned_id: r.customer_owned_id == null ? null : Number(r.customer_owned_id),
            stock_hold: (r.stock_hold as string | null) ?? null,
            stock_hold_customer: (r.stock_hold_customer as string | null) ?? null,
          })
        : "katz";
    const stockClass: StockClass | null = !machine ? null : frozen ? ((r.frozen_stock_class as StockClass | null) ?? "katz") : liveClass();
    const itemId = billingItemId ?? (!machine ? null : frozen ? (r.frozen_item_id == null ? null : Number(r.frozen_item_id)) : model ? (models.get(model.toLowerCase()) ?? null) : null);
    return {
      id: Number(r.id),
      sheetId: Number(r.sheet_id),
      sheetName: String(r.sheet_name),
      location: String(r.location),
      sheetKind: r.sheet_kind as SheetKind,
      billingItemId,
      assetId: r.asset_id == null ? null : Number(r.asset_id),
      qty: r.qty == null ? null : Number(r.qty),
      state: (r.state as string | null) ?? null,
      recordQty: r.record_qty == null ? null : Number(r.record_qty),
      workbookQty: r.workbook_qty == null ? null : Number(r.workbook_qty),
      freeDescription: trimmed(r.free_description) || null,
      freePartNumber: trimmed(r.free_part_number) || null,
      foundModel: trimmed(r.found_model) || null,
      foundSerial: trimmed(r.found_serial) || null,
      foundSpot: trimmed(r.found_spot) || null,
      foundNote: trimmed(r.found_note) || null,
      countedBy: trimmed(r.counted_by) || null,
      countedAt: (r.counted_at as string | null) ?? null,
      machine,
      model,
      serial: trimmed(r.serial) || trimmed(r.machine_serial) || null,
      spot: [trimmed(r.pallet), r.level == null ? "" : String(r.level), r.line_no == null ? "" : String(r.line_no)].filter(Boolean).join("-"),
      itemId,
      stockClass,
    };
  });
}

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
  // Each machine line keeps the item and stock class it counts as now (review, 12/2).
  const freeze = JSON.stringify(
    (await loadCountLines(sql, input.countId)).filter((l) => l.machine).map((l) => ({ id: l.id, item_id: l.itemId, stock_class: l.stockClass })),
  );
  const [r] = await sql.query<{ n: number }>(
    `with closed as (
       update inventory_counts set status = 'closed', closed_at = now(), closed_by = $2, updated_at = now()
        where id = $1 and status = 'open' returning id, name
     ),
     frozen as (
       update inventory_lines l set frozen_item_id = f.item_id, frozen_stock_class = f.stock_class
         from jsonb_to_recordset($4::jsonb) as f(id int, item_id int, stock_class text)
        where l.id = f.id and exists (select 1 from closed)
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
    [input.countId, actor, snapshot, freeze],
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

/**
 * Machine models on this count with no item: their machines don't count toward any item until one is set. Not Katz
 * stock is left out (never totalled). On a closed count, the item it closed with.
 */
export async function needsItem(sql: Sql, countId: number, lines?: CountLine[]): Promise<ModelRow[]> {
  const byModel = new Map<string, { model: string; machines: number }>();
  for (const l of lines ?? (await loadCountLines(sql, countId))) {
    if (!l.machine || l.itemId != null || l.stockClass === "not-katz" || !l.model) continue;
    const k = l.model.toLowerCase();
    const had = byModel.get(k);
    byModel.set(k, { model: had?.model ?? l.model, machines: (had?.machines ?? 0) + 1 });
  }
  if (!byModel.size) return [];
  const known = new Map((await loadModelItems(sql)).map((m) => [m.model.trim().toLowerCase(), m]));
  return [...byModel]
    .sort((a, b) => a[1].model.localeCompare(b[1].model, "en", { sensitivity: "base" }))
    .map(([k, m]) => ({ model: m.model, machines: m.machines, itemId: null, itemLabel: null, suggestion: known.get(k)?.suggestion ?? null, why: known.get(k)?.why ?? null }));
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
