/**
 * Return to barn's account side (One Record Per Machine, M5 part 2; Chuy approved 12/4,
 * docs/superpowers/specs/2026-12-04-machines-m5-back-to-stock-design.md). Its own module, not machine-moves.ts: it
 * needs the account-equipment helpers, and machine-moves is read by Link Check, which read-by-id reads (an import loop).
 *
 * Everything here runs on the step's `tx`: no client of its own.
 */
import type { Sql } from "@/lib/db";
import { dropEquipmentLinks, logOnAccount, unitWord } from "@/lib/ops/account-equip-import";
import { retireUnitRecord } from "@/lib/ops/account-equip-retire";
import { takeUnitOffOpenInstalls } from "@/lib/ops/inspection-api";
import { unitsOffOnReturn, type ReturningRecord, type UnitOff } from "@/lib/ops/machine-moves";

/**
 * On the step's `tx`: each unit on the machine comes off its account. Its
 * record and links are kept as a hidden copy (off_kind 'returned': not on the Retired list, no Put back), it's taken
 * off open install lists, and it's deleted. A lock doesn't stop it (Chuy, 12/4); the copy keeps the lock with the
 * record. An Eversys module still on a unit refuses it, as Retire does.
 */
export async function takeMachineOffAccounts(
  tx: Sql,
  rec: ReturningRecord,
  by: { userId: string | null; name: string | null },
): Promise<UnitOff[]> {
  const units = await unitsOffOnReturn(tx, rec);
  for (const u of units) {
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
    await logOnAccount(tx, u.customer, u.unitId, by.name, `Returned to the warehouse: ${unitWord(u.serial)}`);
  }
  return units;
}
