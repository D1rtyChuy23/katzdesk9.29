/**
 * Year-end inventory count (Chuy, 12/1): starting a count, its sheets, and counting on them.
 * See docs/superpowers/specs/2026-12-01-inventory-count-design.md. The count never writes outside its own tables.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { getSql, type Sql } from "@/lib/db";
import { canReviewNames, deskMiddleware } from "@/lib/ops/access";
import { flagOn } from "@/lib/ops/flag";
import { locationKey } from "@/lib/ops/billing-rules";
import { loadTechs } from "@/lib/ops/roster";
import { sameTech } from "@/lib/ops/tech-match";
import { binText } from "@/lib/ops/part-bins";
import {
  CLOSED_MESSAGE,
  COUNTED_ITEM_SQL,
  compareBins,
  defaultLocationSettings,
  machineStockClass,
  defaultSheetPlans,
  type LocationSettings,
  type SheetKind,
  type SheetMode,
  type SheetPlan,
  type StockClass,
} from "@/lib/ops/inventory";

export const INVENTORY_SETTINGS_KEY = "inventory_locations";
/** Items a warehouse machine model counts as: counted on the equipment sheets, never in the parts room. */
export const MACHINE_ITEM_IDS_SQL = "select billing_item_id from inventory_model_items";
/** Warehouse machines a list sheet shows (in this code `deployed` = placed at a Katz site off the barn racks). */
export const LISTED_MACHINE_STATUSES = ["ready", "deployed", "assigned"] as const;

async function ready() {
  const { ensureSeeded } = await import("./seed.server");
  await ensureSeeded();
  return getSql();
}

export async function actorName(sql: Sql, userId: string): Promise<string> {
  return (await sql.query<{ username: string | null }>("select username from desk_accounts where user_id = $1", [userId]))[0]?.username || "Teammate";
}

/** Admin, Service and Warehouse accounts count (a blank role reads as Service); Sales doesn't. */
export async function canCount(sql: Sql, userId: string): Promise<boolean> {
  const row = (await sql.query<{ is_admin: unknown; desk_role: string | null; approved: unknown }>(
    "select is_admin, desk_role, approved from desk_accounts where user_id = $1",
    [userId],
  ))[0];
  if (!row || !flagOn(row.approved)) return false;
  if (flagOn(row.is_admin)) return true;
  const role = String(row.desk_role ?? "").trim().toLowerCase();
  return role === "" || role === "admin" || role === "service" || role === "warehouse";
}

async function requireAdmin(sql: Sql, userId: string, message: string) {
  if (!(await canReviewNames(sql, userId))) throw new Error(message);
}

export async function requireCounter(sql: Sql, userId: string) {
  if (!(await canCount(sql, userId))) throw new Error("Only Admin, Service and Warehouse accounts can count.");
}

function cleanSettings(raw: unknown): LocationSettings {
  const d = defaultLocationSettings();
  if (!raw || typeof raw !== "object") return d;
  const r = raw as { locations?: unknown; techLocations?: unknown };
  const locations = Array.isArray(r.locations) ? r.locations.map((l) => String(l ?? "").trim()).filter(Boolean) : [];
  const techLocations: Record<string, string> = {};
  if (r.techLocations && typeof r.techLocations === "object") {
    for (const [k, v] of Object.entries(r.techLocations as Record<string, unknown>)) if (String(v ?? "").trim()) techLocations[k] = String(v).trim();
  }
  return locations.length ? { locations, techLocations } : d;
}

export async function loadLocationSettings(sql: Sql): Promise<LocationSettings> {
  const row = (await sql.query<{ value: string | null }>("select value from desk_settings where key = $1", [INVENTORY_SETTINGS_KEY]))[0];
  if (!row?.value) return defaultLocationSettings();
  try {
    return cleanSettings(JSON.parse(row.value));
  } catch {
    return defaultLocationSettings();
  }
}

