/**
 * House templates of an install pre-inspection (Chuy, 12/4). Save copies one card's mode, hole answer,
 * check status, notes and photos. Apply copies those onto empty checks of another card, matched by model
 * in list order. Any approved login can save and apply. Delete is the person who saved it, or an admin.
 * A completed install takes a template only from the desk owner.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { getSql, type Sql } from "@/lib/db";
import { canReviewNames, deskMiddleware } from "@/lib/ops/access";
import { canLockEquipment } from "@/lib/ops/equipment-lock";
import { INSTALLED_KEPT, readInspection, type InspectionView } from "@/lib/ops/inspection-api";
import {
  CORE_HOLE_CATEGORY,
  describeTemplatePlan,
  isInspectionItemStatus,
  isSavableCategory,
  pairTemplateMachines,
  planTemplateApply,
  type TemplateSlot,
} from "@/lib/ops/pre-inspection";

export type PreinspectTemplateSummary = {
  id: number;
  name: string;
  createdBy: string | null;
  models: string[];
  canDelete: boolean;
};

export type PreinspectApplyPreview = {
  templateId: number;
  name: string;
  warnings: string[];
  lines: string[];
  empty: boolean;
  siteWouldPass: boolean;
};

type StoredSlot = TemplateSlot & { unitId: number };

async function ready() {
  const { ensureSeeded } = await import("@/lib/ops/seed.server");
  await ensureSeeded();
  return getSql();
}

async function actorName(sql: Sql, userId: string): Promise<string> {
  const row = (await sql.query<{ username: string | null }>("select username from desk_accounts where user_id = $1", [userId]))[0];
  return row?.username?.trim() || "Teammate";
}

function inTx<T>(sql: Sql, actor: string, fn: (tx: Sql) => Promise<T>): Promise<T> {
  if (sql.transaction) return sql.transaction(fn, { actor, action: "preinspect template" });
  return fn(sql);
}

function textList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v ?? "").trim()).filter(Boolean);
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) return parsed.map((v) => String(v ?? "").trim()).filter(Boolean);
    } catch {
      /* a driver that already handed back an array does not land here */
    }
  }
  return [];
}

function installed(complete: unknown): boolean {
  return complete === true || String(complete) === "true";
}

/** Completed installs keep the pre-inspection unless the desk owner is applying. */
async function assertCanApply(sql: Sql, installId: number, userId: string): Promise<void> {
  const row = (await sql.query<{ complete: unknown }>("select complete from installs where id = $1 and archived = false", [installId]))[0];
  if (!row) throw new Error("Install not found");
  if (installed(row.complete) && !(await canLockEquipment(sql, userId))) throw new Error(INSTALLED_KEPT);
}

async function loadSlots(sql: Sql, templateId: number): Promise<{ name: string; slots: StoredSlot[] } | null> {
  const head = (await sql.query<{ name: string }>("select name from preinspect_templates where id = $1", [templateId]))[0];
  if (!head) return null;
  const units = await sql.query<{ id: number; model: string; visit_kind: string | null; core_needed: string | null; note: string | null }>(
    `select id, model, visit_kind, core_needed, note
       from preinspect_template_units where template_id = $1 order by position, id`,
    [templateId],
  );
  const items = await sql.query<{ unit_id: number; category: string; status: string; notes: string | null }>(
    `select i.unit_id, i.category, i.status, i.notes
       from preinspect_template_items i
       join preinspect_template_units u on u.id = i.unit_id
      where u.template_id = $1`,
    [templateId],
  );
  const photos = await sql.query<{ unit_id: number; category: string; n: number }>(
    `select p.unit_id, p.category, count(*)::int as n
       from preinspect_template_photos p
       join preinspect_template_units u on u.id = p.unit_id
      where u.template_id = $1
      group by p.unit_id, p.category`,
    [templateId],
  );
  const slots: StoredSlot[] = units.map((unit) => {
    const id = Number(unit.id);
    const counts = new Map(photos.filter((p) => Number(p.unit_id) === id).map((p) => [p.category, Number(p.n) || 0]));
    const mine = items.filter((item) => Number(item.unit_id) === id);
    const categories = new Set<string>([...mine.map((item) => item.category), ...counts.keys()]);
    return {
      unitId: id,
      model: unit.model,
      visitKind: unit.visit_kind,
      coreNeeded: unit.core_needed,
      note: unit.note,
      checks: [...categories].map((category) => {
        const item = mine.find((row) => row.category === category);
        return {
          category,
          status: item?.status ?? "Not inspected",
          notes: item?.notes ?? null,
          photoCount: counts.get(category) ?? 0,
        };
      }),
    };
  });
  return { name: head.name, slots };
}

function targetsOf(view: InspectionView) {
  return view.machines.map((machine) => ({
    equipmentId: machine.equipmentId,
    model: machine.model,
    name: machine.name,
    categories: machine.items.map((item) => item.category),
    visitKind: machine.visitKind,
    coreNeeded: machine.coreNeeded,
    note: machine.note,
    checks: [
      ...machine.items.map((item) => ({ category: item.category, status: item.status, photoCount: item.photos.length })),
      { category: CORE_HOLE_CATEGORY, status: machine.core.status, photoCount: machine.core.photos.length },
    ],
  }));
}

