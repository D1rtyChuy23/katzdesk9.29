/**
 * Year-end count (Chuy, 12/1): which NetSuite item each warehouse machine model counts as. Warehouse machines are kept
 * by model name, not Part #, so each model is tied to one live item once; the table is kept between counts. KatzDesk
 * suggests the item from account machines that already pair the model with a Part #.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { getSql, type Sql } from "@/lib/db";
import { canReviewNames, deskMiddleware } from "@/lib/ops/access";
import { mpnKey } from "@/lib/ops/mpn-rules";
import { COUNTED_ITEM_SQL } from "@/lib/ops/inventory";
import { LISTED_MACHINE_STATUSES, actorName } from "@/lib/ops/inventory-api";

/** Sites that aren't a warehouse place (a machine pulled, sold, on an account or removed). */
const NOT_WAREHOUSE_SITES = ["field", "sold", "account", "removed"];

async function ready() {
  const { ensureSeeded } = await import("./seed.server");
  await ensureSeeded();
  return getSql();
}

export type ModelRow = {
  model: string;
  machines: number;
  itemId: number | null;
  itemLabel: string | null;
  suggestion: { itemId: number; label: string; fromUnits: number } | null;
};

const label = (sku: string, description: string | null) => (description ? `${sku} · ${description}` : sku);

/**
 * Live counted parts by Part # key (SKU and MPN, punctuation and case aside), the rule `loadFillParts()` in
 * account-equip-import.ts uses, with ids. A key two parts share maps to null: it names no one part.
 */
export async function livePartKeys(sql: Pick<Sql, "query">): Promise<Map<string, { id: number; label: string } | null>> {
  const rows = await sql.query<{ id: number; sku: string; mfr_part: string | null; description: string | null }>(
    `select b.id, b.sku, b.mfr_part, b.description from billing_items b where ${COUNTED_ITEM_SQL("b")} order by b.id`,
  );
  const byKey = new Map<string, { id: number; label: string } | null>();
  for (const r of rows) {
    const part = { id: Number(r.id), label: label(r.sku, r.description) };
    for (const k of new Set([mpnKey(r.mfr_part), mpnKey(r.sku)].filter(Boolean))) {
      const had = byKey.get(k);
      byKey.set(k, had === undefined || had?.id === part.id ? part : null);
    }
  }
  return byKey;
}

/** Every model with a machine in a warehouse place, its item if set, and a suggestion. "Needs an item" first. */
export async function loadModelItems(sql: Sql): Promise<ModelRow[]> {
  const models = await sql.query<{ model: string; machines: number; item_id: number | null; sku: string | null; description: string | null }>(
    `select min(btrim(a.model)) as model, sum(coalesce(a.qty, 1))::int as machines, mi.billing_item_id as item_id, b.sku, b.description
       from assets a
       left join inventory_model_items mi on lower(btrim(mi.model)) = lower(btrim(a.model))
       left join billing_items b on b.id = mi.billing_item_id
      where a.status = any($1::text[]) and a.site <> all($2::text[]) and coalesce(btrim(a.model), '') <> ''
      group by lower(btrim(a.model)), mi.billing_item_id, b.sku, b.description`,
    [[...LISTED_MACHINE_STATUSES], NOT_WAREHOUSE_SITES],
  );
  const keys = await livePartKeys(sql);
  const units = await sql.query<{ model_key: string; part_number: string }>(
    `select lower(btrim(catalog_model)) as model_key, part_number from account_equipment
      where coalesce(btrim(part_number), '') <> '' and lower(btrim(catalog_model)) = any($1::text[])`,
    [models.map((m) => m.model.trim().toLowerCase())],
  );
  const tally = new Map<string, Map<number, { label: string; n: number }>>();
  for (const u of units) {
    const part = keys.get(mpnKey(u.part_number));
    if (!part) continue;
    const t = tally.get(u.model_key) ?? new Map();
    const had = t.get(part.id);
    t.set(part.id, { label: part.label, n: (had?.n ?? 0) + 1 });
    tally.set(u.model_key, t);
  }
  const suggest = (model: string): ModelRow["suggestion"] => {
    const t = [...(tally.get(model.trim().toLowerCase())?.entries() ?? [])].sort((a, b) => b[1].n - a[1].n);
    if (!t.length || (t[1] && t[1][1].n === t[0]![1].n)) return null;
    return { itemId: t[0]![0], label: t[0]![1].label, fromUnits: t[0]![1].n };
  };
  return models
    .map((m) => ({
      model: m.model,
      machines: Number(m.machines),
      itemId: m.item_id == null ? null : Number(m.item_id),
      itemLabel: m.sku ? label(m.sku, m.description) : null,
      suggestion: suggest(m.model),
    }))
    .sort((a, b) => Number(a.itemId != null) - Number(b.itemId != null) || a.model.localeCompare(b.model, "en", { sensitivity: "base" }));
}

/** Ties a model to an item, or clears it with null (Admin). */
export async function setModelItem(sql: Sql, userId: string, input: { model: string; billingItemId: number | null }): Promise<void> {
  if (!(await canReviewNames(sql, userId))) throw new Error("Only an Admin can say which item a model counts as.");
  const model = input.model.trim();
  if (!model) throw new Error("Name the model.");
  if (input.billingItemId == null) {
    await sql.query("delete from inventory_model_items where lower(btrim(model)) = lower(btrim($1))", [model]);
    return;
  }
  const ok = (await sql.query(`select 1 from billing_items b where b.id = $1 and ${COUNTED_ITEM_SQL("b")}`, [input.billingItemId]))[0];
  if (!ok) throw new Error("That item isn't counted.");
  const actor = await actorName(sql, userId);
  await sql.query(
    `insert into inventory_model_items (model, billing_item_id, set_by, set_at) values ($1, $2, $3, now())
     on conflict ((lower(btrim(model)))) do update set billing_item_id = excluded.billing_item_id, set_by = excluded.set_by, set_at = now()`,
    [model, input.billingItemId, actor],
  );
  // The item is now counted on the equipment sheets: its untouched parts-room lines on an open count come off, so it
  // can't be counted twice. A line someone counted stays (and the export flags it).
  await sql.query(
    `delete from inventory_lines l using inventory_sheets s, inventory_counts c
      where l.sheet_id = s.id and s.kind = 'parts' and c.id = s.count_id and c.status = 'open'
        and l.billing_item_id = $1 and l.asset_id is null and l.qty is null and l.state is null`,
    [input.billingItemId],
  );
}

/** Model (lower case, trimmed) → item id. */
export async function modelItemFor(sql: Pick<Sql, "query">): Promise<Map<string, number>> {
  const rows = await sql.query<{ model: string; billing_item_id: number }>("select model, billing_item_id from inventory_model_items");
  return new Map(rows.map((r) => [r.model.trim().toLowerCase(), Number(r.billing_item_id)]));
}

export const getInventoryModels = createServerFn({ method: "GET" })
  .middleware([deskMiddleware])
  .handler(async () => loadModelItems(await ready()));

export const setInventoryModel = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator(z.object({ model: z.string().max(120), billingItemId: z.number().int().positive().nullable() }))
  .handler(async ({ data, context }) => {
    const sql = await ready();
    await setModelItem(sql, context.userId, data);
    return loadModelItems(sql);
  });
