/**
 * "Machines that were here" (One Record Per Machine, M5 PR B; Chuy, 12/3: "leave a history of it on the account during
 * the time it was there"). An account's machines that were there and left, read from M4's timeline (machine_events,
 * migration 0151): no table of its own. It starts with the timeline (12/2); an earlier stay shows "before 12/2".
 *
 * A stay ends with an event whose from_state is at the account and whose to_state isn't. It starts with the machine's
 * previous event, when that one put it at an account (a customer rename or merge changes the name or id with no event,
 * so the arrival may name the old account). Retired stays are on the Retired list (Put back lives there), and a machine
 * merged into another didn't leave: both are left out.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { getSql, type Sql } from "@/lib/db";
import { deskMiddleware } from "@/lib/ops/access";
import { machineStatusText, type MachineState } from "@/lib/ops/machine-status";

export type Stay = {
  machineId: number;
  model: string | null;
  serial: string | null;
  /** Chicago day "YYYY-MM-DD" it came; null when before the timeline (12/2). */
  from: string | null;
  /** Chicago day it left. */
  to: string;
  wentTo: string;
};

export type StayEvent = {
  machineId: number;
  model: string | null;
  serial: string | null;
  /** Chicago day "YYYY-MM-DD". */
  at: string;
  kind: string;
  from: MachineState | null;
  to: MachineState;
};

type Account = { customer: string; customerId: number | null };

/** At this account: by id when both have one, else by name in any capitals (M4's katz_machine_same_customer). */
function isAt(s: MachineState | null | undefined, account: Account): boolean {
  if (s?.status !== "account") return false;
  if (s.customer_id != null && account.customerId != null) return Number(s.customer_id) === Number(account.customerId);
  return (s.customer ?? "").trim().toLowerCase() === account.customer.trim().toLowerCase();
}

/** Where a machine went, as the list says it. */
export function wentToText(to: MachineState): string {
  switch (to.status) {
    case "account":
      return `moved to ${to.customer ?? "another account"}`;
    case "stock":
      return "back to the warehouse";
    case "sold":
      return to.customer ? `sold to ${to.customer}` : "sold";
    case "job":
      return to.install_id != null ? `pulled for install #${to.install_id}` : to.job_id != null ? `pulled for ticket #${to.job_id}` : "pulled for a job";
    case "rebuild":
      return "onto a rebuild";
    case "none":
      return "no record left";
    default:
      return machineStatusText(to);
  }
}

/** The account's ended stays from machines' events (each machine's in time order), newest departure first. */
export function staysAt(events: StayEvent[], account: Account): Stay[] {
  const byMachine = new Map<number, StayEvent[]>();
  for (const e of events) {
    const list = byMachine.get(e.machineId) ?? [];
    list.push(e);
    byMachine.set(e.machineId, list);
  }
  const out: Stay[] = [];
  for (const list of byMachine.values()) {
    list.forEach((e, i) => {
      if (e.kind === "retired" || e.kind === "merged") return;
      if (!isAt(e.from, account) || isAt(e.to, account)) return;
      const prev = i > 0 ? list[i - 1] : undefined;
      out.push({
        machineId: e.machineId,
        model: e.model,
        serial: e.serial,
        from: prev && prev.to?.status === "account" ? prev.at : null,
        to: e.at,
        wentTo: wentToText(e.to),
      });
    });
  }
  return out.sort((a, b) => b.to.localeCompare(a.to) || b.machineId - a.machineId);
}

/** The account's machines that were here: every event of each machine that ever left it. */
export async function machinesThatWereHere(sql: Sql, account: Account): Promise<Stay[]> {
  const rows = await sql.query<{ machine_id: number; model: string | null; serial: string | null; at: string; kind: string; from_state: MachineState | null; to_state: MachineState }>(
    `with left_here as (
       select distinct e.machine_id from machine_events e
        where e.from_state ->> 'status' = 'account'
          and (($1::int is not null and (e.from_state ->> 'customer_id') = $1::text)
               or lower(btrim(coalesce(e.from_state ->> 'customer', ''))) = lower(btrim($2::text)))
     )
     select e.machine_id, m.model, m.serial, to_char(e.at at time zone 'America/Chicago', 'YYYY-MM-DD') as at, e.kind,
            e.from_state, e.to_state
       from machine_events e join machines m on m.id = e.machine_id
      where e.machine_id in (select machine_id from left_here)
      order by e.machine_id, e.at, e.id`,
    [account.customerId, account.customer],
  );
  return staysAt(
    rows.map((r) => ({ machineId: Number(r.machine_id), model: r.model, serial: r.serial, at: r.at, kind: r.kind, from: r.from_state, to: r.to_state })),
    account,
  );
}

export const listMachinesThatWereHere = createServerFn({ method: "GET" })
  .middleware([deskMiddleware])
  .validator((d: { customer: string; customerId?: number | null }) =>
    z.object({ customer: z.string().min(1).max(300), customerId: z.number().int().positive().nullable().optional() }).parse(d),
  )
  .handler(async ({ data }) => machinesThatWereHere(await getSql(), { customer: data.customer, customerId: data.customerId ?? null }));
