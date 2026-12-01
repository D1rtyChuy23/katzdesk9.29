// Corrigo's total after the discount, and WO numbers Corrigo reuses (Chuy, 12/1). Billing Backfill showed
// "Corrigo ≠ NetSuite" on WO-1052/1123/1142/1145 where Corrigo matches NetSuite: KatzDesk held the pre-discount amount,
// and a second WO-1123 (another customer) could land on the first one's ticket. Made-up accounts and amounts.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ??= "postgres://127.0.0.1:9/unused";
const C = await import("../src/lib/ops/corrigo.ts");
const { applyCorrigoRows, previewCorrigoRecords } = await import("../src/lib/ops/corrigo-import.ts");

async function freshDb() {
  const pg = new PGlite({ parsers: { 20: Number, 1082: (v) => v } });
  const dir = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) await pg.exec(readFileSync(new URL(name, dir), "utf8"));
  const query = async (text, params) => (await pg.query(text, params)).rows;
  const sql = Object.assign(async (strings, ...values) => query(strings.reduce((a, s, i) => `${a}$${i}${s}`), values), { query });
  for (const name of ["ZZ Rock Church", "ZZ Arts Foundation", "ZZ Test Diner"]) await query("insert into directory_customers (name) values ($1)", [name]);
  const ticket = async (wo, customer, net) =>
    Number(
      (
        await query(
          "insert into service_jobs (kind, call_id, customer, wo, status, received, corrigo_net, notes) values ('service', $1, $2, $1, 'Completed', '2026-10-01', $3, 'keep me') returning id",
          [wo, customer, net],
        )
      )[0].id,
    );
  const net = async (id) => Number((await query("select corrigo_net from service_jobs where id = $1", [id]))[0].corrigo_net);
  return { pg, sql, query, ticket, net };
}

const HEAD = ["ST#", "Operational Status", "Customer Name", "Type", "Problem Description", "Total Invoice"];
const file = (rows, head = HEAD) => C.parseCorrigoMatrix([head, ...rows]).records;
const rowFor = (preview, wo, customer) => preview.rows.find((r) => r.canonicalWo === wo && (r.fileCustomer ?? r.customer) === customer);

test("Total Invoice is the total even when a pre-discount column comes first", () => {
  for (const other of ["Invoice Amount", "Invoice Total", "WO Total", "Work Order Total", "Total Invoice Amount"]) {
    const first = C.parseCorrigoMatrix([["ST#", "Customer Name", other, "Total Invoice"], ["1123", "ZZ Rock Church", "$300.00", "$0.00"]]).records[0];
    assert.equal(first.total, 0, `${other} before Total Invoice`);
    const after = C.parseCorrigoMatrix([["ST#", "Customer Name", "Total Invoice", other], ["1123", "ZZ Rock Church", "$0.00", "$300.00"]]).records[0];
    assert.equal(after.total, 0, `${other} after Total Invoice`);
  }
});

test("a 100% discount's $0.00 total is read as 0, not as blank", () => {
  assert.equal(file([["1142", "Completed", "ZZ Test Diner", "Request", "Leak", "$0.00"]])[0].total, 0);
  assert.equal(file([["1142", "Completed", "ZZ Test Diner", "Request", "Leak", 0]])[0].total, 0);
});

test("one WO number on two customers' rows stays two rows; a cost line with no customer joins its WO", () => {
  const recs = file([
    ["1123", "Completed", "ZZ Rock Church", "Request", "Leak", "$0.00"],
    ["1123", "Completed", "ZZ Arts Foundation", "Request", "Grinder", "$185.00"],
    ["1052", "Completed", "ZZ Test Diner", "Request", "Leak", "$365.00"],
    ["1052", "", "", "", "", ""],
  ]);
  assert.equal(recs.length, 3);
  const pick = (wo, c) => recs.find((r) => r.canonicalWo === wo && r.customer === c);
  assert.equal(pick("WO-1123", "ZZ Rock Church").total, 0);
  assert.equal(pick("WO-1123", "ZZ Arts Foundation").total, 185);
  assert.equal(pick("WO-1052", "ZZ Test Diner").total, 365);
  assert.notEqual(pick("WO-1123", "ZZ Rock Church").rowKey, pick("WO-1123", "ZZ Arts Foundation").rowKey);
});

