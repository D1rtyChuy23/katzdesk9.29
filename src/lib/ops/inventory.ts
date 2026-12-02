/**
 * Year-end inventory count (Chuy, 12/1): the pure rules. No database here, so pages and tests share them.
 * See docs/superpowers/specs/2026-12-01-inventory-count-design.md.
 */
import { WAREHOUSE_RULES, locationKey } from "./billing-rules.ts";
import { sameTech } from "./tech-match.ts";
import { SITE_LABEL } from "./warehouse.ts";
import { isServiceDeptAccount } from "./warehouse-invoice.ts";

/** The stock groups counts add up under, named as NetSuite names them. KatzDesk keeps them until NetSuite has them. */
export const DEFAULT_LOCATIONS = ["Houston - WH", "Dallas WH", "San Antonio WH"] as const;
export const HOUSTON = DEFAULT_LOCATIONS[0];

export type LocationSettings = { locations: string[]; techLocations: Record<string, string> };

/** Bill McKinley is Dallas WH and Lance Oden San Antonio WH (WAREHOUSE_RULES); everyone else Houston - WH. */
export function defaultLocationSettings(): LocationSettings {
  return {
    locations: [...DEFAULT_LOCATIONS],
    techLocations: Object.fromEntries(WAREHOUSE_RULES.map((r) => [r.tech, r.location])),
  };
}

/** The location a tech's vehicle counts under: the setting for that tech (spelling aside), else Houston - WH. */
export function techLocation(tech: string, s: LocationSettings): string {
  const hit = Object.entries(s.techLocations).find(([name]) => sameTech(name, tech));
  const loc = hit?.[1];
  return loc && s.locations.some((l) => locationKey(l) === locationKey(loc)) ? loc : HOUSTON;
}

/**
 * Each tech's location after the admin edits the list (review, 12/1): the same name (spelling aside) keeps it, a line
 * renamed in its place carries the tech along; a tech whose location is gone is `unplaced`, for the admin to pick.
 */
export function renameTechLocations(
  saved: string[],
  edited: string[],
  techLocations: Record<string, string>,
): { techLocations: Record<string, string>; unplaced: string[] } {
  const out: Record<string, string> = {};
  const unplaced: string[] = [];
  for (const [tech, loc] of Object.entries(techLocations)) {
    const same = edited.find((l) => locationKey(l) === locationKey(loc));
    const i = saved.findIndex((l) => locationKey(l) === locationKey(loc));
    // Carried by position only onto a new name: a line now holding another saved location wasn't renamed (review, 12/2).
    const atI = i >= 0 && edited.length === saved.length ? edited[i] : undefined;
    const renamed = atI && !saved.some((l) => locationKey(l) === locationKey(atI)) ? atI : undefined;
    const next = same ?? renamed;
    if (next) out[tech] = next;
    else unplaced.push(tech);
  }
  return { techLocations: out, unplaced };
}

/** What Close's confirm says isn't finished: "3 of 13 sheets aren't Done and 12 lines aren't counted yet. " (12/2). */
export function closeWarning(sheets: { done: boolean; lines: number; counted: number }[]): string {
  const notDone = sheets.filter((x) => !x.done).length;
  const blank = sheets.reduce((a, x) => a + Math.max(0, x.lines - x.counted), 0);
  const left = [
    notDone ? `${notDone} of ${sheets.length} ${sheets.length === 1 ? "sheet" : "sheets"} ${notDone === 1 ? "isn't" : "aren't"} Done` : "",
    blank ? `${blank} ${blank === 1 ? "line isn't" : "lines aren't"} counted` : "",
  ].filter(Boolean);
  return left.length ? `${left.join(" and ")} yet. ` : "";
}

export type SheetKind = "parts" | "vehicle" | "equipment";
export type SheetMode = "item" | "list";
export type SheetPlan = {
  name: string;
  location: string;
  kind: SheetKind;
  mode: SheetMode;
  site: string | null;
  tech: string | null;
  include: boolean;
};

