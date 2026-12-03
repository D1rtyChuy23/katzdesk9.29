import { createServerFn, createMiddleware } from "@tanstack/react-start";
import { isAdminAccount } from "@/lib/ops/admin-role";
import { getSql, type Sql } from "@/lib/db";
import { authMiddleware } from "@/lib/auth/middleware";
import { GROK_PROVIDERS } from "@/lib/auth/providers";
import { flagOn } from "./flag";
import { accessAs, previewGate, type ViewAsInfo } from "@/lib/view-as";
import {
  approveInput,
  canAddInput,
  createInviteInput,
  idInput,
  inviteTokenInput,
  registerInput,
  roleInput,
  userIdInput,
  usernameInput,
} from "./access-input";

/** Admin: reviews the clean customer list (approve, skip, unlock) and sees list ID and address. Not the desk owner. */
export type DeskRole = "admin" | "sales" | "service" | "warehouse" | null;

export type DeskAccess = {
  userId: string;
  username: string;
  email: string | null;
  approved: boolean;
  isAdmin: boolean;
  canAddCustomers: boolean;
  canEditRoster: boolean;
  canAssignRoles: boolean;
  /** Lock and unlock equipment and assets: the desk owner only (canLockEquipment). */
  canLockEquipment: boolean;
  role: DeskRole;
  usernameChosen: boolean;
  needsUsername: boolean;
  denied: boolean;
  /** "View as" (12/3): set while an Admin previews another role; the banner reads it. */
  viewAs?: ViewAsInfo | null;
};


export type DeskAccountRow = DeskAccess & {
  createdAt: string;
  /**
   * True when Google vouches for the email shown. A password sign-up's email is whatever was typed, and X hands
   * over a made-up one, so for those the admin is looking at a claim, not a fact.
   */
  emailConfirmed: boolean;
  /**
   * For someone not yet let in: the pending invite (its email or username) their sign-up matches. They did not
   * come through its link, so this is a reason to ask them to open the link, not a reason to approve.
   */
  matchesInvite: string | null;
  /** Whether it matches by the email they signed up with, or only by the name they chose. */
  matchesInviteBy: "email" | "name" | null;
};

export type DeskInvite = {
  id: number;
  email: string | null;
  username: string | null;
  invitedBy: string;
  status: string;
  createdAt: string;
  canAddCustomers: boolean;
  token: string;
  expiresAt: string | null;
  displayName: string | null;
  state: "invited" | "active" | "expired";
};

export type InviteResult = {
  invite: DeskInvite;
  autoApproved: string[];
  /** People already signed up under this name or email who were not let in by the invite: the admin decides. */
  alreadyWaiting: string[];
};

const ACCESS_COLS =
  "user_id, username, email, approved, is_admin, can_add_customers, username_chosen, denied, desk_role";


function cleanUsername(raw: string): string {
  return raw.trim().replace(/\s+/g, "");
}

function validUsername(raw: string): boolean {
  return /^[a-zA-Z0-9._-]{3,32}$/.test(raw);
}

function validEmail(raw: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw);
}

function normEmail(raw: string | null | undefined): string | null {
  const v = raw?.trim().toLowerCase() ?? "";
  return v || null;
}

/** Playwright / sandbox probe accounts — they must not steal the live owner's admin seat. */
function isSandboxQa(username: string): boolean {
  return /^qa[._-]/i.test(username);
}

/** Live desk owner (Chuy). Always an admin, even if a qa.* account claimed first. */
export function isLiveDeskOwner(username: string, name?: string | null, email?: string | null): boolean {
  const u = (username ?? "").toLowerCase();
  const n = (name ?? "").trim().toLowerCase();
  const e = (email ?? "").toLowerCase();
  if (u.includes("d1rtychuy") || n.includes("d1rtychuy") || e.includes("d1rtychuy")) return true;
  if (u === "chuy" || n === "chuy") return true;
  if (/^chuy([._-]|$)/.test(u)) return true;
  return false;
}


/** The access tables, made on first use. Exported for sign-in.ts as `ensureAccessTables`. */
async function ensureTable(sql: Sql) {
  await sql.query(`
    create table if not exists desk_accounts (
      user_id    text primary key,
      username   text not null,
      email      text,
      approved   boolean not null default false,
      is_admin   boolean not null default false,
      username_chosen boolean not null default false,
      denied     boolean not null default false,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`);
  await sql.query(
    "alter table desk_accounts add column if not exists username_chosen boolean not null default false",
  );
  await sql.query(
    "alter table desk_accounts add column if not exists denied boolean not null default false",
  );
  await sql.query(
    "alter table desk_accounts add column if not exists can_add_customers boolean not null default true",
  );
  await sql.query("alter table desk_accounts add column if not exists desk_role text");
  try {
    await sql.query("alter table desk_accounts alter column can_add_customers set default true");
  } catch {
    /* PGlite may already have the default */
  }

  await sql.query(`
    create table if not exists desk_access_flags (
      key text primary key,
      set_at timestamptz not null default now()
    )`);
  const granted = await sql.query<{ key: string }>(
    "select key from desk_access_flags where key = 'add_customers_on' limit 1",
  );
  if (!granted[0]) {
    await sql.query(
      "update desk_accounts set can_add_customers = true where approved = true",
    );
    await sql.query(
      "insert into desk_access_flags (key) values ('add_customers_on') on conflict (key) do nothing",
    );
  }
  await sql.query(
    "create unique index if not exists desk_accounts_username_uidx on desk_accounts (lower(username))",
  );
  await sql.query(`
    update desk_accounts
       set username_chosen = true
     where username_chosen = false
       and username is not null
       and length(trim(username)) >= 3`);
  await sql.query(`
    create table if not exists desk_invites (
      id               serial primary key,
      email            text,
      username         text,
      invited_by       text not null,
      status           text not null default 'pending',
      accepted_user_id text,
      created_at       timestamptz not null default now(),
      updated_at       timestamptz not null default now()
    )`);
  await sql.query(
    "create index if not exists desk_invites_status_idx on desk_invites (status, created_at desc)",
  );
  await sql.query(
    "create index if not exists desk_invites_email_idx on desk_invites (lower(email))",
  );
  await sql.query(
    "create index if not exists desk_invites_username_idx on desk_invites (lower(username))",
  );
  await sql.query(
    "alter table desk_invites add column if not exists can_add_customers boolean not null default true",
  );
  await sql.query("alter table desk_invites add column if not exists token text");
  await sql.query("alter table desk_invites add column if not exists expires_at timestamptz");
  await sql.query("alter table desk_invites add column if not exists display_name text");
  await sql.query(
    "update desk_invites set expires_at = created_at + interval '14 days' where expires_at is null",
  );
  const missingTokens = await sql.query<{ id: number }>(
    "select id from desk_invites where token is null",
  );
  for (const row of missingTokens) {
    await sql.query("update desk_invites set token = $2 where id = $1 and token is null", [
      row.id,
      newInviteToken(),
    ]);
  }
  await sql.query(
    "create unique index if not exists desk_invites_token_idx on desk_invites (token)",
  );
}

