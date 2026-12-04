// Pre-inspection templates (Grok through Chuy, approved by Jesus 12/4). A site pre-inspected once (install #200, Hilton)
// is saved as a template, then fills another install's pre-inspection: matching machines by model, empty checks only.
// Design: docs/superpowers/specs/2026-12-04-preinspect-templates-design.md. All data is made up.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

register(new URL("./ts-alias-hook.mjs", import.meta.url));
process.env.DATABASE_URL ||= "postgres://127.0.0.1/katzdesk-test-unused";

const P = await import("../src/lib/ops/pre-inspection.ts");
const T = await import("../src/lib/ops/preinspect-templates.ts");
const { readInspection } = await import("../src/lib/ops/inspection-api.ts");
const { pgliteSql } = await import("../src/lib/db.ts");

const LINEA = "La Marzocco Linea PB 2 Group";
const GRINDER = "Mahlkonig E65S Grinder";
const BREWER = "Fetco CBS-2152 Brewer";
const PHOTO = "data:image/jpeg;base64,/9j/zz-template-photo";

async function fresh() {
  const pg = new PGlite();
  const dir = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) await pg.exec(readFileSync(new URL(name, dir), "utf8"));
  await pg.query("insert into directory_equipment (name) values ($1), ($2), ($3)", [LINEA, GRINDER, BREWER]);
  await pg.query(
    `insert into desk_accounts (user_id, username, approved, is_admin, desk_role) values
       ('u_owner', 'chuy.zz', true, true, 'admin'), ('u_tech', 'tech.zz', true, false, 'service'),
       ('u_rep', 'rep.zz', true, false, 'sales'), ('u_admin', 'admin.zz', true, false, 'admin')`,
  );
  // The app's own client: Apply's one step is a real transaction here.
  const sql = pgliteSql(pg);
  const q = async (text, params) => (await pg.query(text, params)).rows;
  return { pg, sql, q };
}

/** An install with these machines, its pre-inspection units made the way a load makes them. */
async function install(db, customer, models, extra = {}) {
  const id = (
    await db.q(
      `insert into installs (customer, equipment, equip_status, machines, complete) values ($1, $2, 'Not Ready', $3, $4) returning id`,
      [customer, models.join(", "), JSON.stringify(models.map((m) => ({ equipment: m, serial: "", powerVoltage: "120v" }))), extra.complete ?? false],
    )
  )[0].id;
  const view = await readInspection(db.sql, id);
  return { id, units: view.machines.map((m) => ({ equipmentId: m.equipmentId, name: m.name })) };
}

async function check(db, installId, equipmentId, category, status, { notes = null, photos = 0 } = {}) {
  await db.q(`insert into install_inspections (install_id) values ($1) on conflict do nothing`, [installId]);
  await db.q(
    `insert into install_inspection_items (install_id, equipment_id, category, status, notes) values ($1, $2, $3, $4, $5)
     on conflict (install_id, equipment_id, category) do update set status = excluded.status, notes = excluded.notes`,
    [installId, equipmentId, category, status, notes],
  );
  for (let i = 0; i < photos; i++) {
    await db.q(
      `insert into install_inspection_photos (install_id, equipment_id, category, caption, mime, data_url, uploaded_by) values ($1, $2, $3, $4, 'image/jpeg', $5, 'tech.zz')`,
      [installId, equipmentId, category, `${category} ${i + 1}`, `${PHOTO}-${installId}-${equipmentId}-${category}-${i}`],
    );
  }
}

const me = (userId, username) => ({ userId, username });

