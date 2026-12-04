/**
 * Link Check's review list (Chuy, 12/4): a machine on a rack whose unit is still listed on an account, decided one at a
 * time by an admin.
 * - "The account is right": the warehouse record goes to that account, as an approved Assign leaves one.
 * - "The rack is right": the unit comes off the account, as Return to barn does (#244): a hidden copy, not retired.
 * - "Leave it": kept as it is and off the list (a loaner, a shop machine), with Undo.
 * Each choice is its own step, and checks the machine again, locked, before it writes.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { getSql, oneStep, type Sql } from "@/lib/db";
import { canReviewNames, deskMiddleware } from "@/lib/ops/access";
import { unitWord } from "@/lib/ops/account-equip-import";
import { LINK_CHECK_ADMIN_ONLY } from "@/lib/ops/link-check";
import { IN_STOCK, leftMachines, MACHINE_REVIEW_LEFT_KEY } from "@/lib/ops/machine-moves";
import { takeUnitsOff } from "@/lib/ops/machine-return";

export type ReviewChoice = "account" | "rack" | "leave" | "undo";

type Who = { userId: string; name: string };

/** The machine's record in stock, locked for the step, and the units on it. Refused when it isn't on the list anymore. */
async function lockMachine(tx: Sql, machineId: number) {
  const [rec] = await tx.query<{ id: number; serial: string | null; stock_hold: string | null }>(
    `select a.id, nullif(btrim(a.serial), '') as serial, a.stock_hold from assets a
      where a.machine_id = $1 and ${IN_STOCK("a")} order by a.id desc limit 1 for update`,
    [machineId],
  );
  if (!rec) throw new Error("Its warehouse record isn't in stock now: it's off the list already.");
  const units = await tx.query<{ id: number; customer: string; customer_id: number | null; serial: string | null }>(
    "select id, customer, customer_id, nullif(btrim(serial), '') as serial from account_equipment where machine_id = $1 order by id for update",
    [machineId],
  );
  if (!units.length) throw new Error("No unit is listed on an account for it now: it's off the list already.");
  return { rec, units };
}

/** "The account is right": the warehouse record goes to the unit's account, as an approved Assign leaves it. */
async function accountIsRight(tx: Sql, machineId: number, who: Who): Promise<string> {
  const { rec, units } = await lockMachine(tx, machineId);
  const accounts = new Set(units.map((u) => u.customer.trim().toLowerCase()));
  if (accounts.size > 1) throw new Error(`Its units are on ${accounts.size} accounts (${[...new Set(units.map((u) => u.customer))].join(", ")}): check them by hand.`);
  if (rec.stock_hold) throw new Error("Its warehouse record is waiting on approval. Decide that first.");
  const u = units[0]!;
  await tx.query(
    `update assets set
        status = 'at-account',
        site = 'account',
        pallet = null,
        level = null,
        line_no = null,
        sold_to = $2,
        sold_to_id = coalesce((select own.id from directory_customers own where own.id = $3::int and own.archived = false), katz_customer_id($2::text)),
        locked_at = null,
        locked_by = null,
        updated_at = now()
      where id = $1`,
    [rec.id, u.customer, u.customer_id],
  );
  await tx.query("insert into activity (entity_type, entity_id, actor_name, action, detail) values ('asset', $1, $2, 'reviewed', $3)", [
    rec.id,
    who.name,
    `At ${u.customer}: the account was right (Link Check)`,
  ]);
  return `${unitWord(rec.serial)} is at ${u.customer} now.`;
}

/** "The rack is right": the units come off their accounts, as Return to barn does. */
async function rackIsRight(tx: Sql, machineId: number, who: Who): Promise<string> {
  const { rec, units } = await lockMachine(tx, machineId);
  const off = await takeUnitsOff(
    tx,
    units.map((u) => ({ unitId: Number(u.id), customer: u.customer, serial: u.serial })),
    who,
    (u) => `Off the account: ${unitWord(u.serial)} is on a rack in the warehouse (Link Check)`,
  );
  return `${unitWord(rec.serial)} is off ${[...new Set(off.map((u) => u.customer))].join(", ")}.`;
}

async function setLeft(sql: Sql, machineId: number, who: Who, leave: boolean): Promise<string> {
  const list = (await leftMachines(sql)).filter((x) => x.machineId !== machineId);
  if (leave) list.push({ machineId, by: who.name, at: new Date().toISOString() });
  await sql.query(
    `insert into desk_settings (key, value, updated_at) values ($1, $2, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [MACHINE_REVIEW_LEFT_KEY, JSON.stringify(list)],
  );
  return leave ? "Left as it is: off the list." : "Back on the list.";
}

/** One admin's choice for one machine. Returns what happened, in a line. */
export async function reviewMachineFor(sql: Sql, userId: string, machineId: number, choice: ReviewChoice): Promise<{ message: string }> {
  if (!(await canReviewNames(sql, userId))) throw new Error(LINK_CHECK_ADMIN_ONLY);
  const [{ name }] = await sql.query<{ name: string }>("select coalesce((select username from desk_accounts where user_id = $1), 'System') as name", [userId]);
  const who = { userId, name };
  if (choice === "leave" || choice === "undo") return { message: await setLeft(sql, machineId, who, choice === "leave") };
  const message =
    choice === "account"
      ? await oneStep(sql, (tx) => accountIsRight(tx, machineId, who), { actor: name, action: "review" })
      : await oneStep(sql, (tx) => rackIsRight(tx, machineId, who), { actor: name, action: "return" });
  // A machine decided is no longer "left as it is".
  if ((await leftMachines(sql)).some((x) => x.machineId === machineId)) await setLeft(sql, machineId, who, false);
  return { message };
}

export const reviewMachine = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: { machineId: number; choice: ReviewChoice }) =>
    z.object({ machineId: z.number().int().positive(), choice: z.enum(["account", "rack", "leave", "undo"]) }).parse(d),
  )
  .handler(async ({ data, context }) => reviewMachineFor(await getSql(), context.userId, data.machineId, data.choice));
