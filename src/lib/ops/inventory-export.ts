/**
 * The year-end count as an Excel workbook (Chuy, 12/1), built on demand: the number to enter in NetSuite for every
 * item, how it was reached, and the lists to fix. Billing status is read when the file is built, because it's
 * NetSuite's state when the admin enters the numbers that matters; the Summary says when, and to run Billing Backfill
 * first. Tabs: Summary, Count, By Location, Equipment, Open Pulls, Fix in KatzDesk, Lease Loan issues, Not in KatzDesk
 * (Excel tab names can't hold "/"). Unit cost and value only for cost-visible roles. Reading only: nothing here writes.
 */
import { createServerFn } from "@tanstack/react-start";
import * as XLSX from "xlsx";
import { z } from "zod";
import { getSql, type Sql } from "@/lib/db";
import { canReviewNames, deskMiddleware } from "@/lib/ops/access";
import { locationKey } from "@/lib/ops/billing-rules";
import { canSeeCost } from "@/lib/ops/cost-access";
import { machineStockClass, type SheetKind, type StockClass } from "@/lib/ops/inventory";
import { leaseLoanFor } from "@/lib/ops/inventory-lease";
import { modelItemFor } from "@/lib/ops/inventory-models";
import { locationSpans, needsItem } from "@/lib/ops/inventory-progress";
import { loadPulls, type Pull, type PullWhen } from "@/lib/ops/inventory-pulls";
import { countTotals, pullEffect, toCountedLines, type CountLineRow, type ItemTotal } from "@/lib/ops/inventory-totals";

export const BACKFILL_FIRST = "Run Billing Backfill before entering these numbers: KatzDesk only knows a bill posted once its invoice comes back.";
export const INVENTORY_TABS = ["Summary", "Count", "By Location", "Equipment", "Open Pulls", "Fix in KatzDesk", "Lease Loan issues", "Not in KatzDesk"] as const;
const LEASE = "Lease / Loan";

export type InventoryExportFile = { filename: string; mime: string; base64: string };

type LineRow = {
  id: number;
  sheet_id: number;
  sheet_name: string;
  location: string;
  sheet_kind: SheetKind;
  billing_item_id: number | null;
  asset_id: number | null;
  qty: number | null;
  state: string | null;
  record_qty: number | null;
  workbook_qty: number | null;
  free_description: string | null;
  free_part_number: string | null;
  found_model: string | null;
  found_serial: string | null;
  found_spot: string | null;
  found_note: string | null;
  machine_model: string | null;
  machine_serial: string | null;
  counted_by: string | null;
  counted_at: string | null;
  model: string | null;
  serial: string | null;
  pallet: string | null;
  level: number | null;
  line_no: number | null;
  sold_to: string | null;
  customer_owned: string | null;
  customer_owned_id: number | null;
  stock_hold: string | null;
  stock_hold_customer: string | null;
};

