/**
 * Pre-inspection templates (Grok through Chuy, approved by Jesus 12/4). A site's pre-inspection saved once fills another
 * install's: each machine's model, visit kind, core-hole answer, note, each check's status and notes, and its photos
 * (byte-copied, never shared rows). The visit itself (inspector, date, site contact, overall notes, override) and
 * serials stay with their install. A house list: any approved desk sign-in can save or apply any template. Apply on an
 * installed install is the owner's only. A template is deleted by its creator or an Admin.
 * Pure rules (pairing, empty checks, what fills): pre-inspection.ts. Design: docs/superpowers/specs/2026-12-04-…
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { getSql, oneStep, type Sql } from "@/lib/db";
import { deskMiddleware } from "@/lib/ops/access";
import { isAdminAccount } from "@/lib/ops/admin-role";
import { canLockEquipment } from "@/lib/ops/equipment-lock";
import { INSTALLED_KEPT, readInspection, syncInstallUnits, unitChecks, type InspectionView } from "@/lib/ops/inspection-api";
import {
  categoryLabel,
  isCoreHoleAnswer,
  isSavableCategory,
  pairTemplateMachines,
  templateFillFor,
  type TemplateCheckState,
  type TemplateMachineFill,
} from "@/lib/ops/pre-inspection";

const NAME_MAX = 80;

export type TemplateWho = { userId: string; username: string };
export type TemplateViewer = { userId: string; admin: boolean };

export type PreinspectTemplate = {
  id: number;
  name: string;
  createdByName: string | null;
  createdAt: string;
  sourceInstallId: number | null;
  machines: { name: string; model: string }[];
  photoCount: number;
  /** The viewer saved it, or is an Admin. */
  canDelete: boolean;
};

export type TemplateApplyMachine = {
  /** The template machine this one paired with. */
  templateUnitId: number;
  targetEquipmentId: number;
  targetName: string;
  templateName: string;
  fills: (TemplateMachineFill["fills"][number] & { label: string; photoCount: number })[];
  skipped: (TemplateMachineFill["skipped"][number] & { label: string })[];
  set: TemplateMachineFill["set"];
};

