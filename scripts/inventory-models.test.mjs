// Which NetSuite item a warehouse machine model counts as (Chuy, 12/1): suggestions from account machines' Part #, an
// Admin sets or clears it, and a model with none reads "Needs an item". Made-up models and parts.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { inventoryDb } from "./inventory-test-db.mjs";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ??= "postgres://127.0.0.1:9/unused";
const M = await import("../src/lib/ops/inventory-models.ts");

async function unit(db, model, partNumber) {
  await db.query("insert into account_equipment (customer, catalog_model, equipment_name, part_number, ownership) values ('ZZ Diner', $1, $1, $2, 'Loaned')", [model, partNumber]);
}

test("suggestions come from account machines' Part #", async () => {
  const db = await inventoryDb();
  try {
    const one = await db.part("ZZB-1", { kind: "equipment", item_class: "Equipment" });
    await db.part("ZZB-2", { kind: "equipment", item_class: "Equipment" });
    await db.machine("ZZ Brewer", "barn-back");
    await db.machine("ZZ Brewer", "front-lobby", "deployed");
    for (const pn of ["ZZB-1", "zzb 1", "ZZB-1", "ZZB-2"]) await unit(db, "ZZ Brewer", pn);
    const rows = await M.loadModelItems(db.sql);
    const brewer = rows.find((r) => r.model === "ZZ Brewer");
    assert.deepEqual(brewer, { model: "ZZ Brewer", machines: 2, itemId: null, itemLabel: null, suggestion: { itemId: one, label: "ZZB-1 · Part ZZB-1", fromUnits: 3 }, why: null });
  } finally {
    await db.pg.close();
  }
});

test("a tie or an unknown Part # gives no suggestion", async () => {
  const db = await inventoryDb();
  try {
    await db.part("ZZG-1", { kind: "equipment", item_class: "Equipment" });
    await db.part("ZZG-2", { kind: "equipment", item_class: "Equipment" });
    await db.machine("ZZ Grinder", "barn-back");
    await db.machine("ZZ Kettle", "barn-back");
    await unit(db, "ZZ Grinder", "ZZG-1");
    await unit(db, "ZZ Grinder", "ZZG-2");
    await unit(db, "ZZ Kettle", "NOT-IN-CATALOG");
    const rows = await M.loadModelItems(db.sql);
    assert.equal(rows.find((r) => r.model === "ZZ Grinder").suggestion, null);
    assert.equal(rows.find((r) => r.model === "ZZ Kettle").suggestion, null);
  } finally {
    await db.pg.close();
  }
});

