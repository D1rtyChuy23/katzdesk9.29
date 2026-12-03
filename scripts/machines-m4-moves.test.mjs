// M4 (Chuy approved 12/2): the app's own moves write the right status events, with nothing added to the moves
// themselves; the database refreshes each machine from its records (migration 0151). Made-up data.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ||= "postgres://127.0.0.1:9/katzdesk-test-unused";

const api = await import("../src/lib/ops/api.ts");
const H = await import("../src/lib/ops/unit-history.ts");
const E = await import("../src/lib/ops/account-equip-edit.ts");
const { removeEquipmentUnit, putBackEquipmentUnit } = await import("../src/lib/ops/account-equip-import.ts");
const R = await import("../src/lib/ops/rebuilds.ts");

const SD = "Katz Coffee Service Dept.";
const CAFE = "ZZ Lopez Cafe";
const MODEL = "Bunn ITCB-DV";

/** The real migrations, with a client that can name who writes, as production's can. */
async function fresh() {
  const pg = new PGlite();
  const dir = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) await pg.exec(readFileSync(new URL(name, dir), "utf8"));
  const make = (run) => Object.assign(async (strings, ...values) => run(strings.reduce((a, s, i) => `${a}$${i}${s}`), values), { query: run });
  const sql = make(async (text, params) => (await pg.query(text, params)).rows);
  sql.as = (actor, action) =>
    make(async (text, params) =>
      pg.transaction(async (tx) => {
        await tx.query("select set_config('katz.actor', $1, true), set_config('katz.action', $2, true)", [actor, action ?? ""]);
        return (await tx.query(text, params)).rows;
      }),
    );
  await pg.query("insert into directory_equipment (name) values ($1), ('Test grinder')", [MODEL]);
  await pg.query("insert into directory_customers (name, account_number) values ($1, 'ZZ-SD'), ($2, 'ZZ-1')", [SD, CAFE]);
  await pg.query(
    `insert into desk_accounts (user_id, username, approved, is_admin, desk_role) values
       ('u_boss', 'boss.zz', true, true, 'admin'), ('u_tech', 'tech.zz', true, false, 'service'), ('u_wh', 'wade.zz', true, false, 'warehouse')`,
  );
  await pg.query("insert into seed_meta (k, v) values ('rebuilds', 'v1') on conflict (k) do update set v = 'v1'");
  const q = async (t, p) => (await pg.query(t, p)).rows;
  return { pg, sql, q };
}

const asset = async (q, serial, f = {}) =>
  Number(
    (
      await q("insert into assets (kind, model, serial, qty, site, pallet, level, line_no, status) values ('equip', $1, $2, 1, $3, $4, $5, $6, 'ready') returning id", [
        f.model ?? MODEL,
        serial,
        f.site ?? "barn-back",
        f.pallet ?? "A",
        f.level ?? 1,
        f.line ?? 1,
      ])
    )[0].id,
  );
const machineOf = async (q, table, id) => (await q(`select machine_id from ${table} where id = $1`, [id]))[0].machine_id;
const kinds = async (q, mid) => (await q("select kind from machine_events where machine_id = $1 order by id", [mid])).map((r) => r.kind);
const statusOf = async (q, mid) => (await q("select status from machines where id = $1", [mid]))[0].status;

test("warehouse moves: received, pulled for an install, returned, sold", async () => {
  const { pg, sql, q } = await fresh();
  try {
    const id = await asset(q, "ZZ-WH-1");
    const m = await machineOf(q, "assets", id);
    const [{ id: install }] = await q("insert into installs (customer, equipment) values ($1, $2) returning id", [CAFE, MODEL]);
    const ctx = { userId: "u_tech" };
    await api.assignAssetToInstallFor(sql, { assetId: id, installId: install }, ctx);
    await api.returnAssetToWarehouseFor(sql, { id, site: "barn-back", pallet: "B", level: 1 }, ctx);
    await api.markAssetSoldFor(sql, { id, soldTo: CAFE }, ctx);
    assert.deepEqual(await kinds(q, m), ["received", "pulled", "returned", "sold"]);
    assert.equal(await statusOf(q, m), "sold");
  } finally {
    await pg.close();
  }
});

