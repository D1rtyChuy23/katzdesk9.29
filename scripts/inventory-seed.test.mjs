// Filling vehicle sheets and the parts room from the Inventory - Technician Stock workbook (Chuy, 12/1): headers by
// name, prefixes dropped, text counts flagged; matched by SKU then MPN; applied twice adds once; a counted line is never
// changed; machine items stay off the parts room. Made-up workbook rows and parts.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import * as XLSX from "xlsx";
import { inventoryDb } from "./inventory-test-db.mjs";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ??= "postgres://127.0.0.1:9/unused";
const S = await import("../src/lib/ops/inventory-seed.ts");
const SA = await import("../src/lib/ops/inventory-seed-api.ts");
const A = await import("../src/lib/ops/inventory-api.ts");

const HEAD = ["Item", "Item Name", "Description", "Preferred Vendor", "Warehouse", "Elias - #16", "Ryan - #46", "Charles - E350", "Oliver - #24", "Josh - #26", "Bill - DFW", "Lance - SA/ATX"];

/** A workbook as Excel would hand it over: a title row, then the header, then items. */
function book(tabs) {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(tabs)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  return S.bookTabs(XLSX.read(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }), { type: "buffer" }), XLSX.utils);
}

test("headers by name, prefixes dropped, text counts flagged, Elias ignored", () => {
  const reordered = ["Warehouse", "Item", "Ryan - #46", "Description", "Elias - #16"];
  const tabs = book({
    "Parts - Water Filters": [["Inventory - Technician Stock"], HEAD, ["PARTS:RAN23000066", "RAN23000066", "Gasket", "Rancilio", 4, 9, 2, 0, null, "l", null, "`"]],
    "Accessories - Equipment": [reordered, [3, "EQUIPMENT : ZZE-1", 1, "Brewer", 5]],
    "Not Listed": [HEAD, ["ZZN-1", "ZZN-1", "Odd", null, "1`", null, "=-Q10", null, null, null, 2, null]],
  });
  const { rows, problems, missingTabs } = S.parseStockWorkbook(tabs);
  assert.deepEqual(missingTabs, []);
  const key = (r) => `${r.column}|${r.code}|${r.qty}`;
  assert.deepEqual(rows.map(key).sort(), ["Bill - DFW|ZZN-1|2", "Ryan - #46|RAN23000066|2", "Ryan - #46|ZZE-1|1", "Warehouse|RAN23000066|4", "Warehouse|ZZE-1|3"].sort());
  assert.deepEqual(problems.map((p) => [p.tab, p.column, p.code, p.value]).sort(), [
    ["Not Listed", "Ryan - #46", "ZZN-1", "=-Q10"],
    ["Not Listed", "Warehouse", "ZZN-1", "1`"],
    ["Parts - Water Filters", "Josh - #26", "RAN23000066", "l"],
    ["Parts - Water Filters", "Lance - SA/ATX", "RAN23000066", "`"],
  ]);
  assert.ok(!rows.some((r) => r.column === "Elias - #16"));
  assert.deepEqual(S.parseStockWorkbook({ Other: [["x"]] }).missingTabs, S.SEED_TABS);
});

async function counted(db) {
  const plans = (await A.loadInventoryState(db.sql, "u-boss")).plans;
  const { countId } = await A.startCount(db.sql, "u-boss", { name: "2026 Year-End", sheets: plans });
  const sheets = await db.query("select id, name from inventory_sheets where count_id = $1", [countId]);
  return { countId, id: (name) => sheets.find((s) => s.name === name).id };
}

test("preview matches by SKU then MPN; a shared key or an unknown code is unmatched", async () => {
  const db = await inventoryDb();
  try {
    const gasket = await db.part("RAN23000066");
    const byMpn = await db.part("ZZ-SKU-9");
    await db.query("update billing_items set mfr_part = 'MFR-77' where id = $1", [byMpn]);
    await db.part("ZZDUP-A");
    await db.part("ZZDUP-B");
    await db.query("update billing_items set mfr_part = 'SHARED-1' where sku in ('ZZDUP-A', 'ZZDUP-B')");
    const { countId, id } = await counted(db);
    const p = await SA.previewSeed(db.sql, countId, [
      { column: "Ryan - #46", code: "RAN23000066", qty: 2 },
      { column: "Ryan - #46", code: "mfr 77", qty: 1 },
      { column: "Ryan - #46", code: "SHARED-1", qty: 1 },
      { column: "Ryan - #46", code: "NOPE-1", qty: 1 },
    ]);
    const ryan = p.bySheet.find((s) => s.sheetId === id("Ryan Gloria's vehicle"));
    assert.deepEqual([ryan.add, ryan.already], [2, 0]);
    assert.deepEqual(p.unmatched.map((u) => u.code).sort(), ["NOPE-1", "SHARED-1"]);
    assert.ok(gasket);
  } finally {
    await db.pg.close();
  }
});

