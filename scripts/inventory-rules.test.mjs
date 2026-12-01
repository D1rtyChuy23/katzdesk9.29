// The year-end count's pure rules (Chuy, 12/1): default sheets and locations, count boxes, bin order, and which
// warehouse machines are Katz stock. Made-up names except the roster's real techs.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

await register("./node-resolve-hook.mjs", import.meta.url);
const I = await import("../src/lib/ops/inventory.ts");

const TECHS = [
  { name: "Ryan Gloria", active: true },
  { name: "Charles Foster", active: true },
  { name: "Oliver Garcia", active: true },
  { name: "Joshua Harper", active: true },
  { name: "Lance Oden", active: true },
  { name: "Jesus Garcia", active: true },
  { name: "Bill McKinley", active: true },
  { name: "Brandon Chappell", active: true },
  { name: "3rd Party", active: true },
  { name: "Elias Soto", active: false },
  { name: "Rebuild Only", active: true, rebuildsOnly: true },
];

test("default sheets: parts room, one per site, one per service tech", () => {
  const plans = I.defaultSheetPlans(TECHS, I.defaultLocationSettings());
  const names = plans.map((p) => p.name);
  for (const n of ["Houston parts room", "Barn · back rack", "Lobby", "Bill McKinley's vehicle", "Brandon Chappell's vehicle"]) assert.ok(names.includes(n), n);
  const by = (n) => plans.find((p) => p.name === n);
  assert.deepEqual(by("Houston parts room"), { name: "Houston parts room", location: "Houston - WH", kind: "parts", mode: "item", site: null, tech: null, include: true });
  assert.deepEqual(by("Barn · back rack"), { name: "Barn · back rack", location: "Houston - WH", kind: "equipment", mode: "list", site: "barn-back", tech: null, include: true });
  assert.equal(by("Bill McKinley's vehicle").location, "Dallas WH");
  assert.equal(by("Lance Oden's vehicle").location, "San Antonio WH");
  assert.equal(by("Brandon Chappell's vehicle").location, "Houston - WH");
  assert.equal(by("Dallas").location, "Dallas WH");
  assert.equal(by("San Antonio").location, "San Antonio WH");
  assert.equal(by("Out of State").include, false);
  assert.equal(by("Jesus Garcia's vehicle").include, false);
  assert.ok(!names.some((n) => /3rd Party|Elias|Rebuild Only/.test(n)));
  assert.equal(plans.filter((p) => p.kind === "vehicle").length, 8);
  assert.equal(plans.filter((p) => p.kind === "vehicle" && p.include).length, 7);
});

test("tech locations: the two warehouse techs, everyone else Houston", () => {
  const s = I.defaultLocationSettings();
  assert.deepEqual(s.locations, ["Houston - WH", "Dallas WH", "San Antonio WH"]);
  assert.equal(I.techLocation("Bill McKinley", s), "Dallas WH");
  assert.equal(I.techLocation("lance oden", s), "San Antonio WH");
  assert.equal(I.techLocation("Brandon Chappell", s), "Houston - WH");
  assert.equal(I.techLocation("Ryan Gloria", { ...s, techLocations: { ...s.techLocations, "Ryan Gloria": "Dallas WH" } }), "Dallas WH");
});

test("parseCount accepts whole numbers and blank", () => {
  assert.deepEqual(I.parseCount("0"), { ok: true, qty: 0 });
  assert.deepEqual(I.parseCount(" 12 "), { ok: true, qty: 12 });
  assert.deepEqual(I.parseCount(""), { ok: true, qty: null });
  for (const bad of ["1.5", "-1", "l", "`", "1`", "=-Q10", "1e3", "12 pcs"]) {
    assert.deepEqual(I.parseCount(bad), { ok: false, message: "Numbers only" }, bad);
  }
});

test("compareBins orders rack, then shelf and bin as numbers", () => {
  const b = (rack, shelf, bin) => ({ rack, shelf, bin });
  const sorted = [b("A", "2", "10"), null, b("B", "1", "1"), b("A", "10", "1"), b("A", "2", "9"), b("A", "9", "1"), b("A", "99", "99")].sort(I.compareBins);
  assert.deepEqual(sorted, [b("A", "2", "9"), b("A", "2", "10"), b("A", "9", "1"), b("A", "10", "1"), b("A", "99", "99"), b("B", "1", "1"), null]);
  assert.ok(I.compareBins(b("a", "1", "1"), b("A", "1", "2")) < 0, "rack letters ignore case");
});

test("machineStockClass", () => {
  const m = (over = {}) => ({ sold_to: null, customer_owned: null, customer_owned_id: null, stock_hold: null, stock_hold_customer: null, ...over });
  assert.equal(I.machineStockClass(m()), "katz");
  assert.equal(I.machineStockClass(m({ sold_to: "" })), "katz");
  assert.equal(I.machineStockClass(m({ sold_to: "Katz Coffee Service Dept." })), "refurb");
  assert.equal(I.machineStockClass(m({ sold_to: "ZZ Diner" })), "not-katz");
  assert.equal(I.machineStockClass(m({ customer_owned_id: 7 })), "not-katz");
  assert.equal(I.machineStockClass(m({ customer_owned: "ZZ Diner" })), "not-katz");
  assert.equal(I.machineStockClass(m({ stock_hold_customer: "ZZ Diner" })), "not-katz");
});

test("counted items and vehicle names", () => {
  const sql = I.COUNTED_ITEM_SQL("b");
  for (const piece of ["b.active", "b.hidden_at is null", "b.merged_into is null", "b.kind not in ('trip', 'labor')", "coalesce(b.item_class, '') <> 'Service'"]) {
    assert.ok(sql.includes(piece), piece);
  }
  assert.equal(I.vehicleSheetName("Ryan Gloria"), "Ryan Gloria's vehicle");
});
