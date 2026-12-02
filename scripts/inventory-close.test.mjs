// Closing a year-end count (Chuy, 12/1): close freezes every sheet and takes the Lease / Loan snapshot, reopen
// unfreezes it, and the admin's progress shows each location's count span, the line flags, "Bill these first",
// "Needs an item" and "Can't place".
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { inventoryDb } from "./inventory-test-db.mjs";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ??= "postgres://127.0.0.1:9/unused";
const A = await import("../src/lib/ops/inventory-api.ts");
const G = await import("../src/lib/ops/inventory-progress.ts");

async function started(db, name = "2026 Year-End", only = null) {
  const plans = (await A.loadInventoryState(db.sql, "u-boss")).plans.filter((p) => !only || only.includes(p.name));
  const { countId } = await A.startCount(db.sql, "u-boss", { name, sheets: plans });
  const sheets = await db.query("select id, name, location from inventory_sheets where count_id = $1", [countId]);
  return { countId, sheets, sheet: (n) => sheets.find((s) => s.name === n).id };
}

async function counted(db, sheetId, partId, at, qty = 3, workbook = null) {
  const [{ id }] = await db.query(
    `insert into inventory_lines (sheet_id, billing_item_id, qty, source, counted_at, counted_by, workbook_qty) values ($1, $2, $3, 'added', $4, 'ryan', $5)
     on conflict (sheet_id, billing_item_id) where billing_item_id is not null and asset_id is null
     do update set qty = excluded.qty, counted_at = excluded.counted_at, workbook_qty = excluded.workbook_qty
     returning id`,
    [sheetId, partId, qty, at, workbook],
  );
  return Number(id);
}

const loaned = (db, partNumber, account = "ZZ Diner") =>
  db.query("insert into account_equipment (customer, catalog_model, equipment_name, ownership, part_number) values ($1, 'ZZ Grinder', 'ZZ Grinder', 'Loaned', $2)", [account, partNumber]);

const history = (db, countId) => db.query("select action, actor_name from activity where entity_type = 'inventory_count' and entity_id = $1 order by id", [countId]);

test("close freezes every sheet and snapshots Lease / Loan", async () => {
  const db = await inventoryDb();
  try {
    const p = await db.part("ZZP-1", { rack: "A", shelf: "1", bin: "1" });
    const grinder = await db.part("ZZE-GR", { kind: "equipment", item_class: "Equipment" });
    await loaned(db, "ZZE-GR");
    const { countId, sheet } = await started(db);
    const room = sheet("Houston parts room");
    const line = (await A.loadSheet(db.sql, room)).lines.find((l) => l.itemId === p);

    await assert.rejects(G.closeCount(db.sql, "u-ryan", { countId }), /Only an Admin can close the count/);
    await G.closeCount(db.sql, "u-boss", { countId });
    const [c] = await db.query("select status, closed_by, closed_at from inventory_counts where id = $1", [countId]);
    assert.equal(c.status, "closed");
    assert.equal(c.closed_by, "boss");
    assert.ok(c.closed_at);
    const snap = await db.query("select billing_item_id, units from inventory_lease_snapshot where count_id = $1 and problem is null", [countId]);
    assert.deepEqual(snap, [{ billing_item_id: grinder, units: 1 }]);
    assert.deepEqual(await history(db, countId), [{ action: "closed", actor_name: "boss" }]);

    await assert.rejects(A.saveLine(db.sql, "u-ryan", { lineId: line.id, qty: 2, seenAt: null }), /This count is closed/);
    await assert.rejects(A.setSheetDone(db.sql, "u-ryan", { sheetId: room, done: true }), /This count is closed/);
    await assert.rejects(G.closeCount(db.sql, "u-boss", { countId }), /This count is closed/);
  } finally {
    await db.pg.close();
  }
});

test("reopen unfreezes; the next close takes a new snapshot", async () => {
  const db = await inventoryDb();
  try {
    const p = await db.part("ZZP-1", { rack: "A", shelf: "1", bin: "1" });
    const grinder = await db.part("ZZE-GR", { kind: "equipment", item_class: "Equipment" });
    await loaned(db, "ZZE-GR");
    const { countId, sheet } = await started(db);
    await G.closeCount(db.sql, "u-boss", { countId });
    await assert.rejects(G.reopenCount(db.sql, "u-ryan", { countId }), /Only an Admin can reopen the count/);
    await G.reopenCount(db.sql, "u-boss", { countId });
    const line = (await A.loadSheet(db.sql, sheet("Houston parts room"))).lines.find((l) => l.itemId === p);
    const saved = await A.saveLine(db.sql, "u-ryan", { lineId: line.id, qty: 2, seenAt: null });
    assert.equal(saved.line.qty, 2, "counting works again");
    const [c] = await db.query("select status, closed_by from inventory_counts where id = $1", [countId]);
    assert.deepEqual(c, { status: "open", closed_by: null });

    await loaned(db, "ZZE-GR", "ZZ Cafe");
    await G.closeCount(db.sql, "u-boss", { countId });
    const snap = await db.query("select billing_item_id, units from inventory_lease_snapshot where count_id = $1 and problem is null", [countId]);
    assert.deepEqual(snap, [{ billing_item_id: grinder, units: 2 }], "the new snapshot replaced the old one");
    assert.deepEqual(
      (await history(db, countId)).map((h) => h.action),
      ["closed", "reopened", "closed"],
    );
  } finally {
    await db.pg.close();
  }
});

