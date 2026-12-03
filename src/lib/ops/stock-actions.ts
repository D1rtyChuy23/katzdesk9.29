import { createServerFn } from "@tanstack/react-start";
import { isAdminAccount } from "@/lib/ops/admin-role";
import { z } from "zod";
import { getSql, oneStep, type Sql } from "@/lib/db";
import { deskMiddleware } from "@/lib/ops/access";
import { serialKey } from "@/lib/ops/account-equip";
import { assertUnlocked } from "@/lib/ops/equipment-lock";
import { isWalkIn } from "@/lib/ops/customer-key";
import { notifyAdminsStockRequest } from "@/lib/ops/notify";
import { requireStock } from "@/lib/ops/rack-stock";
import {
  customerLocationMessage,
  isWarehouseStockPlace,
  removeReasonError,
} from "@/lib/ops/stock-action-rules";
import { CUSTOMER_SITES, electricalFrom, unitPlaceLabel } from "@/lib/ops/unit-place-rules";
import { SITE_LABEL, SITE_PURPOSE } from "@/lib/ops/warehouse";
import { listedAccountOf } from "@/lib/ops/bill-account";

type Hold = "remove" | "assign";

type AssetRow = {
  id: number;
  model: string;
  serial: string | null;
  status: string;
  site: string;
  pallet: string | null;
  level: number | null;
  line_no: number | null;
  notes: string | null;
  purpose: string | null;
  sold_to: string | null;
  stock_hold: string | null;
  locked_at?: unknown;
  locked_by?: string | null;
  /** Its machine (M1): an account unit made from it lands on the same one (M5). */
  machine_id?: number | null;
};

type ActionRow = {
  id: number;
  asset_id: number;
  kind: Hold;
  status: string;
  reason: string | null;
  note: string | null;
  customer: string | null;
  /** The request's account id (C2/C3), kept with its name. */
  customer_id?: number | null;
  place_site: string | null;
  serial: string | null;
  model: string | null;
  last_slot: string | null;
  asked_by: string;
  asked_name: string | null;
};

async function ready() {
  const { ensureSeeded } = await import("@/lib/ops/seed.server");
  await ensureSeeded();
  const sql = await getSql();
  await ensureStockSchema(sql);
  return sql;
}

export async function ensureStockSchema(sql: Sql) {
  await sql.query(`
    create table if not exists asset_stock_actions (
      id            serial primary key,
      asset_id      int not null,
      kind          text not null,
      status        text not null,
      reason        text,
      note          text,
      customer      text,
      place_site    text,
      serial        text,
      model         text,
      last_slot     text,
      last_site     text,
      last_pallet   text,
      last_level    int,
      last_line     int,
      asked_by      text not null,
      asked_name    text,
      asked_at      timestamptz not null default now(),
      decided_by    text,
      decided_name  text,
      decided_at    timestamptz
    )`);
  await sql.query("alter table assets add column if not exists stock_hold text");
  await sql.query("alter table assets add column if not exists stock_hold_customer text");
  await sql.query("alter table assets add column if not exists stock_hold_reason text");
  await sql.query("alter table assets add column if not exists stock_hold_note text");
  await sql.query("alter table assets add column if not exists stock_hold_by text");
}

async function actorOf(sql: Sql, userId: string) {
  const row = await sql.query<{ is_admin: boolean; desk_role: string | null; username: string | null }>(
    "select is_admin, desk_role, username from desk_accounts where user_id = $1",
    [userId],
  );
  return {
    admin: isAdminAccount(row[0]),
    warehouse: row[0]?.desk_role === "warehouse",
    name: row[0]?.username || "Teammate",
  };
}

const ASSET_COLS = `id, model, serial, status, site, pallet, level, line_no, notes, purpose, sold_to, stock_hold, locked_at, locked_by, machine_id`;

async function loadAsset(sql: Sql, id: number): Promise<AssetRow | null> {
  const rows = await sql.query<AssetRow>(`select ${ASSET_COLS} from assets where id = $1`, [id]);
  return rows[0] ?? null;
}

function slotOf(row: AssetRow): string {
  return unitPlaceLabel({
    site: row.site,
    pallet: row.pallet,
    level: row.level,
    status: row.status,
    soldTo: row.sold_to,
    purpose: row.purpose,
  });
}

function stamped(who: string): string {
  const when = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date());
  return `${who} · ${when}`;
}

function withLine(notes: string | null, line: string): string {
  const base = (notes ?? "").trim();
  return base ? `${base}\n${line}` : line;
}

