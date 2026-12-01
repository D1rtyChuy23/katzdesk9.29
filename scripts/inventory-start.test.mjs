// Starting a year-end count (Chuy, 12/1): who may start it, one open at a time, the sheets it makes and what each one
// starts with. Made-up parts, machines and tickets; the roster's real techs.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { inventoryDb } from "./inventory-test-db.mjs";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ??= "postgres://127.0.0.1:9/unused";
const I = await import("../src/lib/ops/inventory.ts");
const A = await import("../src/lib/ops/inventory-api.ts");

const plansFor = async (sql) => (await A.loadInventoryState(sql, "u-boss")).plans;

test("an admin starts a count; its sheets and starting lines", async () => {
  const db = await inventoryDb();
  try {
    const a29 = await db.part("ZZP-A29", { rack: "A", shelf: "2", bin: "9" });
    const a210 = await db.part("ZZP-A210", { rack: "A", shelf: "2", bin: "10" });
    const b11 = await db.part("ZZP-B11", { rack: "B", shelf: "1", bin: "1" });
    const nobin = await db.part("ZZP-NOBIN");
    const hidden = await db.part("ZZP-HID", { rack: "C", shelf: "1", bin: "1", hidden: true });
    const service = await db.part("ZZS-1", { item_class: "Service", rack: "C", shelf: "1", bin: "2" });
    const unclassed = await db.part("ZZP-NOCLASS", { item_class: null, rack: "C", shelf: "1", bin: "3" });
    const merged = await db.part("ZZP-MERGED", { rack: "C", shelf: "1", bin: "4" });
    await db.query("update billing_items set merged_into = $1 where id = $2", [a29, merged]);
    const ready1 = await db.machine("ZZ Brewer", "barn-back");
    const ready2 = await db.machine("ZZ Grinder", "barn-back", "ready", { line: 2 });
    const lobby = await db.machine("ZZ Brewer", "front-lobby", "deployed");
    await db.machine("ZZ Brewer", "barn-back", "sold");
    await db.machine("ZZ Brewer", "barn-back", "removed");
    const vanPart = await db.part("ZZP-VAN");
    const oldPart = await db.part("ZZP-OLD");
    await db.ticketWithPart("Ryan Gloria", "ZZP-VAN", 30);
    await db.ticketWithPart("Ryan Gloria", "ZZP-OLD", 400);

    const plans = await plansFor(db.sql);
    const { countId } = await A.startCount(db.sql, "u-boss", { name: "2026 Year-End", sheets: plans });
    const sheets = await db.query("select id, name, kind, mode, location, site, tech from inventory_sheets where count_id = $1 order by sort", [countId]);
    const sheet = (name) => sheets.find((s) => s.name === name);
    const items = async (name) =>
      (await db.query("select billing_item_id, asset_id, source from inventory_lines where sheet_id = $1 order by id", [sheet(name).id])).map((r) => r.billing_item_id ?? r.asset_id);

    const room = await items("Houston parts room");
    assert.deepEqual(new Set(room), new Set([a29, a210, b11, unclassed]), "binned counted items only");
    for (const gone of [nobin, hidden, service, merged]) assert.ok(!room.includes(gone));
    assert.deepEqual(new Set(await items("Barn · back rack")), new Set([ready1, ready2]));
    assert.deepEqual(await items("Lobby"), [lobby]);
    const ryan = await items("Ryan Gloria's vehicle");
    assert.ok(ryan.includes(vanPart) && !ryan.includes(oldPart));
    assert.equal(sheet("Ryan Gloria's vehicle").location, "Houston - WH");
    assert.equal(sheet("Bill McKinley's vehicle").location, "Dallas WH");
    const [count] = await db.query("select name, status, opened_by, locations from inventory_counts where id = $1", [countId]);
    assert.deepEqual([count.name, count.status, count.opened_by], ["2026 Year-End", "open", "boss"]);
    assert.deepEqual(count.locations, ["Houston - WH", "Dallas WH", "San Antonio WH"]);
  } finally {
    await db.pg.close();
  }
});

test("only an Admin can start; Sales can't count", async () => {
  const db = await inventoryDb();
  try {
    const plans = await plansFor(db.sql);
    await assert.rejects(A.startCount(db.sql, "u-ryan", { name: "2026 Year-End", sheets: plans }), /Only an Admin can start a count\./);
    assert.equal(await A.canCount(db.sql, "u-sales"), false);
    assert.equal(await A.canCount(db.sql, "u-blank"), true);
    assert.equal(await A.canCount(db.sql, "u-wh"), true);
    assert.equal(await A.canCount(db.sql, "u-ryan"), true);
    const state = await A.loadInventoryState(db.sql, "u-sales");
    assert.deepEqual([state.canAdmin, state.canCount], [false, false]);
  } finally {
    await db.pg.close();
  }
});

test("one open count; a blank name or no sheets is refused", async () => {
  const db = await inventoryDb();
  try {
    const plans = await plansFor(db.sql);
    await assert.rejects(A.startCount(db.sql, "u-boss", { name: "  ", sheets: plans }), /Name the count/);
    await assert.rejects(A.startCount(db.sql, "u-boss", { name: "X", sheets: plans.map((p) => ({ ...p, include: false })) }), /Pick at least one sheet/);
    await A.startCount(db.sql, "u-boss", { name: "2026 Year-End", sheets: plans });
    await assert.rejects(A.startCount(db.sql, "u-boss", { name: "Again", sheets: plans }), /A count is already open: 2026 Year-End/);
  } finally {
    await db.pg.close();
  }
});

test("unticked sheets aren't made", async () => {
  const db = await inventoryDb();
  try {
    const { countId } = await A.startCount(db.sql, "u-boss", { name: "2026 Year-End", sheets: await plansFor(db.sql) });
    const names = (await db.query("select name from inventory_sheets where count_id = $1", [countId])).map((r) => r.name);
    assert.ok(!names.includes("Out of State"));
    assert.ok(!names.includes("Jesus Garcia's vehicle"));
    assert.ok(names.includes("Brandon Chappell's vehicle"));
  } finally {
    await db.pg.close();
  }
});

test("locations save and come back; an unknown location is refused", async () => {
  const db = await inventoryDb();
  try {
    const s = I.defaultLocationSettings();
    await A.saveLocationSettings(db.sql, { ...s, techLocations: { ...s.techLocations, "Ryan Gloria": "Dallas WH" } });
    const back = await A.loadLocationSettings(db.sql);
    assert.equal(back.techLocations["Ryan Gloria"], "Dallas WH");
    const plans = await plansFor(db.sql);
    assert.equal(plans.find((p) => p.tech === "Ryan Gloria").location, "Dallas WH");
    await assert.rejects(
      A.startCount(db.sql, "u-boss", { name: "2026 Year-End", sheets: [{ ...plans[0], location: "Austin WH" }] }),
      /Unknown location: Austin WH/,
    );
  } finally {
    await db.pg.close();
  }
});