async function adminCount(sql: Sql): Promise<number> {
  const rows = await sql.query<{ n: number | string }>(
    "select count(*)::int as n from desk_accounts where approved = true and is_admin = true",
  );
  return Number(rows[0]?.n ?? 0);
}

async function realAdminCount(sql: Sql): Promise<number> {
  const rows = await sql.query<{ username: string }>(
    "select username from desk_accounts where approved = true and is_admin = true",
  );
  return rows.filter((r) => !isSandboxQa(r.username)).length;
}

async function shouldBootstrapAdmin(sql: Sql, username: string): Promise<boolean> {
  // The owner's name alone never grants admin: usernames and emails are self-chosen at sign-up,
  // so "chuy.anything" would otherwise walk straight in as an approved admin. The owner is
  // covered by the first-real-admin rule below (QA probe admins don't count against it).
  if (isSandboxQa(username)) return (await adminCount(sql)) === 0;
  return (await realAdminCount(sql)) === 0;
}

async function loadUser(sql: Sql, userId: string): Promise<{ name: string; email: string | null }> {
  const rows = await sql.query<{ name: string; email: string | null }>(
    `select name, email from "user" where id = $1 limit 1`,
    [userId],
  );
  return { name: rows[0]?.name ?? "user", email: rows[0]?.email ?? null };
}

type AccessRow = {
  user_id: string;
  username: string;
  email: string | null;
  approved: boolean;
  is_admin: boolean;
  can_add_customers?: boolean;
  username_chosen?: boolean;
  denied?: boolean;
  desk_role?: string | null;
};

function parseRole(value: unknown): DeskRole {
  const v = String(value ?? "").trim().toLowerCase();
  if (v === "admin" || v === "sales" || v === "service" || v === "warehouse") return v;
  return null;
}

function mapAccess(row: AccessRow, canEditRoster = false): DeskAccess {
  const usernameChosen = flagOn(row.username_chosen);
  const isAdmin = flagOn(row.is_admin);
  return {
    userId: row.user_id,
    username: row.username,
    email: row.email,
    approved: flagOn(row.approved),
    isAdmin,
    canAddCustomers: isAdminAccount(row) || flagOn(row.can_add_customers),
    canEditRoster,
    canAssignRoles: canEditRoster,
    canLockEquipment: canEditRoster,
    role: parseRole(row.desk_role),
    usernameChosen,
    needsUsername: !usernameChosen,
    denied: flagOn(row.denied),
  };
}


function isUniqueUsernameError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /unique|duplicate key/i.test(msg);
}

async function loadAccess(sql: Sql, userId: string): Promise<AccessRow | undefined> {
  const rows = await sql.query<AccessRow>(
    `select ${ACCESS_COLS} from desk_accounts where user_id = $1`,
    [userId],
  );
  return rows[0];
}

type InviteRow = {
  id: number;
  email: string | null;
  username: string | null;
  invited_by: string;
  status: string;
  accepted_user_id: string | null;
  created_at: string;
  can_add_customers?: boolean;
  token?: string | null;
  expires_at?: string | null;
  display_name?: string | null;
};

const INVITE_COLS =
  "id, email, username, invited_by, status, accepted_user_id, created_at, can_add_customers, token, expires_at, display_name";

const INVITE_DAYS = 14;

function inviteExpiry(): Date {
  return new Date(Date.now() + INVITE_DAYS * 24 * 60 * 60 * 1000);
}

function inviteExpired(row: InviteRow): boolean {
  if (row.status === "revoked") return true;
  if (!row.expires_at) return false;
  return new Date(row.expires_at).getTime() < Date.now();
}

function inviteState(row: InviteRow): "invited" | "active" | "expired" {
  if (row.status === "accepted") return "active";
  if (inviteExpired(row)) return "expired";
  return "invited";
}

function slugUsername(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ".")
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 32);
  return slug;
}

function newInviteToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function loadInviterName(sql: Sql, userId: string): Promise<string> {
  const rows = await sql.query<{ username: string }>(
    "select username from desk_accounts where user_id = $1",
    [userId],
  );
  return rows[0]?.username ?? "admin";
}

function mapInvite(row: InviteRow, invitedBy: string): DeskInvite {
  return {
    id: Number(row.id),
    email: row.email,
    username: row.username,
    invitedBy,
    status: row.status,
    createdAt: String(row.created_at),
    canAddCustomers: !!row.can_add_customers,
    token: row.token ?? "",
    expiresAt: row.expires_at ? String(row.expires_at) : null,
    displayName: row.display_name ?? null,
    state: inviteState(row),
  };
}

async function findPendingInvite(
  sql: Sql,
  email: string | null,
  username: string | null,
): Promise<InviteRow | undefined> {
  const emailNorm = normEmail(email);
  const userNorm = username?.trim().toLowerCase() || null;
  if (!emailNorm && !userNorm) return undefined;
  const rows = await sql.query<InviteRow>(
    `select ${INVITE_COLS}
     from desk_invites
     where status = 'pending'
       and (
         ($1::text is not null and email is not null and lower(email) = $1)
         or ($2::text is not null and username is not null and lower(username) = $2)
       )
     order by created_at asc
     limit 1`,
    [emailNorm, userNorm],
  );
  return rows[0];
}

async function consumeInvite(sql: Sql, inviteId: number, userId: string): Promise<void> {
  await sql.query(
    `update desk_invites
     set status = 'accepted', accepted_user_id = $2, updated_at = now()
     where id = $1 and status = 'pending'`,
    [inviteId, userId],
  );
}

async function grantInviteAccess(sql: Sql, userId: string, invite: InviteRow): Promise<boolean> {
  const rows = await sql.query<{ user_id: string }>(
    `update desk_accounts
     set approved = true,
         denied = false,
         email = coalesce(email, $3),
         can_add_customers = can_add_customers or $2,
         desk_role = case
           when is_admin then desk_role
           when desk_role is null or btrim(desk_role) = '' then 'service'
           else desk_role
         end,
         updated_at = now()
     where user_id = $1
     returning user_id`,
    [userId, !!invite.can_add_customers, normEmail(invite.email)],
  );
  if (!rows[0]) return false;
  await consumeInvite(sql, invite.id, userId);
  return true;
}

/** The sign-in provider that proves an email address belongs to the person: Google, through the Grok broker. */
const GOOGLE_PROVIDER = (GROK_PROVIDERS.find((p) => p.idp === "google")?.providerId ?? "grok-google").replace(/[^a-z0-9_-]/gi, "");

