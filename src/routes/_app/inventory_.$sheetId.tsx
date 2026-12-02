import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, Plus } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InventoryLine } from "@/components/desk/inventory-line";
import { CLOSED_MESSAGE, parseCount } from "@/lib/ops/inventory";
import {
  addInventoryFoundMachine,
  addInventoryFreeText,
  addInventoryItem,
  clearInventorySheet,
  getInventorySheet,
  listInventoryModelNames,
  removeInventoryLine,
  saveInventoryLine,
  searchInventoryItems,
  setInventorySheetDone,
  setInventorySheetMode,
  type LineView,
} from "@/lib/ops/inventory-api";

export const Route = createFileRoute("/_app/inventory_/$sheetId")({ component: SheetPage });

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The phone sheet (Chuy, 12/1): one place's count, one column, big boxes. Each line saves on its own. */
function SheetPage() {
  const { sheetId } = Route.useParams();
  const id = Number(sheetId);
  const qc = useQueryClient();
  const key = ["inventory", "sheet", id];
  const q = useQuery({ queryKey: key, queryFn: () => getInventorySheet({ data: { sheetId: id } }) });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["inventory"] });
  const inputs = useRef<(HTMLInputElement | null)[]>([]);
  // Lines counted so far, kept as saves come back, so the header stays right without reloading the whole sheet.
  const [counted, setCounted] = useState<Map<number, boolean>>(new Map());
  useEffect(() => setCounted(new Map((q.data?.lines ?? []).map((l) => [l.id, l.qty != null || l.state != null]))), [q.data?.lines]);
  // Lines with work not saved yet: Done waits for them, so a sheet never reads Done over a line that didn't save (12/1).
  const [pending, setPending] = useState<Set<number>>(new Set());
  const onStatus = useCallback((lineId: number, isPending: boolean) => {
    setPending((p) => {
      if (p.has(lineId) === isPending) return p;
      const next = new Set(p);
      if (isPending) next.add(lineId);
      else next.delete(lineId);
      return next;
    });
  }, []);

  const data = q.data;
  const closed = !!data?.sheet.closed || !data?.canCount;
  const list = data?.sheet.mode === "list";
  const groups = useMemo(() => {
    const out = new Map<string, LineView[]>();
    for (const l of data?.lines ?? []) {
      const g = list ? (l.kind === "found" ? "Found here" : (l.asset?.spot?.split("-")[0] ?? "No spot")) : "";
      out.set(g, [...(out.get(g) ?? []), l]);
    }
    return [...out.entries()];
  }, [data?.lines, list]);

  const done = useMutation({
    mutationFn: (v: boolean) => setInventorySheetDone({ data: { sheetId: id, done: v } }),
    onSuccess: refresh,
    onError: (e) => toast.error(errText(e)),
  });
  const mode = useMutation({
    mutationFn: (m: "item" | "list") => setInventorySheetMode({ data: { sheetId: id, mode: m } }),
    onSuccess: refresh,
    onError: (e) => toast.error(errText(e)),
  });
  const clear = useMutation({
    mutationFn: () => clearInventorySheet({ data: { sheetId: id } }),
    onSuccess: refresh,
    onError: (e) => toast.error(errText(e)),
  });

  if (q.isError) return <p className="text-sm text-destructive">{errText(q.error)}</p>;
  if (!data) return <p className="text-sm text-muted-foreground">Loading the sheet…</p>;
  const { sheet } = data;
  let at = 0;

  return (
    <div className="mx-auto max-w-xl pb-24">
      <Link to="/inventory" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:underline">
        <ArrowLeft className="size-4" /> {sheet.countName}
      </Link>
      <header className="mt-2">
        <h1 className="font-display text-2xl font-medium tracking-tight">{sheet.name}</h1>
        <p className="text-sm text-muted-foreground">
          {sheet.location} · {[...counted.values()].filter(Boolean).length} of {data.lines.length} counted{sheet.done ? " · Done" : ""}
        </p>
        {sheet.closed ? <p className="mt-2 rounded-md bg-muted px-3 py-2 text-sm">{CLOSED_MESSAGE}</p> : null}
        {!data.canCount ? <p className="mt-2 rounded-md bg-muted px-3 py-2 text-sm">Only Admin, Service and Warehouse accounts can count.</p> : null}
      </header>

      {!closed && !list ? <AddItem sheetId={id} onAdded={refresh} /> : null}

      <ul className="mt-3" aria-label="Count lines">
        {groups.map(([g, lines]) => (
          <li key={g || "all"}>
            {g ? <p className="mt-4 text-xs font-semibold tracking-wide text-muted-foreground uppercase">{list && g !== "Found here" ? `Pallet ${g}` : g}</p> : null}
            <ul>
              {lines.map((l) => {
                const i = at++;
                return (
                  <InventoryLine
                    key={l.id}
                    line={l}
                    closed={closed}
                    partsRoom={sheet.kind === "parts"}
                    inputRef={(el) => (inputs.current[i] = el)}
                    onStatus={onStatus}
                    onNext={() => inputs.current.slice(i + 1).find(Boolean)?.focus()}
                    onSave={(input) => saveInventoryLine({ data: input })}
                    onRemove={async (lineId) => {
                      try {
                        await removeInventoryLine({ data: { lineId } });
                        refresh();
                      } catch (e) {
                        toast.error(errText(e));
                      }
                    }}
                    onSaved={(saved) => {
                      setCounted((m) => new Map(m).set(saved.id, saved.qty != null || saved.state != null));
                      // A save takes the sheet's Done mark off on the server; read the sheet again so it shows.
                      if (sheet.done) void qc.invalidateQueries({ queryKey: key });
                    }}
                  />
                );
              })}
            </ul>
          </li>
        ))}
        {!data.lines.length ? <li className="py-6 text-center text-sm text-muted-foreground">Nothing on this sheet yet. Search above to add what's here.</li> : null}
      </ul>

      {/* A KatzDesk-list sheet takes machines only; a by-item sheet takes items (12/1). */}
      {!closed && !list ? <AddFree sheetId={id} onAdded={refresh} /> : null}
      {!closed && list ? <FoundMachine sheetId={id} onAdded={refresh} /> : null}

      {!closed ? (
        <div className="mt-6 flex flex-wrap gap-2">
          <Button
            type="button"
            className="h-11"
            variant={sheet.done ? "outline" : "default"}
            disabled={done.isPending || (!sheet.done && pending.size > 0)}
            onClick={() => done.mutate(!sheet.done)}
            data-testid="inventory-done"
          >
            <Check className="size-4" />
            {sheet.done ? "Not done yet" : "Mark this sheet done"}
          </Button>
          {!sheet.done && pending.size > 0 ? (
            <p className="w-full text-sm text-muted-foreground" role="status">
              {pending.size === 1 ? "1 line is" : `${pending.size} lines are`} not saved yet. Done waits until every line reads Saved; tap "Not saved" to retry.
            </p>
          ) : null}
        </div>
      ) : null}

      {data.canAdmin && !sheet.closed ? (
        <section className="mt-8 rounded-md border p-3 text-sm">
          <p className="font-medium">Admin</p>
          {sheet.kind === "equipment" ? (
            <p className="mt-1 text-muted-foreground">
              Counted {list ? "from KatzDesk's list" : "by item"}. Switching only works on a sheet nobody has counted.{" "}
              <button type="button" className="underline underline-offset-2" disabled={mode.isPending} onClick={() => mode.mutate(list ? "item" : "list")}>
                {list ? "Count by item instead" : "Use KatzDesk's list"}
              </button>
            </p>
          ) : null}
          <p className="mt-1 text-muted-foreground">
            Clearing removes every line on this sheet and starts it again. The workbook fill can be run again after.{" "}
            <button
              type="button"
              className="text-destructive underline underline-offset-2"
              disabled={clear.isPending}
              onClick={() => {
                if (window.confirm(`Clear every line on ${sheet.name}?`)) clear.mutate();
              }}
            >
              Clear this sheet
            </button>
          </p>
        </section>
      ) : null}
    </div>
  );
}

