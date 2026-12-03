import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { getSql, type Sql } from "@/lib/db";
import { deskMiddleware, isLiveDeskOwner } from "@/lib/ops/access";
import { flagOn } from "@/lib/ops/flag";
import { isAdminAccount } from "@/lib/ops/admin-role";
import { DEFAULT_TECHS, canonicalTechName, sameTech } from "@/lib/ops/tech-match";

export type DeskTech = {
  id: number;
  name: string;
  active: boolean;
  sortOrder: number;
  /**
   * On rebuilds only (Chuy, 11/3: Pedro Jr. and Pedro Sr.): a rebuild's Owner list has this tech, and the lists for
   * service calls, TLCs, PMs, installs, pre-inspections, the day board and the route planner don't.
   */
  rebuildsOnly: boolean;
  /** The Desk sign-in this tech uses (Chuy, 12/3): "For You" and assignment pings go by it. Null until linked. */
  userId: string | null;
};

/** The techs a service call, TLC, PM, install, pre-inspection, day board or route can go to: active, not rebuilds only. */
export function serviceTechs<T extends { active: boolean; rebuildsOnly?: boolean }>(techs: T[]): T[] {
  return techs.filter((t) => t.active && !t.rebuildsOnly);
}

export type RosterState = {
  techs: DeskTech[];
  /** Every approved Admin, and the owner (12/3). */
  canEdit: boolean;
  /** The desk owner (or the roster admin when there's no owner): names the roster admin. */
  isOwner: boolean;
  ownerLocked: boolean;
  rosterAdminUsername: string | null;
};

const DEFAULT_ROSTER: { name: string; active: boolean }[] = [
  ...DEFAULT_TECHS.map((name) => ({ name, active: true })),
  { name: "Elias", active: false },
];

/** Each database handle checked for the rebuilds_only column: once per server (one handle), not on every read. */
const rebuildsOnlyChecked = new WeakSet<object>();

export async function ensureRoster(sql: Sql): Promise<void> {
  await sql.query(`
    create table if not exists desk_settings (
      key text primary key,
      value text,
      updated_at timestamptz not null default now()
    )`);
  await sql.query(`
    create table if not exists desk_techs (
      id serial primary key,
      name text not null,
      active boolean not null default true,
      sort_order int not null default 0,
      rebuilds_only boolean not null default false,
      user_id text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`);
  // Migration 0113 adds it to a roster made before; this covers one an older build made after 0113 ran.
  if (!rebuildsOnlyChecked.has(sql)) {
    const has = await sql.query<{ n: number }>(
      "select count(*)::int as n from information_schema.columns where table_schema = current_schema() and table_name = 'desk_techs' and column_name = 'rebuilds_only'",
    );
    if (!has[0]?.n) await sql.query("alter table desk_techs add column if not exists rebuilds_only boolean not null default false");
    // Migration 0152, likewise: the sign-in a tech uses, one tech per sign-in.
    const hasUser = await sql.query<{ n: number }>(
      "select count(*)::int as n from information_schema.columns where table_schema = current_schema() and table_name = 'desk_techs' and column_name = 'user_id'",
    );
    if (!hasUser[0]?.n) await sql.query("alter table desk_techs add column if not exists user_id text");
    await sql.query("create unique index if not exists desk_techs_user_uidx on desk_techs (user_id) where user_id is not null");
    rebuildsOnlyChecked.add(sql);
  }
  try {
    await sql.query(
      "create unique index if not exists desk_techs_name_lower_uidx on desk_techs (lower(name))",
    );
  } catch {
    /* PGlite may not support expression indexes */
  }
  const existing = await sql.query<{ name: string; active: boolean }>(
    "select name, active from desk_techs",
  );
  if (!existing.length) {
    let order = 10;
    for (const row of DEFAULT_ROSTER) {
      await sql.query(`insert into desk_techs (name, active, sort_order) values ($1, $2, $3)`, [
        row.name,
        row.active,
        order,
      ]);
      order += 10;
    }
    return;
  }

  const rows = await sql.query<{ id: number; name: string; active: boolean }>(
    "select id, name, active from desk_techs",
  );
  for (const row of rows) {
    const canon = canonicalTechName(row.name);
    if (!canon || canon === row.name) continue;
    const conflict = await sql.query<{ id: number }>(
      "select id from desk_techs where lower(name) = lower($1) and id <> $2 limit 1",
      [canon, row.id],
    );
    if (conflict[0]) {
      await sql.query("delete from desk_techs where id = $1", [row.id]);
    } else {
      await sql.query(
        "update desk_techs set name = $2, active = true, updated_at = now() where id = $1",
        [row.id, canon],
      );
    }
  }

  const after = await sql.query<{ name: string }>("select name from desk_techs");
  const have = new Set(after.map((r) => r.name.trim().toLowerCase()));
  let maxOrder = (
    await sql.query<{ n: number }>("select coalesce(max(sort_order), 0)::int as n from desk_techs")
  )[0]?.n ?? 0;
  for (const name of DEFAULT_TECHS) {
    if (have.has(name.toLowerCase())) {
      await sql.query(
        "update desk_techs set active = true, name = $2, updated_at = now() where lower(name) = lower($1)",
        [name, name],
      );
    } else {
      maxOrder += 10;
      await sql.query(`insert into desk_techs (name, active, sort_order) values ($1, true, $2)`, [
        name,
        maxOrder,
      ]);
      have.add(name.toLowerCase());
    }
  }
  await sql.query(
    `update desk_techs set active = false, updated_at = now()
      where lower(name) = 'elias' and active = true`,
  );
  let order = 10;
  for (const name of DEFAULT_TECHS) {
    await sql.query("update desk_techs set sort_order = $2 where lower(name) = lower($1)", [
      name,
      order,
    ]);
    order += 10;
  }
  await sql.query("update desk_techs set sort_order = $1 where lower(name) = 'elias'", [order + 40]);
}

