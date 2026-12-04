/** Site check before an install. One record per install. */

import { normalizeName } from "./norm.ts";
import { sameCatalogModel, sameUnitModel } from "./account-equip.ts";
import { isEspresso, isGrinder } from "./spec-defaults.ts";
import { isEversysMachine } from "./eversys.ts";

export const INSPECTION_CATEGORIES = [
  {
    key: "power",
    label: "Power",
    pass: "Correct voltage/phase/outlet present and reachable for the equipment",
  },
  {
    key: "water",
    label: "Water",
    pass: "Dedicated supply, shutoff, and line ready for the spec",
  },
  {
    key: "drain",
    label: "Drain",
    pass: "Gravity drain or pump plan, correct location",
  },
  {
    key: "ethernet",
    label: "Ethernet",
    pass: "Drop/port present if the machine needs telemetry/network",
  },
  {
    key: "space",
    label: "Space",
    pass: "Clearance, counter depth/height, access for the listed equipment",
  },
] as const;

export type InspectionCategory = (typeof INSPECTION_CATEGORIES)[number]["key"];

/** What kind of unit this is, for which site checks it gets. */
export type UnitType = "grinder" | "brewer" | "espresso" | "other";

// Brewers and tea brewers by maker or model name, when nothing else says otherwise.
const BREWER_NAMES = /\bfetco\b|\bbravilor\b|\bsego\b|\bsn\s*:?\s*(itcb|axap|itb|cwtf|icb)|\bcurtis\b|\bbrew(er|ers|ing)?\b|\btea\b|\burn\b|\baxiom\b|\bitcb\b|\bitb\b|\bicb\b|\bcwtf?\b|\bcbs\b|\bxts\b|\btb[36]q?\b|\binfusion\b|\bnitron\b|\bthermofresh\b|\bsoft\s*heat\b|\bsh\s*dbc\b|\bcrtf\b|\bvpr\b|\bvp17\b/i;

/**
 * Grinder (G9, Mazzer, Mahlkonig…), brewer (Fetco, Bunn Axiom, ITCB, TB3…), espresso (La Marzocco, Rancilio,
 * Eversys…), or other. Read from the model name on the account; grinder is checked first so a Bunn G9 is a grinder.
 */
// Espresso models written without the maker: Linea, Strada, GS3, Classe 9, LM…; Eversys e4 / e4s without the apostrophe.
const ESPRESSO_MODELS = /\blinea\b|\bstrada\b|\bgs3\b|\bclasse\s*\d|\blm\b|\bappia\b|\baurelia\b|\bmirage\b|\bkb90\b/i;
const EVERSYS_SHORT = /\be[2468][ms]?\b/i;
// Grinders on the equipment list whose names do not say "grinder": Mythos, and the Bunn G1 / G2 / G3 HD.
const GRINDER_MODELS = /\bmythos\b|\bbunn\s+g[1-3]\b/i;

export function unitType(name: string | null | undefined): UnitType {
  const model = (name ?? "").trim();
  if (!model) return "other";
  if (isGrinder({ model }) || GRINDER_MODELS.test(model)) return "grinder";
  if (isEversysMachine(model) || EVERSYS_SHORT.test(model) || isEspresso({ model }) || ESPRESSO_MODELS.test(model)) return "espresso";
  if (BREWER_NAMES.test(model)) return "brewer";
  return "other";
}

/** Ethernet is only for Eversys. */
export const needsEthernet = (name: string | null | undefined) =>
  unitType(name) === "espresso" && (isEversysMachine(name) || EVERSYS_SHORT.test(name ?? "") || /\beversys\b/i.test(name ?? ""));

/**
 * The site checks this model uses, in form order. Grinder: Power and Space. Brewer: Power, Water and Space.
 * Espresso: Power, Water, Drain and Space, plus Ethernet on Eversys only. Anything else: Power and Space.
 */
export function unitCategories(name: string | null | undefined): InspectionCategory[] {
  const type = unitType(name);
  const keys: InspectionCategory[] =
    type === "espresso" ? ["power", "water", "drain", "space"] : type === "brewer" ? ["power", "water", "space"] : ["power", "space"];
  if (needsEthernet(name)) keys.splice(keys.indexOf("space"), 0, "ethernet");
  return keys;
}

const ALL_KEYS = INSPECTION_CATEGORIES.map((c) => c.key) as InspectionCategory[];
const keysFor = (cats?: readonly string[] | null) => (cats && cats.length ? ALL_KEYS.filter((k) => cats.includes(k)) : ALL_KEYS);

