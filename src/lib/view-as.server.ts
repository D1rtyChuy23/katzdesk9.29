import { AsyncLocalStorage } from "node:async_hooks";
import type { Sql } from "@/lib/db";
import { isAdminAccount } from "@/lib/ops/admin-role";
import { flagOn } from "@/lib/ops/flag";
import { parseViewAs, VIEW_AS_COOKIE, type Previewed } from "@/lib/view-as";

/**
 * "View as" on the server (Chuy, 12/3). The desk's sign-in check (deskMiddleware) runs each server function inside
 * the request's preview, so the reads that show "my" work (For You, pings) can show the previewed tech's. Server-only
 * (`.server.ts`). The preview never changes who the server acts as: saves are refused (previewGate), and anything a
 * read writes is written as the real Admin.
 */
type Ref = typeof globalThis & { __katzViewAs__?: AsyncLocalStorage<Previewed | null> };
const ref = globalThis as Ref;
ref.__katzViewAs__ ??= new AsyncLocalStorage<Previewed | null>();

/** No sign-in: a role preview with no linked tech reads nobody's For You and pings. */
const NOBODY = "__view-as-nobody__";

export function withViewAs<T>(p: Previewed | null, run: () => T): T {
  return ref.__katzViewAs__!.run(p, run);
}

export function currentPreview(): Previewed | null {
  return ref.__katzViewAs__!.getStore() ?? null;
}

/** Whose For You and pings a read shows: the previewed tech's sign-in, nobody for a role alone, else the real one. */
export function effectiveUserId(realUserId: string): string {
  const p = currentPreview();
  if (!p) return realUserId;
  return p.tech?.userId ?? NOBODY;
}

/** The preview a cookie asks for, when the real sign-in is an approved Admin; anyone else's cookie is ignored. */
export async function previewFromCookie(sql: Sql, userId: string, raw: string | null | undefined): Promise<Previewed | null> {
  const v = parseViewAs(raw);
  if (!v) return null;
  const [me] = await sql.query<{ username: string; approved: boolean; denied: boolean | null; is_admin: boolean; desk_role: string | null }>(
    "select username, approved, denied, is_admin, desk_role from desk_accounts where user_id = $1",
    [userId],
  );
  if (!me || !flagOn(me.approved) || flagOn(me.denied) || !isAdminAccount(me)) return null;
  let tech: Previewed["tech"] = null;
  if (v.tech) {
    const [row] = await sql
      .query<{ name: string; user_id: string | null }>(
        "select name, user_id from desk_techs where lower(name) = lower($1) and active = true order by id limit 1",
        [v.tech],
      )
      .catch(() => [] as { name: string; user_id: string | null }[]);
    tech = row ? { name: row.name, userId: row.user_id ?? null } : null;
  }
  return { viewAs: { role: v.role, tech: tech?.name ?? null }, tech, realUsername: me.username };
}

/** This request's preview, from its cookie. No cookie: no read at all. */
export async function previewForRequest(userId: string): Promise<Previewed | null> {
  const { getCookie } = await import("@tanstack/react-start/server");
  const raw = getCookie(VIEW_AS_COOKIE);
  if (!raw) return null;
  const { getSql } = await import("@/lib/db");
  return previewFromCookie(await getSql(), userId, raw);
}
