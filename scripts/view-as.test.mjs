// "View as" (Chuy, 12/3: "Yes" to Grok's ask): an Admin previews the desk as Service, Sales or Admin, optionally as a
// roster tech, read-only. The server always acts as the real Admin; the preview is honored only for a real Admin.
// Made-up accounts.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
const await_fs = { readdirSync, statSync };
import { register } from "node:module";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ||= "postgres://127.0.0.1:9/katzdesk-test-unused";

const V = await import("../src/lib/view-as.ts");
const VS = await import("../src/lib/view-as.server.ts");
const R = await import("../src/lib/ops/roster.ts");
const { forYouFor } = await import("../src/lib/ops/for-you-api.ts");

const src = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const cookie = (v) => V.serializeViewAs(v);

async function fresh() {
  const pg = new PGlite();
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) await pg.exec(readFileSync(new URL(f, dir), "utf8"));
  const query = async (text, params) => (await pg.query(text, params)).rows;
  const sql = Object.assign(async (strings, ...values) => query(strings.reduce((a, s, i) => `${a}$${i}${s}`), values), { query });
  await query(
    `insert into desk_accounts (user_id, username, approved, is_admin, desk_role) values
       ('u-admin', 'zz.admin', true, true, 'admin'),
       ('u-waiting', 'zz.waiting', false, true, 'admin'),
       ('u-ryan', 'zz.ryan', true, false, 'service'),
       ('u-sally', 'zz.sally', true, false, 'sales')`,
  );
  await R.addTechFor(sql, { name: "Zz Linked Tech" });
  await R.addTechFor(sql, { name: "Zz Unlinked Tech" });
  await query("update desk_techs set user_id = 'u-ryan' where name = 'Zz Linked Tech'");
  return { pg, sql, query };
}

test("the preview cookie reads back only a known role and a short tech name", () => {
  assert.deepEqual(V.parseViewAs(cookie({ role: "service", tech: "  Zz Linked Tech " })), { role: "service", tech: "Zz Linked Tech" });
  assert.deepEqual(V.parseViewAs(cookie({ role: "sales", tech: null })), { role: "sales", tech: null });
  assert.equal(V.parseViewAs(cookie({ role: "owner", tech: null })), null, "no such role");
  assert.equal(V.parseViewAs("not json"), null);
  assert.equal(V.parseViewAs(""), null);
  assert.equal(V.parseViewAs(undefined), null);
  assert.equal(V.parseViewAs(cookie({ role: "service", tech: "x".repeat(200) }))?.tech, null, "a name that long isn't a tech");
  assert.equal(V.viewAsLabel({ role: "service", tech: "Zz Linked Tech" }), "Service · Zz Linked Tech");
  assert.equal(V.viewAsLabel({ role: "admin", tech: null }), "Admin");
});

test("while previewing, reads go through and every save is refused", () => {
  const p = { role: "service", tech: "Zz Linked Tech" };
  assert.equal(V.previewGate(null, "POST", "markNotificationRead"), null, "not previewing");
  assert.equal(V.previewGate(p, "GET", "getForYou"), null);
  assert.equal(V.previewGate(p, "POST", "getInvoice"), null, "a POST read");
  assert.equal(V.previewGate(p, "POST", "listParts"), null);
  assert.equal(V.previewGate(p, "POST", "previewCorrigoImport"), null);
  assert.equal(V.previewGate(p, "POST", "markNotificationRead"), "Previewing as Service · Zz Linked Tech. Exit to make changes.");
  for (const name of ["updateInstall", "assignStockFor", "requestStockAssign", "sendPing", "setTechAccount", "getter", "listing", ""]) {
    assert.ok(V.previewGate(p, "POST", name), `${name} is refused`);
  }
});