export type TemplateApplyPlan = {
  templateId: number;
  templateName: string;
  installId: number;
  /** The install is marked installed: only the owner can apply. */
  complete: boolean;
  machines: TemplateApplyMachine[];
  /** Machines here the template has no machine for, and template machines with none here: both left alone. */
  unmatchedTarget: { equipmentId: number; name: string }[];
  unmatchedTemplate: { name: string }[];
  fills: number;
  passes: number;
  fails: number;
  nas: number;
  photos: number;
  existing: number;
  /** What Apply does, in plain words, for the confirm. */
  confirm: string;
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

async function installRow(sql: Sql, installId: number): Promise<{ id: number; customer: string; complete: boolean }> {
  const [row] = await sql.query<{ id: number; customer: string; complete: unknown }>(
    "select id, customer, complete from installs where id = $1 and archived = false",
    [installId],
  );
  if (!row) throw new Error("Install not found");
  return { id: row.id, customer: row.customer, complete: row.complete === true || String(row.complete) === "true" };
}

type UnitRow = {
  equipment_id: number;
  /** A serial and an install date on the account: the desk reads it as Existing when no one chose. */
  installed: boolean;
  catalog_model: string;
  equipment_name: string;
  visit_kind: string | null;
  core_needed: string | null;
  note: string | null;
};

/** The install's machines in the order the pre-inspection lists them, with each check's status, notes and photos. */
async function machinesOf(sql: Sql, installId: number) {
  await syncInstallUnits(sql, installId);
  const [units, items, photos] = await Promise.all([
    sql.query<UnitRow>(
      `select u.equipment_id, a.catalog_model, a.equipment_name, u.visit_kind, u.core_needed, u.note,
              (a.install_date is not null and coalesce(a.serial_key, '') <> '') as installed
         from install_inspection_units u join account_equipment a on a.id = u.equipment_id
        where u.install_id = $1 order by a.id`,
      [installId],
    ),
    sql.query<{ equipment_id: number; category: string; status: string; notes: string | null }>(
      "select equipment_id, category, status, notes from install_inspection_items where install_id = $1",
      [installId],
    ),
    sql.query<{ equipment_id: number; category: string; n: number }>(
      "select equipment_id, category, count(*)::int as n from install_inspection_photos where install_id = $1 group by equipment_id, category",
      [installId],
    ),
  ]);
  return units.map((u) => {
    const cats = new Set([...items.filter((i) => i.equipment_id === u.equipment_id).map((i) => i.category), ...photos.filter((p) => p.equipment_id === u.equipment_id).map((p) => p.category)]);
    const checks: TemplateCheckState[] = [...cats].map((category) => {
      const item = items.find((i) => i.equipment_id === u.equipment_id && i.category === category);
      return {
        category,
        status: item?.status ?? "Not inspected",
        notes: item?.notes ?? null,
        photoCount: Number(photos.find((p) => p.equipment_id === u.equipment_id && p.category === category)?.n) || 0,
      };
    });
    return { ...u, checks };
  });
}

/** Save as template: every machine on the install's pre-inspection, its checks and its photos (copied). */
export async function saveTemplateFromInstall(sql: Sql, data: { installId: number; name: string }, who: TemplateWho): Promise<{ id: number; name: string }> {
  const name = data.name.trim().replace(/\s+/g, " ");
  if (!name) throw new Error("Name the template.");
  if (name.length > NAME_MAX) throw new Error(`Keep the name to ${NAME_MAX} characters.`);
  await installRow(sql, data.installId);
  const units = await machinesOf(sql, data.installId);
  if (!units.length) throw new Error("This install has no machines to save.");
  const [taken] = await sql.query<{ name: string }>("select name from preinspect_templates where lower(btrim(name)) = lower($1)", [name]);
  if (taken) throw new Error(`A template named "${taken.name}" already exists. Pick another name, or delete that one first.`);
  return oneStep(
    sql,
    async (tx) => {
      const [t] = await tx.query<{ id: number }>(
        "insert into preinspect_templates (name, created_by, created_by_name, source_install_id) values ($1, $2, $3, $4) returning id",
        [name, who.userId, who.username, data.installId],
      );
      for (const [sort, u] of units.entries()) {
        // Only a kind someone chose: one worked out from install dates isn't kept (Replace is Existing now).
        const kind = u.visit_kind === "replace" ? "existing" : u.visit_kind === "new" || u.visit_kind === "existing" ? u.visit_kind : null;
        const [unit] = await tx.query<{ id: number }>(
          `insert into preinspect_template_units (template_id, sort, model, name, visit_kind, core_needed, note)
           values ($1, $2, $3, $4, $5, $6, $7) returning id`,
          [
            t.id,
            sort,
            (u.catalog_model || u.equipment_name || "").trim(),
            (u.equipment_name || u.catalog_model || "").trim(),
            kind,
            isCoreHoleAnswer(u.core_needed) ? u.core_needed : null,
            (u.note ?? "").trim() || null,
          ],
        );
        await tx.query(
          `insert into preinspect_template_items (unit_id, category, status, notes)
           select $1, category, status, nullif(btrim(coalesce(notes, '')), '')
             from install_inspection_items
            where install_id = $2 and equipment_id = $3 and (status <> 'Not inspected' or coalesce(btrim(notes), '') <> '')
              and (category <> 'core' or $4::text = 'yes')`,
          [unit.id, data.installId, u.equipment_id, u.core_needed ?? ""],
        );
        await tx.query(
          `insert into preinspect_template_photos (unit_id, category, caption, mime, data_url, sort)
           select $1, category, caption, mime, data_url, row_number() over (partition by category order by uploaded_at, id)
             from install_inspection_photos
            where install_id = $2 and equipment_id = $3 and (category <> 'core' or $4::text = 'yes')`,
          [unit.id, data.installId, u.equipment_id, u.core_needed ?? ""],
        );
      }
      return { id: t.id, name };
    },
    { actor: who.username, action: null },
  );
}

type TemplateUnit = { id: number; sort: number; model: string; name: string; visit_kind: string | null; core_needed: string | null; note: string | null; checks: TemplateCheckState[] };

async function loadTemplate(sql: Sql, templateId: number): Promise<{ id: number; name: string; units: TemplateUnit[] }> {
  const [t] = await sql.query<{ id: number; name: string }>("select id, name from preinspect_templates where id = $1", [templateId]);
  if (!t) throw new Error("That template is gone. Pick another one.");
  const [units, items, photos] = await Promise.all([
    sql.query<Omit<TemplateUnit, "checks">>(
      "select id, sort, model, name, visit_kind, core_needed, note from preinspect_template_units where template_id = $1 order by sort, id",
      [templateId],
    ),
    sql.query<{ unit_id: number; category: string; status: string; notes: string | null }>(
      `select i.unit_id, i.category, i.status, i.notes from preinspect_template_items i
         join preinspect_template_units u on u.id = i.unit_id where u.template_id = $1`,
      [templateId],
    ),
    sql.query<{ unit_id: number; category: string; n: number }>(
      `select p.unit_id, p.category, count(*)::int as n from preinspect_template_photos p
         join preinspect_template_units u on u.id = p.unit_id where u.template_id = $1 group by p.unit_id, p.category`,
      [templateId],
    ),
  ]);
  // A check's place on the form: the five site lines in order, then the core hole.
  const order = ["power", "water", "drain", "ethernet", "space", "core"];
  return {
    ...t,
    units: units.map((u) => {
      const cats = new Set([...items.filter((i) => i.unit_id === u.id).map((i) => i.category), ...photos.filter((p) => p.unit_id === u.id).map((p) => p.category)]);
      const checks = [...cats]
        .filter((c) => isSavableCategory(c))
        .sort((a, b) => order.indexOf(a) - order.indexOf(b))
        .map((category) => {
          const item = items.find((i) => i.unit_id === u.id && i.category === category);
          return {
            category,
            status: item?.status ?? "Not inspected",
            notes: item?.notes ?? null,
            photoCount: Number(photos.find((p) => p.unit_id === u.id && p.category === category)?.n) || 0,
          };
        });
      return { ...u, checks };
    }),
  };
}

/** The house list, by name, with what each holds and whether the viewer can delete it. */
export async function listPreinspectTemplates(sql: Sql, viewer: TemplateViewer): Promise<PreinspectTemplate[]> {
  const rows = await sql.query<{ id: number; name: string; created_by: string | null; created_by_name: string | null; created_at: unknown; source_install_id: number | null }>(
    "select id, name, created_by, created_by_name, created_at, source_install_id from preinspect_templates order by lower(name), id",
  );
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const [units, photos] = await Promise.all([
    sql.query<{ template_id: number; name: string; model: string }>(
      "select template_id, name, model from preinspect_template_units where template_id = any($1::int[]) order by template_id, sort, id",
      [ids],
    ),
    sql.query<{ template_id: number; n: number }>(
      `select u.template_id, count(*)::int as n from preinspect_template_photos p join preinspect_template_units u on u.id = p.unit_id
        where u.template_id = any($1::int[]) group by u.template_id`,
      [ids],
    ),
  ]);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    createdByName: r.created_by_name,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    sourceInstallId: r.source_install_id,
    machines: units.filter((u) => u.template_id === r.id).map((u) => ({ name: u.name, model: u.model })),
    photoCount: Number(photos.find((p) => p.template_id === r.id)?.n) || 0,
    canDelete: viewer.admin || (!!r.created_by && r.created_by === viewer.userId),
  }));
}

