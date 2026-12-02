/**
 * The number to enter in NetSuite for each item on a year-end count (Chuy, 12/1). Pure: the server reads the lines,
 * pulls and Lease / Loan, and this adds them up, so the export and the tests share one rule.
 *
 *   Enter in NetSuite = Counted + Lease / Loan units + unbilled pulls from before the count − billed pulls from after it
 *
 * - An unbilled pull from before the count (or the same day, or one no sheet counted) was off the shelf when counted
 *   but NetSuite will only take it off when the bill posts: add it back.
 * - A billed pull from after the count was on the shelf when counted, and NetSuite already took it off: take it off.
 * - A billed pull from before, or an unbilled one from after, needs nothing.
 * - Lease / Loan goes into the item's number only, never into a location's.
 */
import type { LeaseLoan } from "./inventory-lease.ts";
import type { Pull } from "./inventory-pulls.ts";
import type { SheetKind, StockClass } from "./inventory.ts";

export type CountedLine = { sheetId: number; location: string; kind: SheetKind; partId: number; qty: number };

export type LocationTotal = { counted: number; addBack: number; takeOff: number; enter: number };

export type ItemTotal = {
  partId: number;
  bySheet: Record<number, number>;
  byLocation: Record<string, LocationTotal>;
  counted: number;
  leaseLoan: number;
  addBack: number;
  takeOff: number;
  enter: number;
  flags: string[];
  /** Sheets with a line for this item that nobody counted (blank, not 0). */
  notCountedOn: number[];
};

export const FLAGS = {
  sameDay: "Same day — check",
  big: "100 or more",
  changed: "Changed 10× or by 100+",
  twoKinds: "Counted on parts room and equipment sheets",
  notCounted: "Not counted on any sheet",
  belowZero: "Below 0 — check",
  /** Followed by the sheet names: "Not counted on: Houston parts room". */
  partly: "Not counted on: ",
} as const;

const round = (n: number) => Math.round(n * 100) / 100;

/** Whether a pull changes the number: +1 adds it back, −1 takes it off, 0 needs nothing. */
export function pullEffect(p: Pick<Pull, "billed" | "when">): 1 | -1 | 0 {
  if (!p.billed && p.when !== "after") return 1;
  if (p.billed && p.when === "after") return -1;
  return 0;
}

/**
 * A line that moved 10× or by 100 or more against the workbook's last number. Against 0, 10 or more counts as 10× (40 on
 * the workbook and an empty bin is worth a look; 9 isn't) (review, 12/2).
 */
export function changedALot(qty: number, was: number): boolean {
  if (Math.abs(qty - was) >= 100) return true;
  if (qty <= 0 || was <= 0) return Math.max(qty, was) >= 10;
  return Math.max(qty, was) >= 10 * Math.min(qty, was);
}

export type UncountedLine = { sheetId: number; partId: number };

/**
 * Per item: every item with a counted line, a line left blank, a pull that changes its number, or Lease / Loan units.
 * `workbook` holds the workbook's last number per line, keyed `${sheetId}:${partId}`. A blank line adds nothing, but
 * its item's row names the sheet, so the admin never types a total over a bin nobody counted (review, 12/2).
 */