/**
 * SQL: true when Google itself created this "user" row (alias `u`) and marked its email verified.
 *
 * Sign-up is open, and a password sign-up's email is whatever was typed, so a matching email proves nothing by
 * itself (11/17). Google proves the address; X hands over a made-up one. But Better Auth also joins a Google
 * sign-in onto an existing account with the same email, so "has a Google row" is not enough: an account someone
 * else started with a password would count once the real person pressed Google. The test is anchored on things
 * the person cannot change afterwards: Google's row was made with the user row (Better Auth writes them a
 * millisecond or so apart), and no sign-in method on the account is older than it.
 */
const GOOGLE_BORN_SQL = `(u."emailVerified" = true and exists (
    select 1 from "account" g
     where g."userId" = u.id and g."providerId" = '${GOOGLE_PROVIDER}'
       and g."createdAt" <= u."createdAt" + interval '2 seconds'
       and not exists (select 1 from "account" o where o."userId" = u.id and o."createdAt" < g."createdAt")))`;

/** The email Google vouches for on this account, or null. See GOOGLE_BORN_SQL. */
async function googleVouchedEmail(sql: Sql, userId: string): Promise<string | null> {
  const rows = await sql.query<{ email: string | null }>(
    `select u.email from "user" u where u.id = $1 and ${GOOGLE_BORN_SQL} limit 1`,
    [userId],
  );
  return normEmail(rows[0]?.email);
}

/**
 * Before an account is let in by the invite link or by an admin: is it shared? Better Auth joins a Google or X
 * sign-in onto an existing account with the same email, so an account someone began with a password can end up
 * holding the invited person's sign-in too. Whoever began it may still hold that password or an open session.
 *
 * An account Google created is one person's. Otherwise it is shared when any of these holds:
 *   - Better Auth holds its email as verified. Only Google sets that here (the desk sends no verification email)
 *     and nothing a signed-in person can call clears it, so it still shows after a Google sign-in was taken off.
 *   - It carries a Google sign-in.
 *   - It has a password that a Google or X sign-in was joined onto later. X leaves no verified mark, so this is
 *     the only sign of an X join. An account X created, with or without a password set afterwards, is not shared.
 *
 * Sealing removes every password that isn't newer than a Google sign-in still on the account (all of them when
 * there is none), cancels any reset link waiting for the account, and ends every session, so only the person
 * Google or X knows can come back in. An account that is not shared is left exactly as it is.
 */
async function sealSharedAccount(sql: Sql, userId: string): Promise<{ sealed: boolean; passwordRemoved: boolean }> {
  const shared = await sql.query<{ id: string }>(
    `select u.id from "user" u
      where u.id = $1 and not ${GOOGLE_BORN_SQL}
        and (
          u."emailVerified" = true
          or exists (select 1 from "account" g where g."userId" = u.id and g."providerId" = '${GOOGLE_PROVIDER}')
          or exists (
            select 1 from "account" c
              join "account" o on o."userId" = c."userId" and o."providerId" <> 'credential' and o."createdAt" >= c."createdAt"
             where c."userId" = u.id and c."providerId" = 'credential')
        )`,
    [userId],
  );
  if (!shared[0]) return { sealed: false, passwordRemoved: false };
  // First, so a reset link being used right now writes nothing (password-reset.ts checks the link at each write).
  // A link made before this would put a password back; a new link clears older ones the same way.
  await sql.query("delete from desk_password_resets where user_id = $1 and used_at is null", [userId]);
  const removed = await sql.query<{ id: string }>(
    `delete from "account" c
      where c."userId" = $1 and c."providerId" = 'credential'
        and not exists (
          select 1 from "account" g
           where g."userId" = $1 and g."providerId" = '${GOOGLE_PROVIDER}' and g."createdAt" < c."createdAt")
      returning c."id"`,
    [userId],
  );
  await sql.query(`delete from "session" where "userId" = $1`, [userId]);
  return { sealed: true, passwordRemoved: removed.length > 0 };
}

/**
 * The pending invite this account may take without the invite link: it was sent to an email, Google created the
 * account, and Google vouches that the email is this person's. A matching username never counts, and neither
 * does an expired invite.
 */
async function findTrustedInvite(sql: Sql, userId: string): Promise<InviteRow | undefined> {
  const email = await googleVouchedEmail(sql, userId);
  if (!email) return undefined;
  const rows = await sql.query<InviteRow>(
    `select ${INVITE_COLS}
       from desk_invites
      where status = 'pending' and email is not null and lower(email) = $1
      order by created_at asc`,
    [email],
  );
  return rows.find((r) => !inviteExpired(r));
}

/** The accounts an invite lets in by itself: the ones whose Google-vouched email is the invite's email. */
async function trustedAccountsForInvite(sql: Sql, invite: InviteRow): Promise<{ user_id: string; username: string }[]> {
  const email = normEmail(invite.email);
  if (!email || inviteExpired(invite)) return [];
  const rows = await sql.query<{ user_id: string; username: string }>(
    `select d.user_id, d.username
       from desk_accounts d
       join "user" u on u.id = d.user_id
      where lower(u.email) = $1`,
    [email],
  );
  const out: { user_id: string; username: string }[] = [];
  for (const r of rows) if ((await googleVouchedEmail(sql, r.user_id)) === email) out.push(r);
  return out;
}

async function waitingNames(sql: Sql, email: string | null, username: string | null): Promise<string[]> {
  return (await waitingAccountsLike(sql, email, username)).map((w) => w.username);
}

/** People waiting for approval who signed up under this email or username. Shown to the admin; it opens nothing. */
async function waitingAccountsLike(sql: Sql, email: string | null, username: string | null): Promise<{ user_id: string; username: string }[]> {
  return sql.query<{ user_id: string; username: string }>(
    `select d.user_id, d.username
       from desk_accounts d
       left join "user" u on u.id = d.user_id
      where d.approved = false and d.denied = false
        and (
          ($1::text is not null and u.email is not null and lower(u.email) = $1)
          or ($2::text is not null and lower(d.username) = $2)
        )
      order by d.username`,
    [normEmail(email), username?.trim().toLowerCase() || null],
  );
}

async function findInviteByToken(sql: Sql, token: string): Promise<InviteRow | undefined> {
  const rows = await sql.query<InviteRow>(
    `select ${INVITE_COLS} from desk_invites where token = $1 limit 1`,
    [token],
  );
  const row = rows[0];
  if (!row || row.status !== "pending") return undefined;
  if (inviteExpired(row)) {
    throw new Error("This invite expired. Ask an admin to resend it.");
  }
  return row;
}

