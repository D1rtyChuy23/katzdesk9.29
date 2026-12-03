// M5 PR B (Chuy, 12/3: "leave a history of it on the account during the time it was there"; he picked "machines that
// were here"): an account's machines that were there and left, read from M4's timeline (machine_events). Made-up data.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ||= "postgres://127.0.0.1:9/katzdesk-test-unused";

const { staysAt, wentToText, machinesThatWereHere } = await import("../src/lib/ops/machine-stays.ts");
const { machinesDb, CAFE, OTHER } = await import("./machines-test-db.mjs");

const HERE = { customer: "ZZ Lopez Cafe", customerId: 7 };
const at = (customer, customer_id = 7) => ({ status: "account", customer, ...(customer_id ? { customer_id } : {}) });
const ev = (machineId, day, kind, from, to) => ({ machineId, model: "Bunn ITCB-DV", serial: `SN-${machineId}`, at: day, kind, from, to });

test("a move away is a stay from its arrival to its departure", () => {
  const stays = staysAt(
    [ev(1, "2026-12-04", "placed", null, at("ZZ Lopez Cafe")), ev(1, "2027-01-15", "moved", at("ZZ Lopez Cafe"), at("ZZ Diner", 9))],
    HERE,
  );
  assert.deepEqual(stays, [{ machineId: 1, model: "Bunn ITCB-DV", serial: "SN-1", from: "2026-12-04", to: "2027-01-15", wentTo: "moved to ZZ Diner" }]);
});

test("back to the warehouse, sold, pulled, no record left; retired and merged are left out", () => {
  const stays = staysAt(
    [
      ev(1, "2026-12-05", "placed", null, at("ZZ Lopez Cafe")),
      ev(1, "2026-12-09", "returned", at("ZZ Lopez Cafe"), { status: "stock", site: "barn-back" }),
      ev(2, "2026-12-05", "placed", null, at("ZZ Lopez Cafe")),
      ev(2, "2026-12-10", "sold", at("ZZ Lopez Cafe"), { status: "sold", customer: "ZZ Diner" }),
      ev(3, "2026-12-05", "placed", null, at("ZZ Lopez Cafe")),
      ev(3, "2026-12-11", "retired", at("ZZ Lopez Cafe"), { status: "retired", customer: "ZZ Lopez Cafe" }),
      ev(4, "2026-12-05", "placed", null, at("ZZ Lopez Cafe")),
      ev(4, "2026-12-12", "merged", at("ZZ Lopez Cafe"), { status: "merged", merged_into: 9 }),
      ev(5, "2026-12-05", "placed", null, at("ZZ Lopez Cafe")),
      ev(5, "2026-12-13", "gone", at("ZZ Lopez Cafe"), { status: "none" }),
    ],
    HERE,
  );
  assert.deepEqual(
    stays.map((s) => [s.machineId, s.to, s.wentTo]),
    [
      [5, "2026-12-13", "no record left"],
      [2, "2026-12-10", "sold to ZZ Diner"],
      [1, "2026-12-09", "back to the warehouse"],
    ],
    "newest departure first",
  );
});

test("came back and left again: two stays", () => {
  const stays = staysAt(
    [
      ev(1, "2026-12-04", "placed", null, at("ZZ Lopez Cafe")),
      ev(1, "2026-12-08", "moved", at("ZZ Lopez Cafe"), at("ZZ Diner", 9)),
      ev(1, "2026-12-20", "moved", at("ZZ Diner", 9), at("ZZ Lopez Cafe")),
      ev(1, "2027-01-02", "returned", at("ZZ Lopez Cafe"), { status: "stock" }),
    ],
    HERE,
  );
  assert.deepEqual(
    stays.map((s) => [s.from, s.to]),
    [
      ["2026-12-20", "2027-01-02"],
      ["2026-12-04", "2026-12-08"],
    ],
  );
});

test("an account merged into this one after the machine arrived: the stay is found by its departure", () => {
  const stays = staysAt(
    [ev(1, "2026-12-04", "placed", null, at("ZZ Old Cafe", 3)), ev(1, "2027-01-15", "moved", at("ZZ Lopez Cafe"), at("ZZ Diner", 9))],
    HERE,
  );
  assert.deepEqual(stays.map((s) => [s.from, s.to]), [["2026-12-04", "2027-01-15"]]);
});