export const vehicleSheetName = (tech: string): string => `${tech}'s vehicle`;

/** Houston's equipment sites, in the order the team walks them. */
const HOUSTON_SITES = ["barn-back", "barn-front", "front-lobby", "service-room", "production", "training", "staging"] as const;
/** Off by default: the admin decides (Out of State can't be walked like the barns; Jesus Garcia may carry no stock). */
const OFF_BY_DEFAULT_SITES = new Set(["out-of-state"]);
const OFF_BY_DEFAULT_TECHS = ["Jesus Garcia"];
const NOT_A_VEHICLE = ["3rd Party"];

/**
 * The sheets a new count offers: the Houston parts room, one equipment sheet per site (KatzDesk list), and one vehicle
 * per service tech. The techs are the roster's service techs: active and not rebuilds only, the rule `serviceTechs()`
 * in roster.ts uses (repeated here so this file stays free of the database).
 */
export function defaultSheetPlans(techs: { name: string; active: boolean; rebuildsOnly?: boolean }[], s: LocationSettings): SheetPlan[] {
  const equipment = (site: string, location: string): SheetPlan => ({
    name: SITE_LABEL[site] ?? site,
    location,
    kind: "equipment",
    mode: "list",
    site,
    tech: null,
    include: !OFF_BY_DEFAULT_SITES.has(site),
  });
  const vehicles = techs
    .filter((t) => t.active && !t.rebuildsOnly)
    .filter((t) => !NOT_A_VEHICLE.some((n) => sameTech(n, t.name) || n.toLowerCase() === t.name.trim().toLowerCase()))
    .map(
      (t): SheetPlan => ({
        name: vehicleSheetName(t.name),
        location: techLocation(t.name, s),
        kind: "vehicle",
        mode: "item",
        site: null,
        tech: t.name,
        include: !OFF_BY_DEFAULT_TECHS.some((n) => sameTech(n, t.name)),
      }),
    );
  return [
    { name: "Houston parts room", location: HOUSTON, kind: "parts", mode: "item", site: null, tech: null, include: true },
    ...HOUSTON_SITES.map((site) => equipment(site, HOUSTON)),
    equipment("out-of-state", HOUSTON),
    equipment("dallas", "Dallas WH"),
    equipment("san-antonio", "San Antonio WH"),
    ...vehicles,
  ];
}

/** A count box: whole numbers from 0 up; blank is "not counted". Anything else is refused, never corrected. */
export function parseCount(raw: string): { ok: true; qty: number | null } | { ok: false; message: "Numbers only" } {
  const s = String(raw ?? "").trim();
  if (!s) return { ok: true, qty: null };
  if (!/^\d{1,7}$/.test(s)) return { ok: false, message: "Numbers only" };
  return { ok: true, qty: Number(s) };
}

type Bin = { rack: string | null; shelf: string | null; bin: string | null };

/** One bin piece: numbers as numbers ("9" before "10"), letters without case; a blank piece goes after a filled one. */
function comparePiece(a: string | null, b: string | null): number {
  const x = String(a ?? "").trim();
  const y = String(b ?? "").trim();
  if (!x || !y) return x ? -1 : y ? 1 : 0;
  const nx = /^\d+$/.test(x) ? Number(x) : null;
  const ny = /^\d+$/.test(y) ? Number(y) : null;
  if (nx != null && ny != null) return nx - ny;
  return x.localeCompare(y, "en", { numeric: true, sensitivity: "base" });
}

/** Bin order, the way the parts room is walked: rack, then shelf, then bin. An item with no bin goes last. */
export function compareBins(a: Bin | null, b: Bin | null): number {
  const none = (v: Bin | null) => !v || (!v.rack && !v.shelf && !v.bin);
  if (none(a) || none(b)) return none(a) ? (none(b) ? 0 : 1) : -1;
  return comparePiece(a!.rack, b!.rack) || comparePiece(a!.shelf, b!.shelf) || comparePiece(a!.bin, b!.bin);
}

