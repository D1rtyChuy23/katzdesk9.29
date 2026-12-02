// Open Pulls on a year-end count (Chuy, 12/1): a part on a bill whose record NetSuite hasn't invoiced yet is off the
// shelf but still on NetSuite's books. Which bills read as billed, which count each pull is compared with, where it
// bills from, and the "Bill these first" list.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { inventoryDb } from "./inventory-test-db.mjs";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ??= "postgres://127.0.0.1:9/unused";
const A = await import("../src/lib/ops/inventory-api.ts");
const P = await import("../src/lib/ops/inventory-pulls.ts");

const SHOP = "Katz Coffee Service Dept.";

/** A count with only these sheets (by name). */
async function started(db, names) {
  const plans = (await A.loadInventoryState(db.sql, "u-boss")).plans.filter((p) => names.includes(p.name));
  assert.equal(plans.length, names.length, "every named sheet is offered");
  const { countId } = await A.startCount(db.sql, "u-boss", { name: "2026 Year-End", sheets: plans });
  const sheets = await db.query("select id, name from inventory_sheets where count_id = $1", [countId]);
  return { countId, sheet: (name) => sheets.find((s) => s.name === name).id };
}

/** The part counted on a sheet at this moment (a timestamp with its offset). */
async function counted(db, sheetId, partId, at, qty = 3) {
  await db.query(
    `insert into inventory_lines (sheet_id, billing_item_id, qty, source, counted_at, counted_by) values ($1, $2, $3, 'added', $4, 'ryan')
     on conflict (sheet_id, billing_item_id) where billing_item_id is not null and asset_id is null
     do update set qty = excluded.qty, counted_at = excluded.counted_at, counted_by = excluded.counted_by`,
    [sheetId, partId, qty, at],
  );
}

let seq = 0;
/** A service ticket completed on `day` with a part on its Charges. */
async function ticket(db, { tech = "Ryan Gloria", sku, day, customer = "ZZ Diner", qty = 1, more = [] }) {
  const n = ++seq;
  const [{ id }] = await db.query(
    "insert into service_jobs (kind, call_id, customer, wo, status, received, completed_at, technician) values ('service', $1, $2, $3, 'Completed', $4, $4, $5) returning id",
    [`C-${n}`, customer, `WO-${n}`, day, tech],
  );
  for (const [s, q] of [[sku, qty], ...more])
    await db.query("insert into ticket_charges (job_id, item, qty, rate, kind) values ($1, 'PARTS : ' || $2, $3, 10, 'part')", [id, s, q]);
  return Number(id);
}

const invoiceOn = (db, jobId, status, location = null) =>
  db.query("insert into ticket_invoices (job_id, ns_invoice, invoice_date, status, total, amount_remaining, source, location) values ($1, $2, '2026-12-01', $3, 10, 10, 'so', $4)", [
    jobId,
    `INV-${++seq}`,
    status,
    location,
  ]);

/** An approved KatzDesk invoice on a PM, install or rebuild, with the part on it. */
async function approved(db, type, id, sku, customer = "ZZ Diner") {
  const [{ id: inv }] = await db.query(
    "insert into invoices (entity_type, entity_id, customer, total, approved_by, approved_at) values ($1, $2, $3, 10, 'chuy', now()) returning id",
    [type, id, customer],
  );
  await db.query("insert into invoice_lines (invoice_id, item, description, qty, rate, kind, sort) values ($1, 'PARTS : ' || $2, 'Part', 1, 10, 'part', 1)", [inv, sku]);
  return Number(inv);
}

const find = (pulls, type, refId) => pulls.filter((p) => p.type === type && p.refId === refId);

