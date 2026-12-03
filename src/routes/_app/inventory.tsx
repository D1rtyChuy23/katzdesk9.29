import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ClipboardList, Download, Lock, LockOpen, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { downloadBase64 } from "@/components/desk/export-dialog";
import { HOUSTON, closeWarning, renameTechLocations, type SheetPlan } from "@/lib/ops/inventory";
import { locationKey } from "@/lib/ops/billing-rules";
import { SITE_LABEL } from "@/lib/ops/warehouse";
import { bookTabs, parseStockWorkbook, type SeedProblem, type SeedRow } from "@/lib/ops/inventory-seed";
import { getInventory, searchInventoryItems, setInventoryLocations, startInventoryCount, type InventoryState, type SheetSummary } from "@/lib/ops/inventory-api";
import { getInventoryModels, setInventoryModel, type ModelRow } from "@/lib/ops/inventory-models";
import { applyInventorySeed, previewInventorySeed, type SeedPreview } from "@/lib/ops/inventory-seed-api";
import { closeInventoryCount, getInventoryProgress, reopenInventoryCount, type Progress } from "@/lib/ops/inventory-progress";
import { exportInventoryCount } from "@/lib/ops/inventory-export";
import type { BillFirstRow } from "@/lib/ops/inventory-pulls";

export const Route = createFileRoute("/_app/inventory")({ component: Page });

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "");

/** The year-end count (Chuy, 12/1): start it, watch each sheet, and set it up. The phone sheets are one tap away. */
function Page() {
  const q = useQuery({ queryKey: ["inventory", "state"], queryFn: () => getInventory() });
  const s = q.data;
  return (
    <div>
      <header>
        <h1 className="font-display text-3xl font-medium tracking-tight">Inventory Count</h1>
        <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
          The year-end count: every warehouse and tech vehicle, counted on phones. Each sheet saves line by line with who counted it and when. When the count closes, the
          totals per item are what the admin enters in NetSuite.
        </p>
        <Link to="/parts" className="mt-1 inline-block text-sm underline underline-offset-2">
          Item Catalog
        </Link>
      </header>
      {q.isError ? <p className="mt-4 text-sm text-destructive">{errText(q.error)}</p> : null}
      {!s ? (
        q.isError ? null : <p className="mt-4 text-sm text-muted-foreground">Loading…</p>
      ) : s.count?.status === "open" ? (
        <OpenCount state={s} />
      ) : s.canAdmin ? (
        <div className="mt-6 grid gap-8">
          {s.count ? <LastCount state={s} /> : null}
          {/* Tie models first, so the parts room starts without the items counted on the equipment sheets (12/1); the
              locations shape the sheets, so they're set here too, before the start (review, 12/1). */}
          <ModelsSection />
          <LocationsSection state={s} />
          <StartCount state={s} />
        </div>
      ) : (
        <p className="mt-6 text-sm text-muted-foreground">No count is open.</p>
      )}
    </div>
  );
}