/** Whoever holds the invite link gets in, even if Google/X email does not match. */
export async function claimInviteToken(sql: Sql, userId: string, token: string): Promise<boolean> {
  const invite = await findInviteByToken(sql, token);
  if (!invite) return false;
  const me = await loadAccess(sql, userId);
  if (!me) return false;
  if (flagOn(me.approved) && !flagOn(me.denied)) {
    const email = normEmail(me.email);
    const meant =
      (!!invite.email && !!email && normEmail(invite.email) === email) ||
      (!!invite.username && invite.username.toLowerCase() === me.username.toLowerCase());
    if (!meant) return false;
  }
  // Someone already let in keeps their sign-ins: sealing is for the moment an account first gets access.
  if (!(flagOn(me.approved) && !flagOn(me.denied))) await sealSharedAccount(sql, userId);
  const ok = await grantInviteAccess(sql, userId, invite);
  if (!ok) return false;
  const name = invite.username ? cleanUsername(invite.username) : "";
  if (validUsername(name) && !flagOn(me.username_chosen)) {
    const taken = await sql.query<{ user_id: string }>(
      "select user_id from desk_accounts where lower(username) = $1 and user_id <> $2 limit 1",
      [name.toLowerCase(), userId],
    );
    if (!taken[0]) {
      await sql.query(
        `update desk_accounts
         set username = $2, username_chosen = true, updated_at = now()
         where user_id = $1`,
        [userId, name],
      );
    }
  }
  return true;
}

async function uniqueStubUsername(sql: Sql, raw: string): Promise<string> {
  let base = cleanUsername(raw).replace(/[^a-zA-Z0-9._-]/g, "");
  if (base.length > 32) base = base.slice(0, 32);
  if (base.length < 3) base = `user${base}`.slice(0, 32);
  if (!validUsername(base)) base = "user";
  for (let i = 0; i < 40; i++) {
    const suffix = i === 0 ? "" : String(i + 1);
    const name = `${base.slice(0, 32 - suffix.length)}${suffix}`;
    const rows = await sql.query<{ user_id: string }>(
      "select user_id from desk_accounts where lower(username) = $1 limit 1",
      [name.toLowerCase()],
    );
    if (!rows[0]) return name;
  }
  return `user${Date.now().toString(36)}`.slice(0, 32);
}

export async function ensureDeskAccount(sql: Sql, userId: string): Promise<AccessRow> {
  const existing = await loadAccess(sql, userId);
  const profile = await loadUser(sql, userId);
  const email = normEmail(profile.email);
  if (existing) {
    if (email && !existing.email) {
      await sql.query(
        "update desk_accounts set email = $2, updated_at = now() where user_id = $1 and email is null",
        [userId, email],
      );
    }
    const meant = await findTrustedInvite(sql, userId);
    if (meant) await grantInviteAccess(sql, userId, meant);
    return (await loadAccess(sql, userId)) ?? existing;
  }
  const invite = await findTrustedInvite(sql, userId);
  const base = invite?.username || email?.split("@")[0] || profile.name || "user";
  const username = await uniqueStubUsername(sql, base);
  const first = await shouldBootstrapAdmin(sql, username);
  const invited = !!invite;
  const canAdd = true;
  const rows = await sql.query<AccessRow>(
    `insert into desk_accounts (user_id, username, email, approved, is_admin, can_add_customers, username_chosen, denied)
     values ($1, $2, $3, $4, $5, $6, false, false)
     on conflict (user_id) do update
       set email = coalesce(excluded.email, desk_accounts.email),
           approved = desk_accounts.approved or excluded.approved,
           is_admin = desk_accounts.is_admin or excluded.is_admin,
           can_add_customers = desk_accounts.can_add_customers or excluded.can_add_customers,
           updated_at = now()
     returning ${ACCESS_COLS}`,
    [userId, username, email, first || invited, first, canAdd],
  );
  if (invite) await consumeInvite(sql, invite.id, userId);
  return rows[0]!;
}

async function adoptAuthUsers(sql: Sql): Promise<void> {
  const orphans = await sql.query<{ id: string }>(
    `select u.id
       from "user" u
       left join desk_accounts d on d.user_id = u.id
      where d.user_id is null`,
  );
  for (const row of orphans) {
    try {
      await ensureDeskAccount(sql, row.id);
    } catch {
      /* username collision on a stub — skip this pass */
    }
  }
}

/** Let in the people a pending invite was sent to, once Google vouches for their email. Nobody else. */
export async function applyPendingInvites(sql: Sql): Promise<void> {
  const pending = await sql.query<InviteRow>(
    `select ${INVITE_COLS} from desk_invites where status = 'pending'`,
  );
  for (const inv of pending) {
    for (const m of await trustedAccountsForInvite(sql, inv)) {
      await grantInviteAccess(sql, m.user_id, inv);
    }
  }
}

async function promoteAdmin(sql: Sql, userId: string, email?: string | null): Promise<DeskAccess> {
  const rows = await sql.query<AccessRow>(
    `update desk_accounts
     set approved = true,
         is_admin = true,
         denied = false,
         email = coalesce($2, email),
         updated_at = now()
     where user_id = $1
     returning ${ACCESS_COLS}`,
    [userId, email ?? null],
  );
  if (!rows[0]) throw new Error("Account not found");
  return mapAccess(rows[0]);
}

/** The owner flag, or an approved Admin role (Chuy, 11/20: the Admin role manages accounts too). */
async function requireAdmin(sql: Sql, userId: string, message?: string): Promise<void> {
  const me = await sql.query<{ is_admin: unknown; desk_role: string | null; approved: unknown }>(
    "select is_admin, desk_role, approved from desk_accounts where user_id = $1",
    [userId],
  );
  const row = me[0];
  const ok = !!row && (flagOn(row.is_admin) || (flagOn(row.approved) && isAdminAccount(row)));
  if (!ok) throw new Error(message ?? "Only an admin can review accounts.");
}

/**
 * Taking away access, denying or resetting a password: an Admin-role person can do it to anyone but an owner-flag
 * admin. Only the owner flag can act on the owner flag.
 */
export async function requireCanChangeAccount(sql: Sql, userId: string, targetId: string): Promise<void> {
  const rows = await sql.query<{ user_id: string; is_admin: unknown }>(
    "select user_id, is_admin from desk_accounts where user_id = any($1::text[])",
    [[userId, targetId]],
  );
  const flag = (id: string) => flagOn(rows.find((r) => r.user_id === id)?.is_admin);
  if (flag(targetId) && !flag(userId)) throw new Error("Only the desk owner can change an owner admin's access.");
}

export async function requireCanAddCustomers(sql: Sql, userId: string): Promise<void> {
  const me = await sql.query<{
    approved: boolean;
    is_admin: boolean;
    can_add_customers: boolean;
  }>(
    "select approved, is_admin, can_add_customers from desk_accounts where user_id = $1",
    [userId],
  );
  if (!me[0] || !flagOn(me[0].approved)) {
    throw new Error("This account is waiting for approval.");
  }
  if (isAdminAccount(me[0]) || flagOn(me[0].can_add_customers)) return;
  throw new Error("You don’t have permission to add customers. Ask an admin.");
}

export { requireAdmin };