test("apply twice adds once; a counted line is never changed; machine items stay off the parts room", async () => {
  const db = await inventoryDb();
  try {
    const gasket = await db.part("RAN23000066");
    const filter = await db.part("ZZF-1", { item_class: "Water Filters" });
    const brewer = await db.part("ZZE-1", { kind: "equipment", item_class: "Equipment" });
    await db.query("insert into inventory_model_items (model, billing_item_id, set_by) values ('ZZ Brewer', $1, 'boss')", [brewer]);
    const { countId, id } = await counted(db);
    const rows = [
      { column: "Warehouse", code: "RAN23000066", qty: 4 },
      { column: "Warehouse", code: "ZZE-1", qty: 3 },
      { column: "Ryan - #46", code: "RAN23000066", qty: 2 },
      { column: "Ryan - #46", code: "ZZF-1", qty: 6 },
    ];
    await assert.rejects(SA.applySeed(db.sql, "u-wh", countId, rows), /Only an Admin/);
    const preview = await SA.previewSeed(db.sql, countId, rows);
    assert.deepEqual(preview.machineItems.map((m) => m.code), ["ZZE-1"]);
    const first = await SA.applySeed(db.sql, "u-boss", countId, rows);
    assert.equal(first.added, 3);
    const lines = async (name) => db.query("select billing_item_id, workbook_qty, qty, source from inventory_lines where sheet_id = $1 order by billing_item_id", [id(name)]);
    assert.deepEqual((await lines("Houston parts room")).map((l) => [l.billing_item_id, l.workbook_qty]), [[gasket, 4]]);
    const van = await lines("Ryan Gloria's vehicle");
    assert.deepEqual(van.map((l) => [l.billing_item_id, l.workbook_qty, l.source]), [[gasket, 2, "workbook"], [filter, 6, "workbook"]]);
    // Ryan counts the gasket, then the seed runs again with other numbers.
    const [line] = await db.query("select id from inventory_lines where sheet_id = $1 and billing_item_id = $2", [id("Ryan Gloria's vehicle"), gasket]);
    await A.saveLine(db.sql, "u-ryan", { lineId: line.id, qty: 7, seenAt: null });
    const second = await SA.applySeed(db.sql, "u-boss", countId, rows.map((r) => ({ ...r, qty: r.qty + 10 })));
    assert.equal(second.added, 0);
    const after = await lines("Ryan Gloria's vehicle");
    assert.deepEqual(after.map((l) => [l.billing_item_id, l.qty, l.workbook_qty]), [[gasket, 7, 2], [filter, null, 16]]);
  } finally {
    await db.pg.close();
  }
});

test("Brandon has no column; a column with no sheet is listed; a closed count refuses the seed", async () => {
  const db = await inventoryDb();
  try {
    await db.part("ZZF-1", { item_class: "Water Filters" });
    await db.part("ZZP-VAN");
    await db.ticketWithPart("Brandon Chappell", "ZZP-VAN", 20);
    const { countId, id } = await counted(db);
    await db.query("delete from inventory_sheets where id = $1", [id("Lance Oden's vehicle")]);
    const p = await SA.previewSeed(db.sql, countId, [
      { column: "Lance - SA/ATX", code: "ZZF-1", qty: 1 },
      { column: "Ryan - #46", code: "ZZF-1", qty: 1 },
    ]);
    assert.deepEqual(p.noSheet, ["Lance - SA/ATX"]);
    await SA.applySeed(db.sql, "u-boss", countId, [{ column: "Ryan - #46", code: "ZZF-1", qty: 1 }]);
    const brandon = await db.query("select source from inventory_lines where sheet_id = $1", [id("Brandon Chappell's vehicle")]);
    assert.deepEqual(brandon.map((l) => l.source), ["history"]);
    await db.query("update inventory_counts set status = 'closed', closed_at = now(), closed_by = 'boss' where id = $1", [countId]);
    await assert.rejects(SA.applySeed(db.sql, "u-boss", countId, [{ column: "Ryan - #46", code: "ZZF-1", qty: 1 }]), /This count is closed/);
  } finally {
    await db.pg.close();
  }
});