test("billed means a live NetSuite invoice; a rebuild, its Sales Order; QuickBooks history counts as billed", async () => {
  const db = await inventoryDb();
  try {
    await db.part("ZZP-1", { rack: "A", shelf: "1", bin: "1" });
    const { countId } = await started(db, ["Houston parts room"]);
    const open = await ticket(db, { sku: "ZZP-1", day: "2026-12-10" });
    await invoiceOn(db, open, "Open");
    const voided = await ticket(db, { sku: "ZZP-1", day: "2026-12-10" });
    await invoiceOn(db, voided, "Voided");
    const none = await ticket(db, { sku: "ZZP-1", day: "2026-12-10" });
    const qb = await ticket(db, { sku: "ZZP-1", day: "2026-12-10" });
    const [{ id: run }] = await db.query("insert into wo_history_runs (filename) values ('zz.csv') returning id");
    await db.query("insert into wo_history (run_id, history_ref, customer, job_id) values ($1, 'ZZ-QB-1', 'ZZ Diner', $2)", [run, qb]);

    const pm = async (billed) => {
      const [{ id }] = await db.query(
        "insert into pm_jobs (customer, wo, status, received, completed_at, technician) values ('ZZ Diner', $1, 'Completed', '2026-12-10', '2026-12-10', 'Ryan Gloria') returning id",
        [`PM-${++seq}`],
      );
      await approved(db, "pm", id, "ZZP-1");
      if (billed) await db.query("insert into record_ns_invoices (pm_id, wo_key, ns_invoice, status, total) values ($1, 'k', $2, 'Open', 10)", [id, `INV-${++seq}`]);
      return Number(id);
    };
    const pmBilled = await pm(true);
    const pmNot = await pm(false);
    const [{ id: ins }] = await db.query("insert into installs (customer, equipment, technician, completed_at) values ('ZZ Diner', 'Grinder', 'Ryan Gloria', '2026-12-10') returning id");
    await approved(db, "install", ins, "ZZP-1");
    await db.query("insert into record_ns_invoices (install_id, wo_key, ns_invoice, status, total) values ($1, 'k', 'INV-INS', 'Paid In Full', 10)", [ins]);

    const rebuild = async (onSo) => {
      const [{ id }] = await db.query("insert into rebuilds (title, account, status, actual_complete, owner) values ('ZZ refurb', $1, 'Complete', '2026-12-10', 'Ryan Gloria') returning id", [SHOP]);
      const inv = await approved(db, "rebuild", id, "ZZP-1", SHOP);
      if (onSo)
        await db.query("update invoices set on_sales_order_at = now(), on_sales_order_by = 'chuy', on_sales_order_version = invoice_version('rebuild', $2) where id = $1", [inv, id]);
      return Number(id);
    };
    const rbSo = await rebuild(true);
    const rbNot = await rebuild(false);

    const pulls = await P.loadPulls(db.sql, countId);
    const billed = (type, id) => {
      const mine = find(pulls, type, id);
      assert.equal(mine.length, 1, `${type} ${id} is one pull`);
      return mine[0].billed;
    };
    assert.equal(billed("service", open), true);
    assert.equal(billed("service", voided), false, "a voided invoice doesn't bill it");
    assert.equal(billed("service", none), false);
    assert.equal(billed("service", qb), true, "billed in QuickBooks");
    assert.equal(billed("pm", pmBilled), true);
    assert.equal(billed("pm", pmNot), false);
    assert.equal(billed("install", Number(ins)), true);
    assert.equal(billed("rebuild", rbSo), true, "a refurb on a Sales Order is billed");
    assert.equal(billed("rebuild", rbNot), false);
  } finally {
    await db.pg.close();
  }
});

