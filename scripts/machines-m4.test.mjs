// One Record Per Machine, phase M4 (Chuy approved 12/2): every machine has a stored status and a timeline of status
// events, kept up to date from the old tables by the database (migration 0151). One rule reads a machine's records;
// deferred triggers refresh it and write an event only when its status or place changes. Made-up data.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ||= "postgres://127.0.0.1:9/katzdesk-test-unused";

const dir = new URL("../migrations/", import.meta.url);
const files = readdirSync(dir).filter((n) => n.endsWith(".sql")).sort();
const M4 = "0151_machines_m4.sql";

async function beforeM4() {
  const pg = new PGlite();
  for (const f of files.filter((f) => f < M4)) await pg.exec(readFileSync(new URL(f, dir), "utf8"));
  const q = async (t, p) => (await pg.query(t, p)).rows;
  const runM4 = async () => {
    for (const f of files.filter((f) => f >= M4)) await pg.exec(readFileSync(new URL(f, dir), "utf8"));
  };
  return { pg, q, runM4 };
}
async function all() {
  const b = await beforeM4();
  await b.runM4();
  return b;
}

const unit = async (q, serial, customer = "Zz Cafe") =>
  (await q("insert into account_equipment (customer, catalog_model, equipment_name, serial) values ($1, 'Zz Brewer', 'Zz Brewer', $2) returning *", [customer, serial]))[0];
const asset = async (q, serial, o = {}) =>
  (
    await q(
      "insert into assets (kind, model, site, serial, qty, status, pallet, level, line_no, sold_to) values ('equip', 'Zz Grinder', $1, $2, 1, $3, $4, $5, $6, $7) returning *",
      [o.site ?? "barn-back", serial, o.status ?? "ready", o.pallet ?? null, o.level ?? null, o.line ?? null, o.soldTo ?? null],
    )
  )[0];
const machineOf = async (q, table, id) => (await q(`select machine_id from ${table} where id = $1`, [id]))[0].machine_id;
const stateOf = async (q, mid) => (await q("select katz_machine_state($1) as s", [mid]))[0].s;
const stored = async (q, mid) => (await q("select status, state from machines where id = $1", [mid]))[0];
const events = async (q, mid) => q("select kind, from_state, to_state, actor, action, source_table from machine_events where machine_id = $1 order by id", [mid]);

test("the state rule: account, rebuild, job, account by warehouse record, sold, removed, stock, retired, none", async () => {
  const { pg, q } = await all();
  try {
    const u = await unit(q, "SN-ACC1");
    assert.deepEqual(await stateOf(q, u.machine_id), { status: "account", customer: "Zz Cafe" });

    const pulled = await asset(q, "SN-REB1", { status: "assigned", site: "field" });
    const [{ id: rb }] = await q("insert into rebuilds (title, account) values ('Zz refurb', 'Katz Coffee Service Dept.') returning id");
    await q("insert into rebuild_machines (rebuild_id, model, serial, asset_id, pulled_at) values ($1, 'Zz Grinder', 'SN-REB1', $2, now())", [rb, pulled.id]);
    assert.deepEqual(await stateOf(q, pulled.machine_id), { status: "rebuild", rebuild_id: rb, rebuild: "Zz refurb" }, "a rebuild wins over its assigned record");

    const job = await asset(q, "SN-JOB1", { status: "assigned", site: "field" });
    assert.deepEqual(await stateOf(q, job.machine_id), { status: "job" });

    const placed = await asset(q, "SN-DEP1", { status: "deployed", site: "front-lobby", soldTo: "Zz Diner" });
    assert.deepEqual(await stateOf(q, placed.machine_id), { status: "account", customer: "Zz Diner", by: "warehouse" });

    const sold = await asset(q, "SN-SOLD1", { status: "sold", site: "sold", soldTo: "Zz Diner" });
    assert.deepEqual(await stateOf(q, sold.machine_id), { status: "sold", customer: "Zz Diner" });

    const removed = await asset(q, "SN-REM1", { status: "removed", site: "removed" });
    assert.deepEqual(await stateOf(q, removed.machine_id), { status: "removed" });

    const stock = await asset(q, "SN-STK1", { pallet: "A", level: 2, line: 3 });
    assert.deepEqual(await stateOf(q, stock.machine_id), { status: "stock", site: "barn-back", spot: "A-2-3" });

    const r = (
      await q("insert into account_equipment_retired (unit_id, customer, catalog_model, equipment_name, serial, unit) values (99999, 'Zz Gone', 'Zz Brewer', 'Zz Brewer', 'SN-RET1', '{}') returning *")
    )[0];
    assert.deepEqual(await stateOf(q, r.machine_id), { status: "retired", customer: "Zz Gone" });

    const lost = await asset(q, "SN-LOST1");
    await q("delete from assets where id = $1", [lost.id]);
    assert.deepEqual(await stateOf(q, lost.machine_id), { status: "none" }, "its record was deleted; the machine stays");
  } finally {
    await pg.close();
  }
});

test("an account unit wins, and says when the warehouse also has the machine in stock", async () => {
  const { pg, q } = await all();
  try {
    const a = await asset(q, "SN-BOTH1");
    const u = await unit(q, "SN-BOTH1");
    assert.equal(u.machine_id, a.machine_id, "one machine per serial (M1)");
    assert.deepEqual(await stateOf(q, u.machine_id), { status: "account", customer: "Zz Cafe", also_in_warehouse: true });
    await q("update assets set status = 'sold', site = 'sold', sold_to = 'Zz Cafe' where id = $1", [a.id]);
    assert.deepEqual(await stateOf(q, u.machine_id), { status: "account", customer: "Zz Cafe" }, "a sold record isn't in stock");
  } finally {
    await pg.close();
  }
});