const ISO = (col: string) => `to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
const t = (v: unknown) => String(v ?? "").trim();
const round2 = (n: number) => Math.round(n * 100) / 100;

/** "12/31/2026, 4:05 PM CT": the time in Chicago. */
export function chicagoTime(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const s = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" }).format(d);
  return `${s.replace(/[  ]/g, " ")} CT`;
}

const chicagoDate = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));

const TYPE_LABEL: Record<string, string> = { service: "Service", tlc: "TLC", pm: "PM", install: "Install", rebuild: "Rebuild" };
const WHEN_LABEL: Record<PullWhen, string> = { before: "Before the count", after: "After the count", same: "Same day — check", uncounted: "No sheet counted it" };
const EFFECT_LABEL = { 1: "Added back", [-1]: "Taken off", 0: "" } as const;

const spotText = (r: LineRow) => [t(r.pallet), r.level == null ? "" : String(r.level), r.line_no == null ? "" : String(r.line_no)].filter(Boolean).join("-");

/** Cells in these columns become text (`0123` stays `0123`), as the Parts Usage export does. */
function textCols(sheet: XLSX.WorkSheet, cols: number[], rows: number) {
  for (const c of cols) {
    if (c < 0) continue;
    for (let r = 1; r <= rows; r++) {
      const cell = sheet[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined;
      if (cell) {
        cell.t = "s";
        cell.v = String(cell.v ?? "");
        cell.z = "@";
      }
    }
  }
}

function tab(book: XLSX.WorkBook, name: string, head: string[], rows: (string | number)[][], text: string[], widths: Record<string, number> = {}) {
  const sheet = XLSX.utils.aoa_to_sheet([head, ...rows]);
  textCols(sheet, text.map((h) => head.indexOf(h)), rows.length);
  sheet["!cols"] = head.map((h) => ({ wch: widths[h] ?? Math.max(10, Math.min(40, h.length + 2)) }));
  if (rows.length) sheet["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length, c: head.length - 1 } }) };
  XLSX.utils.book_append_sheet(book, sheet, name);
}

export async function inventoryWorkbook(sql: Sql, countId: number, opts: { showCost: boolean; builtAt: string }): Promise<InventoryExportFile> {
  const c = (
    await sql.query<{ name: string; status: string; opened_at: string; closed_at: string | null; closed_by: string | null; pull_start: string; locations: unknown }>(
      `select name, status, ${ISO("opened_at")} as opened_at, ${ISO("closed_at")} as closed_at, closed_by, pull_start::text as pull_start, locations
         from inventory_counts where id = $1`,
      [countId],
    )
  )[0];
  if (!c) throw new Error("That count isn't there.");
  const sheets = await sql.query<{ id: number; name: string; location: string; kind: SheetKind; done_at: string | null }>(
    `select id, name, location, kind, ${ISO("done_at")} as done_at from inventory_sheets where count_id = $1 order by sort, id`,
    [countId],
  );
  const lines = await sql.query<LineRow>(
    `select l.id, l.sheet_id, s.name as sheet_name, s.location, s.kind as sheet_kind, l.billing_item_id, l.asset_id, l.qty, l.state, l.record_qty,
            l.workbook_qty, l.free_description, l.free_part_number, l.found_model, l.found_serial, l.found_spot, l.found_note,
            l.machine_model, l.machine_serial, l.counted_by, ${ISO("l.counted_at")} as counted_at,
            a.model, a.serial, a.pallet, a.level, a.line_no, a.sold_to, a.customer_owned, a.customer_owned_id, a.stock_hold, a.stock_hold_customer
       from inventory_lines l
       join inventory_sheets s on s.id = l.sheet_id
       left join assets a on a.id = l.asset_id
      where s.count_id = $1
      order by s.sort, s.id, l.id`,
    [countId],
  );
  const [modelItems, pulls, lease, spans, unplaced] = await Promise.all([
    modelItemFor(sql),
    loadPulls(sql, countId),
    leaseLoanFor(sql, countId),
    locationSpans(sql, countId),
    needsItem(sql, countId),
  ]);

  const isMachine = (r: LineRow) => r.billing_item_id == null && (r.asset_id != null || !!t(r.machine_model) || r.state === "found");
  const stockOf = (r: LineRow): StockClass | null =>
    !isMachine(r) ? null : r.asset_id != null ? machineStockClass({ ...r, customer_owned_id: r.customer_owned_id == null ? null : Number(r.customer_owned_id) }) : "katz";
  const rows: CountLineRow[] = lines.map((r) => ({
    sheetId: Number(r.sheet_id),
    location: r.location,
    sheetKind: r.sheet_kind,
    itemId: r.billing_item_id == null ? null : Number(r.billing_item_id),
    model: isMachine(r) ? t(r.model) || t(r.machine_model) || t(r.found_model) || null : null,
    stockClass: stockOf(r),
    qty: r.qty == null ? null : Number(r.qty),
  }));
  const workbook = new Map<string, number>();
  for (const r of lines) if (r.billing_item_id != null && r.workbook_qty != null) workbook.set(`${r.sheet_id}:${r.billing_item_id}`, Number(r.workbook_qty));
  const totals = countTotals(toCountedLines(rows, modelItems), pulls, lease, workbook);

  const ids = [...new Set([...totals.map((x) => x.partId), ...pulls.map((p) => p.partId)])];
  const items = new Map<number, { item: string; sku: string; description: string; itemClass: string; cost: number | null; kind: string }>();
  if (ids.length) {
    for (const b of await sql.query<{ id: number; item: string | null; sku: string; description: string | null; item_class: string | null; cost: string | null; kind: string }>(
      "select id, item, sku, description, item_class, cost::text as cost, kind from billing_items where id = any($1::int[])",
      [ids],
    ))
      items.set(Number(b.id), { item: t(b.item) || b.sku, sku: b.sku, description: t(b.description), itemClass: t(b.item_class), cost: b.cost == null ? null : Number(b.cost), kind: b.kind });
  }
  const info = (id: number) => items.get(id) ?? { item: `#${id}`, sku: "", description: "", itemClass: "", cost: null, kind: "part" };
  const byName = (a: ItemTotal, b: ItemTotal) => info(a.partId).item.localeCompare(info(b.partId).item, "en", { numeric: true, sensitivity: "base" });
  totals.sort(byName);
  const value = (id: number, qty: number) => {
    const cost = info(id).cost;
    return cost == null ? "" : round2(cost * qty);
  };
  const costCols = (id: number, qty: number) => (opts.showCost ? [info(id).cost ?? "", value(id, qty)] : []);

  // Locations in the count's order, then any other a sheet or a pull names.
  const locations = Array.isArray(c.locations) ? c.locations.map(String) : [];
  const addLoc = (l: string) => {
    if (!locations.some((x) => locationKey(x) === locationKey(l))) locations.push(l);
  };
  sheets.forEach((s) => addLoc(s.location));
  totals.forEach((x) => Object.keys(x.byLocation).forEach(addLoc));
  const sameLoc = (a: string, b: string) => locationKey(a) === locationKey(b);
  const groups = locations.map((loc) => ({ loc, sheets: sheets.filter((s) => sameLoc(s.location, loc)) })).filter((g) => g.sheets.length);
  const locTotal = (x: ItemTotal, loc: string) => Object.entries(x.byLocation).find(([k]) => sameLoc(k, loc))?.[1];

  const book = XLSX.utils.book_new();

  // 1. Summary.
  const notDone = (loc: string) => sheets.filter((s) => sameLoc(s.location, loc) && !s.done_at).length;
  const sumHead = ["Location", "Units counted", "Enter in NetSuite", ...(opts.showCost ? ["Value"] : []), "Sheets done", "Sheets not done", "First count", "Last count", "Days", "Check"];
  const sumLoc = (loc: string) => {
    let counted = 0;
    let enter = 0;
    let val = 0;
    for (const x of totals) {
      const l = locTotal(x, loc);
      if (!l) continue;
      counted += l.counted;
      enter += l.enter;
      const v = value(x.partId, l.enter);
      if (typeof v === "number") val += v;
    }
    const span = spans.find((s) => sameLoc(s.location, loc));
    const all = sheets.filter((s) => sameLoc(s.location, loc)).length;
    return [
      loc,
      round2(counted),
      round2(enter),
      ...(opts.showCost ? [round2(val)] : []),
      all - notDone(loc),
      notDone(loc),
      chicagoTime(span?.first ?? null),
      chicagoTime(span?.last ?? null),
      span?.days ?? "",
      span?.flagged ? "Counted over more than 2 days" : "",
    ];
  };
  const leaseUnits = [...lease.byItem.values()].reduce((a, b) => a + b, 0);
  const leaseValue = [...lease.byItem].reduce((a, [id, n]) => a + (typeof value(id, n) === "number" ? (value(id, n) as number) : 0), 0);
  const enterAll = round2(totals.reduce((a, x) => a + x.enter, 0));
  const valueAll = round2(totals.reduce((a, x) => a + (typeof value(x.partId, x.enter) === "number" ? (value(x.partId, x.enter) as number) : 0), 0));
  const fix = fixRows(lines, unplaced);
  const free = lines.filter((r) => r.billing_item_id == null && !isMachine(r));
  const summary: (string | number)[][] = [
    ["Count", c.name],
    ["Opened", chicagoTime(c.opened_at)],
    ["Closed", c.status === "closed" ? `${chicagoTime(c.closed_at)}${c.closed_by ? ` by ${c.closed_by}` : ""}` : "Still open"],
    ["Built at", chicagoTime(opts.builtAt)],
    [BACKFILL_FIRST],
    ["Lease / Loan as of", lease.asOf ? chicagoTime(lease.asOf) : "Read live: the count is still open"],
    ["Open Pulls from", c.pull_start],
    [],
    sumHead,
    ...locations.filter((loc) => sheets.some((s) => sameLoc(s.location, loc)) || totals.some((x) => locTotal(x, loc))).map(sumLoc),
    [LEASE, leaseUnits, leaseUnits, ...(opts.showCost ? [round2(leaseValue)] : [])],
    ["All locations", round2(totals.reduce((a, x) => a + x.counted, 0)), enterAll, ...(opts.showCost ? [valueAll] : []), sheets.length - sheets.filter((s) => !s.done_at).length, sheets.filter((s) => !s.done_at).length],
    [],
    ["Open Pulls", pulls.length],
    ["Open Pulls not billed", pulls.filter((p) => !p.billed).length],
    ["Fix in KatzDesk", fix.length],
    ["Can't place (Lease / Loan)", lease.cantPlace.length],
    ["Ownership not set", lease.notSet.length],
    ["Needs an item", unplaced.length],
    ["Not in KatzDesk", free.length],
    ["Lines not counted", lines.filter((r) => r.qty == null).length],
  ];
  const sumSheet = XLSX.utils.aoa_to_sheet(summary);
  sumSheet["!cols"] = [{ wch: 30 }, { wch: 24 }, { wch: 16 }, { wch: 14 }, { wch: 14 }, { wch: 14 }, { wch: 22 }, { wch: 22 }, { wch: 8 }, { wch: 30 }];
  XLSX.utils.book_append_sheet(book, sumSheet, "Summary");

  // 2. Count: one row per item.
  const countHead = [
    "Item",
    "Part #",
    "Description",
    "Class",
    ...groups.flatMap((g) => [...g.sheets.map((s) => s.name), `${g.loc} subtotal`]),
    "Counted Total",
    LEASE,
    "Open Pulls added back",
    "Billed after count taken off",
    "Enter in NetSuite",
    ...(opts.showCost ? ["Unit Cost", "Value"] : []),
    "Flags",
  ];
  const countRows = totals.map((x) => {
    const i = info(x.partId);
    return [
      i.item,
      i.sku,
      i.description,
      i.itemClass,
      ...groups.flatMap((g) => {
        const cells = g.sheets.map((s) => x.bySheet[s.id] ?? "");
        const any = g.sheets.some((s) => x.bySheet[s.id] != null);
        return [...cells, any ? (locTotal(x, g.loc)?.counted ?? "") : ""];
      }),
      x.counted,
      x.leaseLoan,
      x.addBack,
      x.takeOff,
      x.enter,
      ...costCols(x.partId, x.enter),
      x.flags.join("; "),
    ];
  });
  tab(book, "Count", countHead, countRows, ["Item", "Part #"], { Item: 30, "Part #": 18, Description: 40, Flags: 40 });

  // 3. By Location: one row per item per location, and Lease / Loan as its own row.
  const locHead = ["Location", "Item", "Part #", "Description", "Counted", "Open Pulls added back", "Billed after count taken off", "Enter in NetSuite"];
  const locRows: (string | number)[][] = [];
  for (const loc of locations) {
    for (const x of totals) {
      const l = locTotal(x, loc);
      if (!l) continue;
      const i = info(x.partId);
      locRows.push([loc, i.item, i.sku, i.description, l.counted, l.addBack, l.takeOff, l.enter]);
    }
  }
  for (const x of totals) {
    if (!x.leaseLoan) continue;
    const i = info(x.partId);
    locRows.push([LEASE, i.item, i.sku, i.description, x.leaseLoan, 0, 0, x.leaseLoan]);
  }
  tab(book, "By Location", locHead, locRows, ["Item", "Part #"], { Location: 18, Item: 30, "Part #": 18, Description: 40 });

  // 4. Equipment: Katz Warehouse + Lease / Loan = the item's total, as last year's "Counts by Section".
  const machineIds = new Set(modelItems.values());
  const equipHead = ["Item", "Part #", "Description", "Katz Warehouse units", "Lease / Loan units", "Total", ...(opts.showCost ? ["Unit Cost", "Value"] : [])];
  const equipRows = totals
    .filter((x) => info(x.partId).kind === "equipment" || machineIds.has(x.partId) || x.leaseLoan > 0)
    .map((x) => {
      const i = info(x.partId);
      const total = round2(x.counted + x.leaseLoan);
      return [i.item, i.sku, i.description, x.counted, x.leaseLoan, total, ...costCols(x.partId, total)];
    });
  tab(book, "Equipment", equipHead, equipRows, ["Item", "Part #"], { Item: 30, "Part #": 18, Description: 40 });

  // 5. Open Pulls: every pull since the NetSuite start, and what it does to the number.
  const sheetName = new Map(sheets.map((s) => [Number(s.id), s.name]));
  const pullHead = ["Pull day", "Record", "Customer", "Tech", "Location", "Item", "Part #", "Qty", "Billed", "When", "Compared with", "Counted day", "In the number"];
  const record = (p: Pull) => `${TYPE_LABEL[p.type] ?? p.type} ${p.label ?? `#${p.refId}`}`;
  const pullRows = pulls.map((p) => [
    p.pullDay ?? "",
    record(p),
    p.customer ?? "",
    p.tech ?? "",
    p.location,
    info(p.partId).item,
    info(p.partId).sku,
    p.qty,
    p.billed ? "Yes" : "No",
    WHEN_LABEL[p.when],
    p.sheetId == null ? "" : (sheetName.get(p.sheetId) ?? ""),
    p.countedDay ?? "",
    EFFECT_LABEL[pullEffect(p)],
  ]);
  tab(book, "Open Pulls", pullHead, pullRows, ["Item", "Part #"], { Record: 28, Customer: 30, Item: 30, "Part #": 18, When: 20, "Compared with": 24 });

  // 6. Fix in KatzDesk: machines to fix on the Warehouse page, and models to tie to an item.
  const fixHead = ["Sheet", "Location", "What", "Model", "Serial", "Spot", "Note", "Counted by", "Counted at"];
  tab(book, "Fix in KatzDesk", fixHead, fix, ["Serial"], { Sheet: 24, What: 36, Model: 28, Serial: 18, Note: 30 });

  // 7. Lease Loan issues.
  const issueHead = ["Problem", "Account", "Model", "Serial", "Part #"];
  const issueRows = [
    ...lease.cantPlace.map((u) => ["Can't place", u.account, u.model, u.serial ?? "", u.partNumber ?? ""]),
    ...lease.notSet.map((u) => ["Ownership not set", u.account, u.model, u.serial ?? "", ""]),
  ];
  tab(book, "Lease Loan issues", issueHead, issueRows, ["Serial", "Part #"], { Account: 34, Model: 28, Serial: 18, "Part #": 18 });

  // 8. Not in KatzDesk: free-text items, listed, never totalled.
  const freeHead = ["Sheet", "Location", "Description", "Part #", "Qty", "Counted by", "Counted at"];
  const freeRows = free.map((r) => [r.sheet_name, r.location, t(r.free_description), t(r.free_part_number), r.qty ?? "", r.counted_by ?? "", chicagoTime(r.counted_at)]);
  tab(book, "Not in KatzDesk", freeHead, freeRows, ["Part #"], { Sheet: 24, Description: 40, "Part #": 18 });

  const slug = c.name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "Count";
  return {
    filename: `KatzDesk_Inventory_Count_${slug}_${chicagoDate(opts.builtAt)}.xlsx`,
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    base64: XLSX.write(book, { type: "base64", bookType: "xlsx" }) as string,
  };
}