test("before, after, same and uncounted", async () => {
  const db = await inventoryDb();
  try {
    const p = await db.part("ZZP-1", { rack: "A", shelf: "1", bin: "1" });
    const q = await db.part("ZZP-2", { rack: "A", shelf: "1", bin: "2" });
    const { countId, sheet } = await started(db, ["Houston parts room", "Ryan Gloria's vehicle"]);
    const van = sheet("Ryan Gloria's vehicle");
    const room = sheet("Houston parts room");
    // 23:30 in Chicago on 12/20 is 12/21 in UTC: the counted day is Chicago's.
    await counted(db, van, p, "2026-12-20 23:30:00-06");
    await counted(db, room, p, "2026-12-15 10:00:00-06");
    const before = await ticket(db, { sku: "ZZP-1", day: "2026-12-18" });
    const after = await ticket(db, { sku: "ZZP-1", day: "2026-12-22" });
    const same = await ticket(db, { sku: "ZZP-1", day: "2026-12-20" });
    const charles = await ticket(db, { tech: "Charles Foster", sku: "ZZP-1", day: "2026-12-16" });
    const nobody = await ticket(db, { sku: "ZZP-2", day: "2026-12-18" });

    const pulls = await P.loadPulls(db.sql, countId);
    const one = (id) => find(pulls, "service", id)[0];
    for (const [id, when] of [
      [before, "before"],
      [after, "after"],
      [same, "same"],
    ]) {
      assert.equal(one(id).when, when, `pull on ticket ${id}`);
      assert.equal(one(id).sheetId, van);
      assert.equal(one(id).countedDay, "2026-12-20");
      assert.equal(one(id).pullDay !== null, true);
    }
    assert.equal(one(charles).sheetId, room, "no van sheet: the parts room it bills from");
    assert.equal(one(charles).when, "after");
    assert.equal(one(nobody).partId, q);
    assert.equal(one(nobody).when, "uncounted", "a line left blank isn't a count");
    assert.equal(one(nobody).sheetId, null);
    assert.equal(one(nobody).countedDay, null);
  } finally {
    await db.pg.close();
  }
});

test("pulls before the NetSuite start don't count", async () => {
  const db = await inventoryDb();
  try {
    await db.part("ZZP-1");
    const { countId } = await started(db, ["Houston parts room"]);
    const early = await ticket(db, { sku: "ZZP-1", day: "2026-08-01" });
    const first = await ticket(db, { sku: "ZZP-1", day: "2026-08-22" });
    const pulls = await P.loadPulls(db.sql, countId);
    assert.equal(find(pulls, "service", early).length, 0);
    assert.equal(find(pulls, "service", first).length, 1, "the start day itself counts");
  } finally {
    await db.pg.close();
  }
});

test("shop work isn't a pull; deals and equipment lines aren't either", async () => {
  const db = await inventoryDb();
  try {
    await db.part("ZZP-1");
    await db.part("ZZE-1", { kind: "equipment", item_class: "Equipment" });
    const { countId } = await started(db, ["Houston parts room"]);
    const shop = await ticket(db, { sku: "ZZP-1", day: "2026-12-10", customer: SHOP });
    const shopBilled = await ticket(db, { sku: "ZZP-1", day: "2026-12-10", customer: "katz coffee service department" });
    await invoiceOn(db, shopBilled, "Open");
    const machine = await ticket(db, { sku: "ZZE-1", day: "2026-12-10" });
    const [{ id: deal }] = await db.query("insert into deals (customer, equipment, date_of_deal) values ('ZZ Diner', 'Grinder', '2026-12-10') returning id");
    await approved(db, "deal", deal, "ZZP-1");
    const pulls = await P.loadPulls(db.sql, countId);
    assert.equal(find(pulls, "service", shop).length, 0, "Service Dept. ticket with no bill: shop work");
    assert.equal(find(pulls, "service", shopBilled).length, 1, "a billed Service Dept. ticket is still a pull");
    assert.equal(find(pulls, "service", machine).length, 0, "an equipment line isn't a pull");
    assert.equal(find(pulls, "deal", Number(deal)).length, 0);
  } finally {
    await db.pg.close();
  }
});

test("location follows the bill", async () => {
  const db = await inventoryDb();
  try {
    await db.part("ZZP-1");
    const { countId } = await started(db, ["Houston parts room"]);
    const lance = await ticket(db, { tech: "Lance Oden", sku: "ZZP-1", day: "2026-12-10" });
    const dallas = await ticket(db, { sku: "ZZP-1", day: "2026-12-10" });
    await invoiceOn(db, dallas, "Open", "Dallas WH");
    const spelled = await ticket(db, { tech: "Lance Oden", sku: "ZZP-1", day: "2026-12-10" });
    await invoiceOn(db, spelled, "Open", "Houston WH");
    const plain = await ticket(db, { sku: "ZZP-1", day: "2026-12-10" });
    const pulls = await P.loadPulls(db.sql, countId);
    const at = (id) => find(pulls, "service", id)[0].location;
    assert.equal(at(lance), "San Antonio WH", "unbilled: the tech's warehouse");
    assert.equal(at(dallas), "Dallas WH", "the invoice's location wins");
    assert.equal(at(spelled), "Houston - WH", "spelled as the count spells it");
    assert.equal(at(plain), "Houston - WH");
  } finally {
    await db.pg.close();
  }
});