/** Clean-list review: the Admin role, or a desk admin. Sales, Service and Warehouse cannot. */
export async function canReviewNames(sql: Sql, userId: string): Promise<boolean> {
  const me = await sql.query<{ is_admin: unknown; desk_role: string | null; approved: unknown }>(
    "select is_admin, desk_role, approved from desk_accounts where user_id = $1",
    [userId],
  );
  const row = me[0];
  if (!row || !flagOn(row.approved)) return false;
  return flagOn(row.is_admin) || String(row.desk_role ?? "").trim().toLowerCase() === "admin";
}

/**
 * The Warehouse role, when the person isn't an Admin (the desk owner flag wins). Chuy, 10/29: Warehouse invoices only
 * its refurbs for Katz Coffee Service Dept., on Rebuilds, so the ticket billing calls refuse it.
 */
export async function isWarehouseOnly(sql: Sql, userId: string): Promise<boolean> {
  const row = (await sql.query<{ is_admin: unknown; desk_role: string | null }>("select is_admin, desk_role from desk_accounts where user_id = $1", [userId]))[0];
  return !!row && !flagOn(row.is_admin) && String(row.desk_role ?? "").trim().toLowerCase() === "warehouse";
}

/** What the ticket billing calls say to Warehouse. */
export const WAREHOUSE_BILLING_REFUSAL = "Warehouse invoices its refurbs only, on Rebuilds, billed to Katz Coffee Service Dept.";

export async function requireNameReviewer(sql: Sql, userId: string, message?: string): Promise<void> {
  if (!(await canReviewNames(sql, userId))) {
    throw new Error(message ?? "Only an Admin can approve clean-list names.");
  }
}

/** Reject unapproved sessions before any ops query. Used by deskMiddleware. */
export async function assertApproved(userId: string): Promise<{ username: string | null }> {
  const sql = await getSql();
  await ensureTable(sql);
  const existing = await loadAccess(sql, userId);
  if (!flagOn(existing?.approved)) {
    throw new Error("This account is waiting for approval.");
  }
  return { username: (existing as { username?: string | null } | undefined)?.username ?? null };
}

/**
 * Auth + approved desk account. Use on every ops/notify server function. The function then runs as its person: an
 * equipment write names them in the change history (11/19, src/lib/request-actor.server.ts).
 */
export const deskMiddleware = createMiddleware({ type: "function" })
  .middleware([authMiddleware])
  .server(async ({ next, context, method, serverFnMeta }) => {
    const me = await assertApproved(context.userId);
    const { withRequestActor } = await import("@/lib/request-actor.server");
    // "View as" (12/3): an Admin's preview is read-only. A call that would save is refused; reads run as the real
    // Admin, inside the preview, so For You and pings can show the previewed tech's.
    const { previewFor, withViewAs } = await import("@/lib/view-as.server");
    const preview = await previewFor(getSql, context.userId);
    const refusal = previewGate(preview?.viewAs ?? null, method, serverFnMeta?.name ?? "");
    if (refusal) throw new Error(refusal);
    return withRequestActor(me.username || "Teammate", () => withViewAs(preview, () => next()));
  });

export const checkUsername = createServerFn({ method: "POST" })
  .validator(usernameInput)
  .handler(async ({ data }): Promise<{ available: boolean }> => {
    const username = cleanUsername(data.username);
    if (!validUsername(username)) return { available: false };
    const sql = await getSql();
    await ensureTable(sql);
    const rows = await sql.query<{ user_id: string }>(
      "select user_id from desk_accounts where lower(username) = $1 limit 1",
      [username.toLowerCase()],
    );
    return { available: !rows[0] };
  });

/** A sign-in refusal written for the person at the sign-in screen. Only these sentences are sent to the browser. */
export class SignInProblem extends Error {}

/** Who a typed username or email belongs to. Server-side only: `email` must never be sent to the browser. */
export type SignInTarget = { kind: "account"; userId: string; email: string; waiting: boolean; methods: string[] };

/**
 * Find the account behind what was typed on the sign-in screen. The email here is the one
 * Better Auth holds for the person; sign-in.ts checks the password against it on the server and never returns it.
 */
export async function resolveSignIn(sql: Sql, typed: string): Promise<SignInTarget> {
  const raw = typed.trim();
  if (!raw) throw new SignInProblem("Enter your username or email");
  const emailNorm = raw.includes("@") ? normEmail(raw) : null;
  const userNorm = emailNorm ? null : cleanUsername(raw).toLowerCase();
  const rows = await sql.query<{
    user_id: string;
    email: string | null;
    auth_email: string | null;
    approved: boolean;
    denied: boolean;
  }>(
    `select d.user_id, d.email, u.email as auth_email, d.approved, d.denied
       from desk_accounts d
       left join "user" u on u.id = d.user_id
     where (
         ($1::text is not null and (
           (d.email is not null and lower(d.email) = $1) or (u.email is not null and lower(u.email) = $1)
         ))
         or ($2::text is not null and lower(d.username) = $2)
       )
     limit 1`,
    [emailNorm, userNorm],
  );
  const row = rows[0];
  if (row) {
    if (row.denied) {
      const invite = await findPendingInvite(sql, emailNorm ?? raw, userNorm);
      if (!invite) throw new SignInProblem("This account was denied access.");
    }
    // Sign in against the email Better Auth actually holds for this user.
    const email = row.auth_email ?? row.email;
    if (!email) throw new SignInProblem("This account has no email on file. Ask an admin to invite you again.");
    // Which ways this person can sign in: "password", "google", "x".
    const linked = await sql.query<{ providerId: string }>(
      `select distinct "providerId" from "account" where "userId" = $1`,
      [row.user_id],
    );
    const methods = linked.map((l) => (l.providerId === "credential" ? "password" : l.providerId.toLowerCase()));
    return { kind: "account", userId: row.user_id, email, waiting: !row.approved && !row.denied, methods };
  }
  // Whether the name has a pending invite is not said: a match opens nothing, so there is nothing to tell.
  throw new SignInProblem("Unknown username.");
}

/**
 * Who may do the owner's things (12/3): every Admin edits the Service Tech Roster and the Sales Reps list; setting roles
 * and locking equipment stay with the desk owner.
 */
export async function ownerFlagsFor(sql: Sql, userId: string): Promise<{ canEditRoster: boolean; canAssignRoles: boolean; canLockEquipment: boolean }> {
  const { canUserEditRoster, canUserOwnDesk } = await import("@/lib/ops/roster");
  const owner = await canUserOwnDesk(sql, userId);
  return { canEditRoster: owner || (await canUserEditRoster(sql, userId)), canAssignRoles: owner, canLockEquipment: owner };
}