/** The Hilton site, pre-inspected: a Linea all Pass (core hole Yes), a grinder Pass, a brewer Existing. */
async function hilton(db) {
  const h = await install(db, "ZZ Hilton Downtown", [LINEA, GRINDER, BREWER]);
  const [linea, grinder, brewer] = h.units;
  await check(db, h.id, linea.equipmentId, "power", "Pass", { notes: "208v single phase, 30A", photos: 2 });
  await check(db, h.id, linea.equipmentId, "water", "Pass", { photos: 1 });
  await check(db, h.id, linea.equipmentId, "drain", "Pass", { photos: 1 });
  await check(db, h.id, linea.equipmentId, "space", "Pass", { photos: 1 });
  await check(db, h.id, linea.equipmentId, "core", "Pass", { notes: "Cored left of the sink", photos: 1 });
  await db.q(`update install_inspection_units set core_needed = 'yes', note = 'Bar 2, by the window' where install_id = $1 and equipment_id = $2`, [h.id, linea.equipmentId]);
  await check(db, h.id, grinder.equipmentId, "power", "Pass", { photos: 1 });
  await check(db, h.id, grinder.equipmentId, "space", "N/A", { notes: "On the back bar" });
  await db.q(`update install_inspection_units set visit_kind = 'existing' where install_id = $1 and equipment_id = $2`, [h.id, brewer.equipmentId]);
  await db.q(`update install_inspections set inspector = 'Ryan Gloria', inspected_on = '2026-11-20', site_contact = 'Dana', notes = 'Loading dock in back', override_reason = 'ok' where install_id = $1`, [h.id]);
  return h;
}

// ── The pure rules (pre-inspection.ts) ─────────────────────────────────────────────────────────────────────────────

test("pairing: machines match by model, and two of one model pair in list order", () => {
  const tpl = [
    { catalogModel: LINEA, equipmentName: LINEA },
    { catalogModel: GRINDER, equipmentName: GRINDER },
    { catalogModel: LINEA, equipmentName: LINEA },
    { catalogModel: "Bunn ITCB-DV", equipmentName: "Bunn ITCB-DV" },
  ];
  const target = [
    { catalogModel: GRINDER, equipmentName: GRINDER },
    { catalogModel: LINEA, equipmentName: LINEA },
    { catalogModel: "", equipmentName: "la marzocco linea pb 2 group" },
    { catalogModel: BREWER, equipmentName: BREWER },
  ];
  const p = P.pairTemplateMachines(tpl, target);
  assert.deepEqual(p.pairs, [
    { template: 1, target: 0 },
    { template: 0, target: 1 },
    { template: 2, target: 2 },
  ]);
  assert.deepEqual(p.unmatchedTemplate, [3], "the ITCB has no machine here");
  assert.deepEqual(p.unmatchedTarget, [3], "the Fetco has no template machine");
});

test("fill: only empty checks, only checks the target uses, Pass or Fail only with its photos, Space Pass only with a core answer", () => {
  const empty = { category: "power", status: "Not inspected", notes: null, photoCount: 0 };
  assert.equal(P.isEmptyCheck(empty), true);
  assert.equal(P.isEmptyCheck(undefined), true);
  assert.equal(P.isEmptyCheck({ ...empty, photoCount: 1 }), false, "a photo");
  assert.equal(P.isEmptyCheck({ ...empty, status: "N/A" }), false, "a status");
  assert.equal(P.isEmptyCheck({ ...empty, notes: "Outlet behind the fridge" }), false, "notes someone typed");

  const fill = P.templateFillFor(
    {
      visitKind: null,
      coreNeeded: null,
      note: null,
      checks: [
        { category: "power", status: "Pass", notes: "30A", photoCount: 2 },
        { category: "water", status: "Pass", notes: null, photoCount: 0 },
        { category: "ethernet", status: "Pass", notes: null, photoCount: 1 },
        { category: "space", status: "Pass", notes: null, photoCount: 1 },
        { category: "drain", status: "Fail", notes: "No floor drain", photoCount: 1 },
      ],
    },
    {
      visitKind: null,
      coreNeeded: null,
      note: null,
      uses: ["power", "water", "drain", "space"],
      checks: [{ category: "drain", status: "Not inspected", notes: null, photoCount: 1 }],
    },
  );
  assert.deepEqual(
    fill.fills.map((f) => [f.category, f.status, f.notes, f.photos]),
    [
      ["power", "Pass", "30A", true],
      ["space", "Not inspected", null, true],
    ],
    "water: Pass with no photo and nothing else to copy; space: its photo, but no Pass without a core-hole answer",
  );
  assert.deepEqual(
    fill.skipped.map((s) => [s.category, s.why]),
    [
      ["water", "no photo for Pass"],
      ["ethernet", "not used by this model"],
      ["drain", "has its own"],
    ],
  );
});

