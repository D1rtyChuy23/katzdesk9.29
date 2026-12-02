// Year-end inventory count tables (migration 0149, Chuy 12/1): one open count at a time, whole numbers from 0, list
// mode only on equipment sheets, one line per item or machine on a sheet, and a count's sheets and lines go with it.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

async function freshDb() {
  const pg = new PGlite();
  const dir = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) await pg.exec(readFileSync(new URL(name, dir), "utf8"));
  const q = async (text, params) => (await pg.query(text, params)).rows;
  return { pg, q };
}

async function refused(promise, pattern) {
  await assert.rejects(promise, pattern);
}

test("only one count is open at a time", async () => {
  const { pg, q } = await freshDb();
  try {
    const [{ id }] = await q("insert into inventory_counts (name, opened_by) values ('2026 Year-End', 'boss') returning id");
    await refused(q("insert into inventory_counts (name, opened_by) values ('Again', 'boss')"), /inventory_counts_one_open|duplicate key/);
    await q("update inventory_counts set status = 'closed', closed_at = now(), closed_by = 'boss' where id = $1", [id]);
    await q("insert into inventory_counts (name, opened_by) values ('2027 Year-End', 'boss')");
    assert.equal((await q("select count(*)::int as n from inventory_counts where status = 'open'"))[0].n, 1);
  } finally {
    await pg.close();
  }
});

test("lines take whole numbers from 0, list mode is equipment only, one line per item or machine", async () => {
  const { pg, q } = await freshDb();
  try {
    const [{ id: countId }] = await q("insert into inventory_counts (name, opened_by) values ('2026 Year-End', 'boss') returning id");
    await refused(
      q("insert into inventory_sheets (count_id, name, location, kind, mode, tech) values ($1, 'Van', 'Houston - WH', 'vehicle', 'list', 'Ryan Gloria')", [countId]),
      /check/,
    );
    const [{ id: sheet }] = await q(
      "insert into inventory_sheets (count_id, name, location, kind, mode) values ($1, 'Parts room', 'Houston - WH', 'parts', 'item') returning id",
      [countId],
    );
    const [{ id: item }] = await q("insert into billing_items (sku, item, description, kind) values ('ZZP-1', 'PARTS : ZZP-1', 'Gasket', 'part') returning id");
    const [{ id: asset }] = await q("insert into assets (kind, model, serial, site, status) values ('equip', 'ZZ Brewer', 'S1', 'barn-back', 'ready') returning id");
    await refused(q("insert into inventory_lines (sheet_id, billing_item_id, qty, source) values ($1, $2, -1, 'start')", [sheet, item]), /check/);
    await q("insert into inventory_lines (sheet_id, billing_item_id, qty, source) values ($1, $2, 0, 'start')", [sheet, item]);
    await refused(q("insert into inventory_lines (sheet_id, billing_item_id, source) values ($1, $2, 'added')", [sheet, item]), /duplicate key/);
    await q("insert into inventory_lines (sheet_id, asset_id, record_qty, source) values ($1, $2, 1, 'start')", [sheet, asset]);
    await refused(q("insert into inventory_lines (sheet_id, asset_id, record_qty, source) values ($1, $2, 1, 'start')", [sheet, asset]), /duplicate key/);
    await refused(q("insert into inventory_lines (sheet_id, free_description, source, state) values ($1, 'x', 'free', 'lost')", [sheet]), /check/);
  } finally {
    await pg.close();
  }
});

test("a count's sheets, lines and history go with it", async () => {
  const { pg, q } = await freshDb();
  try {
    const [{ id: countId }] = await q("insert into inventory_counts (name, opened_by) values ('2026 Year-End', 'boss') returning id");
    const [{ id: sheet }] = await q(
      "insert into inventory_sheets (count_id, name, location, kind) values ($1, 'Parts room', 'Houston - WH', 'parts') returning id",
      [countId],
    );
    const [{ id: line }] = await q("insert into inventory_lines (sheet_id, free_description, qty, source) values ($1, 'Odd part', 2, 'free') returning id", [sheet]);
    await q("insert into inventory_line_history (line_id, old_qty, new_qty, by) values ($1, null, 2, 'ryan')", [line]);
    await q("insert into inventory_lease_snapshot (count_id, units) values ($1, 3)", [countId]);
    await q("delete from inventory_counts where id = $1", [countId]);
    for (const t of ["inventory_sheets", "inventory_lines", "inventory_line_history", "inventory_lease_snapshot"]) {
      assert.equal((await q(`select count(*)::int as n from ${t}`))[0].n, 0, t);
    }
  } finally {
    await pg.close();
  }
});

test("a model ties to one item, whatever its spelling's case and spacing", async () => {
  const { pg, q } = await freshDb();
  try {
    const [{ id: item }] = await q("insert into billing_items (sku, item, description, kind) values ('ZZE-1', 'EQUIPMENT : ZZE-1', 'Brewer', 'equipment') returning id");
    await q("insert into inventory_model_items (model, billing_item_id, set_by) values ('ZZ Brewer', $1, 'boss')", [item]);
    await refused(q("insert into inventory_model_items (model, billing_item_id, set_by) values (' zz brewer ', $1, 'boss')", [item]), /duplicate key/);
  } finally {
    await pg.close();
  }
});