test("a reused number never updates another customer's ticket; the right one takes the total after discount", async () => {
  const { pg, sql, query, ticket, net } = await freshDb();
  try {
    const church = await ticket("WO-1123", "ZZ Rock Church", 300);
    const diner = await ticket("WO-1052", "ZZ Test Diner", 150);
    const before = await query("select id, notes, status, customer, wo, po, issue from service_jobs order by id");
    const preview = await previewCorrigoRecords(
      sql,
      file([
        ["1123", "Completed", "ZZ Arts Foundation", "Request", "Grinder", "$185.00"],
        ["1123", "Completed", "ZZ Rock Church", "Request", "Leak", "$0.00"],
        ["1052", "Completed", "ZZ Test Diner", "Request", "Leak", "$365.00"],
      ]),
    );
    const own = rowFor(preview, "WO-1123", "ZZ Rock Church");
    const stranger = rowFor(preview, "WO-1123", "ZZ Arts Foundation");
    assert.equal(own.jobId, church);
    assert.deepEqual(own.corrigoNetChange, { from: 300, to: 0 });
    assert.notEqual(stranger.jobId, church, "another customer's row isn't matched to the church's ticket");
    assert.equal(stranger.holdBack, true, "and it starts unticked");
    assert.match(stranger.matchNote ?? "", /ZZ Rock Church/);

    // Confirm with every row that would be ticked by default.
    await applyCorrigoRows(sql, preview.rows.filter((r) => !r.holdBack && !r.needsReview), "boss");
    assert.deepEqual([await net(church), await net(diner)], [0, 365]);
    const after = await query("select id, notes, status, customer, wo, po, issue from service_jobs where id = any($1::int[]) order by id", [[church, diner]]);
    assert.deepEqual(after.map((r) => [r.id, r.notes, r.customer, r.wo]), before.filter((r) => [church, diner].includes(r.id)).map((r) => [r.id, r.notes, r.customer, r.wo]));
  } finally {
    await pg.close();
  }
});

