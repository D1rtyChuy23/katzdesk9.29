// The Service Tech Roster for every Admin (Chuy, 12/3: "Yes" to Grok's ask). The roster and the Sales Reps list open to
// every approved Admin. Setting roles, equipment locks and naming the roster admin stay with the desk owner. Made-up
// accounts.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ||= "postgres://127.0.0.1:9/katzdesk-test-unused";

const R = await import("../src/lib/ops/roster.ts");
const A = await import("../src/lib/ops/access.ts");
const { canLockEquipment } = await import("../src/lib/ops/equipment-lock.ts");

const src = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

async function fresh() {
  const pg = new PGlite();
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) await pg.exec(readFileSync(new URL(f, dir), "utf8"));
  const query = async (text, params) => (await pg.query(text, params)).rows;
  const sql = Object.assign(async (strings, ...values) => query(strings.reduce((a, s, i) => `${a}$${i}${s}`), values), { query });
  await query(
    `insert into desk_accounts (user_id, username, approved, is_admin, desk_role) values
       ('u-owner', 'chuy', true, true, 'admin'),
       ('u-admin', 'zz.admin', true, true, 'admin'),
       ('u-waiting', 'zz.waiting', false, true, 'admin'),
       ('u-tech', 'zz.tech', true, false, 'service')`,
  );
  return { pg, sql };
}

test("every approved Admin can edit the roster and the reps list; nobody else can", async () => {
  const { pg, sql } = await fresh();
  try {
    assert.equal(await R.canUserEditRoster(sql, "u-owner"), true);
    assert.equal(await R.canUserEditRoster(sql, "u-admin"), true, "another Admin");
    assert.equal(await R.canUserEditRoster(sql, "u-waiting"), false, "not approved");
    assert.equal(await R.canUserEditRoster(sql, "u-tech"), false, "not an Admin");
    await R.requireRosterEditor(sql, "u-admin");
    await assert.rejects(R.requireRosterEditor(sql, "u-tech"));
  } finally {
    await pg.close();
  }
});

test("setting roles, equipment locks and naming the roster admin stay with the owner", async () => {
  const { pg, sql } = await fresh();
  try {
    assert.equal(await R.canUserOwnDesk(sql, "u-owner"), true);
    assert.equal(await R.canUserOwnDesk(sql, "u-admin"), false);
    assert.equal(await canLockEquipment(sql, "u-owner"), true);
    assert.equal(await canLockEquipment(sql, "u-admin"), false, "locks stay with the owner");
    assert.deepEqual(await A.ownerFlagsFor(sql, "u-admin"), { canEditRoster: true, canAssignRoles: false, canLockEquipment: false });
    assert.deepEqual(await A.ownerFlagsFor(sql, "u-owner"), { canEditRoster: true, canAssignRoles: true, canLockEquipment: true });
  } finally {
    await pg.close();
  }
});

test("the owner-only actions check the owner rule, not the roster one", () => {
  const roster = src("src/lib/ops/roster.ts");
  const setAdmin = roster.slice(roster.indexOf("export const setRosterAdmin"));
  assert.match(setAdmin.slice(0, 600), /requireDeskOwner\(sql, context\.userId/);
  const access = src("src/lib/ops/access.ts");
  const setRole = access.slice(access.indexOf("export const setAccountRole"));
  assert.match(setRole.slice(0, 900), /canUserOwnDesk\(sql, context\.userId\)/);
  assert.doesNotMatch(src("src/lib/ops/equipment-lock.ts"), /canUserEditRoster/);
});

test("the roster card says any Admin can edit it, and shows the roster-admin picker to the owner only", () => {
  const card = src("src/components/desk/roster-editor.tsx");
  assert.match(card, /Any Admin can add or remove names\./);
  assert.doesNotMatch(card, /Only you can add or remove names/);
  assert.match(card, /roster\.data\.isOwner &&/);
});

test("fix (Grokatron, 12/3): the Sales Reps card says any Admin can edit it, not only you", () => {
  const card = src("src/components/desk/reps-editor.tsx");
  assert.match(card, /Any Admin can add or remove names/);
  assert.doesNotMatch(card, /only you can add or remove names/i);
});
