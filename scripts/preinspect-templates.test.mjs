import assert from "node:assert/strict";
import {
  TEMPLATE_EXISTING_WARNING,
  TEMPLATE_PASS_WARNING,
  describeTemplatePlan,
  planTemplateApply,
} from "../src/lib/ops/pre-inspection.ts";

const brewer = ["power", "water", "space"];
const grinder = ["power", "space"];

function checks(categories, status, photoCount) {
  return categories.map((category) => ({ category, status, notes: null, photoCount }));
}

function slot(over = {}) {
  return {
    model: "Fetco CBS-2131",
    visitKind: "new",
    coreNeeded: "no",
    note: null,
    checks: checks(brewer, "Pass", 3),
    ...over,
  };
}

function target(over = {}) {
  const categories = over.categories ?? brewer;
  return {
    equipmentId: 1,
    model: "Fetco CBS-2131",
    name: "Fetco CBS-2131",
    categories,
    visitKind: "new",
    coreNeeded: null,
    note: null,
    checks: categories.map((category) => ({ category, status: "Not inspected", photoCount: 0 })),
    ...over,
    categories,
  };
}

const passOf = (plan, id = 1) => plan.writes.find((w) => w.equipmentId === id);

// Two of the same model pair in list order, not crossed.
{
  const plan = planTemplateApply(
    [
      slot({ checks: checks(brewer, "Pass", 3).map((c) => ({ ...c, notes: "first" })) }),
      slot({ checks: checks(brewer, "Pass", 1).map((c) => ({ ...c, notes: "second" })) }),
    ],
    [target({ equipmentId: 10, name: "First" }), target({ equipmentId: 20, name: "Second" })],
  );
  assert.equal(passOf(plan, 10).checks[0].notes, "first");
  assert.equal(passOf(plan, 20).checks[0].notes, "second");
  assert.equal(plan.writes[0].equipmentId, 10);
  assert.equal(plan.unusedModels.length, 0);
  assert.equal(plan.leftAlone.length, 0);
}

// A different model is not used as a stand-in. Extra machines are named.
{
  const plan = planTemplateApply(
    [slot({ model: "Fetco CBS-2131" }), slot({ model: "Bunn Axiom", checks: checks(brewer, "Fail", 1) })],
    [
      target({ equipmentId: 2, model: "Bunn Axiom", name: "Axiom", categories: brewer }),
      target({ equipmentId: 3, model: "Mazzer Mini", name: "Mazzer", categories: grinder }),
    ],
  );
  assert.equal(plan.writes.length, 1);
  assert.equal(plan.writes[0].equipmentId, 2);
  assert.equal(plan.writes[0].checks[0].status, "Fail");
  assert.deepEqual(plan.unusedModels, ["Fetco CBS-2131"]);
  assert.equal(plan.leftAlone[0].name, "Mazzer");
  assert.equal(plan.leftAlone[0].reason, "no matching model on the template");
}

// Case and spacing do not split a model.
{
  const plan = planTemplateApply(
    [slot({ model: "fetco   cbs-2131" })],
    [target({ model: "Fetco CBS-2131" })],
  );
  assert.equal(plan.writes.length, 1);
  assert.equal(plan.unusedModels.length, 0);
}

// Empty checks take Pass, notes and the photo count. A check with a status or a photo is left.
{
  const plan = planTemplateApply(
    [slot({
      coreNeeded: "yes",
      checks: [
        { category: "power", status: "Pass", notes: "outlet on the left", photoCount: 3 },
        { category: "water", status: "Fail", notes: "no shutoff", photoCount: 2 },
        { category: "space", status: "N/A", notes: "counter is open", photoCount: 0 },
        { category: "core", status: "Pass", notes: null, photoCount: 1 },
      ],
    })],
    [target({
      checks: [
        { category: "power", status: "Not inspected", photoCount: 0 },
        { category: "water", status: "Pass", photoCount: 0 },
        { category: "space", status: "Not inspected", photoCount: 1 },
      ],
    })],
  );
  const write = plan.writes[0];
  assert.deepEqual(
    write.checks.map((c) => c.category),
    ["power", "core"],
  );
  assert.equal(write.checks[0].status, "Pass");
  assert.equal(write.checks[0].notes, "outlet on the left");
  assert.equal(write.checks[0].photoCount, 3);
  assert.equal(write.setCoreNeeded, "yes");
  assert.equal(write.checks[1].category, "core");
  assert.ok(plan.warnings.includes(TEMPLATE_PASS_WARNING));
  assert.equal(plan.warnings.includes(TEMPLATE_EXISTING_WARNING), false);
}

// Water on a grinder template slot is not copied onto a grinder. Power and Space are.
{
  const plan = planTemplateApply(
    [slot({ model: "Bunn G3", checks: checks(["power", "water", "space"], "Pass", 1) })],
    [target({ model: "Bunn G3", name: "G3", categories: grinder })],
  );
  assert.deepEqual(plan.writes[0].checks.map((c) => c.category), ["power", "space"]);
}

// Pass or Fail with no photo is not copied. N/A with no photo is.
{
  const plan = planTemplateApply(
    [slot({
      coreNeeded: null,
      checks: [
        { category: "power", status: "Pass", notes: null, photoCount: 0 },
        { category: "water", status: "N/A", notes: "bottle", photoCount: 0 },
        { category: "space", status: "Fail", notes: "tight", photoCount: 0 },
      ],
    })],
    [target()],
  );
  assert.deepEqual(plan.writes[0].checks.map((c) => [c.category, c.status]), [["water", "N/A"]]);
}