/** A pending remove or assign stays in its slot until an admin decides. */
export async function assertNotHeld(sql: Sql, id: number) {
  await ensureStockSchema(sql);
  const rows = await sql.query<{ stock_hold: string | null }>(
    "select stock_hold from assets where id = $1",
    [id],
  );
  if (rows[0]?.stock_hold) {
    throw new Error("This unit is waiting on approval. The slot stays until then.");
  }
}

async function accountHolding(sql: Sql, row: AssetRow): Promise<string | null> {
  if ((CUSTOMER_SITES as readonly string[]).includes(row.site)) {
    return SITE_LABEL[row.site] ?? row.site;
  }
  if (row.sold_to && !isWarehouseStockPlace(row.site)) {
    return row.sold_to?.trim() || "a customer account";
  }
  const key = serialKey(row.serial);
  if (!key) return null;
  const listed = await sql.query<{ customer: string }>(
    "select customer from account_equipment where serial_key = $1 order by id limit 1",
    [key],
  );
  return listed[0]?.customer?.trim() || null;
}

async function assertRemovable(sql: Sql, row: AssetRow) {
  // A locked unit (assigned, sold, or locked by the owner) stays until the owner unlocks it.
  await assertUnlocked(sql, row);
  if (!isWarehouseStockPlace(row.site)) {
    const holding = await accountHolding(sql, row);
    if (holding) throw new Error(customerLocationMessage(holding));
    throw new Error("Remove is only for a unit on a rack, in staging, training, or the lobby.");
  }
  const holding = await accountHolding(sql, row);
  if (holding) throw new Error(customerLocationMessage(holding));
}

async function pendingFor(sql: Sql, assetId: number): Promise<ActionRow | null> {
  const rows = await sql.query<ActionRow>(
    `select id, asset_id, kind, status, reason, note, customer, customer_id, place_site, serial, model, last_slot, asked_by, asked_name
       from asset_stock_actions
      where asset_id = $1 and status = 'pending'
      order by id desc
      limit 1`,
    [assetId],
  );
  return rows[0] ?? null;
}

async function clearHold(sql: Sql, id: number) {
  await sql.query(
    `update assets set
        stock_hold = null,
        stock_hold_customer = null,
        stock_hold_reason = null,
        stock_hold_note = null,
        stock_hold_by = null,
        updated_at = now()
      where id = $1`,
    [id],
  );
}

async function finalizeRemove(sql: Sql, row: AssetRow, reason: string, note: string, asked: string, approved: string) {
  const slot = slotOf(row);
  const extra = note ? ` · ${note}` : "";
  const line = `Removed from ${slot} · ${reason}${extra} · asked ${asked} · approved ${approved} · ${stamped(approved)}`;
  await sql.query(
    `update assets set
        status = 'removed',
        site = 'removed',
        pallet = null,
        level = null,
        line_no = null,
        notes = $2,
        stock_hold = null,
        stock_hold_customer = null,
        stock_hold_reason = null,
        stock_hold_note = null,
        stock_hold_by = null,
        updated_at = now()
      where id = $1`,
    [row.id, withLine(row.notes, line)],
  );
}

/** `customerId`: the account the unit goes on with its name (C6; listedAccountOf). */
/**
 * The warehouse unit on the account. Its unit lands on the record's machine (M5): a new unit is made on it, and a unit
 * that takes the serial joins it by M1's serial rule. A unit with the serial on another account moves here in place.
 */
