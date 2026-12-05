import { useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, FileUp, Receipt } from "lucide-react";
import { toast } from "sonner";
import { applyBillingBackfill, listBillingBackfillRuns, previewBillingBackfill, type BackfillFile, type BackfillPreview, type BackfillRun } from "@/lib/ops/billing-backfill-api";
import { BACKFILL_KIND_LABEL, BACKFILL_STATUS_LABEL, invoiceChangeText, sheetColumnsNote, type BackfillInvoicePlan, type BackfillPlan, type BackfillStatus } from "@/lib/ops/billing-backfill";
import { chargesTotal } from "@/lib/ops/charges";
import { discountLabel } from "@/lib/ops/discount";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { SelectField } from "@/components/ui/select-field";
import { cn } from "@/lib/utils";
import { ActionButton } from "./desk-charts";
import { OpenLink } from "./open-link";
import { InvoiceStatusBadge } from "./ticket-invoices";
import { ShowMoreButton, useShowMore } from "./show-more";

/*
 * Admin: Billing Backfill (NetSuite), on Tickets → Import (Grok's billing request through Chuy, 10/28; installs and
 * PMs since 11/5). Drop the charges file and/or the invoices file; the preview shows, per WO, what it goes on (ticket,
 * TLC, install or PM), the charges now and from NetSuite, the Sales Order, each invoice (will write, already there or
 * skipped, and why) and the amount check. Nothing is written until Write; a record already invoiced only gets its
 * invoice records. Each Write is logged as a run. The rules are in billing-backfill.ts.
 */

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read that file."));
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

const money = (v: number | null | undefined) => (v == null ? "—" : v.toLocaleString("en-US", { style: "currency", currency: "USD" }));
const n = (v: number) => v.toLocaleString("en-US");

const STATUS_TONE: Record<BackfillStatus, "success" | "warn" | "outline" | "danger"> = {
  write: "success",
  invoices: "warn",
  same: "outline",
  skip: "danger",
};

type Show = "changes" | "warnings" | "skip" | "same" | "all";

const SHOW_LABEL: Record<Show, string> = {
  changes: "Will write",
  warnings: "With warnings",
  skip: "Skipped",
  same: "Already there",
  all: "Every WO",
};

const plural = (count: number, one: string, many = `${one}s`) => `${n(count)} ${count === 1 ? one : many}`;

