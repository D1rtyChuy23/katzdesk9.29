import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ClipboardList, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { SheetPlan } from "@/lib/ops/inventory";
import { SITE_LABEL } from "@/lib/ops/warehouse";
import { bookTabs, parseStockWorkbook, type SeedProblem, type SeedRow } from "@/lib/ops/inventory-seed";
import { getInventory, searchInventoryItems, setInventoryLocations, startInventoryCount, type InventoryState, type SheetSummary } from "@/lib/ops/inventory-api";
import { getInventoryModels, setInventoryModel, type ModelRow } from "@/lib/ops/inventory-models";
import { applyInventorySeed, previewInventorySeed, type SeedPreview } from "@/lib/ops/inventory-seed-api";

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
          {/* Tie models first, so the parts room starts without the items counted on the equipment sheets (12/1). */}
          <ModelsSection />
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
      {state.count ? <p className="text-sm text-muted-foreground">Last count: {state.count.name}, closed {when(state.count.closedAt)}.</p> : null}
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
          <SeedSection countId={state.count!.id} />
          <ModelsSection />
          <LocationsSection state={state} />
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
    <section className="max-w-2xl" data-testid="inventory-models">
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
  const [locations, setLocations] = useState(state.settings.locations.join("\n"));
  const [techLocations, setTechLocations] = useState<Record<string, string>>(state.settings.techLocations);
  const techs = state.plans.filter((p) => p.kind === "vehicle" && p.tech).map((p) => p.tech!);
  const list = locations
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const save = useMutation({
    mutationFn: () => setInventoryLocations({ data: { locations: list, techLocations } }),
    onSuccess: () => {
      toast.success("Locations saved.");
      void qc.invalidateQueries({ queryKey: ["inventory"] });
    },
    onError: (e) => toast.error(errText(e)),
  });
  return (
    <section className="max-w-2xl" data-testid="inventory-locations">
      <h2 className="text-lg font-medium">Locations</h2>
      <p className="text-sm text-muted-foreground">The stock groups counts add up under, until NetSuite has them. One per line. Each tech's vehicle counts under one.</p>
      <textarea className="mt-2 h-24 w-full max-w-xs rounded-md border bg-background p-2 text-sm" value={locations} onChange={(e) => setLocations(e.target.value)} aria-label="Locations" />
      <ul className="mt-2 grid gap-1">
        {techs.map((t) => (
          <li key={t} className="flex items-center gap-2 text-sm">
            <span className="w-44">{t}</span>
            <select
              className="h-9 rounded-md border bg-background px-2"
              value={techLocations[t] ?? list[0] ?? ""}
              onChange={(e) => setTechLocations((m) => ({ ...m, [t]: e.target.value }))}
              aria-label={`${t} location`}
            >
              {list.map((l) => (
                <option key={l}>{l}</option>
              ))}
            </select>
          </li>
        ))}
      </ul>
      <Button type="button" size="sm" className="mt-2" disabled={save.isPending} onClick={() => save.mutate()}>
        Save locations
      </Button>
    </section>
  );
}