test("Bill these first groups unbilled pulls by record", async () => {
  const pull = (over) => ({
    type: "service",
    refId: 1,
    label: "C-1 · WO-1",
    customer: "ZZ Diner",
    tech: "Ryan Gloria",
    location: "Houston - WH",
    partId: 10,
    qty: 1,
    pullDay: "2026-12-10",
    billed: false,
    sheetId: null,
    countedDay: null,
    when: "uncounted",
    ...over,
  });
  const rows = P.billTheseFirst([
    pull({ refId: 1, partId: 10, qty: 2 }),
    pull({ refId: 1, partId: 11, qty: 1 }),
    pull({ refId: 2, pullDay: "2026-11-01", partId: 10 }),
    pull({ refId: 3, billed: true }),
    pull({ type: "pm", refId: 1, pullDay: null, partId: 12 }),
  ]);
  assert.deepEqual(
    rows.map((r) => [r.type, r.refId]),
    [
      ["service", 2],
      ["service", 1],
      ["pm", 1],
    ],
    "oldest first; a record with no day last; billed records drop off",
  );
  assert.deepEqual(rows[1].parts, [
    { partId: 10, qty: 2 },
    { partId: 11, qty: 1 },
  ]);
});

test("a ticket merged into an install as billed bills on its own invoice, apart from the install's lines (review, 12/2)", async () => {
  const db = await inventoryDb();
  try {
    await db.part("ZZP-1");
    const { countId } = await started(db, ["Houston parts room"]);
    const [{ id: ins }] = await db.query("insert into installs (customer, equipment, technician, completed_at) values ('ZZ Diner', 'Grinder', 'Ryan Gloria', '2026-12-10') returning id");
    await approved(db, "install", ins, "ZZP-1");
    const job = await ticket(db, { sku: "ZZP-1", day: "2026-12-09", qty: 2 });
    await invoiceOn(db, job, "Paid In Full");
    await db.query("update service_jobs set duplicate_of = id, merged_install_id = $2 where id = $1", [job, ins]);
    await db.query(`insert into ticket_install_merges (job_id, install_id, moved) values ($1, $2, '{"billedOn": "NetSuite invoice INV-M"}')`, [job, ins]);
    const pulls = await P.loadPulls(db.sql, countId);
    assert.deepEqual(find(pulls, "service", job).map((p) => [p.qty, p.billed]), [[2, true]], "the ticket's charges: billed on the ticket's invoice");
    assert.deepEqual(find(pulls, "install", Number(ins)).map((p) => [p.qty, p.billed]), [[1, false]], "the install's own line: not invoiced yet");
  } finally {
    await db.pg.close();
  }
});

test("an open ticket's pull day is its received day, not its scheduled day (spec; review, 12/2)", async () => {
  const db = await inventoryDb();
  try {
    const p = await db.part("ZZP-1");
    const { countId, sheet } = await started(db, ["Houston parts room", "Ryan Gloria's vehicle"]);
    await counted(db, sheet("Ryan Gloria's vehicle"), p, "2026-12-20 10:00:00-06");
    const [{ id }] = await db.query(
      "insert into service_jobs (kind, call_id, customer, wo, status, received, scheduled, technician) values ('service', 'C-OPEN', 'ZZ Diner', 'WO-OPEN', 'Open', '2026-12-10', '2026-12-28', 'Ryan Gloria') returning id",
    );
    await db.query("insert into ticket_charges (job_id, item, qty, rate, kind) values ($1, 'PARTS : ZZP-1', 1, 10, 'part')", [id]);
    const [pull] = find(await P.loadPulls(db.sql, countId), "service", Number(id));
    assert.equal(pull.pullDay, "2026-12-10");
    assert.equal(pull.when, "before");
  } finally {
    await db.pg.close();
  }
});