/** The confirm's words: what Apply sets, said plainly (Pass, the site Passed, Existing passes a machine). */
export function applyConfirmText(p: Pick<TemplateApplyPlan, "fills" | "passes" | "fails" | "nas" | "photos" | "existing" | "machines">): string {
  if (!p.machines.length) return "No machine here matches this template by model, so nothing would change.";
  if (!p.fills && !p.machines.some((m) => Object.keys(m.set).length)) {
    return "Nothing to fill: each matching machine's checks already have something on them, so nothing would change.";
  }
  const parts = [
    `Fills ${plural(p.fills, "empty check")} on ${plural(p.machines.length, "machine")} and copies ${plural(p.photos, "photo")}.`,
    p.passes
      ? `It sets checks to Pass (${p.passes}) and may mark the site Passed.`
      : p.nas
        ? "It sets no check to Pass, but its N/A checks may still mark the site Passed."
        : "It sets no check to Pass.",
    p.fails ? `It sets ${plural(p.fails, "check")} to Fail, which marks the site Failed.` : "",
    p.existing
      ? `It sets ${plural(p.existing, "machine")} to Existing: a machine set to Existing is passed automatically.`
      : "A machine set to Existing is passed automatically; this template sets none.",
    "Checks that already have a photo, a status or notes are left alone.",
  ];
  return parts.filter(Boolean).join(" ");
}