export const getMyAccess = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<DeskAccess> => {
    const sql = await getSql();
    await ensureTable(sql);
    const fresh = await ensureDeskAccount(sql, context.userId);
    const profile = await loadUser(sql, context.userId);
    const admin = await shouldBootstrapAdmin(sql, fresh.username);
    if (admin && (!fresh.approved || !fresh.is_admin)) {
      const promoted = await promoteAdmin(sql, context.userId, profile.email);
      return previewed(sql, context.userId, { ...promoted, ...(await ownerFlagsFor(sql, context.userId)) });
    }
    const mapped = mapAccess((await loadAccess(sql, context.userId)) ?? fresh);
    return previewed(sql, context.userId, { ...mapped, ...(await ownerFlagsFor(sql, context.userId)) });
  });

/** "View as" (12/3): while a real Admin previews, the screens get the previewed role's access (accessAs). */
async function previewed(sql: Sql, userId: string, real: DeskAccess): Promise<DeskAccess> {
  const { previewFor } = await import("@/lib/view-as.server");
  const preview = await previewFor(async () => sql, userId);
  if (!preview) return real;
  const linked = preview.tech?.userId ? await loadAccess(sql, preview.tech.userId) : null;
  return accessAs(real, preview, linked ? { canAddCustomers: mapAccess(linked).canAddCustomers } : null);
}

export const claimInvite = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(inviteTokenInput)
  .handler(async ({ context, data }): Promise<DeskAccess> => {
    const sql = await getSql();
    await ensureTable(sql);
    await ensureDeskAccount(sql, context.userId);
    const token = data.token?.trim() || "";
    if (token) await claimInviteToken(sql, context.userId, token);
    const fresh = await loadAccess(sql, context.userId);
    if (!fresh) throw new Error("Account not found");
    return mapAccess(fresh);
  });

/**
 * Choose a username and finish the desk account, after sign-up or a first Google or X sign-in. The account is
 * approved only by the invite link, by an invite Google vouches for, or as the desk's first admin.
 */
export async function registerDeskAccount(
  sql: Sql,
  userId: string,
  data: { username: string; email?: string | null; token?: string | null },
): Promise<DeskAccess> {
  const username = cleanUsername(data.username);
  if (!validUsername(username)) {
    throw new Error("Username must be 3–32 letters, numbers, dots, hyphens, or underscores.");
  }
  const taken = await sql.query<{ user_id: string }>(
    "select user_id from desk_accounts where lower(username) = $1 limit 1",
    [username.toLowerCase()],
  );
  if (taken[0] && taken[0].user_id !== userId) {
    throw new Error("That username is already taken.");
  }
  const profile = await loadUser(sql, userId);
  // The account's email is the one Better Auth holds. The form's copy is only a fallback: it is typed by the
  // person signing up, so it must never decide anything.
  const email = normEmail(profile.email) || normEmail(data.email);
  const token = data.token?.trim() || "";
  // The invite link, or an invite sent to an email Google vouches for. A matching name or typed email is not enough.
  const byLink = token ? await findInviteByToken(sql, token) : undefined;
  const invite = byLink ?? (await findTrustedInvite(sql, userId));
  const before = await loadAccess(sql, userId);
  if (byLink && !(before && flagOn(before.approved) && !flagOn(before.denied))) await sealSharedAccount(sql, userId);
  const invited = !!invite;
  const first = await shouldBootstrapAdmin(sql, username);
  const approved = first || invited;
  const canAdd = true;
  const existing = await loadAccess(sql, userId);
  try {
    let row: AccessRow | undefined;
    if (existing) {
      const rows = await sql.query<AccessRow>(
        `update desk_accounts
         set username = $2,
             email = coalesce($3, email),
             username_chosen = true,
             approved = approved or $4,
             is_admin = is_admin or $5,
             can_add_customers = can_add_customers or $6,
             denied = case when $4 then false else denied end,
             desk_role = case
               when is_admin or $5 then desk_role
               when $4 and (desk_role is null or btrim(desk_role) = '') then 'service'
               else desk_role
             end,
             updated_at = now()
         where user_id = $1
         returning ${ACCESS_COLS}`,
        [userId, username, email, approved, first, canAdd],
      );
      row = rows[0] ?? {
        ...existing,
        username,
        email: email ?? existing.email,
        username_chosen: true,
        approved: existing.approved || approved,
        is_admin: existing.is_admin || first,
        can_add_customers: existing.can_add_customers || canAdd,
      };
    } else {
      const rows = await sql.query<AccessRow>(
        `insert into desk_accounts (user_id, username, email, approved, is_admin, can_add_customers, username_chosen, denied, desk_role)
         values ($1, $2, $3, $4, $5, $6, true, false, $7)
         on conflict (user_id) do update
           set username = excluded.username,
               email = coalesce(excluded.email, desk_accounts.email),
               username_chosen = true,
               approved = desk_accounts.approved or excluded.approved,
               is_admin = desk_accounts.is_admin or excluded.is_admin,
               can_add_customers = desk_accounts.can_add_customers or excluded.can_add_customers,
               denied = case when excluded.approved then false else desk_accounts.denied end,
               desk_role = case
                 when desk_accounts.is_admin or excluded.is_admin then desk_accounts.desk_role
                 when excluded.approved and (desk_accounts.desk_role is null or btrim(desk_accounts.desk_role) = '') then 'service'
                 else desk_accounts.desk_role
               end,
               updated_at = now()
         returning ${ACCESS_COLS}`,
        [userId, username, email, approved, first, canAdd, approved && !first ? "service" : null],
      );
      row = rows[0]!;
    }
    if (invite) await consumeInvite(sql, invite.id, userId);
    return mapAccess(row);
  } catch (e) {
    if (isUniqueUsernameError(e)) throw new Error("That username is already taken.");
    throw e;
  }
}

export const registerAccount = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(registerInput)
  .handler(async ({ context, data }): Promise<DeskAccess> => {
    const sql = await getSql();
    await ensureTable(sql);
    return registerDeskAccount(sql, context.userId, data);
  });

/**
 * Every desk account for the Access page. The email is the one Better Auth holds (the desk row's copy could be
 * typed by the person signing up), with whether Google confirmed it.
 */
function inviteMatch(label: string | null): Pick<DeskAccountRow, "matchesInvite" | "matchesInviteBy"> {
  if (!label) return { matchesInvite: null, matchesInviteBy: null };
  const by = label.startsWith("email:") ? "email" : "name";
  return { matchesInvite: label.slice(label.indexOf(":") + 1), matchesInviteBy: by };
}