/** Not one of the five lines. Counted only when this machine answered Yes. */
export const CORE_HOLE_CATEGORY = "core" as const;
export const CORE_HOLE_LABEL = "Counter core / utility pass-through";
export const CORE_HOLE_QUESTION =
  "Does the customer need a hole cored in the counter to pass utility lines through?";

export type CoreHoleAnswer = "yes" | "no";

export const INSPECTION_ITEM_STATUSES = ["Not inspected", "Pass", "Fail", "N/A"] as const;
export type InspectionItemStatus = (typeof INSPECTION_ITEM_STATUSES)[number];

export const INSPECTION_OVERALLS = ["Not started", "In progress", "Failed", "Passed"] as const;
export type InspectionOverall = (typeof INSPECTION_OVERALLS)[number];

export type InspectionSummary = {
  overall: InspectionOverall;
  failedItems: string[];
  photoCount: number;
  overrideReason: string | null;
  machineCount: number;
  passedCount: number;
};

export type InspectionItemInput = {
  category: string;
  status: string;
};

export function isInspectionCategory(v: string | null | undefined): v is InspectionCategory {
  return INSPECTION_CATEGORIES.some((c) => c.key === v);
}

export function isCoreHoleAnswer(v: string | null | undefined): v is CoreHoleAnswer {
  return v === "yes" || v === "no";
}

/** The five site lines, plus the core-hole line when that machine needs one. */
export function isSavableCategory(v: string | null | undefined): v is InspectionCategory | typeof CORE_HOLE_CATEGORY {
  return isInspectionCategory(v) || v === CORE_HOLE_CATEGORY;
}

export function isInspectionItemStatus(v: string | null | undefined): v is InspectionItemStatus {
  return (INSPECTION_ITEM_STATUSES as readonly string[]).includes(v ?? "");
}

export function categoryLabel(key: string): string {
  if (key === CORE_HOLE_CATEGORY) return CORE_HOLE_LABEL;
  return INSPECTION_CATEGORIES.find((c) => c.key === key)?.label ?? key;
}

export function emptyInspection(): InspectionSummary {
  return {
    overall: "Not started",
    failedItems: [],
    photoCount: 0,
    overrideReason: null,
    machineCount: 0,
    passedCount: 0,
  };
}

export function failedItemLabels(items: InspectionItemInput[], coreNeeded?: string | null, cats?: readonly string[] | null): string[] {
  const used = keysFor(cats);
  const labels: string[] = INSPECTION_CATEGORIES.filter((c) => used.includes(c.key)).filter((c) =>
    items.some((i) => i.category === c.key && i.status === "Fail"),
  ).map((c) => c.label);
  if (coreNeeded === "yes" && items.some((i) => i.category === CORE_HOLE_CATEGORY && i.status === "Fail")) {
    labels.push(CORE_HOLE_LABEL);
  }
  return labels;
}

/**
 * Not started / in progress / failed / passed. Fail wins. Pass or N/A on every counted line passes.
 * Only the checks this model uses count (cats); a hidden check is never waited on. No cats: all five.
 */
export function inspectionOverall(items: InspectionItemInput[], coreNeeded?: string | null, cats?: readonly string[] | null): InspectionOverall {
  const statuses = keysFor(cats).map((key) => {
    const hit = items.find((i) => i.category === key);
    return hit?.status ?? "Not inspected";
  });
  if (coreNeeded === "yes") {
    const hit = items.find((i) => i.category === CORE_HOLE_CATEGORY);
    statuses.push(hit?.status ?? "Not inspected");
  }
  if (statuses.every((s) => s === "Not inspected")) return "Not started";
  if (statuses.some((s) => s === "Fail")) return "Failed";
  if (statuses.every((s) => s === "Pass" || s === "N/A")) return "Passed";
  return "In progress";
}

export function summarizeInspection(
  items: InspectionItemInput[],
  photoCount: number,
  overrideReason: string | null | undefined,
  coreNeeded?: string | null,
  preInspected?: boolean,
  cats?: readonly string[] | null,
): InspectionSummary {
  // Existing equipment on the account is already pre-inspected: nothing to re-shoot, nothing can fail.
  const overall = preInspected ? "Passed" : inspectionOverall(items, coreNeeded, cats);
  return {
    overall,
    failedItems: preInspected ? [] : failedItemLabels(items, coreNeeded, cats),
    photoCount,
    overrideReason: (overrideReason ?? "").trim() || null,
    machineCount: 1,
    passedCount: overall === "Passed" ? 1 : 0,
  };
}