export async function saveLocationSettings(sql: Sql, s: LocationSettings): Promise<void> {
  const locations = s.locations.map((l) => l.trim()).filter(Boolean);
  if (!locations.length) throw new Error("Keep at least one location.");
  if (new Set(locations.map(locationKey)).size !== locations.length) throw new Error("Two locations have the same name.");
  for (const [tech, loc] of Object.entries(s.techLocations)) {
    if (!locations.some((l) => locationKey(l) === locationKey(loc))) throw new Error(`Unknown location for ${tech}: ${loc}`);
  }
  await sql.query(
    `insert into desk_settings (key, value, updated_at) values ($1, $2, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [INVENTORY_SETTINGS_KEY, JSON.stringify({ locations, techLocations: s.techLocations })],
  );
}

export type SheetSummary = {
  id: number;
  name: string;
  location: string;
  kind: SheetKind;
  mode: SheetMode;
  counted: number;
  lines: number;
  done: boolean;
  lastBy: string | null;
  lastAt: string | null;
};

export type InventoryState = {
  count: { id: number; name: string; status: "open" | "closed"; openedAt: string; closedAt: string | null } | null;
  sheets: SheetSummary[];
  plans: SheetPlan[];
  settings: LocationSettings;
  canAdmin: boolean;
  canCount: boolean;
};

export async function loadSheetSummaries(sql: Sql, countId: number, sheetId?: number): Promise<SheetSummary[]> {
  const rows = await sql.query<Record<string, unknown>>(
    `select s.id, s.name, s.location, s.kind, s.mode, s.done_at,
            count(l.id)::int as lines,
            count(l.id) filter (where l.qty is not null or l.state is not null)::int as counted,
            (array_agg(l.counted_by order by l.counted_at desc nulls last))[1] as last_by,
            max(l.counted_at)::text as last_at
       from inventory_sheets s
       left join inventory_lines l on l.sheet_id = s.id
      where s.count_id = $1 and ($2::int is null or s.id = $2::int)
      group by s.id
      order by s.sort, s.id`,
    [countId, sheetId ?? null],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    name: String(r.name),
    location: String(r.location),
    kind: r.kind as SheetKind,
    mode: r.mode as SheetMode,
    counted: Number(r.counted),
    lines: Number(r.lines),
    done: r.done_at != null,
    lastBy: r.last_at == null ? null : ((r.last_by as string | null) ?? null),
    lastAt: (r.last_at as string | null) ?? null,
  }));
}

/** The open count, else the last one closed (so its export stays a click away). */
export async function loadInventoryState(sql: Sql, userId: string): Promise<InventoryState> {
  const settings = await loadLocationSettings(sql);
  const plans = defaultSheetPlans(await loadTechs(sql), settings);
  const c = (await sql.query<Record<string, unknown>>(
    `select id, name, status, opened_at::text as opened_at, closed_at::text as closed_at
       from inventory_counts order by (status = 'open') desc, opened_at desc limit 1`,
  ))[0];
  const count = c
    ? { id: Number(c.id), name: String(c.name), status: c.status as "open" | "closed", openedAt: String(c.opened_at), closedAt: (c.closed_at as string | null) ?? null }
    : null;
  return {
    count,
    sheets: count ? await loadSheetSummaries(sql, count.id) : [],
    plans,
    settings,
    canAdmin: await canReviewNames(sql, userId),
    canCount: await canCount(sql, userId),
  };
}

/** Parts each tech put on a desk ticket in the last 12 months: a vehicle sheet's backup starting list. */
async function historyParts(sql: Sql): Promise<{ tech: string; partId: number }[]> {
  const rows = await sql.query<{ technician: string; part_id: number }>(
    `with keys as (
       select lower(btrim(item)) as k, coalesce(merged_into, id) as part_id from billing_items
       union
       select lower(btrim(sku)), coalesce(merged_into, id) from billing_items
     )
     select distinct j.technician, f.id as part_id
       from ticket_charges c
       join service_jobs j on j.id = c.job_id
       join keys on keys.k = lower(btrim(c.item))
       join billing_items f on f.id = keys.part_id
      where c.kind = 'part' and coalesce(j.status, '') <> 'Cancelled' and j.duplicate_of is null
        and coalesce(j.completed_at, j.received) >= current_date - 365
        and coalesce(btrim(j.technician), '') <> ''
        and ${COUNTED_ITEM_SQL("f")}`,
  );
  return rows.map((r) => ({ tech: r.technician, partId: Number(r.part_id) }));
}

const sheetPlanInput = z.object({
  name: z.string().trim().min(1).max(120),
  location: z.string().trim().min(1).max(80),
  kind: z.enum(["parts", "vehicle", "equipment"]),
  mode: z.enum(["item", "list"]),
  site: z.string().max(40).nullable(),
  tech: z.string().max(80).nullable(),
  include: z.boolean(),
});
const startInput = z.object({ name: z.string().max(120), sheets: z.array(sheetPlanInput).max(100) });

/**
 * Starts a count with its sheets and their starting lines, in one statement: the parts room's binned items (machine
 * items stay on the equipment sheets), each equipment sheet's machines, and each vehicle's parts from ticket history.
 * The workbook seed adds to these later.
 */
export async function startCount(sql: Sql, userId: string, input: z.input<typeof startInput>): Promise<{ countId: number }> {
  await requireAdmin(sql, userId, "Only an Admin can start a count.");
  const d = startInput.parse(input);
  const name = d.name.trim();
  if (!name) throw new Error("Name the count.");
  const sheets = d.sheets.filter((s) => s.include);
  if (!sheets.length) throw new Error("Pick at least one sheet.");
  const settings = await loadLocationSettings(sql);
  for (const s of sheets) {
    if (!settings.locations.some((l) => locationKey(l) === locationKey(s.location))) throw new Error(`Unknown location: ${s.location}`);
    if (s.mode === "list" && s.kind !== "equipment") throw new Error("Only an equipment sheet can be a KatzDesk list.");
    if (s.kind === "equipment" && !s.site) throw new Error(`Pick a site for ${s.name}.`);
    if (s.kind === "vehicle" && !s.tech) throw new Error(`Pick a tech for ${s.name}.`);
  }
  for (const [i, s] of sheets.entries()) {
    const twin = sheets.find((t, j) => j < i && t.kind === s.kind && ((s.kind === "vehicle" && sameTech(t.tech, s.tech)) || (s.kind === "equipment" && t.site === s.site)));
    if (twin) throw new Error(`Two sheets for ${s.kind === "vehicle" ? s.tech : s.name}: keep one.`);
  }
  const open = (await sql.query<{ name: string }>("select name from inventory_counts where status = 'open' limit 1"))[0];
  if (open) throw new Error(`A count is already open: ${open.name}`);
  const actor = await actorName(sql, userId);
  const history = await historyParts(sql);
  const vehicleParts = sheets
    .filter((s) => s.kind === "vehicle" && s.tech)
    .flatMap((s) => [...new Set(history.filter((h) => sameTech(h.tech, s.tech)).map((h) => h.partId))].map((partId) => ({ tech: s.tech, part_id: partId })));
  const planJson = sheets.map((s, i) => ({ name: s.name, location: s.location, kind: s.kind, mode: s.mode, site: s.site, tech: s.tech, sort: (i + 1) * 10 }));
  try {
    const rows = await sql.query<{ id: number }>(
      `with c as (
         insert into inventory_counts (name, opened_by, locations) values ($1, $2, $3::jsonb) returning id
       ),
       s as (
         insert into inventory_sheets (count_id, name, location, kind, mode, site, tech, sort)
         select c.id, p.name, p.location, p.kind, p.mode, p.site, p.tech, p.sort
           from c, jsonb_to_recordset($4::jsonb) as p(name text, location text, kind text, mode text, site text, tech text, sort int)
         returning id, kind, mode, site, tech
       ),
       room as (
         insert into inventory_lines (sheet_id, billing_item_id, source)
         select s.id, b.id, 'start'
           from s join billing_items b on s.kind = 'parts'
          where ${COUNTED_ITEM_SQL("b")}
            and (coalesce(btrim(b.bin_rack), '') <> '' or coalesce(btrim(b.bin_shelf), '') <> '' or coalesce(btrim(b.bin_bin), '') <> '')
            and b.id not in (${MACHINE_ITEM_IDS_SQL})
         returning 1
       ),
       machines as (
         insert into inventory_lines (sheet_id, asset_id, record_qty, machine_model, machine_serial, source)
         select s.id, a.id, a.qty, a.model, a.serial, 'start'
           from s join assets a on s.kind = 'equipment' and s.mode = 'list' and a.site = s.site
          where a.status = any($5::text[])
         returning 1
       ),
       van as (
         insert into inventory_lines (sheet_id, billing_item_id, source)
         select s.id, h.part_id, 'history'
           from s join jsonb_to_recordset($6::jsonb) as h(tech text, part_id int) on s.kind = 'vehicle' and s.tech = h.tech
         returning 1
       )
       select id from c, (select count(*) from room) r, (select count(*) from machines) m, (select count(*) from van) v`,
      [name, actor, JSON.stringify(settings.locations), JSON.stringify(planJson), [...LISTED_MACHINE_STATUSES], JSON.stringify(vehicleParts)],
    );
    return { countId: Number(rows[0]!.id) };
  } catch (e) {
    if (/inventory_counts_one_open/i.test(String((e as Error)?.message ?? e))) {
      const now = (await sql.query<{ name: string }>("select name from inventory_counts where status = 'open' limit 1"))[0];
      throw new Error(`A count is already open: ${now?.name ?? name}`);
    }
    throw e;
  }
}

export const getInventory = createServerFn({ method: "GET" })
  .middleware([deskMiddleware])
  .handler(async ({ context }): Promise<InventoryState> => loadInventoryState(await ready(), context.userId));

export const startInventoryCount = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator(startInput)
  .handler(async ({ data, context }) => startCount(await ready(), context.userId, data));

const locationsInput = z.object({
  locations: z.array(z.string().max(80)).min(1).max(20),
  techLocations: z.record(z.string().max(80), z.string().max(80)),
});

export const setInventoryLocations = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator(locationsInput)
  .handler(async ({ data, context }) => {
    const sql = await ready();
    await requireAdmin(sql, context.userId, "Only an Admin can change the count's locations.");
    await saveLocationSettings(sql, data);
    return loadLocationSettings(sql);
  });

// ---------------------------------------------------------------------------------------------------------------
// Counting on a sheet.

export type LineView = {
  id: number;
  kind: "item" | "machine" | "bulk" | "free" | "found";
  itemId: number | null;
  sku: string | null;
  description: string;
  bin: string | null;
  asset: { model: string; serial: string | null; spot: string | null; stockClass: StockClass; recordQty: number } | null;
  qty: number | null;
  state: "there" | "missing" | "found" | null;
  countedBy: string | null;
  countedAt: string | null;
  machineItem: boolean;
  /** Added during the count (search, not on the list, found here): it can be removed again. */
  added: boolean;
};

const LINE_SELECT = `
  select l.id, l.billing_item_id, l.asset_id, l.free_description, l.free_part_number, l.found_model, l.found_serial,
         l.found_spot, l.qty, l.state, l.record_qty, l.machine_model, l.machine_serial, l.counted_by, l.counted_at::text as counted_at, l.source,
         b.sku, b.item, b.description as item_description, b.bin_rack, b.bin_shelf, b.bin_bin,
         (l.billing_item_id is not null and l.billing_item_id in (${MACHINE_ITEM_IDS_SQL})) as machine_item,
         a.model, a.serial, a.pallet, a.level, a.line_no, a.sold_to, a.customer_owned, a.customer_owned_id,
         a.stock_hold, a.stock_hold_customer
    from inventory_lines l
    left join billing_items b on b.id = l.billing_item_id
    left join assets a on a.id = l.asset_id`;

const text = (v: unknown): string | null => {
  const s = String(v ?? "").trim();
  return s ? s : null;
};

function spotText(r: Record<string, unknown>): string | null {
  const parts = [text(r.pallet), r.level == null ? null : String(r.level), r.line_no == null ? null : String(r.line_no)].filter(Boolean);
  return parts.length ? parts.join("-") : null;
}

function toLine(r: Record<string, unknown>): LineView {
  const recordQty = r.record_qty == null ? 1 : Number(r.record_qty);
  const isFound = r.state === "found";
  // A machine line keeps its model and serial from the start, so a unit deleted later still reads right (12/1).
  const isMachine = !isFound && (r.asset_id != null || text(r.machine_model) != null);
  const kind: LineView["kind"] = isFound ? "found" : isMachine ? (recordQty > 1 ? "bulk" : "machine") : r.billing_item_id != null ? "item" : "free";
  const bin = r.billing_item_id != null ? binText({ rack: text(r.bin_rack), shelf: text(r.bin_shelf), bin: text(r.bin_bin) }) : null;
  return {
    id: Number(r.id),
    kind,
    itemId: r.billing_item_id == null ? null : Number(r.billing_item_id),
    sku: text(r.sku) ?? text(r.free_part_number),
    description:
      kind === "item"
        ? (text(r.item_description) ?? text(r.item) ?? "")
        : kind === "free"
          ? (text(r.free_description) ?? "")
          : kind === "found"
            ? (text(r.found_model) ?? "")
            : (text(r.model) ?? text(r.machine_model) ?? ""),
    bin,
    asset:
      isMachine
        ? {
            model: text(r.model) ?? text(r.machine_model) ?? "",
            serial: text(r.serial) ?? text(r.machine_serial),
            spot: spotText(r),
            stockClass: machineStockClass({
              sold_to: (r.sold_to as string | null) ?? null,
              customer_owned: (r.customer_owned as string | null) ?? null,
              customer_owned_id: r.customer_owned_id == null ? null : Number(r.customer_owned_id),
              stock_hold: (r.stock_hold as string | null) ?? null,
              stock_hold_customer: (r.stock_hold_customer as string | null) ?? null,
            }),
            recordQty,
          }
        : isFound
          ? { model: String(r.found_model ?? ""), serial: text(r.found_serial), spot: text(r.found_spot), stockClass: "katz", recordQty: 1 }
          : null,
    qty: r.qty == null ? null : Number(r.qty),
    state: (r.state as LineView["state"]) ?? null,
    countedBy: text(r.counted_by),
    countedAt: (r.counted_at as string | null) ?? null,
    machineItem: !!r.machine_item,
    added: r.source === "added" || r.source === "free" || r.source === "found",
  };
}

/** Item sheets read in bin order, then by part number, free text last; list sheets by spot, then model, found last. */
function sortLines(lines: (LineView & { _bin: { rack: string | null; shelf: string | null; bin: string | null } | null; _slot: (string | number | null)[] })[]) {
  const rank = (l: LineView) => (l.kind === "free" || l.kind === "found" ? 1 : 0);
  return lines.sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    if ((a.kind === "machine" || a.kind === "bulk") && (b.kind === "machine" || b.kind === "bulk")) {
      for (let i = 0; i < a._slot.length; i++) {
        const x = a._slot[i];
        const y = b._slot[i];
        if (x === y) continue;
        if (x == null) return 1;
        if (y == null) return -1;
        const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), "en", { numeric: true, sensitivity: "base" });
        if (c) return c;
      }
      return a.id - b.id;
    }
    return compareBins(a._bin, b._bin) || String(a.sku ?? "").localeCompare(String(b.sku ?? ""), "en", { numeric: true }) || a.id - b.id;
  });
}

async function loadLines(sql: Sql, where: string, params: unknown[]): Promise<LineView[]> {
  const rows = await sql.query<Record<string, unknown>>(`${LINE_SELECT} where ${where}`, params);
  return sortLines(
    rows.map((r) => ({
      ...toLine(r),
      _bin: r.billing_item_id != null ? { rack: text(r.bin_rack), shelf: text(r.bin_shelf), bin: text(r.bin_bin) } : null,
      _slot: [text(r.pallet), r.level == null ? null : Number(r.level), r.line_no == null ? null : Number(r.line_no), (text(r.model) ?? text(r.machine_model))?.toLowerCase() ?? null],
    })),
  ).map(({ _bin, _slot, ...l }) => l);
}

async function lineById(sql: Sql, lineId: number): Promise<LineView> {
  const [line] = await loadLines(sql, "l.id = $1", [lineId]);
  if (!line) throw new Error("That line isn't on the sheet any more. Reload the sheet.");
  return line;
}

type SheetRow = { id: number; count_id: number; kind: SheetKind; mode: SheetMode; site: string | null; tech: string | null; status: string; count_name: string };

async function sheetRow(sql: Sql, sheetId: number): Promise<SheetRow> {
  const row = (await sql.query<SheetRow>(
    `select s.id, s.count_id, s.kind, s.mode, s.site, s.tech, c.status, c.name as count_name
       from inventory_sheets s join inventory_counts c on c.id = s.count_id where s.id = $1`,
    [sheetId],
  ))[0];
  if (!row) throw new Error("That sheet isn't in the count.");
  return row;
}

async function openSheet(sql: Sql, sheetId: number): Promise<SheetRow> {
  const s = await sheetRow(sql, sheetId);
  if (s.status !== "open") throw new Error(CLOSED_MESSAGE);
  return s;
}

export async function loadSheet(sql: Sql, sheetId: number): Promise<{ sheet: SheetSummary & { closed: boolean; countName: string; site: string | null; tech: string | null }; lines: LineView[] }> {
  const s = await sheetRow(sql, sheetId);
  const [summary] = await loadSheetSummaries(sql, s.count_id, sheetId);
  return {
    sheet: { ...summary!, closed: s.status !== "open", countName: s.count_name, site: s.site, tech: s.tech },
    lines: await loadLines(sql, "l.sheet_id = $1", [sheetId]),
  };
}

const saveInput = z.object({
  lineId: z.number().int().positive(),
  qty: z.number().int().min(0).max(9_999_999).nullable().optional(),
  state: z.enum(["there", "missing"]).optional(),
  seenAt: z.string().max(60).nullable(),
});

/**
 * One line's count: a number (blank clears it), or There / Missing on a single machine. Records who and when, keeps the
 * old value in the history, and takes the sheet's Done mark off. When someone else saved the line since this phone
 * read it, the save still goes through and the answer says who, and what they had.
 */
export async function saveLine(sql: Sql, userId: string, input: z.input<typeof saveInput>) {
  await requireCounter(sql, userId);
  const d = saveInput.parse(input);
  const before = await lineById(sql, d.lineId);
  let qty: number | null;
  let state: "there" | "missing" | null = null;
  if (before.kind === "machine") {
    if (!d.state) throw new Error("Pick There or Missing.");
    state = d.state;
    qty = d.state === "there" ? 1 : 0;
  } else {
    if (d.state) throw new Error("How many are here? Type a number.");
    qty = d.qty ?? null;
  }
  const actor = await actorName(sql, userId);
  const rows = await sql.query<{ old_qty: number | null; old_at: string | null; old_by: string | null }>(
    `with prev as (
       select l.id, l.qty, l.state, l.counted_at, l.counted_by, l.sheet_id
         from inventory_lines l
         join inventory_sheets s on s.id = l.sheet_id
         join inventory_counts c on c.id = s.count_id and c.status = 'open'
        where l.id = $1
        for update of l
     ),
     upd as (
       update inventory_lines l set qty = $2, state = coalesce($3, case when l.state = 'found' then 'found' end), counted_at = now(), counted_by = $4
         from prev where l.id = prev.id returning l.id
     ),
     hist as (
       insert into inventory_line_history (line_id, old_qty, new_qty, old_state, new_state, by)
       select prev.id, prev.qty, $2, prev.state, coalesce($3, case when prev.state = 'found' then 'found' end), $4 from prev
       returning 1
     ),
     undone as (
       update inventory_sheets s set done_at = null, done_by = null from prev where s.id = prev.sheet_id returning 1
     )
     select prev.qty as old_qty, prev.counted_at::text as old_at, prev.counted_by as old_by
       from prev, (select count(*) from upd) u, (select count(*) from hist) h, (select count(*) from undone) n`,
    [d.lineId, qty, state, actor],
  );
  const prev = rows[0];
  if (!prev) throw new Error(CLOSED_MESSAGE);
  const line = await lineById(sql, d.lineId);
  // Someone else saved it since this phone read it (one's own repeat save isn't "someone else").
  const alsoCounted =
    prev.old_at && prev.old_at !== d.seenAt && prev.old_by && prev.old_by !== actor ? { by: prev.old_by, from: prev.old_qty == null ? null : Number(prev.old_qty), to: qty } : null;
  return { line, alsoCounted };
}

export async function searchCountItems(sql: Sql, q: string) {
  const s = q.trim();
  if (s.length < 2) return [];
  const like = `%${s}%`;
  const rows = await sql.query<Record<string, unknown>>(
    `select b.id, b.sku, coalesce(b.description, b.item) as description, b.bin_rack, b.bin_shelf, b.bin_bin,
            b.id in (${MACHINE_ITEM_IDS_SQL}) as machine_item
       from billing_items b
      where ${COUNTED_ITEM_SQL("b")}
        and (b.sku ilike $1 or b.item ilike $1 or b.description ilike $1 or b.mfr_part ilike $1)
      order by (b.sku ilike $2) desc, b.sku
      limit 25`,
    [like, `${s}%`],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    sku: String(r.sku),
    description: String(r.description ?? ""),
    bin: binText({ rack: text(r.bin_rack), shelf: text(r.bin_shelf), bin: text(r.bin_bin) }),
    machineItem: !!r.machine_item,
  }));
}

const OPEN_SHEET_SQL = (param: string) =>
  `exists (select 1 from inventory_sheets os join inventory_counts oc on oc.id = os.count_id and oc.status = 'open' where os.id = ${param})`;
const LIST_SHEET_REFUSAL = "This sheet counts KatzDesk's machine list. Use \"Found a machine not on the list\" instead.";

/** Adds a counted item to a by-item sheet; one already there comes back as it is. */
export async function addItemLine(sql: Sql, userId: string, input: { sheetId: number; billingItemId: number }): Promise<LineView> {
  await requireCounter(sql, userId);
  const s = await openSheet(sql, input.sheetId);
  if (s.mode === "list") throw new Error(LIST_SHEET_REFUSAL);
  const ok = (await sql.query(`select 1 from billing_items b where b.id = $1 and ${COUNTED_ITEM_SQL("b")}`, [input.billingItemId]))[0];
  if (!ok) throw new Error("That item isn't counted.");
  const done = await sql.query(
    `with ins as (
       insert into inventory_lines (sheet_id, billing_item_id, source)
       select $1, $2, 'added' where ${OPEN_SHEET_SQL("$1")}
       on conflict (sheet_id, billing_item_id) where billing_item_id is not null and asset_id is null do nothing
       returning id
     )
     select 1 as ok where ${OPEN_SHEET_SQL("$1")}`,
    [input.sheetId, input.billingItemId],
  );
  if (!done.length) throw new Error(CLOSED_MESSAGE);
  const [line] = await loadLines(sql, "l.sheet_id = $1 and l.billing_item_id = $2 and l.asset_id is null", [input.sheetId, input.billingItemId]);
  return line!;
}

/** Inserts a counted line (free text or a found machine) with its first history row, only while the count is open. */
async function insertCountedLine(sql: Sql, sheetId: number, actor: string, cols: Record<string, unknown>, qty: number, state: string | null): Promise<number> {
  const names = Object.keys(cols);
  const values = names.map((_, i) => `$${i + 5}`);
  const [row] = await sql.query<{ id: number }>(
    `with ins as (
       insert into inventory_lines (sheet_id, qty, state, counted_at, counted_by, ${names.join(", ")})
       select $1, $2, $3, now(), $4, ${values.join(", ")} where ${OPEN_SHEET_SQL("$1")}
       returning id, qty, state
     ),
     hist as (
       insert into inventory_line_history (line_id, old_qty, new_qty, old_state, new_state, by)
       select id, null, qty, null, state, $4 from ins
       returning 1
     )
     select ins.id from ins, (select count(*) from hist) h`,
    [sheetId, qty, state, actor, ...Object.values(cols)],
  );
  if (!row) throw new Error(CLOSED_MESSAGE);
  return Number(row.id);
}

/** An item that isn't in KatzDesk at all: listed for the admin on the export, never totalled per item. */
export async function addFreeLine(
  sql: Sql,
  userId: string,
  input: { sheetId: number; description: string; partNumber: string | null; qty: number | null },
): Promise<LineView> {
  await requireCounter(sql, userId);
  const s = await openSheet(sql, input.sheetId);
  if (s.mode === "list") throw new Error(LIST_SHEET_REFUSAL);
  const description = input.description.trim();
  if (!description) throw new Error("Describe the item.");
  if (input.qty == null || !Number.isInteger(input.qty) || input.qty < 0) throw new Error("Enter how many.");
  const actor = await actorName(sql, userId);
  const id = await insertCountedLine(
    sql,
    input.sheetId,
    actor,
    { free_description: description.slice(0, 200), free_part_number: text(input.partNumber)?.slice(0, 80) ?? null, source: "free" },
    input.qty,
    null,
  );
  return lineById(sql, id);
}

/** A machine at the site that KatzDesk doesn't list: counted, and on the admin's "Fix in KatzDesk" list at close. */
export async function addFoundMachine(
  sql: Sql,
  userId: string,
  input: { sheetId: number; model: string; serial: string | null; spot: string | null; note: string | null },
): Promise<LineView> {
  await requireCounter(sql, userId);
  const s = await openSheet(sql, input.sheetId);
  if (s.kind !== "equipment") throw new Error("Found machines go on an equipment sheet.");
  if (s.mode !== "list") throw new Error("This sheet is counted by item. Search to add the item instead.");
  const model = (await sql.query<{ name: string }>("select name from directory_equipment where archived = false and lower(btrim(name)) = lower(btrim($1)) limit 1", [input.model]))[0];
  if (!model) throw new Error("Pick a model from the list.");
  const actor = await actorName(sql, userId);
  const id = await insertCountedLine(
    sql,
    input.sheetId,
    actor,
    { found_model: model.name, found_serial: text(input.serial), found_spot: text(input.spot), found_note: text(input.note), source: "found" },
    1,
    "found",
  );
  return lineById(sql, id);
}

/**
 * Takes off a line added during the count by mistake (a second tap on a weak signal, the wrong item). A starting line
 * stays; count it as 0 instead.
 */
export async function removeAddedLine(sql: Sql, userId: string, input: { lineId: number }): Promise<void> {
  await requireCounter(sql, userId);
  const line = await lineById(sql, input.lineId);
  if (!line.added) throw new Error("Only a line added during the count can be removed. Count it as 0 instead.");
  const gone = await sql.query(
    `delete from inventory_lines l using inventory_sheets s, inventory_counts c
      where l.id = $1 and s.id = l.sheet_id and c.id = s.count_id and c.status = 'open'
        and l.source in ('added', 'free', 'found')
      returning l.id`,
    [input.lineId],
  );
  if (!gone.length) throw new Error(CLOSED_MESSAGE);
}

/** A part's untouched count lines, so Remove part on a never-used part isn't blocked by them (12/1). */
export async function releaseCountLines(sql: Sql, billingItemId: number): Promise<void> {
  await sql.query("delete from inventory_lines where billing_item_id = $1 and qty is null and state is null and asset_id is null", [billingItemId]);
}

export async function setSheetDone(sql: Sql, userId: string, input: { sheetId: number; done: boolean }): Promise<void> {
  await requireCounter(sql, userId);
  const actor = await actorName(sql, userId);
  const rows = await sql.query(
    `update inventory_sheets s set done_at = case when $2 then now() end, done_by = case when $2 then $3 end
       from inventory_counts c where s.id = $1 and c.id = s.count_id and c.status = 'open' returning s.id`,
    [input.sheetId, input.done, actor],
  );
  if (!rows.length) {
    await sheetRow(sql, input.sheetId);
    throw new Error(CLOSED_MESSAGE);
  }
}

/** A sheet's starting lines for its kind and mode (a by-item equipment sheet starts empty). Never adds a line twice. */
async function fillSheet(sql: Sql, s: SheetRow): Promise<void> {
  if (s.kind === "parts") {
    await sql.query(
      `insert into inventory_lines (sheet_id, billing_item_id, source)
       select $1, b.id, 'start' from billing_items b
        where ${COUNTED_ITEM_SQL("b")}
          and (coalesce(btrim(b.bin_rack), '') <> '' or coalesce(btrim(b.bin_shelf), '') <> '' or coalesce(btrim(b.bin_bin), '') <> '')
          and b.id not in (${MACHINE_ITEM_IDS_SQL})
       on conflict do nothing`,
      [s.id],
    );
  } else if (s.kind === "equipment" && s.mode === "list") {
    await sql.query(
      `insert into inventory_lines (sheet_id, asset_id, record_qty, machine_model, machine_serial, source)
       select $1, a.id, a.qty, a.model, a.serial, 'start' from assets a where a.site = $2 and a.status = any($3::text[])
       on conflict do nothing`,
      [s.id, s.site, [...LISTED_MACHINE_STATUSES]],
    );
  } else if (s.kind === "vehicle" && s.tech) {
    const parts = [...new Set((await historyParts(sql)).filter((h) => sameTech(h.tech, s.tech)).map((h) => h.partId))];
    if (parts.length) {
      await sql.query(
        `insert into inventory_lines (sheet_id, billing_item_id, source) select $1, unnest($2::int[]), 'history' on conflict do nothing`,
        [s.id, parts],
      );
    }
  }
}

/** Empties a sheet and makes its starting lines again (Admin). The workbook fill can be run again after. */
export async function clearSheet(sql: Sql, userId: string, input: { sheetId: number }): Promise<void> {
  await requireAdmin(sql, userId, "Only an Admin can clear a sheet.");
  const s = await openSheet(sql, input.sheetId);
  await sql.query(
    `delete from inventory_lines l using inventory_sheets s, inventory_counts c
      where l.sheet_id = $1 and s.id = l.sheet_id and c.id = s.count_id and c.status = 'open'`,
    [input.sheetId],
  );
  await sql.query("update inventory_sheets set done_at = null, done_by = null where id = $1", [input.sheetId]);
  await fillSheet(sql, s);
}

/** An equipment sheet's way of counting: KatzDesk's list or by item (Admin). Only on a sheet nobody has counted. */
export async function setSheetMode(sql: Sql, userId: string, input: { sheetId: number; mode: SheetMode }): Promise<void> {
  await requireAdmin(sql, userId, "Only an Admin can switch how a sheet is counted.");
  const s = await openSheet(sql, input.sheetId);
  if (s.kind !== "equipment") throw new Error("Only an equipment sheet can switch how it's counted.");
  if (s.mode === input.mode) return;
  // One statement: the check, the switch and the emptying see the same sheet.
  const [r] = await sql.query<{ switched: number }>(
    `with untouched as (
       select not exists (select 1 from inventory_lines where sheet_id = $1 and (qty is not null or state is not null)) as ok
     ),
     upd as (
       update inventory_sheets set mode = $2 where id = $1 and (select ok from untouched) and ${OPEN_SHEET_SQL("$1")} returning id
     ),
     del as (
       delete from inventory_lines where sheet_id = $1 and exists (select 1 from upd) returning 1
     )
     select (select count(*) from upd)::int as switched, (select count(*) from del)::int as removed`,
    [input.sheetId, input.mode],
  );
  if (!r?.switched) throw new Error("Clear the sheet first: someone has counted on it.");
  await fillSheet(sql, { ...s, mode: input.mode });
}

const sheetIdInput = z.object({ sheetId: z.number().int().positive() });

export const getInventorySheet = createServerFn({ method: "GET" })
  .middleware([deskMiddleware])
  .validator(sheetIdInput)
  .handler(async ({ data, context }) => {
    const sql = await ready();
    return { ...(await loadSheet(sql, data.sheetId)), canCount: await canCount(sql, context.userId), canAdmin: await canReviewNames(sql, context.userId) };
  });

export const saveInventoryLine = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator(saveInput)
  .handler(async ({ data, context }) => saveLine(await ready(), context.userId, data));

export const searchInventoryItems = createServerFn({ method: "GET" })
  .middleware([deskMiddleware])
  .validator(z.object({ q: z.string().max(80) }))
  .handler(async ({ data }) => searchCountItems(await ready(), data.q));

export const addInventoryItem = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator(z.object({ sheetId: z.number().int().positive(), billingItemId: z.number().int().positive() }))
  .handler(async ({ data, context }) => addItemLine(await ready(), context.userId, data));

export const addInventoryFreeText = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator(
    z.object({
      sheetId: z.number().int().positive(),
      description: z.string().max(200),
      partNumber: z.string().max(80).nullable(),
      qty: z.number().int().min(0).max(9_999_999).nullable(),
    }),
  )
  .handler(async ({ data, context }) => addFreeLine(await ready(), context.userId, data));

export const addInventoryFoundMachine = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator(
    z.object({
      sheetId: z.number().int().positive(),
      model: z.string().max(120),
      serial: z.string().max(80).nullable(),
      spot: z.string().max(40).nullable(),
      note: z.string().max(200).nullable(),
    }),
  )
  .handler(async ({ data, context }) => addFoundMachine(await ready(), context.userId, data));

export const setInventorySheetDone = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator(z.object({ sheetId: z.number().int().positive(), done: z.boolean() }))
  .handler(async ({ data, context }) => setSheetDone(await ready(), context.userId, data));

export const setInventorySheetMode = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator(z.object({ sheetId: z.number().int().positive(), mode: z.enum(["item", "list"]) }))
  .handler(async ({ data, context }) => setSheetMode(await ready(), context.userId, data));

export const removeInventoryLine = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator(z.object({ lineId: z.number().int().positive() }))
  .handler(async ({ data, context }) => removeAddedLine(await ready(), context.userId, data));

export const clearInventorySheet = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator(sheetIdInput)
  .handler(async ({ data, context }) => clearSheet(await ready(), context.userId, data));

/** The catalog's live model names, for "Found a machine not on the list". */
export async function loadEquipmentModels(sql: Sql): Promise<string[]> {
  return (await sql.query<{ name: string }>("select name from directory_equipment where archived = false and coalesce(btrim(name), '') <> '' order by lower(name)")).map((r) => r.name);
}

export const listInventoryModelNames = createServerFn({ method: "GET" })
  .middleware([deskMiddleware])
  .handler(async () => loadEquipmentModels(await ready()));