export async function listDeskAccountRows(sql: Sql): Promise<DeskAccountRow[]> {
  const rows = await sql.query<AccessRow & { created_at: string; auth_email: string | null; google_born: boolean; invite_label: string | null }>(
    `select ${ACCESS_COLS.split(", ").map((c) => `d.${c}`).join(", ")}, d.created_at, u.email as auth_email,
            coalesce(${GOOGLE_BORN_SQL}, false) as google_born,
            (select case when i.email is not null and lower(i.email) = lower(coalesce(u.email, d.email)) then 'email:' || i.email else 'name:' || i.username end
               from desk_invites i
              where i.status = 'pending' and (i.expires_at is null or i.expires_at > now())
                and (
                  (i.email is not null and lower(i.email) = lower(coalesce(u.email, d.email)))
                  or (i.username is not null and lower(i.username) = lower(d.username))
                )
              order by (i.email is not null and lower(i.email) = lower(coalesce(u.email, d.email))) desc, i.created_at asc
              limit 1) as invite_label
       from desk_accounts d
       left join "user" u on u.id = d.user_id
      order by d.created_at desc`,
  );
  return rows.map((r) => ({
    ...mapAccess({ ...r, email: normEmail(r.auth_email) ?? r.email }),
    createdAt: String(r.created_at),
    emailConfirmed: flagOn(r.google_born),
    ...inviteMatch(flagOn(r.approved) ? null : r.invite_label),
  }));
}

export const listDeskAccounts = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<DeskAccountRow[]> => {
    const sql = await getSql();
    await ensureTable(sql);
    await requireAdmin(sql, context.userId);
    await adoptAuthUsers(sql);
    await applyPendingInvites(sql);
    return listDeskAccountRows(sql);
  });

/**
 * An admin lets a waiting person in, or takes access away. Letting them in also uses up a pending invite sent to
 * their email: the admin has decided it is them, so the invite has done its job.
 */
export async function approveDeskAccount(
  sql: Sql,
  userId: string,
  approved: boolean,
): Promise<DeskAccess & { passwordRemoved: boolean }> {
  const before = await loadAccess(sql, userId);
  // Only when this approval is what lets them in. Approving someone who already has access changes nothing.
  const seal = approved && before && !flagOn(before.approved) ? await sealSharedAccount(sql, userId) : null;
  await sql.query(
    `update desk_accounts
     set approved = $2,
         denied = case when $2 then false else denied end,
         can_add_customers = case when $2 then true else can_add_customers end,
         updated_at = now()
     where user_id = $1`,
    [userId, approved],
  );
  const rows = await sql.query<AccessRow>(
    `select ${ACCESS_COLS} from desk_accounts where user_id = $1`,
    [userId],
  );
  if (!rows[0]) throw new Error("Account not found");
  if (approved) {
    // By email only. A username is self-chosen, so an invite matched by name alone stays, and its link keeps
    // working for the person it was sent to.
    await sql.query(
      `update desk_invites i
          set status = 'accepted', accepted_user_id = $1, updated_at = now()
         from "user" u
        where u.id = $1
          and i.status = 'pending'
          and (i.expires_at is null or i.expires_at > now())
          and i.email is not null and lower(i.email) = lower(u.email)`,
      [userId],
    );
  }
  return { ...mapAccess(rows[0]), passwordRemoved: !!seal?.passwordRemoved };
}

export const setAccountApproved = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(approveInput)
  .handler(async ({ context, data }): Promise<DeskAccess & { passwordRemoved: boolean }> => {
    const sql = await getSql();
    await ensureTable(sql);
    await requireAdmin(sql, context.userId);
    await requireCanChangeAccount(sql, context.userId, data.userId);
    if (data.userId === context.userId && !data.approved) {
      throw new Error("You cannot revoke your own access.");
    }
    return approveDeskAccount(sql, data.userId, data.approved);
  });

export const setAccountCanAddCustomers = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(canAddInput)
  .handler(async ({ context, data }): Promise<DeskAccess> => {
    const sql = await getSql();
    await ensureTable(sql);
    await requireAdmin(sql, context.userId);
    const target = await loadAccess(sql, data.userId);
    if (!target) throw new Error("Account not found");
    if (target.is_admin && !data.canAddCustomers) {
      throw new Error("Admins can always add customers.");
    }
    const rows = await sql.query<AccessRow>(
      `update desk_accounts
       set can_add_customers = $2, updated_at = now()
       where user_id = $1
       returning ${ACCESS_COLS}`,
      [data.userId, data.canAddCustomers],
    );
    if (!rows[0]) throw new Error("Account not found");
    return mapAccess(rows[0]);
  });

export const setAccountRole = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(roleInput)
  .handler(async ({ context, data }): Promise<DeskAccess> => {
    const sql = await getSql();
    await ensureTable(sql);
    const { canUserOwnDesk } = await import("@/lib/ops/roster");
    if (!(await canUserOwnDesk(sql, context.userId))) {
      throw new Error("Only the desk owner can set a user’s role.");
    }
    const role = data.role === "admin" || data.role === "sales" || data.role === "service" || data.role === "warehouse" ? data.role : null;
    const rows = await sql.query<AccessRow>(
      `update desk_accounts
          set desk_role = $2, updated_at = now()
        where user_id = $1
        returning ${ACCESS_COLS}`,
      [data.userId, role],
    );
    if (!rows[0]) throw new Error("Account not found");
    return mapAccess(rows[0], true);
  });

export const grantAllCanAddCustomers = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<{ updated: number }> => {
    const sql = await getSql();
    await ensureTable(sql);
    await requireAdmin(sql, context.userId);
    const rows = await sql.query<{ user_id: string }>(
      `update desk_accounts
       set can_add_customers = true, updated_at = now()
       where approved = true and denied = false and can_add_customers = false
       returning user_id`,
    );
    return { updated: rows.length };
  });

/**
 * An admin turns someone away. A pending invite sent to their email is revoked with them, but only when Google
 * vouches that the email is theirs: someone who merely took an invited name, or typed an invited email, must not
 * be able to cost the real person their invite by getting denied.
 */
export async function denyDeskAccount(sql: Sql, userId: string): Promise<DeskAccess> {
  const rows = await sql.query<AccessRow>(
    `update desk_accounts
     set approved = false, denied = true, updated_at = now()
     where user_id = $1
     returning ${ACCESS_COLS}`,
    [userId],
  );
  if (!rows[0]) throw new Error("Account not found");
  const email = await googleVouchedEmail(sql, userId);
  if (email) {
    await sql.query(
      `update desk_invites
       set status = 'revoked', updated_at = now()
       where status = 'pending' and email is not null and lower(email) = $1`,
      [email],
    );
  }
  return mapAccess(rows[0]);
}

export const denyAccount = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(userIdInput)
  .handler(async ({ context, data }): Promise<DeskAccess> => {
    const sql = await getSql();
    await ensureTable(sql);
    await requireAdmin(sql, context.userId);
    await requireCanChangeAccount(sql, context.userId, data.userId);
    if (data.userId === context.userId) throw new Error("You cannot deny your own access.");
    return denyDeskAccount(sql, data.userId);
  });