test("reopen is refused while another count is open", async () => {
  const db = await inventoryDb();
  try {
    const first = await started(db, "2025 Year-End", ["Houston parts room"]);
    await G.closeCount(db.sql, "u-boss", { countId: first.countId });
    await started(db, "2026 Year-End", ["Houston parts room"]);
    await assert.rejects(G.reopenCount(db.sql, "u-boss", { countId: first.countId }), /Another count is open: 2026 Year-End/);
    const [c] = await db.query("select status from inventory_counts where id = $1", [first.countId]);
    assert.equal(c.status, "closed");
    assert.deepEqual((await history(db, first.countId)).map((h) => h.action), ["closed"]);
  } finally {
    await db.pg.close();
  }
});

test("a location over 2 days is flagged", async () => {
  const db = await inventoryDb();
  try {
    const p = await db.part("ZZP-1");
    const q = await db.part("ZZP-2");
    const { countId, sheet, sheets } = await started(db, "2026 Year-End", ["Houston parts room", "Ryan Gloria's vehicle", "Bill McKinley's vehicle", "San Antonio"]);
    await counted(db, sheet("Houston parts room"), p, "2026-12-15 09:00:00-06");
    await counted(db, sheet("Ryan Gloria's vehicle"), q, "2026-12-18 10:00:00-06");
    const bill = sheet("Bill McKinley's vehicle");
    await counted(db, bill, p, "2026-12-16 08:00:00-06");
    await counted(db, bill, q, "2026-12-16 15:00:00-06");
    await db.query("update inventory_sheets set done_at = '2026-12-17 09:00:00-06', done_by = 'bill' where id = $1", [bill]);
    assert.ok(sheets.some((s) => s.location === "San Antonio WH"));

    const prog = await G.loadProgress(db.sql, countId);
    const span = (loc) => prog.locationSpans.find((s) => s.location === loc);
    assert.equal(span("Houston - WH").flagged, true, "12/15 to 12/18 is more than 2 days");
    assert.equal(span("Houston - WH").days, 3);
    assert.ok(span("Houston - WH").first.startsWith("2026-12-15"));
    assert.equal(span("Dallas WH").flagged, false);
    assert.equal(span("Dallas WH").days, 1, "first count to the last sheet's Done");
    assert.deepEqual(span("San Antonio WH"), { location: "San Antonio WH", first: null, last: null, days: null, flagged: false });
  } finally {
    await db.pg.close();
  }
});

test("progress lists Bill these first, Needs an item and Can't place", async () => {
  const db = await inventoryDb();
  try {
    const p = await db.part("ZZP-1", { rack: "A", shelf: "1", bin: "1" });
    await db.machine("ZZ Untied Brewer", "barn-back");
    await loaned(db, null, "ZZ Nowhere");
    const { countId, sheet } = await started(db);
    const room = sheet("Houston parts room");
    const big = await counted(db, room, p, "2026-12-15 09:00:00-06", 150, 12);
    const [{ id: job }] = await db.query(
      "insert into service_jobs (kind, call_id, customer, wo, status, received, completed_at, technician) values ('service', 'C-1', 'ZZ Diner', 'WO-1', 'Completed', '2026-12-10', '2026-12-10', 'Ryan Gloria') returning id",
    );
    await db.query("insert into ticket_charges (job_id, item, qty, rate, kind) values ($1, 'PARTS : ZZP-1', 2, 10, 'part')", [job]);

    await assert.rejects(G.loadProgressFor(db.sql, "u-ryan", { countId }), /Only an Admin/);
    const prog = await G.loadProgress(db.sql, countId);
    assert.ok(prog.sheets.length > 3);
    assert.deepEqual(
      prog.billTheseFirst.map((r) => [r.type, r.refId, r.parts]),
      [["service", Number(job), [{ partId: p, qty: 2 }]]],
    );
    assert.equal(prog.partLabels[p], "ZZP-1 · Part ZZP-1");
    assert.deepEqual(
      prog.needsItem.map((m) => m.model),
      ["ZZ Untied Brewer"],
    );
    assert.deepEqual(
      prog.cantPlace.map((u) => u.account),
      ["ZZ Nowhere"],
    );
    const mine = prog.flags.filter((f) => f.lineId === big).map((f) => f.text);
    assert.deepEqual(mine, ["100 or more", "Changed 10× or by 100+"]);
    assert.equal(prog.flags.find((f) => f.lineId === big).sheetId, room);
  } finally {
    await db.pg.close();
  }
});
