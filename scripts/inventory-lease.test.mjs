// Lease / Loan on a year-end count (Chuy, 12/1: "Add them in"): account machines Katz loaned or leased out are still
// Katz's in NetSuite, so they go into the number to enter, per item by Part #. Units that can't be placed on one item,
// and units with no ownership set, are listed apart; the numbers freeze when the count closes.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { inventoryDb } from "./inventory-test-db.mjs";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ??= "postgres://127.0.0.1:9/unused";
const L = await import("../src/lib/ops/inventory-lease.ts");

async function equipmentItem(db, sku, mpn) {
  const id = await db.part(sku, { kind: "equipment", item_class: "Equipment" });
  if (mpn) await db.query("update billing_items set mfr_part = $2 where id = $1", [id, mpn]);
  return id;
}

let seq = 0;
const unit = (db, { ownership, partNumber = null, account = "ZZ Diner", model = "ZZ Grinder" }) =>
  db.query("insert into account_equipment (customer, catalog_model, equipment_name, serial, ownership, part_number) values ($1, $2, $2, $3, $4, $5)", [
    account,
    model,
    `SN-${++seq}`,
    ownership,
    partNumber,
  ]);

test("Loaned and Leased units count per item by Part #", async () => {
  const db = await inventoryDb();
  try {
    const grinder = await equipmentItem(db, "ZZE-GR", "MZ-100");
    await unit(db, { ownership: "Loaner", partNumber: "MZ-100" });
    await unit(db, { ownership: "loan", partNumber: "mz 100" });
    await unit(db, { ownership: "Lease", partNumber: "ZZE-GR" });
    const ll = await L.leaseLoanNow(db.sql);
    assert.equal(ll.byItem.get(grinder), 3, "the MPN and the SKU both name the item, punctuation and case aside");
    assert.equal(ll.cantPlace.length, 0);
    assert.equal(ll.asOf, null, "live");
  } finally {
    await db.pg.close();
  }
});

test("Owned and sold units are left out, retired units too", async () => {
  const db = await inventoryDb();
  try {
    const grinder = await equipmentItem(db, "ZZE-GR", "MZ-100");
    for (const ownership of ["Owned", "Sold", "Purchased"]) await unit(db, { ownership, partNumber: "MZ-100" });
    await db.query(
      "insert into account_equipment_retired (unit_id, customer, catalog_model, equipment_name, ownership, part_number, unit) values (999, 'ZZ Diner', 'ZZ Grinder', 'ZZ Grinder', 'Loaned', 'MZ-100', '{}')",
    );
    const ll = await L.leaseLoanNow(db.sql);
    assert.equal(ll.byItem.get(grinder) ?? 0, 0);
    assert.equal(ll.cantPlace.length + ll.notSet.length, 0);
  } finally {
    await db.pg.close();
  }
});

test("no Part #, or one two parts share, is Can't place", async () => {
  const db = await inventoryDb();
  try {
    await equipmentItem(db, "ZZE-A", "SHARED-1");
    await equipmentItem(db, "ZZE-B", "SHARED-1");
    await unit(db, { ownership: "Loaned", partNumber: null, account: "ZZ One" });
    await unit(db, { ownership: "Leased", partNumber: "SHARED-1", account: "ZZ Two" });
    await unit(db, { ownership: "Loaned", partNumber: "NOT-AN-ITEM", account: "ZZ Three" });
    const ll = await L.leaseLoanNow(db.sql);
    assert.equal(ll.byItem.size, 0);
    assert.deepEqual(
      ll.cantPlace.map((u) => [u.account, u.partNumber]),
      [
        ["ZZ One", null],
        ["ZZ Three", "NOT-AN-ITEM"],
        ["ZZ Two", "SHARED-1"],
      ],
    );
    assert.equal(ll.cantPlace[0].model, "ZZ Grinder");
    assert.ok(ll.cantPlace[0].serial);
  } finally {
    await db.pg.close();
  }
});

test("ownership not set is its own list, outside the total", async () => {
  const db = await inventoryDb();
  try {
    const grinder = await equipmentItem(db, "ZZE-GR", "MZ-100");
    await unit(db, { ownership: null, partNumber: "MZ-100", account: "ZZ Blank" });
    await unit(db, { ownership: "  ", partNumber: "MZ-100", account: "ZZ Spaces" });
    await unit(db, { ownership: "Loaned", partNumber: "MZ-100" });
    const ll = await L.leaseLoanNow(db.sql);
    assert.equal(ll.byItem.get(grinder), 1);
    assert.deepEqual(
      ll.notSet.map((u) => u.account),
      ["ZZ Blank", "ZZ Spaces"],
    );
  } finally {
    await db.pg.close();
  }
});

test("the snapshot freezes it", async () => {
  const db = await inventoryDb();
  try {
    const grinder = await equipmentItem(db, "ZZE-GR", "MZ-100");
    await unit(db, { ownership: "Loaned", partNumber: "MZ-100" });
    await unit(db, { ownership: "Loaned", partNumber: null, account: "ZZ Nowhere" });
    await unit(db, { ownership: null, partNumber: "MZ-100", account: "ZZ Blank" });
    const [{ id: countId }] = await db.query("insert into inventory_counts (name, opened_by) values ('2026 Year-End', 'boss') returning id");
    await L.snapshotLeaseLoan(db.sql, countId);
    await L.snapshotLeaseLoan(db.sql, countId); // a second close replaces the first snapshot, never adds to it
    await db.query("update inventory_counts set status = 'closed', closed_at = now(), closed_by = 'boss' where id = $1", [countId]);
    await unit(db, { ownership: "Loaned", partNumber: "MZ-100" });

    const frozen = await L.leaseLoanFor(db.sql, countId);
    assert.equal(frozen.byItem.get(grinder), 1, "the unit loaned after the close isn't in it");
    assert.deepEqual(frozen.cantPlace.map((u) => u.account), ["ZZ Nowhere"]);
    assert.deepEqual(frozen.notSet.map((u) => u.account), ["ZZ Blank"]);
    assert.match(String(frozen.asOf), /^\d{4}-\d{2}-\d{2}T/);

    await db.query("update inventory_counts set status = 'open' where id = $1", [countId]);
    assert.equal((await L.leaseLoanFor(db.sql, countId)).byItem.get(grinder), 2, "an open count reads it live");
  } finally {
    await db.pg.close();
  }
});

test("a closed count with no Lease / Loan units still says when it froze (review, 12/2)", async () => {
  const db = await inventoryDb();
  try {
    const [{ id: countId }] = await db.query(
      "insert into inventory_counts (name, opened_by, status, closed_at, closed_by) values ('2026 Year-End', 'boss', 'closed', '2026-12-31 16:00:00-06', 'boss') returning id",
    );
    const ll = await L.leaseLoanFor(db.sql, countId);
    assert.equal(ll.byItem.size, 0);
    assert.equal(ll.asOf, "2026-12-31T22:00:00.000Z", "the close, not \"read live\"");
  } finally {
    await db.pg.close();
  }
});
