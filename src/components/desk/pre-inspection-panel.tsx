import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { getMyAccess } from "@/lib/ops/access";
import { isDeskAdmin } from "@/lib/ops/admin-role";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Camera, ChevronLeft, ImagePlus, Images, Pencil, Trash2, Download } from "lucide-react";
import { PhotoGallery } from "@/components/desk/photo-gallery";
import { inspectionSlides, neededChecks, photoFileName, type NeededMachine } from "@/lib/ops/inspection-photos";
import { useFlushOnSave, useHideSaveBar, useSaveAll } from "@/components/desk/save-all";
import { useLiftToasts } from "@/components/desk/toast-lift";
import {
  addInspectionEquipment,
  addInspectionUnitToList,
  editInspectionEquipment,
  findSerialOwner,
  linkInspectionUnit,
  removeInspectionEquipment,
  addInspectionPhoto,
  copyInspectionNa,
  getInstallInspection,
  removeInspectionPhoto,
  saveInspectionCoreHole,
  saveInspectionItem,
  saveInspectionMeta,
  saveInspectionUnitNote,
  setInspectionVisit,
  type InspectionItem,
  type InspectionMachine,
  type InspectionPhoto,
  type InspectionView,
  type SerialOwner,
} from "@/lib/ops/inspection-api";
import { formatPingTime } from "@/lib/ops/clock";
import { sameCatalogModel } from "@/lib/ops/account-equip";
import { serializeMachines } from "@/lib/ops/machines";
import type { Install } from "@/lib/ops/types";
import { appendServerMachines } from "@/lib/ops/warehouse-serial";
import {
  CORE_HOLE_QUESTION,
  INSPECTION_ITEM_STATUSES,
  inspectorChoices,
  itemSaveError,
  showChecklist,
  showCoreHoleQuestion,
  spacePassError,
  type CoreHoleAnswer,
  type InspectionOverall,
} from "@/lib/ops/pre-inspection";
import {
  applyPreinspectTemplate,
  deletePreinspectTemplate,
  listPreinspectTemplates,
  previewPreinspectTemplate,
  savePreinspectTemplate,
} from "@/lib/ops/preinspect-templates";
import { coreHoleForModels } from "@/lib/ops/spec-library";
import { CORE_HOLE_NOTE } from "@/lib/ops/spec-copy";
import { listReps } from "@/lib/ops/reps";
import { listTechs, serviceTechs } from "@/lib/ops/roster";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input, Label, Textarea } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select-field";
import { EquipmentCombo } from "./directory-fields";
import { LockBadge } from "./lock-badge";
import { UnitPlaceField } from "./unit-place-field";
import { toast } from "sonner";

export function InspectionBadge({
  overall,
  passed,
  total,
  className,
  pre,
}: {
  overall: InspectionOverall | null | undefined;
  passed?: number;
  total?: number;
  className?: string;
  /** Existing equipment on the account: already pre-inspected. */
  pre?: boolean;
}) {
  if (pre) {
    return (
      <Badge variant="success" size="tight" className={cn("ring-2 ring-primary/40", className)} data-testid="inspection-badge" data-pre="true">
        Pre-Inspected
      </Badge>
    );
  }
  const label = overall ?? "Not started";
  const count = total && total > 0 ? ` ${passed ?? 0}/${total}` : "";
  const variant =
    label === "Passed" ? "success" : label === "Failed" ? "danger" : label === "In progress" ? "warn" : "outline";
  return (
    <Badge variant={variant} size="tight" className={className} data-testid="inspection-badge">
      Pre-inspection {label}
      {count}
    </Badge>
  );
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read that photo"));
    reader.onload = () => {
      const raw = String(reader.result ?? "");
      const img = new Image();
      img.onload = () => {
        const max = 1280;
        const scale = Math.min(1, max / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(raw);
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL("image/jpeg", 0.72));
      };
      img.onerror = () => resolve(raw);
      img.src = raw;
    };
    reader.readAsDataURL(file);
  });
}

/** Opens the photo viewer: one machine's photos (from its row or a check), or the whole visit's; at a photo or the first. */
type OpenPhotos = (at: { equipmentId?: number; photoId?: number }) => void;
const PhotosCtx = createContext<OpenPhotos | null>(null);

export function PreInspectionPanel({ installId }: { installId: number }) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["inspection", installId],
    queryFn: () => getInstallInspection({ data: { installId } }),
  });
  const [equipmentId, setEquipmentId] = useState<number | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  // Set by Next machine: once the next unit renders, bring the section top into view and focus its first field.
  const [jump, setJump] = useState(0);
  useEffect(() => {
    if (!jump) return;
    const el = sectionRef.current;
    if (!el) return;
    el.scrollIntoView({ block: "start" });
    // First required field: the first check's status, else the New / Existing choice, else the first machine.
    const first = [
      "[data-testid=machine-checklist] [data-testid^=inspect-choice-]",
      "[data-testid=visit-choice] [role=radio]",
      "[data-testid^=inspect-machine-]",
    ]
      .map((sel) => el.querySelector<HTMLElement>(sel))
      .find(Boolean);
    first?.focus({ preventScroll: true });
  }, [jump]);

  const openMachine = q.data?.machines.find((m) => m.equipmentId === equipmentId) ?? null;
  // The photo viewer: which machine's photos (null: the whole visit) and which one is showing.
  const [gallery, setGallery] = useState<{ equipmentId: number | null; index: number } | null>(null);
  const slides = useMemo(() => {
    const machines = q.data?.machines ?? [];
    return inspectionSlides(gallery?.equipmentId == null ? machines : machines.filter((m) => m.equipmentId === gallery.equipmentId));
  }, [q.data, gallery?.equipmentId]);
  const openPhotos: OpenPhotos = ({ equipmentId, photoId }) => {
    const machines = q.data?.machines ?? [];
    const list = inspectionSlides(equipmentId == null ? machines : machines.filter((m) => m.equipmentId === equipmentId));
    if (!list.length) return;
    setGallery({ equipmentId: equipmentId ?? null, index: Math.max(0, list.findIndex((sl) => sl.photoId === photoId)) });
  };
  // In the install window, a machine's own bar (Save, Next machine) stands in for the window's Save bar.
  useHideSaveBar(!!openMachine);

  function refresh(view?: InspectionView) {
    if (view) qc.setQueryData(["inspection", installId], view);
    void qc.invalidateQueries({ queryKey: ["inspection", installId] });
    void qc.invalidateQueries({ queryKey: ["installs"] });
    void qc.invalidateQueries({ queryKey: ["dashboard"] });
    void qc.invalidateQueries({ queryKey: ["customer-history"] });
    void qc.invalidateQueries({ queryKey: ["account-equipment"] });
  }

  if (q.isLoading) {
    return <p className="px-4 py-4 text-sm text-muted-foreground">Loading machines…</p>;
  }
  if (q.isError || !q.data) {
    return (
      <p className="px-4 py-4 text-sm text-destructive">
        {q.error instanceof Error ? q.error.message : "Could not load pre-inspection."}
      </p>
    );
  }

  const view = q.data;
  const machine = openMachine;

  return (
    <PhotosCtx.Provider value={openPhotos}>
    <section ref={sectionRef} data-testid="pre-inspection" className="relative scroll-mt-2">
      <p
        className="sticky top-0 z-10 border-b border-border bg-card px-4 py-3 text-base font-medium max-sm:py-2"
        data-testid="machine-progress"
      >
        {view.machineCount ? `${view.passedCount}/${view.machineCount}` : "0/0"} machines passed
      </p>
      {machine ? (
        <MachineDetail
          view={view}
          machine={machine}
          onBack={() => setEquipmentId(null)}
          onNext={() => {
            const i = view.machines.findIndex((m) => m.equipmentId === machine.equipmentId);
            const next = view.machines[i + 1];
            setEquipmentId(next ? next.equipmentId : null);
            setJump((n) => n + 1);
          }}
          onSaved={refresh}
        />
      ) : (
        <MachineList view={view} onOpen={setEquipmentId} onSaved={refresh} />
      )}
      <PhotoGallery
        slides={slides}
        index={gallery?.index ?? null}
        onIndex={(index) => setGallery((g) => (g ? { ...g, index } : g))}
        onClose={() => setGallery(null)}
      />
    </section>
    </PhotosCtx.Provider>
  );
}

