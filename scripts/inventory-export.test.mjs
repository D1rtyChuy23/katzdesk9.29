// The year-end count's Excel export (Chuy, 12/1): the number to enter in NetSuite for every item, with the sheets,
// locations, Lease / Loan, Open Pulls and the lists to fix before or after entering.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import * as XLSX from "xlsx";
import { inventoryDb } from "./inventory-test-db.mjs";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ??= "postgres://127.0.0.1:9/unused";
const A = await import("../src/lib/ops/inventory-api.ts");
const E = await import("../src/lib/ops/inventory-export.ts");
const G = await import("../src/lib/ops/inventory-progress.ts");

const BUILT = "2026-12-31T22:05:00.000Z";
const TABS = ["Summary", "Count", "By Location", "Equipment", "Open Pulls", "Fix in KatzDesk", "Lease Loan issues", "Not in KatzDesk"];

async function started(db, only) {
  const plans = (await A.loadInventoryState(db.sql, "u-boss")).plans.filter((p) => !only || only.includes(p.name));
  const { countId } = await A.startCount(db.sql, "u-boss", { name: "2026 Year-End", sheets: plans });
  const sheets = await db.query("select id, name from inventory_sheets where count_id = $1", [countId]);
  return { countId, sheet: (n) => sheets.find((s) => s.name === n).id };
}

const countLine = (db, sheetId, partId, qty, at = "2026-12-20 10:00:00-06") =>
  db.query(
    `update inventory_lines set qty = $3, counted_at = $4, counted_by = 'ryan' where sheet_id = $1 and billing_item_id = $2`,
    [sheetId, partId, qty, at],
  );

let seq = 0;
async function ticket(db, sku, day, qty, invoice = null) {
  const n = ++seq;
  const [{ id }] = await db.query(
    "insert into service_jobs (kind, call_id, customer, wo, status, received, completed_at, technician) values ('service', $1, 'ZZ Diner', $2, 'Completed', $3, $3, 'Charles Foster') returning id",
    [`C-${n}`, `WO-${n}`, day],
  );
  await db.query("insert into ticket_charges (job_id, item, qty, rate, kind) values ($1, 'PARTS : ' || $2, $3, 10, 'part')", [id, sku, qty]);
  if (invoice) await db.query("insert into ticket_invoices (job_id, ns_invoice, invoice_date, status, total, amount_remaining, source) values ($1, $2, $3, 'Open', 10, 10, 'so')", [id, `INV-${n}`, day]);
  return Number(id);
}

const book = (file) => XLSX.read(Buffer.from(file.base64, "base64"), { type: "buffer" });
const rowsOf = (wb, tab) => XLSX.utils.sheet_to_json(wb.Sheets[tab], { header: 1, defval: "", blankrows: false });

/** A count with one part counted 12, an unbilled pull of 2 from before and a billed pull of 1 from after. */
async function countedOne(db) {
  const p = await db.part("ZZP-1", { rack: "A", shelf: "1", bin: "1" });
  await db.query("update billing_items set cost = 4.5 where id = $1", [p]);
  const grinder = await db.part("ZZE-GR", { kind: "equipment", item_class: "Equipment" });
  await db.query("update billing_items set cost = 900 where id = $1", [grinder]);
  await db.query("insert into account_equipment (customer, catalog_model, equipment_name, ownership, part_number) values ('ZZ Diner', 'ZZ Grinder', 'ZZ Grinder', 'Loaned', 'ZZE-GR')");
  const { countId, sheet } = await started(db, ["Houston parts room", "Barn · back rack", "Ryan Gloria's vehicle"]);
  const room = sheet("Houston parts room");
  await countLine(db, room, p, 12);
  await ticket(db, "ZZP-1", "2026-12-18", 2);
  await ticket(db, "ZZP-1", "2026-12-22", 1, true);
  return { countId, sheet, p, grinder };
}

