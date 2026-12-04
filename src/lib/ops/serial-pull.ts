import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { getSql, oneStep, type Sql } from "@/lib/db";
import { canReviewNames, deskMiddleware } from "@/lib/ops/access";
import { installMachines, serializeMachines } from "@/lib/ops/machines";
import { foldVisitUnits, applySerialInPlace, dedupeMachineSerials } from "@/lib/ops/install-form";
import { catalogModels } from "@/lib/ops/equipment";
import { catalogNames } from "@/lib/ops/inspection-api";
import { assertUnitUnlocked, assertUnlocked } from "@/lib/ops/equipment-lock";
import { LOCKED_BY_ASSIGNED } from "@/lib/ops/equipment-lock-rules";
import { isBarn, siteLabel, slotId } from "@/lib/ops/warehouse";
import { normalizeCustomerKey, serialKey as accountSerialKey } from "@/lib/ops/account-equip";
import { woCanonical } from "@/lib/ops/corrigo";
import { listedAccountSql } from "@/lib/ops/bill-account";

export type SerialHit = {
  assetId: number;
  serial: string;
  model: string;
  location: string;
  status: string;
  soldTo: string | null;
  installId: number | null;
  jobId: number | null;
  notes: string | null;
  powerVoltage: string;
  available: boolean;
  allocatedTo: string | null;
};

export type SerialPullResult = {
  serial: string;
  found: boolean;
  pulled: boolean;
  needsConfirm: boolean;
  alreadyHere: boolean;
  allocatedTo: string | null;
  notice: string;
  model: string | null;
  powerVoltage: string | null;
  location: string | null;
  assetId: number | null;
  /** The serial is already on a different row of this install. Do not copy it onto the row being edited. */
  duplicateOnInstall?: boolean;
  /** Someone who isn't an Admin said yes to the move: it is asked of an Admin instead (11/19). Nothing moved. */
  moveAsked?: boolean;
  /**
   * The serial is on this other account's machines. With needsConfirm the person is asked to move it to the install;
   * sending this name back as `moveFrom` says yes.
   */
  moveFrom?: string | null;
};

type AssetLite = {
  id: number;
  model: string;
  serial: string | null;
  status: string;
  site: string;
  pallet: string | null;
  level: number | null;
  line_no: number | null;
  sold_to: string | null;
  install_id: number | null;
  job_id: number | null;
  notes: string | null;
  purpose: string | null;
  origin_site: string | null;
  origin_pallet: string | null;
  origin_level: number | null;
  customer_owned: string | null;
  stock_hold: string | null;
  stock_hold_customer: string | null;
  locked_at?: unknown;
  locked_by?: string | null;
};

/** The one serial key (src/lib/ops/account-equip.ts): any case, spacing, # or invisible character. */
export function serialKey(raw: string | null | undefined): string {
  return accountSerialKey(raw);
}

function voltageFrom(text: string | null | undefined): string {
  if (!text) return "";
  const m = text.match(/\b(\d{2,3}\s*V(?:\s*\/\s*[^\s,;]+)?(?:\s*\/\s*\d{1,3}A)?)\b/i);
  return m ? m[1]!.replace(/\s+/g, " ") : "";
}

function locationOf(a: AssetLite): string {
  if (a.pallet && a.level != null) return slotId(a.pallet, Number(a.level), a.line_no);
  return siteLabel(a.site);
}

function allocatedLabel(a: AssetLite): string | null {
  if (a.stock_hold === "assign") {
    return a.stock_hold_customer ? `Pending outbound · ${a.stock_hold_customer}` : "Pending outbound";
  }
  if (a.sold_to?.trim()) return a.sold_to.trim();
  if (a.status === "sold") return "sold";
  if (a.status === "assigned" || a.install_id || a.job_id) {
    return a.sold_to?.trim() || "another account";
  }
  if (a.status === "deployed" || !isBarn(a.site)) {
    return a.purpose?.trim() || siteLabel(a.site);
  }
  return null;
}

function isAvailable(a: AssetLite): boolean {
  if (a.stock_hold === "assign") return false;
  if (a.status === "sold") return false;
  if (a.status === "assigned") return false;
  if (a.install_id || a.job_id) return false;
  if (a.sold_to) return false;
  return a.status === "ready" && isBarn(a.site);
}

