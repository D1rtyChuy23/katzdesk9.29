/**
 * Machine moves as one step (One Record Per Machine, M5; Chuy approved 12/3,
 * docs/superpowers/specs/2026-12-03-machines-m5-warehouse-to-account-design.md).
 *
 * The Installed step: marking an install Installed puts its pulled warehouse records at the account, in the same step
 * as the Installed flag. A record with no serial is paired with the unit the install made, and the unit joins the
 * record's machine, so the warehouse history follows it. A record that can't go stays pulled, with its reason (Link
 * Check lists it), and Installed still goes through.
 *
 * Everything here runs on the step's `tx`: no client of its own.
 */
import { oneStep, type Sql } from "@/lib/db";
import { isAssignLock } from "@/lib/ops/equipment-lock-rules";
import { syncInstallUnits } from "@/lib/ops/inspection-api";

export type KeptReason = "waiting on a move" | "locked" | "no unit to pair";
export type InstalledStepResult = { placed: number[]; kept: { assetId: number; reason: KeptReason }[] };

type InstallRow = { id: number; customer: string; customer_id: number | null };
export type PulledRecord = { id: number; model: string | null; serial: string | null; machine_id: number | null; locked_by: string | null };

/** The unit a pulled record goes to on the install's account, or why it stays pulled. */
export type PulledVerdict = { kind: "placeable"; unitId: number; unitMachine: number | null } | { kind: KeptReason };

const sameAccount = (unit: { customer: string | null; customer_id: number | null }, install: InstallRow) =>
  unit.customer_id != null && install.customer_id != null
    ? Number(unit.customer_id) === Number(install.customer_id)
    : (unit.customer ?? "").trim().toLowerCase() === install.customer.trim().toLowerCase();

/**
 * Where a record pulled for `install` would go: the account unit with its serial on the install's account, or (no
 * serial) the first unit of its model with no serial that the install made or lists, isn't locked, and isn't already a
 * warehouse record's machine. `used` holds units already paired in this step.
 */
export async function classifyPulledRecord(sql: Sql, rec: PulledRecord, install: InstallRow, used: Set<number> = new Set()): Promise<PulledVerdict> {
  // A person's lock keeps it. The assignment's own lock, either spelling (0091 stamped the older one), doesn't.
  if (rec.locked_by && !isAssignLock(rec.locked_by)) return { kind: "locked" };
  const [{ counts }] = await sql.query<{ counts: boolean }>("select katz_serial_counts(katz_serial_key($1::text)) as counts", [rec.serial]);
  if (counts) {
    const units = await sql.query<{ id: number; customer: string | null; customer_id: number | null; machine_id: number | null }>(
      `select id, customer, customer_id, machine_id from account_equipment
        where coalesce(nullif(serial_key, ''), katz_serial_key(serial)) = katz_serial_key($1::text)
        order by id`,
      [rec.serial],
    );
    const here = units.find((u) => sameAccount(u, install));
    if (here) return { kind: "placeable", unitId: Number(here.id), unitMachine: here.machine_id };
    return units.length ? { kind: "waiting on a move" } : { kind: "no unit to pair" };
  }
  const [pair] = await sql.query<{ id: number; machine_id: number | null }>(
    `select e.id, e.machine_id from account_equipment e
      where (e.created_by_install = $1
             or exists (select 1 from install_inspection_units l where l.install_id = $1 and l.equipment_id = e.id))
        and lower(btrim(coalesce(nullif(e.catalog_model, ''), e.equipment_name))) = lower(btrim($2::text))
        and not katz_serial_counts(coalesce(nullif(e.serial_key, ''), katz_serial_key(e.serial)))
        and e.locked_at is null
        and not exists (select 1 from assets x where x.machine_id = e.machine_id)
        and (($3::int is not null and e.customer_id = $3::int) or lower(btrim(e.customer)) = lower(btrim($4::text)))
        and not (e.id = any($5::int[]))
      order by e.id
      limit 1`,
    [install.id, rec.model ?? "", install.customer_id, install.customer, [...used]],
  );
  return pair ? { kind: "placeable", unitId: Number(pair.id), unitMachine: pair.machine_id } : { kind: "no unit to pair" };
}

/**
 * The Installed step, on the step's `tx`: the flag (when `mark` is given), the install's units (as opening it builds
 * them), then each pulled record to the account or kept with its reason.
 */