function MachineList({
  view,
  onOpen,
  onSaved,
}: {
  view: InspectionView;
  onOpen: (id: number) => void;
  onSaved: (v: InspectionView) => void;
}) {
  const [removing, setRemoving] = useState<InspectionView["machines"][number] | null>(null);
  // Taking a unit off an install is an Admin's (11/19).
  const me = useQuery({ queryKey: ["access", "me"], queryFn: () => getMyAccess() });
  const canRemove = isDeskAdmin(me.data);
  const [editing, setEditing] = useState<InspectionView["machines"][number] | null>(null);
  const remove = useMutation({
    // The dialog below is the confirm: it names the unit and says a Ready or passed install reopens (11/19).
    mutationFn: (equipmentId: number) => removeInspectionEquipment({ data: { installId: view.installId, equipmentId, confirmReopen: true } }),
    onSuccess: (next) => {
      toast.success(`${next.removed} removed from the pre-inspection${next.fromList ? " and the equipment list" : ""}`);
      setRemoving(null);
      onSaved(next);
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not remove it"),
  });
  // Review: a unit only this pre-inspection has. Adding its row is someone's choice; a load never adds it.
  const toList = useMutation({
    mutationFn: (equipmentId: number) => addInspectionUnitToList({ data: { installId: view.installId, equipmentId } }),
    onSuccess: (next) => {
      toast.success("Added to the equipment list");
      onSaved(next);
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not add it to the equipment list"),
  });
  const offList = view.machines.filter((m) => !m.onList).length;
  const openPhotos = useContext(PhotosCtx);
  const needed = neededChecks(view.machines);
  const photoTotal = view.machines.reduce((n, m) => n + m.photoCount, 0);
  return (
    <div data-testid="machine-list">
      <NeededSummary needed={needed} photoTotal={photoTotal} onPhotos={(at) => openPhotos?.(at)} />
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-4">
        <div>
          <h2 className="text-xs tracking-wide text-muted-foreground uppercase">Which machine?</h2>
        </div>
        <InspectionBadge overall={view.overall} passed={view.passedCount} total={view.machineCount} />
      </div>
      <p className="px-4 pt-1 text-xs text-muted-foreground">
        Pick the unit you are standing in front of. The others stay untouched.
      </p>
      <TemplateActions view={view} onSaved={onSaved} />
      {offList ? (
        <p className="mx-4 mt-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs" data-testid="off-list-note">
          {offList === 1 ? "1 machine here is" : `${offList} machines here are`} not on the install's equipment list. Add each one there, or
          remove it from the pre-inspection, so both tabs list the same machines.
        </p>
      ) : null}
      {view.machines.length ? (
        <ul className="mt-3 divide-y divide-border border-y border-border">
          {view.machines.map((m) => (
            <li key={m.equipmentId}>
              {/* Existing equipment: already pre-inspected, shown highlighted. */}
              <div className={cn("flex items-stretch", m.preInspected && "border-l-4 border-primary bg-primary/10")}>
              {/* The photo is its own button: a tap shows this machine's photos full screen (Chuy, 12/3). */}
              <div className="flex shrink-0 items-center py-4 pl-4">
                {m.thumb ? (
                  <button
                    type="button"
                    className="relative block size-12 overflow-hidden rounded-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    aria-label={`See ${m.name} photos (${m.photoCount})`}
                    onClick={() => openPhotos?.({ equipmentId: m.equipmentId })}
                    data-testid={`machine-photos-${m.equipmentId}`}
                  >
                    <img src={m.thumb} alt="" className="size-12 object-cover" />
                    {m.photoCount > 1 ? (
                      <span className="absolute right-0.5 bottom-0.5 rounded bg-ink/80 px-1 text-[10px] leading-4 font-medium text-cream">{m.photoCount}</span>
                    ) : null}
                  </button>
                ) : (
                  <span className="flex size-12 shrink-0 items-center justify-center rounded-md bg-secondary text-[10px] text-muted-foreground">
                    No photo
                  </span>
                )}
              </div>
              <button
                type="button"
                data-testid={`inspect-machine-${m.equipmentId}`}
                onClick={() => onOpen(m.equipmentId)}
                data-pre={m.preInspected ? "true" : "false"}
                className={cn(
                  "desk-flat flex min-h-[4.5rem] w-full items-center gap-3 py-4 pr-4 pl-3 text-left active:bg-muted",
                  // Phones: the row shrinks so Remove stays on screen; name, line and badge stacked.
                  "max-sm:grid max-sm:min-w-0 max-sm:grid-cols-[minmax(0,1fr)] max-sm:gap-y-1",
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-2 text-base font-medium max-sm:flex-wrap max-sm:break-words">
                    <span className="min-w-0 sm:truncate">{m.name}</span>
                    <LockBadge lockedBy={m.lockedBy} />
                  </span>
                  <span className="block text-xs text-muted-foreground max-sm:break-words sm:truncate">
                    {[m.preInspected ? "Existing equipment" : null, m.serial ? `SN ${m.serial}` : "No serial", m.electrical || "Electrical missing"].filter(Boolean).join(" · ")}
                  </span>
                </span>
                <InspectionBadge overall={m.overall} pre={m.preInspected} className="max-sm:justify-self-start" />
              </button>
              <button
                type="button"
                className="flex w-12 shrink-0 items-center justify-center text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
                aria-label={`Edit ${m.name}`}
                title={m.locked ? `Locked by ${m.lockedBy}` : "Edit model, serial and electrical (the equipment list changes too)"}
                disabled={m.locked}
                onClick={() => setEditing(m)}
                data-testid={`edit-machine-${m.equipmentId}`}
              >
                <Pencil className="size-4" />
              </button>
              {canRemove ? (
              <button
                type="button"
                className="flex w-12 shrink-0 items-center justify-center text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:pointer-events-none disabled:opacity-40"
                aria-label={`Remove ${m.name} from the pre-inspection`}
                title={m.locked ? `Locked by ${m.lockedBy}` : "Remove from the pre-inspection"}
                disabled={m.locked}
                onClick={() => setRemoving(m)}
                data-testid={`remove-machine-${m.equipmentId}`}
              >
                <Trash2 className="size-4" />
              </button>
              ) : null}
              </div>
              {!m.onList ? (
                <div
                  className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-dashed border-warning/40 bg-warning/5 px-4 py-2 text-xs"
                  data-testid={`off-list-${m.equipmentId}`}
                >
                  <span className="font-medium text-foreground">Not on the equipment list</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="ml-auto"
                    disabled={m.locked || toList.isPending}
                    onClick={() => toList.mutate(m.equipmentId)}
                    data-testid={`add-to-list-${m.equipmentId}`}
                  >
                    Add to the equipment list
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-4 py-3 text-sm text-muted-foreground">Add the unit at the site, then inspect only that one.</p>
      )}
      <AddMachine installId={view.installId} machines={view.machines} onSaved={onSaved} />
      <MetaForm view={view} onSaved={onSaved} />
      <EditMachine installId={view.installId} machine={editing} onClose={() => setEditing(null)} onSaved={onSaved} />
      <Dialog open={!!removing} onOpenChange={(o) => !o && setRemoving(null)}>
        <DialogContent className="max-w-md" data-testid="remove-machine-dialog">
          <DialogTitle>Remove This Machine?</DialogTitle>
          <DialogDescription>
            {removing?.name}
            {removing?.serial ? ` · SN ${removing.serial}` : ""} comes off this pre-inspection, with its checks{removing?.photoCount ? ` and ${removing.photoCount} photo${removing.photoCount === 1 ? "" : "s"}` : ""} for this visit.
            If it is on this install's equipment list it comes off that list too. Other installs and the account's history are not changed.
            It's kept under Removed on the Equipment tab, and Put back returns it.
            {view.overall === "Passed" ? " This pre-inspection has passed: taking it off reopens it, so check it again. A Ready install goes back to Not Ready." : " If the install is Ready, it goes back to Not Ready, to be checked again."}
          </DialogDescription>
          <div className="mt-4 flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setRemoving(null)} disabled={remove.isPending}>
              Cancel
            </Button>
            <Button type="button" variant="destructive" onClick={() => removing && remove.mutate(removing.equipmentId)} disabled={remove.isPending} data-testid="remove-machine-confirm">
              {remove.isPending ? "Removing…" : "Remove"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Save this card as a house template, or fill empty checks from one. Any install can use the list. */
function TemplateActions({ view, onSaved }: { view: InspectionView; onSaved: (v: InspectionView) => void }) {
  const qc = useQueryClient();
  const [saving, setSaving] = useState(false);
  const [applying, setApplying] = useState(false);
  const [name, setName] = useState("");
  const [templateId, setTemplateId] = useState<number | null>(null);
  const list = useQuery({
    queryKey: ["preinspect-templates"],
    queryFn: () => listPreinspectTemplates(),
    enabled: applying,
  });
  const preview = useQuery({
    queryKey: ["preinspect-template-preview", view.installId, templateId],
    queryFn: () => previewPreinspectTemplate({ data: { installId: view.installId, templateId: templateId! } }),
    enabled: applying && templateId != null,
  });
  const save = useMutation({
    mutationFn: () => savePreinspectTemplate({ data: { installId: view.installId, name } }),
    onSuccess: (saved) => {
      toast.success(`Saved “${saved.name}”`);
      setSaving(false);
      setName("");
      void qc.invalidateQueries({ queryKey: ["preinspect-templates"] });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not save the template"),
  });
  const apply = useMutation({
    mutationFn: (id: number) => applyPreinspectTemplate({ data: { installId: view.installId, templateId: id } }),
    onSuccess: (next) => {
      toast.success("Template applied");
      setApplying(false);
      setTemplateId(null);
      onSaved(next);
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not apply the template"),
  });
  const remove = useMutation({
    mutationFn: (id: number) => deletePreinspectTemplate({ data: { id } }),
    onSuccess: () => {
      toast.success("Template deleted");
      setTemplateId(null);
      void qc.invalidateQueries({ queryKey: ["preinspect-templates"] });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not delete the template"),
  });
  const picked = list.data?.find((row) => row.id === templateId) ?? null;
  const plan = preview.data;

  return (
    <>
      <div className="flex flex-wrap gap-2 px-4 pt-3" data-testid="preinspect-templates">
        <Button type="button" size="sm" variant="outline" onClick={() => setSaving(true)} data-testid="save-preinspect-template">
          Save as template
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={() => setApplying(true)} data-testid="apply-preinspect-template">
          Apply template
        </Button>
      </div>
      <Dialog open={saving} onOpenChange={(o) => !o && !save.isPending && setSaving(false)}>
        <DialogContent className="max-w-md" data-testid="save-template-dialog">
          <DialogTitle>Save as template</DialogTitle>
          <DialogDescription>
            Saves this card’s photos, Pass, Fail or N/A, the hole-cored answer, and New or Existing. Any install can use it later.
          </DialogDescription>
          <form
            className="mt-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!save.isPending) save.mutate();
            }}
          >
            <Label htmlFor={`template-name-${view.installId}`}>Name</Label>
            <Input
              id={`template-name-${view.installId}`}
              className="mt-1"
              value={name}
              maxLength={80}
              autoFocus
              placeholder="Hilton Garden Inn — brewers"
              onChange={(e) => setName(e.target.value)}
              data-testid="template-name"
            />
            <div className="mt-4 flex justify-end gap-2">
              <Button type="button" variant="outline" disabled={save.isPending} onClick={() => setSaving(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={save.isPending || !name.trim()} data-testid="template-name-save">
                {save.isPending ? "Saving…" : "Save template"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog
        open={applying}
        onOpenChange={(o) => {
          if (o || apply.isPending) return;
          setApplying(false);
          setTemplateId(null);
        }}
      >
        <DialogContent className="max-w-md" data-testid="apply-template-dialog">
          <DialogTitle>Apply template</DialogTitle>
          <DialogDescription>
            Fills empty checks only. A check that already has a photo or a Pass, Fail or N/A is left as it is.
          </DialogDescription>
          {list.isLoading ? <p className="mt-3 text-sm text-muted-foreground">Loading templates…</p> : null}
          {list.isError ? (
            <p className="mt-3 text-sm text-destructive">{list.error instanceof Error ? list.error.message : "Could not load templates."}</p>
          ) : null}
          {list.data && !list.data.length ? (
            <p className="mt-3 text-sm text-muted-foreground">No templates yet. Open a card and use Save as template.</p>
          ) : null}
          {list.data?.length ? (
            <div className="mt-3">
              <Label htmlFor={`template-pick-${view.installId}`}>Template</Label>
              <SelectField
                id={`template-pick-${view.installId}`}
                className="mt-1"
                allowEmpty
                emptyLabel="Choose"
                value={templateId == null ? "" : String(templateId)}
                onChange={(e) => setTemplateId(e.target.value ? Number(e.target.value) : null)}
                data-testid="template-pick"
              >
                {list.data.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.name}
                  </option>
                ))}
              </SelectField>
              {picked ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  {picked.models.length ? picked.models.join(" · ") : "No machines saved"}
                  {picked.createdBy ? ` · saved by ${picked.createdBy}` : ""}
                </p>
              ) : null}
              {picked?.canDelete ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="mt-2"
                  disabled={remove.isPending}
                  onClick={() => {
                    if (window.confirm(`Delete the template “${picked.name}”? Cards that already used it are not changed.`)) remove.mutate(picked.id);
                  }}
                  data-testid="template-delete"
                >
                  Delete template
                </Button>
              ) : null}
            </div>
          ) : null}
          {preview.isLoading ? <p className="mt-3 text-sm text-muted-foreground">Checking what would be copied…</p> : null}
          {preview.isError ? (
            <p className="mt-3 text-sm text-destructive">{preview.error instanceof Error ? preview.error.message : "Could not preview the template."}</p>
          ) : null}
          {plan ? (
            <div className="mt-3 max-h-64 space-y-2 overflow-y-auto" data-testid="template-plan">
              {plan.warnings.map((warning) => (
                <p key={warning} className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm font-medium" data-testid="preinspect-apply-warning">
                  {warning}
                </p>
              ))}
              {plan.lines.map((line, i) => (
                <p key={`${i}-${line}`} className="text-sm" data-testid="preinspect-apply-line">
                  {line}
                </p>
              ))}
              {plan.empty ? <p className="text-sm text-muted-foreground">Nothing to copy onto this card.</p> : null}
            </div>
          ) : null}
          <div className="mt-4 flex justify-end gap-2">
            <Button type="button" variant="outline" disabled={apply.isPending} onClick={() => { setApplying(false); setTemplateId(null); }}>
              Cancel
            </Button>
            <Button
              type="button"
              disabled={apply.isPending || !plan || plan.empty}
              onClick={() => templateId != null && apply.mutate(templateId)}
              data-testid="template-apply-confirm"
            >
              {apply.isPending ? "Applying…" : "Apply template"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

function rememberAddedMachine(qc: ReturnType<typeof useQueryClient>, view: InspectionView) {
  qc.setQueryData<Install[] | undefined>(["installs"], (rows) => {
    if (!Array.isArray(rows)) return rows;
    return rows.map((row) => {
      if (row.id !== view.installId) return row;
      const machines = appendServerMachines(
        row.machines ?? [],
        // Only units the list has: one flagged as only on the pre-inspection waits for someone to add it.
        view.machines.filter((m) => m.onList).map((m) => ({
          equipment: m.name || m.model,
          serial: m.serial ?? "",
          powerVoltage: m.electrical ?? "",
          unitId: m.equipmentId,
        })),
      );
      const packed = serializeMachines(machines);
      return {
        ...row,
        machines,
        equipment: packed.equipment ?? row.equipment,
        serial: packed.serial,
        powerVoltage: packed.powerVoltage,
        inspection: row.inspection
          ? {
              ...row.inspection,
              overall: view.overall,
              failedItems: view.failedItems,
              photoCount: view.photoCount,
              overrideReason: view.overrideReason,
              machineCount: view.machineCount,
              passedCount: view.passedCount,
            }
          : row.inspection,
      };
    });
  });
}

function AddMachine({
  installId,
  machines,
  onSaved,
}: {
  installId: number;
  machines: InspectionView["machines"];
  onSaved: (v: InspectionView) => void;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [model, setModel] = useState("");
  const [serial, setSerial] = useState("");
  const [electrical, setElectrical] = useState("");
  // The same model already listed with no serial: the serial goes on that machine unless the tech says it's another one.
  const blank = serial.trim() && model.trim()
    ? machines.find((m) => !m.serial?.trim() && !m.locked && (sameCatalogModel(m.model, model) || sameCatalogModel(m.name, model)))
    : undefined;
  const [another, setAnother] = useState(false);
  const fillId = blank && !another ? blank.equipmentId : undefined;
  const add = useMutation({
    mutationFn: (input: { model: string; serial: string; electrical: string; fillEquipmentId?: number }) =>
      addInspectionEquipment({
        data: { installId, model: input.model, serial: input.serial || null, electrical: input.electrical || null, fillEquipmentId: input.fillEquipmentId },
      }),
    onSuccess: (view, input) => {
      toast.success(input.fillEquipmentId ? "Serial added to the machine on the list" : "Equipment added");
      if (input.fillEquipmentId) void qc.invalidateQueries({ queryKey: ["installs"] });
      else rememberAddedMachine(qc, view);
      setAnother(false);
      setModel("");
      setSerial("");
      setElectrical("");
      setOpen(false);
      onSaved(view);
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not add equipment"),
  });

  function submit() {
    const next = model.trim();
    if (!next) {
      toast.error("Pick a model");
      return;
    }
    add.mutate({ model: next, serial: serial.trim(), electrical: electrical.trim(), fillEquipmentId: fillId });
  }

  if (!open) {
    return (
      <div className="px-4 py-3">
        <Button type="button" size="sm" variant="outline" data-testid="add-inspection-equipment" onClick={() => setOpen(true)}>
          Add equipment
        </Button>
      </div>
    );
  }

  return (
    <form
      className="grid gap-2 border-t border-border px-4 py-3"
      data-testid="add-equipment-form"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <EquipmentCombo label="Model" value={model} onChange={setModel} menuInFlow required />
      <div className="grid gap-2 sm:grid-cols-2">
        <div>
          <Label htmlFor={`sn-${installId}`}>Serial</Label>
          <Input id={`sn-${installId}`} className="mt-1" value={serial} onChange={(e) => setSerial(e.target.value)} data-testid="add-equipment-serial" />
        </div>
        <div>
          <Label htmlFor={`el-${installId}`}>Electrical</Label>
          <Input
            id={`el-${installId}`}
            className="mt-1"
            value={electrical}
            onChange={(e) => setElectrical(e.target.value)}
            placeholder="120V or 220V"
            data-testid="add-equipment-electrical"
          />
        </div>
      </div>
      <UnitPlaceField serial={serial} model={model} />
      {blank ? (
        <label className="flex items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm" data-testid="add-equipment-fill">
          <input type="checkbox" className="mt-1" checked={!another} onChange={(e) => setAnother(!e.target.checked)} />
          <span>
            Put this serial on the {blank.name} already listed (it has no serial).
            <span className="block text-xs text-muted-foreground">Untick only if this is another machine of the same model.</span>
          </span>
        </label>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={add.isPending} data-testid="add-equipment-save">
          {add.isPending ? "Saving…" : fillId ? "Save serial" : "Add to this visit"}
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function EditMachine({
  installId,
  machine,
  onClose,
  onSaved,
}: {
  installId: number;
  machine: InspectionView["machines"][number] | null;
  onClose: () => void;
  onSaved: (v: InspectionView) => void;
}) {
  const qc = useQueryClient();
  const [model, setModel] = useState("");
  const [serial, setSerial] = useState("");
  const [electrical, setElectrical] = useState("");
  /** The unit already holding the serial typed here, when it can be linked to this machine instead of refused. */
  const [owner, setOwner] = useState<SerialOwner | null>(null);
  useEffect(() => {
    setModel(machine ? machine.name || machine.model : "");
    setSerial(machine?.serial ?? "");
    setElectrical(machine?.electrical ?? "");
    setOwner(null);
  }, [machine]);
  const saved = (view: InspectionView, message: string) => {
    toast.success(message);
    void qc.invalidateQueries({ queryKey: ["installs"] });
    void qc.invalidateQueries({ queryKey: ["customers"] });
    void qc.invalidateQueries({ queryKey: ["account-equipment"] });
    void qc.invalidateQueries({ queryKey: ["unit-mismatches"] });
    onSaved(view);
    onClose();
  };
  const save = useMutation({
    mutationFn: () =>
      editInspectionEquipment({
        data: { installId, equipmentId: machine!.equipmentId, model: model.trim(), serial: serial.trim() || null, electrical: electrical.trim() || null },
      }),
    onSuccess: (view) => saved(view, "Saved on the pre-inspection and the equipment list"),
    onError: async (e) => {
      const message = e instanceof Error ? e.message : "Could not save";
      // The serial is already on a unit of this account (often a copy no tab shows): offer to link the two instead.
      if (/already on/i.test(message) && machine && serial.trim()) {
        const found = await findSerialOwner({ data: { installId, equipmentId: machine.equipmentId, serial: serial.trim(), model: model.trim() } }).catch(
          () => null,
        );
        if (found) {
          setOwner(found);
          return;
        }
      }
      toast.error(message);
    },
  });
  const link = useMutation({
    mutationFn: (to: SerialOwner) =>
      linkInspectionUnit({ data: { installId, fromEquipmentId: machine!.equipmentId, toEquipmentId: to.equipmentId, addRow: true } }),
    onSuccess: (view, to) => saved(view, `Linked: this machine is ${to.name} SN ${to.serial} now, with its checks and photos`),
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not link them"),
  });
  const busy = save.isPending || link.isPending;
  return (
    <Dialog open={!!machine} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md" data-testid="edit-machine-dialog">
        <DialogTitle>Edit Machine</DialogTitle>
        <DialogDescription>Changes here show on the install's equipment list and the account's equipment too.</DialogDescription>
        <form
          className="mt-3 grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!model.trim()) {
              toast.error("Pick a model");
              return;
            }
            save.mutate();
          }}
        >
          <EquipmentCombo label="Model" value={model} onChange={setModel} menuInFlow required />
          <div className="grid gap-2 sm:grid-cols-2">
            <div>
              <Label htmlFor={`edit-sn-${installId}`}>Serial</Label>
              <Input
                id={`edit-sn-${installId}`}
                className="mt-1"
                value={serial}
                onChange={(e) => {
                  setSerial(e.target.value);
                  setOwner(null);
                }}
                data-testid="edit-machine-serial"
              />
            </div>
            <div>
              <Label htmlFor={`edit-el-${installId}`}>Electrical</Label>
              <Input
                id={`edit-el-${installId}`}
                className="mt-1"
                value={electrical}
                onChange={(e) => setElectrical(e.target.value)}
                placeholder="120V or 220V"
                data-testid="edit-machine-electrical"
              />
            </div>
          </div>
          {owner ? (
            <div className="rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-sm" data-testid="edit-machine-link">
              <p>
                SN {owner.serial} is {owner.onVisit ? "another machine on this install" : "already on this account, not on this install"}:{" "}
                <span className="font-medium">{owner.name}</span>
                {owner.records > 1 ? ` (${owner.records} records with that serial)` : ""}.
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                If it is this machine, link them. One unit is left: {owner.name} SN {owner.serial}, with this machine's checks and photos,
                on both tabs.
              </p>
              <Button type="button" size="sm" className="mt-2" disabled={busy} onClick={() => link.mutate(owner)} data-testid="edit-machine-link-confirm">
                {link.isPending ? "Linking…" : "Link them"}
              </Button>
            </div>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy} data-testid="edit-machine-save">
              {save.isPending ? "Saving…" : "Save"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function MetaForm({ view, onSaved }: { view: InspectionView; onSaved: (v: InspectionView) => void }) {
  const [inspector, setInspector] = useState(view.inspector ?? "");
  const [inspectedOn, setInspectedOn] = useState(view.inspectedOn ?? "");
  const [siteContact, setSiteContact] = useState(view.siteContact ?? "");
  const [notes, setNotes] = useState(view.notes ?? "");
  const [overrideReason, setOverrideReason] = useState(view.overrideReason ?? "");
  const reps = useQuery({ queryKey: ["reps"], queryFn: () => listReps() });
  const techs = useQuery({ queryKey: ["roster"], queryFn: () => listTechs() });
  // Not a rebuild-only tech (11/3).
  const choices = inspectorChoices(reps.data?.reps ?? [], serviceTechs(techs.data?.techs ?? []), inspector);
  const saveAll = useSaveAll();
  /** Typed in since the last save. Only then does the window's Save send these: never a copy someone else has since changed. */
  const [touched, setTouched] = useState(false);
  const save = useMutation({
    mutationFn: (_v: { quiet?: boolean } = {}) =>
      saveInspectionMeta({
        data: {
          installId: view.installId,
          inspector,
          inspectedOn: inspectedOn || null,
          siteContact,
          notes,
          overrideReason,
        },
      }),
    onSuccess: (next, v) => {
      setTouched(false);
      if (!v?.quiet) toast.success("Site notes saved");
      onSaved(next);
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not save the site notes"),
  });
  // The install window's Save stores these too.
  useFlushOnSave(() => {
    if (touched && !save.isPending) save.mutate({ quiet: true });
  });

  return (
    <form
      className="grid gap-3 border-t border-border px-4 py-3 sm:grid-cols-2"
      onInput={() => setTouched(true)}
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate({});
      }}
    >
      <div>
        <Label htmlFor={`insp-${view.installId}`}>Inspector</Label>
        <SelectField
          id={`insp-${view.installId}`}
          className="mt-1"
          data-testid="inspector"
          allowEmpty
          emptyLabel="Choose"
          value={choices.value}
          onChange={(e) => setInspector(e.target.value)}
        >
          {choices.options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </SelectField>
      </div>
      <div>
        <Label htmlFor={`insp-date-${view.installId}`}>Inspection date</Label>
        <Input id={`insp-date-${view.installId}`} type="date" className="mt-1" value={inspectedOn} onChange={(e) => setInspectedOn(e.target.value)} />
      </div>
      <div className="sm:col-span-2">
        <Label htmlFor={`insp-contact-${view.installId}`}>Site contact</Label>
        <Input id={`insp-contact-${view.installId}`} className="mt-1" value={siteContact} onChange={(e) => setSiteContact(e.target.value)} />
      </div>
      <div className="sm:col-span-2">
        <Label htmlFor={`insp-notes-${view.installId}`}>Overall notes / blockers</Label>
        <Textarea id={`insp-notes-${view.installId}`} className="mt-1" value={notes} onChange={(e) => setNotes(e.target.value)} />
      </div>
      {view.overall !== "Passed" ? (
        <div className="sm:col-span-2">
          <Label htmlFor={`insp-over-${view.installId}`}>Override reason</Label>
          <Input
            id={`insp-over-${view.installId}`}
            className="mt-1"
            value={overrideReason}
            onChange={(e) => setOverrideReason(e.target.value)}
            placeholder="Required only to mark installed before every machine passes"
          />
        </div>
      ) : null}
      {/* In the install window, Save along the bottom stores these; elsewhere they keep their own button. */}
      {saveAll ? null : (
        <div className="sm:col-span-2">
          <Button type="submit" size="sm" variant="outline" disabled={save.isPending}>
            {save.isPending ? "Saving…" : "Save site notes"}
          </Button>
        </div>
      )}
    </form>
  );
}

function MachineDetail({
  view,
  machine,
  onBack,
  onNext,
  onSaved,
}: {
  view: InspectionView;
  machine: InspectionMachine;
  onBack: () => void;
  onNext: () => void;
  onSaved: (v: InspectionView) => void;
}) {
  const sources = view.machines.filter(
    (m) => m.equipmentId !== machine.equipmentId && m.items.some((i) => i.status === "N/A"),
  );
  const copy = useMutation({
    mutationFn: (fromEquipmentId: number) =>
      copyInspectionNa({
        data: { installId: view.installId, fromEquipmentId, toEquipmentId: machine.equipmentId },
      }),
    onSuccess: (next) => {
      toast.success("Copied N/A notes");
      onSaved(next);
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not copy"),
  });
  // Bumped when results are copied in, so each line shows what was copied instead of what was typed before.
  const [rev, setRev] = useState(0);
  const saveAll = useSaveAll();
  // Its Save / Next machine bar sits along the bottom: toasts show above it.
  useLiftToasts();
  const form = showChecklist(machine.visitKind, machine.reqsSame);

  return (
    <div data-testid="machine-detail">
      <div className="flex items-start gap-2 px-3 pt-3">
        <Button type="button" size="sm" variant="outline" onClick={onBack} data-testid="inspection-back">
          <ChevronLeft className="size-4" />
          Machines
        </Button>
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">{machine.name}</p>
          <p className="truncate text-xs text-muted-foreground">
            {[machine.serial ? `SN ${machine.serial}` : "No serial", machine.electrical || "Electrical missing"].join(" · ")}
          </p>
        </div>
        <InspectionBadge overall={machine.overall} pre={machine.preInspected} />
      </div>
      <VisitChoice
        view={view}
        machine={machine}
        onSaved={onSaved}
        onCopied={(next) => {
          onSaved(next);
          setRev((n) => n + 1);
        }}
      />
      {form && sources.length ? (
        <div className="flex flex-wrap gap-2 px-4 pt-3">
          {sources.map((m) => (
            <Button
              key={m.equipmentId}
              type="button"
              size="sm"
              variant="outline"
              disabled={copy.isPending}
              onClick={() => copy.mutate(m.equipmentId)}
            >
              Same as {m.name}
            </Button>
          ))}
        </div>
      ) : null}
      {form ? (
      <div className="space-y-3 px-3 py-3 pb-24" data-testid="machine-checklist">
        {machine.items.map((item) =>
          item.category === "space" ? (
            <SpaceSection
              key={`${machine.equipmentId}-space-${rev}`}
              view={view}
              machine={machine}
              item={item}
              onSaved={onSaved}
            />
          ) : (
            <ItemRow
              key={`${machine.equipmentId}-${item.category}-${rev}`}
              installId={view.installId}
              equipmentId={machine.equipmentId}
              item={item}
              onSaved={onSaved}
            />
          ),
        )}
      </div>
      ) : (
        <div className="pb-24" />
      )}
      <div className="sticky bottom-0 z-10 flex gap-2 border-t border-border bg-card px-3 py-3">
        {/* Checks save as they are picked; in the install window this Save stores the rest of the window too. */}
        <Button
          type="button"
          className="h-12 flex-1 text-base"
          disabled={saveAll?.pending}
          onClick={() => (saveAll ? saveAll.save() : toast.success("Saved"))}
          data-testid="inspection-save"
        >
          {saveAll?.pending ? "Saving…" : "Save"}
        </Button>
        <Button type="button" className="h-12 flex-1 text-base" variant="outline" onClick={onNext} data-testid="inspection-next">
          Next machine
        </Button>
      </div>
    </div>
  );
}

/**
 * New install, or existing equipment. "Existing" covers a unit that is already on the account and a unit that
 * replaces one that was: either way the site is already set up, so the unit is Pre-Inspected and nothing is re-shot.
 */
function VisitChoice({
  view,
  machine,
  onSaved,
}: {
  view: InspectionView;
  machine: InspectionMachine;
  onSaved: (v: InspectionView) => void;
  onCopied?: (v: InspectionView) => void;
}) {
  const ids = { installId: view.installId, equipmentId: machine.equipmentId };
  const existing = machine.preInspected;
  const [note, setNote] = useState(machine.note ?? "");
  /** Typed in since the last save: only then does the window's Save send it. */
  const [touched, setTouched] = useState(false);
  const saveNote = useMutation({
    mutationFn: (v: { text: string; quiet?: boolean }) => saveInspectionUnitNote({ data: { ...ids, note: v.text.trim() || null } }),
    onSuccess: (next, v) => {
      setTouched(false);
      if (!v.quiet) toast.success("Note saved");
      onSaved(next);
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not save the note"),
  });
  // The install window's Save stores a note typed here and not saved yet.
  useFlushOnSave(() => {
    if (existing && touched && note.trim() !== (machine.note ?? "").trim() && !saveNote.isPending) saveNote.mutate({ text: note, quiet: true });
  });
  const kind = useMutation({
    mutationFn: (v: { kind: "new" | "existing" }) => setInspectionVisit({ data: { ...ids, ...v } }),
    onSuccess: (next) => onSaved(next),
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not save"),
  });
  const busy = kind.isPending;
  return (
    <div className="px-3 pt-3" data-testid="visit-choice">
      <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="What is this unit?">
        <Button
          type="button"
          role="radio"
          aria-checked={!existing}
          variant={!existing ? "default" : "outline"}
          className="h-12 text-sm"
          disabled={busy}
          onClick={() => existing && kind.mutate({ kind: "new" })}
          data-testid="visit-new"
        >
          New Install
        </Button>
        <Button
          type="button"
          role="radio"
          aria-checked={existing}
          variant={existing ? "default" : "outline"}
          className="h-12 text-sm whitespace-normal"
          disabled={busy}
          onClick={() => !existing && kind.mutate({ kind: "existing" })}
          data-testid="visit-existing"
        >
          Existing Or Replacing Equipment
        </Button>
      </div>
      {existing ? (
        <div className="mt-3 rounded-lg border-l-4 border-primary bg-primary/10 px-3 py-3" data-testid="pre-inspected-panel">
          <p className="font-medium">Pre-Inspected</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            This unit is existing equipment on the account, or replaces a unit that was. {machine.items.map((i) => i.label).join(", ").replace(/, ([^,]*)$/, " and $1")} {machine.items.length === 1 ? "is" : "are"} not re-shot. Pick New Install if it is being installed fresh.
          </p>
          <Label htmlFor={`unit-note-${machine.equipmentId}`} className="mt-3 block">
            Notes (Optional)
          </Label>
          <Textarea
            id={`unit-note-${machine.equipmentId}`}
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
              setTouched(true);
            }}
            placeholder="Anything worth knowing about this unit"
            className="mt-1 min-h-20 text-base"
            maxLength={2000}
            data-testid="unit-note"
          />
          <Button type="button" variant="outline" className="mt-2" disabled={saveNote.isPending || note.trim() === (machine.note ?? "")} onClick={() => saveNote.mutate({ text: note })} data-testid="unit-note-save">
            Save Note
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function SpaceSection({
  view,
  machine,
  item,
  onSaved,
}: {
  view: InspectionView;
  machine: InspectionMachine;
  item: InspectionItem;
  onSaved: (v: InspectionView) => void;
}) {
  const [spaceStatus, setSpaceStatus] = useState<string>(item.status);
  const show = showCoreHoleQuestion(spaceStatus, machine.coreNeeded);
  return (
    <div className="space-y-3" data-testid="space-core-section">
      <ItemRow
        installId={view.installId}
        equipmentId={machine.equipmentId}
        item={item}
        coreNeeded={machine.coreNeeded}
        onStatusChange={setSpaceStatus}
        onSaved={onSaved}
      />
      {show ? (
        <CoreHoleQuestion
          key={`${machine.equipmentId}-${machine.coreNeeded ?? "unset"}`}
          installId={view.installId}
          equipmentId={machine.equipmentId}
          answer={machine.coreNeeded}
          onSaved={onSaved}
        />
      ) : null}
      {show && machine.coreNeeded === "yes" ? <CoreDiameterHint model={machine.coreModel || machine.model || machine.name} existing={!!machine.coreModel} /> : null}
      {show && machine.coreNeeded === "yes" ? (
        <ItemRow
          key={`${machine.equipmentId}-core`}
          installId={view.installId}
          equipmentId={machine.equipmentId}
          item={machine.core}
          onSaved={onSaved}
        />
      ) : null}
    </div>
  );
}

/** The hole size to core, from the Library spec sheet (espresso default 3"). Blank when nothing is stored. */
function CoreDiameterHint({ model, existing }: { model: string; existing?: boolean }) {
  const q = useQuery({
    queryKey: ["core-hole", model],
    queryFn: () => coreHoleForModels({ data: { models: [model] } }),
    staleTime: 60_000,
  });
  const hint = q.data?.[model];
  if (q.isLoading) return null;
  const missing = !hint?.diameter;
  return (
    <p
      className={
        missing
          ? "rounded-lg border border-warning/50 bg-warning/10 px-3 py-2 text-sm font-semibold text-warning"
          : "rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-base font-semibold"
      }
      data-testid="core-diameter-hint"
    >
      {missing ? "Counter core hole: diameter not set — add it on the spec sheet in The Library" : hint!.label}
      {existing ? <span className="block text-xs font-normal text-muted-foreground" data-testid="core-diameter-existing">Hole already in the counter, from the unit being replaced ({model})</span> : null}
      {hint?.sheet ? <span className="block text-xs font-normal text-muted-foreground">From the {hint.sheet} spec sheet</span> : null}
      {hint?.source === "espresso" ? <span className="block text-xs font-normal text-muted-foreground">Espresso default</span> : null}
    </p>
  );
}

function CoreHoleQuestion({
  installId,
  equipmentId,
  answer,
  onSaved,
}: {
  installId: number;
  equipmentId: number;
  answer: CoreHoleAnswer | null;
  onSaved: (v: InspectionView) => void;
}) {
  const [picked, setPicked] = useState<CoreHoleAnswer | null>(answer);
  const save = useMutation({
    mutationFn: (next: CoreHoleAnswer) =>
      saveInspectionCoreHole({ data: { installId, equipmentId, answer: next } }),
    onSuccess: (view) => onSaved(view),
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not save"),
  });

  useEffect(() => {
    setPicked(answer);
  }, [answer]);

  function choose(next: CoreHoleAnswer) {
    setPicked(next);
    if (next !== answer) save.mutate(next);
  }

  return (
    <div className="rounded-lg border border-border p-3" data-testid="core-hole-question">
      <p className="font-medium">{CORE_HOLE_QUESTION}</p>
      <p className="mt-1 text-xs text-muted-foreground" data-testid="core-hole-note">
        {CORE_HOLE_NOTE}
      </p>
      <div className="mt-3 grid grid-cols-2 gap-2">
        <Button
          type="button"
          data-testid="core-hole-yes"
          variant={picked === "yes" ? "default" : "outline"}
          className="h-14 text-base"
          aria-pressed={picked === "yes"}
          disabled={save.isPending}
          onClick={() => choose("yes")}
        >
          Yes
        </Button>
        <Button
          type="button"
          data-testid="core-hole-no"
          variant={picked === "no" ? "default" : "outline"}
          className="h-14 text-base"
          aria-pressed={picked === "no"}
          disabled={save.isPending}
          onClick={() => choose("no")}
        >
          No
        </Button>
      </div>
    </div>
  );
}

function ItemRow({
  installId,
  equipmentId,
  item,
  onSaved,
  coreNeeded,
  onStatusChange,
}: {
  installId: number;
  equipmentId: number;
  item: InspectionItem;
  onSaved: (v: InspectionView) => void;
  coreNeeded?: string | null;
  onStatusChange?: (status: string) => void;
}) {
  const [status, setStatus] = useState<string>(item.status);
  const [notes, setNotes] = useState(item.notes ?? "");
  const [error, setError] = useState<string | null>(null);
  const [caption, setCaption] = useState("");
  const [uploading, setUploading] = useState(false);
  const coreRef = useRef(coreNeeded);

  const save = useMutation({
    mutationFn: (next: { status: string; notes: string }) =>
      saveInspectionItem({
        data: { installId, equipmentId, category: item.category, status: next.status, notes: next.notes },
      }),
    onSuccess: (view) => onSaved(view),
    onError: (e) => {
      const message = e instanceof Error ? e.message : "Could not save";
      setError(message);
    },
  });

  function check(nextStatus: string, nextNotes: string, photoCount: number) {
    if (coreNeeded !== undefined) {
      return spacePassError({ status: nextStatus, notes: nextNotes, photoCount, coreNeeded });
    }
    return itemSaveError({ status: nextStatus, notes: nextNotes, photoCount });
  }

  function persist(nextStatus: string, nextNotes: string, photoCount = item.photos.length) {
    const err = check(nextStatus, nextNotes, photoCount);
    if (err) {
      setError(err);
      return;
    }
    setError(null);
    if (nextStatus === item.status && nextNotes.trim() === (item.notes ?? "").trim()) return;
    save.mutate({ status: nextStatus, notes: nextNotes });
  }

  useEffect(() => {
    const prev = coreRef.current;
    coreRef.current = coreNeeded;
    if (prev === coreNeeded) return;
    if (coreNeeded !== "yes" && coreNeeded !== "no") return;
    if (status !== "Pass" || item.status === "Pass") return;
    persist(status, notes);
    // Retry Space Pass once Yes/No lands. persist closes over the latest status and notes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coreNeeded]);

  const remove = useMutation({
    mutationFn: (photoId: number) => removeInspectionPhoto({ data: { installId, photoId } }),
    onSuccess: (view) => onSaved(view),
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not remove photo"),
  });

  async function upload(files: File[]) {
    const images = files.filter((f) => f.type.startsWith("image/"));
    if (!images.length) {
      if (files.length) toast.error("Drop an image file (JPG, PNG, HEIC…).");
      return;
    }
    setUploading(true);
    try {
      let view: InspectionView | null = null;
      for (const file of images) {
        const dataUrl = await fileToDataUrl(file);
        view = await addInspectionPhoto({
          data: { installId, equipmentId, category: item.category, dataUrl, caption: caption || null },
        });
      }
      if (!view) return;
      setCaption("");
      onSaved(view);
      const updated = view.machines
        .find((m) => m.equipmentId === equipmentId)
        ?.items.find((row) => row.category === item.category);
      if (status === "Pass" || status === "Fail") {
        persist(status, notes, updated?.photos.length ?? item.photos.length + 1);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not upload");
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="rounded-lg border border-border p-3" data-testid={`inspect-${item.category}`}>
      <div className="flex items-baseline justify-between gap-2">
        <p className="font-medium">{item.label}</p>
        <p className="text-[11px] text-muted-foreground">{item.photos.length} photo{item.photos.length === 1 ? "" : "s"}</p>
      </div>
      <p className="mt-0.5 text-xs text-muted-foreground">{item.hint}</p>
      <div className="mt-3 grid gap-3">
        <div
          role="group"
          aria-label={`${item.label} status`}
          data-testid={`inspect-status-${item.category}`}
          className="flex flex-wrap gap-1.5"
        >
          {INSPECTION_ITEM_STATUSES.map((s) => {
            const on = status === s;
            return (
              <button
                key={s}
                type="button"
                aria-pressed={on}
                data-testid={`inspect-choice-${item.category}-${s}`}
                className={cn(
                  "h-8 rounded-full px-2.5 text-xs font-medium",
                  on ? "bg-ink text-ink-foreground" : "bg-secondary text-foreground",
                )}
                onClick={() => {
                  setStatus(s);
                  onStatusChange?.(s);
                  persist(s, notes);
                }}
              >
                {s}
              </button>
            );
          })}
        </div>
        <Textarea
          aria-label={`${item.label} notes`}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          onBlur={() => persist(status, notes)}
          placeholder="Notes (optional)"
          className="min-h-24 text-base"
        />
      </div>
      {error ? <p className="mt-2 text-sm text-destructive">{error}</p> : null}
      <AddPhotoButton
        category={item.category}
        label={item.label}
        uploading={uploading}
        onFiles={(files) => void upload(files)}
      />
      {item.photos.length ? (
        <ul className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
          {item.photos.map((photo) => (
            <PhotoTile key={photo.id} photo={photo} pending={remove.isPending} onRemove={() => remove.mutate(photo.id)} />
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-[11px] text-muted-foreground">Pass or Fail needs a photo of this machine.</p>
      )}
    </div>
  );
}

/**
 * At the top of the machine list (Chuy, 12/3): what the site still needs, so a tech can see it before driving out.
 * Failed checks with their notes and photos (a tap opens them full screen), then checks nobody has marked yet, and a
 * button for every photo of the visit.
 */
function NeededSummary({
  needed,
  photoTotal,
  onPhotos,
}: {
  needed: NeededMachine[];
  photoTotal: number;
  onPhotos: (at: { equipmentId?: number; photoId?: number }) => void;
}) {
  if (!needed.length && !photoTotal) return null;
  const failed = needed.some((m) => m.failed.length);
  return (
    <div className="mx-4 mt-4 rounded-lg border border-border bg-muted/40 p-3" data-testid="inspection-needed">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium">{needed.length ? "What's needed" : "Nothing failed or left to check"}</h2>
        {photoTotal ? (
          <Button type="button" size="sm" variant="outline" onClick={() => onPhotos({})} data-testid="inspection-all-photos">
            <Images className="size-4" />
            All photos ({photoTotal})
          </Button>
        ) : null}
      </div>
      {needed.length ? (
        <ul className="mt-2 space-y-3">
          {needed.map((m) => (
            <li key={m.equipmentId} data-testid={`needed-${m.equipmentId}`}>
              <p className="text-sm font-medium">{m.machine}</p>
              {m.failed.map((f) => (
                <div key={f.check} className="mt-1.5 rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-2" data-testid="needed-failed">
                  <p className="text-sm">
                    <span className="font-medium text-destructive">Failed:</span> {f.check}
                  </p>
                  {f.notes ? <p className="mt-0.5 text-xs whitespace-pre-line text-muted-foreground">{f.notes}</p> : null}
                  {f.photoIds.length ? (
                    <button
                      type="button"
                      className="mt-1.5 inline-flex h-9 items-center gap-1.5 rounded-md text-xs font-medium text-primary underline-offset-4 hover:underline"
                      onClick={() => onPhotos({ equipmentId: m.equipmentId, photoId: f.photoIds[0] })}
                      data-testid="needed-photos"
                    >
                      <Images className="size-4" />
                      {f.photoIds.length === 1 ? "See the photo" : `See ${f.photoIds.length} photos`}
                    </button>
                  ) : null}
                </div>
              ))}
              {m.notChecked.length ? (
                <p className="mt-1 text-xs text-muted-foreground" data-testid="needed-not-checked">
                  Not checked yet: {m.notChecked.join(", ")}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {needed.length && !failed ? <p className="mt-2 text-xs text-muted-foreground">Nothing has failed so far.</p> : null}
    </div>
  );
}

function PhotoTile({
  photo,
  onRemove,
  pending,
}: {
  photo: InspectionPhoto;
  onRemove: () => void;
  pending?: boolean;
}) {
  const openPhotos = useContext(PhotosCtx);
  return (
    <li className="overflow-hidden rounded-md border border-border">
      {/* A tap shows it full screen, with this machine's other photos a swipe away. */}
      <button
        type="button"
        className="block w-full cursor-zoom-in focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
        aria-label={`See ${photo.caption || `${photo.category} photo`} full screen`}
        onClick={() => openPhotos?.({ equipmentId: photo.equipmentId, photoId: photo.id })}
        data-testid="inspect-photo-open"
      >
        <img src={photo.dataUrl} alt={photo.caption || `${photo.category} photo`} className="h-24 w-full object-cover" />
      </button>
      <div className="flex items-start justify-between gap-1 px-2 py-1.5">
        <p className="min-w-0 text-[11px] text-muted-foreground">
          <span className="block truncate text-foreground">{photo.caption || "Photo"}</span>
          {[photo.uploadedBy, formatPingTime(photo.uploadedAt)].filter(Boolean).join(" · ")}
        </p>
        <a
          href={photo.dataUrl}
          download={photoFileName(photo)}
          className="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label="Download photo"
          title="Download"
          data-testid="inspect-photo-download"
        >
          <Download className="size-3.5" />
        </a>
        <button type="button" className="shrink-0 text-muted-foreground hover:text-foreground" aria-label="Remove photo" disabled={pending} onClick={onRemove}>
          <Trash2 className="size-3.5" />
        </button>
      </div>
    </li>
  );
}

/**
 * One "Add photo" control per inspection item. Tapping it asks Camera or Library,
 * and the picked photo attaches to this utility on this machine.
 */
function AddPhotoButton({
  category,
  label,
  uploading,
  onFiles,
}: {
  category: string;
  label: string;
  uploading: boolean;
  onFiles: (files: File[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [over, setOver] = useState(false);
  const cameraRef = useRef<HTMLInputElement>(null);
  const libraryRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function away(e: PointerEvent) {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    }
    function esc(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  function pick(input: HTMLInputElement | null) {
    setOpen(false);
    input?.click();
  }

  const onChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    onFiles(Array.from(e.target.files ?? []));
    e.target.value = "";
  };
  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes("Files");

  return (
    <div
      ref={boxRef}
      className={cn("relative mt-3 rounded-md", over && "ring-2 ring-primary ring-offset-2 ring-offset-card")}
      data-testid={`inspect-drop-${category}`}
      onDragEnter={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragOver={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        if (!over) setOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        if (uploading) return;
        onFiles(Array.from(e.dataTransfer.files ?? []));
      }}
    >
      <button
        type="button"
        disabled={uploading}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid={`inspect-add-photo-${category}`}
        onClick={() => setOpen((v) => !v)}
        className="flex h-12 w-full items-center justify-center gap-2 rounded-md bg-primary text-base font-medium text-primary-foreground disabled:opacity-60"
      >
        <ImagePlus className="size-5" />
        {uploading ? "Uploading…" : over ? `Drop to add to ${label}` : "Add photo"}
      </button>
      <p className="mt-1 hidden text-center text-[11px] text-muted-foreground sm:block">or drag a photo from your computer onto this button</p>
      {open ? (
        <div
          role="menu"
          aria-label={`Add a ${label} photo`}
          className="absolute inset-x-0 top-full z-20 mt-1 overflow-hidden rounded-lg border border-border bg-popover shadow-[var(--shadow-lift)]"
        >
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-3 px-4 py-3 text-left text-sm hover:bg-muted"
            onClick={() => pick(cameraRef.current)}
          >
            <Camera className="size-4 text-primary" />
            <span>
              <span className="block font-medium">Camera</span>
              <span className="text-xs text-muted-foreground">Take a photo now</span>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-3 border-t border-border px-4 py-3 text-left text-sm hover:bg-muted"
            onClick={() => pick(libraryRef.current)}
          >
            <Images className="size-4 text-primary" />
            <span>
              <span className="block font-medium">Choose from library</span>
              <span className="text-xs text-muted-foreground">Use a photo you already took</span>
            </span>
          </button>
        </div>
      ) : null}
      <input
        ref={cameraRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        data-testid={`inspect-photo-${category}`}
        onChange={onChange}
      />
      <input
        ref={libraryRef}
        type="file"
        accept="image/*"
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        data-testid={`inspect-library-${category}`}
        multiple
        onChange={onChange}
      />
    </div>
  );
}
