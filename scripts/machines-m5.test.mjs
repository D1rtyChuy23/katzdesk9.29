// M5 (Chuy approved 12/3), migration 0153: a machine pulled for an install reads "pulled" until the install is
// Installed, even though a pending install already lists its unit on the account; then it's placed once. A retired
// copy beats a warehouse record that says "at the account" only by its sold_to. Made-up data.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ||= "postgres://127.0.0.1:9/katzdesk-test-unused";

const { machinesDb, CAFE, MODEL } = await import("./machines-test-db.mjs");
const H = await import("../src/lib/ops/unit-history.ts");
const { removeEquipmentUnit } = await import("../src/lib/ops/account-equip-import.ts");

const M5 = "0153_machines_m5.sql";
const dir = new URL("../migrations/", import.meta.url);

const asset = async (q, serial, f = {}) =>
  (
    await q(
      "insert into assets (kind, model, serial, qty, site, pallet, level, line_no, status, sold_to) values ('equip', $1, $2, 1, $3, $4, $5, $6, $7, $8) returning id, machine_id",
      [MODEL, serial, f.site ?? "barn-back", f.pallet ?? "A", f.level ?? 1, f.line ?? 1, f.status ?? "ready", f.soldTo ?? null],
    )
  )[0];
const install = async (q, serial) => Number((await q("insert into installs (customer, equipment, serial) values ($1, $2, $3) returning id", [CAFE, MODEL, serial]))[0].id);
const pull = (q, assetId, installId) =>
  q("update assets set status = 'assigned', site = 'field', pallet = null, level = null, line_no = null, install_id = $2, sold_to = $3 where id = $1", [assetId, installId, CAFE]);
const unit = async (q, serial, madeBy = null) =>
  (
    await q(
      "insert into account_equipment (customer, catalog_model, equipment_name, serial, created_by_install) values ($1, $2, $2, $3, $4) returning id, machine_id",
      [CAFE, MODEL, serial, madeBy],
    )
  )[0];
const stored = async (q, mid) => (await q("select status, state, status_at from machines where id = $1", [mid]))[0];
const kinds = async (q, mid) => (await q("select kind from machine_events where machine_id = $1 order by id", [mid])).map((r) => r.kind);

test("a machine pulled for a pending install reads pulled even when the install lists its unit", async () => {
  const { q, close } = await machinesDb();
  try {
    const a = await asset(q, "ZZ-PI-1");
    const id = await install(q, "ZZ-PI-1");
    await pull(q, a.id, id);
    const u = await unit(q, "ZZ-PI-1", id);
    assert.equal(u.machine_id, a.machine_id);
    assert.deepEqual((await stored(q, a.machine_id)).state, { status: "job", install_id: id });
    assert.deepEqual(await kinds(q, a.machine_id), ["received", "pulled"]);
  } finally {
    await close();
  }
});

test("marking the install Installed then places it once", async () => {
  const { q, close } = await machinesDb();
  try {
    const a = await asset(q, "ZZ-PI-2");
    const id = await install(q, "ZZ-PI-2");
    await pull(q, a.id, id);
    await unit(q, "ZZ-PI-2", id);
    await q("update installs set complete = true, equip_status = 'Installed' where id = $1", [id]);
    assert.equal((await stored(q, a.machine_id)).status, "account");
    assert.deepEqual(await kinds(q, a.machine_id), ["received", "pulled", "placed"]);
  } finally {
    await close();
  }
});

test("a unit from elsewhere still wins", async () => {
  const { q, close } = await machinesDb();
  try {
    const a = await asset(q, "ZZ-PI-3");
    const id = await install(q, "ZZ-PI-3");
    await pull(q, a.id, id);
    await unit(q, "ZZ-PI-3");
    assert.equal((await stored(q, a.machine_id)).status, "account");
  } finally {
    await close();
  }
});

test("a retired copy beats a record placed only by its warehouse record", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const a = await asset(q, "ZZ-RT-1", { status: "at-account", site: "account", pallet: null, level: null, line: null, soldTo: CAFE });
    const u = await unit(q, "ZZ-RT-1");
    assert.equal(u.machine_id, a.machine_id);
    await removeEquipmentUnit(H.asActor(sql, "boss.zz", "retire"), u.id, { userId: "u_boss", name: "boss.zz" });
    const [{ id: cafeId }] = await q("select id from directory_customers where name = $1", [CAFE]);
    assert.deepEqual((await stored(q, a.machine_id)).state, { status: "retired", customer: CAFE, customer_id: cafeId });
    assert.equal((await kinds(q, a.machine_id)).at(-1), "retired");
  } finally {
    await close();
  }
});

test("the fill writes no events", async () => {
  const { pg, q, close } = await machinesDb({ upTo: "0152_tech_accounts.sql" });
  try {
    const a = await asset(q, "ZZ-FL-1");
    const id = await install(q, "ZZ-FL-1");
    await pull(q, a.id, id);
    await unit(q, "ZZ-FL-1", id);
    const before = await stored(q, a.machine_id);
    assert.equal(before.status, "account", "0151's rule: the unit wins");
    const events = (await kinds(q, a.machine_id)).length;
    await pg.exec(readFileSync(new URL(M5, dir), "utf8"));
    const after = await stored(q, a.machine_id);
    assert.deepEqual(after.state, { status: "job", install_id: id });
    assert.equal((await kinds(q, a.machine_id)).length, events);
    assert.deepEqual(after.status_at, before.status_at);
  } finally {
    await close();
  }
});

test("the migration waits at most 15s for a lock", () => {
  assert.match(readFileSync(new URL(M5, dir), "utf8"), /^set local lock_timeout = '15s';$/m);
});

test("a record sold on to another account since the retire is the newer word", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const a = await asset(q, "ZZ-RT-2", { status: "at-account", site: "account", pallet: null, level: null, line: null, soldTo: CAFE });
    const u = await unit(q, "ZZ-RT-2");
    await removeEquipmentUnit(H.asActor(sql, "boss.zz", "retire"), u.id, { userId: "u_boss", name: "boss.zz" });
    await q("update assets set sold_to = 'ZZ Other Cafe', sold_to_id = null where id = $1", [a.id]);
    assert.deepEqual((await stored(q, a.machine_id)).state, { status: "account", customer: "ZZ Other Cafe", by: "warehouse" });
  } finally {
    await close();
  }
});

test("fix: the fill runs before the installs trigger is made (the trigger's lock is held only at the end)", () => {
  const src = readFileSync(new URL(M5, dir), "utf8");
  assert.ok(src.indexOf("update machines m set state") < src.indexOf("create constraint trigger installs_machine_status"));
});