function toHit(a: AssetLite): SerialHit {
  const allocatedTo = isAvailable(a) ? null : allocatedLabel(a);
  return {
    assetId: a.id,
    serial: a.serial ?? "",
    model: a.model,
    location: locationOf(a),
    status: a.status,
    soldTo: a.sold_to,
    installId: a.install_id,
    jobId: a.job_id,
    notes: a.notes,
    powerVoltage: voltageFrom(a.notes) || voltageFrom(a.purpose),
    available: isAvailable(a),
    allocatedTo,
  };
}

export async function ensureSerialNotice(sql: Sql): Promise<void> {
  await sql.query("alter table installs add column if not exists serial_notice text");
  await sql.query("alter table service_jobs add column if not exists serial_notice text");
}

async function readySql() {
  const { ensureSeeded } = await import("@/lib/ops/seed.server");
  await ensureSeeded();
  return getSql();
}

async function deskUsername(sql: Sql, userId: string): Promise<string> {
  const rows = await sql.query<{ username: string }>(
    "select username from desk_accounts where user_id = $1",
    [userId],
  );
  return rows[0]?.username || "Teammate";
}

async function logActivity(
  sql: Sql,
  userId: string,
  entityType: string,
  entityId: number,
  action: string,
  detail?: string | null,
) {
  const actor = await deskUsername(sql, userId);
  await sql.query(
    `insert into activity (entity_type, entity_id, actor_name, action, detail)
     values ($1, $2, $3, $4, $5)`,
    [entityType, entityId, actor, action, detail ?? null],
  );
}

type AccountSerialHit = {
  id: number;
  customer: string;
  catalogModel: string;
  serial: string | null;
  electrical: string | null;
};

/**
 * The account unit that has this serial. Only units on an account count: Remove takes a unit off its account
 * (account_equipment_retired keeps it), so a retired unit holds no serial. When the serial is on this account and
 * on another one too, this account's unit is the one found.
 */
async function loadAccountSerial(sql: Sql, raw: string, customer = ""): Promise<AccountSerialHit | null> {
  const key = serialKey(raw);
  if (!key) return null;
  const rows = await sql
    .query<{
      id: number;
      customer: string;
      catalog_model: string;
      serial: string | null;
      electrical: string | null;
      serial_key: string | null;
    }>(
      `select id, customer, catalog_model, serial, electrical, serial_key
         from account_equipment
        where serial_key is not null and serial_key <> ''
        order by id`,
    )
    .catch(() => []);
  const matches = rows.filter((r) => (r.serial_key || serialKey(r.serial)) === key);
  if (!matches.length) return null;
  const here = customer ? matches.find((r) => normalizeCustomerKey(r.customer) === normalizeCustomerKey(customer)) : undefined;
  const row = here ?? matches[0]!;
  return {
    id: Number(row.id),
    customer: row.customer,
    catalogModel: row.catalog_model,
    serial: row.serial,
    electrical: row.electrical,
  };
}

async function loadBySerial(sql: Sql, raw: string): Promise<AssetLite | null> {
  const key = serialKey(raw);
  if (!key) return null;
  const rows = await sql.query<AssetLite>(
    `select id, model, serial, status, site, pallet, level, line_no, sold_to, install_id, job_id,
            notes, purpose, origin_site, origin_pallet, origin_level, customer_owned,
            stock_hold, stock_hold_customer, locked_at, locked_by
       from assets
      where serial is not null and btrim(serial) <> ''`,
  );
  const matches = rows.filter((r) => serialKey(r.serial) === key);
  if (!matches.length) return null;
  return (
    matches.find((a) => isAvailable(a)) ??
    matches.find((a) => a.status !== "sold") ??
    matches[0] ??
    null
  );
}

function notFoundResult(serial: string): SerialPullResult {
  const notice = `Serial ${serial} not found in warehouse.`;
  return {
    serial,
    found: false,
    pulled: false,
    needsConfirm: false,
    alreadyHere: false,
    allocatedTo: null,
    notice,
    model: null,
    powerVoltage: null,
    location: null,
    assetId: null,
  };
}

function pulledNotice(serial: string, hit: SerialHit, extra?: string): string {
  const bits = [`Serial ${serial} pulled from warehouse`, hit.model, hit.location];
  if (extra) bits.push(extra);
  return bits.filter(Boolean).join(" · ");
}

async function setInstallNotice(sql: Sql, id: number, notice: string) {
  await sql.query("update installs set serial_notice = $2, updated_at = now() where id = $1", [id, notice]);
}