/** What Apply would fill on this install, for the confirm. Nothing is saved. */
export async function planTemplateApply(sql: Sql, data: { templateId: number; installId: number }): Promise<TemplateApplyPlan> {
  const tpl = await loadTemplate(sql, data.templateId);
  const install = await installRow(sql, data.installId);
  const targets = await machinesOf(sql, data.installId);
  const paired = pairTemplateMachines(
    tpl.units.map((u) => ({ catalogModel: u.model, equipmentName: u.name })),
    targets.map((t) => ({ catalogModel: t.catalog_model, equipmentName: t.equipment_name })),
  );
  const machines: TemplateApplyMachine[] = paired.pairs.map(({ template, target }) => {
    const tu = tpl.units[template];
    const t = targets[target];
    const fill = templateFillFor(
      { visitKind: tu.visit_kind, coreNeeded: tu.core_needed, note: tu.note, checks: tu.checks },
      { visitKind: t.visit_kind, alreadyInstalled: t.installed === true || String(t.installed) === "true", coreNeeded: t.core_needed, note: t.note, uses: unitChecks(t), checks: t.checks },
    );
    return {
      templateUnitId: tu.id,
      targetEquipmentId: t.equipment_id,
      targetName: t.equipment_name || t.catalog_model,
      templateName: tu.name || tu.model,
      fills: fill.fills.map((f) => ({ ...f, label: categoryLabel(f.category), photoCount: f.photos ? (tu.checks.find((c) => c.category === f.category)?.photoCount ?? 0) : 0 })),
      skipped: fill.skipped.map((s) => ({ ...s, label: categoryLabel(s.category) })),
      set: fill.set,
    };
  });
  const totals = {
    fills: machines.reduce((n, m) => n + m.fills.length, 0),
    passes: machines.reduce((n, m) => n + m.fills.filter((f) => f.status === "Pass").length, 0),
    fails: machines.reduce((n, m) => n + m.fills.filter((f) => f.status === "Fail").length, 0),
    nas: machines.reduce((n, m) => n + m.fills.filter((f) => f.status === "N/A").length, 0),
    photos: machines.reduce((n, m) => n + m.fills.reduce((k, f) => k + Math.min(f.photoCount, 12), 0), 0),
    existing: machines.filter((m) => m.set.visitKind === "existing").length,
  };
  return {
    templateId: tpl.id,
    templateName: tpl.name,
    installId: install.id,
    complete: install.complete,
    machines,
    unmatchedTarget: paired.unmatchedTarget.map((i) => ({ equipmentId: targets[i].equipment_id, name: targets[i].equipment_name || targets[i].catalog_model })),
    unmatchedTemplate: paired.unmatchedTemplate.map((i) => ({ name: tpl.units[i].name || tpl.units[i].model })),
    ...totals,
    confirm: applyConfirmText({ ...totals, machines }),
  };
}