test("a bill line that names no KatzDesk part is listed apart, never totalled (spec; review, 12/2)", async () => {
  const db = await inventoryDb();
  try {
    await db.part("ZZP-1");
    const { countId } = await started(db, ["Houston parts room"]);
    const job = await ticket(db, { sku: "ZZP-1", day: "2026-12-10", more: [["NOT-A-PART-9", 2]] });
    await db.query("insert into ticket_charges (job_id, item, qty, rate, kind) values ($1, 'Labor', 1, 95, 'labor')", [job]);
    const [{ id: pm }] = await db.query(
      "insert into pm_jobs (customer, wo, status, received, completed_at, technician) values ('ZZ Diner', 'PM-LOOSE', 'Completed', '2026-12-10', '2026-12-10', 'Ryan Gloria') returning id",
    );
    await approved(db, "pm", pm, "ZZ-LOOSE");
    const loose = await P.loadUnmatchedPulls(db.sql, countId);
    assert.deepEqual(
      loose.map((l) => [l.type, l.refId, l.item, l.qty, l.billed, l.pullDay]),
      [
        ["pm", Number(pm), "PARTS : ZZ-LOOSE", 1, false, "2026-12-10"],
        ["service", job, "PARTS : NOT-A-PART-9", 2, false, "2026-12-10"],
      ],
      "part lines only: the labor line isn't listed",
    );
    assert.equal(loose[1].location, "Houston - WH");
    assert.deepEqual(
      find(await P.loadPulls(db.sql, countId), "service", job).map((p) => p.qty),
      [1],
      "only the line that names a part is a pull",
    );
  } finally {
    await db.pg.close();
  }
});

test("QuickBooks history on a merged duplicate bills its keeper (review, 12/2)", async () => {
  const db = await inventoryDb();
  try {
    await db.part("ZZP-1");
    const { countId } = await started(db, ["Houston parts room"]);
    const keeper = await ticket(db, { sku: "ZZP-1", day: "2026-12-10" });
    const [{ id: dup }] = await db.query(
      "insert into service_jobs (kind, call_id, customer, wo, status, received, completed_at, technician, duplicate_of) values ('service', 'C-DUP', 'ZZ Diner', 'WO-DUP', 'Completed', '2026-12-10', '2026-12-10', 'Ryan Gloria', $1) returning id",
      [keeper],
    );
    const [{ id: run }] = await db.query("insert into wo_history_runs (filename) values ('zz.csv') returning id");
    await db.query("insert into wo_history (run_id, history_ref, customer, job_id) values ($1, 'ZZ-QB-DUP', 'ZZ Diner', $2)", [run, dup]);
    assert.deepEqual(find(await P.loadPulls(db.sql, countId), "service", keeper).map((p) => p.billed), [true]);
  } finally {
    await db.pg.close();
  }
});

test("a loose line on a ticket with only a scheduled date is dated like a pull (review, 12/2)", async () => {
  const db = await inventoryDb();
  try {
    const { countId } = await started(db, ["Houston parts room"]);
    const [{ id }] = await db.query(
      "insert into service_jobs (kind, call_id, customer, wo, status, scheduled, technician) values ('service', 'C-SCH', 'ZZ Diner', 'WO-SCH', 'Open', '2026-12-12', 'Ryan Gloria') returning id",
    );
    await db.query("insert into ticket_charges (job_id, item, qty, rate, kind) values ($1, 'PARTS : NOT-A-PART-7', 1, 10, 'part')", [id]);
    const [{ id: gone }] = await db.query(
      "insert into service_jobs (kind, call_id, customer, wo, status, received, technician) values ('service', 'C-CAN', 'ZZ Diner', 'WO-CAN', 'Cancelled', '2026-12-12', 'Ryan Gloria') returning id",
    );
    await db.query("insert into ticket_charges (job_id, item, qty, rate, kind) values ($1, 'PARTS : NOT-A-PART-8', 1, 10, 'part')", [gone]);
    const loose = await P.loadUnmatchedPulls(db.sql, countId);
    assert.deepEqual(
      loose.map((l) => [l.refId, l.pullDay]),
      [[Number(id), "2026-12-12"]],
      "no received date: its scheduled day; a cancelled ticket isn't listed",
    );
  } finally {
    await db.pg.close();
  }
});