export async function installedStep(
  tx: Sql,
  installId: number,
  mark: { equipStatus: string; complete: boolean } | null,
  userId: string | null,
): Promise<InstalledStepResult> {
  const [install] = await tx.query<InstallRow>("select id, customer, customer_id from installs where id = $1", [installId]);
  if (!install) throw new Error("Install not found");
  if (mark) {
    await tx.query("update installs set equip_status = $2, complete = $3, updated_at = now() where id = $1", [installId, mark.equipStatus, mark.complete]);
  }
  await syncInstallUnits(tx, installId);
  const records = await tx.query<PulledRecord>(
    // Locked for the step: a Return or Unassign at the same moment waits, so a record placed here is still pulled.
    "select id, model, serial, machine_id, locked_by from assets where install_id = $1 and status = 'assigned' order by id for update",
    [installId],
  );
  const [{ name }] = await tx.query<{ name: string }>(
    "select coalesce((select username from desk_accounts where user_id = $1), 'System') as name",
    [userId],
  );
  const out: InstalledStepResult = { placed: [], kept: [] };
  const used = new Set<number>();
  for (const rec of records) {
    const verdict = await classifyPulledRecord(tx, rec, install, used);
    if (verdict.kind !== "placeable") {
      out.kept.push({ assetId: Number(rec.id), reason: verdict.kind });
      continue;
    }
    used.add(verdict.unitId);
    // A no-serial unit joins the record's machine; its own machine, left with no record, is marked merged into it.
    // Not while another listed unit is on the record's machine (an earlier stay): two listed units never share one.
    const joins =
      rec.machine_id != null &&
      verdict.unitMachine != null &&
      Number(verdict.unitMachine) !== Number(rec.machine_id) &&
      !(
        await tx.query("select 1 from account_equipment where machine_id = $1 and id <> $2 limit 1", [rec.machine_id, verdict.unitId])
      ).length;
    if (joins) {
      await tx.query("update account_equipment set machine_id = $2, updated_at = now() where id = $1", [verdict.unitId, rec.machine_id]);
      await tx.query(
        `update machines set merged_into = $2
          where id = $1 and merged_into is null and not katz_machine_in_use($1, 'account_equipment', $3)`,
        [verdict.unitMachine, rec.machine_id, verdict.unitId],
      );
    }
    // The record ends the way an approved Assign leaves one, and still names its install.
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
      [rec.id, install.customer, install.customer_id],
    );
    await tx.query(
      "insert into activity (entity_type, entity_id, actor_name, action, detail) values ('asset', $1, $2, 'installed', $3)",
      [rec.id, name, `Installed at ${install.customer} with install #${installId}`],
    );
    out.placed.push(Number(rec.id));
  }
  return out;
}

/**
 * An install that's already Installed taking pulled records later (a ticket merged into it, a move request approved):
 * they go through the same step. Does nothing while the install isn't Installed.
 */
export async function placeInstalledRecords(sql: Sql, installId: number, userId: string | null): Promise<InstalledStepResult> {
  const [row] = await sql.query<{ done: boolean; name: string }>(
    `select (coalesce(i.complete, false) or coalesce(i.equip_status, '') = 'Installed') as done,
            coalesce((select username from desk_accounts where user_id = $2), 'System') as name
       from installs i where i.id = $1`,
    [installId, userId],
  );
  if (!row?.done) return { placed: [], kept: [] };
  // Only who: each save in the step keeps its own history action.
  return oneStep(sql, (tx) => installedStep(tx, installId, null, userId), { actor: row.name });
}

/** The warehouse record as Return reads it. */
export type ReturningRecord = { status: string | null; sold_to: string | null; machine_id: number | null };

/**
 * Whether Return to barn takes this record's machine off its account (M5 part 2, Chuy 12/4): a record at the account.
 * One still pulled for a pending install is "Remove" from it, as before; a sold one keeps the owner's rule.
 */
export function returnTakesUnits(rec: ReturningRecord): boolean {
  if (rec.machine_id == null) return false;
  const status = (rec.status ?? "").trim();
  if (status === "at-account") return true;
  return Boolean(rec.sold_to?.trim()) && !["assigned", "sold", "removed"].includes(status);
}

export type UnitOff = { unitId: number; customer: string; serial: string | null };

/** The account units Return would take off with this record, for the Return form's warning. Reads only. */
export async function unitsOffOnReturn(sql: Sql, rec: ReturningRecord): Promise<UnitOff[]> {
  if (!returnTakesUnits(rec)) return [];
  const rows = await sql.query<{ id: number; customer: string; serial: string | null }>(
    "select id, customer, nullif(btrim(serial), '') as serial from account_equipment where machine_id = $1 order by id",
    [rec.machine_id],
  );
  return rows.map((r) => ({ unitId: Number(r.id), customer: r.customer, serial: r.serial }));
}


