// Pre-inspection photos for reviewing on a phone (Chuy, 12/3): the photo viewer's slides and the "What's needed" list.
// Made-up machines.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

await register("./node-resolve-hook.mjs", import.meta.url);

const { inspectionSlides, neededChecks, photoFileName } = await import("../src/lib/ops/inspection-photos.ts");

let pid = 0;
const photo = (equipmentId, category, extra = {}) => ({
  id: ++pid,
  equipmentId,
  category,
  caption: null,
  dataUrl: "data:image/jpeg;base64,AAAA",
  uploadedBy: "Tech",
  uploadedAt: "2026-12-03T15:00:00Z",
  ...extra,
});
const item = (category, label, status, photos = [], notes = null) => ({ category, label, hint: "", status, notes, photos });
const machine = (id, name, items, extra = {}) => ({
  equipmentId: id,
  name,
  model: name,
  serial: null,
  electrical: null,
  overall: "In progress",
  failedItems: [],
  photoCount: items.reduce((n, i) => n + i.photos.length, 0),
  thumb: null,
  items,
  coreNeeded: null,
  core: item("core_hole", "Core hole", "Not inspected"),
  visitKind: "new",
  preInspected: false,
  note: null,
  reqsSame: null,
  copiedFrom: null,
  coreModel: null,
  locked: false,
  lockedBy: null,
  onList: true,
  sameAs: [],
  ...extra,
});

test("slides: every photo, machine by machine and check by check, with its check, status and notes", () => {
  const water = [photo(1, "water"), photo(1, "water", { caption: "Under the sink" })];
  const power = [photo(1, "power")];
  const a = machine(1, "Bunn Axiom", [
    item("power", "Power", "Pass", power),
    item("water", "Water", "Fail", water, "  No shut-off valve  "),
    item("drain", "Drain", "Not inspected"),
  ]);
  const b = machine(2, "Eversys Cameo", [item("space", "Space", "Pass", [photo(2, "space")])]);
  const slides = inspectionSlides([a, b]);
  assert.deepEqual(
    slides.map((s) => [s.machine, s.check, s.status]),
    [
      ["Bunn Axiom", "Power", "Pass"],
      ["Bunn Axiom", "Water", "Fail"],
      ["Bunn Axiom", "Water", "Fail"],
      ["Eversys Cameo", "Space", "Pass"],
    ],
  );
  assert.equal(slides[1].notes, "No shut-off valve", "notes trimmed");
  assert.equal(slides[2].caption, "Under the sink");
  assert.equal(slides[0].download, `power-photo-${power[0].id}.jpg`);
  assert.deepEqual(inspectionSlides([b]).map((s) => s.equipmentId), [2], "one machine's photos");
  assert.deepEqual(inspectionSlides([]), []);
});

test("slides: core hole photos show when a hole is needed or one was taken", () => {
  const coreShot = photo(3, "core_hole");
  const m = machine(3, "Grinder", [item("space", "Space", "Pass")], { coreNeeded: "no", core: item("core_hole", "Core hole", "Pass", [coreShot]) });
  assert.deepEqual(inspectionSlides([m]).map((s) => s.check), ["Core hole"]);
});

test("what's needed: failed checks with notes and photos, then checks not marked; done and existing machines left out", () => {
  const shots = [photo(1, "water"), photo(1, "water")];
  const a = machine(1, "Bunn Axiom", [
    item("power", "Power", "Pass"),
    item("water", "Water", "Fail", shots, "No shut-off valve"),
    item("drain", "Drain", "Not inspected"),
    item("ethernet", "Ethernet", "N/A"),
  ]);
  const done = machine(2, "Done Unit", [item("power", "Power", "Pass"), item("water", "Water", "N/A")]);
  const existing = machine(3, "Existing Unit", [item("power", "Power", "Fail")], { preInspected: true, visitKind: "existing" });
  const replaceUnanswered = machine(4, "Replace Unit", [item("power", "Power", "Not inspected")], { visitKind: "replace", reqsSame: null });
  const core = machine(5, "Core Unit", [item("space", "Space", "Pass")], { coreNeeded: "yes", core: item("core_hole", "Core hole", "Fail", [], "Counter is granite") });
  assert.deepEqual(neededChecks([a, done, existing, replaceUnanswered, core]), [
    { equipmentId: 1, machine: "Bunn Axiom", failed: [{ check: "Water", notes: "No shut-off valve", photoIds: shots.map((p) => p.id) }], notChecked: ["Drain"] },
    { equipmentId: 5, machine: "Core Unit", failed: [{ check: "Core hole", notes: "Counter is granite", photoIds: [] }], notChecked: [] },
  ]);
});

test("photo file names say the check", () => {
  assert.equal(photoFileName({ id: 7, category: "water", dataUrl: "data:image/png;base64,AA" }), "water-photo-7.png");
  assert.equal(photoFileName({ id: 8, category: "core_hole", dataUrl: "data:image/jpeg;base64,AA" }), "core-hole-photo-8.jpg");
});
