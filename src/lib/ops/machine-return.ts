/**
 * Return to barn's account side (One Record Per Machine, M5 part 2; Chuy approved 12/4,
 * docs/superpowers/specs/2026-12-04-machines-m5-back-to-stock-design.md). Its own module, not machine-moves.ts: it
 * needs the account-equipment helpers, and machine-moves is read by Link Check, which read-by-id reads (an import loop).
 *
 * The steps run on their `tx`: no client of their own.
 */
import { createServerFn } from "@tanstack/react-start";
import { getSql, oneStep, type Sql } from "@/lib/db";
import { canReviewNames, deskMiddleware } from "@/lib/ops/access";
import { LINK_CHECK_ADMIN_ONLY } from "@/lib/ops/link-check";
import { dropEquipmentLinks, logOnAccount, unitWord } from "@/lib/ops/account-equip-import";
import { retireUnitRecord } from "@/lib/ops/account-equip-retire";
import { takeUnitOffOpenInstalls } from "@/lib/ops/inspection-api";
import { IN_STOCK, staleOnAccountRows, unitsOffOnReturn, type ReturningRecord, type UnitOff } from "@/lib/ops/machine-moves";

/**
 * On the step's `tx`: each of these units comes off its account. Its record and links are kept as a hidden copy
 * (off_kind 'returned': not on the Retired list, no Put back), it's taken off open install lists, and it's deleted. A
 * locked unit comes off only when `allowLocked` (Chuy, 12/4: Return is an Admin's then; the Link Check tools are Admin
 * only and allow it); the copy keeps the lock with the record. An Eversys module still on a unit refuses it, as Retire
 * does, before anything is written.
 */
export async function takeUnitsOff(
  tx: Sql,
  units: UnitOff[],
  by: { userId: string | null; name: string | null },
  line: (u: UnitOff) => string,
  /** A locked unit comes off only for an Admin (Chuy, 12/4), as Remove on the Equipment tab is the Admin's. */
  opts: { allowLocked: boolean } = { allowLocked: true },
): Promise<UnitOff[]> {
  for (const u of units) {
    if (!opts.allowLocked) {
      const [lock] = await tx.query<{ locked_by: string | null }>("select locked_by from account_equipment where id = $1 and locked_at is not null for update", [u.unitId]);
      if (lock)
        throw new Error(
          `${unitWord(u.serial)} on ${u.customer} is locked${lock.locked_by ? ` by ${lock.locked_by}` : ""}. Only an Admin can return it, because the return takes it off the account.`,
        );
    }
    const [mod] = await tx.query<{ module_id: string }>("select module_id from modules where assigned_unit_id = $1 limit 1", [u.unitId]);
    if (mod) throw new Error(`Eversys module ${mod.module_id} is still on ${unitWord(u.serial)} at ${u.customer}. Swap it or return it first.`);
  }
  for (const u of units) {
    const copy = await retireUnitRecord(tx, u.unitId, by, { reason: "Returned to the warehouse" });
    if (copy == null) throw new Error(`${unitWord(u.serial)} is no longer on ${u.customer}.`);
    await tx.query("update account_equipment_retired set off_kind = 'returned' where id = $1", [copy]);
    await takeUnitOffOpenInstalls(tx, u.unitId);
    await dropEquipmentLinks(tx, u.unitId);
    const gone = await tx.query("delete from account_equipment where id = $1 returning id", [u.unitId]);
    if (!gone.length) throw new Error(`${unitWord(u.serial)} is no longer on ${u.customer}.`);
    await logOnAccount(tx, u.customer, u.unitId, by.name, line(u));
  }
  return units;
}

/** Return to barn's account side: the machine's units, when the record is at an account. */
export async function takeMachineOffAccounts(
  tx: Sql,
  rec: ReturningRecord,
  by: { userId: string | null; name: string | null },
  opts: { allowLocked: boolean } = { allowLocked: true },
): Promise<UnitOff[]> {
  return takeUnitsOff(tx, await unitsOffOnReturn(tx, rec), by, (u) => `Returned to the warehouse: ${unitWord(u.serial)}`, opts);
}

/**
 * "Take them off" (Link Check, 12/4): a machine returned to the barn before Return took its unit off (#244), its
 * record on a rack and its unit still listed. Inside the step it checks again, locked, that the record is still in stock
 * and returned after every unit on the machine was put on its account (`staleOnAccountRows`' rule); otherwise it
 * leaves it and says why.
 */
export async function takeStaleMachineOff(tx: Sql, machineId: number, by: { userId: string | null; name: string | null }): Promise<UnitOff[]> {
  // Its record, locked for the step, while it's still in stock.
  const [rec] = await tx.query<{ id: number }>(
    `select a.id from assets a where a.machine_id = $1 and ${IN_STOCK("a")} order by a.id desc limit 1 for update`,
    [machineId],
  );
  if (!rec) throw new Error("Its warehouse record isn't in stock now.");
  const [row] = await tx.query<{ returned_at: string | null; ok: boolean }>(
    `select to_char(r.at at time zone 'America/Chicago', 'YYYY-MM-DD') as returned_at,
            (r.at is not null and r.at > (select max(e.created_at) from account_equipment e where e.machine_id = $2)) as ok
       from (select max(c.created_at) as at from activity c where c.entity_type = 'asset' and c.entity_id = $1 and c.action = 'returned') r`,
    [rec.id, machineId],
  );
  if (!row.ok) throw new Error("It wasn't returned after its unit was put on the account. Check it by hand.");
  const units = await tx.query<{ id: number; customer: string; serial: string | null }>(
    "select id, customer, nullif(btrim(serial), '') as serial from account_equipment where machine_id = $1 order by id for update",
    [machineId],
  );
  const day = row.returned_at ?? "";
  return takeUnitsOff(
    tx,
    units.map((u) => ({ unitId: Number(u.id), customer: u.customer, serial: u.serial })),
    by,
    (u) => `Off the account: ${unitWord(u.serial)} went back to the warehouse${day ? ` (${day})` : ""}`,
  );
}

export type StaleOffResult = { machines: number; units: number; failed: { machineId: number; serial: string | null; customer: string; error: string }[] };

/**
 * "Take them off" (Link Check, 12/4): every machine returned to the barn after it was placed, one machine at a time,
 * each its own step: one that fails keeps none of its own saves and the rest go on. Admins only, as Link Check is.
 */
export async function takeStaleOffFor(sql: Sql, userId: string): Promise<StaleOffResult> {
  if (!(await canReviewNames(sql, userId))) throw new Error(LINK_CHECK_ADMIN_ONLY);
  const [{ name }] = await sql.query<{ name: string }>("select coalesce((select username from desk_accounts where user_id = $1), 'System') as name", [userId]);
  const out: StaleOffResult = { machines: 0, units: 0, failed: [] };
  for (const r of (await staleOnAccountRows(sql)).filter((x) => x.reason === "returned after it was placed")) {
    try {
      const units = await oneStep(sql, (tx) => takeStaleMachineOff(tx, r.machineId, { userId, name }), { actor: name, action: "return" });
      out.machines += 1;
      out.units += units.length;
    } catch (e) {
      out.failed.push({ machineId: r.machineId, serial: r.serial, customer: r.customer, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

export const takeStaleOff = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .handler(async ({ context }) => takeStaleOffFor(await getSql(), context.userId));