/** Site rollup. Passed only when every machine is Passed. Any Fail fails the site. */
export function rollupSite(
  machines: { items: InspectionItemInput[]; photoCount: number; coreNeeded?: string | null; preInspected?: boolean; categories?: readonly string[] | null }[],
  overrideReason: string | null | undefined,
): InspectionSummary {
  if (!machines.length) return { ...emptyInspection(), overrideReason: (overrideReason ?? "").trim() || null };
  const each = machines.map((m) => summarizeInspection(m.items, m.photoCount, null, m.coreNeeded, m.preInspected, m.categories));
  const failedLabels = [...INSPECTION_CATEGORIES.map((c) => c.label), CORE_HOLE_LABEL];
  const failedItems = failedLabels.filter((label) => each.some((m) => m.failedItems.includes(label)));
  let overall: InspectionOverall = "In progress";
  if (each.some((m) => m.overall === "Failed")) overall = "Failed";
  else if (each.every((m) => m.overall === "Passed")) overall = "Passed";
  else if (each.every((m) => m.overall === "Not started")) overall = "Not started";
  return {
    overall,
    failedItems,
    photoCount: each.reduce((n, m) => n + m.photoCount, 0),
    overrideReason: (overrideReason ?? "").trim() || null,
    machineCount: each.length,
    passedCount: each.filter((m) => m.overall === "Passed").length,
  };
}

/**
 * Hide the question when Space is N/A, unless Yes or No is already stored.
 * A local status that is not N/A (for example Pass, not saved yet) still shows it.
 */
export function showCoreHoleQuestion(spaceStatus: string | null | undefined, coreNeeded?: string | null): boolean {
  if (isCoreHoleAnswer(coreNeeded)) return true;
  return (spaceStatus ?? "Not inspected") !== "N/A";
}

export function categoryHint(
  category: string,
  unit: { model?: string | null; electrical?: string | null },
): string {
  const model = (unit.model ?? "").trim();
  const electrical = (unit.electrical ?? "").trim();
  if (category === CORE_HOLE_CATEGORY) {
    const base = "Hole through the counter so utility lines can pass";
    return model ? `${base}. For ${model}.` : base;
  }
  const base = INSPECTION_CATEGORIES.find((c) => c.key === category)?.pass ?? "";
  if (category === "power" && electrical) return `${base}. This unit calls for ${electrical}.`;
  if (category === "power" && model) return `${base}. Check the nameplate on ${model}.`;
  if (model) return `${base}. For ${model}.`;
  return base;
}

/** Pass and Fail need a photo. Notes are optional on every status, N/A included. */
export function itemSaveError(input: {
  status: string;
  notes?: string | null;
  photoCount: number;
}): string | null {
  if (!isInspectionItemStatus(input.status)) return "Pick a status.";
  if ((input.status === "Pass" || input.status === "Fail") && input.photoCount < 1) {
    return "Add at least one photo before Pass or Fail.";
  }
  return null;
}

/** Space cannot be saved as Pass until this machine has a Yes or No. */
export function spacePassError(input: {
  status: string;
  notes?: string | null;
  photoCount: number;
  coreNeeded?: string | null;
}): string | null {
  const base = itemSaveError(input);
  if (base) return base;
  if (input.status === "Pass" && !isCoreHoleAnswer(input.coreNeeded)) {
    return "Answer Yes or No on the core hole before Space can pass.";
  }
  return null;
}

export type VisitKind = "new" | "replace" | "existing";
export const isVisitKind = (v: unknown): v is VisitKind => v === "new" || v === "replace" || v === "existing";

/**
 * What a unit on a visit is. Someone's own choice always wins. With no choice made, a unit that already has an
 * install date on the account is existing equipment; anything else is a new install.
 */
export function unitKind(chosen: string | null | undefined, alreadyInstalled: boolean): VisitKind {
  // Replacing existing equipment and existing equipment are one choice now: both are Pre-Inspected.
  if (chosen === "replace") return "existing";
  if (isVisitKind(chosen)) return chosen;
  return alreadyInstalled ? "existing" : "new";
}

/** Existing equipment is already pre-inspected: no Power, Water, Drain, Ethernet or Space to re-shoot. */
export const isPreInspected = (kind: VisitKind | null | undefined) => kind === "existing";

/**
 * A new install gets the full one-machine form. A unit replacing existing equipment is asked first whether
 * the site requirements are the same: same → the existing results are copied and the form opens filled in
 * (any one item can still be changed); different → the normal form.
 */
export function showChecklist(kind: VisitKind | null | undefined, reqsSame: boolean | null | undefined): boolean {
  if (kind === "existing") return false;
  return kind !== "replace" || reqsSame != null;
}

