// Shared test database for the M5 move suites (Chuy approved 12/3): every migration on PGlite, with the app's own PGlite
// client (`pgliteSql`, src/lib/db.ts), so `.as` and `.transaction` behave as they do on the desk. Made-up data only.
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

export const SD = "Katz Coffee Service Dept.";
export const CAFE = "ZZ Lopez Cafe";
export const OTHER = "ZZ Other Cafe";
export const MODEL = "Bunn ITCB-DV";

/** Every migration file, in order; `upTo` stops before the first file whose name sorts after it. */
export async function migrate(pg, upTo = null) {
  const dir = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) {
    if (upTo && name > upTo) break;
    await pg.exec(readFileSync(new URL(name, dir), "utf8"));
  }
}

export async function seed(pg) {
  await pg.query("insert into directory_equipment (name) values ($1), ('Test grinder')", [MODEL]);
  await pg.query("insert into directory_customers (name, account_number) values ($1, 'ZZ-SD'), ($2, 'ZZ-1'), ($3, 'ZZ-2')", [SD, CAFE, OTHER]);
  await pg.query(
    `insert into desk_accounts (user_id, username, approved, is_admin, desk_role) values
       ('u_boss', 'boss.zz', true, true, 'admin'), ('u_tech', 'tech.zz', true, false, 'service'), ('u_wh', 'wade.zz', true, false, 'warehouse')`,
  );
  await pg.query("insert into seed_meta (k, v) values ('rebuilds', 'v1') on conflict (k) do update set v = 'v1'");
}

/** A fresh database: `sql` is the app's client, `q(text, params)` a plain query returning rows. */
export async function machinesDb({ upTo = null } = {}) {
  const { pgliteSql } = await import("../src/lib/db.ts");
  const pg = new PGlite();
  await migrate(pg, upTo);
  if (!upTo) await seed(pg);
  const sql = pgliteSql(pg);
  const q = async (text, params) => (await pg.query(text, params)).rows;
  return { pg, sql, q, close: () => pg.close() };
}
