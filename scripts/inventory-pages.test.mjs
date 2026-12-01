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
  let s = { value: "", status: "idle" };
  s = I.lineSaveState(s, { type: "typed", value: "4" });
  assert.deepEqual(s, { value: "4", status: "idle" });
  s = I.lineSaveState(s, { type: "sent" });
  assert.deepEqual(s, { value: "4", status: "saving" });
  s = I.lineSaveState(s, { type: "failed" });
  assert.deepEqual(s, { value: "4", status: "failed" }, "the typed number stays");
  s = I.lineSaveState(s, { type: "saved" });
  assert.deepEqual(s, { value: "4", status: "failed" }, "a late answer to an earlier send can't mark it saved");
  s = I.lineSaveState(s, { type: "sent" });
  s = I.lineSaveState(s, { type: "saved" });
  assert.deepEqual(s, { value: "4", status: "saved" });
  s = I.lineSaveState(s, { type: "typed", value: "5" });
  assert.deepEqual(s, { value: "5", status: "idle" });
  assert.equal(I.saveLabel("saving"), "Saving…");
  assert.equal(I.saveLabel("saved"), "Saved");
  assert.equal(I.saveLabel("failed"), "Not saved — tap to retry");
  assert.equal(I.saveLabel("idle"), null);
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
  const routes = src("src/routeTree.gen.ts");
  assert.match(routes, /'\/inventory': typeof/);
  assert.match(routes, /'\/inventory\/\$sheetId': typeof/);
  assert.match(src("src/routes/_app/parts.tsx"), /to="\/inventory"/);
});
