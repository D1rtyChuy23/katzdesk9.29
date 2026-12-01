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
import {
  COUNTED_ITEM_SQL,
  defaultLocationSettings,
  defaultSheetPlans,
  type LocationSettings,
  type SheetKind,
  type SheetMode,
  type SheetPlan,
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
    `select distinct j.technician, f.id as part_id
       from ticket_charges c
       join service_jobs j on j.id = c.job_id
       join billing_items b on lower(btrim(b.item)) = lower(btrim(c.item)) or lower(btrim(b.sku)) = lower(btrim(c.item))
       join billing_items f on f.id = coalesce(b.merged_into, b.id)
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
         insert into inventory_lines (sheet_id, asset_id, record_qty, source)
         select s.id, a.id, a.qty, 'start'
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
    if (/inventory_counts_one_open|duplicate key/i.test(String((e as Error)?.message ?? e))) {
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
