// M5 part 2 (Chuy approved 12/4): Return to barn is one step. A record at the account goes back to its rack, and its
// machine's account unit comes off the account with it: kept as a hidden copy (off_kind 'returned'), not on the
// Retired list, no Put back, listed under "Machines that were here". A lock doesn't stop it; an Eversys module does.
// Made-up data.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ||= "postgres://127.0.0.1:9/katzdesk-test-unused";

const { machinesDb, CAFE, OTHER, MODEL } = await import("./machines-test-db.mjs");
const S = await import("../src/lib/ops/stock-actions.ts");
const api = await import("../src/lib/ops/api.ts");
const { listRetiredUnits, restoreRetiredUnit } = await import("../src/lib/ops/account-equip-retire.ts");
const { machinesThatWereHere } = await import("../src/lib/ops/machine-stays.ts");
const { unitsOffOnReturn, returnTakesUnits } = await import("../src/lib/ops/machine-moves.ts");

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
/** A record assigned to the cafe (one step, M5 part 1): at the account, its unit on its machine. */
async function placed(sql, q, serial, model = MODEL) {
  const a = await asset(q, serial, model);
  await S.assignStockFor(sql, { id: a.id, customer: CAFE }, "u_boss");
  const [u] = await q("select id from account_equipment where machine_id = $1", [a.machine_id]);
  return { assetId: Number(a.id), machineId: Number(a.machine_id), unitId: Number(u.id) };
}
const RETURN = (id) => ({ id, site: "barn-back", pallet: "B", level: 2 });
const back = (sql, id) => api.returnAssetToWarehouseFor(sql, RETURN(id), { userId: "u_boss" });
const unitsOn = (q, mid) => q("select id from account_equipment where machine_id = $1 order by id", [mid]);
const copies = (q, mid) => q("select unit_id, off_kind, links ->> 'reason' as reason, unit -> 'locked_by' as locked_by, links from account_equipment_retired where machine_id = $1 order by id", [mid]);
const kinds = async (q, mid) => (await q("select kind from machine_events where machine_id = $1 order by id", [mid])).map((r) => r.kind);
const record = async (q, id) => (await q("select status, site, sold_to from assets where id = $1", [id]))[0];

test("Return takes the placed machine's unit off the account, in one step, with one returned event", async () => {
  const { sql, q, close } = await db();
  try {
    const p = await placed(sql, q, "ZZ-RT-1");
    assert.deepEqual(await unitsOffOnReturn(sql, { status: "at-account", sold_to: CAFE, machine_id: p.machineId }), [{ unitId: p.unitId, customer: CAFE, serial: "ZZ-RT-1" }]);
    await back(sql, p.assetId);
    assert.deepEqual(await record(q, p.assetId), { status: "ready", site: "barn-back", sold_to: null });
    assert.deepEqual(await unitsOn(q, p.machineId), [], "off the account");
    const [c] = await copies(q, p.machineId);
    assert.equal(c.unit_id, p.unitId);
    assert.equal(c.off_kind, "returned");
    assert.equal(c.reason, "Returned to the warehouse");
    assert.equal((await q("select status from machines where id = $1", [p.machineId]))[0].status, "stock");
    assert.equal((await kinds(q, p.machineId)).at(-1), "returned");
    assert.equal((await kinds(q, p.machineId)).filter((k) => k === "returned").length, 1);
    const [h] = await q("select action from equipment_history where unit_id = $1 order by id desc limit 1", [p.unitId]);
    assert.equal(h.action, "return");
  } finally {
    await close();
  }
});

test("a returned unit isn't on the Retired list, can't be put back, and shows under Machines that were here", async () => {
  const { sql, q, close } = await db();
  try {
    const p = await placed(sql, q, "ZZ-RT-2");
    await back(sql, p.assetId);
    assert.deepEqual(await listRetiredUnits(sql, CAFE), []);
    const [{ id: copyId }] = await q("select id from account_equipment_retired where unit_id = $1", [p.unitId]);
    await assert.rejects(() => restoreRetiredUnit(sql, Number(copyId)), /went back to the warehouse/);
    const stays = await machinesThatWereHere(sql, { customer: CAFE, customerId: null });
    assert.equal(stays.length, 1);
    assert.equal(stays[0].machineId, p.machineId);
    assert.equal(stays[0].wentTo, "back to the warehouse");
  } finally {
    await close();
  }
});