async function putOnAccount(
  sql: Sql,
  customer: string,
  model: string,
  serial: string | null,
  notes: string | null,
  customerId: number | null,
  machineId: number | null = null,
) {
  const key = serialKey(serial);
  const electrical = electricalFrom(notes);
  // A placeholder ("N/A", "none") is no serial (0137's rule): it matches no other unit (M5).
  const counts = key ? Boolean((await sql.query<{ c: boolean }>("select katz_serial_counts($1::text) as c", [key]))[0]?.c) : false;
  if (counts) {
    const existing = await sql.query<{ id: number; locked_at: unknown; locked_by: string | null }>(
      // The serial guard's own rule (0137): a unit with a blank serial_key is matched by its serial.
      "select id, locked_at, locked_by from account_equipment where coalesce(nullif(serial_key, ''), katz_serial_key(serial)) = $1 order by id limit 1",
      [key],
    );
    if (existing[0]) {
      await assertUnlocked(sql, existing[0]);
      await sql.query(
        `update account_equipment set
            customer = $2,
            customer_id = $6,
            catalog_model = $3,
            equipment_name = $3,
            serial = $4,
            electrical = coalesce($5, electrical),
            updated_at = now()
          where id = $1`,
        [existing[0].id, customer, model, serial?.trim() || null, electrical, customerId],
      );
      return;
    }
    // A unit of this model with no serial on the account is this one: it takes the serial instead of a second row.
    const { accountUnitWithSerial } = await import("@/lib/ops/account-unit");
    const blank = await accountUnitWithSerial(sql, customer, model, serial);
    if (blank) {
      await sql.query(
        "update account_equipment set serial = $2, serial_key = $3, electrical = coalesce($4, electrical), updated_at = now() where id = $1",
        [blank.id, serial?.trim() || null, key, electrical],
      );
      return;
    }
  }
  await sql.query(
    // The record's machine only while no listed unit is on it: a record returned and assigned again leaves its first
    // unit on the first account, and two listed units never share one machine (M5 review).
    `insert into account_equipment (customer, customer_id, catalog_model, equipment_name, serial, serial_key, electrical, machine_id)
     values ($1, $6, $2, $2, $3, $4, $5,
             case when not exists (select 1 from account_equipment x where x.machine_id = $7::int) then $7::int end)`,
    [customer, model, serial?.trim() || null, key || null, electrical, customerId, machineId],
  );
}

async function finalizeAssign(
  sql: Sql,
  row: AssetRow,
  customer: string,
  placeSite: string | null,
  asked: string,
  approved: string,
  /** The request's account id, when it has one (C6): the unit goes on it while it is listed. */
  requestedId: number | null = null,
) {
  const customerId = await listedAccountOf(sql, requestedId, customer);
  const slot = slotOf(row);
  const site = placeSite || "account";
  const status = placeSite ? "deployed" : "at-account";
  const purpose = placeSite ? SITE_PURPOSE[placeSite] ?? row.purpose : row.purpose;
  const where = placeSite ? SITE_LABEL[placeSite] ?? placeSite : "the account";
  const line = `Assigned to ${customer}${placeSite ? ` · ${where}` : ""} from ${slot} · asked ${asked} · approved ${approved} · ${stamped(approved)}`;
  await sql.query(
    `update assets set
        status = $2,
        site = $3,
        pallet = null,
        level = null,
        line_no = null,
        sold_to = $4,
        sold_to_id = $7,
        purpose = $5,
        notes = $6,
        stock_hold = null,
        stock_hold_customer = null,
        stock_hold_reason = null,
        stock_hold_note = null,
        stock_hold_by = null,
        updated_at = now()
      where id = $1`,
    [row.id, status, site, customer, purpose, withLine(row.notes, line), customerId],
  );
  await putOnAccount(sql, customer, row.model, row.serial, row.notes, customerId, row.machine_id ?? null);
}

/**
 * The account a waiting request is approved onto (11/9): the account on the customer list now, spelled as the list
 * has it. A request for a name that is no longer an account (removed, or merged away since it was asked) is refused.
 */
export async function accountForApproval(sql: Sql, raw: string | null | undefined, id: number | null = null): Promise<string> {
  const name = String(raw ?? "").trim();
  if (!name) throw new Error("That request has no account.");
  // The account its id names while that's listed (C6), else the one its name finds in any capitals, as before.
  const rows = await sql.query<{ name: string }>(
    `select name from directory_customers
      where archived = false and (id = $2::int or lower(name) = lower($1))
      order by (id = $2::int) desc nulls last, id limit 1`,
    [name, id],
  );
  if (!rows[0]) throw new Error(`${name} is no longer on the customer list. Reject this request, then ask again for the account as it is named now.`);
  return rows[0].name;
}

async function resolveCustomer(sql: Sql, raw: string): Promise<string> {
  const name = raw.trim();
  if (!name) throw new Error("Pick an account.");
  if (isWalkIn(name)) {
    throw new Error("Pick a real account. Walk-In is not a KatzDesk customer. Add the café first.");
  }
  const rows = await sql.query<{ name: string }>(
    "select name from directory_customers where archived = false and lower(name) = lower($1) limit 1",
    [name],
  );
  if (!rows[0]) throw new Error("Pick an account already on the customer list.");
  return rows[0].name;
}

function resolveSite(site: string | null | undefined): string | null {
  const value = (site ?? "").trim();
  if (!value) return null;
  if (!(CUSTOMER_SITES as readonly string[]).includes(value)) {
    throw new Error("Pick a site from equipment by location, or leave it blank.");
  }
  return value;
}

