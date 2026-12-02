// Counting on a year-end sheet (Chuy, 12/1): who and when on every save, its history, two phones on one line, There /
// Missing and bulk rows, a closed count, the list/by-item switch, Done, search, and nothing outside the count changing.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { inventoryDb } from "./inventory-test-db.mjs";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ??= "postgres://127.0.0.1:9/unused";
const A = await import("../src/lib/ops/inventory-api.ts");

async function started(db) {
  const plans = (await A.loadInventoryState(db.sql, "u-boss")).plans;
  const { countId } = await A.startCount(db.sql, "u-boss", { name: "2026 Year-End", sheets: plans });
  const sheets = await db.query("select id, name from inventory_sheets where count_id = $1", [countId]);
  const id = (name) => sheets.find((s) => s.name === name).id;
  return { countId, id };
}

const lineOf = (sheet, pred) => sheet.lines.find(pred);

test("a count saves with who and when, keeps its history, and the sheet reads in bin order", async () => {
  const db = await inventoryDb();
  try {
    const b11 = await db.part("ZZP-B11", { rack: "B", shelf: "1", bin: "1" });
    const a210 = await db.part("ZZP-A210", { rack: "A", shelf: "2", bin: "10" });
    const a29 = await db.part("ZZP-A29", { rack: "A", shelf: "2", bin: "9" });
    const { id } = await started(db);
    const room = await A.loadSheet(db.sql, id("Houston parts room"));
    assert.deepEqual(room.lines.map((l) => l.itemId), [a29, a210, b11]);
    const line = room.lines[0];
    assert.equal(line.qty, null);
    let seen = line.countedAt;
    for (const qty of [4, 5, null]) {
      const r = await A.saveLine(db.sql, "u-ryan", { lineId: line.id, qty, seenAt: seen });
      assert.equal(r.alsoCounted, null);
      assert.equal(r.line.qty, qty);
      assert.equal(r.line.countedBy, "ryan");
      seen = r.line.countedAt;
    }
    const hist = await db.query("select old_qty, new_qty, by from inventory_line_history where line_id = $1 order by id", [line.id]);
    assert.deepEqual(hist, [
      { old_qty: null, new_qty: 4, by: "ryan" },
      { old_qty: 4, new_qty: 5, by: "ryan" },
      { old_qty: 5, new_qty: null, by: "ryan" },
    ]);
    await assert.rejects(A.saveLine(db.sql, "u-sales", { lineId: line.id, qty: 1, seenAt: seen }), /Only Admin, Service and Warehouse accounts can count/);
  } finally {
    await db.pg.close();
  }
});

test("two people, one line: the last save wins and the second phone is told", async () => {
  const db = await inventoryDb();
  try {
    await db.part("ZZP-A11", { rack: "A", shelf: "1", bin: "1" });
    await db.query("insert into desk_accounts (user_id, username, approved, is_admin, desk_role) values ('u-a', 'A', true, false, 'service'), ('u-b', 'B', true, false, 'service')");
    const { id } = await started(db);
    const line = (await A.loadSheet(db.sql, id("Houston parts room"))).lines[0];
    const first = await A.saveLine(db.sql, "u-a", { lineId: line.id, qty: 4, seenAt: line.countedAt });
    assert.equal(first.alsoCounted, null);
    const second = await A.saveLine(db.sql, "u-b", { lineId: line.id, qty: 5, seenAt: line.countedAt });
    assert.deepEqual(second.alsoCounted, { by: "A", from: 4, to: 5 });
    assert.equal(second.line.qty, 5);
    // One person's own two saves in a row (Enter, then the box losing focus) never read as someone else's.
    const again = await A.saveLine(db.sql, "u-b", { lineId: line.id, qty: 5, seenAt: line.countedAt });
    assert.equal(again.alsoCounted, null);
  } finally {
    await db.pg.close();
  }
});

