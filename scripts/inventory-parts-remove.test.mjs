// Removing a never-used part while a count has it (review, 12/1): a count's untouched starting lines don't block it; a
// counted line or a warehouse model tied to it is named, so the person is told to hide it instead.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { inventoryDb } from "./inventory-test-db.mjs";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ??= "postgres://127.0.0.1:9/unused";
const A = await import("../src/lib/ops/inventory-api.ts");
const P = await import("../src/lib/ops/parts-api.ts");

test("an uncounted count line doesn't block removing a part; a counted one or a tied model is named", async () => {
  const db = await inventoryDb();
  try {
    const loose = await db.part("ZZP-LOOSE", { rack: "A", shelf: "1", bin: "1" });
    const counted = await db.part("ZZP-COUNTED", { rack: "A", shelf: "1", bin: "2" });
    const tied = await db.part("ZZE-TIED", { kind: "equipment", item_class: "Equipment" });
    await db.query("insert into inventory_model_items (model, billing_item_id, set_by) values ('ZZ Brewer', $1, 'boss')", [tied]);
    const plans = (await A.loadInventoryState(db.sql, "u-boss")).plans;
    const { countId } = await A.startCount(db.sql, "u-boss", { name: "2026 Year-End", sheets: plans });
    const [line] = await db.query("select l.id from inventory_lines l join inventory_sheets s on s.id = l.sheet_id where s.count_id = $1 and l.billing_item_id = $2", [countId, counted]);
    await A.saveLine(db.sql, "u-wh", { lineId: line.id, qty: 3, seenAt: null });
    const part = async (id) => (await db.query("select id, item, sku from billing_items where id = $1", [id]))[0];
    assert.deepEqual(await P.partHistory(db.sql, await part(loose)), []);
    assert.deepEqual(await P.partHistory(db.sql, await part(counted)), ["the inventory count (2026 Year-End)"]);
    assert.deepEqual(await P.partHistory(db.sql, await part(tied)), ["warehouse model ZZ Brewer on the inventory count"]);
    await A.releaseCountLines(db.sql, loose);
    await db.query("delete from billing_items where id = $1", [loose]);
    assert.equal((await db.query("select count(*)::int as n from billing_items where id = $1", [loose]))[0].n, 0);
  } finally {
    await db.pg.close();
  }
});