/** "3 tickets, 1 install and 2 PMs": what a run wrote. */
function recordsText(a: { tickets: number; installs: number; pms: number }): string {
  const parts = [a.tickets ? plural(a.tickets, "ticket") : null, a.installs ? plural(a.installs, "install") : null, a.pms ? plural(a.pms, "PM") : null].filter(
    (s): s is string => !!s,
  );
  if (!parts.length) return "no records";
  return parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

function shown(p: BackfillPlan, show: Show): boolean {
  if (show === "all") return true;
  if (show === "changes") return p.status === "write" || p.status === "invoices";
  if (show === "warnings") return p.warnings.length > 0;
  return p.status === show;
}

export function BillingBackfillButton() {
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState<BackfillFile[]>([]);
  const [preview, setPreview] = useState<BackfillPreview | null>(null);
  const [skip, setSkip] = useState<Set<string>>(new Set());
  const [show, setShow] = useState<Show>("changes");

  const read = useMutation({
    mutationFn: async (list: File[]) => {
      const picked = await Promise.all(list.slice(0, 2).map(async (f) => ({ name: f.name, base64: await fileToBase64(f) })));
      return { picked, p: await previewBillingBackfill({ data: { files: picked } }) };
    },
    onSuccess: ({ picked, p }) => {
      setFiles(picked);
      setPreview(p);
      // A row NetSuite bills to another account starts unticked (11/15).
      setSkip(heldKeys(p));
      setShow(p.counts.write + p.counts.invoices ? "changes" : "all");
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not read the files"),
  });
  const write = useMutation({
    mutationFn: () =>
      applyBillingBackfill({
        data: { files, hash: preview!.hash, skip: [...skip], approve: plans.filter((p) => p.hold && !skip.has(p.key)).map((p) => p.key) },
      }),
    onSuccess: (r) => {
      const a = r.applied ?? { tickets: 0, installs: 0, pms: 0, lines: 0, invoices: 0 };
      toast.success(`Billing Backfill saved: ${recordsText(a)}, ${plural(a.lines, "charge line")}, ${plural(a.invoices, "invoice")}`);
      setPreview(r);
      setSkip(heldKeys(r));
      setShow("all");
      for (const key of [
        "jobs",
        "job",
        "charges",
        "ticket-billing",
        "record-billing",
        "billing-invoices",
        "tickets-window",
        "invoice",
        "activity",
        "parts-profit",
        "billing-backfill-runs",
      ]) {
        void qc.invalidateQueries({ queryKey: [key] });
      }
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not save"),
  });
  const runs = useQuery({ queryKey: ["billing-backfill-runs"], queryFn: () => listBillingBackfillRuns(), enabled: open });

  const plans = useMemo(() => preview?.plans ?? [], [preview]);
  const list = useMemo(() => plans.filter((p) => shown(p, show)), [plans, show]);
  const paged = useShowMore(list, `${preview?.hash}:${show}`, 60);
  const writable = plans.filter((p) => (p.status === "write" || p.status === "invoices") && !skip.has(p.key));

  function close() {
    setOpen(false);
    setPreview(null);
    setFiles([]);
    setSkip(new Set());
  }

  return (
    <>
      <ActionButton icon={Receipt} menuLabel="Billing Backfill (NetSuite)" onClick={() => setOpen(true)} data-testid="backfill-open">
        Billing Backfill (NetSuite)
      </ActionButton>
      <Dialog open={open} onOpenChange={(o) => (o ? setOpen(true) : close())}>
        <DialogContent className="max-h-[92vh] max-w-6xl overflow-y-auto" data-testid="backfill">
          <DialogTitle>Billing Backfill (NetSuite)</DialogTitle>
          <DialogDescription>
            Drop NetSuite&apos;s charges file, invoices file, or both (CSV or Excel), keyed by WO. Each WO goes on its ticket, TLC, install or
            PM. A ticket not invoiced yet gets its charges (credits netted, the discount as NetSuite&apos;s header discount), then its Sales
            Order and billed date, then its invoices; one already invoiced only gets its invoice records: number, status, total and amount
            remaining. An install or a PM gets NetSuite&apos;s lines for the WO, its Sales Order and its invoices on every run: they are kept as
            billed beside its own invoice, never in Export Billing. An invoice on the record already is never added twice. Merged records,
            PMs stacked on a ticket and Walk-In are skipped.
          </DialogDescription>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant={preview ? "outline" : "default"} disabled={read.isPending || write.isPending} onClick={() => input.current?.click()}>
              <FileUp className="size-4" />
              {read.isPending ? "Reading…" : preview ? "Pick Other Files" : "Pick One Or Two Files"}
            </Button>
            <input
              ref={input}
              type="file"
              multiple
              accept=".csv,text/csv,.xlsx,.xls"
              className="sr-only"
              tabIndex={-1}
              aria-hidden
              data-testid="backfill-file"
              onChange={(e) => {
                const list = [...(e.target.files ?? [])];
                e.target.value = "";
                if (list.length > 2) toast.error("Pick at most two files: charges and invoices.");
                if (list.length) read.mutate(list);
              }}
            />
            {preview ? (
              <span className="text-xs text-muted-foreground" data-testid="backfill-sheets">
                {/* Rows without a WO, each file's own (12/4): one total after the last file read as that file's. */}
                {preview.sheets.map((s) => `${s.file}: ${s.kind}, ${n(s.rows)} rows${s.skipped ? ` (${n(s.skipped)} without a WO)` : ""}`).join(" · ")}
                {preview.ignored.length ? ` · not read (no WO column): ${preview.ignored.join(", ")}` : ""}
              </span>
            ) : null}
          </div>
          {preview ? (
            // How each file was read (12/3): the columns used, the ones not, and a missing Invoice status said once.
            <ul className="mt-1 space-y-0.5 text-[11px] text-muted-foreground" data-testid="backfill-columns">
              {preview.sheets.map((s) => (
                <li key={`${s.file}/${s.sheet}`} className={cn("break-words", s.missing.length || s.warnings.length ? "text-destructive" : "")}>
                  <span className="font-medium">{s.file}:</span> {sheetColumnsNote(s)}
                </li>
              ))}
            </ul>
          ) : null}

          {preview ? (
            <>
              <div className="mt-3 flex flex-wrap gap-1.5 text-sm" data-testid="backfill-counts">
                <Badge variant="success">Will write {n(preview.counts.write)}</Badge>
                <Badge variant="warn">Will write: invoices only {n(preview.counts.invoices)}</Badge>
                <Badge variant="outline">Already there {n(preview.counts.same)}</Badge>
                {preview.counts.skip ? <Badge variant="danger">Skipped {n(preview.counts.skip)}</Badge> : null}
                {preview.counts.invoicesNew + preview.counts.invoicesUpdated ? (
                  <Badge variant="success" data-testid="backfill-invoice-counts">
                    Invoices: {n(preview.counts.invoicesNew)} new · {n(preview.counts.invoicesUpdated)} to update
                  </Badge>
                ) : null}
                {preview.counts.doubleBill ? <Badge variant="danger">Possible double bills {n(preview.counts.doubleBill)}</Badge> : null}
                {preview.counts.nsMismatch ? <Badge variant="warn">NetSuite ≠ charges {n(preview.counts.nsMismatch)}</Badge> : null}
                {preview.counts.corrigoMismatch ? <Badge variant="warn">Corrigo ≠ NetSuite {n(preview.counts.corrigoMismatch)}</Badge> : null}
                {preview.counts.held ? (
                  <Badge variant="warn" data-testid="backfill-held-count">
                    Another account in NetSuite {n(preview.counts.held)}
                  </Badge>
                ) : null}
                {preview.applied ? (
                  <Badge variant="ink" data-testid="backfill-applied">
                    Saved: {recordsText(preview.applied)} · {plural(preview.applied.lines, "line")} · {plural(preview.applied.invoices, "invoice")}
                  </Badge>
                ) : null}
              </div>
              {preview.counts.write + preview.counts.invoices ? (
                <p className="mt-1.5 text-xs text-muted-foreground" data-testid="backfill-by-kind">
                  Writes go on{" "}
                  {[
                    preview.counts.byKind.service ? plural(preview.counts.byKind.service, "ticket") : null,
                    preview.counts.byKind.tlc ? plural(preview.counts.byKind.tlc, "TLC") : null,
                    preview.counts.byKind.install ? plural(preview.counts.byKind.install, "install") : null,
                    preview.counts.byKind.pm ? plural(preview.counts.byKind.pm, "PM") : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  .
                </p>
              ) : null}
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <SelectField value={show} onChange={(e) => setShow(e.target.value as Show)} className="h-9 w-48" aria-label="Show" data-testid="backfill-show">
                  {(Object.keys(SHOW_LABEL) as Show[]).map((s) => (
                    <option key={s} value={s}>
                      {SHOW_LABEL[s]}
                    </option>
                  ))}
                </SelectField>
                <span className="text-xs text-muted-foreground">
                  {n(list.length)} of {n(plans.length)} WOs. Untick a WO to leave it out.
                </span>
              </div>
              <div className="mt-3 overflow-x-auto rounded-xl border border-border">
                <table className="w-full min-w-[60rem] text-left text-sm" data-testid="backfill-table">
                  <thead className="bg-card text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                    <tr>
                      <th className="w-8 px-2 py-2" />
                      <th className="px-3 py-2">WO · Record</th>
                      <th className="px-3 py-2">Charges (after discount)</th>
                      <th className="px-3 py-2">Sales Order</th>
                      <th className="px-3 py-2">Invoices</th>
                      <th className="px-3 py-2">Amount check</th>
                    </tr>
                  </thead>
                  <tbody>
                    {paged.visible.map((p) => (
                      <PlanRow
                        key={p.key}
                        p={p}
                        on={!skip.has(p.key)}
                        disabled={write.isPending || !!preview.applied}
                        onToggle={(on) =>
                          setSkip((cur) => {
                            const next = new Set(cur);
                            if (on) next.delete(p.key);
                            else next.add(p.key);
                            return next;
                          })
                        }
                      />
                    ))}
                    {!list.length ? (
                      <tr>
                        <td colSpan={6} className="px-3 py-6 text-muted-foreground">
                          Nothing in this view.
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
                <ShowMoreButton remaining={paged.remaining} onClick={paged.showMore} label="WOs" />
              </div>
              <div className="mt-4 flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
                <span className="mr-auto text-xs text-muted-foreground">
                  Nothing is written until you press Write. Everything is written in one go, or nothing is.
                </span>
                <Button type="button" variant="outline" disabled={write.isPending} onClick={close} data-testid="backfill-cancel">
                  {preview.applied ? "Close" : "Cancel"}
                </Button>
                {preview.applied ? null : (
                  <Button type="button" disabled={write.isPending || !writable.length} onClick={() => write.mutate()} data-testid="backfill-write">
                    {write.isPending ? "Writing…" : `Write ${n(writable.length)} WO${writable.length === 1 ? "" : "s"}${invoiceCountText(writable)}`}
                  </Button>
                )}
              </div>
            </>
          ) : null}
          <PastRuns runs={runs.data} loading={runs.isLoading} />
        </DialogContent>
      </Dialog>
    </>
  );
}

/** The rows held for approval: NetSuite bills another account than the card's (11/15). */
const heldKeys = (p: BackfillPreview) => new Set(p.plans.filter((x) => x.hold).map((x) => x.key));

function linesText(lines: { qty: number; rate: number }[] | null, net: number | null) {
  if (!lines) return "—";
  return `${lines.length} line${lines.length === 1 ? "" : "s"} · ${money(net)}`;
}

function PlanRow({ p, on, disabled, onToggle }: { p: BackfillPlan; on: boolean; disabled: boolean; onToggle: (on: boolean) => void }) {
  const [more, setMore] = useState(false);
  const can = p.status === "write" || p.status === "invoices";
  return (
    <>
      <tr className={cn("border-t border-border align-top", p.status === "skip" && "bg-destructive/5", p.amounts.doubleBill && "bg-destructive/10")} data-testid="backfill-row">
        <td className="px-2 py-2">
          <input
            type="checkbox"
            className="mt-1 size-4 accent-primary"
            checked={can && on}
            disabled={!can || disabled}
            aria-label={`Write ${p.wo}`}
            onChange={(e) => onToggle(e.target.checked)}
          />
        </td>
        <td className="px-3 py-2">
          <span className="font-medium whitespace-nowrap">{p.wo}</span>
          <Badge size="tight" variant={STATUS_TONE[p.status]} className="ml-1.5" data-testid="backfill-status">
            {BACKFILL_STATUS_LABEL[p.status]}
          </Badge>
          {p.hold && can ? (
            <span className="mt-1 block text-xs font-medium text-warning" data-testid="backfill-hold">
              {p.hold}. Left unticked: tick it to write.
            </span>
          ) : null}
          {p.kind && p.recordId ? (
            <>
              <Badge size="tight" variant="outline" className="ml-1" data-testid="backfill-kind">
                {BACKFILL_KIND_LABEL[p.kind]}
              </Badge>
              <OpenLink entityType={p.kind} id={p.recordId} className="mt-0.5 block text-xs text-primary underline-offset-2 hover:underline">
                {BACKFILL_KIND_LABEL[p.kind]} #{p.recordId} · {p.customer || "no account"}{p.walkInName ? ` (NetSuite: Walk - In:${p.walkInName})` : ""}
              </OpenLink>
            </>
          ) : null}
          {p.reason ? <span className="mt-0.5 block max-w-xs text-xs text-destructive">{p.reason}</span> : null}
        </td>
        <td className="px-3 py-2 text-xs">
          {p.status === "skip" ? (
            "—"
          ) : (
            <>
              <span className="block">Now: {linesText(p.charges.current, p.charges.currentNet)}</span>
              {p.charges.next ? (
                <span className={cn("block", p.charges.change ? "font-medium text-foreground" : "text-muted-foreground")}>
                  NetSuite: {linesText(p.charges.next, p.charges.nextNet)}
                  {p.charges.nextDiscount ? ` · ${discountLabel(p.charges.nextDiscount)}` : ""}
                  {p.charges.change ? "" : " (same)"}
                </span>
              ) : p.locked ? (
                <span className="block text-muted-foreground">Kept (locked)</span>
              ) : null}
              {p.charges.next || p.charges.current.length ? (
                <button type="button" className="mt-0.5 inline-flex items-center gap-0.5 text-primary" onClick={() => setMore((v) => !v)}>
                  Lines <ChevronDown className={cn("size-3 transition-transform", more && "rotate-180")} />
                </button>
              ) : null}
            </>
          )}
        </td>
        <td className="px-3 py-2 text-xs">
          {p.status === "skip" ? (
            "—"
          ) : p.so.change ? (
            <span className="font-medium">
              {p.so.current || "none"} → {p.so.next}
              {p.so.billedOn ? <span className="block font-normal whitespace-nowrap text-muted-foreground">billed {p.so.billedOn}</span> : null}
            </span>
          ) : (
            <span className="text-muted-foreground">{p.so.current || "none"}</span>
          )}
          {p.so.note ? <span className="mt-0.5 block text-muted-foreground">{p.so.note}</span> : null}
        </td>
        <td className="px-3 py-2 text-xs">
          <ul className="space-y-1">
            {p.invoices.map((i) => (
              <li key={i.invoice} className="flex flex-wrap items-center gap-1">
                <span className="font-medium">{i.invoice}</span>
                <InvoiceStatusBadge status={i.status} />
                <span className="tabular">{money(i.total)}</span>
                <InvoiceOutcome i={i} />
              </li>
            ))}
            {!p.invoices.length ? <li className="text-muted-foreground">—</li> : null}
          </ul>
        </td>
        <td className="px-3 py-2 text-xs">
          {p.status === "skip" ? null : (
            <span className="block tabular">
              {p.amounts.kdSource === "none"
                ? "No charges to check"
                : `${p.amounts.kdSource === "katzdesk" ? "KatzDesk invoice" : p.amounts.kdSource === "netsuite" ? "NetSuite lines" : "KD"} ${money(p.amounts.kd)}`}{" "}
              · NS{" "}
              {money(p.amounts.netsuite)}
              {p.amounts.corrigo != null ? ` · Corrigo ${money(p.amounts.corrigo)}` : ""}
            </span>
          )}
          {p.amounts.doubleBill ? <Badge variant="danger" className="mt-1">Possible double bill</Badge> : null}
          {p.warnings.filter((w) => !/^Possible double bill/.test(w)).map((w) => (
            <span key={w} className="mt-0.5 block max-w-xs text-warning">
              {w}
            </span>
          ))}
        </td>
      </tr>
      {more ? (
        <tr className="border-t border-dashed border-border bg-muted/30">
          <td />
          <td colSpan={5} className="px-3 py-2">
            <div className="grid gap-3 text-xs md:grid-cols-2">
              <LineList title={p.kind === "install" || p.kind === "pm" ? `NetSuite's lines on the ${p.kind === "pm" ? "PM" : "install"} now` : "On the ticket now"} lines={p.charges.current} />
              {p.charges.next ? <LineList title="From NetSuite" lines={p.charges.next} /> : null}
            </div>
          </td>
        </tr>
      ) : null}
    </>
  );
}

function LineList({ title, lines }: { title: string; lines: { item: string; description: string; qty: number; rate: number }[] }) {
  return (
    <div>
      <p className="font-medium text-muted-foreground">
        {title} · {money(chargesTotal(lines))} before discount
      </p>
      <ul className="mt-1 space-y-0.5">
        {lines.map((l, i) => (
          <li key={i} className="flex justify-between gap-2">
            <span className="min-w-0 truncate">
              {l.item}
              {l.description ? <span className="text-muted-foreground"> · {l.description}</span> : null}
            </span>
            <span className="shrink-0 tabular">
              {l.qty} × {money(l.rate)}
            </span>
          </li>
        ))}
        {!lines.length ? <li className="text-muted-foreground">No lines</li> : null}
      </ul>
    </div>
  );
}

/** " · 2 new invoices, 1 update" for the WOs ticked to write (Grok, 12/3); nothing when they write no invoices. */
function invoiceCountText(plans: BackfillPlan[]): string {
  const inv = plans.flatMap((p) => p.invoices);
  const added = inv.filter((i) => i.change === "new").length;
  const updated = inv.filter((i) => i.change === "updated").length;
  const parts = [added ? `${n(added)} new invoice${added === 1 ? "" : "s"}` : "", updated ? `${n(updated)} update${updated === 1 ? "" : "s"}` : ""].filter(Boolean);
  return parts.length ? ` · ${parts.join(", ")}` : "";
}

/** One invoice's outcome: will write (new), will update (what NetSuite changed), already there, or skipped, and why. */
function InvoiceOutcome({ i }: { i: BackfillInvoicePlan }) {
  const text =
    i.change === "new"
      ? "will write · new"
      : i.change === "updated"
        ? `will update · ${invoiceChangeText(i) || "date, SO or location"}`
        : i.change === "skip"
          ? "skipped"
          : "already there";
  return (
    <span className={cn("text-[11px]", i.change === "new" || i.change === "updated" ? "font-medium text-primary" : i.change === "skip" ? "text-destructive" : "text-muted-foreground")} data-testid="backfill-invoice-outcome">
      {text}
      {i.note ? <span className="block max-w-xs font-normal text-muted-foreground">{i.note}</span> : null}
    </span>
  );
}

const when = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Chicago" });
};

/** The latest Writes: who, when, the files and what each wrote. */
function PastRuns({ runs, loading }: { runs: BackfillRun[] | undefined; loading: boolean }) {
  return (
    <section className="mt-4 border-t border-border pt-3" data-testid="backfill-runs">
      <h3 className="text-[11px] font-medium tracking-[0.14em] text-muted-foreground uppercase">Past runs</h3>
      {loading ? (
        <p className="mt-1 text-xs text-muted-foreground">Loading…</p>
      ) : !runs?.length ? (
        <p className="mt-1 text-xs text-muted-foreground">No Writes yet.</p>
      ) : (
        <ul className="mt-1 space-y-0.5 text-xs">
          {runs.slice(0, 5).map((r) => (
            <li key={r.id} className="flex flex-wrap gap-x-2" data-testid="backfill-run">
              <span className="font-medium">{when(r.at)}</span>
              <span className="text-muted-foreground">{r.by ?? "Admin"}</span>
              {r.files ? <span className="min-w-0 break-words text-muted-foreground">{r.files}</span> : null}
              <span>
                {r.wos != null ? `${plural(r.wos, "WO")} · ` : ""}
                {r.written
                  ? `wrote ${recordsText(r.written)}, ${plural(r.written.lines, "line")}, ${plural(r.written.invoices, "invoice")}${
                      r.written.invoicesNew != null && r.written.invoicesUpdated != null ? ` (${n(r.written.invoicesNew)} new, ${n(r.written.invoicesUpdated)} updated)` : ""
                    }`
                  : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