async function setJobNotice(sql: Sql, id: number, notice: string) {
  await sql.query("update service_jobs set serial_notice = $2, updated_at = now() where id = $1", [id, notice]);
}

async function attachAsset(
  sql: Sql,
  userId: string,
  asset: AssetLite,
  opts: { customer: string; installId?: number; jobId?: number },
) {
  // A sold unit or one a person locked stays put; an assignment's own lock moves with a confirmed reuse, as before.
  await assertUnlocked(sql, asset, { release: true });
  const originSite = asset.origin_site ?? asset.site;
  const originPallet = asset.origin_pallet ?? asset.pallet;
  const originLevel = asset.origin_level ?? asset.level;
  const purpose = opts.installId
    ? asset.customer_owned
      ? "Customer-owned / loaner"
      : "Install"
    : asset.customer_owned
      ? "Customer-owned / service loaner"
      : "Service";
  await sql.query(
    `update assets set
        status = 'assigned',
        site = 'field',
        pallet = null,
        level = null,
        line_no = null,
        install_id = $2,
        job_id = $3,
        sold_to = $4,
        -- The install's or ticket's account with its name (C6), else the account the name finds.
        sold_to_id = coalesce(
          (select ${listedAccountSql("i.customer_id", "i.customer")} from installs i where i.id = $2 and btrim(i.customer) = btrim($4)),
          (select ${listedAccountSql("j.customer_id", "j.customer")} from service_jobs j where j.id = $3 and btrim(j.customer) = btrim($4)),
          katz_customer_id($4)),
        origin_site = $5,
        origin_pallet = $6,
        origin_level = $7,
        purpose = $8,
        locked_at = now(),
        locked_by = $9,
        updated_at = now()
      where id = $1`,
    [
      asset.id,
      opts.installId ?? null,
      opts.jobId ?? null,
      opts.customer,
      originSite,
      originPallet,
      originLevel,
      purpose,
      LOCKED_BY_ASSIGNED,
    ],
  );
  const detail = `Pulled ${asset.model}${asset.serial ? " · " + asset.serial : ""} from ${locationOf(asset)}.`;
  if (opts.installId) {
    await logActivity(sql, userId, "install", opts.installId, "assigned-asset", detail);
  }
  if (opts.jobId) {
    const kind = (
      await sql.query<{ kind: string }>("select kind from service_jobs where id = $1", [opts.jobId])
    )[0]?.kind;
    if (kind) await logActivity(sql, userId, kind, opts.jobId, "assigned-asset", detail);
  }
  await logActivity(sql, userId, "asset", asset.id, "assigned-serial", detail);
}

export async function writeInstallSerial(
  sql: Sql,
  installId: number,
  serial: string,
  machineIndex: number | null,
  fill: { model: string | null; powerVoltage: string | null },
): Promise<"updated" | "already" | "duplicate" | "added"> {
  const row = (
    await sql.query<{
      equipment: string | null;
      serial: string | null;
      power_voltage: string | null;
      machines: string | null;
    }>("select equipment, serial, power_voltage, machines from installs where id = $1", [installId])
  )[0];
  if (!row) return "already";
  // The list the install window and pre-inspection read, split with the real equipment catalog. Using the install's
  // own text as the catalog saved the whole typed text as one machine, and a serial line read as a machine.
  const catalog = catalogModels([...(await catalogNames(sql)), fill.model ?? ""]);
  let specs = installMachines(row, catalog).machines;
  if (!specs.length) {
    specs = [{ equipment: row.equipment ?? fill.model ?? "", serial: row.serial ?? "", powerVoltage: row.power_voltage ?? "" }];
  }
  const placed = applySerialInPlace(specs, machineIndex, serial);
  if (placed.status === "duplicate") return "duplicate";
  let status: "updated" | "already" | "added" = placed.status === "updated" ? "updated" : "already";
  specs = placed.rows;
  if (status === "already" && machineIndex == null) {
    const model = (fill.model ?? "").trim();
    const folded = foldVisitUnits(specs, [{ model: model || "Equipment", serial }]);
    if (folded.added) {
      specs = folded.rows;
      status = "added";
    }
  }
  specs = dedupeMachineSerials(specs);
  const packed = serializeMachines(specs);
  await sql.query(
    `update installs set equipment = $2, serial = $3, power_voltage = $4, machines = $5, updated_at = now()
      where id = $1`,
    [installId, packed.equipment, packed.serial, packed.powerVoltage, packed.machines],
  );
  return status;
}

