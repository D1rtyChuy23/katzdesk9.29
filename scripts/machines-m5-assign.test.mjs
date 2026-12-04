// M5 (Chuy approved 12/3): a stock Assign is one step. The request's decision, the warehouse record and the account
// unit save together or not at all, and the unit lands on the warehouse record's machine, serial or not. Made-up data.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ||= "postgres://127.0.0.1:9/katzdesk-test-unused";

const { machinesDb, CAFE, OTHER, MODEL } = await import("./machines-test-db.mjs");
const S = await import("../src/lib/ops/stock-actions.ts");

async function db() {
  const d = await machinesDb();
  await S.ensureStockSchema(d.sql);
  return d;
}
const asset = async (q, serial, model = MODEL) =>
  (
    await q(
      "insert into assets (kind, model, serial, qty, site, pallet, level, line_no, status) values ('equip', $1, $2, 1, 'barn-back', 'A', 1, 1, 'ready') returning id, machine_id",
      [model, serial],
    )
  )[0];
const unitOn = async (q, customer, serial, model = MODEL) =>
  (
    await q("insert into account_equipment (customer, catalog_model, equipment_name, serial, serial_key) values ($1, $2, $2, $3, katz_serial_key($3)) returning id, machine_id", [
      customer,
      model,
      serial,
    ])
  )[0];
const kinds = async (q, mid) => (await q("select kind from machine_events where machine_id = $1 order by id", [mid])).map((r) => r.kind);
const unitsOn = (q, customer) => q("select id, serial, machine_id from account_equipment where customer = $1 order by id", [customer]);

test("a direct Assign is one step: approved request, record at the account, unit on the record's machine, one placed", async () => {
  const { q, sql, close } = await db();
  try {
    const a = await asset(q, null, "Test grinder");
    const out = await S.assignStockFor(sql, { id: a.id, customer: CAFE }, "u_boss");
    assert.equal(out.pending, false);
    const [u] = await unitsOn(q, CAFE);
    assert.equal(u.machine_id, a.machine_id, "the unit is the record's machine");
    assert.deepEqual(await kinds(q, a.machine_id), ["received", "placed"]);
    assert.deepEqual(await q("select status from asset_stock_actions where asset_id = $1", [a.id]), [{ status: "approved" }]);
    const [h] = await q("select actor, action from equipment_history where unit_id = $1 order by id limit 1", [u.id]);
    assert.deepEqual(h, { actor: "boss.zz", action: "assign" });
  } finally {
    await close();
  }
});

test("an approved request is one step", async () => {
  const { q, sql, close } = await db();
  try {
    const a = await asset(q, null, "Test grinder");
    assert.equal((await S.assignStockFor(sql, { id: a.id, customer: CAFE }, "u_wh")).pending, true);
    await S.decideStockActionFor(sql, { id: a.id, decision: "approve" }, "u_boss");
    const [u] = await unitsOn(q, CAFE);
    assert.equal(u.machine_id, a.machine_id);
    assert.deepEqual(await kinds(q, a.machine_id), ["received", "placed"]);
    assert.deepEqual(await q("select status from asset_stock_actions where asset_id = $1", [a.id]), [{ status: "approved" }]);
  } finally {
    await close();
  }
});

test("a failure in the unit save keeps none of it", async () => {
  const { q, sql, close } = await db();
  try {
    const a = await asset(q, "ZZ-LK-1");
    const u = await unitOn(q, OTHER, "ZZ-LK-1");
    await q("update account_equipment set locked_at = now(), locked_by = 'boss.zz' where id = $1", [u.id]);
    await S.assignStockFor(sql, { id: a.id, customer: CAFE }, "u_wh");
    await assert.rejects(S.decideStockActionFor(sql, { id: a.id, decision: "approve" }, "u_boss"), /lock/i);
    assert.deepEqual(await q("select status from asset_stock_actions where asset_id = $1", [a.id]), [{ status: "pending" }]);
    assert.deepEqual((await q("select status, site, pallet, level, line_no from assets where id = $1", [a.id]))[0], {
      status: "ready",
      site: "barn-back",
      pallet: "A",
      level: 1,
      line_no: 1,
    });
    assert.equal((await q("select customer from account_equipment where id = $1", [u.id]))[0].customer, OTHER);
  } finally {
    await close();
  }
});

