/**
 * Year-end count (Chuy, 12/1): the workbook seed's preview and apply. Apply only adds starting lines (with the
 * workbook's number, which counters never see) and fills that number on lines nobody has counted; it never changes a
 * counted line, and running it twice adds nothing twice. Chuy presses Apply on production himself.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { getSql, type Sql } from "@/lib/db";
import { canReviewNames, deskMiddleware } from "@/lib/ops/access";
import { mpnKey } from "@/lib/ops/mpn-rules";
import { sameTech } from "@/lib/ops/tech-match";
import { CLOSED_MESSAGE } from "@/lib/ops/inventory";
import { MACHINE_ITEM_IDS_SQL } from "@/lib/ops/inventory-api";
import { livePartKeys } from "@/lib/ops/inventory-models";
import { SEED_COLUMNS, type SeedRow } from "@/lib/ops/inventory-seed";

async function ready() {
  const { ensureSeeded } = await import("./seed.server");
  await ensureSeeded();
  return getSql();
}

export type SeedPreview = {
  bySheet: { sheetId: number; name: string; add: number; already: number }[];
  unmatched: { code: string; column: string }[];
  machineItems: { code: string }[];
  noSheet: string[];
};

type Planned = { sheetId: number; itemId: number; qty: number };

/** Each workbook row's sheet and item; what can't be placed, and why. */
async function planSeed(sql: Sql, countId: number, rows: SeedRow[]) {
  const count = (await sql.query<{ status: string }>("select status from inventory_counts where id = $1", [countId]))[0];
  if (!count) throw new Error("That count isn't there.");
  const sheets = await sql.query<{ id: number; name: string; kind: string; tech: string | null }>(
    "select id, name, kind, tech from inventory_sheets where count_id = $1 order by sort, id",
    [countId],
  );
  const parts = sheets.find((s) => s.kind === "parts");
  const sheetFor = (column: string) => {
    const target = SEED_COLUMNS[column];
    if (!target) return null;
    if (target === "parts") return parts ?? null;
    return sheets.find((s) => s.kind === "vehicle" && sameTech(s.tech, target)) ?? null;
  };
  const keys = await livePartKeys(sql);
  const machine = new Set((await sql.query<{ billing_item_id: number }>(MACHINE_ITEM_IDS_SQL)).map((r) => Number(r.billing_item_id)));
  const unmatched: SeedPreview["unmatched"] = [];
  const machineItems = new Map<string, { code: string }>();
  const noSheet = new Set<string>();
  // One item twice in one column (a prefixed and a bare code) counts once, added up.
  const planned = new Map<string, Planned>();
  for (const r of rows) {
    const sheet = sheetFor(r.column);
    if (!sheet) {
      noSheet.add(r.column);
      continue;
    }
    const part = keys.get(mpnKey(r.code));
    if (!part) {
      unmatched.push({ code: r.code, column: r.column });
      continue;
    }
    if (sheet.kind === "parts" && machine.has(part.id)) {
      machineItems.set(r.code, { code: r.code });
      continue;
    }
    const k = `${sheet.id}:${part.id}`;
    const had = planned.get(k);
    planned.set(k, { sheetId: Number(sheet.id), itemId: part.id, qty: (had?.qty ?? 0) + r.qty });
  }
  return { status: count.status, sheets, planned: [...planned.values()], unmatched, machineItems: [...machineItems.values()], noSheet: [...noSheet] };
}

export async function previewSeed(sql: Sql, countId: number, rows: SeedRow[]): Promise<SeedPreview> {
  const p = await planSeed(sql, countId, rows);
  const existing = new Set(
    (
      await sql.query<{ sheet_id: number; billing_item_id: number }>(
        `select l.sheet_id, l.billing_item_id from inventory_lines l join inventory_sheets s on s.id = l.sheet_id
          where s.count_id = $1 and l.billing_item_id is not null and l.asset_id is null`,
        [countId],
      )
    ).map((r) => `${r.sheet_id}:${r.billing_item_id}`),
  );
  const bySheet = new Map<number, { sheetId: number; name: string; add: number; already: number }>();
  for (const x of p.planned) {
    const name = p.sheets.find((s) => Number(s.id) === x.sheetId)?.name ?? "";
    const row = bySheet.get(x.sheetId) ?? { sheetId: x.sheetId, name, add: 0, already: 0 };
    if (existing.has(`${x.sheetId}:${x.itemId}`)) row.already++;
    else row.add++;
    bySheet.set(x.sheetId, row);
  }
  return { bySheet: [...bySheet.values()], unmatched: p.unmatched, machineItems: p.machineItems, noSheet: p.noSheet };
}

/** Adds what's new and fills the workbook number on lines nobody has counted (Admin). */
export async function applySeed(sql: Sql, userId: string, countId: number, rows: SeedRow[]): Promise<{ added: number }> {
  if (!(await canReviewNames(sql, userId))) throw new Error("Only an Admin can fill sheets from the workbook.");
  const p = await planSeed(sql, countId, rows);
  if (p.status !== "open") throw new Error(CLOSED_MESSAGE);
  if (!p.planned.length) return { added: 0 };
  const [r] = await sql.query<{ added: number }>(
    `with open as (select 1 from inventory_counts where id = $2 and status = 'open'),
     plan as (
       select x.sheet_id, x.item_id, x.qty from jsonb_to_recordset($1::jsonb) as x(sheet_id int, item_id int, qty int), open
     ),
     ins as (
       insert into inventory_lines (sheet_id, billing_item_id, source, workbook_qty)
       select sheet_id, item_id, 'workbook', qty from plan
       on conflict (sheet_id, billing_item_id) where billing_item_id is not null and asset_id is null do nothing
       returning id
     ),
     upd as (
       update inventory_lines l set workbook_qty = plan.qty
         from plan
        where l.sheet_id = plan.sheet_id and l.billing_item_id = plan.item_id and l.asset_id is null
          and l.counted_at is null and l.qty is null and l.workbook_qty is distinct from plan.qty
       returning l.id
     )
     select (select count(*) from ins)::int as added, (select count(*) from upd)::int as updated`,
    [JSON.stringify(p.planned.map((x) => ({ sheet_id: x.sheetId, item_id: x.itemId, qty: x.qty }))), countId],
  );
  return { added: Number(r?.added ?? 0) };
}

const seedInput = z.object({
  countId: z.number().int().positive(),
  rows: z.array(z.object({ column: z.string().max(40), code: z.string().max(80), qty: z.number().int().min(1).max(9_999_999) })).max(5000),
});

export const previewInventorySeed = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator(seedInput)
  .handler(async ({ data, context }) => {
    const sql = await ready();
    if (!(await canReviewNames(sql, context.userId))) throw new Error("Only an Admin can fill sheets from the workbook.");
    return previewSeed(sql, data.countId, data.rows);
  });

export const applyInventorySeed = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator(seedInput)
  .handler(async ({ data, context }) => applySeed(await ready(), context.userId, data.countId, data.rows));