/** The serial is on another row of this install: nothing else is written or pulled, and the row being typed keeps the serial it had. */
async function alreadyOnInstall(sql: Sql, installId: number, serial: string, model: string | null): Promise<SerialPullResult> {
  const notice = `Serial ${serial} is already on this install.`;
  await setInstallNotice(sql, installId, notice);
  return {
    serial,
    found: true,
    pulled: false,
    needsConfirm: false,
    alreadyHere: true,
    duplicateOnInstall: true,
    allocatedTo: null,
    notice,
    model,
    powerVoltage: null,
    location: null,
    assetId: null,
  };
}

const lookupInput = z.object({ serial: z.string() });

export const lookupSerial = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: { serial: string }) => lookupInput.parse(d))
  .handler(async ({ data }): Promise<{ serial: string; hit: SerialHit | null }> => {
    const sql = await readySql();
    await ensureSerialNotice(sql);
    const serial = data.serial.trim();
    if (!serialKey(serial)) return { serial, hit: null };
    const asset = await loadBySerial(sql, serial);
    return { serial, hit: asset ? toHit(asset) : null };
  });

const applyInput = z.object({
  serial: z.string().min(1),
  installId: z.number().optional(),
  jobId: z.number().optional(),
  machineIndex: z.number().nullable().optional(),
  confirmReuse: z.boolean().optional(),
  /** Yes to moving the serial off this account (the name the person was shown). */
  moveFrom: z.string().max(300).optional(),
});

export type SerialPullInput = z.infer<typeof applyInput>;

export const applySerialPull = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: z.infer<typeof applyInput>) => applyInput.parse(d))
  .handler(async ({ data, context }): Promise<SerialPullResult> => {
    const sql = await readySql();
    await ensureSerialNotice(sql);
    return pullSerial(sql, context.userId, data);
  });

