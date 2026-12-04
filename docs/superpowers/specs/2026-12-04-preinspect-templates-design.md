# Pre-inspection templates (design, 12/4)

Asked by Grok through Chuy; Jesus approved on 12/4 at 2:44 PM CT. A site that has been pre-inspected once (install #200, Hilton) can be saved as a template. The template can then fill another install's pre-inspection, so the same machines aren't shot and answered from scratch.

## What it does

- **Two actions on the Pre-Inspection machine list ("Which machine?"):** Save as template, and Apply template.
- **What a template holds, for each machine:**
  - model (catalog model and name);
  - visit kind (new or existing);
  - core-hole answer;
  - the unit's note;
  - each check's status (Pass / Fail / N/A) and notes;
  - photos, byte-copied: never rows shared with an install.
- **Left out:** inspector, date, site contact, overall notes, override, serials.
- **Templates are a house list,** usable on any install. That includes an install opened from an account's sheet.
- **Apply:**
  - Matches machines by model. Two of the same model pair in list order.
  - Skips checks the target model doesn't use, and machines with no match. The confirm lists the unmatched machines on both sides.
  - Fills **empty** checks only. A check with a photo, a status or notes is left alone.
  - Copies Pass too. The confirm says plainly that it sets checks to Pass and may mark the site Passed, and that a machine set to Existing is passed automatically.
- **Permissions:**
  - Any approved desk sign-in can save or apply.
  - Apply on a completed (installed) install is the desk owner's only.
  - A template can be deleted by its creator or an Admin.
- **Storage:** new tables only, in migration **0155_preinspect_templates.sql** (0154 is already M5's back-to-stock): `preinspect_templates`, `preinspect_template_units`, `preinspect_template_items` (with status), `preinspect_template_photos`. Deleting a template cascades to its own rows only.
- **Code:** server in `src/lib/ops/preinspect-templates.ts`; the pure matching and fill rules in `src/lib/ops/pre-inspection.ts`; tests in `scripts/preinspect-templates.test.mjs`.

## Approaches

1. **Copy rows straight from the source install at apply time, with no template tables:** cheap. But a template would change or vanish with its install, and the request asks for a house list with byte-copied photos. Not used.
2. **Template tables with the photos byte-copied in, applied through the same rules the form uses:** chosen. Applying never writes something the form itself would refuse.

## My calls (Claude), for Chuy to check

- **Matching:** machines pair by catalog model first. For machines still left, the desk's looser same-model rule applies (`sameUnitModel`: names that read as the same model). Each machine on the target, in list order, takes the first unused template machine of its model.
- **"Empty" means nothing is on the check:** no photo, status Not inspected, and no notes. That's slightly stricter than "no photo or status", so nothing anyone typed is overwritten.
- **Unit-level fields** (visit kind, core-hole answer, note) are filled only when the target has none chosen.
- **Visit kind:**
  - The template keeps only a kind someone chose; Replace counts as Existing.
  - Apply only ever sets Existing, and only on a machine that reads as New with no choice made. New is never set: it's the default, and a machine the desk reads as Existing (a serial and an install date on the account) stays Existing. (Fable review.)
- **A machine that is Existing on the target gets no checks:** the form hides them, and it's passed already. (Fable review.)
- **The form's rules hold on apply:**
  - Pass or Fail is copied only together with its photos, since the form needs a photo for both.
  - Space is set to Pass only when the target ends with a Yes or No on the core hole.
  - The core-hole check is filled only when the target's answer is Yes.
  - The 12-photo limit per check holds.
- **Apply is one step:** all of it is saved, or none.
  - It locks the template and the install's machines first.
  - It writes a check only if the check is still empty as it saves, so a tech's save that lands meanwhile stands.
  - It copies photos only onto a check it wrote.
  - The history line counts what was actually written. (Fable review.)
- **"The owner"** for a completed install is the same owner check the equipment list uses ("only the owner can change them").
- **Template names are unique,** ignoring case. Saving under a name already taken is refused with a message; delete the old one first.
- **Save keeps the core-hole check only when that machine's answer is Yes.** (Fable review.)
- **Every machine on the source is saved,** including one with nothing on it yet, so the template keeps the site's machine list. The confirm shows "nothing to fill" for those.
