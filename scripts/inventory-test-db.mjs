// Shared test database for the year-end count suites (Chuy, 12/1): every migration on PGlite, five desk accounts, and
// makers for made-up parts, warehouse machines and tickets with a part.
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

export async function inventoryDb() {
  const pg = new PGlite({ parsers: { 20: Number, 1082: (v) => v } });
  const dir = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) await pg.exec(readFileSync(new URL(name, dir), "utf8"));
  const query = async (text, params) => (await pg.query(text, params)).rows;
  const sql = Object.assign(async (strings, ...values) => query(strings.reduce((a, s, i) => `${a}$${i}${s}`), values), { query });
  await query(
    `insert into desk_accounts (user_id, username, approved, is_admin, desk_role) values
       ('u-boss', 'boss', true, true, 'admin'), ('u-ryan', 'ryan', true, false, 'service'),
       ('u-blank', 'blank', true, false, null), ('u-sales', 'sally', true, false, 'sales'), ('u-wh', 'wanda', true, false, 'warehouse')`,
  );
  const part = async (sku, over = {}) => {
    const o = { item_class: "Parts", rack: null, shelf: null, bin: null, hidden: false, kind: "part", ...over };
    return Number(
      (
        await query(
          `insert into billing_items (sku, item, description, kind, item_class, bin_rack, bin_shelf, bin_bin, hidden_at)
           values ($1, 'PARTS : ' || $1, 'Part ' || $1, $2, $3, $4, $5, $6, case when $7 then now() end) returning id`,
          [sku, o.kind, o.item_class, o.rack, o.shelf, o.bin, o.hidden],
        )
      )[0].id,
    );
  };
  const machine = async (model, site, status = "ready", over = {}) =>
    Number(
      (
        await query(
          "insert into assets (kind, model, serial, site, status, pallet, level, line_no, qty, sold_to) values ('equip', $1, $2, $3, $4, $5, $6, $7, $8, $9) returning id",
          [model, over.serial ?? `${model}-${Math.random().toString(36).slice(2, 7)}`, site, status, over.pallet ?? "A", over.level ?? 1, over.line ?? 1, over.qty ?? 1, over.soldTo ?? null],
        )
      )[0].id,
    );
  const ticketWithPart = async (tech, sku, daysAgo) => {
    const [{ id }] = await query(
      "insert into service_jobs (kind, call_id, customer, wo, status, received, completed_at, technician) values ('service', 'C' || $1, 'ZZ Diner', 'WO-9' || $1, 'Completed', current_date - $2::int, current_date - $2::int, $3) returning id",
      [Math.floor(Math.random() * 100000), daysAgo, tech],
    );
    await query("insert into ticket_charges (job_id, item, qty, rate, kind) values ($1, 'PARTS : ' || $2, 1, 10, 'part')", [id, sku]);
  };
  return { pg, sql, query, part, machine, ticketWithPart };
}

