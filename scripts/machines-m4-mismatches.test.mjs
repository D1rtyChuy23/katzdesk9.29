// M4's check (Chuy approved 12/2): Equipment Mismatches counted by machine agrees with today's rules. A list row and a
// visit unit on the same machine claim each other first; the rest go through today's matching. Made-up data.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ||= "postgres://127.0.0.1:9/katzdesk-test-unused";
const { findUnitMismatches } = await import("../src/lib/ops/inspection-api.ts");
const LC = await import("../src/lib/ops/link-check.ts");

async function db() {
  const pg = new PGlite();
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) await pg.exec(readFileSync(new URL(f, dir), "utf8"));
  const q = async (t, p) => (await pg.query(t, p)).rows;
  await q("insert into desk_accounts (user_id, username, approved, is_admin, desk_role) values ('zz-admin', 'zzadmin', true, true, 'admin')");
  await q("insert into directory_equipment (name) values ('Zz Brewer'), ('Zz Grinder')");
  await q("insert into directory_customers (name) values ('Zz Cafe')");
  return { pg, q, sql: { query: q } };
}
const unit = async (q, serial) =>
  (
    await q(
      "insert into account_equipment (customer, catalog_model, equipment_name, serial, serial_key) values ('Zz Cafe', 'Zz Brewer', 'Zz Brewer', $1, katz_serial_key($1)) returning id, machine_id",
      [serial],
    )
  )[0];
const install = async (q, serial, unitIds, equipment = "Zz Brewer") => {
  const [{ id }] = await q("insert into installs (customer, equipment, serial) values ('Zz Cafe', $2, $1) returning id", [serial, equipment]);
  for (const u of unitIds) await q("insert into install_inspection_units (install_id, equipment_id) values ($1, $2)", [id, u]);
  return Number(id);
};
const shape = (list) => list.map((m) => [m.installId, m.onlyOnPreInspection.map((u) => u.equipmentId), m.onlyOnList.map((r) => r.serial)]);

test("by machine agrees with today's rules when every unit is on its serial's machine", async () => {
  const { pg, q, sql } = await db();
  try {
    const a = await unit(q, "ZZSN-3");
    const extra = await unit(q, "ZZSN-4");
    const ok = await install(q, "ZZSN-3", [a.id]);
    const off = await install(q, "ZZSN-5", [extra.id], "Zz Grinder");
    const today = await findUnitMismatches(sql);
    assert.deepEqual(shape(today), [[off, [extra.id], ["ZZSN-5"]]], "only the install whose list and visit disagree");
    assert.deepEqual(shape(await findUnitMismatches(sql, { byMachine: true })), shape(today));
    const r = (await LC.linkCheckFor(sql, "zz-admin")).machines.mismatchesBothWays;
    assert.deepEqual(r, { today: 1, byMachine: 1, differ: [] });
    assert.ok(ok);
  } finally {
    await pg.close();
  }
});

test("a unit whose machine drifted from its serial makes the two ways differ, and Link Check lists the install", async () => {
  const { pg, q, sql } = await db();
  try {
    const a = await unit(q, "ZZSN-1");
    const b = await unit(q, "ZZSN-2");
    // A drift no save makes today: A on B's machine.
    await q("update account_equipment set machine_id = $2 where id = $1", [a.id, b.machine_id]);
    const id = await install(q, "ZZSN-2", [a.id, b.id]);
    assert.deepEqual(shape(await findUnitMismatches(sql)), [[id, [a.id], []]], "today: the row's serial claims B");
    assert.deepEqual(shape(await findUnitMismatches(sql, { byMachine: true })), [[id, [b.id], []]], "by machine: the row's machine claims A first");
    const r = (await LC.linkCheckFor(sql, "zz-admin")).machines.mismatchesBothWays;
    assert.equal(r.today, 1);
    assert.equal(r.byMachine, 1);
    assert.deepEqual(r.differ.map((d) => d.installId), [id]);
    assert.match(r.differ[0].today, /only on the pre-inspection: unit #\d+/);
  } finally {
    await pg.close();
  }
});