function StartCount({ state }: { state: InventoryState }) {
  const qc = useQueryClient();
  const [name, setName] = useState(`${new Date().getFullYear()} Year-End`);
  const [plans, setPlans] = useState<SheetPlan[]>(state.plans);
  useEffect(() => setPlans(state.plans), [state.plans]);
  const start = useMutation({
    mutationFn: () => startInventoryCount({ data: { name, sheets: plans } }),
    onSuccess: () => {
      toast.success("The count is open.");
      void qc.invalidateQueries({ queryKey: ["inventory"] });
    },
    onError: (e) => toast.error(errText(e)),
  });
  const set = (i: number, patch: Partial<SheetPlan>) => setPlans((ps) => ps.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  return (
    <section className="max-w-2xl rounded-md border p-4" data-testid="inventory-start">
      <h2 className="text-lg font-medium">Start a count</h2>
      <label className="mt-3 block text-sm font-medium">
        Name
        <Input value={name} onChange={(e) => setName(e.target.value)} className="mt-1 max-w-xs" />
      </label>
      <p className="mt-4 text-sm font-medium">Sheets</p>
      <ul className="mt-1 divide-y rounded-md border">
        {plans.map((p, i) => (
          <li key={`${p.kind}:${p.site ?? p.tech ?? p.name}`} className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
            <label className="flex min-w-0 flex-1 items-center gap-2">
              <input type="checkbox" className="size-4" checked={p.include} onChange={(e) => set(i, { include: e.target.checked })} />
              <span className="break-words">{p.name}</span>
              <span className="text-xs text-muted-foreground">{p.kind === "equipment" ? "machines" : p.kind === "vehicle" ? "vehicle" : "parts"}</span>
            </label>
            <select className="h-9 rounded-md border bg-background px-2" value={p.location} onChange={(e) => set(i, { location: e.target.value })} aria-label={`${p.name} location`}>
              {state.settings.locations.map((l) => (
                <option key={l}>{l}</option>
              ))}
            </select>
          </li>
        ))}
      </ul>
      <AddSheet locations={state.settings.locations} onAdd={(p) => setPlans((ps) => [...ps, p])} />
      <Button type="button" className="mt-4" disabled={start.isPending} onClick={() => start.mutate()}>
        <ClipboardList className="size-4" /> Start the count
      </Button>
    </section>
  );
}

/** One more place to count: a parts room, a tech's vehicle, or a warehouse site's machines (12/1). */
function AddSheet({ locations, onAdd }: { locations: string[]; onAdd: (p: SheetPlan) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<SheetPlan["kind"]>("parts");
  const [location, setLocation] = useState(locations[0] ?? "");
  const [site, setSite] = useState("barn-back");
  const [tech, setTech] = useState("");
  if (!open) {
    return (
      <button type="button" className="mt-3 block text-sm underline underline-offset-2" onClick={() => setOpen(true)}>
        Add a sheet
      </button>
    );
  }
  const ready = name.trim() && (kind !== "vehicle" || tech.trim());
  return (
    <div className="mt-3 grid gap-2 rounded-md border p-3 text-sm sm:grid-cols-2">
      <p className="font-medium sm:col-span-2">Add a sheet</p>
      <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name (e.g. Dallas parts shelf)" aria-label="Sheet name" />
      <select className="h-9 rounded-md border bg-background px-2" value={kind} onChange={(e) => setKind(e.target.value as SheetPlan["kind"])} aria-label="What it counts">
        <option value="parts">Parts (by item)</option>
        <option value="vehicle">A tech's vehicle</option>
        <option value="equipment">A site's machines</option>
      </select>
      <select className="h-9 rounded-md border bg-background px-2" value={location} onChange={(e) => setLocation(e.target.value)} aria-label="Location">
        {locations.map((l) => (
          <option key={l}>{l}</option>
        ))}
      </select>
      {kind === "equipment" ? (
        <select className="h-9 rounded-md border bg-background px-2" value={site} onChange={(e) => setSite(e.target.value)} aria-label="Site">
          {Object.entries(SITE_LABEL)
            .filter(([k]) => !["field", "sold", "account", "removed"].includes(k))
            .map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
        </select>
      ) : kind === "vehicle" ? (
        <Input value={tech} onChange={(e) => setTech(e.target.value)} placeholder="Tech's name, as on the roster" aria-label="Tech" />
      ) : (
        <span />
      )}
      <div className="flex gap-2 sm:col-span-2">
        <Button
          type="button"
          size="sm"
          disabled={!ready}
          onClick={() => {
            onAdd({
              name: name.trim(),
              kind,
              location,
              mode: kind === "equipment" ? "list" : "item",
              site: kind === "equipment" ? site : null,
              tech: kind === "vehicle" ? tech.trim() : null,
              include: true,
            });
            setOpen(false);
            setName("");
            setTech("");
          }}
        >
          Add
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function OpenCount({ state }: { state: InventoryState }) {
  const byLocation = useMemo(() => {
    const m = new Map<string, SheetSummary[]>();
    for (const sh of state.sheets) m.set(sh.location, [...(m.get(sh.location) ?? []), sh]);
    return [...m.entries()];
  }, [state.sheets]);
  return (
    <div className="mt-6 grid gap-8">
      <section data-testid="inventory-sheets">
        <h2 className="text-lg font-medium">{state.count!.name}</h2>
        <p className="text-sm text-muted-foreground">Opened {when(state.count!.openedAt)}. Tap a sheet to count it.</p>
        {byLocation.map(([loc, sheets]) => (
          <div key={loc} className="mt-4">
            <p className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">{loc}</p>
            <ul className="mt-1 divide-y rounded-md border">
              {sheets.map((sh) => (
                <li key={sh.id}>
                  <Link to="/inventory/$sheetId" params={{ sheetId: String(sh.id) }} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-3 text-sm hover:bg-muted">
                    <span className="min-w-0 flex-1 font-medium break-words">{sh.name}</span>
                    <span className="tabular-nums text-muted-foreground">
                      {sh.counted} / {sh.lines}
                    </span>
                    <span className={sh.done ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground"}>{sh.done ? "Done" : "Counting"}</span>
                    <span className="w-full text-xs text-muted-foreground sm:w-auto">{sh.lastAt ? `Last: ${sh.lastBy ?? "?"}, ${when(sh.lastAt)}` : "Not started"}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </section>
      {state.canAdmin ? (
        <>
          <ProgressSection countId={state.count!.id} />
          <CloseSection countId={state.count!.id} name={state.count!.name} sheets={state.sheets} />
          <SeedSection countId={state.count!.id} />
          <ModelsSection />
        </>
      ) : null}
    </div>
  );
}

function SeedSection({ countId }: { countId: number }) {
  const qc = useQueryClient();
  const [rows, setRows] = useState<SeedRow[] | null>(null);
  const [problems, setProblems] = useState<SeedProblem[]>([]);
  const [missing, setMissing] = useState<string[]>([]);
  const [preview, setPreview] = useState<SeedPreview | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function pick(file: File) {
    setBusy("Reading the workbook…");
    setPreview(null);
    try {
      const XLSX = await import("xlsx");
      const book = XLSX.read(await file.arrayBuffer(), { type: "array" });
      const parsed = parseStockWorkbook(bookTabs(book, XLSX.utils));
      setRows(parsed.rows);
      setProblems(parsed.problems);
      setMissing(parsed.missingTabs);
      setPreview(await previewInventorySeed({ data: { countId, rows: parsed.rows } }));
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(null);
    }
  }
  const apply = useMutation({
    mutationFn: () => applyInventorySeed({ data: { countId, rows: rows ?? [] } }),
    onSuccess: (r) => {
      toast.success(`Added ${r.added} starting lines.`);
      setRows(null);
      setPreview(null);
      void qc.invalidateQueries({ queryKey: ["inventory"] });
    },
    onError: (e) => toast.error(errText(e)),
  });

  return (
    <section className="max-w-2xl" data-testid="inventory-seed">
      <h2 className="text-lg font-medium">Fill from the Technician Stock workbook</h2>
      <p className="text-sm text-muted-foreground">
        Adds each vehicle's and the parts room's items from the workbook's last count, so the sheets start with what was there. It never changes a line someone has
        counted, and counters don't see the old numbers.
      </p>
      <label className="mt-2 inline-flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm">
        <Upload className="size-4" /> {busy ?? "Pick the workbook (.xlsx)"}
        <input type="file" accept=".xlsx,.xlsm,.xls" className="sr-only" onChange={(e) => e.target.files?.[0] && void pick(e.target.files[0])} />
      </label>
      {preview ? (
        <div className="mt-3 rounded-md border p-3 text-sm">
          <ul>
            {preview.bySheet.map((b) => (
              <li key={b.sheetId}>
                {b.name}: {b.add} to add{b.already ? `, ${b.already} already on the sheet` : ""}
              </li>
            ))}
          </ul>
          {missing.length ? <p className="mt-2 text-amber-700">Tabs not found: {missing.join(", ")}</p> : null}
          {preview.noSheet.length ? <p className="mt-2 text-amber-700">No sheet in this count for: {preview.noSheet.join(", ")}</p> : null}
          {preview.machineItems.length ? <p className="mt-2 text-muted-foreground">{preview.machineItems.length} machine items left off the parts room (counted on the equipment sheets).</p> : null}
          {preview.unmatched.length ? (
            <details className="mt-2">
              <summary>{preview.unmatched.length} codes match no item</summary>
              <p className="text-xs text-muted-foreground">{preview.unmatched.map((u) => `${u.code} (${u.column})`).join(", ")}</p>
            </details>
          ) : null}
          {problems.length ? (
            <details className="mt-2">
              <summary>{problems.length} count cells aren't a whole number and were skipped</summary>
              <p className="text-xs text-muted-foreground">{problems.map((p) => `${p.tab} row ${p.row}, ${p.column}: "${p.value}"`).join("; ")}</p>
            </details>
          ) : null}
          <Button type="button" className="mt-3" disabled={apply.isPending} onClick={() => apply.mutate()}>
            Apply
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function ModelsSection() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["inventory", "models"], queryFn: () => getInventoryModels() });
  const set = useMutation({
    mutationFn: (v: { model: string; billingItemId: number | null }) => setInventoryModel({ data: v }),
    onSuccess: (rows) => qc.setQueryData(["inventory", "models"], rows),
    onError: (e) => toast.error(errText(e)),
  });
  const rows = q.data ?? [];
  const needs = rows.filter((r) => r.itemId == null);
  return (
    <section className="max-w-2xl scroll-mt-4" id="inventory-models" data-testid="inventory-models">
      <h2 className="text-lg font-medium">Warehouse models → NetSuite items</h2>
      <p className="text-sm text-muted-foreground">Warehouse machines are kept by model. Tie each model to its item once; a model with no item isn't totalled.</p>
      {/* Folded: about 90 models would push the rest of the page down (12/1). */}
      <details className="mt-2 rounded-md border" open={rows.length > 0 && rows.length <= 8}>
        <summary className="cursor-pointer px-3 py-2 text-sm">
          {needs.length ? <span className="font-medium text-amber-700">Needs an item: {needs.length}</span> : <span>Every model has an item</span>}
          <span className="text-muted-foreground"> · {rows.length} models</span>
        </summary>
        <ul className="divide-y border-t">
          {rows.map((r) => (
            <ModelRowView key={r.model} row={r} busy={set.isPending} onSet={(billingItemId) => set.mutate({ model: r.model, billingItemId })} />
          ))}
          {q.isSuccess && !rows.length ? <li className="px-3 py-2 text-sm text-muted-foreground">No warehouse machines.</li> : null}
        </ul>
      </details>
    </section>
  );
}

function ModelRowView({ row, busy, onSet }: { row: ModelRow; busy: boolean; onSet: (id: number | null) => void }) {
  const [term, setTerm] = useState("");
  const found = useQuery({ queryKey: ["inventory", "search", term], queryFn: () => searchInventoryItems({ data: { q: term } }), enabled: term.trim().length >= 2 });
  return (
    <li className="grid gap-1 px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{row.model}</span>
        <span className="text-xs text-muted-foreground">{row.machines} on hand</span>
        <span className="flex-1" />
        {row.itemId ? (
          <>
            <span>{row.itemLabel}</span>
            <button type="button" className="text-xs underline underline-offset-2" disabled={busy} onClick={() => onSet(null)}>
              Clear
            </button>
          </>
        ) : row.suggestion ? (
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => onSet(row.suggestion!.itemId)}>
            Use {row.suggestion.label} ({row.suggestion.fromUnits} account units)
          </Button>
        ) : (
          <span className="text-xs text-amber-700">Needs an item</span>
        )}
      </div>
      {/* Why there's no suggestion: the record to fix, or the item to search for (12/2). */}
      {!row.itemId && !row.suggestion && row.why ? <p className="text-xs text-muted-foreground">{row.why}</p> : null}
      <Input value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Search for the item" aria-label={`Item for ${row.model}`} className="h-8" />
      {term.trim().length >= 2 ? (
        <ul className="rounded-md border">
          {(found.data ?? []).slice(0, 8).map((it) => (
            <li key={it.id}>
              <button
                type="button"
                className="w-full px-2 py-1.5 text-left hover:bg-muted"
                onClick={() => {
                  onSet(it.id);
                  setTerm("");
                }}
              >
                {it.sku} · {it.description}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function LocationsSection({ state }: { state: InventoryState }) {
  const qc = useQueryClient();
  const saved = state.settings.locations;
  const [locations, setLocations] = useState(saved.join("\n"));
  const [techLocations, setTechLocations] = useState<Record<string, string>>(state.settings.techLocations);
  const techs = state.plans.filter((p) => p.kind === "vehicle" && p.tech).map((p) => p.tech!);
  const list = locations
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  // A renamed line carries its techs along; a tech whose location is gone is asked for (review, 12/1).
  const moved = renameTechLocations(saved, list, techLocations);
  const fallback = list.find((l) => locationKey(l) === locationKey(HOUSTON)) ?? "";
  const shown = (t: string) => moved.techLocations[t] ?? (moved.unplaced.includes(t) ? "" : fallback);
  const save = useMutation({
    mutationFn: () => setInventoryLocations({ data: { locations: list, techLocations: moved.techLocations } }),
    onSuccess: (s) => {
      toast.success("Locations saved.");
      setTechLocations(s.techLocations);
      void qc.invalidateQueries({ queryKey: ["inventory"] });
    },
    onError: (e) => toast.error(errText(e)),
  });
  return (
    <section className="max-w-2xl" data-testid="inventory-locations">
      <h2 className="text-lg font-medium">Locations</h2>
      <p className="text-sm text-muted-foreground">
        The stock groups counts add up under, until NetSuite has them. One per line. Each tech's vehicle counts under one; a tech not set counts under {HOUSTON}. A
        count keeps the locations it started with.
      </p>
      <textarea className="mt-2 h-24 w-full max-w-xs rounded-md border bg-background p-2 text-sm" value={locations} onChange={(e) => setLocations(e.target.value)} aria-label="Locations" />
      <ul className="mt-2 grid gap-1">
        {techs.map((t) => (
          <li key={t} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="w-44">{t}</span>
            <select
              className="h-9 rounded-md border bg-background px-2"
              value={shown(t)}
              onChange={(e) => setTechLocations({ ...moved.techLocations, [t]: e.target.value })}
              aria-label={`${t} location`}
            >
              {!shown(t) ? <option value="">Pick a location</option> : null}
              {list.map((l) => (
                <option key={l}>{l}</option>
              ))}
            </select>
          </li>
        ))}
      </ul>
      {moved.unplaced.length ? <p className="mt-2 text-sm text-amber-700">Pick a location for {moved.unplaced.join(", ")}: theirs isn't on the list any more.</p> : null}
      <Button type="button" size="sm" className="mt-2" disabled={save.isPending || moved.unplaced.length > 0 || !list.length} onClick={() => save.mutate()}>
        Save locations
      </Button>
    </section>
  );
}

const RECORD_PAGE = { service: "/service", tlc: "/tlc", pm: "/pms", install: "/installs", rebuild: "/rebuilds" } as const;
const RECORD_LABEL: Record<string, string> = { service: "Service", tlc: "TLC", pm: "PM", install: "Install", rebuild: "Rebuild" };
const shortDay = (iso: string | null) => (iso ? new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "No date");

async function download(countId: number, setBusy: (b: boolean) => void) {
  setBusy(true);
  try {
    const file = await exportInventoryCount({ data: { countId } });
    downloadBase64(file.filename, file.mime, file.base64);
  } catch (e) {
    toast.error(errText(e));
  } finally {
    setBusy(false);
  }
}

/** The admin's view while the count runs: how far each sheet and location is, and what to check before closing. */
function ProgressSection({ countId }: { countId: number }) {
  const q = useQuery({ queryKey: ["inventory", "progress", countId], queryFn: () => getInventoryProgress({ data: { countId } }) });
  const p = q.data;
  return (
    <>
      <section className="max-w-3xl" data-testid="inventory-progress">
        <h2 className="text-lg font-medium">Progress</h2>
        {q.isError ? <p className="text-sm text-destructive">{errText(q.error)}</p> : null}
        {!p ? (
          q.isError ? null : <p className="text-sm text-muted-foreground">Loading…</p>
        ) : (
          <ProgressBody p={p} />
        )}
      </section>
      <BillFirstSection rows={p?.billTheseFirst ?? null} labels={p?.partLabels ?? {}} />
    </>
  );
}

function ProgressBody({ p }: { p: Progress }) {
  const done = p.sheets.filter((s) => s.done).length;
  const counted = p.sheets.reduce((a, s) => a + s.counted, 0);
  const lines = p.sheets.reduce((a, s) => a + s.lines, 0);
  const sheetName = new Map(p.sheets.map((s) => [s.id, s.name]));
  return (
    <div className="mt-1 grid gap-3 text-sm">
      <p>
        {done} of {p.sheets.length} sheets done · {counted} of {lines} lines counted
      </p>
      <ul className="divide-y rounded-md border">
        {p.locationSpans.map((l) => (
          <li key={l.location} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
            <span className="min-w-40 font-medium">{l.location}</span>
            <span className="text-muted-foreground">{l.first ? `${when(l.first)} → ${when(l.last)} · ${l.days} days` : "Not started"}</span>
            {l.flagged ? <span className="rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-300">Counted over more than 2 days</span> : null}
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">Each location is counted in one stretch: hold its receiving, van restocks and machines leaving until its sheets are Done.</p>
      {p.flags.length ? (
        <details className="rounded-md border">
          <summary className="cursor-pointer px-3 py-2 font-medium text-amber-700">{p.flags.length === 1 ? "1 line" : `${p.flags.length} lines`} to check</summary>
          <ul className="divide-y border-t">
            {p.flags.map((f) => (
              <li key={`${f.lineId}:${f.text}`} className="px-3 py-2">
                <Link to="/inventory/$sheetId" params={{ sheetId: String(f.sheetId) }} className="underline underline-offset-2">
                  {sheetName.get(f.sheetId) ?? "Sheet"}
                </Link>{" "}
                · {f.item}: {f.text}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {p.needsItem.length ? (
        <p className="text-amber-700">
          Needs an item: {p.needsItem.length === 1 ? "1 machine model" : `${p.needsItem.length} machine models`} (
          {p.needsItem
            .slice(0, 5)
            .map((m) => m.model)
            .join(", ")}
          {p.needsItem.length > 5 ? `, and ${p.needsItem.length - 5} more` : ""}) {p.needsItem.length === 1 ? "isn't" : "aren't"} in any total yet.{" "}
          <a href="#inventory-models" className="underline underline-offset-2">
            Tie them below
          </a>
          .
        </p>
      ) : null}
      {p.cantPlace.length || p.notSet.length ? (
        <details className="rounded-md border">
          <summary className="cursor-pointer px-3 py-2">
            Lease / Loan: {p.cantPlace.length} Can't place · {p.notSet.length} Ownership not set
          </summary>
          <p className="border-t px-3 pt-2 text-xs text-muted-foreground">
            Loaned and leased account machines go into the number to enter. These aren't counted until their Part # or ownership is fixed on the account.
          </p>
          <ul className="px-3 py-2">
            {p.cantPlace.map((u, i) => (
              <li key={`c${i}`}>
                Can't place: {u.account} · {u.model}
                {u.serial ? ` · SN ${u.serial}` : ""} · {u.partNumber ? `Part # ${u.partNumber} isn't one item` : "no Part #"}
              </li>
            ))}
            {p.notSet.map((u, i) => (
              <li key={`n${i}`}>
                Ownership not set: {u.account} · {u.model}
                {u.serial ? ` · SN ${u.serial}` : ""}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

/** Tickets and records with parts off the shelf and no NetSuite invoice yet: billing them first makes the count truer. */
function BillFirstSection({ rows, labels }: { rows: BillFirstRow[] | null; labels: Record<number, string> }) {
  return (
    <section className="max-w-3xl" data-testid="inventory-bill-first">
      <h2 className="text-lg font-medium">Bill these first</h2>
      <p className="text-sm text-muted-foreground">
        Parts off the shelf on a bill with no NetSuite invoice yet. Until each one's invoice comes back through Billing Backfill, its parts are added back to the number to
        enter.
      </p>
      {rows == null ? null : !rows.length ? (
        <p className="mt-2 text-sm text-muted-foreground">Nothing to bill: every pull has a NetSuite invoice.</p>
      ) : (
        <ul className="mt-2 divide-y rounded-md border text-sm">
          {rows.map((r) => (
            <li key={`${r.type}:${r.refId}`} className="grid gap-0.5 px-3 py-2">
              <div className="flex flex-wrap items-center gap-x-3">
                <span className="w-16 text-muted-foreground tabular-nums">{shortDay(r.pullDay)}</span>
                <RecordLink row={r} />
                <span className="min-w-0 flex-1 break-words">{r.customer}</span>
                <span className="text-muted-foreground">
                  {[r.tech, r.location].filter(Boolean).join(" · ")}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">{r.parts.map((x) => `${labels[x.partId] ?? `#${x.partId}`} × ${x.qty}`).join("; ")}</p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function RecordLink({ row }: { row: BillFirstRow }) {
  const label = `${RECORD_LABEL[row.type] ?? row.type} ${row.label ?? `#${row.refId}`}`;
  const target = linkTarget(row.type);
  if (!target) return <span className="font-medium">{label}</span>;
  return (
    <Link to={target.to} search={{ open: row.refId }} className="font-medium underline underline-offset-2">
      {label}
    </Link>
  );
}

function linkTarget(type: string): { to: (typeof RECORD_PAGE)[keyof typeof RECORD_PAGE] } | null {
  const to = RECORD_PAGE[type as keyof typeof RECORD_PAGE];
  return to ? { to } : null;
}

/** Close and download (Admin). Closing freezes every sheet and Lease / Loan; it can be reopened. */
function CloseSection({ countId, name, sheets }: { countId: number; name: string; sheets: InventoryState["sheets"] }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const close = useMutation({
    mutationFn: () => closeInventoryCount({ data: { countId } }),
    onSuccess: () => {
      toast.success("The count is closed.");
      void qc.invalidateQueries({ queryKey: ["inventory"] });
    },
    onError: (e) => toast.error(errText(e)),
  });
  return (
    <section className="max-w-2xl rounded-md border p-4" data-testid="inventory-close">
      <h2 className="text-lg font-medium">Close and download</h2>
      <p className="text-sm text-muted-foreground">
        Run Billing Backfill before downloading the numbers to enter: KatzDesk only knows a bill posted once its invoice comes back. The download can be taken any time;
        it reads billing as it is when it's built.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={busy} onClick={() => void download(countId, setBusy)}>
          <Download className="size-4" /> {busy ? "Building the file…" : "Download the count (Excel)"}
        </Button>
        <Button
          type="button"
          disabled={close.isPending}
          onClick={() => {
            // Say what isn't finished before freezing it (review, 12/2).
            if (window.confirm(`Close ${name}? ${closeWarning(sheets)}Every sheet becomes read-only and Lease / Loan is frozen. You can reopen it.`)) close.mutate();
          }}
        >
          <Lock className="size-4" /> Close the count
        </Button>
      </div>
    </section>
  );
}

/** The last count, closed: its file stays a click away, and it can be reopened. */
function LastCount({ state }: { state: InventoryState }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const c = state.count!;
  const reopen = useMutation({
    mutationFn: () => reopenInventoryCount({ data: { countId: c.id } }),
    onSuccess: () => {
      toast.success("The count is open again.");
      void qc.invalidateQueries({ queryKey: ["inventory"] });
    },
    onError: (e) => toast.error(errText(e)),
  });
  return (
    <section className="max-w-2xl rounded-md border p-4" data-testid="inventory-close">
      <h2 className="text-lg font-medium">{c.name}</h2>
      <p className="text-sm text-muted-foreground">Closed {when(c.closedAt)}. Every sheet is read-only.</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={busy} onClick={() => void download(c.id, setBusy)}>
          <Download className="size-4" /> {busy ? "Building the file…" : "Download the count (Excel)"}
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={reopen.isPending}
          onClick={() => {
            if (window.confirm(`Reopen ${c.name}? Its sheets can be counted again; the next close takes a new Lease / Loan snapshot.`)) reopen.mutate();
          }}
        >
          <LockOpen className="size-4" /> Reopen
        </Button>
      </div>
    </section>
  );
}