test("There / Missing on a machine, a number on a bulk row", async () => {
  const db = await inventoryDb();
  try {
    await db.machine("ZZ Brewer", "barn-back", "ready", { line: 1 });
    await db.machine("ZZ Grinder", "barn-back", "ready", { line: 2 });
    await db.machine("ZZ Carafe", "barn-back", "ready", { line: 3, qty: 36 });
    const { id } = await started(db);
    const barn = await A.loadSheet(db.sql, id("Barn · back rack"));
    const brewer = lineOf(barn, (l) => l.asset?.model === "ZZ Brewer");
    const grinder = lineOf(barn, (l) => l.asset?.model === "ZZ Grinder");
    const carafe = lineOf(barn, (l) => l.asset?.model === "ZZ Carafe");
    assert.deepEqual([brewer.kind, carafe.kind, carafe.asset.recordQty], ["machine", "bulk", 36]);
    assert.equal((await A.saveLine(db.sql, "u-wh", { lineId: brewer.id, state: "there", seenAt: null })).line.qty, 1);
    assert.equal((await A.saveLine(db.sql, "u-wh", { lineId: grinder.id, state: "missing", seenAt: null })).line.qty, 0);
    assert.equal((await A.saveLine(db.sql, "u-wh", { lineId: carafe.id, qty: 30, seenAt: null })).line.qty, 30);
    await assert.rejects(A.saveLine(db.sql, "u-wh", { lineId: brewer.id, qty: 3, seenAt: null }), /There or Missing/);
    await assert.rejects(A.saveLine(db.sql, "u-wh", { lineId: carafe.id, state: "there", seenAt: null }), /How many/);
  } finally {
    await db.pg.close();
  }
});

test("a closed count refuses every write", async () => {
  const db = await inventoryDb();
  try {
    const part = await db.part("ZZP-A11", { rack: "A", shelf: "1", bin: "1" });
    await db.machine("ZZ Brewer", "barn-back");
    const { countId, id } = await started(db);
    const line = (await A.loadSheet(db.sql, id("Houston parts room"))).lines[0];
    await db.query("update inventory_counts set status = 'closed', closed_at = now(), closed_by = 'boss' where id = $1", [countId]);
    const closed = /This count is closed/;
    await assert.rejects(A.saveLine(db.sql, "u-ryan", { lineId: line.id, qty: 1, seenAt: null }), closed);
    await assert.rejects(A.addItemLine(db.sql, "u-ryan", { sheetId: id("Ryan Gloria's vehicle"), billingItemId: part }), closed);
    await assert.rejects(A.addFreeLine(db.sql, "u-ryan", { sheetId: id("Ryan Gloria's vehicle"), description: "Odd part", partNumber: null, qty: 1 }), closed);
    await assert.rejects(A.setSheetDone(db.sql, "u-ryan", { sheetId: id("Houston parts room"), done: true }), closed);
    await assert.rejects(A.setSheetMode(db.sql, "u-boss", { sheetId: id("Barn · back rack"), mode: "item" }), closed);
    await assert.rejects(A.clearSheet(db.sql, "u-boss", { sheetId: id("Barn · back rack") }), closed);
    assert.equal((await A.loadSheet(db.sql, id("Houston parts room"))).sheet.closed, true);
  } finally {
    await db.pg.close();
  }
});

test("the mode switch needs a clear sheet; clear makes the starting lines again", async () => {
  const db = await inventoryDb();
  try {
    await db.machine("ZZ Brewer", "barn-back", "ready", { line: 1 });
    await db.machine("ZZ Grinder", "barn-back", "ready", { line: 2 });
    const { id } = await started(db);
    const barnId = id("Barn · back rack");
    const barn = await A.loadSheet(db.sql, barnId);
    await A.saveLine(db.sql, "u-wh", { lineId: barn.lines[0].id, state: "there", seenAt: null });
    await assert.rejects(A.setSheetMode(db.sql, "u-boss", { sheetId: barnId, mode: "item" }), /Clear the sheet first/);
    await assert.rejects(A.clearSheet(db.sql, "u-wh", { sheetId: barnId }), /Only an Admin/);
    await A.clearSheet(db.sql, "u-boss", { sheetId: barnId });
    const cleared = await A.loadSheet(db.sql, barnId);
    assert.deepEqual([cleared.lines.length, cleared.lines.every((l) => l.qty == null && l.state == null)], [2, true]);
    await A.setSheetMode(db.sql, "u-boss", { sheetId: barnId, mode: "item" });
    const byItem = await A.loadSheet(db.sql, barnId);
    assert.deepEqual([byItem.sheet.mode, byItem.lines.length], ["item", 0]);
    await A.setSheetMode(db.sql, "u-boss", { sheetId: barnId, mode: "list" });
    assert.equal((await A.loadSheet(db.sql, barnId)).lines.length, 2);
    await assert.rejects(A.setSheetMode(db.sql, "u-boss", { sheetId: id("Houston parts room"), mode: "list" }), /Only an equipment sheet/);
  } finally {
    await db.pg.close();
  }
});