/** What the serial box on an install or a ticket does with a serial. Exported for its tests. */
export async function pullSerial(sql: Sql, userId: string, data: SerialPullInput): Promise<SerialPullResult> {
    const context = { userId };
    const serial = data.serial.trim();
    if (!serialKey(serial)) {
      return notFoundResult(serial);
    }
    if (!data.installId && !data.jobId) {
      throw new Error("Pick an install or ticket to attach this serial.");
    }

    let customer = "";
    if (data.installId) {
      const inst = (
        await sql.query<{ customer: string }>("select customer from installs where id = $1", [data.installId])
      )[0];
      if (!inst) throw new Error("Install not found");
      customer = inst.customer;
    } else if (data.jobId) {
      const job = (
        await sql.query<{ customer: string | null; merged_install_id: number | null }>("select customer, merged_install_id from service_jobs where id = $1", [data.jobId])
      )[0];
      if (!job) throw new Error("Ticket not found");
      // A ticket merged into an install (10/30): its units are the install's now.
      if (job.merged_install_id) throw new Error(`This ticket was merged into install #${job.merged_install_id}. Pull the serial onto the install.`);
      customer = job.customer ?? "";
    }

    const accountHit = await loadAccountSerial(sql, serial, customer);
    if (accountHit) {
      const same =
        !!customer &&
        normalizeCustomerKey(accountHit.customer) === normalizeCustomerKey(customer);
      if (same) {
        const canonical = accountHit.serial ?? serial;
        const notice = `Serial ${canonical} is already on this account · ${accountHit.catalogModel}`;
        if (data.installId) {
          const wrote = await writeInstallSerial(sql, data.installId, canonical, data.machineIndex ?? null, {
            model: accountHit.catalogModel,
            powerVoltage: null,
          });
          if (wrote === "duplicate") return alreadyOnInstall(sql, data.installId, canonical, accountHit.catalogModel);
          await setInstallNotice(sql, data.installId, data.machineIndex == null ? notice : "");
        }
        if (data.jobId) {
          const job = (
            await sql.query<{ kind: string; equipment: string | null }>(
              "select kind, equipment from service_jobs where id = $1",
              [data.jobId],
            )
          )[0];
          if (job && !job.equipment && accountHit.catalogModel) {
            await sql.query("update service_jobs set equipment = $2, updated_at = now() where id = $1", [
              data.jobId,
              accountHit.catalogModel,
            ]);
          }
          await setJobNotice(sql, data.jobId, notice);
        }
        return {
          serial: canonical,
          found: true,
          pulled: false,
          needsConfirm: false,
          alreadyHere: true,
          allocatedTo: null,
          notice,
          model: accountHit.catalogModel,
          powerVoltage: null,
          location: accountHit.customer,
          assetId: null,
        };
      }
      // On an install (11/17): ask, and move it on a yes. Nothing is written until then.
      if (data.installId) {
        const shown = accountHit.serial ?? serial;
        if (!data.moveFrom || normalizeCustomerKey(data.moveFrom) !== normalizeCustomerKey(accountHit.customer)) {
          return {
            serial: shown,
            found: true,
            pulled: false,
            needsConfirm: true,
            alreadyHere: false,
            allocatedTo: accountHit.customer,
            notice: `Serial ${shown} is on ${accountHit.customer}'s inventory.`,
            model: accountHit.catalogModel,
            powerVoltage: null,
            location: accountHit.customer,
            assetId: null,
            moveFrom: accountHit.customer,
          };
        }
        // Moving a unit between accounts is an Admin's (11/19): anyone else's yes asks an Admin, and nothing moves yet.
        if (!(await canReviewNames(sql, userId))) {
          const { askMove } = await import("@/lib/ops/move-requests");
          await askMove(sql, userId, { unitId: accountHit.id, fromCustomer: accountHit.customer, installId: data.installId, serial: shown, machineIndex: data.machineIndex ?? null });
          return {
            serial: shown,
            found: true,
            pulled: false,
            needsConfirm: false,
            alreadyHere: false,
            allocatedTo: accountHit.customer,
            notice: `Move asked: an Admin confirms moving serial ${shown} from ${accountHit.customer} to this install.`,
            model: accountHit.catalogModel,
            powerVoltage: null,
            location: accountHit.customer,
            assetId: null,
            moveAsked: true,
          };
        }
        // A second unit with this serial (old data) would block the new account's unit after the old one came off: the
        // move is refused before anything moves (review, 11/23, migration 0137).
        const second = (
          await sql.query<{ customer: string; name: string | null }>(
            `select customer, coalesce(nullif(btrim(equipment_name), ''), catalog_model) as name from account_equipment
              where katz_serial_counts($1) and id <> $2
                and (serial_key = $1 or (coalesce(serial_key, '') = '' and katz_serial_key(serial) = $1))
              limit 1`,
            [serialKey(shown), accountHit.id],
          )
        )[0];
        if (second) throw new Error(`Serial ${shown} is also on ${second.customer}${second.name ? ` (${second.name})` : ""}. Merge or fix that one first, then move it.`);
        const before = (
          await sql.query<{ equipment: string | null; serial: string | null; power_voltage: string | null; machines: string | null; wo: string | null }>(
            "select equipment, serial, power_voltage, machines, wo from installs where id = $1",
            [data.installId],
          )
        )[0];
        const actor = await deskUsername(sql, context.userId);
        // A locked unit waits for its owner (Chuy, 12/4): refused before anything is written.
        await assertUnitUnlocked(sql, accountHit.id);
        const installId = data.installId;
        const note = movedNote(accountHit.customer, installId, before?.wo ?? null, actor);
        // One step (M5 part 3, Chuy 12/4): the same unit moves to the install's account, keeping its id, details and
        // history; the machine's timeline reads "moved", and the old account lists it under Machines that were here.
        // The install's list, the unit, its Eversys module and its open installs on the old account go together.
        const moved = await oneStep(
          sql,
          async (tx) => {
            // Locked meanwhile: refused here too, with its owner's message.
            await assertUnitUnlocked(tx, accountHit.id);
            const wrote = await writeInstallSerial(tx, installId, shown, data.machineIndex ?? null, { model: accountHit.catalogModel, powerVoltage: null });
            if (wrote === "duplicate") return alreadyOnInstall(tx, installId, shown, accountHit.catalogModel);
            const { syncInstallUnits, takeUnitOffOpenInstalls } = await import("@/lib/ops/inspection-api");
            // Off the old account's open installs, as when it left by Remove.
            await takeUnitOffOpenInstalls(tx, accountHit.id, { keep: true });
            const [to] = await tx.query<{ customer: string }>(
              `update account_equipment a
                  set customer = i.customer,
                      customer_id = coalesce(${listedAccountSql("i.customer_id", "i.customer")}, katz_customer_id(i.customer)),
                      updated_at = now()
                 from installs i
                where a.id = $1 and i.id = $2 and lower(btrim(a.customer)) = lower(btrim($3)) and a.locked_at is null
                returning a.customer`,
              [accountHit.id, installId, accountHit.customer],
            );
            if (!to) throw new Error(`Serial ${shown} is no longer on ${accountHit.customer}. Look it up again.`);
            // Its Eversys module is in the machine: it goes along.
            await tx.query(
              `update modules
                  set assigned_customer = $2,
                      assigned_customer_id = (select a.customer_id from account_equipment a where a.id = $1),
                      location = case when lower(btrim(coalesce(location, ''))) = lower(btrim($3)) then $2 else location end,
                      updated_at = now()
                where assigned_unit_id = $1`,
              [accountHit.id, to.customer, accountHit.customer],
            );
            // The install's own blank unit for this machine (made when the install was opened), when there's just one:
            // what was recorded on it (checks, photos, its place on the visit) goes onto the moved unit, so the sync
            // drops the empty twin instead of keeping a blank one with the checks.
            const blanks = await tx.query<{ id: number }>(
              `select a.id from install_inspection_units u join account_equipment a on a.id = u.equipment_id
                where u.install_id = $1 and a.id <> $2 and a.locked_at is null and a.created_by_install = $1
                  and not katz_serial_counts(coalesce(nullif(a.serial_key, ''), katz_serial_key(a.serial)))
                  and lower(btrim(coalesce(nullif(a.catalog_model, ''), a.equipment_name))) = lower(btrim($3::text))`,
              [installId, accountHit.id, accountHit.catalogModel],
            );
            if (blanks.length === 1) {
              const blank = blanks[0]!.id;
              await tx.query("update install_inspection_items set equipment_id = $3 where install_id = $1 and equipment_id = $2", [installId, blank, accountHit.id]);
              await tx.query("update install_inspection_photos set equipment_id = $3 where install_id = $1 and equipment_id = $2", [installId, blank, accountHit.id]);
              await tx.query(
                `update install_inspection_units set equipment_id = $3
                  where install_id = $1 and equipment_id = $2
                    and not exists (select 1 from install_inspection_units x where x.install_id = $1 and x.equipment_id = $3)`,
                [installId, blank, accountHit.id],
              );
              // The blank twin, empty now, goes: only one this install made, and only when nothing else names it. Its
              // machine, left with no record, is marked merged into the moved unit's (as the Installed step does).
              const gone = await tx.query<{ machine_id: number | null }>(
                `delete from account_equipment a
                  where a.id = $1 and a.created_by_install = $2
                    and not exists (select 1 from install_inspection_units x where x.equipment_id = a.id)
                    and not exists (select 1 from ticket_units t where t.account_equipment_id = a.id)
                    and not exists (select 1 from pm_runbook_unit_links l where l.account_equipment_id = a.id)
                    and not exists (select 1 from machine_parts m where m.account_equipment_id = a.id)
                    and not exists (select 1 from modules m where m.assigned_unit_id = a.id)
                  returning a.machine_id`,
                [blank, installId],
              );
              const twinMachine = gone[0]?.machine_id;
              if (twinMachine != null)
                await tx.query(
                  `update machines set merged_into = (select machine_id from account_equipment where id = $2)
                    where id = $1 and merged_into is null and not katz_machine_in_use($1, 'account_equipment', 0)
                      and (select machine_id from account_equipment where id = $2) is distinct from $1`,
                  [twinMachine, accountHit.id],
                );
            }
            // The install's list onto its account: the unit, already there with the serial, joins the install's visit.
            await syncInstallUnits(tx, installId);
            await logActivity(tx, context.userId, "install", installId, "moved-serial", `${note} · ${accountHit.catalogModel} · SN ${shown}`);
            return to.customer;
          },
          { actor, action: "move" },
        );
        // Already on another row of this install: nothing moved, and that answer is the result.
        if (typeof moved !== "string") return moved;
        // After the step: each swallows its own errors, which inside a transaction would hide the real one.
        const { fillInstallDatesFor } = await import("@/lib/ops/install-date-fill");
        await fillInstallDatesFor(sql, installId, actor);
        const { logOnAccount, unitWord } = await import("@/lib/ops/account-equip-import");
        await logOnAccount(sql, accountHit.customer, accountHit.id, actor, `Moved to ${moved} with install #${installId}: ${unitWord(shown)}`);
        const notice = `Serial ${shown} moved from ${accountHit.customer} to this install · ${accountHit.catalogModel}`;
        await setInstallNotice(sql, data.installId, notice);
        return {
          serial: shown,
          found: true,
          pulled: false,
          needsConfirm: false,
          alreadyHere: false,
          allocatedTo: null,
          notice,
          model: accountHit.catalogModel,
          powerVoltage: null,
          location: accountHit.customer,
          assetId: null,
        };
      }
      const notice = notMovedNotice(accountHit.serial ?? serial, accountHit.customer);
      if (data.installId) {
        const wrote = await writeInstallSerial(sql, data.installId, serial, data.machineIndex ?? null, {
          model: accountHit.catalogModel,
          powerVoltage: null,
        });
        if (wrote === "duplicate") return alreadyOnInstall(sql, data.installId, serial, accountHit.catalogModel);
        await setInstallNotice(sql, data.installId, notice);
      }
      if (data.jobId) await setJobNotice(sql, data.jobId, notice);
      return {
        serial: accountHit.serial ?? serial,
        found: true,
        pulled: false,
        needsConfirm: false,
        alreadyHere: false,
        allocatedTo: accountHit.customer,
        notice,
        model: accountHit.catalogModel,
        powerVoltage: null,
        location: accountHit.customer,
        assetId: null,
      };
    }

    const asset = await loadBySerial(sql, serial);
    if (asset?.stock_hold) {
      const where = asset.stock_hold === "assign" ? asset.stock_hold_customer || "an account" : "this slot";
      const notice =
        asset.stock_hold === "assign"
          ? `Serial ${asset.serial ?? serial} is pending outbound to ${where}. It is not on that account until an admin approves.`
          : `Serial ${asset.serial ?? serial} is pending removal and stays in ${where} until an admin approves.`;
      return {
        serial: asset.serial ?? serial,
        found: true,
        pulled: false,
        needsConfirm: false,
        alreadyHere: false,
        allocatedTo: asset.stock_hold === "assign" ? asset.stock_hold_customer : null,
        notice,
        model: asset.model,
        powerVoltage: null,
        location: locationOf(asset),
        assetId: asset.id,
      };
    }
    if (!asset) {
      const result = notFoundResult(serial);
      if (data.installId) {
        const wrote = await writeInstallSerial(sql, data.installId, serial, data.machineIndex ?? null, {
          model: null,
          powerVoltage: null,
        });
        if (wrote === "duplicate") return alreadyOnInstall(sql, data.installId, serial, null);
        await setInstallNotice(sql, data.installId, result.notice);
        await logActivity(sql, context.userId, "install", data.installId, "serial-miss", result.notice);
      }
      if (data.jobId) {
        const kind =
          (await sql.query<{ kind: string }>("select kind from service_jobs where id = $1", [data.jobId]))[0]
            ?.kind ?? "service";
        await setJobNotice(sql, data.jobId, result.notice);
        await logActivity(sql, context.userId, kind, data.jobId, "serial-miss", result.notice);
      }
      return result;
    }

    const hit = toHit(asset);
    const here =
      (data.installId && asset.install_id === data.installId) ||
      (data.jobId && asset.job_id === data.jobId);

    if (here) {
      const notice = pulledNotice(serial, hit);
      if (data.installId) {
        const wrote = await writeInstallSerial(sql, data.installId, asset.serial ?? serial, data.machineIndex ?? null, {
          model: hit.model,
          powerVoltage: null,
        });
        if (wrote === "duplicate") return alreadyOnInstall(sql, data.installId, asset.serial ?? serial, hit.model);
        await setInstallNotice(sql, data.installId, notice);
      }
      if (data.jobId) await setJobNotice(sql, data.jobId, notice);
      return {
        serial: asset.serial ?? serial,
        found: true,
        pulled: true,
        needsConfirm: false,
        alreadyHere: true,
        allocatedTo: null,
        notice,
        model: hit.model,
        powerVoltage: null,
        location: hit.location,
        assetId: hit.assetId,
      };
    }

    if (!hit.available && !data.confirmReuse) {
      const who = hit.allocatedTo || "another account";
      const notice = `Serial ${asset.serial ?? serial} is already assigned to ${who}.`;
      return {
        serial: asset.serial ?? serial,
        found: true,
        pulled: false,
        needsConfirm: true,
        alreadyHere: false,
        allocatedTo: who,
        notice,
        model: hit.model,
        powerVoltage: null,
        location: hit.location,
        assetId: hit.assetId,
      };
    }

    if (data.jobId) {
      const job = (
        await sql.query<{ equipment: string | null }>(
          "select equipment from service_jobs where id = $1",
          [data.jobId],
        )
      )[0];
      if (job && !job.equipment && hit.model) {
        await sql.query("update service_jobs set equipment = $2, updated_at = now() where id = $1", [
          data.jobId,
          hit.model,
        ]);
      }
    }

    const extra = !hit.available && hit.allocatedTo ? `was assigned to ${hit.allocatedTo}` : undefined;
    // The install row first: a serial already on another row pulls nothing from the warehouse.
    if (data.installId) {
      const wrote = await writeInstallSerial(sql, data.installId, asset.serial ?? serial, data.machineIndex ?? null, {
        model: hit.model,
        powerVoltage: null,
      });
      if (wrote === "duplicate") return alreadyOnInstall(sql, data.installId, asset.serial ?? serial, hit.model);
    }
    await attachAsset(sql, context.userId, asset, {
      customer,
      installId: data.installId,
      jobId: data.jobId,
    });
    const notice = pulledNotice(asset.serial ?? serial, hit, extra);
    if (data.installId) await setInstallNotice(sql, data.installId, notice);
    if (data.jobId) await setJobNotice(sql, data.jobId, notice);

    return {
      serial: asset.serial ?? serial,
      found: true,
      pulled: true,
      needsConfirm: false,
      alreadyHere: false,
      allocatedTo: extra ? hit.allocatedTo : null,
      notice,
      model: hit.model,
      powerVoltage: null,
      location: hit.location,
      assetId: hit.assetId,
    };
}