/** Missing and found machines, bulk rows off their record, and models with no item. The count never fixes a record. */
function fixRows(lines: LineRow[], unplaced: { model: string; machines: number }[]): (string | number)[][] {
  const out: (string | number)[][] = [];
  const at = (r: LineRow) => [r.counted_by ?? "", chicagoTime(r.counted_at)];
  for (const r of lines) {
    if (r.billing_item_id != null) continue;
    const model = t(r.model) || t(r.machine_model);
    const serial = t(r.serial) || t(r.machine_serial);
    if (r.state === "found") out.push([r.sheet_name, r.location, "Found, not on the list", t(r.found_model), t(r.found_serial), t(r.found_spot), t(r.found_note), ...at(r)]);
    else if (r.state === "missing") out.push([r.sheet_name, r.location, "Missing", model, serial, spotText(r), "", ...at(r)]);
    else if ((r.record_qty ?? 1) > 1 && r.qty != null && Number(r.qty) !== Number(r.record_qty))
      out.push([r.sheet_name, r.location, `On record ${r.record_qty}, counted ${r.qty}`, model, serial, spotText(r), "", ...at(r)]);
  }
  for (const m of unplaced) out.push(["", "", "Model has no item: not in any total", m.model, "", "", `${m.machines} on the count`, "", ""]);
  return out;
}

async function ready() {
  const { ensureSeeded } = await import("./seed.server");
  await ensureSeeded();
  return getSql();
}

export const exportInventoryCount = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator(z.object({ countId: z.number().int().positive() }))
  .handler(async ({ data, context }): Promise<InventoryExportFile> => {
    const sql = await ready();
    if (!(await canReviewNames(sql, context.userId))) throw new Error("Only an Admin can download the count.");
    return inventoryWorkbook(sql, data.countId, { showCost: await canSeeCost(sql, context.userId), builtAt: new Date().toISOString() });
  });
