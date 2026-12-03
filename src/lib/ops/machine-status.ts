/**
 * How a machine's status (phase M4, migration 0151's `katz_machine_state`) and its status events read on the page.
 * Pure, so the page and the tests share it.
 */
import { SITE_LABEL } from "./warehouse.ts";

/** A machine's state as the database stores it (machines.state, machine_events.from_state / to_state). */
export type MachineState = {
  status?: string;
  customer?: string;
  customer_id?: number;
  by?: string;
  also_in_warehouse?: boolean;
  rebuild_id?: number;
  rebuild?: string;
  install_id?: number;
  job_id?: number;
  site?: string;
  spot?: string;
  merged_into?: number;
};

const place = (s: MachineState): string => [s.site ? (SITE_LABEL[s.site] ?? s.site) : null, s.spot ?? null].filter(Boolean).join(" ");

/** Where the machine is, in a line: "At Zz Cafe", "In stock · Barn · back rack A-2-3", "On rebuild "…"". */
export function machineStatusText(s: MachineState | null | undefined): string {
  if (!s?.status) return "Not known yet";
  switch (s.status) {
    case "account":
      return `At ${s.customer ?? "an account"}${s.by === "warehouse" ? " (by its warehouse record)" : ""}`;
    case "job":
      return s.install_id != null ? `Pulled for install #${s.install_id}` : s.job_id != null ? `Pulled for ticket #${s.job_id}` : "Pulled for a job";
    case "rebuild":
      return `On rebuild "${s.rebuild ?? `#${s.rebuild_id}`}"`;
    case "stock": {
      const where = place(s);
      return where ? `In stock · ${where}` : "In stock";
    }
    case "sold":
      return s.customer ? `Sold to ${s.customer}` : "Sold";
    case "retired":
      return s.customer ? `Retired from ${s.customer}` : "Retired";
    case "removed":
      return "Removed from the warehouse";
    case "none":
      return "No record left";
    case "merged":
      return `Merged into machine #${s.merged_into}`;
    default:
      return s.status;
  }
}

const VERB: Record<string, string> = {
  received: "Received",
  placed: "Placed",
  put_back: "Put back",
  returned: "Returned",
  from_rebuild: "Into stock from the rebuild",
  retired: "Retired",
  removed: "Removed",
  gone: "Its last record was deleted",
  changed: "Changed",
};

/** One status event as a History line. */
export function machineEventText(kind: string, from: MachineState | null, to: MachineState): string {
  if (kind === "moved") return `Moved from ${from?.customer ?? "an account"} to ${to.customer ?? "an account"}`;
  if (kind === "moved_in_warehouse") return `Moved in the warehouse: ${place(from ?? {}) || "?"} → ${place(to) || "?"}`;
  // The status line already says it: "Pulled for install #5", "Sold to X", "Merged into machine #7".
  if (kind === "pulled" || kind === "sold" || kind === "retired" || kind === "removed" || kind === "merged") return machineStatusText(to);
  if (kind === "to_rebuild") return `Onto rebuild "${to.rebuild ?? `#${to.rebuild_id}`}"`;
  if (kind === "gone") return VERB.gone!;
  return `${VERB[kind] ?? kind}: ${machineStatusText(to)}`;
}

/** Each status, for counts (Link Check). */
export const MACHINE_STATUS_LABEL: Record<string, string> = {
  account: "at an account",
  job: "pulled for a job",
  rebuild: "on a rebuild",
  stock: "in stock",
  sold: "sold",
  retired: "retired",
  removed: "removed",
  none: "no record left",
  merged: "merged",
  "not set": "not set",
};