test("fill: unit fields only when the target has none, the core-hole check only on Yes, Replace counts as Existing", () => {
  const tpl = {
    visitKind: "replace",
    coreNeeded: "yes",
    note: "Bar 2",
    checks: [
      { category: "space", status: "Pass", notes: null, photoCount: 1 },
      { category: "core", status: "Pass", notes: "Cored", photoCount: 1 },
    ],
  };
  const open = P.templateFillFor(tpl, { visitKind: null, coreNeeded: null, note: "  ", uses: ["power", "space"], checks: [] });
  assert.deepEqual(open.set, { visitKind: "existing", coreNeeded: "yes", note: "Bar 2" });
  // Set to Existing, it's passed already: its checks stay hidden and empty (fix 5, 12/4).
  assert.deepEqual(open.fills, []);
  assert.deepEqual(open.skipped.map((s) => [s.category, s.why]), [["space", "existing equipment: passed already"], ["core", "existing equipment: passed already"]]);
  const chosen = P.templateFillFor(tpl, { visitKind: "new", coreNeeded: "no", note: "Keep", uses: ["power", "space"], checks: [] });
  assert.deepEqual(chosen.set, {}, "someone's own choice stays");
  assert.deepEqual(chosen.fills.map((f) => [f.category, f.status]), [["space", "Pass"]]);
  assert.deepEqual(chosen.skipped.map((s) => [s.category, s.why]), [["core", "no core hole here"]]);
});

// ── Saving, applying and deleting (preinspect-templates.ts) ──────────────────────────────────────────────────────────

test("Save as template keeps each machine's model, visit kind, core answer, note, checks and photos, and nothing of the visit", async () => {
  const db = await fresh();
  const h = await hilton(db);
  const t = await T.saveTemplateFromInstall(db.sql, { installId: h.id, name: "Hilton bar 2" }, me("u_tech", "tech.zz"));
  const [row] = await db.q("select name, created_by, created_by_name, source_install_id from preinspect_templates where id = $1", [t.id]);
  assert.deepEqual(row, { name: "Hilton bar 2", created_by: "u_tech", created_by_name: "tech.zz", source_install_id: h.id });
  const cols = (await db.q("select column_name from information_schema.columns where table_name like 'preinspect_template%'")).map((r) => r.column_name);
  for (const left of ["inspector", "inspected_on", "site_contact", "override_reason", "serial"]) assert.ok(!cols.includes(left), `${left} is left out`);
  const units = await db.q("select sort, model, name, visit_kind, core_needed, note from preinspect_template_units where template_id = $1 order by sort", [t.id]);
  assert.deepEqual(
    units.map((u) => [u.model, u.visit_kind, u.core_needed, u.note]),
    [
      [LINEA, null, "yes", "Bar 2, by the window"],
      [GRINDER, null, null, null],
      [BREWER, "existing", null, null],
    ],
  );
  const items = await db.q(
    `select u.model, i.category, i.status, i.notes from preinspect_template_items i join preinspect_template_units u on u.id = i.unit_id
      where u.template_id = $1 order by u.sort, i.category`,
    [t.id],
  );
  assert.equal(items.length, 7);
  assert.ok(items.some((i) => i.category === "space" && i.status === "N/A" && i.notes === "On the back bar"));
  const photos = await db.q(`select p.data_url from preinspect_template_photos p join preinspect_template_units u on u.id = p.unit_id where u.template_id = $1`, [t.id]);
  assert.equal(photos.length, 7);
  // Byte-copied: the install's photos can go and the template keeps its own.
  await db.q("delete from install_inspection_photos where install_id = $1", [h.id]);
  const kept = await db.q(`select count(*)::int as n from preinspect_template_photos p join preinspect_template_units u on u.id = p.unit_id where u.template_id = $1`, [t.id]);
  assert.equal(kept[0].n, 7);
  await assert.rejects(T.saveTemplateFromInstall(db.sql, { installId: h.id, name: " hilton BAR 2 " }, me("u_rep", "rep.zz")), /A template named "Hilton bar 2" already exists/);
  await db.pg.close();
});