/**
 * Apply a template: its machines fill the empty checks of the machines they pair with, as one step. A check that got
 * something since the preview keeps it (the saves check again). Installed installs: the owner's only.
 */
export async function applyTemplateToInstall(
  sql: Sql,
  data: { templateId: number; installId: number },
  who: TemplateWho,
  opts: { owner: boolean },
): Promise<InspectionView> {
  const install = await installRow(sql, data.installId);
  if (install.complete && !opts.owner) throw new Error(INSTALLED_KEPT);
  const plan = await planTemplateApply(sql, data);
  await oneStep(
    sql,
    async (tx) => {
      // The template can't be deleted mid-step, and two Applies on one install take turns (Fable review, 12/4).
      const [alive] = await tx.query<{ id: number }>("select id from preinspect_templates where id = $1 for share", [data.templateId]);
      if (!alive) throw new Error("That template is gone. Pick another one.");
      await tx.query("select 1 from install_inspection_units where install_id = $1 for update", [data.installId]);
      await tx.query("insert into install_inspections (install_id) values ($1) on conflict (install_id) do nothing", [data.installId]);
      const wrote = { checks: 0, passes: 0, photos: 0, existing: 0, fields: 0 };
      for (const m of plan.machines) {
        const args = [data.installId, m.targetEquipmentId];
        // Each field only where the install still has none.
        if (m.set.visitKind) {
          const r = await tx.query("update install_inspection_units set visit_kind = $3 where install_id = $1 and equipment_id = $2 and visit_kind is null returning 1", [
            ...args,
            m.set.visitKind,
          ]);
          if (r.length) {
            wrote.fields += 1;
            if (m.set.visitKind === "existing") wrote.existing += 1;
          }
        }
        if (m.set.coreNeeded) {
          const r = await tx.query(
            "update install_inspection_units set core_needed = $3 where install_id = $1 and equipment_id = $2 and coalesce(core_needed, '') not in ('yes', 'no') returning 1",
            [...args, m.set.coreNeeded],
          );
          wrote.fields += r.length;
        }
        if (m.set.note) {
          const r = await tx.query(
            "update install_inspection_units set note = $3 where install_id = $1 and equipment_id = $2 and coalesce(btrim(note), '') = '' returning 1",
            [...args, m.set.note],
          );
          wrote.fields += r.length;
        }
        for (const f of m.fills) {
          // The check takes the template's only if it's still empty as this saves: no photo, and no status or notes. The
          // save itself checks, so a tech's save landing meanwhile is never written over.
          if (f.status !== "Not inspected" || f.notes) {
            const claimed = await tx.query(
              `insert into install_inspection_items (install_id, equipment_id, category, status, notes)
               select $1, $2, $3, $4, $5
                where not exists (select 1 from install_inspection_photos p where p.install_id = $1 and p.equipment_id = $2 and p.category = $3)
               on conflict (install_id, equipment_id, category) do update set status = excluded.status, notes = excluded.notes, updated_at = now()
                where install_inspection_items.status = 'Not inspected' and coalesce(btrim(install_inspection_items.notes), '') = ''
               returning 1`,
              [...args, f.category, f.status, f.notes],
            );
            if (!claimed.length) continue;
          }
          let copied = 0;
          if (f.photos) {
            const rows = await tx.query(
              `insert into install_inspection_photos (install_id, equipment_id, category, caption, mime, data_url, uploaded_by)
               select $1, $2, p.category, p.caption, p.mime, p.data_url, $5
                 from preinspect_template_photos p
                where p.unit_id = $4 and p.category = $3
                  and not exists (select 1 from install_inspection_photos t where t.install_id = $1 and t.equipment_id = $2 and t.category = $3)
                order by p.sort, p.id
                limit 12
               returning 1`,
              [...args, f.category, m.templateUnitId, `${who.username} (template)`],
            );
            copied = rows.length;
          }
          if (f.status === "Not inspected" && !f.notes && !copied) continue;
          wrote.checks += 1;
          wrote.photos += copied;
          if (f.status === "Pass") wrote.passes += 1;
        }
      }
      if (wrote.checks || wrote.fields) {
        await tx.query("insert into activity (entity_type, entity_id, actor_name, action, detail) values ('install', $1, $2, 'updated', $3)", [
          data.installId,
          who.username,
          `Pre-inspection filled from template "${plan.templateName}": ${plural(wrote.checks, "check")} (${wrote.passes} Pass), ${plural(wrote.photos, "photo")}${
            wrote.existing ? `, ${plural(wrote.existing, "machine")} set to Existing` : ""
          }.`,
        ]);
      }
    },
    { actor: who.username, action: null },
  );
  const view = await readInspection(sql, data.installId);
  if (!view) throw new Error("Install not found");
  return view;
}