export function canMarkInstalled(
  summary: Pick<InspectionSummary, "overall" | "overrideReason"> | null | undefined,
): boolean {
  if (!summary) return false;
  if (summary.overall === "Passed") return true;
  return !!(summary.overrideReason ?? "").trim();
}

/** Ready to go on site: equipment already Ready and the site check passed. */
export function siteIsReady(
  equipStatus: string | null | undefined,
  overall: InspectionOverall | null | undefined,
): boolean {
  return equipStatus === "Ready" && overall === "Passed";
}

export function photosCell(count: number): string {
  return count > 0 ? String(count) : "No";
}

export function inspectionGlance(summary: InspectionSummary | null | undefined): string {
  const s = summary ?? emptyInspection();
  const count = s.machineCount > 0 ? ` ${s.passedCount}/${s.machineCount}` : "";
  if (s.overall === "Failed" && s.failedItems.length) return `Failed: ${s.failedItems.join(", ")}${count}`;
  return `${s.overall}${count}`;
}

export type InspectorOption = { value: string; label: string };

function personKey(raw: string): string {
  return normalizeName(raw.replace(/\s*\([^)]{1,8}\)\s*$/, ""));
}

/** Active sales reps plus active service techs. One row per person, name order. */
export function inspectorChoices(
  reps: { name: string; initials?: string | null; active?: boolean }[],
  techs: { name: string; active?: boolean }[],
  current?: string | null,
): { options: InspectorOption[]; value: string } {
  const byKey = new Map<string, InspectorOption>();
  for (const rep of reps) {
    if (rep.active === false) continue;
    const name = rep.name.trim().replace(/\s+/g, " ");
    if (!name) continue;
    const initials = (rep.initials ?? "").trim();
    byKey.set(personKey(name), {
      value: name,
      label: initials ? `${name} (${initials})` : name,
    });
  }
  for (const tech of techs) {
    if (tech.active === false) continue;
    const name = tech.name.trim().replace(/\s+/g, " ");
    if (!name || byKey.has(personKey(name))) continue;
    byKey.set(personKey(name), { value: name, label: name });
  }
  const options = [...byKey.values()].sort((a, b) =>
    a.value.localeCompare(b.value, undefined, { sensitivity: "base" }),
  );
  const cur = (current ?? "").trim();
  if (!cur) return { options, value: "" };
  const hit = options.find((o) => personKey(o.value) === personKey(cur) || normalizeName(o.label) === normalizeName(cur));
  if (hit) return { options, value: hit.value };
  return { options: [{ value: cur, label: cur }, ...options], value: cur };
}

// ── Templates (Grok through Chuy, approved by Jesus 12/4) ──────────────────────────────────────────────────────────
// A site's pre-inspection saved once fills another install's. These are the pure rules: which machines pair up, which
// checks are empty, and what a template machine fills on the one it pairs with. The server is preinspect-templates.ts.

export type TemplateModel = { catalogModel: string; equipmentName: string };

/**
 * Machines pair by model. First by catalog model; then, for what's left, by the desk's looser same-model rule (names
 * that read as the same model). Each machine here, in list order, takes the first template machine of its model not
 * taken yet, so two of one model pair in list order. The rest on either side are unmatched.
 */
export function pairTemplateMachines(
  template: TemplateModel[],
  target: TemplateModel[],
): { pairs: { template: number; target: number }[]; unmatchedTemplate: number[]; unmatchedTarget: number[] } {
  const taken = new Set<number>();
  const paired = new Map<number, number>();
  const pass = (same: (m: TemplateModel, t: TemplateModel) => boolean) =>
    target.forEach((t, ti) => {
      if (paired.has(ti)) return;
      const hit = template.findIndex((m, mi) => !taken.has(mi) && same(m, t));
      if (hit < 0) return;
      taken.add(hit);
      paired.set(ti, hit);
    });
  pass((m, t) => sameCatalogModel(m.catalogModel ?? "", t.catalogModel ?? ""));
  pass((m, t) => sameUnitModel(m, t));
  const pairs = [...paired].sort((a, b) => a[0] - b[0]).map(([ti, mi]) => ({ template: mi, target: ti }));
  const unmatchedTarget = target.map((_, i) => i).filter((i) => !paired.has(i));
  const unmatchedTemplate = template.map((_, i) => i).filter((i) => !taken.has(i));
  return { pairs, unmatchedTemplate, unmatchedTarget };
}

export type TemplateCheckState = { category: string; status: string; notes: string | null; photoCount: number };

