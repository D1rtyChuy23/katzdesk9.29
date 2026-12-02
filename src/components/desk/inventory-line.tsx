import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { freshSaveState, lineSaveState, parseCount, saveLabel, shouldSend, type SaveState } from "@/lib/ops/inventory";
import type { LineView } from "@/lib/ops/inventory-api";

export type SaveAnswer = { line: LineView; alsoCounted: { by: string; from: number | null; to: number | null } | null };
export type SaveLine = (input: { lineId: number; qty?: number | null; state?: "there" | "missing"; seenAt: string | null }) => Promise<SaveAnswer>;

const shown = (n: number | null) => (n == null ? "blank" : String(n));

/**
 * One count line on the phone sheet (Chuy, 12/1): a number box, or There / Missing for a single machine. Each line saves
 * on its own and says "Saving…", "Saved" or "Not saved — tap to retry"; a line that didn't save never reads "Saved".
 * Counters never see the workbook's last number (a blind count).
 */
export function InventoryLine({
  line,
  closed,
  partsRoom,
  onSave,
  onSaved,
  onRemove,
  onNext,
  inputRef,
  onStatus,
}: {
  line: LineView;
  closed: boolean;
  partsRoom: boolean;
  onSave: SaveLine;
  onSaved?: (line: LineView) => void;
  onRemove?: (lineId: number) => Promise<void>;
  onNext?: () => void;
  inputRef?: (el: HTMLInputElement | null) => void;
  /** Whether the line has work not saved yet (typed, saving or failed), so the sheet's Done can wait for it (12/1). */
  onStatus?: (lineId: number, pending: boolean) => void;
}) {
  const [current, setCurrent] = useState(line);
  const [save, setSave] = useState<SaveState>(() => freshSaveState(line.qty));
  const [bad, setBad] = useState(false);
  const [also, setAlso] = useState<SaveAnswer["alsoCounted"]>(null);
  // Sends go one at a time per line, in order, so the server ends on the last number typed; each has a number so only
  // the latest answer can say "Saved" (review, 12/1).
  const seq = useRef(0);
  const busy = useRef(false);
  const queued = useRef<{ qty?: number | null; state?: "there" | "missing" } | null>(null);
  const seen = useRef<string | null>(line.countedAt);
  useEffect(() => {
    // The sheet was read again: a box nobody is typing in shows the server's number (another counter's count).
    setCurrent(line);
    seen.current = line.countedAt;
    setSave((s) => lineSaveState(s, { type: "synced", value: line.qty == null ? "" : String(line.qty) }));
  }, [line]);

  const pending = save.dirty || save.status === "saving";
  useEffect(() => {
    onStatus?.(line.id, pending);
  }, [line.id, pending, onStatus]);
  useEffect(() => () => onStatus?.(line.id, false), [line.id, onStatus]);

  async function send(payload: { qty?: number | null; state?: "there" | "missing" }) {
    if (closed) return;
    if (busy.current) {
      queued.current = payload;
      setSave((s) => lineSaveState(s, { type: "sent", seq: ++seq.current }));
      return;
    }
    busy.current = true;
    let next: typeof payload | null = payload;
    while (next) {
      const mine = queued.current ? seq.current : ++seq.current;
      queued.current = null;
      setSave((s) => lineSaveState(s, { type: "sent", seq: mine }));
      try {
        const r = await onSave({ lineId: current.id, ...next, seenAt: seen.current });
        seen.current = r.line.countedAt;
        setCurrent(r.line);
        setAlso(r.alsoCounted);
        setSave((s) => lineSaveState(s, { type: "saved", seq: mine }));
        onSaved?.(r.line);
      } catch {
        setSave((s) => lineSaveState(s, { type: "failed", seq: mine }));
      }
      next = queued.current;
    }
    busy.current = false;
  }

  function commit() {
    const parsed = parseCount(save.value);
    if (!parsed.ok) {
      setBad(true);
      return;
    }
    setBad(false);
    if (!shouldSend(save, parsed.qty, current.qty)) {
      // Typed back to the number it already had: nothing to save, so the sheet's Done doesn't wait on it (12/2).
      if (save.dirty && parsed.qty === current.qty) setSave((st) => lineSaveState(st, { type: "kept" }));
      return;
    }
    void send({ qty: parsed.qty });
  }

  const label = saveLabel(save.status);
  const machine = current.kind === "machine";
  const tags = [
    current.asset?.stockClass === "not-katz" ? "Not Katz stock" : null,
    current.asset?.stockClass === "refurb" ? "On a refurb" : null,
    partsRoom && current.machineItem ? "Counted on the equipment sheets" : null,
    current.kind === "found" ? "Found here" : null,
  ].filter(Boolean) as string[];

  return (
    <li className="flex flex-col gap-1 border-b border-border/60 py-2.5" data-testid="inventory-line" data-line-id={current.id}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm leading-snug font-medium break-words">{current.description || current.sku || "Item"}</p>
          <p className="text-xs text-muted-foreground">
            {[current.sku, current.bin, current.asset?.serial ? `SN ${current.asset.serial}` : null, current.asset?.spot].filter(Boolean).join(" · ")}
          </p>
          {tags.length ? (
            <p className="mt-0.5 flex flex-wrap gap-1">
              {tags.map((t) => (
                <span key={t} className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                  {t}
                </span>
              ))}
            </p>
          ) : null}
        </div>
        {machine ? (
          <div className="flex shrink-0 gap-1.5" role="group" aria-label="Is it here?">
            {(["there", "missing"] as const).map((st) => (
              <button
                key={st}
                type="button"
                disabled={closed || save.status === "saving"}
                aria-pressed={current.state === st}
                onClick={() => {
                  setSave((s) => lineSaveState(s, { type: "typed", value: st }));
                  void send({ state: st });
                }}
                className={cn(
                  "h-11 min-w-[5.5rem] rounded-md border px-3 text-sm font-medium",
                  current.state === st ? (st === "there" ? "border-emerald-600 bg-emerald-600 text-white" : "border-amber-600 bg-amber-600 text-white") : "bg-background",
                )}
              >
                {st === "there" ? "There" : "Missing"}
              </button>
            ))}
          </div>
        ) : (
          <div className="flex shrink-0 flex-col items-end">
            {current.kind === "bulk" ? <span className="text-[11px] text-muted-foreground">{current.asset?.recordQty} on record · How many are here?</span> : null}
            <input
              ref={inputRef}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              aria-label={`How many ${current.description || current.sku || ""}`}
              aria-invalid={bad || undefined}
              disabled={closed}
              value={save.value}
              placeholder="—"
              onChange={(e) => {
                setBad(false);
                setSave((s) => lineSaveState(s, { type: "typed", value: e.target.value }));
              }}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commit();
                  onNext?.();
                }
              }}
              className={cn("h-11 w-20 rounded-md border bg-background px-2 text-right text-lg tabular-nums", bad && "border-destructive")}
            />
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-x-3 text-xs">
        {bad ? <span className="text-destructive">Numbers only</span> : null}
        {also ? (
          <span className="text-amber-700 dark:text-amber-400">
            {also.by} also counted this: {shown(also.from)} → {shown(also.to)}
          </span>
        ) : null}
        {current.added && onRemove && !closed ? (
          <button type="button" className="text-muted-foreground underline underline-offset-2" onClick={() => void onRemove(current.id)}>
            Remove
          </button>
        ) : null}
        {label ? (
          save.status === "failed" ? (
            <button type="button" className="font-medium text-destructive underline underline-offset-2" onClick={() => (machine && (save.value === "there" || save.value === "missing") ? void send({ state: save.value }) : commit())}>
              {label}
            </button>
          ) : (
            <span className={save.status === "saved" ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground"}>{label}</span>
          )
        ) : null}
      </div>
    </li>
  );
}