test("eight tabs in order", async () => {
  const db = await inventoryDb();
  try {
    const { countId } = await countedOne(db);
    const file = await E.inventoryWorkbook(db.sql, countId, { showCost: true, builtAt: BUILT });
    assert.deepEqual(book(file).SheetNames, TABS);
    assert.match(file.filename, /^KatzDesk_Inventory_Count_2026-Year-End_2026-12-31\.xlsx$/);
    assert.equal(file.mime, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  } finally {
    await db.pg.close();
  }
});

test("a Count row adds up", async () => {
  const db = await inventoryDb();
  try {
    const { countId } = await countedOne(db);
    const rows = rowsOf(book(await E.inventoryWorkbook(db.sql, countId, { showCost: true, builtAt: BUILT })), "Count");
    const head = rows[0];
    const col = (name) => {
      const i = head.indexOf(name);
      assert.ok(i >= 0, `column ${name}`);
      return i;
    };
    assert.deepEqual(head.slice(0, 4), ["Item", "Part #", "Description", "Class"]);
    assert.ok(col("Houston parts room") < col("Houston - WH subtotal"), "a location's sheets, then its subtotal");
    const p = rows.find((r) => r[col("Part #")] === "ZZP-1");
    assert.equal(p[col("Item")], "PARTS : ZZP-1");
    assert.equal(p[col("Houston parts room")], 12);
    assert.equal(p[col("Houston - WH subtotal")], 12);
    assert.equal(p[col("Counted Total")], 12);
    assert.equal(p[col("Open Pulls added back")], 2);
    assert.equal(p[col("Billed after count taken off")], 1);
    assert.equal(p[col("Enter in NetSuite")], 13);
    assert.equal(p[col("Unit Cost")], 4.5);
    assert.equal(p[col("Value")], 58.5);
    const g = rows.find((r) => r[col("Part #")] === "ZZE-GR");
    assert.equal(g[col("Lease / Loan")], 1);
    assert.equal(g[col("Enter in NetSuite")], 1);

    const byLoc = rowsOf(book(await E.inventoryWorkbook(db.sql, countId, { showCost: false, builtAt: BUILT })), "By Location");
    const bh = byLoc[0];
    assert.ok(byLoc.some((r) => r[bh.indexOf("Location")] === "Houston - WH" && r[bh.indexOf("Part #")] === "ZZP-1" && r[bh.indexOf("Enter in NetSuite")] === 13));
    assert.ok(byLoc.some((r) => r[bh.indexOf("Location")] === "Lease / Loan" && r[bh.indexOf("Part #")] === "ZZE-GR" && r[bh.indexOf("Enter in NetSuite")] === 1));

    const pulls = rowsOf(book(await E.inventoryWorkbook(db.sql, countId, { showCost: false, builtAt: BUILT })), "Open Pulls");
    assert.equal(pulls.length, 3, "a header and the two pulls");
    const ph = pulls[0];
    assert.deepEqual(
      pulls.slice(1).map((r) => [r[ph.indexOf("Billed")], r[ph.indexOf("When")], r[ph.indexOf("In the number")]]),
      [
        ["No", "Before the count", "Added back"],
        ["Yes", "After the count", "Taken off"],
      ],
    );
  } finally {
    await db.pg.close();
  }
});

test("no cost columns without cost access", async () => {
  const db = await inventoryDb();
  try {
    const { countId } = await countedOne(db);
    const wb = book(await E.inventoryWorkbook(db.sql, countId, { showCost: false, builtAt: BUILT }));
    for (const tab of ["Count", "Equipment"]) {
      const head = rowsOf(wb, tab)[0];
      assert.ok(!head.includes("Unit Cost"), `${tab} has no Unit Cost`);
      assert.ok(!head.includes("Value"), `${tab} has no Value`);
    }
    const summary = rowsOf(wb, "Summary").flat().map(String);
    assert.ok(!summary.includes("Value"));
  } finally {
    await db.pg.close();
  }
});

test("Part # stays text", async () => {
  const db = await inventoryDb();
  try {
    const p = await db.part("0123", { rack: "A", shelf: "1", bin: "1" });
    const { countId, sheet } = await started(db, ["Houston parts room"]);
    await countLine(db, sheet("Houston parts room"), p, 3);
    const wb = book(await E.inventoryWorkbook(db.sql, countId, { showCost: false, builtAt: BUILT }));
    const ws = wb.Sheets.Count;
    const head = rowsOf(wb, "Count")[0];
    const cell = ws[XLSX.utils.encode_cell({ r: 1, c: head.indexOf("Part #") })];
    assert.equal(cell.t, "s");
    assert.equal(cell.v, "0123");
  } finally {
    await db.pg.close();
  }
});

test("the Summary says to run Billing Backfill first", async () => {
  const db = await inventoryDb();
  try {
    const { countId } = await countedOne(db);
    const rows = rowsOf(book(await E.inventoryWorkbook(db.sql, countId, { showCost: true, builtAt: BUILT })), "Summary");
    assert.deepEqual(rows[0].slice(0, 2), ["Count", "2026 Year-End"]);
    assert.equal(rows[1][0], "Opened");
    assert.deepEqual(rows[2].slice(0, 2), ["Closed", "Still open"]);
    assert.deepEqual(rows[3].slice(0, 2), ["Built at", "12/31/2026, 4:05 PM CT"]);
    assert.ok(
      rows.some((r) => r[0] === "Run Billing Backfill before entering these numbers: KatzDesk only knows a bill posted once its invoice comes back."),
      "the exact reminder",
    );
    const head = rows.find((r) => r[0] === "Location");
    assert.ok(head.includes("Value"), "cost access: the value per location");
    const hou = rows.find((r) => r[0] === "Houston - WH");
    assert.equal(hou[head.indexOf("Units counted")], 12);
    assert.equal(hou[head.indexOf("Sheets not done")], 3);
  } finally {
    await db.pg.close();
  }
});

test("missing and found machines, free text, and Lease / Loan issues get their tabs", async () => {
  const db = await inventoryDb();
  try {
    await db.machine("ZZ Brewer", "barn-back", "ready", { serial: "SN-GONE" });
    await db.query("insert into directory_equipment (name) values ('ZZ Grinder')");
    await db.query("insert into account_equipment (customer, catalog_model, equipment_name, ownership, part_number) values ('ZZ Nowhere', 'ZZ Grinder', 'ZZ Grinder', 'Loaned', null)");
    const { countId, sheet } = await started(db, ["Houston parts room", "Barn · back rack"]);
    const barn = sheet("Barn · back rack");
    const listed = (await A.loadSheet(db.sql, barn)).lines[0];
    await A.saveLine(db.sql, "u-ryan", { lineId: listed.id, state: "missing", seenAt: null });
    await A.addFoundMachine(db.sql, "u-ryan", { sheetId: barn, model: "ZZ Grinder", serial: "SN-NEW", spot: "B-2", note: null });
    await A.addFreeLine(db.sql, "u-ryan", { sheetId: sheet("Houston parts room"), description: "Blue gasket", partNumber: "0099", qty: 4 });
    const wb = book(await E.inventoryWorkbook(db.sql, countId, { showCost: false, builtAt: BUILT }));
    const fix = rowsOf(wb, "Fix in KatzDesk");
    const fh = fix[0];
    assert.deepEqual(
      fix.slice(1).map((r) => [r[fh.indexOf("What")], r[fh.indexOf("Model")], r[fh.indexOf("Serial")]]).sort(),
      [
        ["Found, not on the list", "ZZ Grinder", "SN-NEW"],
        ["Missing", "ZZ Brewer", "SN-GONE"],
        ["Model has no item: not in any total", "ZZ Brewer", ""],
        ["Model has no item: not in any total", "ZZ Grinder", ""],
      ].sort(),
    );
    const free = rowsOf(wb, "Not in KatzDesk");
    assert.equal(free[1][free[0].indexOf("Description")], "Blue gasket");
    assert.equal(wb.Sheets["Not in KatzDesk"][XLSX.utils.encode_cell({ r: 1, c: free[0].indexOf("Part #") })].v, "0099");
    const issues = rowsOf(wb, "Lease Loan issues");
    assert.equal(issues[1][issues[0].indexOf("Problem")], "Can't place");
    assert.equal(issues[1][issues[0].indexOf("Account")], "ZZ Nowhere");
  } finally {
    await db.pg.close();
  }
});

test("a closed count keeps its machines as they were at the close (review, 12/2)", async () => {
  const db = await inventoryDb();
  try {
    const g = await db.part("ZZE-G", { kind: "equipment", item_class: "Equipment" });
    const h = await db.part("ZZE-H", { kind: "equipment", item_class: "Equipment" });
    const unit = await db.machine("ZZ Grinder", "barn-back");
    await db.query("insert into inventory_model_items (model, billing_item_id, set_by) values ('ZZ Grinder', $1, 'boss')", [g]);
    const { countId, sheet } = await started(db, ["Houston parts room", "Barn · back rack"]);
    const line = (await A.loadSheet(db.sql, sheet("Barn · back rack"))).lines[0];
    await A.saveLine(db.sql, "u-ryan", { lineId: line.id, state: "there", seenAt: null });
    await G.closeCount(db.sql, "u-boss", { countId });
    // After the close: the unit is sold and the model is tied to another item.
    await db.query("update assets set sold_to = 'ZZ Diner' where id = $1", [unit]);
    await db.query("update inventory_model_items set billing_item_id = $1", [h]);
    const enter = async () => {
      const rows = rowsOf(book(await E.inventoryWorkbook(db.sql, countId, { showCost: false, builtAt: BUILT })), "Count");
      const head = rows[0];
      return Object.fromEntries(rows.slice(1).map((r) => [r[head.indexOf("Part #")], r[head.indexOf("Enter in NetSuite")]]));
    };
    assert.deepEqual(await enter(), { "ZZE-G": 1 }, "as it closed: Katz stock, item G");
    await G.reopenCount(db.sql, "u-boss", { countId });
    assert.deepEqual(await enter(), {}, "reopened, it reads the records again: sold, so not totalled");
  } finally {
    await db.pg.close();
  }
});

test("a line nobody counted shows on its row (review, 12/2)", async () => {
  const db = await inventoryDb();
  try {
    const p = await db.part("ZZP-1", { rack: "A", shelf: "1", bin: "1" });
    await db.part("ZZP-2", { rack: "A", shelf: "1", bin: "2" });
    const { countId, sheet } = await started(db, ["Houston parts room", "Ryan Gloria's vehicle"]);
    await db.query("insert into inventory_lines (sheet_id, billing_item_id, qty, source, counted_at, counted_by) values ($1, $2, 2, 'added', now(), 'ryan')", [sheet("Ryan Gloria's vehicle"), p]);
    const rows = rowsOf(book(await E.inventoryWorkbook(db.sql, countId, { showCost: false, builtAt: BUILT })), "Count");
    const head = rows[0];
    const row = (sku) => rows.find((r) => r[head.indexOf("Part #")] === sku);
    assert.equal(row("ZZP-1")[head.indexOf("Houston parts room")], "not counted");
    assert.equal(row("ZZP-1")[head.indexOf("Ryan Gloria's vehicle")], 2);
    assert.match(row("ZZP-1")[head.indexOf("Flags")], /Not counted on: Houston parts room/);
    assert.ok(row("ZZP-2"), "an item nobody counted has its row");
    assert.match(row("ZZP-2")[head.indexOf("Flags")], /Not counted on any sheet/);
  } finally {
    await db.pg.close();
  }
});

test("the Summary's pull lines say what they count; Lease / Loan isn't a count (review, 12/2)", async () => {
  const db = await inventoryDb();
  try {
    const { countId } = await countedOne(db);
    const n = await ticket(db, "NOT-A-PART-9", "2026-12-19", 3);
    const wb = book(await E.inventoryWorkbook(db.sql, countId, { showCost: false, builtAt: BUILT }));
    const rows = rowsOf(wb, "Summary");
    const line = (label) => rows.find((r) => r[0] === label)?.[1];
    assert.equal(line("Pulls since the NetSuite start (billed or not)"), 2);
    assert.equal(line("Pulls not billed yet"), 1);
    assert.equal(line("Bill lines naming no KatzDesk part"), 1);
    const head = rows.find((r) => r[0] === "Location");
    const lease = rows.find((r) => r[0] === "Lease / Loan");
    assert.equal(lease[head.indexOf("Units counted")], "", "nobody counted Lease / Loan");
    assert.equal(lease[head.indexOf("Enter in NetSuite")], 1);
    const all = rows.find((r) => r[0] === "All locations");
    assert.equal(all[head.indexOf("Units counted")], 12);
    assert.equal(all[head.indexOf("Enter in NetSuite")], 14, "13 for the part + 1 loaned");
    const pulls = rowsOf(wb, "Open Pulls");
    const ph = pulls[0];
    const loose = pulls.find((r) => r[ph.indexOf("Item")] === "PARTS : NOT-A-PART-9");
    assert.ok(loose, `ticket ${n}'s line is listed`);
    assert.equal(loose[ph.indexOf("In the number")], "Not a KatzDesk part: not in any total");
    assert.equal(loose[ph.indexOf("Part #")], "");
    assert.deepEqual(
      pulls.slice(1).map((r) => r[ph.indexOf("Pull day")]),
      ["2026-12-18", "2026-12-19", "2026-12-22"],
      "listed in day order with the pulls",
    );
    const byLoc = rowsOf(wb, "By Location");
    const lh = byLoc[0];
    const leaseRow = byLoc.find((r) => r[lh.indexOf("Location")] === "Lease / Loan");
    assert.equal(leaseRow[lh.indexOf("Counted")], "", "By Location doesn't call Lease / Loan counted either");
    assert.equal(leaseRow[lh.indexOf("Enter in NetSuite")], 1);
  } finally {
    await db.pg.close();
  }
});
