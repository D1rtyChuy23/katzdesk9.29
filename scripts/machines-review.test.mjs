// Link Check's review list (Chuy, 12/4): a machine on a rack whose unit is still listed on an account, decided by an
// admin one at a time: the account is right, the rack is right, or leave it (with Undo). Made-up data.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ||= "postgres://127.0.0.1:9/katzdesk-test-unused";

const { machinesDb, CAFE, OTHER, MODEL } = await import("./machines-test-db.mjs");
const LC = await import("../src/lib/ops/link-check.ts");
const { reviewMachineFor } = await import("../src/lib/ops/machine-review.ts");
const { staleOnAccountRows } = await import("../src/lib/ops/machine-moves.ts");

/** A machine both on a rack and on `customer` (no Return on record): installed before pulls were tracked. */
async function both(q, serial, customer = CAFE) {
  const [a] = await q(
    "insert into assets (kind, model, serial, qty, site, pallet, level, line_no, status) values ('equip', $1, $2, 1, 'barn-back', 'D', 1, 1, 'ready') returning id, machine_id",
    [MODEL, serial],
  );
  await q("insert into account_equipment (customer, catalog_model, equipment_name, serial, serial_key, machine_id) values ($1, $2, $2, $3, katz_serial_key($3), $4)", [
    customer,
    MODEL,
    serial,
    a.machine_id,
  ]);
  return { assetId: Number(a.id), machineId: Number(a.machine_id) };
}
const listed = async (sql) => (await staleOnAccountRows(sql)).map((r) => r.machineId);
const state = async (q, mid) => (await q("select state from machines where id = $1", [mid]))[0].state;

test("the account is right: the warehouse record goes to that account and the machine leaves the list", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const m = await both(q, "ZZ-RV-1");
    assert.deepEqual(await listed(sql), [m.machineId]);
    const out = await reviewMachineFor(sql, "u_boss", m.machineId, "account");
    assert.equal(out.message, `SN ZZ-RV-1 is at ${CAFE} now.`);
    assert.deepEqual(
      (await q("select status, site, sold_to, pallet from assets where id = $1", [m.assetId]))[0],
      { status: "at-account", site: "account", sold_to: CAFE, pallet: null },
    );
    assert.equal((await q("select count(*)::int as n from account_equipment where machine_id = $1", [m.machineId]))[0].n, 1, "its unit stays");
    const st = await state(q, m.machineId);
    assert.equal(st.status, "account");
    assert.equal(st.also_in_warehouse, undefined, "no longer also in the warehouse");
    assert.deepEqual(await listed(sql), []);
  } finally {
    await close();
  }
});

test("the rack is right: the unit comes off the account as Return does, kept as a hidden copy", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const m = await both(q, "ZZ-RV-2");
    const out = await reviewMachineFor(sql, "u_boss", m.machineId, "rack");
    assert.equal(out.message, `SN ZZ-RV-2 is off ${CAFE}.`);
    assert.equal((await q("select count(*)::int as n from account_equipment where machine_id = $1", [m.machineId]))[0].n, 0);
    assert.equal((await q("select off_kind from account_equipment_retired where machine_id = $1", [m.machineId]))[0].off_kind, "returned");
    assert.equal((await q("select status from assets where id = $1", [m.assetId]))[0].status, "ready", "the rack record stays");
    assert.equal((await state(q, m.machineId)).status, "stock");
    assert.deepEqual(await listed(sql), []);
  } finally {
    await close();
  }
});

test("leave it: off the list and shown as left, and Undo puts it back; nothing else changes", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const m = await both(q, "ZZ-RV-3");
    await reviewMachineFor(sql, "u_boss", m.machineId, "leave");
    assert.deepEqual(await listed(sql), []);
    const r = (await LC.linkCheckFor(sql, "u_boss")).machines;
    assert.deepEqual(r.staleOnAccount, []);
    assert.deepEqual(r.staleLeft.map((x) => [x.machineId, x.by]), [[m.machineId, "boss.zz"]]);
    assert.equal((await q("select status from assets where id = $1", [m.assetId]))[0].status, "ready");
    assert.equal((await q("select count(*)::int as n from account_equipment where machine_id = $1", [m.machineId]))[0].n, 1);
    await reviewMachineFor(sql, "u_boss", m.machineId, "undo");
    assert.deepEqual(await listed(sql), [m.machineId]);
    // Deciding a machine that was left takes it off the left list too.
    await reviewMachineFor(sql, "u_boss", m.machineId, "leave");
    await reviewMachineFor(sql, "u_boss", m.machineId, "account");
    assert.deepEqual((await LC.linkCheckFor(sql, "u_boss")).machines.staleLeft, []);
  } finally {
    await close();
  }
});

test("units on two accounts: the account can't be picked; a machine off the list is refused; admins only", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const m = await both(q, null);
    await q("insert into account_equipment (customer, catalog_model, equipment_name, machine_id) values ($1, $2, $2, $3)", [OTHER, MODEL, m.machineId]);
    await assert.rejects(() => reviewMachineFor(sql, "u_boss", m.machineId, "account"), /on 2 accounts/);
    assert.equal((await q("select status from assets where id = $1", [m.assetId]))[0].status, "ready", "nothing written");
    assert.equal((await staleOnAccountRows(sql))[0].accounts, 2);
    await reviewMachineFor(sql, "u_boss", m.machineId, "rack");
    await assert.rejects(() => reviewMachineFor(sql, "u_boss", m.machineId, "account"), /off the list already/);
    await assert.rejects(() => reviewMachineFor(sql, "u_tech", m.machineId, "leave"), (e) => e.message === LC.LINK_CHECK_ADMIN_ONLY);
  } finally {
    await close();
  }
});