test("set, change and clear; only an Admin can; Needs an item comes first", async () => {
  const db = await inventoryDb();
  try {
    const one = await db.part("ZZB-1", { kind: "equipment", item_class: "Equipment" });
    const two = await db.part("ZZB-2", { kind: "equipment", item_class: "Equipment" });
    await db.machine("ZZ Brewer", "barn-back");
    await db.machine("ZZ Airpot", "barn-back", "ready", { qty: 33 });
    await assert.rejects(M.setModelItem(db.sql, "u-wh", { model: "ZZ Brewer", billingItemId: one }), /Only an Admin/);
    await M.setModelItem(db.sql, "u-boss", { model: "ZZ Brewer", billingItemId: one });
    await M.setModelItem(db.sql, "u-boss", { model: " zz brewer ", billingItemId: two });
    let rows = await M.loadModelItems(db.sql);
    assert.deepEqual(rows.map((r) => [r.model, r.itemId]), [["ZZ Airpot", null], ["ZZ Brewer", two]]);
    assert.equal((await M.modelItemFor(db.sql)).get("zz brewer"), two);
    await M.setModelItem(db.sql, "u-boss", { model: "ZZ Brewer", billingItemId: null });
    rows = await M.loadModelItems(db.sql);
    assert.equal(rows.find((r) => r.model === "ZZ Brewer").itemId, null);
    assert.equal((await db.query("select count(*)::int as n from inventory_model_items"))[0].n, 0);
    await assert.rejects(M.setModelItem(db.sql, "u-boss", { model: "ZZ Brewer", billingItemId: 999999 }), /That item isn't counted/);
  } finally {
    await db.pg.close();
  }
});

test("tying a model takes that item's uncounted lines off the parts room; a counted one stays (review, 12/1)", async () => {
  const db = await inventoryDb();
  try {
    const brewer = await db.part("ZZE-1", { kind: "equipment", item_class: "Equipment", rack: "Z", shelf: "1", bin: "1" });
    const grinder = await db.part("ZZE-2", { kind: "equipment", item_class: "Equipment", rack: "Z", shelf: "1", bin: "2" });
    await db.machine("ZZ Brewer", "barn-back");
    await db.machine("ZZ Grinder", "barn-back");
    const A = await import("../src/lib/ops/inventory-api.ts");
    const plans = (await A.loadInventoryState(db.sql, "u-boss")).plans;
    const { countId } = await A.startCount(db.sql, "u-boss", { name: "2026 Year-End", sheets: plans });
    const [room] = await db.query("select id from inventory_sheets where count_id = $1 and kind = 'parts'", [countId]);
    const lines = async () => (await db.query("select billing_item_id, qty from inventory_lines where sheet_id = $1 order by billing_item_id", [room.id])).map((l) => [l.billing_item_id, l.qty]);
    assert.deepEqual(await lines(), [[brewer, null], [grinder, null]]);
    const [g] = await db.query("select id from inventory_lines where sheet_id = $1 and billing_item_id = $2", [room.id, grinder]);
    await A.saveLine(db.sql, "u-wh", { lineId: g.id, qty: 1, seenAt: null });
    await M.setModelItem(db.sql, "u-boss", { model: "ZZ Brewer", billingItemId: brewer });
    await M.setModelItem(db.sql, "u-boss", { model: "ZZ Grinder", billingItemId: grinder });
    assert.deepEqual(await lines(), [[grinder, 1]]);
  } finally {
    await db.pg.close();
  }
});

test("a model name matches account machines regardless of case and punctuation (12/2)", async () => {
  const db = await inventoryDb();
  try {
    const one = await db.part("ZZB-1", { kind: "equipment", item_class: "Equipment" });
    await db.machine("ZZ Brewer CBS-2131", "barn-back");
    await unit(db, "zz brewer cbs 2131", "ZZB-1");
    const row = (await M.loadModelItems(db.sql)).find((r) => r.model === "ZZ Brewer CBS-2131");
    assert.equal(row.suggestion?.itemId, one);
  } finally {
    await db.pg.close();
  }
});

test("each untied model says why it has no suggestion (12/2)", async () => {
  const db = await inventoryDb();
  try {
    await db.part("ZZG-1", { kind: "equipment", item_class: "Equipment" });
    await db.part("ZZG-2", { kind: "equipment", item_class: "Equipment" });
    const a = await db.part("ZZS-A", { kind: "equipment", item_class: "Equipment" });
    const b = await db.part("ZZS-B", { kind: "equipment", item_class: "Equipment" });
    await db.query("update billing_items set mfr_part = 'SHARED-1' where id = any($1::int[])", [[a, b]]);
    const tied = await db.part("ZZT-1", { kind: "equipment", item_class: "Equipment" });
    for (const m of ["ZZ Lonely", "ZZ Bare", "ZZ Kettle", "ZZ Shared", "ZZ Grinder", "ZZ Tied", "ZZ Two Unknown"]) await db.machine(m, "barn-back");
    await unit(db, "ZZ Bare", null);
    await unit(db, "ZZ Bare", "  ");
    await unit(db, "ZZ Kettle", "NOT-IN-CATALOG");
    await unit(db, "ZZ Shared", "SHARED-1");
    await unit(db, "ZZ Grinder", "ZZG-1");
    await unit(db, "ZZ Grinder", "ZZG-2");
    await unit(db, "ZZ Two Unknown", "NOPE-1");
    await unit(db, "ZZ Two Unknown", "NOPE-2");
    await db.query("insert into inventory_model_items (model, billing_item_id, set_by) values ('ZZ Tied', $1, 'boss')", [tied]);
    const why = Object.fromEntries((await M.loadModelItems(db.sql)).map((r) => [r.model, r.why]));
    assert.deepEqual(why, {
      "ZZ Bare": "2 account machines of this model, none with a Part #.",
      "ZZ Grinder": "Account machines disagree: ZZG-1 ×1, ZZG-2 ×1.",
      "ZZ Kettle": "Part # NOT-IN-CATALOG isn't a counted item.",
      "ZZ Lonely": "No account machine uses this model name.",
      "ZZ Shared": "Part # SHARED-1 names more than one item.",
      "ZZ Tied": null,
      "ZZ Two Unknown": "Part #s NOPE-1, NOPE-2 aren't counted items.",
    });
  } finally {
    await db.pg.close();
  }
});
