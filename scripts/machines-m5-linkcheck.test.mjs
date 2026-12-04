// M5 (Chuy approved 12/3): Link Check lists warehouse records still pulled for an install that's Installed, by
// reason: waiting on a move, locked, no unit to pair, or from before M5 (old drift). Made-up data.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ||= "postgres://127.0.0.1:9/katzdesk-test-unused";

const { machinesDb, CAFE, OTHER, MODEL } = await import("./machines-test-db.mjs");
const api = await import("../src/lib/ops/api.ts");
const { syncInstallUnits } = await import("../src/lib/ops/inspection-api.ts");
const LC = await import("../src/lib/ops/link-check.ts");

async function pulledThenInstalled(sql, q, serial, { model = MODEL, equipment = MODEL } = {}) {
  const [a] = await q(
    "insert into assets (kind, model, serial, qty, site, pallet, level, line_no, status) values ('equip', $1, $2, 1, 'barn-back', 'A', 1, 1, 'ready') returning id",
    [model, serial],
  );
  const [{ id }] = await q("insert into installs (customer, equipment) values ($1, $2) returning id", [CAFE, equipment]);
  await api.assignAssetToInstallFor(sql, { assetId: a.id, installId: Number(id) }, { userId: "u_tech" });
  await syncInstallUnits(sql, Number(id));
  // Marked Installed with no step, as before M5.
  await q("update installs set complete = true, equip_status = 'Installed' where id = $1", [id]);
  return { assetId: Number(a.id), installId: Number(id) };
}

test("Link Check counts records pulled for an Installed install, by reason", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    await q("insert into account_equipment (customer, catalog_model, equipment_name, serial, serial_key) values ($1, $2, $2, 'ZZ-LW-1', katz_serial_key('ZZ-LW-1'))", [OTHER, MODEL]);
    const waiting = await pulledThenInstalled(sql, q, "ZZ-LW-1");
    const locked = await pulledThenInstalled(sql, q, "ZZ-LL-1");
    await q("update assets set locked_by = 'boss.zz' where id = $1", [locked.assetId]);
    const nounit = await pulledThenInstalled(sql, q, null, { model: "Test grinder" });
    const old = await pulledThenInstalled(sql, q, "ZZ-LO-1");
    const r = (await LC.linkCheckFor(sql, "u_boss")).machines.pulledInstalled;
    const by = Object.fromEntries(r.map((g) => [g.reason, g]));
    assert.deepEqual(Object.keys(by).sort(), ["can be placed", "locked", "no unit to pair", "waiting on a move"]);
    for (const [reason, rec] of [
      ["waiting on a move", waiting],
      ["locked", locked],
      ["no unit to pair", nounit],
      ["can be placed", old],
    ]) {
      assert.equal(by[reason].count, 1, reason);
      assert.deepEqual(by[reason].samples, [{ assetId: rec.assetId, installId: rec.installId, customer: CAFE }], reason);
    }
  } finally {
    await close();
  }
});

test("Link Check says none when no record is pulled for an Installed install", async () => {
  const { sql, close } = await machinesDb();
  try {
    assert.deepEqual((await LC.linkCheckFor(sql, "u_boss")).machines.pulledInstalled, []);
  } finally {
    await close();
  }
});

test("Place them: an admin places every record that can be placed, and the rest stay listed with their reason", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const old = await pulledThenInstalled(sql, q, "ZZ-PT-1");
    const old2 = await pulledThenInstalled(sql, q, "ZZ-PT-2");
    const locked = await pulledThenInstalled(sql, q, "ZZ-PT-3");
    await q("update assets set locked_by = 'boss.zz' where id = $1", [locked.assetId]);
    // A pending install's pulled record isn't touched.
    const [p] = await q("insert into assets (kind, model, serial, qty, site, pallet, level, line_no, status) values ('equip', $1, 'ZZ-PT-4', 1, 'barn-back', 'A', 1, 1, 'ready') returning id", [MODEL]);
    const [{ id: pending }] = await q("insert into installs (customer, equipment) values ($1, $2) returning id", [CAFE, MODEL]);
    await api.assignAssetToInstallFor(sql, { assetId: p.id, installId: Number(pending) }, { userId: "u_tech" });

    const out = await LC.placePulledForInstalledFor(sql, "u_boss");
    assert.deepEqual(out, { placed: 2, kept: 1, failed: [] });
    for (const rec of [old, old2]) {
      const [a] = await q("select status, site, sold_to, machine_id from assets where id = $1", [rec.assetId]);
      assert.deepEqual([a.status, a.site, a.sold_to], ["at-account", "account", CAFE]);
      const kinds = (await q("select kind from machine_events where machine_id = $1 order by id", [a.machine_id])).map((r) => r.kind);
      assert.equal(kinds.at(-1), "placed");
    }
    assert.equal((await q("select status from assets where id = $1", [p.id]))[0].status, "assigned", "a pending install's record stays pulled");
    const r = (await LC.linkCheckFor(sql, "u_boss")).machines.pulledInstalled;
    assert.deepEqual(r.map((g) => [g.reason, g.count]), [["locked", 1]]);
    // Run again: nothing left to place.
    assert.deepEqual(await LC.placePulledForInstalledFor(sql, "u_boss"), { placed: 0, kept: 1, failed: [] });
  } finally {
    await close();
  }
});

test("Place them is for admins", async () => {
  const { sql, close } = await machinesDb();
  try {
    await assert.rejects(() => LC.placePulledForInstalledFor(sql, "u_tech"), (e) => e.message === LC.LINK_CHECK_ADMIN_ONLY);
  } finally {
    await close();
  }
});