test("a row whose only same-number ticket is another customer's starts unticked, with a New ticket choice", async () => {
  const { pg, sql, query, ticket, net } = await freshDb();
  try {
    const church = await ticket("WO-1123", "ZZ Rock Church", 300);
    const preview = await previewCorrigoRecords(sql, file([["1123", "Completed", "ZZ Arts Foundation", "Request", "Grinder", "$185.00"]]));
    const row = rowFor(preview, "WO-1123", "ZZ Arts Foundation");
    // Nothing says for sure it's another job (no service locations), so it still points at the church's ticket, unticked.
    assert.deepEqual([row.action, row.jobId, row.holdBack], ["update", church, true]);
    assert.match(row.matchNote ?? "", /WO-1123 is ZZ Rock Church's ticket #\d+, but this row is ZZ Arts Foundation/);
    const asNew = row.reusedNumber.asNew;
    assert.deepEqual([asNew.action, asNew.jobId, asNew.newTicket, asNew.conflictIds], ["create", null, true, null]);
    // Left unticked, Confirm writes nothing to the church's ticket.
    await applyCorrigoRows(sql, preview.rows.filter((r) => !r.holdBack), "boss");
    assert.equal(await net(church), 300);
    // "New ticket instead": a ticket of its own, never the church's, and the end-of-import merge doesn't fold them.
    await applyCorrigoRows(sql, [asNew], "boss");
    assert.equal(await net(church), 300);
    const both = await query("select customer, corrigo_net::float as net, duplicate_of from service_jobs where wo = 'WO-1123' order by id");
    assert.deepEqual(both, [
      { customer: "ZZ Rock Church", net: 300, duplicate_of: null },
      { customer: "ZZ Arts Foundation", net: 185, duplicate_of: null },
    ]);
  } finally {
    await pg.close();
  }
});

test("the same customer spelled another way still updates its ticket", async () => {
  const { pg, sql, ticket, net } = await freshDb();
  try {
    const diner = await ticket("WO-1145", "ZZ Test Diner", 304);
    const preview = await previewCorrigoRecords(sql, file([["1145", "Completed", "zz test diner  BRSO-TX123", "Request", "Leak", "$0.00"]]));
    const row = preview.rows.find((r) => r.canonicalWo === "WO-1145");
    assert.equal(row.jobId, diner);
    assert.equal(row.holdBack ?? false, false);
    await applyCorrigoRows(sql, preview.rows, "boss");
    assert.equal(await net(diner), 0);
  } finally {
    await pg.close();
  }
});

const LOC_HEAD = [...HEAD, "Service Location Name"];

test("a different name no account has stays on its ticket but unticked, with a New ticket choice (review, 12/1)", async () => {
  const { pg, sql, ticket, net } = await freshDb();
  try {
    const church = await ticket("WO-1123", "ZZ Rock Church", 300);
    const alone = await previewCorrigoRecords(sql, file([["1123", "Completed", "Menil Foundation Inc", "Request", "Grinder", "$185.00"]]));
    const row = alone.rows.find((r) => r.canonicalWo === "WO-1123");
    assert.deepEqual([row.action, row.jobId, row.holdBack, !!row.reusedNumber], ["update", church, true, true]);
    // With the church's own row in the file, the other is a new ticket and the church takes its $0.00.
    const both = await previewCorrigoRecords(
      sql,
      file([
        ["1123", "Completed", "Menil Foundation Inc", "Request", "Grinder", "$185.00"],
        ["1123", "Completed", "ZZ Rock Church", "Request", "Leak", "$0.00"],
      ]),
    );
    const menil = rowFor(both, "WO-1123", "Menil Foundation Inc");
    assert.deepEqual([menil.action, menil.jobId, menil.holdBack, menil.newTicket], ["create", null, true, true]);
    await applyCorrigoRows(sql, both.rows.filter((r) => !r.holdBack && !r.needsReview), "boss");
    assert.equal(await net(church), 0);
  } finally {
    await pg.close();
  }
});

test("the same customer's name as written still matches by number, ticked", async () => {
  const { pg, sql, ticket } = await freshDb();
  try {
    const diner = await ticket("WO-1150", "ZZ Test Diner", 120);
    const preview = await previewCorrigoRecords(sql, file([["1150", "Completed", "ZZ Test Diner LLC", "Request", "Leak", "$95.00"]]));
    const row = preview.rows.find((r) => r.canonicalWo === "WO-1150");
    assert.deepEqual([row.action, row.jobId, row.holdBack ?? false], ["update", diner, false]);
  } finally {
    await pg.close();
  }
});

test("two customers' rows with one number and no ticket yet make two tickets at Confirm (review, 12/1)", async () => {
  const { pg, sql, query } = await freshDb();
  try {
    const preview = await previewCorrigoRecords(
      sql,
      file([
        ["1123", "Completed", "ZZ Rock Church", "Request", "Leak", "$0.00"],
        ["1123", "Completed", "ZZ Arts Foundation", "Request", "Grinder", "$185.00"],
      ]),
    );
    assert.deepEqual(preview.rows.map((r) => r.action), ["create", "create"]);
    await applyCorrigoRows(sql, preview.rows, "boss");
    const made = await query("select customer, corrigo_net::float as net, duplicate_of from service_jobs where wo = 'WO-1123' order by id");
    assert.deepEqual(made, [
      { customer: "ZZ Rock Church", net: 0, duplicate_of: null },
      { customer: "ZZ Arts Foundation", net: 185, duplicate_of: null },
    ]);
    // Imported again, each row finds its own ticket and nothing new is made (review, 12/1: an unwrapped desk).
    const again = await previewCorrigoRecords(
      sql,
      file([
        ["1123", "Completed", "ZZ Rock Church", "Request", "Leak", "$0.00"],
        ["1123", "Completed", "ZZ Arts Foundation", "Request", "Grinder", "$190.00"],
      ]),
    );
    const ids = made.length && (await query("select id from service_jobs where wo = 'WO-1123' order by id")).map((r) => r.id);
    assert.deepEqual(again.rows.map((r) => [r.action, r.jobId, r.holdBack ?? false, r.conflictIds]), [
      ["update", ids[0], false, null],
      ["update", ids[1], false, null],
    ]);
    await applyCorrigoRows(sql, again.rows, "boss");
    assert.deepEqual((await query("select corrigo_net::float as net from service_jobs where wo = 'WO-1123' order by id")).map((r) => r.net), [0, 190]);
  } finally {
    await pg.close();
  }
});

test("another Corrigo service location with the same number is another job, even for the same customer", async () => {
  const { pg, sql, query, ticket, net } = await freshDb();
  try {
    const store = await ticket("WO-1160", "ZZ Test Diner", 200);
    await query("update service_jobs set service_location = 'ZZ Test Diner #546' where id = $1", [store]);
    const preview = await previewCorrigoRecords(
      sql,
      file([["1160", "Completed", "ZZ Test Diner", "Request", "Leak", "$80.00", "ZZ Test Diner #612"]], LOC_HEAD),
    );
    const row = preview.rows.find((r) => r.canonicalWo === "WO-1160");
    assert.notEqual(row.jobId, store);
    assert.equal(row.holdBack, true);
    await applyCorrigoRows(sql, preview.rows, "boss");
    assert.equal(await net(store), 200);
    // The other store's ticket is its own: the end-of-import merge doesn't fold it into #546's (review, 12/1).
    assert.deepEqual(
      await query("select service_location, duplicate_of from service_jobs where wo = 'WO-1160' order by id"),
      [
        { service_location: "ZZ Test Diner #546", duplicate_of: null },
        { service_location: "ZZ Test Diner #612", duplicate_of: null },
      ],
    );
    // The same location (its ServiceChannel id aside) is the same job.
    const again = await previewCorrigoRecords(
      sql,
      file([["1160", "Completed", "Some Corrigo Spelling LLC", "Request", "Leak", "$80.00", "zz test diner #546 BRSO-TX546"]], LOC_HEAD),
    );
    assert.equal(again.rows.find((r) => r.canonicalWo === "WO-1160" && r.fileCustomer === "Some Corrigo Spelling LLC").jobId, store);
  } finally {
    await pg.close();
  }
});

test("the import screen offers New ticket instead on a reused number, and keys rows by number and customer", () => {
  const screen = readFileSync(new URL("../src/components/desk/corrigo-import.tsx", import.meta.url), "utf8");
  assert.match(screen, /return row\.rowKey \|\| row\.matchKey \|\| row\.canonicalWo \|\| row\.wo;/);
  assert.match(screen, /data-testid="corrigo-reused-new-ticket"/);
  assert.match(screen, /New ticket instead/);
  assert.match(screen, /r\.reusedNumber && drafts\[rowKey\(r\)\]\?\.asNew \? r\.reusedNumber\.asNew : r/);
});

test("one customer's two stores with one number stay two rows in the file (review, 12/1)", () => {
  const recs = file(
    [
      ["1160", "Completed", "ZZ Test Diner", "Request", "Leak", "$81.00", "ZZ Test Diner #612"],
      ["1160", "Completed", "ZZ Test Diner", "Request", "Leak", "$201.00", "ZZ Test Diner #546"],
      ["1160", "", "ZZ Test Diner", "", "", "", ""],
    ],
    LOC_HEAD,
  );
  assert.deepEqual(recs.map((r) => [r.serviceLocation, r.total]), [["ZZ Test Diner #612", 81], ["ZZ Test Diner #546", 201]]);
});
