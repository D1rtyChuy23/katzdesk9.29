// M5 (Chuy approved 12/3): marking an install Installed is one step. Its pulled warehouse records go to the account
// (a no-serial one paired with the unit the install made), and a record that can't stays pulled without stopping
// Installed. Made-up data.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ||= "postgres://127.0.0.1:9/katzdesk-test-unused";

const { machinesDb, CAFE, OTHER, MODEL } = await import("./machines-test-db.mjs");
const { oneStep } = await import("../src/lib/db.ts");
const api = await import("../src/lib/ops/api.ts");
const { syncInstallUnits } = await import("../src/lib/ops/inspection-api.ts");
const { installedStep } = await import("../src/lib/ops/machine-moves.ts");

const INSTALLED = { equipStatus: "Installed", complete: true };
const asset = async (q, serial, model = MODEL) =>
  (
    await q(
      "insert into assets (kind, model, serial, qty, site, pallet, level, line_no, status) values ('equip', $1, $2, 1, 'barn-back', 'A', 1, 1, 'ready') returning id, machine_id",
      [model, serial],
    )
  )[0];
/** An install for the cafe listing `equipment`, with the warehouse record pulled for it and its list loaded. */
async function pulledFor(sql, q, a, equipment = MODEL) {
  const [{ id }] = await q("insert into installs (customer, equipment) values ($1, $2) returning id", [CAFE, equipment]);
  await api.assignAssetToInstallFor(sql, { assetId: a.id, installId: Number(id) }, { userId: "u_tech" });
  await syncInstallUnits(sql, Number(id));
  return Number(id);
}
const kinds = async (q, mid) => (await q("select kind from machine_events where machine_id = $1 order by id", [mid])).map((r) => r.kind);
const record = async (q, id) => (await q("select status, site, sold_to, install_id, locked_by from assets where id = $1", [id]))[0];
const installed = async (q, id) => (await q("select complete, equip_status from installs where id = $1", [id]))[0];

test("Installed places its pulled records and the machine gets one placed", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const a = await asset(q, "ZZ-IN-1");
    const id = await pulledFor(sql, q, a);
    assert.equal((await kinds(q, a.machine_id)).at(-1), "pulled", "pulled, not placed, while the install is pending");
    const out = await oneStep(sql, (tx) => installedStep(tx, id, INSTALLED, "u_boss"));
    assert.deepEqual(out, { placed: [a.id], kept: [] });
    assert.deepEqual(await record(q, a.id), { status: "at-account", site: "account", sold_to: CAFE, install_id: id, locked_by: null });
    assert.deepEqual((await kinds(q, a.machine_id)).slice(-2), ["pulled", "placed"]);
    assert.deepEqual(await installed(q, id), { complete: true, equip_status: "Installed" });
    const [line] = await q("select detail from activity where entity_type = 'asset' and entity_id = $1 and action = 'installed'", [a.id]);
    assert.equal(line.detail, `Installed at ${CAFE} with install #${id}`);
  } finally {
    await close();
  }
});

test("a no-serial record pairs with the unit the install made", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const a = await asset(q, null, "Test grinder");
    const id = await pulledFor(sql, q, a, "Test grinder");
    const [u] = await q("select id, machine_id from account_equipment where created_by_install = $1", [id]);
    assert.notEqual(u.machine_id, a.machine_id, "the install's no-serial unit starts on its own machine");
    await oneStep(sql, (tx) => installedStep(tx, id, INSTALLED, "u_boss"));
    assert.equal((await q("select machine_id from account_equipment where id = $1", [u.id]))[0].machine_id, a.machine_id);
    assert.equal((await q("select merged_into from machines where id = $1", [u.machine_id]))[0].merged_into, a.machine_id);
    assert.deepEqual((await kinds(q, a.machine_id)).slice(-2), ["pulled", "placed"]);
  } finally {
    await close();
  }
});

test("a record whose serial is on another account stays pulled, and Installed still goes through", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    await q("insert into account_equipment (customer, catalog_model, equipment_name, serial, serial_key) values ($1, $2, $2, 'ZZ-WM-1', katz_serial_key('ZZ-WM-1'))", [OTHER, MODEL]);
    const a = await asset(q, "ZZ-WM-1");
    const id = await pulledFor(sql, q, a);
    const out = await oneStep(sql, (tx) => installedStep(tx, id, INSTALLED, "u_boss"));
    assert.deepEqual(out, { placed: [], kept: [{ assetId: a.id, reason: "waiting on a move" }] });
    assert.equal((await record(q, a.id)).status, "assigned");
    assert.equal((await installed(q, id)).complete, true);
  } finally {
    await close();
  }
});