/**
 * Whether a warehouse machine is Katz stock (IN_STOCK in account-equip-edit.ts: no sold_to). A refurb sold to Katz
 * Coffee Service Dept. is Katz's own. Sold to a customer, customer-owned or held for a customer: "Not Katz stock",
 * checked off but never totalled.
 */
export type StockClass = "katz" | "refurb" | "not-katz";
export function machineStockClass(a: {
  sold_to: string | null;
  customer_owned: string | null;
  customer_owned_id: number | null;
  stock_hold: string | null;
  stock_hold_customer: string | null;
}): StockClass {
  if (a.customer_owned_id != null || String(a.customer_owned ?? "").trim()) return "not-katz";
  if (String(a.stock_hold_customer ?? "").trim()) return "not-katz";
  const sold = String(a.sold_to ?? "").trim();
  if (!sold) return "katz";
  return isServiceDeptAccount(sold) ? "refurb" : "not-katz";
}

/** The items a count counts: live, listed, not merged, not trip or labor, any class but Service (no class counts). */
export const COUNTED_ITEM_SQL = (alias: string): string =>
  `(${alias}.active and ${alias}.hidden_at is null and ${alias}.merged_into is null and ${alias}.kind not in ('trip', 'labor') and coalesce(${alias}.item_class, '') <> 'Service')`;

export const CLOSED_MESSAGE = "This count is closed";
export const SAVE_LABELS = { saving: "Saving…", saved: "Saved", failed: "Not saved — tap to retry" } as const;

/**
 * One line's save state on a phone. A weak barn signal must never leave a line reading "Saved" when it isn't:
 * - each send has a number, and only the answer to the latest send can mark the line saved or failed;
 * - a box nobody typed in follows the server (another counter's number shows), and only a typed box sends, so tapping
 *   through a stale box never writes over someone else's count;
 * - a failure keeps the typed number, still to be sent.
 */
export type SaveStatus = "idle" | "saving" | "saved" | "failed";
export type SaveState = { value: string; status: SaveStatus; dirty: boolean; seq: number };
export type SaveEvent =
  | { type: "typed"; value: string }
  | { type: "sent"; seq: number }
  | { type: "saved"; seq: number }
  | { type: "failed"; seq: number }
  | { type: "synced"; value: string }
  /** The box was committed with the number the line already has: nothing to send, nothing left unsaved. */
  | { type: "kept" };

export const freshSaveState = (qty: number | null): SaveState => ({ value: qty == null ? "" : String(qty), status: "idle", dirty: false, seq: 0 });

export function lineSaveState(prev: SaveState, ev: SaveEvent): SaveState {
  switch (ev.type) {
    case "typed":
      return { ...prev, value: ev.value, status: "idle", dirty: true };
    case "sent":
      return { ...prev, status: "saving", seq: ev.seq };
    case "saved":
      return ev.seq === prev.seq && prev.status === "saving" ? { ...prev, status: "saved", dirty: false } : prev;
    case "failed":
      return ev.seq === prev.seq && prev.status === "saving" ? { ...prev, status: "failed", dirty: true } : prev;
    case "synced":
      return prev.dirty || prev.status === "saving" ? prev : { ...prev, value: ev.value };
    case "kept":
      return prev.status === "saving" ? prev : { ...prev, dirty: false };
  }
}

/** Whether a box's number goes to the server: only what someone typed, and only when it differs (or failed before). */
export function shouldSend(state: SaveState, qty: number | null, currentQty: number | null): boolean {
  if (!state.dirty) return false;
  return qty !== currentQty || state.status === "failed";
}

export function saveLabel(status: SaveStatus): string | null {
  return status === "idle" ? null : SAVE_LABELS[status];
}