test("Apply fills a new site's empty checks by model, copies Pass and photos, sets Existing, and leaves the rest alone", async () => {
  const db = await fresh();
  const h = await hilton(db);
  const t = await T.saveTemplateFromInstall(db.sql, { installId: h.id, name: "Hilton bar 2" }, me("u_tech", "tech.zz"));
  // The test card: a grinder, a Linea whose Power was already shot, a Linea with nothing, and a brewer.
  const card = await install(db, "ZZ Test Card Cafe", [GRINDER, LINEA, LINEA, BREWER]);
  const [g, l1, l2, b] = card.units;
  await check(db, card.id, l1.equipmentId, "power", "Fail", { notes: "Only 120v here", photos: 1 });

  const plan = await T.planTemplateApply(db.sql, { templateId: t.id, installId: card.id });
  assert.deepEqual(
    plan.machines.map((m) => [m.targetEquipmentId, m.templateName]),
    [
      [g.equipmentId, GRINDER],
      [l1.equipmentId, LINEA],
      [b.equipmentId, BREWER],
    ],
  );
  assert.deepEqual(plan.unmatchedTarget.map((u) => u.equipmentId), [l2.equipmentId], "the second Linea: the template has one");
  assert.deepEqual(plan.unmatchedTemplate, []);
  assert.equal(plan.existing, 1, "the brewer is set to Existing");
  assert.ok(plan.passes >= 5);
  assert.match(plan.confirm, /sets checks to Pass/);
  assert.match(plan.confirm, /may mark the site Passed/);
  assert.match(plan.confirm, /Existing is passed automatically/);

  const after = await T.applyTemplateToInstall(db.sql, { templateId: t.id, installId: card.id }, me("u_rep", "rep.zz"), { owner: false });
  const by = Object.fromEntries(after.machines.map((m) => [m.equipmentId, m]));
  const status = (m, cat) => m.items.find((i) => i.category === cat)?.status ?? (cat === "core" ? m.core.status : undefined);
  assert.equal(status(by[l1.equipmentId], "power"), "Fail", "a check with its own photo and status is left alone");
  assert.equal(by[l1.equipmentId].items.find((i) => i.category === "power").notes, "Only 120v here");
  assert.deepEqual(["water", "drain", "space"].map((c) => status(by[l1.equipmentId], c)), ["Pass", "Pass", "Pass"]);
  assert.equal(by[l1.equipmentId].coreNeeded, "yes");
  assert.equal(by[l1.equipmentId].core.status, "Pass");
  assert.equal(by[l1.equipmentId].note, "Bar 2, by the window");
  assert.equal(by[l2.equipmentId].overall, "Not started", "the unmatched Linea is untouched");
  assert.equal(by[g.equipmentId].overall, "Passed");
  assert.equal(by[b.equipmentId].preInspected, true, "Existing: passed automatically");
  // Photos are the template's bytes, in rows of this install's own.
  const photos = await db.q("select category, data_url from install_inspection_photos where install_id = $1 and equipment_id = $2 order by category, id", [card.id, l1.equipmentId]);
  assert.deepEqual(photos.map((p) => p.category), ["core", "drain", "power", "space", "water"], "power keeps its own one photo; the others got the template's");
  assert.match(photos.find((p) => p.category === "water").data_url, /^data:image\/jpeg;base64,\/9j\/zz-template-photo-/);
  // Deleting the template leaves the install's copies.
  await T.deleteTemplate(db.sql, t.id, { userId: "u_tech", admin: false });
  assert.equal((await db.q("select count(*)::int as n from install_inspection_photos where install_id = $1", [card.id]))[0].n, 6, "the Linea's own Power photo, 4 from the template, and the grinder's 1");
  assert.equal((await db.q("select count(*)::int as n from preinspect_template_photos"))[0].n, 0, "the template's own rows go with it");
  await db.pg.close();
});

test("Apply on a site that's all empty and all matched can mark the site Passed; nothing of the visit is copied", async () => {
  const db = await fresh();
  const h = await hilton(db);
  const t = await T.saveTemplateFromInstall(db.sql, { installId: h.id, name: "Hilton" }, me("u_tech", "tech.zz"));
  const card = await install(db, "ZZ Twin Hilton", [LINEA, GRINDER, BREWER]);
  const after = await T.applyTemplateToInstall(db.sql, { templateId: t.id, installId: card.id }, me("u_tech", "tech.zz"), { owner: false });
  assert.equal(after.overall, "Passed");
  assert.deepEqual([after.inspector, after.inspectedOn, after.siteContact, after.notes, after.overrideReason], [null, null, null, null, null]);
  const again = await T.planTemplateApply(db.sql, { templateId: t.id, installId: card.id });
  assert.equal(again.fills, 0, "applied twice: nothing left to fill");
  assert.equal(again.confirm, "Nothing to fill: each matching machine's checks already have something on them, so nothing would change.");
  const other = await install(db, "ZZ Other Models Cafe", ["Bunn ITCB-DV"]);
  const none = await T.planTemplateApply(db.sql, { templateId: t.id, installId: other.id });
  assert.equal(none.confirm, "No machine here matches this template by model, so nothing would change.");
  await db.pg.close();
});