test("a serial on another account moves here, keeping its id, with a moved event", async () => {
  const { q, sql, close } = await db();
  try {
    const u = await unitOn(q, OTHER, "ZZ-MV-1");
    const a = await asset(q, "ZZ-MV-1");
    await S.assignStockFor(sql, { id: a.id, customer: CAFE }, "u_boss");
    assert.equal((await q("select customer from account_equipment where id = $1", [u.id]))[0].customer, CAFE);
    assert.equal((await kinds(q, a.machine_id)).at(-1), "moved");
  } finally {
    await close();
  }
});

test("a blank unit taking the serial joins the record's machine", async () => {
  const { q, sql, close } = await db();
  try {
    const blank = await unitOn(q, CAFE, null);
    const a = await asset(q, "ZZ-BL-1");
    await S.assignStockFor(sql, { id: a.id, customer: CAFE }, "u_boss");
    const [u] = await unitsOn(q, CAFE);
    assert.deepEqual({ id: u.id, serial: u.serial, machine_id: u.machine_id }, { id: blank.id, serial: "ZZ-BL-1", machine_id: a.machine_id });
    assert.equal((await q("select merged_into from machines where id = $1", [blank.machine_id]))[0].merged_into, a.machine_id);
  } finally {
    await close();
  }
});

test("serialHolderFor names the other account, and nothing for the same one", async () => {
  const { q, sql, close } = await db();
  try {
    await unitOn(q, OTHER, "ZZ-HD-1");
    const a = await asset(q, "ZZ-HD-1");
    assert.deepEqual(await S.serialHolderFor(sql, a.id, CAFE), { serial: "ZZ-HD-1", account: OTHER });
    assert.equal(await S.serialHolderFor(sql, a.id, "zz other cafe"), null);
    const none = await asset(q, null, "Test grinder");
    assert.equal(await S.serialHolderFor(sql, none.id, CAFE), null);
  } finally {
    await close();
  }
});

test("fix: a placeholder serial takes no unit off another account, and lands on the record's machine", async () => {
  const { q, sql, close } = await db();
  try {
    const other = await unitOn(q, OTHER, "N/A", "Test grinder");
    const a = await asset(q, "N/A", "Test grinder");
    await S.assignStockFor(sql, { id: a.id, customer: CAFE }, "u_boss");
    assert.equal((await q("select customer from account_equipment where id = $1", [other.id]))[0].customer, OTHER);
    const mine = await q("select machine_id from account_equipment where customer = $1", [CAFE]);
    assert.deepEqual(mine, [{ machine_id: a.machine_id }]);
  } finally {
    await close();
  }
});

test("fix: a no-serial record assigned again after a return never shares its machine with a listed unit", async () => {
  const { q, sql, close } = await db();
  try {
    const api = await import("../src/lib/ops/api.ts");
    const a = await asset(q, null, "Test grinder");
    await S.assignStockFor(sql, { id: a.id, customer: CAFE }, "u_boss");
    // Return to barn takes the first unit off the account in the same step (M5 part 2).
    await api.returnAssetToWarehouseFor(sql, { id: a.id, site: "barn-back", pallet: "A", level: 1 }, { userId: "u_boss" });
    assert.deepEqual(await unitsOn(q, CAFE), [], "the first unit is off the account");
    await S.assignStockFor(sql, { id: a.id, customer: OTHER }, "u_boss");
    const [second] = await unitsOn(q, OTHER);
    assert.equal(second.machine_id, a.machine_id, "with no listed unit left on it, the record's machine takes the new unit");
    const k = await kinds(q, a.machine_id);
    assert.ok(k.includes("returned") && !k.includes("moved"), "returned, then placed again: never moved from the cafe");
  } finally {
    await close();
  }
});