const nameInput = z.object({
  installId: z.number().int().positive(),
  name: z.string().max(80),
});

export const listPreinspectTemplates = createServerFn({ method: "GET" })
  .middleware([deskMiddleware])
  .handler(async ({ context }): Promise<PreinspectTemplateSummary[]> => {
    const sql = await ready();
    const me = await actorName(sql, context.userId);
    const admin = await canReviewNames(sql, context.userId);
    const rows = await sql.query<{ id: number; name: string; created_by: string | null; models: unknown }>(
      `select t.id, t.name, t.created_by,
              coalesce((select json_agg(u.model order by u.position)
                          from preinspect_template_units u where u.template_id = t.id), '[]'::json) as models
         from preinspect_templates t
        order by lower(t.name), t.id`,
    );
    return rows.map((row) => ({
      id: Number(row.id),
      name: row.name,
      createdBy: row.created_by,
      models: textList(row.models),
      canDelete: admin || (row.created_by ?? "").trim().toLowerCase() === me.toLowerCase(),
    }));
  });

export const savePreinspectTemplate = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: z.infer<typeof nameInput>) => nameInput.parse(d))
  .handler(async ({ data, context }): Promise<{ id: number; name: string }> => {
    const name = data.name.trim().replace(/\s+/g, " ");
    if (!name) throw new Error("Name the template.");
    const sql = await ready();
    const view = await readInspection(sql, data.installId);
    if (!view) throw new Error("Install not found");
    if (!view.machines.length) throw new Error("Add a machine before saving a template.");
    const worth = view.machines.some(
      (machine) =>
        machine.preInspected ||
        !!machine.coreNeeded ||
        !!(machine.note ?? "").trim() ||
        machine.items.some((item) => item.status !== "Not inspected" || item.photos.length > 0) ||
        machine.core.status !== "Not inspected" ||
        machine.core.photos.length > 0,
    );
    if (!worth) throw new Error("Nothing to save yet. Mark a check, answer the core hole, or choose Existing equipment first.");
    const me = await actorName(sql, context.userId);
    const id = await inTx(sql, me, async (tx) => {
      const dup = await tx.query<{ id: number }>("select id from preinspect_templates where lower(name) = lower($1)", [name]);
      if (dup[0]) throw new Error(`A template named "${name}" already exists.`);
      const inserted = await tx.query<{ id: number }>(
        `insert into preinspect_templates (name, source_install_id, created_by) values ($1, $2, $3) returning id`,
        [name, data.installId, me],
      );
      const templateId = Number(inserted[0]?.id);
      if (!templateId) throw new Error("Could not save the template.");
      for (let position = 0; position < view.machines.length; position++) {
        const machine = view.machines[position]!;
        const model = (machine.model || machine.name).trim() || "Machine";
        const unit = await tx.query<{ id: number }>(
          `insert into preinspect_template_units (template_id, position, model, visit_kind, core_needed, note)
           values ($1, $2, $3, $4, $5, $6) returning id`,
          [templateId, position, model, machine.preInspected ? "existing" : "new", machine.coreNeeded, (machine.note ?? "").trim() || null],
        );
        const unitId = Number(unit[0]?.id);
        const checks = [...machine.items, machine.core].filter((item) => item.status !== "Not inspected" || item.photos.length > 0);
        for (const check of checks) {
          if (!isSavableCategory(check.category) || !isInspectionItemStatus(check.status)) continue;
          await tx.query(
            `insert into preinspect_template_items (unit_id, category, status, notes) values ($1, $2, $3, $4)`,
            [unitId, check.category, check.status, (check.notes ?? "").trim() || null],
          );
          await tx.query(
            `insert into preinspect_template_photos (unit_id, category, caption, mime, data_url)
             select $1, category, caption, mime, data_url
               from install_inspection_photos
              where install_id = $2 and equipment_id = $3 and category = $4
              order by uploaded_at, id
              limit 12`,
            [unitId, data.installId, machine.equipmentId, check.category],
          );
        }
      }
      return templateId;
    });
    return { id, name };
  });

const idInput = z.object({ id: z.number().int().positive() });

export const deletePreinspectTemplate = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: z.infer<typeof idInput>) => idInput.parse(d))
  .handler(async ({ data, context }): Promise<{ id: number }> => {
    const sql = await ready();
    const row = (await sql.query<{ created_by: string | null }>("select created_by from preinspect_templates where id = $1", [data.id]))[0];
    if (!row) throw new Error("Template not found.");
    const me = await actorName(sql, context.userId);
    const admin = await canReviewNames(sql, context.userId);
    const mine = (row.created_by ?? "").trim().toLowerCase() === me.toLowerCase();
    if (!mine && !admin) throw new Error("Only the person who saved this template, or an admin, can delete it.");
    await sql.query("delete from preinspect_templates where id = $1", [data.id]);
    return { id: data.id };
  });

const previewInput = z.object({
  installId: z.number().int().positive(),
  templateId: z.number().int().positive(),
});