test("Done is a marker, not a lock", async () => {
  const db = await inventoryDb();
  try {
    await db.part("ZZP-A11", { rack: "A", shelf: "1", bin: "1" });
    const { id } = await started(db);
    const roomId = id("Houston parts room");
    await A.setSheetDone(db.sql, "u-ryan", { sheetId: roomId, done: true });
    assert.equal((await A.loadSheet(db.sql, roomId)).sheet.done, true);
    const line = (await A.loadSheet(db.sql, roomId)).lines[0];
    await A.saveLine(db.sql, "u-ryan", { lineId: line.id, qty: 2, seenAt: null });
    assert.equal((await A.loadSheet(db.sql, roomId)).sheet.done, false);
  } finally {
    await db.pg.close();
  }
});

test("adding: search finds counted items and marks machine items; free text and found machines", async () => {
  const db = await inventoryDb();
  try {
    const gasket = await db.part("ZZP-GASKET");
    const brewerItem = await db.part("ZZE-BREWER", { kind: "equipment", item_class: "Equipment" });
    await db.part("ZZS-LABOR", { item_class: "Service" });
    await db.query("insert into inventory_model_items (model, billing_item_id, set_by) values ('ZZ Brewer', $1, 'boss')", [brewerItem]);
    await db.query("insert into directory_equipment (name) values ('ZZ Brewer')");
    const { id } = await started(db);
    const found = await A.searchCountItems(db.sql, "zz");
    assert.deepEqual(new Set(found.map((f) => f.sku)), new Set(["ZZP-GASKET", "ZZE-BREWER"]));
    assert.equal(found.find((f) => f.sku === "ZZE-BREWER").machineItem, true);
    const van = id("Ryan Gloria's vehicle");
    const added = await A.addItemLine(db.sql, "u-ryan", { sheetId: van, billingItemId: gasket });
    const again = await A.addItemLine(db.sql, "u-ryan", { sheetId: van, billingItemId: gasket });
    assert.equal(again.id, added.id, "adding an item already on the sheet returns its line");
    const free = await A.addFreeLine(db.sql, "u-ryan", { sheetId: van, description: "Mystery gasket", partNumber: "MG-1", qty: 2 });
    assert.deepEqual([free.kind, free.qty, free.description], ["free", 2, "Mystery gasket"]);
    await assert.rejects(A.addFreeLine(db.sql, "u-ryan", { sheetId: van, description: " ", partNumber: null, qty: 1 }), /Describe the item/);
    const barn = id("Barn · back rack");
    const machine = await A.addFoundMachine(db.sql, "u-wh", { sheetId: barn, model: "ZZ Brewer", serial: "SN-9", spot: "A-1-4", note: null });
    assert.deepEqual([machine.kind, machine.state, machine.qty], ["found", "found", 1]);
    await assert.rejects(A.addFoundMachine(db.sql, "u-wh", { sheetId: barn, model: "Not A Model", serial: null, spot: null, note: null }), /Pick a model from the list/);
  } finally {
    await db.pg.close();
  }
});

test("nothing outside the count changes", async () => {
  const db = await inventoryDb();
  try {
    await db.part("ZZP-A11", { rack: "A", shelf: "1", bin: "1" });
    await db.machine("ZZ Brewer", "barn-back");
    await db.ticketWithPart("Ryan Gloria", "ZZP-A11", 10);
    const snap = async () => {
      const out = {};
      for (const t of ["assets", "account_equipment", "billing_items", "service_jobs", "ticket_charges"]) {
        out[t] = (await db.query(`select count(*)::int as n, md5(coalesce(string_agg(x::text, '|' order by x.id), '')) as h from ${t} x`))[0];
      }
      return out;
    };
    const before = await snap();
    const { id } = await started(db);
    const barn = await A.loadSheet(db.sql, id("Barn · back rack"));
    await A.saveLine(db.sql, "u-wh", { lineId: barn.lines[0].id, state: "missing", seenAt: null });
    const room = await A.loadSheet(db.sql, id("Houston parts room"));
    await A.saveLine(db.sql, "u-wh", { lineId: room.lines[0].id, qty: 3, seenAt: null });
    await A.setSheetDone(db.sql, "u-wh", { sheetId: id("Houston parts room"), done: true });
    await A.clearSheet(db.sql, "u-boss", { sheetId: id("Barn · back rack") });
    assert.deepEqual(await snap(), before);
  } finally {
    await db.pg.close();
  }
});