/** "Moved from Memorial Trail Ice House to install WO-1120 by sam 11/17/2026": kept on the old unit and on the install. */
export function movedNote(from: string, installId: number, wo: string | null, actor: string, when = new Date()): string {
  const day = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", month: "numeric", day: "numeric", year: "numeric" }).format(when);
  const label = (wo && woCanonical(wo)) || `#${installId}`;
  return `Moved from ${from} to install ${label} by ${actor} ${day}`;
}

/** What a ticket says when its serial is on another account's machines. */
export function notMovedNotice(serial: string, customer: string): string {
  return `Serial ${serial} is on ${customer}'s inventory — not moved.`;
}

const NOT_MOVED = /^Serial (.+) is on (.+)'s inventory — not moved\.$/;

/**
 * A stored "is on X's inventory — not moved" notice holds while some account other than the install's own still has
 * the serial. Once none does (the unit was removed there, or moved), the notice is dropped from what is read. It goes
 * by the serial, not the account name in the text, so a renamed or merged account keeps its warning. The stored text
 * is left as it is.
 */
export async function withLiveSerialNotices<T extends { serialNotice: string | null; customer?: string | null }>(sql: Sql, rows: T[]): Promise<T[]> {
  const asks = rows
    .map((r) => ({ r, m: NOT_MOVED.exec(String(r.serialNotice ?? "").trim()) }))
    .filter((x): x is { r: T; m: RegExpExecArray } => !!x.m);
  if (!asks.length) return rows;
  const keys = [...new Set(asks.map((x) => serialKey(x.m[1])).filter(Boolean))];
  const held = await sql
    .query<{ serial_key: string; customer: string }>(
      "select serial_key, customer from account_equipment where serial_key = any($1::text[])",
      [keys],
    )
    .catch(() => null);
  if (!held) return rows;
  const holders = new Map<string, string[]>();
  for (const h of held) holders.set(h.serial_key, [...(holders.get(h.serial_key) ?? []), normalizeCustomerKey(h.customer)]);
  const stale = new Set(
    asks
      .filter((x) => {
        const own = normalizeCustomerKey(x.r.customer ?? "");
        return !(holders.get(serialKey(x.m[1])) ?? []).some((c) => c !== own);
      })
      .map((x) => x.r),
  );
  if (!stale.size) return rows;
  return rows.map((r) => (stale.has(r) ? { ...r, serialNotice: null } : r));
}
