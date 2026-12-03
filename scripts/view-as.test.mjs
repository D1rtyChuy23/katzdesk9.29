// "View as" (Chuy, 12/3: "Yes" to Grok's ask): an Admin previews the desk as Service, Sales or Admin, optionally as a
// roster tech, read-only. The server always acts as the real Admin; the preview is honored only for a real Admin.
// Made-up accounts.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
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

test("the desk check gates every server call, and For You, pings, the banner and Settings use the preview", () => {
  const access = src("src/lib/ops/access.ts");
  const mw = access.slice(access.indexOf("export const deskMiddleware"), access.indexOf("export const checkUsername"));
  assert.match(mw, /previewGate\(/);
  assert.match(mw, /withViewAs\(/);
  assert.match(access.slice(access.indexOf("export const getMyAccess")), /accessAs\(/);
  assert.match(src("src/lib/ops/for-you-api.ts"), /effectiveUserId\(context\.userId\)/);
  const notify = src("src/lib/ops/notify.ts");
  assert.match(notify.slice(notify.indexOf("export const listNotifications"), notify.indexOf("export const sendPing")), /effectiveUserId\(context\.userId\)/);
  assert.match(src("src/routes/_app.tsx"), /<ViewAsBanner/);
  assert.match(src("src/routes/_app/settings.tsx"), /<ViewAsSection/);
});