export const listDeskInvites = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<DeskInvite[]> => {
    const sql = await getSql();
    await ensureTable(sql);
    await requireAdmin(sql, context.userId);
    await adoptAuthUsers(sql);
    await applyPendingInvites(sql);
    const rows = await sql.query<InviteRow>(
      `select ${INVITE_COLS}
       from desk_invites
       where status in ('pending', 'revoked')
       order by created_at desc`,
    );
    const names = new Map<string, string>();
    const out: DeskInvite[] = [];
    for (const row of rows) {
      let name = names.get(row.invited_by);
      if (!name) {
        name = await loadInviterName(sql, row.invited_by);
        names.set(row.invited_by, name);
      }
      out.push(mapInvite(row, name));
    }
    return out;
  });

/** Make an invite (the admin check is the caller's). Returns who it let in at once and who is still waiting. */
export async function createDeskInvite(
  sql: Sql,
  adminUserId: string,
  data: { email?: string; username?: string; canAddCustomers?: boolean },
): Promise<InviteResult> {
  const email = data.email?.trim() ? normEmail(data.email) : null;
  const rawName = (data.username ?? "").trim();
  const displayName = rawName || null;
  const username = rawName ? (validUsername(rawName) ? cleanUsername(rawName) : slugUsername(rawName)) : "";
  const user = username || null;
  const canAdd = !!data.canAddCustomers;
  if (!email && !user) throw new Error("Enter an email, a username, or both.");
  if (email && !validEmail(email)) throw new Error("Enter a valid email address.");
  if (user && !validUsername(user)) {
    throw new Error("Username must be 3–32 letters, numbers, dots, hyphens, or underscores.");
  }

  await adoptAuthUsers(sql);

  const already = await sql.query<{ username: string }>(
    `select username from desk_accounts
     where approved = true
       and (
         ($1::text is not null and email is not null and lower(email) = $1)
         or ($2::text is not null and lower(username) = $2)
       )`,
    [normEmail(email), user?.toLowerCase() ?? null],
  );
  if (already[0]) {
    throw new Error(
      `${already[0].username} already has access. Grant “add customers” on their account below.`,
    );
  }

  const dup = await findPendingInvite(sql, email, user);
  if (!dup && displayName) {
    const byName = await sql.query<InviteRow>(
      `select ${INVITE_COLS} from desk_invites
       where status = 'pending'
         and (
           lower(coalesce(display_name, '')) = lower($1)
           or replace(lower(coalesce(username, '')), '.', '') = $2
         )
       order by created_at asc
       limit 1`,
      [displayName, displayName.toLowerCase().replace(/[^a-z0-9]/g, "")],
    );
    if (byName[0] && !inviteExpired(byName[0])) {
      const invitedBy = await loadInviterName(sql, byName[0].invited_by);
      return { invite: mapInvite(byName[0], invitedBy), autoApproved: [], alreadyWaiting: await waitingNames(sql, email, user) };
    }
  }
  if (dup) {
    if (canAdd && !dup.can_add_customers) {
      await sql.query(
        `update desk_invites set can_add_customers = true, updated_at = now() where id = $1`,
        [dup.id],
      );
      dup.can_add_customers = true;
    }
    const invitedBy = await loadInviterName(sql, dup.invited_by);
    return { invite: mapInvite(dup, invitedBy), autoApproved: [], alreadyWaiting: await waitingNames(sql, email, user) };
  }

  const inserted = await sql.query<InviteRow>(
    `insert into desk_invites (email, username, invited_by, status, can_add_customers, token, expires_at, display_name)
     values ($1, $2, $3, 'pending', $4, $5, $6, $7)
     returning ${INVITE_COLS}`,
    [email, user, adminUserId, canAdd, newInviteToken(), inviteExpiry().toISOString(), displayName],
  );
  const inviteRow = inserted[0]!;

  // Someone already signed up is let in by the new invite only when Google vouches for the invited email.
  const waiting = await trustedAccountsForInvite(sql, inviteRow);
  const autoApproved: string[] = [];
  for (const w of waiting) {
    await grantInviteAccess(sql, w.user_id, inviteRow);
    autoApproved.push(w.username);
  }
  // Anyone else waiting under this name or email is the admin's call, on the list below the invite form.
  const alreadyWaiting = await waitingNames(sql, email, user);

  const invitedBy = await loadInviterName(sql, adminUserId);
  const fresh = autoApproved.length
    ? {
        ...inviteRow,
        status: "accepted",
        accepted_user_id: waiting[0]?.user_id ?? null,
      }
    : inviteRow;
  return { invite: mapInvite(fresh, invitedBy), autoApproved, alreadyWaiting };
}

export const createInvite = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(createInviteInput)
  .handler(async ({ context, data }): Promise<InviteResult> => {
    const sql = await getSql();
    await ensureTable(sql);
    await requireAdmin(sql, context.userId);
    return createDeskInvite(sql, context.userId, data);
  });

export const resendInvite = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(async ({ context, data }): Promise<DeskInvite> => {
    const sql = await getSql();
    await ensureTable(sql);
    await requireAdmin(sql, context.userId);
    const rows = await sql.query<InviteRow>(
      `update desk_invites
       set status = 'pending',
           token = $2,
           expires_at = $3,
           accepted_user_id = null,
           updated_at = now()
       where id = $1 and status in ('pending', 'revoked')
       returning ${INVITE_COLS}`,
      [data.id, newInviteToken(), inviteExpiry().toISOString()],
    );
    if (!rows[0]) throw new Error("Invite not found.");
    const invitedBy = await loadInviterName(sql, rows[0].invited_by);
    return mapInvite(rows[0], invitedBy);
  });

export const revokeInvite = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(idInput)
  .handler(async ({ context, data }): Promise<{ ok: true }> => {
    const sql = await getSql();
    await ensureTable(sql);
    await requireAdmin(sql, context.userId);
    const rows = await sql.query<{ id: number }>(
      `update desk_invites
       set status = 'revoked', updated_at = now()
       where id = $1 and status = 'pending'
       returning id`,
      [data.id],
    );
    if (!rows[0]) throw new Error("Invite not found.");
    return { ok: true };
  });

/**
 * A sales rep (not an admin) sees Service for awareness only: the tickets, TLCs and PMs on accounts assigned to
 * them. Returns a test for an account's rep, or null when this person sees the full service list.
 */
export async function salesRepScope(sql: Sql, userId: string): Promise<((rep: string | null | undefined) => boolean) | null> {
  const row = (await sql.query<{ is_admin: boolean; desk_role: string | null; username: string | null; email: string | null }>(
    "select is_admin, desk_role, username, email from desk_accounts where user_id = $1",
    [userId],
  ))[0];
  if (!row || flagOn(row.is_admin) || row.desk_role !== "sales") return null;
  const user = await loadUser(sql, userId);
  const { namesMatchUser } = await import("./lookups");
  const me = { displayName: user.name, primaryEmail: row.email ?? user.email, username: row.username };
  return (rep) => !!String(rep ?? "").trim() && namesMatchUser(me, rep);
}

export { ensureTable as ensureAccessTables };