async function previewFor(sql: Sql, installId: number, templateId: number): Promise<PreinspectApplyPreview> {
  const view = await readInspection(sql, installId);
  if (!view) throw new Error("Install not found");
  const loaded = await loadSlots(sql, templateId);
  if (!loaded) throw new Error("Template not found.");
  const plan = planTemplateApply(loaded.slots, targetsOf(view));
  return {
    templateId,
    name: loaded.name,
    warnings: plan.warnings,
    lines: describeTemplatePlan(plan),
    empty: plan.empty,
    siteWouldPass: plan.siteWouldPass,
  };
}

export const previewPreinspectTemplate = createServerFn({ method: "GET" })
  .middleware([deskMiddleware])
  .validator((d: z.infer<typeof previewInput>) => previewInput.parse(d))
  .handler(async ({ data, context }): Promise<PreinspectApplyPreview> => {
    const sql = await ready();
    await assertCanApply(sql, data.installId, context.userId);
    return previewFor(sql, data.installId, data.templateId);
  });

const NOTHING = "Nothing to copy. Those checks are already filled, or no machine on this card matches the template.";

export const applyPreinspectTemplate = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: z.infer<typeof previewInput>) => previewInput.parse(d))
  .handler(async ({ data, context }): Promise<InspectionView> => {
    const sql = await ready();
    await assertCanApply(sql, data.installId, context.userId);
    const me = await actorName(sql, context.userId);
    await inTx(sql, me, async (tx) => {
      const locked = (await tx.query<{ complete: unknown }>("select complete from installs where id = $1 and archived = false for update", [data.installId]))[0];
      if (!locked) throw new Error("Install not found");
      if (installed(locked.complete) && !(await canLockEquipment(tx, context.userId))) throw new Error(INSTALLED_KEPT);
      const view = await readInspection(tx, data.installId);
      if (!view) throw new Error("Install not found");
      const loaded = await loadSlots(tx, data.templateId);
      if (!loaded) throw new Error("Template not found.");
      const targets = targetsOf(view);
      const plan = planTemplateApply(loaded.slots, targets);
      if (plan.empty) throw new Error(NOTHING);
      const slotByEquipment = new Map(pairTemplateMachines(loaded.slots, targets).pairs.map((pair) => [pair.target.equipmentId, pair.slot]));
      await tx.query(`insert into install_inspections (install_id) values ($1) on conflict (install_id) do nothing`, [data.installId]);
      for (const write of plan.writes) {
        const slot = slotByEquipment.get(write.equipmentId);
        if (!slot) continue;
        const sets: string[] = [];
        const params: unknown[] = [data.installId, write.equipmentId];
        if (write.setVisitKind) {
          params.push(write.setVisitKind);
          sets.push(`visit_kind = $${params.length}`);
        }
        if (write.setNote) {
          params.push(write.setNote);
          sets.push(`note = case when coalesce(note, '') = '' then $${params.length} else note end`);
        }
        if (write.setCoreNeeded) {
          params.push(write.setCoreNeeded);
          sets.push(`core_needed = coalesce(core_needed, $${params.length})`);
        }
        if (sets.length) {
          await tx.query(`update install_inspection_units set ${sets.join(", ")} where install_id = $1 and equipment_id = $2`, params);
        }
        for (const check of write.checks) {
          // Read again inside the write: a check that gained a photo or a status since the plan was built is left alone.
          const open = await tx.query<{ status: string | null; photos: number }>(
            `select (select status from install_inspection_items
                      where install_id = $1 and equipment_id = $2 and category = $3) as status,
                    (select count(*)::int from install_inspection_photos
                      where install_id = $1 and equipment_id = $2 and category = $3) as photos`,
            [data.installId, write.equipmentId, check.category],
          );
          const row = open[0];
          const statusNow = row?.status ?? "Not inspected";
          const photosNow = Number(row?.photos) || 0;
          if (statusNow !== "Not inspected" || photosNow > 0) continue;
          if (check.photoCount > 0) {
            await tx.query(
              `insert into install_inspection_photos (install_id, equipment_id, category, caption, mime, data_url, uploaded_by)
               select $1, $2, p.category, p.caption, coalesce(nullif(p.mime, ''), 'image/jpeg'), p.data_url, $3
                 from preinspect_template_photos p
                where p.unit_id = $4 and p.category = $5
                  and not exists (
                    select 1 from install_inspection_photos t
                     where t.install_id = $1 and t.equipment_id = $2 and t.category = $5
                  )
                order by p.id
                limit 12`,
              [data.installId, write.equipmentId, me, slot.unitId, check.category],
            );
          }
          if (check.status !== "Not inspected") {
            await tx.query(
              `insert into install_inspection_items (install_id, equipment_id, category, status, notes)
               values ($1, $2, $3, $4, $5)
               on conflict (install_id, equipment_id, category)
               do update set status = excluded.status, notes = excluded.notes, updated_at = now()
               where install_inspection_items.status = 'Not inspected'`,
              [data.installId, write.equipmentId, check.category, check.status, check.notes],
            );
          }
        }
      }
    });
    const view = await readInspection(sql, data.installId);
    if (!view) throw new Error("Install not found");
    return view;
  });