async function insertAction(
  sql: Sql,
  row: AssetRow,
  kind: Hold,
  status: "pending" | "approved",
  fields: { reason?: string | null; note?: string | null; customer?: string | null; placeSite?: string | null },
  askedBy: string,
  askedName: string,
  decidedBy: string | null,
  decidedName: string | null,
) {
  const rows = await sql.query<{ id: number }>(
    `insert into asset_stock_actions (
        asset_id, kind, status, reason, note, customer, place_site, serial, model,
        last_slot, last_site, last_pallet, last_level, last_line,
        asked_by, asked_name, decided_by, decided_name, decided_at
      ) values (
        $1, $2, $3, $4, $5, $6, $7, $8, $9,
        $10, $11, $12, $13, $14,
        $15, $16, $17, $18, case when $3 = 'approved' then now() else null end
      ) returning id`,
    [
      row.id,
      kind,
      status,
      fields.reason ?? null,
      fields.note ?? null,
      fields.customer ?? null,
      fields.placeSite ?? null,
      row.serial,
      row.model,
      slotOf(row),
      row.site,
      row.pallet,
      row.level,
      row.line_no,
      askedBy,
      askedName,
      decidedBy,
      decidedName,
    ],
  );
  return rows[0]?.id ?? null;
}

const removeInput = z.object({
  id: z.number().int().positive(),
  reason: z.string(),
  note: z.string().nullable().optional(),
});

export const requestStockRemove = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: z.infer<typeof removeInput>) => removeInput.parse(d))
  .handler(async ({ data, context }): Promise<{ pending: boolean }> => {
    const sql = await ready();
    const role = await requireStock(sql, context.userId);
    const who = await actorOf(sql, context.userId);
    const row = await loadAsset(sql, data.id);
    if (!row) throw new Error("Unit not found");
    if (row.stock_hold) throw new Error("This unit is already waiting on approval.");
    if (await pendingFor(sql, row.id)) throw new Error("This unit is already waiting on approval.");
    const note = (data.note ?? "").trim();
    const err = removeReasonError(data.reason, note);
    if (err) throw new Error(err);
    await assertRemovable(sql, row);
    const warehouse = role.warehouse && !role.admin;
    if (warehouse) {
      await insertAction(sql, row, "remove", "pending", { reason: data.reason, note: note || null }, context.userId, who.name, null, null);
      await sql.query(
        `update assets set
            stock_hold = 'remove',
            stock_hold_reason = $2,
            stock_hold_note = $3,
            stock_hold_by = $4,
            stock_hold_customer = null,
            updated_at = now()
          where id = $1`,
        [row.id, data.reason, note || null, context.userId],
      );
      await notifyAdminsStockRequest(sql, context.userId, {
        id: row.id,
        model: row.model,
        serial: row.serial,
        slot: slotOf(row),
        kind: "remove",
        reason: data.reason,
      });
      return { pending: true };
    }
    await insertAction(
      sql,
      row,
      "remove",
      "approved",
      { reason: data.reason, note: note || null },
      context.userId,
      who.name,
      context.userId,
      who.name,
    );
    await finalizeRemove(sql, row, data.reason, note, who.name, who.name);
    return { pending: false };
  });

const assignInput = z.object({
  id: z.number().int().positive(),
  customer: z.string().min(1),
  site: z.string().nullable().optional(),
});

export const requestStockAssign = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: z.infer<typeof assignInput>) => assignInput.parse(d))
  .handler(async ({ data, context }): Promise<{ pending: boolean; customer: string }> => {
    return assignStockFor(await ready(), data, context.userId);
  });

/** An Assign: a warehouse person's waits for an admin; anyone else's is done here, as one step (M5). */
export async function assignStockFor(
  sql: Sql,
  data: z.infer<typeof assignInput>,
  userId: string,
): Promise<{ pending: boolean; customer: string }> {
  const role = await requireStock(sql, userId);
  const who = await actorOf(sql, userId);
  const row = await loadAsset(sql, data.id);
  if (!row) throw new Error("Unit not found");
  await assertUnlocked(sql, row);
  if (!isWarehouseStockPlace(row.site)) {
    throw new Error("Assign starts from a unit on a rack, in staging, training, or the lobby.");
  }
  if (row.stock_hold) throw new Error("This unit is already waiting on approval.");
  if (await pendingFor(sql, row.id)) throw new Error("This unit is already waiting on approval.");
  const customer = await resolveCustomer(sql, data.customer);
  const placeSite = resolveSite(data.site);
  const warehouse = role.warehouse && !role.admin;
  if (warehouse) {
    await insertAction(
      sql,
      row,
      "assign",
      "pending",
      { customer, placeSite },
      userId,
      who.name,
      null,
      null,
    );
    await sql.query(
      `update assets set
          stock_hold = 'assign',
          stock_hold_customer = $2,
          stock_hold_reason = null,
          stock_hold_note = null,
          stock_hold_by = $3,
          updated_at = now()
        where id = $1`,
      [row.id, customer, userId],
    );
    await notifyAdminsStockRequest(sql, userId, {
      id: row.id,
      model: row.model,
      serial: row.serial,
      slot: slotOf(row),
      kind: "assign",
      customer,
    });
    return { pending: true, customer };
  }
  // One step (M5): the approved request, the warehouse record and the account unit, or none of them.
  await oneStep(
    sql,
    async (tx) => {
      await insertAction(tx, row, "assign", "approved", { customer, placeSite }, userId, who.name, userId, who.name);
      await finalizeAssign(tx, row, customer, placeSite, who.name, who.name);
    },
    { actor: who.name, action: "assign" },
  );
  return { pending: false, customer };
}