test("the fill sets every machine's state and writes no events", async () => {
  const { pg, q, runM4 } = await beforeM4();
  try {
    const u = await unit(q, "SN-F1");
    const a = await asset(q, "SN-F2", { pallet: "B", level: 1, line: 4 });
    await runM4();
    assert.deepEqual(await stored(q, u.machine_id), { status: "account", state: { status: "account", customer: "Zz Cafe" } });
    assert.deepEqual(await stored(q, a.machine_id), { status: "stock", state: { status: "stock", site: "barn-back", spot: "B-1-4" } });
    assert.equal((await q("select count(*)::int as n from machine_events"))[0].n, 0);
    assert.equal((await q("select count(*)::int as n from machines where status is null"))[0].n, 0);
  } finally {
    await pg.close();
  }
});

test("a change of status or place writes one event; a change that keeps both writes none", async () => {
  const { pg, q } = await all();
  try {
    const a = await asset(q, "SN-EV1", { pallet: "A", level: 1, line: 1 });
    const m = a.machine_id;
    assert.deepEqual((await events(q, m)).map((e) => e.kind), ["received"], "a new warehouse record");
    await q("update assets set notes = 'dusty' where id = $1", [a.id]);
    await q("update assets set line_no = 2 where id = $1", [a.id]);
    await q("update assets set status = 'sold', site = 'sold', sold_to = 'Zz Diner' where id = $1", [a.id]);
    const ev = await events(q, m);
    assert.deepEqual(ev.map((e) => e.kind), ["received", "moved_in_warehouse", "sold"], "the notes edit wrote nothing");
    assert.deepEqual(ev[1].from_state, { status: "stock", site: "barn-back", spot: "A-1-1" });
    assert.deepEqual(ev[1].to_state, { status: "stock", site: "barn-back", spot: "A-1-2" });
    assert.equal(ev[2].source_table, "assets");
    assert.equal((await stored(q, m)).status, "sold");
  } finally {
    await pg.close();
  }
});

test("who did it comes from katz.actor and katz.action", async () => {
  const { pg, q } = await all();
  try {
    const a = await asset(q, "SN-WHO1");
    await pg.exec(
      `begin; select set_config('katz.actor', 'ryan', true), set_config('katz.action', 'move', true);
       update assets set status = 'assigned', site = 'field' where id = ${Number(a.id)}; commit;`,
    );
    const ev = await events(q, a.machine_id);
    assert.deepEqual(
      ev.map((e) => [e.kind, e.actor, e.action]),
      [
        ["received", "System", null],
        ["pulled", "ryan", "move"],
      ],
    );
  } finally {
    await pg.close();
  }
});

test("account to account is one moved event; a rename isn't a move", async () => {
  const { pg, q } = await all();
  try {
    const { renameOrMergeCustomer } = await import("../src/lib/ops/customer-identity.ts");
    const sql = Object.assign(async () => [], { query: q });
    const [{ id: a1 }] = await q("insert into directory_customers (name) values ('Zz One') returning id");
    const [{ id: a2 }] = await q("insert into directory_customers (name) values ('Zz Two') returning id");
    const u = await unit(q, "SN-MV1", "Zz One");
    assert.equal(u.customer_id, a1, "the C2 trigger linked the account");
    await q("update account_equipment set customer = 'Zz Two', customer_id = $2 where id = $1", [u.id, a2]);
    await renameOrMergeCustomer(sql, a2, "Zz Two Renamed", { force: true });
    assert.deepEqual((await events(q, u.machine_id)).map((e) => e.kind), ["placed", "moved"], "the app's rename moves no machine");
    assert.equal((await stored(q, u.machine_id)).state.customer, "Zz Two Renamed", "the stored state follows the name");
  } finally {
    await pg.close();
  }
});

test("a merged machine reads merged and its target is refreshed", async () => {
  const { pg, q } = await all();
  try {
    const a = await asset(q, "SN-MRG1");
    const blank = await unit(q, null);
    const lone = blank.machine_id;
    assert.notEqual(lone, a.machine_id);
    // Giving the blank unit the warehouse record's serial folds its own machine into the serial's (M1).
    await q("update account_equipment set serial = 'SN-MRG1' where id = $1", [blank.id]);
    assert.equal(await machineOf(q, "account_equipment", blank.id), a.machine_id);
    assert.deepEqual(await stored(q, lone), { status: "merged", state: { status: "merged", merged_into: a.machine_id } });
    assert.deepEqual((await stored(q, a.machine_id)).state, { status: "account", customer: "Zz Cafe", also_in_warehouse: true });
  } finally {
    await pg.close();
  }
});

test("a refresh that fails doesn't block the save", async () => {
  const { pg, q } = await all();
  try {
    const a = await asset(q, "SN-ERR1");
    await q("create or replace function katz_machine_state(mid integer) returns jsonb language plpgsql stable as $$ begin raise exception 'boom'; end $$");
    await q("update assets set status = 'sold', site = 'sold' where id = $1", [a.id]);
    assert.equal((await q("select status from assets where id = $1", [a.id]))[0].status, "sold", "the save went through");
    assert.equal((await stored(q, a.machine_id)).status, "stock", "the status stays as it was, for Link Check to show");
  } finally {
    await pg.close();
  }
});