test("a stay from before the timeline has no start", () => {
  const stays = staysAt([ev(1, "2026-12-15", "moved", at("ZZ Lopez Cafe"), at("ZZ Diner", 9))], HERE);
  assert.equal(stays[0].from, null);
});

test("an account matches by id when both have one, else by name in any capitals", () => {
  const byName = { customer: "zz lopez cafe ", customerId: null };
  assert.equal(staysAt([ev(1, "2026-12-15", "moved", at("ZZ Lopez Cafe", null), at("ZZ Diner", 9))], byName).length, 1);
  assert.equal(staysAt([ev(1, "2026-12-15", "moved", at("ZZ Lopez Cafe", 8), at("ZZ Diner", 9))], HERE).length, 0, "another id");
});

test("where it went, for each status", () => {
  assert.equal(wentToText({ status: "account", customer: "ZZ Diner" }), "moved to ZZ Diner");
  assert.equal(wentToText({ status: "stock", site: "barn-back" }), "back to the warehouse");
  assert.equal(wentToText({ status: "sold", customer: "ZZ Diner" }), "sold to ZZ Diner");
  assert.equal(wentToText({ status: "job", install_id: 12 }), "pulled for install #12");
  assert.equal(wentToText({ status: "job", job_id: 30 }), "pulled for ticket #30");
  assert.equal(wentToText({ status: "rebuild", rebuild: "Zz refurb" }), "onto a rebuild");
  assert.equal(wentToText({ status: "none" }), "no record left");
});

test("machinesThatWereHere reads the account's departures from the database", async () => {
  const { q, sql, close } = await machinesDb();
  try {
    const [{ id: cafeId }] = await q("select id from directory_customers where name = $1", [CAFE]);
    const [{ id: mid }] = await q("insert into machines (serial_key, serial, model, origin_table, origin_id) values ('zzws1', 'ZZ-WS-1', 'Bunn ITCB-DV', 'assets', 0) returning id");
    await q(
      `insert into machine_events (machine_id, at, kind, from_state, to_state, actor) values
         ($1, '2026-12-04 15:00+00', 'placed', null, $2, 'boss.zz'),
         ($1, '2027-01-15 15:00+00', 'moved', $2, $3, 'boss.zz')`,
      [mid, JSON.stringify({ status: "account", customer: CAFE, customer_id: cafeId }), JSON.stringify({ status: "account", customer: OTHER })],
    );
    const stays = await machinesThatWereHere(sql, { customer: CAFE, customerId: cafeId });
    assert.deepEqual(stays, [{ machineId: mid, model: "Bunn ITCB-DV", serial: "ZZ-WS-1", from: "2026-12-04", to: "2027-01-15", wentTo: `moved to ${OTHER}` }]);
    assert.deepEqual(await machinesThatWereHere(sql, { customer: OTHER, customerId: null }), []);
  } finally {
    await close();
  }
});

test("eventsInStay keeps the stay's days, the end days included", async () => {
  const { eventsInStay } = await import("../src/lib/ops/machine-page.ts");
  const e = (at) => ({ at, kind: "status", text: at, who: null, link: null });
  const events = [e("2027-01-16"), e("2027-01-15 09:00"), e("2026-12-04"), e("2026-12-03 10:00"), e("")];
  assert.deepEqual(
    eventsInStay(events, "2026-12-04", "2027-01-15").map((x) => x.at),
    ["2027-01-15 09:00", "2026-12-04"],
  );
  assert.deepEqual(
    eventsInStay(events, null, "2026-12-04").map((x) => x.at),
    ["2026-12-04", "2026-12-03 10:00"],
    "before 12/2: everything up to the day it left",
  );
});

test("the account list and the Machine page carry the stay", async () => {
  const { readFileSync } = await import("node:fs");
  const list = readFileSync(new URL("../src/components/desk/account-history.tsx", import.meta.url), "utf8");
  assert.match(list, /data-testid="were-here"/);
  assert.match(list, /listMachinesThatWereHere/);
  assert.match(list, /Machines that were here/);
  const page = readFileSync(new URL("../src/routes/_app/machines.$machineId.tsx", import.meta.url), "utf8");
  assert.match(page, /data-testid="machine-stay-filter"/);
  assert.match(page, /validateSearch/);
});