test("a person's lock keeps the record pulled", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const a = await asset(q, "ZZ-LK-2");
    const id = await pulledFor(sql, q, a);
    await q("update assets set locked_by = 'boss.zz' where id = $1", [a.id]);
    const out = await oneStep(sql, (tx) => installedStep(tx, id, INSTALLED, "u_boss"));
    assert.deepEqual(out.kept, [{ assetId: a.id, reason: "locked" }]);
    assert.equal((await record(q, a.id)).status, "assigned");
  } finally {
    await close();
  }
});

test("no unit to pair keeps the record pulled", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const a = await asset(q, null, "Test grinder");
    const id = await pulledFor(sql, q, a, MODEL);
    const out = await oneStep(sql, (tx) => installedStep(tx, id, INSTALLED, "u_boss"));
    assert.deepEqual(out.kept, [{ assetId: a.id, reason: "no unit to pair" }]);
  } finally {
    await close();
  }
});

test("a failure in the step keeps none of it", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const a = await asset(q, "ZZ-FA-1");
    const id = await pulledFor(sql, q, a);
    const events = (await kinds(q, a.machine_id)).length;
    await q("alter table assets add constraint zz_fail check (site <> 'account') not valid");
    await assert.rejects(oneStep(sql, (tx) => installedStep(tx, id, INSTALLED, "u_boss")), /zz_fail/);
    assert.equal((await installed(q, id)).complete, false);
    assert.equal((await record(q, a.id)).status, "assigned");
    assert.equal((await kinds(q, a.machine_id)).length, events);
  } finally {
    await close();
  }
});

test("the step's code uses only its tx", () => {
  const src = readFileSync(new URL("../src/lib/ops/machine-moves.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /\b(ready|getSql)\(|await import\(/);
});

test("fix: a no-serial record whose machine still has a listed unit doesn't pull the install's unit onto it", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const a = await asset(q, null, "Test grinder");
    // An earlier unit made from this record still lists it at another account.
    await q("insert into account_equipment (customer, catalog_model, equipment_name, machine_id) values ($1, 'Test grinder', 'Test grinder', $2)", [OTHER, a.machine_id]);
    const id = await pulledFor(sql, q, a, "Test grinder");
    const [u] = await q("select id, machine_id from account_equipment where created_by_install = $1", [id]);
    const out = await oneStep(sql, (tx) => installedStep(tx, id, INSTALLED, "u_boss"));
    assert.deepEqual(out.placed, [a.id], "the record still goes to the account");
    assert.equal((await q("select machine_id from account_equipment where id = $1", [u.id]))[0].machine_id, u.machine_id, "the install's unit keeps its own machine");
    assert.equal((await q("select merged_into from machines where id = $1", [u.machine_id]))[0].merged_into, null);
  } finally {
    await close();
  }
});

test("fix: the lock 0091 stamped on pulls before 12/3 is the system's, not a person's", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const a = await asset(q, "ZZ-OLDLOCK-1");
    const id = await pulledFor(sql, q, a);
    await q("update assets set locked_at = now(), locked_by = 'System (assigned or sold)' where id = $1", [a.id]);
    const out = await oneStep(sql, (tx) => installedStep(tx, id, INSTALLED, "u_boss"));
    assert.deepEqual(out, { placed: [a.id], kept: [] });
    assert.equal((await record(q, a.id)).locked_by, null);
  } finally {
    await close();
  }
});

test("fix: a person's lock still keeps the record pulled", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const a = await asset(q, "ZZ-OLDLOCK-2");
    const id = await pulledFor(sql, q, a);
    await q("update assets set locked_at = now(), locked_by = 'System admin Chuy' where id = $1", [a.id]);
    const out = await oneStep(sql, (tx) => installedStep(tx, id, INSTALLED, "u_boss"));
    assert.deepEqual(out, { placed: [], kept: [{ assetId: a.id, reason: "locked" }] });
  } finally {
    await close();
  }
});

test("fix: a placed record can't be Removed from its install back to a rack", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const a = await asset(q, "ZZ-NOREM-1");
    const id = await pulledFor(sql, q, a);
    await oneStep(sql, (tx) => installedStep(tx, id, INSTALLED, "u_boss"));
    await assert.rejects(() => api.unassignAssetFromInstallFor(sql, { assetId: a.id, installId: id }, { userId: "u_boss" }), /at the account/);
    assert.deepEqual(await record(q, a.id), { status: "at-account", site: "account", sold_to: CAFE, install_id: id, locked_by: null });
  } finally {
    await close();
  }
});

test("a record still pulled can be Removed, as before", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const a = await asset(q, "ZZ-NOREM-2");
    const id = await pulledFor(sql, q, a);
    await api.unassignAssetFromInstallFor(sql, { assetId: a.id, installId: id }, { userId: "u_boss" });
    assert.equal((await record(q, a.id)).status, "ready");
  } finally {
    await close();
  }
});
