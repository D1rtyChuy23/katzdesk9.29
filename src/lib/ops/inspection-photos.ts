/**
 * Pre-inspection photos for reviewing (Chuy, 12/3): a tech on a phone looks over what the site needs. The photos of a
 * visit as slides for the photo viewer (machine, check, Pass/Fail, notes), and the checks that still need something.
 * Pure: the screens and node --test use it.
 */
import type { InspectionItem, InspectionMachine, InspectionPhoto } from "./inspection-api.ts";
import { showChecklist } from "./pre-inspection.ts";

export type GallerySlide = {
  photoId: number;
  equipmentId: number;
  src: string;
  machine: string;
  check: string;
  status: string;
  notes: string | null;
  caption: string | null;
  download: string;
};

/** "water-photo-12.jpg": the check it was taken for, so saved photos sort themselves. */
export function photoFileName(photo: Pick<InspectionPhoto, "id" | "category" | "dataUrl">): string {
  const ext = /^data:image\/(png|webp|gif)/.exec(photo.dataUrl)?.[1] ?? "jpg";
  const what = (photo.category || "inspection").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return `${what}-photo-${photo.id}.${ext}`;
}

/** A machine's checks in screen order, the core hole last (its photos show only when a hole is needed or one was taken). */
function checksOf(m: InspectionMachine): InspectionItem[] {
  return m.coreNeeded === "yes" || m.core.photos.length ? [...m.items, m.core] : m.items;
}

/** Every photo of these machines, machine by machine, check by check, in the order the screen lists them. */
export function inspectionSlides(machines: readonly InspectionMachine[]): GallerySlide[] {
  const out: GallerySlide[] = [];
  for (const m of machines) {
    for (const item of checksOf(m)) {
      for (const p of item.photos) {
        out.push({
          photoId: p.id,
          equipmentId: m.equipmentId,
          src: p.dataUrl,
          machine: m.name,
          check: item.label,
          status: item.status,
          notes: item.notes?.trim() || null,
          caption: p.caption?.trim() || null,
          download: photoFileName(p),
        });
      }
    }
  }
  return out;
}

export type NeededMachine = {
  equipmentId: number;
  machine: string;
  /** Failed checks, with what was noted and photographed. */
  failed: { check: string; notes: string | null; photoIds: number[] }[];
  /** Checks nobody has marked yet. */
  notChecked: string[];
};

/**
 * What the site still needs, machine by machine: failed checks first (with notes and photos), then checks not marked
 * yet. Existing equipment and a replacement whose site question is unanswered have no checklist, so they are left out;
 * a machine with nothing failed and nothing left is not listed.
 */
export function neededChecks(machines: readonly InspectionMachine[]): NeededMachine[] {
  const out: NeededMachine[] = [];
  for (const m of machines) {
    if (m.preInspected || !showChecklist(m.visitKind, m.reqsSame)) continue;
    const counted = m.coreNeeded === "yes" ? [...m.items, m.core] : m.items;
    const failed = counted
      .filter((i) => i.status === "Fail")
      .map((i) => ({ check: i.label, notes: i.notes?.trim() || null, photoIds: i.photos.map((p) => p.id) }));
    const notChecked = counted.filter((i) => i.status === "Not inspected").map((i) => i.label);
    if (failed.length || notChecked.length) out.push({ equipmentId: m.equipmentId, machine: m.name, failed, notChecked });
  }
  return out;
}