test("a list sheet takes machines only; a by-item sheet takes no found machine (review, 12/1)", async () => {
  const db = await inventoryDb();
  try {
    const gasket = await db.part("ZZP-GASKET");
    await db.machine("ZZ Brewer", "barn-back");
    await db.query("insert into directory_equipment (name) values ('ZZ Brewer')");
    const { id } = await started(db);
    const barn = id("Barn · back rack");
    await assert.rejects(A.addItemLine(db.sql, "u-wh", { sheetId: barn, billingItemId: gasket }), /counts KatzDesk's machine list/);
    await assert.rejects(A.addFreeLine(db.sql, "u-wh", { sheetId: barn, description: "Odd", partNumber: null, qty: 1 }), /counts KatzDesk's machine list/);
    await A.clearSheet(db.sql, "u-boss", { sheetId: barn });
    await A.setSheetMode(db.sql, "u-boss", { sheetId: barn, mode: "item" });
    await assert.rejects(A.addFoundMachine(db.sql, "u-wh", { sheetId: barn, model: "ZZ Brewer", serial: null, spot: null, note: null }), /counted by item/);
    await A.addItemLine(db.sql, "u-wh", { sheetId: barn, billingItemId: gasket });
  } finally {
    await db.pg.close();
  }
});

test("lines added by mistake can be removed; starting lines can't; adds keep a first history row (review, 12/1)", async () => {
  const db = await inventoryDb();
  try {
    await db.part("ZZP-A11", { rack: "A", shelf: "1", bin: "1" });
    await db.query("insert into directory_equipment (name) values ('ZZ Brewer')");
    await db.machine("ZZ Brewer", "barn-back");
    const { id } = await started(db);
    const van = id("Ryan Gloria's vehicle");
    const free = await A.addFreeLine(db.sql, "u-ryan", { sheetId: van, description: "Mystery gasket", partNumber: null, qty: 2 });
    const twice = await A.addFreeLine(db.sql, "u-ryan", { sheetId: van, description: "Mystery gasket", partNumber: null, qty: 2 });
    assert.deepEqual((await db.query("select new_qty, by from inventory_line_history where line_id = $1", [free.id])), [{ new_qty: 2, by: "ryan" }]);
    await A.removeAddedLine(db.sql, "u-ryan", { lineId: twice.id });
    assert.equal((await A.loadSheet(db.sql, van)).lines.length, 1);
    const found = await A.addFoundMachine(db.sql, "u-wh", { sheetId: id("Barn · back rack"), model: "ZZ Brewer", serial: "SN-9", spot: null, note: null });
    await A.removeAddedLine(db.sql, "u-wh", { lineId: found.id });
    const room = (await A.loadSheet(db.sql, id("Houston parts room"))).lines[0];
    await assert.rejects(A.removeAddedLine(db.sql, "u-ryan", { lineId: room.id }), /Only a line added during the count can be removed/);
    await assert.rejects(A.removeAddedLine(db.sql, "u-sales", { lineId: free.id }), /Only Admin, Service and Warehouse/);
  } finally {
    await db.pg.close();
  }
});

test("a warehouse unit deleted after the start keeps its model and serial on the line (review, 12/1)", async () => {
  const db = await inventoryDb();
  try {
    const unit = await db.machine("ZZ Brewer", "barn-back", "ready", { serial: "SN-77" });
    const { id } = await started(db);
    await db.query("delete from assets where id = $1", [unit]);
    const [line] = (await A.loadSheet(db.sql, id("Barn · back rack"))).lines;
    assert.deepEqual([line.kind, line.description, line.asset.model, line.asset.serial], ["machine", "ZZ Brewer", "ZZ Brewer", "SN-77"]);
    assert.equal((await A.saveLine(db.sql, "u-wh", { lineId: line.id, state: "missing", seenAt: null })).line.qty, 0);
  } finally {
    await db.pg.close();
  }
});

test("two sheets for one tech are refused by name, not as an open count (review, 12/1)", async () => {
  const db = await inventoryDb();
  try {
    await db.part("ZZP-VAN");
    await db.ticketWithPart("Ryan Gloria", "ZZP-VAN", 5);
    const plans = (await A.loadInventoryState(db.sql, "u-boss")).plans;
    const ryan = plans.find((p) => p.tech === "Ryan Gloria");
    await assert.rejects(A.startCount(db.sql, "u-boss", { name: "2026 Year-End", sheets: [...plans, { ...ryan, name: "Ryan again" }] }), /Two sheets for Ryan Gloria/);
  } finally {
    await db.pg.close();
  }
});