test("only a real, approved Admin's preview counts", async () => {
  const { pg, sql } = await fresh();
  try {
    const p = await VS.previewFromCookie(sql, "u-admin", cookie({ role: "service", tech: "zz linked tech" }));
    assert.deepEqual(p, { viewAs: { role: "service", tech: "Zz Linked Tech" }, tech: { name: "Zz Linked Tech", userId: "u-ryan" }, realUsername: "zz.admin" });
    assert.equal(await VS.previewFromCookie(sql, "u-ryan", cookie({ role: "admin", tech: null })), null, "a Service sign-in can't preview");
    assert.equal(await VS.previewFromCookie(sql, "u-waiting", cookie({ role: "service", tech: null })), null, "not approved");
    assert.equal(await VS.previewFromCookie(sql, "u-admin", "garbage"), null);
    const unknown = await VS.previewFromCookie(sql, "u-admin", cookie({ role: "service", tech: "Nobody Here" }));
    assert.deepEqual(unknown.tech, null, "a name not on the roster is no tech");
    const unlinked = await VS.previewFromCookie(sql, "u-admin", cookie({ role: "service", tech: "Zz Unlinked Tech" }));
    assert.deepEqual(unlinked.tech, { name: "Zz Unlinked Tech", userId: null });
  } finally {
    await pg.close();
  }
});

test("the previewed access: the role's screens, none of the owner's powers, and who is really looking", () => {
  const real = {
    userId: "u-admin", username: "zz.admin", email: null, approved: true, isAdmin: true, canAddCustomers: true,
    canEditRoster: true, canAssignRoles: true, canLockEquipment: true, role: "admin", usernameChosen: true, needsUsername: false, denied: false,
  };
  const service = V.accessAs(real, { viewAs: { role: "service", tech: "Zz Linked Tech" }, tech: { name: "Zz Linked Tech", userId: "u-ryan" }, realUsername: "zz.admin" }, { canAddCustomers: false });
  assert.equal(service.isAdmin, false);
  assert.equal(service.role, "service");
  assert.deepEqual([service.canAddCustomers, service.canEditRoster, service.canAssignRoles, service.canLockEquipment], [false, false, false, false]);
  assert.deepEqual(service.viewAs, { role: "service", tech: "Zz Linked Tech", techLinked: true, realUsername: "zz.admin", label: "Service · Zz Linked Tech" });
  const admin = V.accessAs(real, { viewAs: { role: "admin", tech: null }, tech: null, realUsername: "zz.admin" }, null);
  assert.deepEqual([admin.isAdmin, admin.canEditRoster, admin.canAssignRoles, admin.canLockEquipment], [true, true, false, false], "an Admin, not the owner");
});

test("For You and pings read as the previewed tech's sign-in; a role alone reads as nobody", async () => {
  const { pg, sql, query } = await fresh();
  try {
    await query("insert into service_jobs (kind, call_id, customer, status, technician) values ('service', 'C9001', 'ZZ Cafe', 'Scheduled', 'Zz Linked Tech')");
    const linked = await VS.previewFromCookie(sql, "u-admin", cookie({ role: "service", tech: "Zz Linked Tech" }));
    const mine = await VS.withViewAs(linked, () => forYouFor(sql, VS.effectiveUserId("u-admin")));
    assert.equal(mine.tech, "Zz Linked Tech");
    assert.equal(mine.items.length, 1);
    const roleOnly = await VS.previewFromCookie(sql, "u-admin", cookie({ role: "service", tech: null }));
    const none = await VS.withViewAs(roleOnly, () => forYouFor(sql, VS.effectiveUserId("u-admin")));
    assert.equal(none.tech, null, "sign-in isn't linked yet");
    assert.equal(VS.effectiveUserId("u-admin"), "u-admin", "outside a preview, the real sign-in");
  } finally {
    await pg.close();
  }
});

