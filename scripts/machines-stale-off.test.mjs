// Link Check "Take them off" (Chuy, 12/4): machines returned to the barn before Return took their unit off (#244), their
// record on a rack and their unit still listed. Only those returned after every unit on them was put on the account
// come off; the rest stay listed for a person. Made-up data.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ||= "postgres://127.0.0.1:9/katzdesk-test-unused";

const { machinesDb, CAFE, OTHER, MODEL } = await import("./machines-test-db.mjs");
const S = await import("../src/lib/ops/stock-actions.ts");
const LC = await import("../src/lib/ops/link-check.ts");
const { takeStaleOffFor } = await import("../src/lib/ops/machine-return.ts");
const { staleOnAccountRows } = await import("../src/lib/ops/machine-moves.ts");

async function db() {
  const d = await machinesDb();
  await S.ensureStockSchema(d.sql);
  return d;
}
/**
 * A machine as an old Return left it: assigned to `customer` (its unit made `unitDaysAgo` days ago), then back on a rack
 * with a "returned" line `returnedDaysAgo` days ago (none when null), its unit still listed.
 */
async function leftover(sql, q, serial, { customer = CAFE, unitDaysAgo = 3, returnedDaysAgo = 1 } = {}) {
  const [a] = await q(
    "insert into assets (kind, model, serial, qty, site, pallet, level, line_no, status) values ('equip', $1, $2, 1, 'barn-back', 'A', 1, 1, 'ready') returning id, machine_id",
    [MODEL, serial],
  );
  await S.assignStockFor(sql, { id: a.id, customer }, "u_boss");
  await q("update account_equipment set created_at = now() - make_interval(days => $2) where machine_id = $1", [a.machine_id, unitDaysAgo]);
  // Return before #244: the record back on a rack, the unit left on the account.
  await q("update assets set status = 'ready', site = 'barn-back', pallet = 'C', level = 1, line_no = 1, sold_to = null, sold_to_id = null where id = $1", [a.id]);
  if (returnedDaysAgo != null)
    await q("insert into activity (entity_type, entity_id, actor_name, action, detail, created_at) values ('asset', $1, 'wade.zz', 'returned', 'C-L1', now() - make_interval(days => $2))", [
      a.id,
      returnedDaysAgo,
    ]);
  return { assetId: Number(a.id), machineId: Number(a.machine_id) };
}
const unitsOn = (q, mid) => q("select id from account_equipment where machine_id = $1", [mid]);

test("Link Check sorts them by why, and Take them off takes off only the ones returned after they were placed", async () => {
  const { sql, q, close } = await db();
  try {
    const ok = await leftover(sql, q, "ZZ-ST-1");
    const never = await leftover(sql, q, "ZZ-ST-2", { returnedDaysAgo: null });
    const later = await leftover(sql, q, "ZZ-ST-3", { unitDaysAgo: 1, returnedDaysAgo: 3 });
    const report = (await LC.linkCheckFor(sql, "u_boss")).machines.staleOnAccount;
    assert.deepEqual(
      report.map((g) => [g.reason, g.samples.map((x) => x.machineId)]),
      [
        ["returned after it was placed", [ok.machineId]],
        ["no Return on record", [never.machineId]],
        ["its unit was added after it came back", [later.machineId]],
      ],
    );

    const out = await takeStaleOffFor(sql, "u_boss");
    assert.deepEqual(out, { machines: 1, units: 1, failed: [] });
    assert.deepEqual(await unitsOn(q, ok.machineId), [], "off the account");
    const [copy] = await q("select off_kind from account_equipment_retired where machine_id = $1", [ok.machineId]);
    assert.equal(copy.off_kind, "returned");
    assert.equal((await q("select status from machines where id = $1", [ok.machineId]))[0].status, "stock");
    assert.equal((await q("select status, site from assets where id = $1", [ok.assetId]))[0].site, "barn-back", "the rack record isn't touched");
    assert.equal((await unitsOn(q, never.machineId)).length, 1, "no Return on record: left for a person");
    assert.equal((await unitsOn(q, later.machineId)).length, 1, "unit added after the return: left for a person");

    const after = (await LC.linkCheckFor(sql, "u_boss")).machines.staleOnAccount.map((g) => g.reason);
    assert.deepEqual(after, ["no Return on record", "its unit was added after it came back"]);
    assert.deepEqual(await takeStaleOffFor(sql, "u_boss"), { machines: 0, units: 0, failed: [] }, "a second press finds nothing");
  } finally {
    await close();
  }
});

test("a locked unit comes off; an Eversys module fails that machine only and the rest go on", async () => {
  const { sql, q, close } = await db();
  try {
    const locked = await leftover(sql, q, "ZZ-ST-4");
    await q("update account_equipment set locked_at = now(), locked_by = 'boss.zz' where machine_id = $1", [locked.machineId]);
    const mod = await leftover(sql, q, "ZZ-ST-5", { customer: OTHER });
    const [{ id: unitId }] = await unitsOn(q, mod.machineId);
    await q("insert into modules (module_id, assigned_unit_id) values ('ZZ-MOD-9', $1)", [unitId]);
    const out = await takeStaleOffFor(sql, "u_boss");
    assert.equal(out.machines, 1);
    assert.equal(out.units, 1);
    assert.equal(out.failed.length, 1);
    assert.equal(out.failed[0].machineId, mod.machineId);
    assert.match(out.failed[0].error, /Eversys module ZZ-MOD-9/);
    assert.deepEqual(await unitsOn(q, locked.machineId), []);
    assert.equal((await unitsOn(q, mod.machineId)).length, 1, "the failed one keeps its unit");
    assert.deepEqual(await q("select id from account_equipment_retired where machine_id = $1", [mod.machineId]), [], "and no copy");
  } finally {
    await close();
  }
});

test("a machine back at an account since (Assigned again) isn't on the list", async () => {
  const { sql, q, close } = await db();
  try {
    const m = await leftover(sql, q, "ZZ-ST-6");
    await q("update assets set status = 'at-account', site = 'account', pallet = null, level = null, line_no = null, sold_to = $2 where id = $1", [m.assetId, CAFE]);
    assert.deepEqual(await staleOnAccountRows(sql), []);
  } finally {
    await close();
  }
});

test("Take them off is for admins", async () => {
  const { sql, close } = await db();
  try {
    await assert.rejects(() => takeStaleOffFor(sql, "u_tech"), (e) => e.message === LC.LINK_CHECK_ADMIN_ONLY);
  } finally {
    await close();
  }
});