test("Permissions: apply on a completed install is the owner's; a template is deleted by its creator or an Admin", async () => {
  const db = await fresh();
  const h = await hilton(db);
  const t = await T.saveTemplateFromInstall(db.sql, { installId: h.id, name: "Hilton" }, me("u_tech", "tech.zz"));
  const done = await install(db, "ZZ Done Cafe", [GRINDER], { complete: true });
  await assert.rejects(
    T.applyTemplateToInstall(db.sql, { templateId: t.id, installId: done.id }, me("u_tech", "tech.zz"), { owner: false }),
    /marked installed.*only the owner/i,
  );
  const owned = await T.applyTemplateToInstall(db.sql, { templateId: t.id, installId: done.id }, me("u_owner", "chuy.zz"), { owner: true });
  assert.equal(owned.machines[0].overall, "Passed");
  await assert.rejects(T.deleteTemplate(db.sql, t.id, { userId: "u_rep", admin: false }), /Only the person who saved it, or an Admin/);
  await T.deleteTemplate(db.sql, t.id, { userId: "u_admin", admin: true });
  assert.equal((await db.q("select count(*)::int as n from preinspect_templates"))[0].n, 0);
  const t2 = await T.saveTemplateFromInstall(db.sql, { installId: h.id, name: "Hilton again" }, me("u_rep", "rep.zz"));
  const list = await T.listPreinspectTemplates(db.sql, { userId: "u_rep", admin: false });
  assert.deepEqual(
    list.map((x) => [x.name, x.machines.length, x.photoCount, x.canDelete]),
    [["Hilton again", 3, 7, true]],
  );
  assert.equal((await T.listPreinspectTemplates(db.sql, { userId: "u_tech", admin: false }))[0].canDelete, false);
  await T.deleteTemplate(db.sql, t2.id, { userId: "u_rep", admin: false });
  await db.pg.close();
});

test("Save needs a name and a machine; apply needs a template and an install that exist", async () => {
  const db = await fresh();
  const empty = await install(db, "ZZ Empty Cafe", []);
  await assert.rejects(T.saveTemplateFromInstall(db.sql, { installId: empty.id, name: "x" }, me("u_tech", "tech.zz")), /no machines to save/);
  const h = await hilton(db);
  await assert.rejects(T.saveTemplateFromInstall(db.sql, { installId: h.id, name: "   " }, me("u_tech", "tech.zz")), /Name the template/);
  await assert.rejects(T.planTemplateApply(db.sql, { templateId: 999, installId: h.id }), /That template is gone/);
  await db.pg.close();
});

// ── Fable review fixes (12/4) ──────────────────────────────────────────────────────────────────────────────────────

test("fix 1: a template never turns a machine the desk reads as Existing into New, and New is never copied", () => {
  const tpl = { visitKind: "new", coreNeeded: null, note: null, checks: [] };
  const derivedExisting = P.templateFillFor(tpl, { visitKind: null, alreadyInstalled: true, coreNeeded: null, note: null, uses: ["power", "space"], checks: [] });
  assert.deepEqual(derivedExisting.set, {}, "an account unit with a serial and an install date stays Existing");
  const fresh = P.templateFillFor(tpl, { visitKind: null, alreadyInstalled: false, coreNeeded: null, note: null, uses: ["power", "space"], checks: [] });
  assert.deepEqual(fresh.set, {}, "New is the default: nothing to set");
  const ex = { visitKind: "existing", coreNeeded: null, note: null, checks: [] };
  assert.deepEqual(P.templateFillFor(ex, { visitKind: null, alreadyInstalled: true, coreNeeded: null, note: null, uses: ["power"], checks: [] }).set, {}, "already Existing: nothing to set");
  assert.deepEqual(P.templateFillFor(ex, { visitKind: null, alreadyInstalled: false, coreNeeded: null, note: null, uses: ["power"], checks: [] }).set, { visitKind: "existing" });
});