test("a locked unit still comes off (Chuy), and the copy keeps the lock", async () => {
  const { sql, q, close } = await db();
  try {
    const p = await placed(sql, q, "ZZ-RT-3");
    await q("update account_equipment set locked_at = now(), locked_by = 'boss.zz' where id = $1", [p.unitId]);
    await back(sql, p.assetId);
    assert.deepEqual(await unitsOn(q, p.machineId), []);
    assert.equal((await copies(q, p.machineId))[0].locked_by, "boss.zz");
  } finally {
    await close();
  }
});

test("an Eversys module on the unit refuses the return, and nothing moves", async () => {
  const { sql, q, close } = await db();
  try {
    const p = await placed(sql, q, "ZZ-RT-4");
    await q("insert into modules (module_id, assigned_unit_id) values ('ZZ-MOD-1', $1)", [p.unitId]);
    await assert.rejects(() => back(sql, p.assetId), /Eversys module ZZ-MOD-1 is still on SN ZZ-RT-4 at ZZ Lopez Cafe/);
    assert.equal((await record(q, p.assetId)).status, "at-account");
    assert.equal((await unitsOn(q, p.machineId)).length, 1);
    assert.deepEqual(await copies(q, p.machineId), []);
  } finally {
    await close();
  }
});

test("a failure part-way keeps nothing: the unit stays on the account and no copy is left", async () => {
  const { sql, q, close } = await db();
  try {
    const p = await placed(sql, q, "ZZ-RT-5");
    await q(`create function zz_refuse() returns trigger language plpgsql as $$ begin raise exception 'zz refused'; end $$`);
    await q(`create trigger zz_refuse before update on assets for each row when (new.status = 'ready') execute function zz_refuse()`);
    await assert.rejects(() => back(sql, p.assetId), /zz refused/);
    assert.equal((await unitsOn(q, p.machineId)).length, 1);
    assert.deepEqual(await copies(q, p.machineId), []);
    assert.equal((await record(q, p.assetId)).status, "at-account");
  } finally {
    await close();
  }
});

test("its pre-inspection link is kept in the copy", async () => {
  const { sql, q, close } = await db();
  try {
    const p = await placed(sql, q, "ZZ-RT-6");
    const [{ id: inst }] = await q("insert into installs (customer, equipment, equip_status, complete) values ($1, $2, 'Installed', true) returning id", [CAFE, MODEL]);
    await q("insert into install_inspection_units (install_id, equipment_id) values ($1, $2)", [inst, p.unitId]);
    await back(sql, p.assetId);
    const units = (await copies(q, p.machineId))[0].links.inspection_units;
    assert.equal(units.length, 1);
    assert.equal(Number(units[0].install_id), Number(inst));
  } finally {
    await close();
  }
});

test("two units on the machine both come off; a record with no unit returns as before", async () => {
  const { sql, q, close } = await db();
  try {
    const p = await placed(sql, q, null, "Test grinder");
    await q("insert into account_equipment (customer, catalog_model, equipment_name, machine_id) values ($1, 'Test grinder', 'Test grinder', $2)", [OTHER, p.machineId]);
    await back(sql, p.assetId);
    assert.deepEqual(await unitsOn(q, p.machineId), []);
    assert.deepEqual((await copies(q, p.machineId)).map((c) => c.off_kind), ["returned", "returned"]);

    const lone = await placed(sql, q, "ZZ-RT-7");
    await q("delete from account_equipment where id = $1", [lone.unitId]);
    await back(sql, lone.assetId);
    assert.equal((await record(q, lone.assetId)).status, "ready");
  } finally {
    await close();
  }
});

test("a record still pulled for a pending install returns as before: its install's unit stays", async () => {
  const { sql, q, close } = await db();
  try {
    const a = await asset(q, "ZZ-RT-8");
    const [{ id }] = await q("insert into installs (customer, equipment, serial) values ($1, $2, 'ZZ-RT-8') returning id", [CAFE, MODEL]);
    await api.assignAssetToInstallFor(sql, { assetId: a.id, installId: Number(id) }, { userId: "u_tech" });
    await q("insert into account_equipment (customer, catalog_model, equipment_name, serial, serial_key, created_by_install) values ($1, $2, $2, 'ZZ-RT-8', katz_serial_key('ZZ-RT-8'), $3)", [CAFE, MODEL, id]);
    assert.equal(returnTakesUnits((await q("select status, sold_to, machine_id from assets where id = $1", [a.id]))[0]), false);
    await back(sql, a.id);
    assert.equal((await q("select count(*)::int as n from account_equipment where created_by_install = $1", [id]))[0].n, 1);
  } finally {
    await close();
  }
});

