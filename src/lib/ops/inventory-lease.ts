/**
 * Lease / Loan on a year-end count (Chuy, 12/1: "Add them in"). Account machines Katz loaned or leased out are still
 * Katz's in NetSuite, so their units go into the number to enter, per item by Part #, as last year's
 * "Katz Warehouse + Lease / Loan = Item Total" did.
 *
 * - Every current account machine (`account_equipment`; retired ones live elsewhere) whose ownership reads as Loaned or
 *   Leased (`ownershipGroup`), placed on an item by its Part # with the live-part keys `loadFillParts()` uses (SKU and
 *   MPN, punctuation and case aside).
 * - "Can't place": no Part #, or one that isn't one counted item. Listed, not totalled, until fixed on the account.
 * - "Ownership not set": listed next to the total, not in it. Owned, sold and other ownership words are left out.
 * - Read live while the count is open; frozen at close in `inventory_lease_snapshot`.
 */
import type { Sql } from "@/lib/db";
import { ownershipGroup } from "@/lib/ops/equipment-analytics";
import { livePartKeys } from "@/lib/ops/inventory-models";
import { mpnKey } from "@/lib/ops/mpn-rules";

type Query = Pick<Sql, "query">;

export type LeaseUnit = { account: string; model: string; serial: string | null; partNumber: string | null };
export type LeaseLoan = {
  byItem: Map<number, number>;
  cantPlace: LeaseUnit[];
  notSet: { account: string; model: string; serial: string | null }[];
  /** When it was frozen (the count's close), or null when read live. */
  asOf: string | null;
};

const byAccount = (a: { account: string; model: string; serial: string | null }, b: { account: string; model: string; serial: string | null }) =>
  a.account.localeCompare(b.account, "en", { sensitivity: "base" }) ||
  a.model.localeCompare(b.model, "en", { sensitivity: "base" }) ||
  String(a.serial ?? "").localeCompare(String(b.serial ?? ""), "en", { numeric: true });

/** Lease / Loan as the account records read now. */
export async function leaseLoanNow(sql: Query): Promise<LeaseLoan> {
  const keys = await livePartKeys(sql);
  const units = await sql.query<{ customer: string; catalog_model: string; serial: string | null; part_number: string | null; ownership: string | null }>(
    "select customer, catalog_model, serial, part_number, ownership from account_equipment order by id",
  );
  const out: LeaseLoan = { byItem: new Map(), cantPlace: [], notSet: [], asOf: null };
  for (const u of units) {
    const group = ownershipGroup(u.ownership);
    const where = { account: u.customer.trim(), model: u.catalog_model.trim(), serial: u.serial?.trim() || null };
    if (group === "Not set") {
      out.notSet.push(where);
      continue;
    }
    if (group !== "Loaned" && group !== "Leased") continue;
    const partNumber = u.part_number?.trim() || null;
    const key = mpnKey(partNumber);
    const part = key ? keys.get(key) : undefined;
    if (part) out.byItem.set(part.id, (out.byItem.get(part.id) ?? 0) + 1);
    else out.cantPlace.push({ ...where, partNumber });
  }
  out.cantPlace.sort(byAccount);
  out.notSet.sort(byAccount);
  return out;
}

/** Lease / Loan as `inventory_lease_snapshot` rows, JSON for `jsonb_to_recordset($n::jsonb) as ${LEASE_SNAPSHOT_RECORD}`. */
export function leaseSnapshotJson(ll: LeaseLoan): string {
  return JSON.stringify([
    ...[...ll.byItem].map(([billing_item_id, units]) => ({ billing_item_id, units, problem: null, account: null, model: null, serial: null, part_number: null })),
    ...ll.cantPlace.map((u) => ({ billing_item_id: null, units: 1, problem: "cant_place", account: u.account, model: u.model, serial: u.serial, part_number: u.partNumber })),
    ...ll.notSet.map((u) => ({ billing_item_id: null, units: 1, problem: "not_set", account: u.account, model: u.model, serial: u.serial, part_number: null })),
  ]);
}
export const LEASE_SNAPSHOT_RECORD = "r(billing_item_id int, units int, problem text, account text, model text, serial text, part_number text)";

/** Freezes Lease / Loan on the count, replacing any earlier snapshot (a count closed again takes a new one). */
export async function snapshotLeaseLoan(sql: Query, countId: number): Promise<void> {
  // One statement: the old snapshot goes and the new one comes in together.
  await sql.query(
    `with gone as (delete from inventory_lease_snapshot where count_id = $1)
     insert into inventory_lease_snapshot (count_id, billing_item_id, units, problem, account, model, serial, part_number)
     select $1, r.billing_item_id, r.units, r.problem, r.account, r.model, r.serial, r.part_number
       from jsonb_to_recordset($2::jsonb) as ${LEASE_SNAPSHOT_RECORD}`,
    [countId, leaseSnapshotJson(await leaseLoanNow(sql))],
  );
}

/** A closed count's frozen Lease / Loan, or the live one while it's open. */
export async function leaseLoanFor(sql: Query, countId: number): Promise<LeaseLoan> {
  const c = (
    await sql.query<{ status: string; closed_at: string | null }>(
      `select status, to_char(closed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as closed_at from inventory_counts where id = $1`,
      [countId],
    )
  )[0];
  if (!c) throw new Error("That count isn't there.");
  if (c.status !== "closed") return leaseLoanNow(sql);
  const rows = await sql.query<{
    billing_item_id: number | null;
    units: number;
    problem: string | null;
    account: string | null;
    model: string | null;
    serial: string | null;
    part_number: string | null;
    taken_at: unknown;
  }>("select billing_item_id, units, problem, account, model, serial, part_number, taken_at from inventory_lease_snapshot where count_id = $1 order by id", [countId]);
  const out: LeaseLoan = { byItem: new Map(), cantPlace: [], notSet: [], asOf: null };
  for (const r of rows) {
    const at = r.taken_at instanceof Date ? r.taken_at.toISOString() : r.taken_at == null ? null : new Date(String(r.taken_at)).toISOString();
    if (at && (!out.asOf || at > out.asOf)) out.asOf = at;
    const where = { account: r.account ?? "", model: r.model ?? "", serial: r.serial };
    if (r.problem === "cant_place") out.cantPlace.push({ ...where, partNumber: r.part_number });
    else if (r.problem === "not_set") out.notSet.push(where);
    else if (r.billing_item_id != null) out.byItem.set(Number(r.billing_item_id), (out.byItem.get(Number(r.billing_item_id)) ?? 0) + Number(r.units));
  }
  // A close with no Lease / Loan units froze nothing, but it still froze then (review, 12/2).
  out.asOf ??= c.closed_at;
  return out;
}
