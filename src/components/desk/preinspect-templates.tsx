import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { InspectionView } from "@/lib/ops/inspection-api";
import {
  applyPreinspectTemplate,
  deletePreinspectTemplate,
  getPreinspectTemplates,
  previewPreinspectTemplate,
  savePreinspectTemplate,
  type PreinspectTemplate,
  type TemplateApplyMachine,
} from "@/lib/ops/preinspect-templates";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input, Label } from "@/components/ui/input";

/**
 * Save as template / Apply template on the Pre-Inspection machine list (Grok through Chuy, approved by Jesus 12/4).
 * A template keeps a site's machines, checks and photos; Apply fills another install's empty checks by model.
 */
export function TemplateActions({ view, onSaved }: { view: InspectionView; onSaved: (v: InspectionView) => void }) {
  const [saving, setSaving] = useState(false);
  const [applying, setApplying] = useState(false);
  return (
    <div className="flex flex-wrap gap-2 px-4 pt-2" data-testid="template-actions">
      <Button type="button" size="sm" variant="outline" className="max-sm:h-10" disabled={!view.machines.length} onClick={() => setSaving(true)} data-testid="template-save-open">
        Save as template
      </Button>
      <Button type="button" size="sm" variant="outline" className="max-sm:h-10" disabled={!view.machines.length} onClick={() => setApplying(true)} data-testid="template-apply-open">
        Apply template
      </Button>
      {saving ? <SaveTemplate view={view} onClose={() => setSaving(false)} /> : null}
      {applying ? <ApplyTemplate view={view} onClose={() => setApplying(false)} onSaved={onSaved} /> : null}
    </div>
  );
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function SaveTemplate({ view, onClose }: { view: InspectionView; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(view.customer);
  const photos = view.machines.reduce((n, m) => n + m.photoCount, 0);
  const save = useMutation({
    mutationFn: () => savePreinspectTemplate({ data: { installId: view.installId, name } }),
    onSuccess: (t) => {
      toast.success(`Saved template "${t.name}"`);
      void qc.invalidateQueries({ queryKey: ["preinspect-templates"] });
      onClose();
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not save the template"),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md" data-testid="template-save-dialog">
        <DialogTitle>Save as Template</DialogTitle>
        <DialogDescription>
          Saves this site's {plural(view.machines.length, "machine")}: each one's model, New or Existing, core-hole answer, note, each check's status and
          notes, and {plural(photos, "photo")} (copied). The inspector, date, site contact, notes, override and serials stay with this install. Anyone on
          the desk can use it on another install.
        </DialogDescription>
        <form
          className="mt-3 grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) save.mutate();
          }}
        >
          <div className="grid gap-1">
            <Label htmlFor="template-name">Name</Label>
            <Input id="template-name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} autoFocus data-testid="template-name" />
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose} disabled={save.isPending}>
              Cancel
            </Button>
            <Button type="submit" disabled={!name.trim() || save.isPending} data-testid="template-save">
              {save.isPending ? "Saving…" : "Save template"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ApplyTemplate({ view, onClose, onSaved }: { view: InspectionView; onClose: () => void; onSaved: (v: InspectionView) => void }) {
  const [picked, setPicked] = useState<PreinspectTemplate | null>(null);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[85vh] max-w-lg overflow-y-auto" data-testid="template-apply-dialog">
        {picked ? (
          <ApplyConfirm view={view} template={picked} onBack={() => setPicked(null)} onClose={onClose} onSaved={onSaved} />
        ) : (
          <TemplatePicker onPick={setPicked} onClose={onClose} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function TemplatePicker({ onPick, onClose }: { onPick: (t: PreinspectTemplate) => void; onClose: () => void }) {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["preinspect-templates"], queryFn: () => getPreinspectTemplates() });
  const [deleting, setDeleting] = useState<number | null>(null);
  const remove = useMutation({
    mutationFn: (templateId: number) => deletePreinspectTemplate({ data: { templateId } }),
    onSuccess: () => {
      toast.success("Template deleted");
      setDeleting(null);
      void qc.invalidateQueries({ queryKey: ["preinspect-templates"] });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not delete the template"),
  });
  return (
    <>
      <DialogTitle>Apply a Template</DialogTitle>
      <DialogDescription>Pick a saved site. You'll see what it fills before anything changes.</DialogDescription>
      {list.isLoading ? <p className="mt-3 text-sm text-muted-foreground">Loading templates…</p> : null}
      {list.isError ? (
        <p className="mt-3 text-sm text-destructive" data-testid="template-list-error">
          {list.error instanceof Error ? list.error.message : "Could not load the templates."}
        </p>
      ) : null}
      {list.data && !list.data.length ? (
        <p className="mt-3 text-sm text-muted-foreground" data-testid="template-none">
          No templates yet. Use Save as template on a pre-inspected install first.
        </p>
      ) : null}
      {list.data?.length ? (
      <ul className="mt-3 divide-y divide-border rounded-md border border-border" data-testid="template-list">
        {list.data.map((t) => (
          <li key={t.id} className="flex flex-wrap items-center gap-2 px-3 py-2" data-testid={`template-${t.id}`}>
            <span className="min-w-0 flex-1">
              <span className="block font-medium break-words">{t.name}</span>
              <span className="block text-xs text-muted-foreground break-words">
                {plural(t.machines.length, "machine")} · {plural(t.photoCount, "photo")}
                {t.createdByName ? ` · saved by ${t.createdByName}` : ""}
              </span>
            </span>
            {deleting === t.id ? (
              <span className="flex items-center gap-2">
                <span className="text-xs">Delete it?</span>
                <Button type="button" size="sm" variant="destructive" className="max-sm:h-10" disabled={remove.isPending} onClick={() => remove.mutate(t.id)} data-testid={`template-delete-yes-${t.id}`}>
                  Delete
                </Button>
                <Button type="button" size="sm" variant="outline" className="max-sm:h-10" onClick={() => setDeleting(null)}>
                  Keep
                </Button>
              </span>
            ) : (
              <span className="flex items-center gap-2">
                {t.canDelete ? (
                  <Button type="button" size="sm" variant="ghost" className="max-sm:h-10" onClick={() => setDeleting(t.id)} data-testid={`template-delete-${t.id}`}>
                    Delete
                  </Button>
                ) : null}
                <Button type="button" size="sm" className="max-sm:h-10" onClick={() => onPick(t)} data-testid={`template-use-${t.id}`}>
                  Use
                </Button>
              </span>
            )}
          </li>
        ))}
      </ul>
      ) : null}
      <div className="mt-3 flex justify-end">
        <Button type="button" variant="outline" onClick={onClose}>
          Close
        </Button>
      </div>
    </>
  );
}

function fillText(m: TemplateApplyMachine): string {
  if (!m.fills.length) return "Nothing to fill";
  return m.fills
    .map(
      (f) =>
        `${f.label}: ${f.status === "Not inspected" ? `photos and notes only${f.held ? ` (${f.held})` : ""}` : f.status}${f.photoCount ? ` (${plural(f.photoCount, "photo")})` : ""}`,
    )
    .join(" · ");
}

function setText(m: TemplateApplyMachine): string {
  return [
    m.set.visitKind === "existing" ? "set to Existing (passed automatically)" : "",
    m.set.coreNeeded ? `core hole: ${m.set.coreNeeded === "yes" ? "Yes" : "No"}` : "",
    m.set.note ? `note: ${m.set.note}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function ApplyConfirm({
  view,
  template,
  onBack,
  onClose,
  onSaved,
}: {
  view: InspectionView;
  template: PreinspectTemplate;
  onBack: () => void;
  onClose: () => void;
  onSaved: (v: InspectionView) => void;
}) {
  const plan = useQuery({
    queryKey: ["preinspect-template-plan", template.id, view.installId],
    queryFn: () => previewPreinspectTemplate({ data: { templateId: template.id, installId: view.installId } }),
    // Always fresh: a reopened confirm never shows what the last Apply already filled.
    gcTime: 0,
    staleTime: 0,
  });
  const apply = useMutation({
    mutationFn: () => applyPreinspectTemplate({ data: { templateId: template.id, installId: view.installId } }),
    onSuccess: (next) => {
      toast.success(`Filled from "${template.name}"`);
      onSaved(next);
      onClose();
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not apply the template"),
  });
  const p = plan.data;
  return (
    <>
      <DialogTitle>Apply "{template.name}"?</DialogTitle>
      {plan.isLoading ? <DialogDescription>Checking what it fills…</DialogDescription> : null}
      {plan.isError ? <DialogDescription className="text-destructive">{plan.error instanceof Error ? plan.error.message : "Could not check the template."}</DialogDescription> : null}
      {p ? (
        <>
          <DialogDescription asChild>
            <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground" data-testid="template-confirm">
              {p.confirm}
            </p>
          </DialogDescription>
          {p.machines.length ? (
            <ul className="mt-3 space-y-2 text-sm" data-testid="template-plan">
              {p.machines.map((m) => (
                <li key={m.targetEquipmentId} className="rounded-md border border-border px-3 py-2">
                  <span className="block font-medium break-words">{m.targetName}</span>
                  <span className="block text-xs text-muted-foreground break-words">from the template's {m.templateName}</span>
                  <span className="mt-1 block break-words">{fillText(m)}</span>
                  {setText(m) ? (
                    <span className="line-clamp-3 block text-xs break-words" title={setText(m)}>
                      {setText(m)}
                    </span>
                  ) : null}
                  {m.skipped.length ? (
                    <span className="block text-xs text-muted-foreground break-words">
                      Left alone: {m.skipped.map((s) => `${s.label} (${s.why})`).join(", ")}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          {p.unmatchedTarget.length ? (
            <p className="mt-2 text-xs text-muted-foreground break-words" data-testid="template-unmatched-here">
              Here, with no machine on the template (left alone): {p.unmatchedTarget.map((u) => u.name).join(", ")}
            </p>
          ) : null}
          {p.unmatchedTemplate.length ? (
            <p className="mt-1 text-xs text-muted-foreground break-words" data-testid="template-unmatched-template">
              On the template, with no machine here (skipped): {p.unmatchedTemplate.map((u) => u.name).join(", ")}
            </p>
          ) : null}
          {!p.canApply ? (
            <p className="mt-2 text-sm text-destructive" data-testid="template-owner-only">
              This install is marked installed. Only the owner can apply a template to it.
            </p>
          ) : null}
        </>
      ) : null}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" onClick={onBack} disabled={apply.isPending}>
          Back
        </Button>
        <Button
          type="button"
          onClick={() => apply.mutate()}
          disabled={!p || !p.canApply || (!p.fills && !p.machines.some((m) => Object.keys(m.set).length)) || apply.isPending}
          data-testid="template-apply"
        >
          {apply.isPending ? "Applying…" : "Apply"}
        </Button>
      </div>
    </>
  );
}
