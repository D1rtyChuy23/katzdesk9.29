// The year-end count's pages (Chuy, 12/1): a line never reads "Saved" after a failed save, and the pages carry the
// words and hooks the count relies on. The pages are read as source, as the other page suites do.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";

await register("./node-resolve-hook.mjs", import.meta.url);
const I = await import("../src/lib/ops/inventory.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("lineSaveState never shows Saved after a failure", () => {
  let s = I.freshSaveState(null);
  s = I.lineSaveState(s, { type: "typed", value: "4" });
  assert.deepEqual(s, { value: "4", status: "idle", dirty: true, seq: 0 });
  s = I.lineSaveState(s, { type: "sent", seq: 1 });
  assert.deepEqual([s.status, s.seq], ["saving", 1]);
  s = I.lineSaveState(s, { type: "failed", seq: 1 });
  assert.deepEqual([s.value, s.status, s.dirty], ["4", "failed", true], "the typed number stays, still to save");
  s = I.lineSaveState(s, { type: "saved", seq: 1 });
  assert.equal(s.status, "failed", "a late answer to an earlier send can't mark it saved");
  s = I.lineSaveState(s, { type: "sent", seq: 2 });
  s = I.lineSaveState(s, { type: "saved", seq: 2 });
  assert.deepEqual([s.status, s.dirty], ["saved", false]);
  s = I.lineSaveState(s, { type: "typed", value: "5" });
  assert.deepEqual([s.value, s.status], ["5", "idle"]);
  assert.equal(I.saveLabel("saving"), "Saving…");
  assert.equal(I.saveLabel("saved"), "Saved");
  assert.equal(I.saveLabel("failed"), "Not saved — tap to retry");
  assert.equal(I.saveLabel("idle"), null);
});

test("two saves in flight: only the latest answer counts (review, 12/1)", () => {
  let s = I.freshSaveState(null);
  s = I.lineSaveState(s, { type: "typed", value: "5" });
  s = I.lineSaveState(s, { type: "sent", seq: 1 });
  s = I.lineSaveState(s, { type: "typed", value: "6" });
  s = I.lineSaveState(s, { type: "sent", seq: 2 });
  s = I.lineSaveState(s, { type: "saved", seq: 1 });
  assert.deepEqual([s.value, s.status], ["6", "saving"], "the 5's answer doesn't say the 6 saved");
  s = I.lineSaveState(s, { type: "failed", seq: 2 });
  assert.deepEqual([s.value, s.status], ["6", "failed"]);
});

test("a box that wasn't typed in follows the server; a typed one doesn't, and only a typed box sends (review, 12/1)", () => {
  let s = I.freshSaveState(null);
  s = I.lineSaveState(s, { type: "synced", value: "4" });
  assert.deepEqual([s.value, s.dirty], ["4", false], "Ryan's 4 shows on Wanda's phone");
  assert.equal(I.shouldSend(s, 4, 4), false);
  assert.equal(I.shouldSend(I.lineSaveState(s, { type: "synced", value: "" }), null, 4), false, "tapping through an untyped box sends nothing");
  s = I.lineSaveState(s, { type: "typed", value: "7" });
  s = I.lineSaveState(s, { type: "synced", value: "9" });
  assert.deepEqual([s.value, s.dirty], ["7", true], "what Wanda typed stays");
  assert.equal(I.shouldSend(s, 7, 9), true);
  s = I.lineSaveState(s, { type: "sent", seq: 1 });
  s = I.lineSaveState(s, { type: "synced", value: "9" });
  assert.equal(s.value, "7", "no sync while saving");
  s = I.lineSaveState(s, { type: "failed", seq: 1 });
  assert.equal(I.shouldSend(s, 7, 9), true, "a failed save is sent again");
});

test("the phone sheet: save states, Numbers only, closed, blind count", () => {
  const line = src("src/components/desk/inventory-line.tsx");
  const sheet = src("src/routes/_app/inventory_.$sheetId.tsx");
  assert.match(line, /data-testid="inventory-line"/);
  assert.match(line, /saveLabel\(/);
  assert.match(line, /Numbers only/);
  assert.match(line, /also counted this/);
  assert.match(line, /Not Katz stock/);
  assert.match(line, /On a refurb/);
  assert.match(line, /Counted on the equipment sheets/);
  assert.doesNotMatch(line + sheet, /workbookQty|workbook_qty/, "counters never see the workbook's number");
  assert.match(sheet, /createFileRoute\("\/_app\/inventory_\/\$sheetId"\)/);
  assert.match(sheet, /CLOSED_MESSAGE/);
  assert.match(sheet, /Add an item not on the list/);
  assert.match(sheet, /Found a machine not on the list/);
  assert.match(sheet, /Mark this sheet done/);
  assert.match(sheet, /inputMode="numeric"|inputMode: "numeric"/);
});

test("the admin page: start, sheets by location, seed, model to item", () => {
  const page = src("src/routes/_app/inventory.tsx");
  assert.match(page, /createFileRoute\("\/_app\/inventory"\)/);
  for (const id of ["inventory-start", "inventory-seed", "inventory-models", "inventory-sheets", "inventory-locations"]) {
    assert.match(page, new RegExp(`data-testid="${id}"`), id);
  }
  assert.match(page, /Start the count/);
  assert.match(page, /Fill from the Technician Stock workbook/);
  assert.match(page, /Needs an item/);
  assert.match(page, /import\("xlsx"\)/, "SheetJS loads only when a file is picked");
  assert.match(page, /Add a sheet/, "the admin can add a sheet at start (review, 12/1)");
  assert.match(page, /<ModelsSection \/>[\s\S]*<StartCount/, "models can be tied before the count starts (review, 12/1)");
  const routes = src("src/routeTree.gen.ts");
  assert.match(routes, /'\/inventory': typeof/);
  assert.match(routes, /'\/inventory\/\$sheetId': typeof/);
  assert.match(src("src/routes/_app/parts.tsx"), /to="\/inventory"/);
});