test("fix 1 (server): a derived-Existing machine keeps its Passed site after a template that chose New", async () => {
  const db = await fresh();
  const src = await install(db, "ZZ Source Cafe", [GRINDER]);
  await db.q("update install_inspection_units set visit_kind = 'new' where install_id = $1", [src.id]);
  const t = await T.saveTemplateFromInstall(db.sql, { installId: src.id, name: "New grinder" }, me("u_tech", "tech.zz"));
  const card = await install(db, "ZZ Existing Cafe", [GRINDER]);
  await db.q("update account_equipment set install_date = '2025-01-10', serial = 'GR-7788', serial_key = 'GR7788' where id = $1", [card.units[0].equipmentId]);
  const before = await readInspection(db.sql, card.id);
  assert.equal(before.overall, "Passed", "the desk reads it as Existing");
  const plan = await T.planTemplateApply(db.sql, { templateId: t.id, installId: card.id });
  assert.deepEqual(plan.machines[0].set, {});
  await db.pg.close();
});

test("fix 2: Fail is said in the confirm, and N/A that may pass the site is too", () => {
  const m = (fills) => ({ fills, set: {} });
  const fail = T.applyConfirmText({ fills: 1, passes: 0, fails: 1, nas: 0, photos: 1, existing: 0, machines: [m([{ status: "Fail" }])] });
  assert.match(fail, /It sets 1 check to Fail, which marks the site Failed\./);
  assert.match(fail, /It sets no check to Pass\./);
  const na = T.applyConfirmText({ fills: 1, passes: 0, fails: 0, nas: 1, photos: 0, existing: 0, machines: [m([{ status: "N/A" }])] });
  assert.match(na, /It sets no check to Pass, but its N\/A checks may still mark the site Passed\./);
});

test("fix 3: Apply writes nothing over a check that got something inside its step, and the history counts what it wrote", async () => {
  const db = await fresh();
  const h = await hilton(db);
  const t = await T.saveTemplateFromInstall(db.sql, { installId: h.id, name: "Hilton" }, me("u_tech", "tech.zz"));
  const card = await install(db, "ZZ Race Cafe", [GRINDER]);
  const g = card.units[0].equipmentId;
  // Someone saves Power = Fail while Apply runs: the moment Apply opens its step.
  await db.pg.exec(`
    create function zz_race() returns trigger language plpgsql as $$
    begin
      insert into install_inspection_items (install_id, equipment_id, category, status, notes)
      values (new.install_id, ${g}, 'power', 'Fail', 'Breaker trips') on conflict do nothing;
      return new;
    end $$;
    create trigger zz_race after insert on install_inspections for each row execute function zz_race();`);
  const after = await T.applyTemplateToInstall(db.sql, { templateId: t.id, installId: card.id }, me("u_tech", "tech.zz"), { owner: false });
  const power = after.machines[0].items.find((i) => i.category === "power");
  assert.deepEqual([power.status, power.notes, power.photos.length], ["Fail", "Breaker trips", 0], "the tech's save stands; no template photos beside it");
  const log = (await db.q("select detail from activity where entity_type = 'install' and entity_id = $1", [card.id]))[0].detail;
  assert.match(log, /1 check \(0 Pass\), 0 photos/, "only the Space N/A was written");
  await db.pg.close();
});

test("fix 3: Apply is one step: a failure part way leaves the install as it was", async () => {
  const db = await fresh();
  const h = await hilton(db);
  const t = await T.saveTemplateFromInstall(db.sql, { installId: h.id, name: "Hilton" }, me("u_tech", "tech.zz"));
  const card = await install(db, "ZZ Rollback Cafe", [LINEA, GRINDER]);
  await db.pg.exec(`
    create function zz_boom() returns trigger language plpgsql as $$ begin raise exception 'zz photo store down'; end $$;
    create trigger zz_boom before insert on install_inspection_photos for each row execute function zz_boom();`);
  await assert.rejects(T.applyTemplateToInstall(db.sql, { templateId: t.id, installId: card.id }, me("u_tech", "tech.zz"), { owner: false }), /zz photo store down/);
  assert.equal((await db.q("select count(*)::int as n from install_inspection_items where install_id = $1", [card.id]))[0].n, 0);
  assert.equal((await db.q("select count(*)::int as n from install_inspection_units where install_id = $1 and core_needed is not null", [card.id]))[0].n, 0);
  await db.pg.close();
});