export async function loadTechs(sql: Sql): Promise<DeskTech[]> {
  await ensureRoster(sql);
  const rows = await sql.query<{
    id: number;
    name: string;
    active: boolean;
    sort_order: number;
    rebuilds_only: boolean;
    user_id: string | null;
  }>("select id, name, active, sort_order, rebuilds_only, user_id from desk_techs order by sort_order, id");
  if (!rows.length) {
    return DEFAULT_TECHS.map((name, i) => ({
      id: i + 1,
      name,
      active: true,
      sortOrder: (i + 1) * 10,
      rebuildsOnly: false,
      userId: null,
    }));
  }
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    active: flagOn(r.active),
    sortOrder: r.sort_order,
    rebuildsOnly: flagOn(r.rebuilds_only),
    userId: r.user_id ?? null,
  }));
}

type AccountLite = {
  user_id: string;
  username: string;
  email: string | null;
  is_admin: boolean;
  approved: boolean;
};

async function loadAccounts(sql: Sql): Promise<AccountLite[]> {
  return sql.query<AccountLite>(
    `select user_id, username, email, is_admin, approved from desk_accounts
      where approved = true and denied = false
      order by created_at`,
  );
}

function isQa(username: string) {
  return /^qa[._-]/i.test(username);
}

async function ownerAccount(sql: Sql): Promise<AccountLite | null> {
  const rows = await loadAccounts(sql);
  return (
    rows.find((a) => flagOn(a.is_admin) && isLiveDeskOwner(a.username, null, a.email)) ??
    null
  );
}

async function setting(sql: Sql, key: string): Promise<string | null> {
  const rows = await sql.query<{ value: string | null }>(
    "select value from desk_settings where key = $1",
    [key],
  );
  return rows[0]?.value ?? null;
}