/**
 * The account a warehouse unit's serial is on now, other than `target` (any capitals), for the Assign and Approve
 * warnings (M5): an Assign there moves that unit here. Null when the serial is on no other account, or the unit has none.
 */
export async function serialHolderFor(sql: Sql, assetId: number, target: string | null): Promise<{ serial: string; account: string } | null> {
  const rows = await sql.query<{ serial: string; account: string }>(
    `select btrim(a.serial) as serial, e.customer as account
       from assets a
       join account_equipment e on katz_serial_counts(katz_serial_key(a.serial))
                               and coalesce(nullif(e.serial_key, ''), katz_serial_key(e.serial)) = katz_serial_key(a.serial)
      where a.id = $1 and ($2::text is null or lower(btrim(e.customer)) <> lower(btrim($2::text)))
      order by e.id
      limit 1`,
    [assetId, target?.trim() || null],
  );
  return rows[0] ?? null;
}

export const getSerialHolder = createServerFn({ method: "GET" })
  .middleware([deskMiddleware])
  .validator((d: { id: number; target: string | null }) => z.object({ id: z.number().int().positive(), target: z.string().nullable() }).parse(d))
  .handler(async ({ data }) => serialHolderFor(await ready(), data.id, data.target));

const decideInput = z.object({
  id: z.number().int().positive(),
  decision: z.enum(["approve", "reject"]),
});

export const decideStockAction = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: z.infer<typeof decideInput>) => decideInput.parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true }> => {
    return decideStockActionFor(await ready(), data, context.userId);
  });

/** An admin's approve or reject of a pending request; an approved Assign is one step (M5). */
export async function decideStockActionFor(sql: Sql, data: z.infer<typeof decideInput>, userId: string): Promise<{ ok: true }> {
  const who = await actorOf(sql, userId);
  if (!who.admin) throw new Error("Only an admin can approve this.");
  const action = await pendingFor(sql, data.id);
  if (!action) throw new Error("This unit is not waiting on approval.");
  if (action.asked_by === userId) throw new Error("You can’t approve your own request.");
  const row = await loadAsset(sql, data.id);
  if (!row) throw new Error("Unit not found");
  if (data.decision === "reject") {
    await sql.query(
      `update asset_stock_actions set
          status = 'rejected',
          decided_by = $2,
          decided_name = $3,
          decided_at = now()
        where id = $1`,
      [action.id, userId, who.name],
    );
    await clearHold(sql, row.id);
    return { ok: true };
  }
  const approve = (q: Sql) =>
    q.query<{ id: number }>(
      `update asset_stock_actions set
          status = 'approved',
          decided_by = $2,
          decided_name = $3,
          decided_at = now()
        where id = $1 and status = 'pending'
        returning id`,
      [action.id, userId, who.name],
    );
  if (action.kind === "remove") {
    await assertRemovable(sql, row);
    await finalizeRemove(sql, row, action.reason || "Removed", (action.note ?? "").trim(), action.asked_name || "Warehouse", who.name);
    await approve(sql);
  } else {
    // One step (M5): the warehouse record, the account unit and the approval, or none of them.
    await oneStep(
      sql,
      async (tx) => {
        const customer = await accountForApproval(tx, action.customer, action.customer_id ?? null);
        await finalizeAssign(tx, row, customer, action.place_site, action.asked_name || "Warehouse", who.name, action.customer_id ?? null);
        // Only while it's still pending: when two admins approve at once, the second's step undoes itself.
        if (!(await approve(tx)).length) throw new Error("This request was already decided.");
      },
      { actor: who.name, action: "assign" },
    );
  }
  return { ok: true };
}