/** A warehouse record in stock, as M4's status rule reads it (0153's in_stock): on a rack or a stock place, not sold to anyone. */
export const IN_STOCK = (a: string) =>
  `${a}.status in ('ready', 'deployed') and coalesce(btrim(${a}.sold_to), '') = '' and coalesce(${a}.site, '') not in ('field', 'sold', 'account', 'removed')`;

export type StaleReason = "returned after it was placed" | "no Return on record" | "its unit was added after it came back";

/** Machines a person left as they are on Link Check's review list (12/4), in desk_settings as JSON. */
export const MACHINE_REVIEW_LEFT_KEY = "machine_review_left";
export type LeftMachine = { machineId: number; by: string | null; at: string };

export async function leftMachines(sql: Pick<Sql, "query">): Promise<LeftMachine[]> {
  const [row] = await sql
    .query<{ value: string | null }>("select value from desk_settings where key = $1", [MACHINE_REVIEW_LEFT_KEY])
    .catch(() => [] as { value: string | null }[]);
  try {
    const list = JSON.parse(row?.value ?? "[]");
    return Array.isArray(list) ? list.filter((x) => Number.isInteger(x?.machineId)) : [];
  } catch {
    return [];
  }
}

export type StaleRow = {
  machineId: number;
  assetId: number;
  serial: string | null;
  model: string | null;
  customer: string;
  /** How many accounts its units are on (more than one: check by hand). */
  accounts: number;
  /** The warehouse record: "ready", "deployed", its place (a site id) and spot. */
  whStatus: string | null;
  whSite: string | null;
  whSpot: string | null;
  returnedAt: string | null;
  reason: StaleReason;
};

/**
 * Machines on a rack whose unit is still listed on an account (Link Check's "on an account and also in the warehouse"),
 * each with why: returned to the barn after every unit on it was put on its account (Return before #244 left the unit:
 * "Take them off" handles these), or not (a person checks: the account may be right and the rack record stale).
 * Machines a person left as they are are left out (`left` true lists only those).
 */
export async function staleOnAccountRows(sql: Pick<Sql, "query">, opts: { left?: boolean } = {}): Promise<StaleRow[]> {
  const left = new Set((await leftMachines(sql)).map((x) => x.machineId));
  const rows = await sql.query<{
    machine_id: number;
    asset_id: number;
    serial: string | null;
    model: string | null;
    customer: string;
    accounts: number;
    wh_status: string | null;
    wh_site: string | null;
    wh_spot: string | null;
    returned_day: string | null;
    after: boolean | null;
  }>(
    `with rec as (
       select distinct on (a.machine_id) a.machine_id, a.id as asset_id, nullif(btrim(a.serial), '') as serial, a.model,
              a.status as wh_status, nullif(btrim(a.site), '') as wh_site,
              nullif(concat_ws('-', nullif(btrim(a.pallet), ''), a.level::text, a.line_no::text), '') as wh_spot
         from assets a
        where a.machine_id is not null and ${IN_STOCK("a")}
          and exists (select 1 from account_equipment e where e.machine_id = a.machine_id)
        order by a.machine_id, a.id desc
     ),
     t as (
       select rec.*,
              (select e.customer from account_equipment e where e.machine_id = rec.machine_id order by e.id limit 1) as customer,
              (select count(distinct lower(btrim(e.customer))) from account_equipment e where e.machine_id = rec.machine_id)::int as accounts,
              (select max(c.created_at) from activity c where c.entity_type = 'asset' and c.entity_id = rec.asset_id and c.action = 'returned') as returned_at,
              (select max(e.created_at) from account_equipment e where e.machine_id = rec.machine_id) as unit_at
         from rec
     )
     select machine_id, asset_id, serial, model, customer, accounts, wh_status, wh_site, wh_spot,
            to_char(returned_at at time zone 'America/Chicago', 'YYYY-MM-DD') as returned_day,
            returned_at > unit_at as after
       from t
      order by lower(customer), machine_id`,
  );
  return rows
    .filter((r) => left.has(Number(r.machine_id)) === Boolean(opts.left))
    .map((r) => ({
      machineId: Number(r.machine_id),
      assetId: Number(r.asset_id),
      serial: r.serial,
      model: r.model,
      customer: r.customer,
      accounts: Number(r.accounts),
      whStatus: r.wh_status,
      whSite: r.wh_site,
      whSpot: r.wh_spot,
      returnedAt: r.returned_day,
      reason: r.returned_day == null ? "no Return on record" : r.after ? "returned after it was placed" : "its unit was added after it came back",
    }));
}
