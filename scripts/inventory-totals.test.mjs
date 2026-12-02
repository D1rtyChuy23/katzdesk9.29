// The number to enter in NetSuite (Chuy, 12/1): Counted + Lease / Loan + unbilled pulls from before the count − billed
// pulls from after it, per item and per item per location, with the flags the admin checks before entering.
import assert from "node:assert/strict";
import { test } from "node:test";

const T = await import("../src/lib/ops/inventory-totals.ts");

const HOU = "Houston - WH";
const noLease = { byItem: new Map(), cantPlace: [], notSet: [], asOf: null };
const line = (over) => ({ sheetId: 1, location: HOU, kind: "parts", partId: 10, qty: 12, ...over });
const pull = (over) => ({
  type: "service",
  refId: 1,
  label: null,
  customer: "ZZ Diner",
  tech: "Ryan Gloria",
  location: HOU,
  partId: 10,
  qty: 1,
  pullDay: "2026-12-18",
  billed: false,
  sheetId: 1,
  countedDay: "2026-12-20",
  when: "before",
  ...over,
});
const only = (totals, partId = 10) => {
  const t = totals.filter((x) => x.partId === partId);
  assert.equal(t.length, 1);
  return t[0];
};

test("the four pull cases", () => {
  const t = only(
    T.countTotals(
      [line()],
      [
        pull({ refId: 1, qty: 2, billed: false, when: "before" }),
        pull({ refId: 2, qty: 1, billed: true, when: "after" }),
        pull({ refId: 3, qty: 4, billed: true, when: "before" }),
        pull({ refId: 4, qty: 8, billed: false, when: "after" }),
      ],
      noLease,
      new Map(),
    ),
  );
  assert.equal(t.counted, 12);
  assert.equal(t.addBack, 2, "unbilled from before: off the shelf, still on NetSuite's books");
  assert.equal(t.takeOff, 1, "billed after: on the shelf when counted, NetSuite already took it off");
  assert.equal(t.enter, 13);
  assert.deepEqual(t.byLocation[HOU], { counted: 12, addBack: 2, takeOff: 1, enter: 13 });
  assert.deepEqual(t.bySheet, { 1: 12 });

  const nobody = only(T.countTotals([line()], [pull({ qty: 3, when: "uncounted", sheetId: null, countedDay: null })], noLease, new Map()));
  assert.equal(nobody.enter, 15, "a pull no sheet counted is treated as before");
});

test("Lease / Loan adds to enter, not to a location", () => {
  const t = only(T.countTotals([line({ qty: 5 })], [], { ...noLease, byItem: new Map([[10, 20]]) }, new Map()));
  assert.equal(t.leaseLoan, 20);
  assert.equal(t.enter, 25);
  assert.equal(t.byLocation[HOU].enter, 5);
  const leaseOnly = only(T.countTotals([], [], { ...noLease, byItem: new Map([[11, 2]]) }, new Map()), 11);
  assert.equal(leaseOnly.enter, 2, "an item with every unit out on loan still gets its row");
  assert.deepEqual(leaseOnly.flags, []);
});

test("same day adds back and flags", () => {
  const t = only(T.countTotals([line()], [pull({ when: "same", pullDay: "2026-12-20" })], noLease, new Map()));
  assert.equal(t.addBack, 1);
  assert.equal(t.enter, 13);
  assert.ok(t.flags.includes("Same day — check"));
  const billed = only(T.countTotals([line()], [pull({ when: "same", billed: true })], noLease, new Map()));
  assert.equal(billed.enter, 12, "a billed same-day pull is treated as before: nothing to do");
  assert.ok(billed.flags.includes("Same day — check"), "but it's still checked: it may have left after the count");
});

test("flags at 100+ and 10×", () => {
  const flags = (qty, was) => only(T.countTotals([line({ qty })], [], noLease, new Map(was == null ? [] : [["1:10", was]]))).flags;
  assert.deepEqual(flags(100, null), ["100 or more"]);
  assert.deepEqual(flags(99, null), []);
  assert.deepEqual(flags(30, 3), ["Changed 10× or by 100+"]);
  assert.deepEqual(flags(3, 30), ["Changed 10× or by 100+"]);
  assert.deepEqual(flags(29, 3), []);
  assert.deepEqual(flags(40, 150), ["Changed 10× or by 100+"], "down by 110");
  assert.deepEqual(flags(0, 9), [], "an empty bin against a small workbook number isn't 10×");
  assert.deepEqual(flags(0, 40), ["Changed 10× or by 100+"], "40 on the workbook, 0 on the shelf (review, 12/2)");
  assert.deepEqual(flags(15, 0), ["Changed 10× or by 100+"], "and the other way");
  assert.deepEqual(flags(0, 120), ["Changed 10× or by 100+"]);
});