test("the desk check runs inside the preview, and For You, pings, the banner and Settings use it", () => {
  const access = src("src/lib/ops/access.ts");
  const mw = access.slice(access.indexOf("export const deskMiddleware"), access.indexOf("export const checkUsername"));
  // The gate itself sits in authMiddleware (test 7); the desk check takes its preview from there.
  assert.match(mw, /context as \{ preview\?: Previewed \| null \}\)\.preview/);
  assert.match(mw, /withViewAs\(/);
  assert.match(access.slice(access.indexOf("export const getMyAccess")), /accessAs\(/);
  assert.match(src("src/lib/ops/for-you-api.ts"), /effectiveUserId\(context\.userId\)/);
  const notify = src("src/lib/ops/notify.ts");
  assert.match(notify.slice(notify.indexOf("export const listNotifications"), notify.indexOf("export const sendPing")), /effectiveUserId\(context\.userId\)/);
  assert.match(src("src/routes/_app.tsx"), /<ViewAsBanner/);
  assert.match(src("src/routes/_app/settings.tsx"), /<ViewAsSection/);
});

test("fix: the gate sits in the sign-in check, so every signed-in call is covered, account admin too", () => {
  const auth = src("src/lib/auth/middleware.ts");
  assert.match(auth, /previewGate\(/, "authMiddleware gates");
  assert.match(auth, /previewForRequest\(/);
  // Every POST server function goes through the sign-in check (which gates), or runs signed out.
  const { readdirSync, statSync } = await_fs;
  const SIGNED_OUT = new Set(["peekPasswordReset", "resetPasswordWithToken", "checkUsername", "passwordSignIn"]);
  const files = [];
  const walk = (dir) => {
    for (const n of readdirSync(dir)) {
      const p = `${dir}/${n}`;
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts")) files.push(p);
    }
  };
  walk(new URL("../src/lib", import.meta.url).pathname);
  const loose = [];
  for (const f of files) {
    const s = readFileSync(f, "utf8");
    for (const m of s.matchAll(/export const (\w+) = createServerFn\(\{ method: "POST" \}\)([\s\S]{0,200})/g)) {
      const mw = /\.middleware\(\[([^\]]*)\]\)/.exec(m[2].split(".handler")[0])?.[1] ?? "";
      if (!/\b(authMiddleware|deskMiddleware)\b/.test(mw) && !SIGNED_OUT.has(m[1])) loose.push(m[1]);
    }
  }
  assert.deepEqual(loose, [], "a POST server function outside the sign-in check");
});

test("fix: screens that load through a POST read still load while previewing; other saves stay refused", () => {
  const p = { role: "service", tech: null };
  for (const name of ["coreHoleForModels", "driveTable", "driveLine", "historyForNames", "possibleDuplicates"]) {
    assert.equal(V.previewGate(p, "POST", name), null, name);
  }
  for (const name of ["resolveComment", "resolveSpecHandEntry", "resolveImportDuplicates", "setDupeDismissed", "downloadExport"]) {
    assert.ok(V.previewGate(p, "POST", name), `${name} is refused`);
  }
});

test("fix: a tech name with a % reads back from the cookie as the server decodes it", () => {
  const raw = V.serializeViewAs({ role: "service", tech: "Zz 50% Tech" });
  assert.deepEqual(V.parseViewAs(decodeURIComponent(raw)), { role: "service", tech: "Zz 50% Tech" }, "decoded once by the server");
  assert.deepEqual(V.parseViewAs(raw), { role: "service", tech: "Zz 50% Tech" }, "or not decoded");
});

test("fix: Settings says some server-decided buttons may still show", () => {
  assert.match(src("src/components/desk/view-as.tsx"), /Some edit buttons the server decides may still show; saving is refused either way\./);
});

test("fix (Grokatron, 12/3): an Admin by role, without the old is_admin flag, gets View as in Settings and on the server", async () => {
  // Settings shows the section to anyone the desk treats as an Admin (isDeskAdmin), and to anyone already previewing.
  assert.equal(V.showViewAs({ isAdmin: false, role: "admin", viewAs: null }), true, "Admin by role");
  assert.equal(V.showViewAs({ isAdmin: true, role: "service", viewAs: null }), true, "Admin by the old flag");
  assert.equal(V.showViewAs({ isAdmin: false, role: "service", viewAs: null }), false, "Service");
  assert.equal(V.showViewAs({ isAdmin: false, role: "sales", viewAs: null }), false, "Sales");
  assert.equal(V.showViewAs({ isAdmin: false, role: "service", viewAs: { role: "service" } }), true, "while previewing, to switch or exit");
  assert.equal(V.showViewAs(undefined), false, "not loaded yet");
  assert.match(src("src/components/desk/view-as.tsx"), /showViewAs\(me\.data\)/);
  // The server takes that Admin's preview too.
  const { pg, sql, query } = await fresh();
  await query("insert into desk_accounts (user_id, username, approved, is_admin, desk_role) values ('u-role-admin', 'zz.roleadmin', true, false, 'admin')");
  const p = await VS.previewFromCookie(sql, "u-role-admin", cookie({ role: "service", tech: "Zz Linked Tech" }));
  assert.equal(p?.viewAs.role, "service");
  assert.equal(p?.tech?.userId, "u-ryan");
  await pg.close();
});