/** Nothing is on the check: no photo, no status, and no notes. Only an empty check takes a template's. */
export function isEmptyCheck(c: TemplateCheckState | null | undefined): boolean {
  if (!c) return true;
  return (c.status || "Not inspected") === "Not inspected" && !(c.notes ?? "").trim() && !(c.photoCount > 0);
}

export type TemplateSkipReason =
  | "not used by this model"
  | "has its own"
  | "no core hole here"
  | "no photo for Pass"
  | "no photo for Fail"
  | "existing equipment: passed already";
export type TemplateMachineFill = {
  /**
   * What goes on each empty check: its status, notes, and whether the template's photos for it are copied. `held` says
   * why a template's Pass or Fail comes over as photos and notes only.
   */
  fills: { category: string; status: InspectionItemStatus; notes: string | null; photos: boolean; held?: string }[];
  skipped: { category: string; why: TemplateSkipReason }[];
  /** The unit's own fields, set only where the target has none. */
  set: { visitKind?: "new" | "existing"; coreNeeded?: CoreHoleAnswer; note?: string };
};

/**
 * What one template machine fills on the machine it pairs with. The form's own rules hold: Pass or Fail needs a photo,
 * Space passes only with a Yes or No on the core hole, and the core-hole check counts only on Yes. Checks the target's
 * model doesn't use, and checks with anything on them, are left alone. Replace counts as Existing.
 * Visit kind (Fable review, 12/4): only Existing is ever set, and only on a machine that reads as New with no choice
 * made (New is the default; a machine the desk reads as Existing from its install date stays Existing). A machine that
 * is Existing gets no checks: the form hides them, and it's passed already.
 */
export function templateFillFor(
  template: { visitKind: string | null; coreNeeded: string | null; note: string | null; checks: TemplateCheckState[] },
  target: {
    visitKind: string | null;
    /** The account unit has a serial and an install date: the desk reads it as Existing when no one chose. */
    alreadyInstalled?: boolean;
    coreNeeded: string | null;
    note: string | null;
    uses: readonly string[];
    checks: TemplateCheckState[];
  },
): TemplateMachineFill {
  const set: TemplateMachineFill["set"] = {};
  const kind = template.visitKind === "replace" ? "existing" : template.visitKind;
  const now = unitKind(target.visitKind, !!target.alreadyInstalled);
  if (kind === "existing" && !isVisitKind(target.visitKind) && now !== "existing") set.visitKind = "existing";
  const existing = (set.visitKind ?? now) === "existing";
  if (isCoreHoleAnswer(template.coreNeeded) && !isCoreHoleAnswer(target.coreNeeded)) set.coreNeeded = template.coreNeeded;
  const note = (template.note ?? "").trim();
  if (note && !(target.note ?? "").trim()) set.note = note;
  const core = isCoreHoleAnswer(target.coreNeeded) ? target.coreNeeded : (set.coreNeeded ?? null);
  const fills: TemplateMachineFill["fills"] = [];
  const skipped: TemplateMachineFill["skipped"] = [];
  for (const c of template.checks) {
    if (existing) {
      skipped.push({ category: c.category, why: "existing equipment: passed already" });
      continue;
    }
    if (c.category === CORE_HOLE_CATEGORY ? core !== "yes" : !target.uses.includes(c.category)) {
      skipped.push({ category: c.category, why: c.category === CORE_HOLE_CATEGORY ? "no core hole here" : "not used by this model" });
      continue;
    }
    if (!isEmptyCheck(target.checks.find((t) => t.category === c.category))) {
      skipped.push({ category: c.category, why: "has its own" });
      continue;
    }
    const photos = c.photoCount > 0;
    let status: InspectionItemStatus = isInspectionItemStatus(c.status) ? c.status : "Not inspected";
    let held: string | undefined;
    if ((status === "Pass" || status === "Fail") && !photos) {
      const notes = (c.notes ?? "").trim();
      if (!notes) {
        skipped.push({ category: c.category, why: status === "Pass" ? "no photo for Pass" : "no photo for Fail" });
        continue;
      }
      held = status === "Pass" ? "no photo for Pass" : "no photo for Fail";
      status = "Not inspected";
    }
    if (c.category === "space" && status === "Pass" && !isCoreHoleAnswer(core)) {
      held = "no core-hole answer for Pass";
      status = "Not inspected";
    }
    const notes = (c.notes ?? "").trim() || null;
    if (status === "Not inspected" && !notes && !photos) continue;
    fills.push(held ? { category: c.category, status, notes, photos, held } : { category: c.category, status, notes, photos });
  }
  return { fills, skipped, set };
}