function AddItem({ sheetId, onAdded }: { sheetId: number; onAdded: () => void }) {
  const [term, setTerm] = useState("");
  const found = useQuery({
    queryKey: ["inventory", "search", term],
    queryFn: () => searchInventoryItems({ data: { q: term } }),
    enabled: term.trim().length >= 2,
  });
  const add = useMutation({
    mutationFn: (billingItemId: number) => addInventoryItem({ data: { sheetId, billingItemId } }),
    onSuccess: () => {
      setTerm("");
      onAdded();
    },
    onError: (e) => toast.error(errText(e)),
  });
  return (
    <div className="sticky top-0 z-10 mt-3 bg-background py-2">
      <Input value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Search by part #, MPN or name to add it" aria-label="Search items to add" className="h-11" />
      {term.trim().length >= 2 ? (
        <ul className="mt-1 max-h-72 overflow-auto rounded-md border bg-background shadow-sm">
          {(found.data ?? []).map((it) => (
            <li key={it.id}>
              <button type="button" className="flex w-full items-start gap-2 px-3 py-2.5 text-left text-sm hover:bg-muted" onClick={() => add.mutate(it.id)} disabled={add.isPending}>
                <Plus className="mt-0.5 size-4 shrink-0" />
                <span className="min-w-0">
                  <span className="block font-medium break-words">{it.description}</span>
                  <span className="block text-xs text-muted-foreground">
                    {[it.sku, it.bin, it.machineItem ? "Counted on the equipment sheets" : null].filter(Boolean).join(" · ")}
                  </span>
                </span>
              </button>
            </li>
          ))}
          {found.isSuccess && !found.data.length ? <li className="px-3 py-2.5 text-sm text-muted-foreground">No item matches. Add it below as not on the list.</li> : null}
        </ul>
      ) : null}
    </div>
  );
}

