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
  /** Why a model with no item has no suggestion, in one line, so the record to fix is plain (12/2). Null otherwise. */
  why: string | null;
};

const label = (sku: string, description: string | null) => (description ? `${sku} · ${description}` : sku);

/** A model name's key: case, spaces and punctuation aside ("Bunn CWTF-APS" = "bunn cwtf aps"). */
export const modelKey = (model: string): string => model.toLowerCase().replace(/[^a-z0-9]/g, "");
const MODEL_KEY_SQL = (col: string) => `regexp_replace(lower(coalesce(${col}, '')), '[^a-z0-9]', '', 'g')`;

/**
 * Live counted parts by Part # key (SKU and MPN, punctuation and case aside), the rule `loadFillParts()` in
 * account-equip-import.ts uses, with ids. A key two parts share maps to null: it names no one part.
 */
export async function livePartKeys(sql: Pick<Sql, "query">): Promise<Map<string, { id: number; sku: string; label: string } | null>> {
  const rows = await sql.query<{ id: number; sku: string; mfr_part: string | null; description: string | null }>(
    `select b.id, b.sku, b.mfr_part, b.description from billing_items b where ${COUNTED_ITEM_SQL("b")} order by b.id`,
  );
  const byKey = new Map<string, { id: number; sku: string; label: string } | null>();
  for (const r of rows) {
    const part = { id: Number(r.id), sku: r.sku, label: label(r.sku, r.description) };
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
  // Account machines of each model, its name matched regardless of case and punctuation (12/2: live names differ).
  const units = await sql.query<{ model_key: string; part_number: string | null }>(
    `select ${MODEL_KEY_SQL("catalog_model")} as model_key, part_number from account_equipment
      where ${MODEL_KEY_SQL("catalog_model")} = any($1::text[])`,
    [[...new Set(models.map((m) => modelKey(m.model)))]],
  );
  type Seen = { units: number; withPn: number; parts: Map<number, { label: string; sku: string; n: number }>; unknown: string[]; shared: string[] };
  const seen = new Map<string, Seen>();
  for (const u of units) {
    const s = seen.get(u.model_key) ?? { units: 0, withPn: 0, parts: new Map(), unknown: [], shared: [] };
    seen.set(u.model_key, s);
    s.units++;
    const pn = u.part_number?.trim();
    if (!pn) continue;
    s.withPn++;
    const k = mpnKey(pn);
    const part = k ? keys.get(k) : undefined;
    if (part) {
      const had = s.parts.get(part.id);
      s.parts.set(part.id, { label: part.label, sku: part.sku, n: (had?.n ?? 0) + 1 });
    } else {
      const list = part === null ? s.shared : s.unknown;
      if (!list.some((x) => mpnKey(x) === k)) list.push(pn);
    }
  }
  const named = (pns: string[]) => pns.slice(0, 3).join(", ") + (pns.length > 3 ? ", …" : "");
  /** The suggestion (the Part # most account machines of the model carry), or why there's none. */
  const verdict = (model: string): Pick<ModelRow, "suggestion" | "why"> => {
    const s = seen.get(modelKey(model));
    if (!s) return { suggestion: null, why: "No account machine uses this model name." };
    const ranked = [...s.parts.entries()].sort((a, b) => b[1].n - a[1].n || a[1].sku.localeCompare(b[1].sku));
    if (ranked.length) {
      const top = ranked.filter((r) => r[1].n === ranked[0]![1].n);
      if (top.length === 1) return { suggestion: { itemId: top[0]![0], label: top[0]![1].label, fromUnits: top[0]![1].n }, why: null };
      return { suggestion: null, why: `Account machines disagree: ${top.map((r) => `${r[1].sku} ×${r[1].n}`).join(", ")}.` };
    }
    if (!s.withPn) return { suggestion: null, why: `${s.units} account ${s.units === 1 ? "machine" : "machines"} of this model, none with a Part #.` };
    if (s.shared.length)
      return { suggestion: null, why: s.shared.length === 1 ? `Part # ${s.shared[0]} names more than one item.` : `Part #s ${named(s.shared)} each name more than one item.` };
    return { suggestion: null, why: s.unknown.length === 1 ? `Part # ${s.unknown[0]} isn't a counted item.` : `Part #s ${named(s.unknown)} aren't counted items.` };
  };
  return models
    .map((m) => {
      const itemId = m.item_id == null ? null : Number(m.item_id);
      const v = verdict(m.model);
      return {
        model: m.model,
        machines: Number(m.machines),
        itemId,
        itemLabel: m.sku ? label(m.sku, m.description) : null,
        suggestion: v.suggestion,
        why: itemId == null ? v.why : null,
      };
    })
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
