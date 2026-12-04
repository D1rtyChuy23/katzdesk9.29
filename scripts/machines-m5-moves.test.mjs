// M5 part 3 (Chuy approved 12/4, "your picks"): a serial moved from one account onto another account's install is the
// same unit, moved in one step. It keeps its id and history, the machine's timeline reads "moved", and the old account
// lists it under Machines that were here, not Retired. A locked unit refuses the move; its Eversys module goes along.
// Made-up data.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ||= "postgres://127.0.0.1:9/katzdesk-test-unused";

const { machinesDb, CAFE, OTHER, MODEL } = await import("./machines-test-db.mjs");
const P = await import("../src/lib/ops/serial-pull.ts");
const { syncInstallUnits } = await import("../src/lib/ops/inspection-api.ts");
const { machinesThatWereHere } = await import("../src/lib/ops/machine-stays.ts");
const { listRetiredUnits } = await import("../src/lib/ops/account-equip-retire.ts");

async function db() {
  const d = await machinesDb();
  await P.ensureSerialNotice(d.sql);
  return d;
}
const unitOn = async (q, customer, serial) =>
  (
    await q("insert into account_equipment (customer, catalog_model, equipment_name, serial, serial_key) values ($1, $2, $2, $3, katz_serial_key($3)) returning id, machine_id", [
      customer,
      MODEL,
      serial,
    ])
  )[0];
/** An install for `customer` listing one machine of the model, its serial still blank (the row a serial is typed into). */
const installFor = async (q, customer) => Number((await q("insert into installs (customer, equipment, wo) values ($1, $2, '2001') returning id", [customer, MODEL]))[0].id);
const move = (sql, serial, installId) => P.pullSerial(sql, "u_boss", { serial, installId, machineIndex: 0, moveFrom: OTHER });
const kinds = async (q, mid) => (await q("select kind from machine_events where machine_id = $1 order by id", [mid])).map((r) => r.kind);

test("the same unit moves to the install's account: one moved event, Machines that were here, not Retired", async () => {
  const { sql, q, close } = await db();
  try {
    const u = await unitOn(q, OTHER, "ZZ-MV-1");
    const id = await installFor(q, CAFE);
    const out = await move(sql, "ZZ-MV-1", id);
    assert.equal(out.notice, `Serial ZZ-MV-1 moved from ${OTHER} to this install · ${MODEL}`);
    const [now] = await q("select id, customer, machine_id from account_equipment where serial_key = katz_serial_key('ZZ-MV-1')");
    assert.deepEqual([Number(now.id), now.customer, now.machine_id], [Number(u.id), CAFE, u.machine_id]);
    assert.equal((await q("select count(*)::int as n from install_inspection_units where install_id = $1 and equipment_id = $2", [id, u.id]))[0].n, 1, "on the install's visit");
    assert.deepEqual(await listRetiredUnits(sql, OTHER), []);
    assert.deepEqual((await kinds(q, u.machine_id)).filter((k) => k !== "placed"), ["moved"]);
    const stays = await machinesThatWereHere(sql, { customer: OTHER, customerId: null });
    assert.deepEqual(stays.map((s) => [s.machineId, s.wentTo]), [[u.machine_id, `moved to ${CAFE}`]]);
  } finally {
    await close();
  }
});

test("its Eversys module goes along", async () => {
  const { sql, q, close } = await db();
  try {
    const u = await unitOn(q, OTHER, "ZZ-MV-2");
    await q("insert into modules (module_id, assigned_unit_id, assigned_customer, location) values ('ZZ-MOD-M', $1, $2, $2)", [u.id, OTHER]);
    await move(sql, "ZZ-MV-2", await installFor(q, CAFE));
    const [m] = await q("select assigned_unit_id, assigned_customer, location, assigned_customer_id from modules where module_id = 'ZZ-MOD-M'");
    assert.deepEqual([Number(m.assigned_unit_id), m.assigned_customer, m.location], [Number(u.id), CAFE, CAFE]);
    assert.ok(m.assigned_customer_id, "with the account's id");
  } finally {
    await close();
  }
});

test("a locked unit refuses the move and nothing changes", async () => {
  const { sql, q, close } = await db();
  try {
    const u = await unitOn(q, OTHER, "ZZ-MV-3");
    await q("update account_equipment set locked_at = now(), locked_by = 'boss.zz' where id = $1", [u.id]);
    const id = await installFor(q, CAFE);
    const before = (await q("select equipment, serial, machines from installs where id = $1", [id]))[0];
    await assert.rejects(() => move(sql, "ZZ-MV-3", id), /Locked by/);
    assert.equal((await q("select customer from account_equipment where id = $1", [u.id]))[0].customer, OTHER);
    assert.deepEqual((await q("select equipment, serial, machines from installs where id = $1", [id]))[0], before);
  } finally {
    await close();
  }
});

test("an open install on the old account drops it; an Installed one keeps it in its history", async () => {
  const { sql, q, close } = await db();
  try {
    await q("insert into directory_equipment (name) values ($1) on conflict do nothing", [MODEL]);
    const u = await unitOn(q, OTHER, "ZZ-MV-4");
    const open = Number((await q("insert into installs (customer, equipment, serial) values ($1, $2, 'ZZ-MV-4') returning id", [OTHER, MODEL]))[0].id);
    await syncInstallUnits(sql, open);
    const done = Number((await q("insert into installs (customer, equipment, serial, complete, equip_status) values ($1, $2, 'ZZ-MV-4', true, 'Installed') returning id", [OTHER, MODEL]))[0].id);
    await q("insert into install_inspection_units (install_id, equipment_id) values ($1, $2) on conflict do nothing", [done, u.id]);
    await move(sql, "ZZ-MV-4", await installFor(q, CAFE));
    const on = async (i) => (await q("select count(*)::int as n from install_inspection_units where install_id = $1 and equipment_id = $2", [i, u.id]))[0].n;
    assert.equal(await on(open), 0, "off the open install's visit");
    assert.doesNotMatch((await q("select coalesce(serial, '') || coalesce(machines, '') as s from installs where id = $1", [open]))[0].s, /ZZ-MV-4/);
    assert.equal(await on(done), 1, "the Installed install keeps it");
  } finally {
    await close();
  }
});