function AddFree({ sheetId, onAdded }: { sheetId: number; onAdded: () => void }) {
  const [open, setOpen] = useState(false);
  const [description, setDescription] = useState("");
  const [partNumber, setPartNumber] = useState("");
  const [qty, setQty] = useState("");
  const parsed = parseCount(qty);
  const add = useMutation({
    mutationFn: () => addInventoryFreeText({ data: { sheetId, description, partNumber: partNumber || null, qty: parsed.ok ? parsed.qty : null } }),
    onSuccess: () => {
      setOpen(false);
      setDescription("");
      setPartNumber("");
      setQty("");
      onAdded();
    },
    onError: (e) => toast.error(errText(e)),
  });
  if (!open) {
    return (
      <button type="button" className="mt-4 text-sm underline underline-offset-2" onClick={() => setOpen(true)}>
        Add an item not on the list
      </button>
    );
  }
  return (
    <form
      className="mt-4 grid gap-2 rounded-md border p-3"
      onSubmit={(e) => {
        e.preventDefault();
        add.mutate();
      }}
    >
      <p className="text-sm font-medium">Add an item not on the list</p>
      <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What is it?" aria-label="Description" />
      <Input value={partNumber} onChange={(e) => setPartNumber(e.target.value)} placeholder="Part # (if it has one)" aria-label="Part number" />
      <Input value={qty} onChange={(e) => setQty(e.target.value)} placeholder="How many" inputMode="numeric" aria-label="How many" />
      {!parsed.ok ? <p className="text-xs text-destructive">Numbers only</p> : null}
      <div className="flex gap-2">
        <Button type="submit" disabled={add.isPending || !parsed.ok}>
          Add
        </Button>
        <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function FoundMachine({ sheetId, onAdded }: { sheetId: number; onAdded: () => void }) {
  const [open, setOpen] = useState(false);
  const [model, setModel] = useState("");
  const [serial, setSerial] = useState("");
  const [spot, setSpot] = useState("");
  const [note, setNote] = useState("");
  const models = useQuery({ queryKey: ["inventory", "model-names"], queryFn: () => listInventoryModelNames(), enabled: open });
  const add = useMutation({
    mutationFn: () => addInventoryFoundMachine({ data: { sheetId, model, serial: serial || null, spot: spot || null, note: note || null } }),
    onSuccess: () => {
      setOpen(false);
      setModel("");
      setSerial("");
      setSpot("");
      setNote("");
      onAdded();
    },
    onError: (e) => toast.error(errText(e)),
  });
  if (!open) {
    return (
      <button type="button" className="mt-3 block text-sm underline underline-offset-2" onClick={() => setOpen(true)}>
        Found a machine not on the list
      </button>
    );
  }
  return (
    <form
      className="mt-3 grid gap-2 rounded-md border p-3"
      onSubmit={(e) => {
        e.preventDefault();
        add.mutate();
      }}
    >
      <p className="text-sm font-medium">Found a machine not on the list</p>
      <Input value={model} onChange={(e) => setModel(e.target.value)} placeholder="Model" aria-label="Model" list="inventory-model-names" />
      <datalist id="inventory-model-names">
        {(models.data ?? []).map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>
      <Input value={serial} onChange={(e) => setSerial(e.target.value)} placeholder="Serial" aria-label="Serial" />
      <Input value={spot} onChange={(e) => setSpot(e.target.value)} placeholder="Spot (pallet-level-line)" aria-label="Spot" />
      <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note" aria-label="Note" />
      <div className="flex gap-2">
        <Button type="submit" disabled={add.isPending || !model.trim()}>
          Add the machine
        </Button>
        <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