test("fix 5: a machine that's Existing here gets no checks: the form hides them and it's passed already", () => {
  const fill = P.templateFillFor(
    { visitKind: null, coreNeeded: null, note: null, checks: [{ category: "power", status: "Pass", notes: null, photoCount: 1 }] },
    { visitKind: "existing", alreadyInstalled: false, coreNeeded: null, note: null, uses: ["power", "space"], checks: [] },
  );
  assert.deepEqual(fill.fills, []);
  assert.deepEqual(fill.skipped.map((s) => [s.category, s.why]), [["power", "existing equipment: passed already"]]);
});

test("fix 6: Save keeps the core-hole check only when that machine's answer is Yes", async () => {
  const db = await fresh();
  const src = await install(db, "ZZ Core Cafe", [LINEA]);
  const u = src.units[0].equipmentId;
  await check(db, src.id, u, "core", "Pass", { photos: 1 });
  await db.q("update install_inspection_units set core_needed = 'no' where install_id = $1", [src.id]);
  const t = await T.saveTemplateFromInstall(db.sql, { installId: src.id, name: "No core" }, me("u_tech", "tech.zz"));
  const kept = await db.q(
    `select (select count(*)::int from preinspect_template_items i join preinspect_template_units x on x.id = i.unit_id where x.template_id = $1 and i.category = 'core') as items,
            (select count(*)::int from preinspect_template_photos p join preinspect_template_units x on x.id = p.unit_id where x.template_id = $1 and p.category = 'core') as photos`,
    [t.id],
  );
  assert.deepEqual(kept[0], { items: 0, photos: 0 });
  await db.pg.close();
});

test("fix 7: an exact catalog model pairs before a looser name match", () => {
  const tpl = [
    { catalogModel: GRINDER, equipmentName: LINEA },
    { catalogModel: LINEA, equipmentName: LINEA },
  ];
  const p = P.pairTemplateMachines(tpl, [{ catalogModel: LINEA, equipmentName: "Linea at the bar" }]);
  assert.deepEqual(p.pairs, [{ template: 1, target: 0 }]);
});

test("the 12-photo limit holds on Apply, and a template saved by no one is an Admin's to delete", async () => {
  const db = await fresh();
  const src = await install(db, "ZZ Many Photos", [GRINDER]);
  await check(db, src.id, src.units[0].equipmentId, "power", "Pass", { photos: 13 });
  const t = await T.saveTemplateFromInstall(db.sql, { installId: src.id, name: "Thirteen" }, me("u_tech", "tech.zz"));
  const card = await install(db, "ZZ Twelve Cafe", [GRINDER]);
  await T.applyTemplateToInstall(db.sql, { templateId: t.id, installId: card.id }, me("u_tech", "tech.zz"), { owner: false });
  assert.equal((await db.q("select count(*)::int as n from install_inspection_photos where install_id = $1", [card.id]))[0].n, 12);
  await db.q("update preinspect_templates set created_by = null where id = $1", [t.id]);
  await assert.rejects(T.deleteTemplate(db.sql, t.id, { userId: "u_tech", admin: false }), /Only the person who saved it, or an Admin/);
  await T.deleteTemplate(db.sql, t.id, { userId: "u_admin", admin: true });
  await db.pg.close();
});

test("Space held back from Pass says why in the preview", () => {
  const fill = P.templateFillFor(
    { visitKind: null, coreNeeded: null, note: null, checks: [{ category: "space", status: "Pass", notes: null, photoCount: 1 }] },
    { visitKind: null, alreadyInstalled: false, coreNeeded: null, note: null, uses: ["power", "space"], checks: [] },
  );
  assert.deepEqual(fill.fills.map((f) => [f.category, f.status, f.held]), [["space", "Not inspected", "no core-hole answer for Pass"]]);
});