test("one machine item on both kinds is flagged", () => {
  const t = only(T.countTotals([line({ sheetId: 1, kind: "parts", qty: 1 }), line({ sheetId: 2, kind: "equipment", qty: 2 })], [], noLease, new Map()));
  assert.equal(t.counted, 3);
  assert.deepEqual(t.bySheet, { 1: 1, 2: 2 });
  assert.ok(t.flags.includes("Counted on parts room and equipment sheets"));
  const zero = only(T.countTotals([line({ sheetId: 1, kind: "parts", qty: 0 }), line({ sheetId: 2, kind: "equipment", qty: 2 })], [], noLease, new Map()));
  assert.ok(!zero.flags.includes("Counted on parts room and equipment sheets"), "a 0 on the parts room isn't a second count");
});

test("an item no sheet counted shows its pulls, flagged", () => {
  const t = only(T.countTotals([], [pull({ partId: 12, when: "uncounted", sheetId: null, countedDay: null, qty: 2 })], noLease, new Map()), 12);
  assert.equal(t.counted, 0);
  assert.equal(t.enter, 2);
  assert.ok(t.flags.includes("Not counted on any sheet"));
  assert.deepEqual(T.countTotals([], [pull({ partId: 12, billed: true, when: "uncounted" })], noLease, new Map()), [], "a pull that changes nothing adds no row");
});

test("per location: each location's own lines and pulls", () => {
  const t = only(
    T.countTotals(
      [line({ sheetId: 1, qty: 4 }), line({ sheetId: 7, location: "Dallas WH", kind: "vehicle", qty: 2 })],
      [pull({ location: "Dallas WH", qty: 1, when: "before" })],
      noLease,
      new Map(),
    ),
  );
  assert.deepEqual(t.byLocation[HOU], { counted: 4, addBack: 0, takeOff: 0, enter: 4 });
  assert.deepEqual(t.byLocation["Dallas WH"], { counted: 2, addBack: 1, takeOff: 0, enter: 3 });
  assert.equal(t.enter, 7);
});

test("Not Katz stock machines aren't totalled; refurbs are", () => {
  const models = new Map([["zz grinder", 20]]);
  const row = (over) => ({ sheetId: 3, location: HOU, sheetKind: "equipment", itemId: null, model: "ZZ Grinder", stockClass: "katz", qty: 1, ...over });
  const out = T.toCountedLines(
    [
      row({}),
      row({ stockClass: "refurb" }),
      row({ stockClass: "not-katz" }),
      row({ model: "ZZ Unknown" }),
      row({ qty: null }),
      row({ qty: 0, model: " zz GRINDER " }),
      row({ sheetKind: "parts", itemId: 21, model: null, stockClass: null, qty: 5 }),
      row({ itemId: null, model: null, stockClass: null, qty: 3 }),
    ],
    models,
  );
  assert.deepEqual(out, [
    { sheetId: 3, location: HOU, kind: "equipment", partId: 20, qty: 1 },
    { sheetId: 3, location: HOU, kind: "equipment", partId: 20, qty: 1 },
    { sheetId: 3, location: HOU, kind: "equipment", partId: 20, qty: 0 },
    { sheetId: 3, location: HOU, kind: "parts", partId: 21, qty: 5 },
  ]);
});

test("a line left blank is named on its item's row; an item nobody counted still gets its row (review, 12/2)", () => {
  const opts = { blanks: [{ sheetId: 1, partId: 10 }, { sheetId: 1, partId: 13 }, { sheetId: 2, partId: 13 }], sheetNames: { 1: "Houston parts room", 2: "Ryan Gloria's vehicle" } };
  const totals = T.countTotals([line({ sheetId: 2, kind: "vehicle", qty: 2 })], [], noLease, new Map(), opts);
  const partly = only(totals, 10);
  assert.equal(partly.enter, 2);
  assert.deepEqual(partly.notCountedOn, [1]);
  assert.ok(partly.flags.includes("Not counted on: Houston parts room"));
  const nobody = only(totals, 13);
  assert.equal(nobody.counted, 0);
  assert.deepEqual(nobody.notCountedOn, [1, 2]);
  assert.ok(nobody.flags.includes("Not counted on any sheet"));
});

test("blank lines are placed on items like counted ones", () => {
  const models = new Map([["zz grinder", 20]]);
  const row = (over) => ({ sheetId: 3, location: HOU, sheetKind: "equipment", itemId: null, model: "ZZ Grinder", stockClass: "katz", qty: null, ...over });
  assert.deepEqual(T.uncountedLines([row({}), row({ stockClass: "not-katz" }), row({ qty: 1 }), row({ model: "ZZ Unknown" }), row({ itemId: 21, model: null, stockClass: null })], models), [
    { sheetId: 3, partId: 20 },
    { sheetId: 3, partId: 21 },
  ]);
});

test("a number below 0 is flagged (review, 12/2)", () => {
  const t = only(T.countTotals([line({ qty: 0 })], [pull({ qty: 2, billed: true, when: "after" })], noLease, new Map()));
  assert.equal(t.enter, -2);
  assert.ok(t.flags.includes("Below 0 — check"));
  assert.ok(!only(T.countTotals([line({ qty: 3 })], [], noLease, new Map())).flags.includes("Below 0 — check"));
});