async function setSetting(sql: Sql, key: string, value: string) {
  await sql.query(
    `insert into desk_settings (key, value, updated_at) values ($1, $2, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [key, value],
  );
}

export async function rosterAdminUserId(sql: Sql): Promise<string | null> {
  await ensureRoster(sql);
  const owner = await ownerAccount(sql);
  if (owner) return owner.user_id;
  const stored = await setting(sql, "roster_admin_user_id");
  if (stored) {
    const still = await sql.query<{ user_id: string }>(
      "select user_id from desk_accounts where user_id = $1 and approved = true",
      [stored],
    );
    if (still[0]) return stored;
  }
  const accounts = await loadAccounts(sql);
  const pick =
    accounts.find((a) => flagOn(a.is_admin) && !isQa(a.username)) ??
    accounts.find((a) => flagOn(a.is_admin)) ??
    accounts[0] ??
    null;
  if (pick) await setSetting(sql, "roster_admin_user_id", pick.user_id);
  return pick?.user_id ?? null;
}

/**
 * The desk owner's rule: the owner account, or the roster admin when the desk has no owner. Setting a user's role,
 * equipment locks (canLockEquipment) and naming the roster admin stay here (Chuy, 12/3).
 */
export async function canUserOwnDesk(sql: Sql, userId: string): Promise<boolean> {
  await ensureRoster(sql);
  const me = await sql.query<{ username: string; email: string | null; is_admin: boolean; approved: boolean }>(
    "select username, email, is_admin, approved from desk_accounts where user_id = $1",
    [userId],
  );
  // Name matching is only trusted for an approved admin — anyone can sign up as "chuy.x".
  if (me[0] && flagOn(me[0].approved) && flagOn(me[0].is_admin) && isLiveDeskOwner(me[0].username, null, me[0].email)) {
    return true;
  }
  const owner = await ownerAccount(sql);
  if (owner) return owner.user_id === userId;
  const admin = await rosterAdminUserId(sql);
  return !!admin && admin === userId;
}

/** The Service Tech Roster and the Sales Reps list: every approved Admin, and the owner (Chuy, 12/3). */
export async function canUserEditRoster(sql: Sql, userId: string): Promise<boolean> {
  if (await canUserOwnDesk(sql, userId)) return true;
  const me = await sql.query<{ is_admin: boolean; desk_role: string | null; approved: boolean; denied: boolean | null }>(
    "select is_admin, desk_role, approved, denied from desk_accounts where user_id = $1",
    [userId],
  );
  return !!me[0] && flagOn(me[0].approved) && !flagOn(me[0].denied) && isAdminAccount(me[0]);
}

export async function requireRosterEditor(sql: Sql, userId: string): Promise<void> {
  if (!(await canUserEditRoster(sql, userId))) {
    throw new Error("Only an Admin can add or remove technicians.");
  }
}

export async function requireDeskOwner(sql: Sql, userId: string, message = "Only the desk owner can do that."): Promise<void> {
  if (!(await canUserOwnDesk(sql, userId))) throw new Error(message);
}

function cleanTechName(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

export const listTechs = createServerFn({ method: "GET" })
  .middleware([deskMiddleware])
  .handler(async ({ context }): Promise<RosterState> => {
    const sql = await getSql();
    await ensureRoster(sql);
    const techs = await loadTechs(sql);
    const canEdit = await canUserEditRoster(sql, context.userId);
    const isOwner = await canUserOwnDesk(sql, context.userId);
    const owner = await ownerAccount(sql);
    const adminId = await rosterAdminUserId(sql);
    const admin = adminId
      ? await sql.query<{ username: string }>(
          "select username from desk_accounts where user_id = $1",
          [adminId],
        )
      : [];
    return {
      techs,
      canEdit,
      isOwner,
      ownerLocked: !!owner,
      rosterAdminUsername: admin[0]?.username ?? null,
    };
  });

export const listRosterCandidates = createServerFn({ method: "GET" })
  .middleware([deskMiddleware])
  .handler(async ({ context }): Promise<{ userId: string; username: string }[]> => {
    const sql = await getSql();
    await requireRosterEditor(sql, context.userId);
    const owner = await ownerAccount(sql);
    if (owner) return [];
    const rows = await loadAccounts(sql);
    return rows
      .filter((a) => !isQa(a.username))
      .map((a) => ({ userId: a.user_id, username: a.username }));
  });

/** The body of addTech: a new name, or one already on the roster made active again, on rebuilds only or everywhere. */
export async function addTechFor(sql: Sql, data: { name: string; rebuildsOnly?: boolean }): Promise<void> {
  await ensureRoster(sql);
  const name = cleanTechName(data.name);
  if (!name) throw new Error("Enter a technician name.");
  if (name.length > 40) throw new Error("Keep the name under 40 characters.");
  const rebuildsOnly = !!data.rebuildsOnly;
  // The same tech whatever its case or punctuation ("Pedro Jr" is "Pedro Jr.", as migration 0113 matches them).
  const found = await sql.query<{ id: number }>(
    "select id from desk_techs where regexp_replace(lower(name), '[^a-z0-9]', '', 'g') = regexp_replace(lower($1), '[^a-z0-9]', '', 'g') order by id limit 1",
    [name],
  );
  if (found[0]) {
    await sql.query(
      "update desk_techs set active = true, name = $2, rebuilds_only = $3, updated_at = now() where id = $1",
      [found[0].id, name, rebuildsOnly],
    );
  } else {
    const max = await sql.query<{ n: number }>(
      "select coalesce(max(sort_order), 0)::int as n from desk_techs",
    );
    await sql.query(`insert into desk_techs (name, active, sort_order, rebuilds_only) values ($1, true, $2, $3)`, [
      name,
      (max[0]?.n ?? 0) + 10,
      rebuildsOnly,
    ]);
  }
}

export const addTech = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: { name: string; rebuildsOnly?: boolean }) =>
    z.object({ name: z.string().min(1), rebuildsOnly: z.boolean().optional() }).parse(d),
  )
  .handler(async ({ context, data }): Promise<RosterState> => {
    const sql = await getSql();
    await requireRosterEditor(sql, context.userId);
    await addTechFor(sql, data);
    return listTechs();
  });

/** The body of setTechRebuildsOnly: a tech on rebuilds only, or on every list again. */
export async function setTechRebuildsOnlyFor(sql: Sql, data: { id: number; rebuildsOnly: boolean }): Promise<void> {
  await ensureRoster(sql);
  const rows = await sql.query<{ id: number }>(
    "update desk_techs set rebuilds_only = $2, updated_at = now() where id = $1 returning id",
    [data.id, data.rebuildsOnly],
  );
  if (!rows[0]) throw new Error("Technician not found.");
}

export const setTechRebuildsOnly = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: { id: number; rebuildsOnly: boolean }) =>
    z.object({ id: z.number(), rebuildsOnly: z.boolean() }).parse(d),
  )
  .handler(async ({ context, data }): Promise<RosterState> => {
    const sql = await getSql();
    await requireRosterEditor(sql, context.userId);
    await setTechRebuildsOnlyFor(sql, data);
    return listTechs();
  });

/** The sign-ins a tech can be linked to: approved Desk accounts, not test ones. */
export const listTechAccountChoices = createServerFn({ method: "GET" })
  .middleware([deskMiddleware])
  .handler(async ({ context }): Promise<{ userId: string; label: string }[]> => {
    const sql = await getSql();
    await requireRosterEditor(sql, context.userId);
    const rows = await sql.query<{ user_id: string; username: string | null; email: string | null; name: string | null; approved: unknown; denied: unknown }>(
      `select a.user_id, a.username, a.email, u.name, a.approved, a.denied
         from desk_accounts a left join "user" u on u.id = a.user_id
        order by lower(coalesce(u.name, a.username, a.email))`,
    );
    return rows
      .filter((r) => flagOn(r.approved) && !flagOn(r.denied) && !isQa(r.username ?? ""))
      .map((r) => ({ userId: r.user_id, label: [r.name?.trim(), r.username ? `@${r.username}` : r.email].filter(Boolean).join(" · ") || r.user_id }));
  });

/** The body of setTechAccount: link a tech to a sign-in (taking it off any other tech), or unlink it. */
export async function setTechAccountFor(sql: Sql, data: { id: number; userId: string | null }): Promise<void> {
  await ensureRoster(sql);
  const userId = data.userId?.trim() || null;
  if (userId) {
    const ok = await sql.query<{ approved: unknown; denied: unknown }>("select approved, denied from desk_accounts where user_id = $1", [userId]);
    if (!ok[0] || !flagOn(ok[0].approved) || flagOn(ok[0].denied)) throw new Error("That sign-in is not an approved Desk account.");
    await sql.query("update desk_techs set user_id = null, updated_at = now() where user_id = $1 and id <> $2", [userId, data.id]);
  }
  const rows = await sql.query<{ id: number }>("update desk_techs set user_id = $2, updated_at = now() where id = $1 returning id", [data.id, userId]);
  if (!rows[0]) throw new Error("Technician not found.");
}

export const setTechAccount = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: { id: number; userId: string | null }) => z.object({ id: z.number().int().positive(), userId: z.string().max(200).nullable() }).parse(d))
  .handler(async ({ context, data }): Promise<RosterState> => {
    const sql = await getSql();
    await requireRosterEditor(sql, context.userId);
    await setTechAccountFor(sql, data);
    return listTechs();
  });

export const setTechActive = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: { id: number; active: boolean }) =>
    z.object({ id: z.number(), active: z.boolean() }).parse(d),
  )
  .handler(async ({ context, data }): Promise<RosterState> => {
    const sql = await getSql();
    await requireRosterEditor(sql, context.userId);
    const rows = await sql.query<{ id: number }>(
      "update desk_techs set active = $2, updated_at = now() where id = $1 returning id",
      [data.id, data.active],
    );
    if (!rows[0]) throw new Error("Technician not found.");
    return listTechs();
  });

export const setRosterAdmin = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: { userId: string }) => z.object({ userId: z.string().min(1) }).parse(d))
  .handler(async ({ context, data }): Promise<RosterState> => {
    const sql = await getSql();
    await requireDeskOwner(sql, context.userId, "Only the desk owner can name the roster admin.");
    const owner = await ownerAccount(sql);
    if (owner) throw new Error("The desk owner already holds the roster lock.");
    const target = await sql.query<{ user_id: string }>(
      "select user_id from desk_accounts where user_id = $1 and approved = true",
      [data.userId],
    );
    if (!target[0]) throw new Error("That account is not on the desk.");
    await setSetting(sql, "roster_admin_user_id", data.userId);
    return listTechs();
  });

export function techLabel(name: string, activeNames: Set<string>): string {
  if (!name) return "";
  const hit = [...activeNames].find((n) => sameTech(n, name));
  return hit ?? `${name} (inactive)`;
}

export function isTechActive(name: string, techs: DeskTech[]): boolean {
  const row = techs.find((t) => sameTech(t.name, name));
  if (row) return row.active;
  return DEFAULT_TECHS.some((t) => sameTech(t, name));
}

export { canonicalTechName, sameTech, DEFAULT_TECHS };