/** Delete a template: its creator or an Admin. Its own machines, checks and photos go with it; installs keep theirs. */
export async function deleteTemplate(sql: Sql, templateId: number, viewer: TemplateViewer): Promise<void> {
  const [t] = await sql.query<{ created_by: string | null }>("select created_by from preinspect_templates where id = $1", [templateId]);
  if (!t) throw new Error("That template is gone.");
  if (!viewer.admin && t.created_by !== viewer.userId) throw new Error("Only the person who saved it, or an Admin, can delete this template.");
  await sql.query("delete from preinspect_templates where id = $1", [templateId]);
}

// ── Server functions ───────────────────────────────────────────────────────────────────────────────────────────────

async function ready() {
  const { ensureSeeded } = await import("@/lib/ops/seed.server");
  await ensureSeeded();
  return getSql();
}

async function whoIs(sql: Sql, userId: string): Promise<TemplateWho & TemplateViewer> {
  const [row] = await sql.query<{ username: string | null; is_admin: boolean; desk_role: string | null }>(
    "select username, is_admin, desk_role from desk_accounts where user_id = $1",
    [userId],
  );
  return { userId, username: row?.username || "Teammate", admin: !!row && isAdminAccount(row) };
}

const installInput = z.object({ installId: z.number().int().positive() });
const saveInput = installInput.extend({ name: z.string().max(200) });
const applyInput = installInput.extend({ templateId: z.number().int().positive() });
const deleteInput = z.object({ templateId: z.number().int().positive() });

export const getPreinspectTemplates = createServerFn({ method: "GET" })
  .middleware([deskMiddleware])
  .handler(async ({ context }): Promise<PreinspectTemplate[]> => {
    const sql = await ready();
    return listPreinspectTemplates(sql, await whoIs(sql, context.userId));
  });

export const savePreinspectTemplate = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: z.infer<typeof saveInput>) => saveInput.parse(d))
  .handler(async ({ data, context }) => {
    const sql = await ready();
    return saveTemplateFromInstall(sql, data, await whoIs(sql, context.userId));
  });

export const previewPreinspectTemplate = createServerFn({ method: "GET" })
  .middleware([deskMiddleware])
  .validator((d: z.infer<typeof applyInput>) => applyInput.parse(d))
  .handler(async ({ data, context }): Promise<TemplateApplyPlan & { canApply: boolean }> => {
    const sql = await ready();
    const plan = await planTemplateApply(sql, data);
    return { ...plan, canApply: !plan.complete || (await canLockEquipment(sql, context.userId)) };
  });

export const applyPreinspectTemplate = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: z.infer<typeof applyInput>) => applyInput.parse(d))
  .handler(async ({ data, context }): Promise<InspectionView> => {
    const sql = await ready();
    return applyTemplateToInstall(sql, data, await whoIs(sql, context.userId), { owner: await canLockEquipment(sql, context.userId) });
  });

export const deletePreinspectTemplate = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: z.infer<typeof deleteInput>) => deleteInput.parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true }> => {
    const sql = await ready();
    await deleteTemplate(sql, data.templateId, await whoIs(sql, context.userId));
    return { ok: true };
  });