test("an account unit: placed, retired, put back, with who did it", async () => {
  const { pg, sql, q } = await fresh();
  try {
    const added = await E.addEquipmentUnit(sql, CAFE, { model: MODEL, serial: "ZZITCB083077" });
    const m = await machineOf(q, "account_equipment", added.id);
    await removeEquipmentUnit(H.asActor(sql, "boss.zz", "retire"), added.id, { userId: "u_boss", name: "boss.zz" });
    assert.equal(await statusOf(q, m), "retired");
    const retiredId = (await q("select id from account_equipment_retired where unit_id = $1", [added.id]))[0].id;
    await putBackEquipmentUnit(H.asActor(sql, "boss.zz", "put_back"), retiredId);
    const ev = await q("select kind, actor, action from machine_events where machine_id = $1 order by id", [m]);
    assert.deepEqual(
      ev.map((e) => e.kind),
      ["placed", "retired", "put_back"],
    );
    assert.deepEqual(ev[2], { kind: "put_back", actor: "boss.zz", action: "put_back" });
    assert.equal(await statusOf(q, m), "account");
  } finally {
    await pg.close();
  }
});

test("retired from one account and added at another: retired, then placed (two events until M5)", async () => {
  const { pg, sql, q } = await fresh();
  try {
    await q("insert into directory_customers (name, account_number) values ('ZZ Other Cafe', 'ZZ-2')");
    const added = await E.addEquipmentUnit(sql, CAFE, { model: MODEL, serial: "ZZITCB083078" });
    const m = await machineOf(q, "account_equipment", added.id);
    await removeEquipmentUnit(H.asActor(sql, "boss.zz", "retire"), added.id, { userId: "u_boss", name: "boss.zz" });
    const again = await E.addEquipmentUnit(sql, "ZZ Other Cafe", { model: MODEL, serial: "ZZITCB083078" });
    assert.equal(await machineOf(q, "account_equipment", again.id), m);
    assert.deepEqual(await kinds(q, m), ["placed", "retired", "placed"]);
  } finally {
    await pg.close();
  }
});

test("a warehouse unit pulled onto a refurb and stocked: to_rebuild, from_rebuild", async () => {
  const { pg, sql, q } = await fresh();
  try {
    const id = await asset(q, "ZZ-RB-1", { model: "Test grinder" });
    const m = await machineOf(q, "assets", id);
    const [{ id: rb }] = await q("insert into rebuilds (title, account) values ('ZZ refurb', $1) returning id", [SD]);
    await R.pullRebuildMachineFor(sql, { id: rb, serial: "ZZ-RB-1" }, "u_wh");
    assert.equal(await statusOf(q, m), "rebuild");
    await R.updateRebuildFor(sql, { id: rb, status: "Completed", owner: "tess", targetComplete: "2026-11-20" }, "u_wh");
    assert.deepEqual(await kinds(q, m), ["received", "to_rebuild", "from_rebuild"]);
    assert.equal(await statusOf(q, m), "stock");
  } finally {
    await pg.close();
  }
});

test("an approved assign puts the machine on the account once", async () => {
  const { pg, q } = await fresh();
  try {
    const id = await asset(q, "ZZ-AS-1");
    const m = await machineOf(q, "assets", id);
    // finalizeAssign's order (stock-actions.ts): the warehouse record first, then the account unit.
    await q("update assets set status = 'deployed', site = 'front-lobby', pallet = null, level = null, line_no = null, sold_to = $2 where id = $1", [id, CAFE]);
    await q("insert into account_equipment (customer, catalog_model, equipment_name, serial) values ($1, $2, $2, 'ZZ-AS-1')", [CAFE, MODEL]);
    assert.deepEqual(await kinds(q, m), ["received", "placed"], "the unit added after its record changes no place");
    const [{ state }] = await q("select state from machines where id = $1", [m]);
    assert.equal(state.status, "account");
    assert.equal(state.by, undefined, "the unit says so now, not the warehouse record");
  } finally {
    await pg.close();
  }
});