test("a returned copy never makes the machine read retired (0154)", async () => {
  const { sql, q, close } = await db();
  try {
    const p = await placed(sql, q, "ZZ-RT-9");
    await back(sql, p.assetId);
    // The record at the cafe again by its sold_to only, with no unit: 0153 would have read the copy as "retired".
    await q("update assets set status = 'at-account', site = 'account', pallet = null, level = null, line_no = null, sold_to = $2 where id = $1", [p.assetId, CAFE]);
    const [{ st }] = await q("select katz_machine_state($1) as st", [p.machineId]);
    assert.equal(st.status, "account");
  } finally {
    await close();
  }
});

test("0154 is additive and waits at most 15s for a lock", () => {
  const src = readFileSync(new URL("../migrations/0154_machines_m5_back_to_stock.sql", import.meta.url), "utf8");
  assert.match(src, /^set local lock_timeout = '15s';$/m);
  assert.doesNotMatch(src, /\b(delete from|drop table|drop column|truncate)\b/i);
});

for (const serial of ["ZZ-RT-10", null]) {
  test(`fix: returned from an Installed install, then pulled for it again, it's placed again (${serial ? "serial" : "no serial"})`, async () => {
    const { sql, q, close } = await db();
    try {
      const { oneStep } = await import("../src/lib/db.ts");
      const { syncInstallUnits } = await import("../src/lib/ops/inspection-api.ts");
      const { installedStep, placeInstalledRecords } = await import("../src/lib/ops/machine-moves.ts");
      const model = serial ? MODEL : "Test grinder";
      const a = await asset(q, serial, model);
      const [{ id }] = await q("insert into installs (customer, equipment) values ($1, $2) returning id", [CAFE, model]);
      await api.assignAssetToInstallFor(sql, { assetId: a.id, installId: Number(id) }, { userId: "u_tech" });
      await syncInstallUnits(sql, Number(id));
      await oneStep(sql, (tx) => installedStep(tx, Number(id), { equipStatus: "Installed", complete: true }, "u_boss"));
      await back(sql, a.id);
      // Opening the Installed install again doesn't make the returned unit again.
      await syncInstallUnits(sql, Number(id));
      assert.deepEqual(await unitsOn(q, a.machine_id), [], "still off after the install is opened");
      // Pulled for the same install again: the Installed step puts it back at the account.
      await api.assignAssetToInstallFor(sql, { assetId: a.id, installId: Number(id) }, { userId: "u_tech" });
      const out = await placeInstalledRecords(sql, Number(id), "u_boss");
      assert.deepEqual(out.placed, [a.id]);
      assert.equal((await record(q, a.id)).status, "at-account");
      assert.equal((await q("select count(*)::int as n from account_equipment where customer = $1", [CAFE]))[0].n, 1);
    } finally {
      await close();
    }
  });
}

test("fix: the Machine page's return line doesn't say it can be put back", async () => {
  const { sql, q, close } = await db();
  try {
    const { machinePageFor } = await import("../src/lib/ops/machine-page.ts");
    const p = await placed(sql, q, "ZZ-RT-11");
    await back(sql, p.assetId);
    const lines = (await machinePageFor(sql, p.machineId)).events.map((e) => e.text);
    const ret = lines.find((t) => t.startsWith("Returned to the warehouse from"));
    assert.ok(ret, lines.join(" | "));
    assert.doesNotMatch(ret, /put back/);
  } finally {
    await close();
  }
});

test("a locked unit comes off only for an Admin: a warehouse user's return is refused and nothing moves (12/4)", async () => {
  const { sql, q, close } = await db();
  try {
    const p = await placed(sql, q, "ZZ-RT-12");
    await q("update account_equipment set locked_at = now(), locked_by = 'boss.zz' where id = $1", [p.unitId]);
    await assert.rejects(
      () => api.returnAssetToWarehouseFor(sql, RETURN(p.assetId), { userId: "u_wh" }),
      new RegExp(`SN ZZ-RT-12 on ${CAFE} is locked by boss\\.zz\\. Only an Admin can return it`),
    );
    assert.equal((await record(q, p.assetId)).status, "at-account");
    assert.equal((await unitsOn(q, p.machineId)).length, 1);
    // Unlocked, the same user's return goes through as before.
    await q("update account_equipment set locked_at = null, locked_by = null where id = $1", [p.unitId]);
    await api.returnAssetToWarehouseFor(sql, RETURN(p.assetId), { userId: "u_wh" });
    assert.deepEqual(await unitsOn(q, p.machineId), []);
  } finally {
    await close();
  }
});
