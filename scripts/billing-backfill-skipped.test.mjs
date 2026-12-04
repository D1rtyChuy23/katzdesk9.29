// Billing Backfill (12/4): rows without a WO are counted per file, so a count from the invoices file isn't shown as if
// it were the charges file's. Made-up rows.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

await register("./node-resolve-hook.mjs", import.meta.url);
const { readBackfillSheets } = await import("../src/lib/ops/billing-backfill.ts");

test("each file keeps its own count of rows without a WO", () => {
  const read = readBackfillSheets([
    {
      file: "zz-invoices.csv",
      sheets: [{ name: "Sheet1", matrix: [["WO", "Invoice", "Status", "Amount"], ["WO-1001", "INV1", "Open", "10"], ["", "INV2", "Open", "5"], ["n/a", "INV3", "Paid In Full", "7"]] }],
    },
    { file: "zz-charges.csv", sheets: [{ name: "Sheet1", matrix: [["WO", "Item", "Amount"], ["WO-1001", "Labor", "10"]] }] },
  ]);
  assert.deepEqual(
    read.sheets.map((s) => [s.file, s.kind, s.rows, s.skipped]),
    [
      ["zz-invoices.csv", "invoices", 1, 2],
      ["zz-charges.csv", "charges", 1, 0],
    ],
  );
  assert.equal(read.skipped, 2, "the total stays");
});