export function countTotals(
  lines: CountedLine[],
  pulls: Pull[],
  lease: LeaseLoan,
  workbook: Map<string, number>,
  opts: { blanks?: UncountedLine[]; sheetNames?: Record<number, string> } = {},
): ItemTotal[] {
  const items = new Map<number, ItemTotal & { kinds: Set<SheetKind>; sameDay: boolean; changed: boolean }>();
  const item = (partId: number) => {
    let t = items.get(partId);
    if (!t) {
      t = { partId, bySheet: {}, byLocation: {}, counted: 0, leaseLoan: 0, addBack: 0, takeOff: 0, enter: 0, flags: [], notCountedOn: [], kinds: new Set(), sameDay: false, changed: false };
      items.set(partId, t);
    }
    return t;
  };
  const at = (t: ItemTotal, location: string) => (t.byLocation[location] ??= { counted: 0, addBack: 0, takeOff: 0, enter: 0 });

  for (const l of lines) {
    const t = item(l.partId);
    t.bySheet[l.sheetId] = round((t.bySheet[l.sheetId] ?? 0) + l.qty);
    t.counted += l.qty;
    at(t, l.location).counted += l.qty;
    if (l.qty > 0) t.kinds.add(l.kind);
  }
  for (const b of opts.blanks ?? []) {
    const t = item(b.partId);
    if (!t.notCountedOn.includes(b.sheetId)) t.notCountedOn.push(b.sheetId);
  }
  for (const [key, was] of workbook) {
    const [sheetId, partId] = key.split(":").map(Number);
    const t = items.get(partId!);
    const qty = t?.bySheet[sheetId!];
    if (t && qty != null && changedALot(qty, was)) t.changed = true;
  }
  for (const p of pulls) {
    const effect = pullEffect(p);
    if (effect === 0 && !(p.when === "same" && items.has(p.partId))) continue;
    const t = item(p.partId);
    if (p.when === "same") t.sameDay = true;
    if (effect === 1) {
      t.addBack += p.qty;
      at(t, p.location).addBack += p.qty;
    } else if (effect === -1) {
      t.takeOff += p.qty;
      at(t, p.location).takeOff += p.qty;
    }
  }
  for (const [partId, units] of lease.byItem) item(partId).leaseLoan += units;

  const out: ItemTotal[] = [];
  for (const t of items.values()) {
    const counted = Object.keys(t.bySheet).length > 0;
    t.counted = round(t.counted);
    t.addBack = round(t.addBack);
    t.takeOff = round(t.takeOff);
    t.enter = round(t.counted + t.leaseLoan + t.addBack - t.takeOff);
    for (const loc of Object.values(t.byLocation)) {
      loc.counted = round(loc.counted);
      loc.addBack = round(loc.addBack);
      loc.takeOff = round(loc.takeOff);
      loc.enter = round(loc.counted + loc.addBack - loc.takeOff);
    }
    if (t.enter < 0) t.flags.push(FLAGS.belowZero);
    if (t.sameDay) t.flags.push(FLAGS.sameDay);
    if (t.counted >= 100) t.flags.push(FLAGS.big);
    if (t.changed) t.flags.push(FLAGS.changed);
    if (t.kinds.has("parts") && t.kinds.has("equipment")) t.flags.push(FLAGS.twoKinds);
    if (!counted && (t.addBack || t.takeOff || t.notCountedOn.length)) t.flags.push(FLAGS.notCounted);
    else if (counted && t.notCountedOn.length) t.flags.push(FLAGS.partly + t.notCountedOn.map((id) => opts.sheetNames?.[id] ?? `sheet ${id}`).join(", "));
    const { kinds: _k, sameDay: _s, changed: _c, ...total } = t;
    out.push(total);
  }
  return out.sort((a, b) => a.partId - b.partId);
}

/** A line on the count as the server reads it, before it's placed on an item. */
export type CountLineRow = {
  sheetId: number;
  location: string;
  sheetKind: SheetKind;
  itemId: number | null;
  /** The machine's model (a listed or found machine), to place it through model → item. */
  model: string | null;
  stockClass: StockClass | null;
  qty: number | null;
};

/**
 * The counted lines that go into the totals: a blank line isn't a count; a machine counts toward its model's item
 * (a model with no item waits under "Needs an item"); a machine that isn't Katz stock is checked off but never totalled;
 * a refurb is Katz's own. Free-text lines ("Not in KatzDesk") name no item and are listed apart.
 */
export function toCountedLines(rows: CountLineRow[], modelItems: Map<string, number>): CountedLine[] {
  const out: CountedLine[] = [];
  for (const r of rows) {
    if (r.qty == null || r.stockClass === "not-katz") continue;
    const partId = r.itemId ?? (r.model ? modelItems.get(r.model.trim().toLowerCase()) : undefined);
    if (partId == null) continue;
    out.push({ sheetId: r.sheetId, location: r.location, kind: r.sheetKind, partId, qty: r.qty });
  }
  return out;
}

/** The lines nobody counted (blank), placed on their item the way `toCountedLines` places counted ones. */
export function uncountedLines(rows: CountLineRow[], modelItems: Map<string, number>): UncountedLine[] {
  const out: UncountedLine[] = [];
  for (const r of rows) {
    if (r.qty != null || r.stockClass === "not-katz") continue;
    const partId = r.itemId ?? (r.model ? modelItems.get(r.model.trim().toLowerCase()) : undefined);
    if (partId != null) out.push({ sheetId: r.sheetId, partId });
  }
  return out;
}