// Space cannot be copied as Pass until Yes or No is known.
{
  const plan = planTemplateApply(
    [slot({
      coreNeeded: null,
      checks: checks(brewer, "Pass", 1),
    })],
    [target()],
  );
  assert.deepEqual(plan.writes[0].checks.map((c) => c.category), ["power", "water"]);
  assert.equal(plan.writes[0].setCoreNeeded, null);
}

// A core answer already on the card is kept. The core check is not copied when the answer is No.
{
  const plan = planTemplateApply(
    [slot({
      coreNeeded: "yes",
      checks: [...checks(brewer, "Pass", 1), { category: "core", status: "Pass", notes: null, photoCount: 1 }],
    })],
    [target({ coreNeeded: "no" })],
  );
  assert.equal(plan.writes[0].setCoreNeeded, null);
  assert.equal(plan.writes[0].checks.some((c) => c.category === "core"), false);
}

// A note already typed is kept. An empty note is filled.
{
  const kept = planTemplateApply([slot({ note: "from the template" })], [target({ note: "typed here" })]);
  assert.equal(kept.writes[0].setNote, null);
  const filled = planTemplateApply([slot({ note: "from the template" })], [target({ note: "  " })]);
  assert.equal(filled.writes[0].setNote, "from the template");
}

// Existing mode copies the mode and the note, not the checks, and says so.
{
  const plan = planTemplateApply(
    [slot({ visitKind: "existing", note: "already on the counter", checks: checks(brewer, "Pass", 3) })],
    [target({ visitKind: "new" })],
  );
  const write = plan.writes[0];
  assert.equal(write.setVisitKind, "existing");
  assert.equal(write.setNote, "already on the counter");
  assert.equal(write.checks.length, 0);
  assert.deepEqual(plan.warnings, [TEMPLATE_PASS_WARNING, TEMPLATE_EXISTING_WARNING]);
  assert.equal(plan.siteBecomesPassed, true);
  assert.match(describeTemplatePlan(plan).join("\n"), /marked Existing equipment/);
}

// Existing is not applied over a machine that already has a check. `replace` is existing.
{
  const plan = planTemplateApply(
    [slot({ visitKind: "replace", note: "nope" })],
    [target({
      visitKind: "new",
      note: "keep",
      checks: [{ category: "power", status: "Fail", photoCount: 1 }],
    })],
  );
  assert.equal(plan.empty, true);
  assert.equal(plan.leftAlone[0].reason, "already has checks, so Existing was not applied");
  assert.equal(plan.warnings.length, 0);
}

// A new-install template on a machine the account already calls existing copies Pass and marks it New.
{
  const plan = planTemplateApply(
    [slot()],
    [target({ visitKind: "existing", name: "On the account" })],
  );
  assert.equal(plan.writes[0].setVisitKind, "new");
  assert.equal(plan.writes[0].checks.every((c) => c.status === "Pass"), true);
  assert.ok(plan.warnings.includes(TEMPLATE_PASS_WARNING));
  assert.equal(plan.siteWouldPass, true);
  const lines = describeTemplatePlan(plan).join("\n");
  assert.match(lines, /marked New Install/);
  assert.match(lines, /Power set to Pass \(3 photos\)/);
  assert.match(lines, /hole cored: No/);
}

// An empty New slot does not take a machine off Existing, so list order still consumes that slot.
{
  const plan = planTemplateApply(
    [
      slot({ checks: checks(brewer, "Pass", 2).map((c) => ({ ...c, notes: "the real one" })) }),
      slot({ checks: [], coreNeeded: null, note: null }),
    ],
    [
      target({ equipmentId: 1, visitKind: "existing", name: "One" }),
      target({ equipmentId: 2, visitKind: "existing", name: "Two" }),
    ],
  );
  assert.equal(plan.writes.length, 1);
  assert.equal(plan.writes[0].equipmentId, 1);
  assert.equal(plan.writes[0].checks[0].notes, "the real one");
  assert.equal(plan.leftAlone.find((row) => row.equipmentId === 2).reason, "nothing saved on the template for this machine");
}

// A card whose checks are already filled does not get a second copy, and does not become a false Pass warning.
{
  const plan = planTemplateApply(
    [slot()],
    [target({
      coreNeeded: "no",
      checks: brewer.map((category) => ({ category, status: "Pass", photoCount: 1 })),
    })],
  );
  assert.equal(plan.empty, true);
  assert.equal(plan.leftAlone[0].reason, "already filled");
  assert.equal(plan.siteWouldPass, true);
  assert.equal(plan.siteBecomesPassed, false);
  assert.equal(plan.warnings.length, 0);
}

// One machine of three getting Pass does not by itself pass the site, and the confirm still says Pass.
{
  const plan = planTemplateApply(
    [slot({ model: "Fetco CBS-2131" })],
    [
      target({ equipmentId: 1 }),
      target({ equipmentId: 2, model: "Bunn Axiom", name: "Axiom" }),
    ],
  );
  assert.equal(plan.siteWouldPass, false);
  assert.ok(plan.warnings.includes(TEMPLATE_PASS_WARNING));
  assert.match(describeTemplatePlan(plan).join("\n"), /Axiom left alone/);
}
