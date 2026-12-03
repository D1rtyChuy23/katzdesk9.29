// "For You" and assignment pings (Chuy, 12/3): a tech's open work on the home page, and a ping when they are put on or
// taken off work or it moves to another day. Only a tech linked to a sign-in on the roster; never the person who made
// the change; nothing for closed work. Made-up accounts and tickets.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ??= "postgres://127.0.0.1:9/unused";

const pings = await import("../src/lib/ops/assign-pings.ts");
const fy = await import("../src/lib/ops/for-you.ts");
const { loadTechs, setTechAccountFor } = await import("../src/lib/ops/roster.ts");
const { openTicketFor, updateJobFor, moveBoardBlockFor } = await import("../src/lib/ops/api.ts");
const { forYouFor } = await import("../src/lib/ops/for-you-api.ts");
const { pingAssignment } = await import("../src/lib/ops/assign-pings-server.ts");

const dir = new URL("../migrations/", import.meta.url);

async function fresh() {
  const pg = new PGlite();
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) await pg.exec(readFileSync(new URL(name, dir), "utf8"));
  const query = async (text, params) => (await pg.query(text, params)).rows;
  const sql = Object.assign(async (strings, ...values) => query(strings.reduce((a, s, i) => `${a}$${i}${s}`), values), { query });
  await sql.query(
    `insert into desk_accounts (user_id, username, approved, is_admin, desk_role) values
       ('u-owner', 'chuy', true, true, 'admin'), ('u-oliver', 'oliver', true, false, 'service'),
       ('u-jesus', 'jgarcia', true, false, 'service'), ('u-new', 'pending', false, false, null)`,
  );
  await sql.query("insert into directory_customers (name) values ('Test Cafe'), ('Test Diner')");
  await loadTechs(sql); // the roster, with Oliver Garcia and Jesus Garcia
  const id = (name) => sql.query("select id from desk_techs where name = $1", [name]).then((r) => r[0].id);
  await setTechAccountFor(sql, { id: await id("Oliver Garcia"), userId: "u-oliver" });
  const inbox = (user) => sql.query("select body, entity_type, entity_id, from_user_id from desk_notifications where user_id = $1 order by id", [user]);
  return { sql, id, inbox };
}

test("what changed for whom: on, off, moved; the same tech spelled another way is no change", () => {
  const c = pings.assignmentChanges;
  assert.deepEqual(c(null, { technician: "Oliver Garcia", date: null }), [{ tech: "Oliver Garcia", why: "assigned" }]);
  assert.deepEqual(c(null, { technician: null, date: "2026-12-04" }), []);
  assert.deepEqual(
    c({ technician: "Oliver Garcia", date: "2026-12-04" }, { technician: "Jesus Garcia", date: "2026-12-04" }),
    [{ tech: "Jesus Garcia", why: "assigned" }, { tech: "Oliver Garcia", why: "removed" }],
  );
  assert.deepEqual(c({ technician: "Oliver Garcia", date: "2026-12-04" }, { technician: "oliver garcia", date: "2026-12-05" }), [{ tech: "Oliver Garcia", why: "moved" }]);
  assert.deepEqual(c({ technician: "Oliver Garcia", date: "2026-12-04", time: "09:00" }, { technician: "Oliver Garcia", date: "2026-12-04", time: "13:30" }), [{ tech: "Oliver Garcia", why: "moved" }]);
  assert.deepEqual(c({ technician: "Oliver Garcia", date: "2026-12-04" }, { technician: "Oliver Garcia", date: null }), [], "a day taken away is not a move");
  assert.deepEqual(c({ technician: "Oliver Garcia", technician2: "Jesus Garcia", date: null }, { technician: "Jesus Garcia", technician2: "Oliver Garcia", date: null }), [], "swapping primary and second");
  assert.deepEqual(c({ technician: "Oliver Garcia", date: new Date("2026-12-04T00:00:00Z") }, { technician: "Oliver Garcia", date: "2026-12-04" }), [], "a Date and its day are the same day");
});

test("what the ping says", () => {
  assert.equal(pings.whenLabel("2026-12-04", "09:00"), "Fri, Dec 4, 9a");
  assert.equal(pings.whenLabel("2026-12-04", null), "Fri, Dec 4");
  assert.equal(pings.whenLabel(null), "");
  assert.equal(pings.workLabel("service", { id: 7, callId: "SC-202612-004" }), "Service call SC-202612-004");
  assert.equal(pings.workLabel("tlc", { id: 7, wo: "WO-1000", callId: "SC-1" }), "TLC WO-1000");
  assert.equal(pings.workLabel("pm", { id: 12 }), "PM #12");
  assert.equal(pings.workLabel("install", { id: 3 }), "Install");
  const at = (why) => pings.assignmentPingText({ tech: "Oliver Garcia", why }, "PM #12", "Test Cafe", "Thu, Dec 4, 9a");
  assert.equal(at("assigned"), "You're on PM #12 for Test Cafe, Thu, Dec 4, 9a.");
  assert.equal(at("removed"), "You're off PM #12 for Test Cafe.");
  assert.equal(at("moved"), "PM #12 for Test Cafe moved to Thu, Dec 4, 9a.");
  assert.equal(pings.assignmentPingText({ tech: "x", why: "assigned" }, "Install", "Test Cafe", ""), "You're on Install for Test Cafe (no day set yet).");
});

test("For You groups: overdue, today, next 7 days, no day set, later", () => {
  const item = (id, date, time = null) => ({ kind: "service", id, label: `Service call #${id}`, customer: "Test Cafe", detail: null, status: "Open", date, time, partner: null, preInspection: null, urgent: false });
  const today = "2026-12-03";
  const items = [item(1, "2026-12-01"), item(2, "2026-12-03", "13:00"), item(3, "2026-12-03", "08:00"), item(4, "2026-12-10"), item(5, "2026-12-11"), item(6, null)];
  assert.deepEqual(
    fy.groupForYou(items, today).map((g) => [g.key, g.items.map((i) => i.id)]),
    [["overdue", [1]], ["today", [3, 2]], ["week", [4]], ["unscheduled", [6]], ["later", [5]]],
  );
  assert.equal(fy.forYouSummary(items, today), "1 overdue · 2 today · 1 in the next 7 days");
  assert.equal(fy.forYouSummary([item(9, "2027-01-01")], today), "1 open, none due this week");
  assert.equal(fy.forYouSummary([], today), "Nothing open for you");
});

test("a ticket save pings the linked tech: on, moved, off; never the person saving; nobody for a tech with no sign-in", async () => {
  const { sql, inbox } = await fresh();
  const t = await openTicketFor(sql, { kind: "service", customer: "Test Cafe", received: "2026-12-01", technician: null });
  await updateJobFor(sql, { id: t.id, technician: "Oliver Garcia", scheduled: "2026-12-04" }, "u-owner");
  await updateJobFor(sql, { id: t.id, scheduled: "2026-12-05" }, "u-owner");
  await updateJobFor(sql, { id: t.id, issue: "Leak" }, "u-owner"); // nothing about the assignment changed
  await updateJobFor(sql, { id: t.id, technician: "Jesus Garcia" }, "u-owner");
  const got = await inbox("u-oliver");
  assert.deepEqual(got.map((n) => n.body), [
    `You're on Service call ${t.callId} for Test Cafe, Fri, Dec 4.`,
    `Service call ${t.callId} for Test Cafe moved to Sat, Dec 5.`,
    `You're off Service call ${t.callId} for Test Cafe.`,
  ]);
  assert.deepEqual([got[0].entity_type, got[0].entity_id, got[0].from_user_id], ["service", t.id, "u-owner"]);
  assert.deepEqual(await inbox("u-jesus"), [], "Jesus Garcia has no sign-in linked: no name guess");
  // Oliver putting himself on gets no ping of his own.
  await updateJobFor(sql, { id: t.id, technician: "Oliver Garcia" }, "u-oliver");
  assert.equal((await inbox("u-oliver")).length, 3);
  // Closed work: nothing.
  await updateJobFor(sql, { id: t.id, technician: "Jesus Garcia", status: "Completed" }, "u-owner");
  assert.equal((await inbox("u-oliver")).length, 3);
});

test("the day board and a new ticket ping too; a link moves with the sign-in and an unapproved sign-in is refused", async () => {
  const { sql, id, inbox } = await fresh();
  const t = await openTicketFor(sql, { kind: "tlc", customer: "Test Diner", received: "2026-12-01", technician: "Oliver Garcia" });
  assert.equal((await inbox("u-oliver")).length, 0, "openTicketFor alone does not ping: createJob sends it (who opened it)");
  await moveBoardBlockFor(sql, { type: "tlc", id: t.id, date: "2026-12-04", time: "9:00", technician: "Oliver Garcia" }, { userId: "u-owner" });
  assert.deepEqual((await inbox("u-oliver")).map((n) => n.body), [`TLC ${t.callId} for Test Diner moved to Fri, Dec 4, 9a.`]);
  const pm = (await sql.query("insert into pm_jobs (customer, status, projected) values ('Test Cafe', 'Pending Scheduling', '2026-12-08') returning id"))[0].id;
  await moveBoardBlockFor(sql, { type: "pm", id: pm, date: "2026-12-09", time: null, technician: "Oliver Garcia" }, { userId: "u-owner" });
  assert.equal((await inbox("u-oliver")).at(-1).body, `You're on PM #${pm} for Test Cafe, Wed, Dec 9.`);
  // The same sign-in on another tech: it comes off the first.
  await setTechAccountFor(sql, { id: await id("Jesus Garcia"), userId: "u-oliver" });
  const linked = (await loadTechs(sql)).filter((x) => x.userId).map((x) => x.name);
  assert.deepEqual(linked, ["Jesus Garcia"]);
  await assert.rejects(setTechAccountFor(sql, { id: await id("Lance Oden"), userId: "u-new" }), /not an approved Desk account/);
  // A failure inside never stops the save: a broken handle just sends nothing.
  assert.equal(await pingAssignment({ query: async () => { throw new Error("down"); } }, { fromUserId: "u-owner", kind: "pm", id: 1, customer: "x", before: null, after: { technician: "Oliver Garcia", date: null } }), 0);
});

test("For You: the linked tech's open tickets, PMs and installs; nothing for a sign-in with no tech", async () => {
  const { sql } = await fresh();
  const a = await openTicketFor(sql, { kind: "service", customer: "Test Cafe", received: "2026-12-01", technician: null });
  await updateJobFor(sql, { id: a.id, technician: "Jesus Garcia", secondaryTech: "Oliver Garcia", scheduled: "2026-12-02", issue: "No hot water", urgency: "Urgent" }, "u-owner");
  const b = await openTicketFor(sql, { kind: "service", customer: "Test Diner", received: "2026-12-01", technician: null });
  await updateJobFor(sql, { id: b.id, technician: "Oliver Garcia", status: "Completed" }, "u-owner"); // closed: left out
  await sql.query("insert into pm_jobs (customer, status, projected, technician) values ('Test Diner', 'Scheduled', '2026-12-03', 'Oliver Garcia')");
  await sql.query("insert into installs (customer, equipment, technician, install_date, equip_status) values ('Test Cafe', 'Bunn TB3', 'Oliver Garcia', '2026-12-08', 'Ready')");
  const mine = await forYouFor(sql, "u-oliver", "2026-12-03");
  assert.equal(mine.tech, "Oliver Garcia");
  assert.deepEqual(
    mine.items.map((i) => [i.kind, i.customer, i.date, i.partner, i.preInspection, i.urgent]).sort(),
    [
      ["install", "Test Cafe", "2026-12-08", null, "Not started", false],
      ["pm", "Test Diner", "2026-12-03", null, null, false],
      ["service", "Test Cafe", "2026-12-02", "Jesus Garcia", null, true],
    ],
  );
  assert.ok(mine.unread >= 1, "the assignment ping is unread");
  assert.deepEqual(fy.groupForYou(mine.items, mine.today).map((g) => g.key), ["overdue", "today", "week"]);
  const none = await forYouFor(sql, "u-jesus", "2026-12-03");
  assert.deepEqual([none.tech, none.items], [null, []]);
});

test("review fixes: an unapproved tech doesn't keep the other's ping from going; one tech per sign-in; nothing for a duplicate", async () => {
  const { sql, id, inbox } = await fresh();
  await setTechAccountFor(sql, { id: await id("Jesus Garcia"), userId: "u-jesus" });
  await sql.query("update desk_accounts set approved = false where user_id = 'u-jesus'"); // his link stays on the roster
  const t = await openTicketFor(sql, { kind: "service", customer: "Test Cafe", received: "2026-12-01", technician: null });
  await updateJobFor(sql, { id: t.id, technician: "Oliver Garcia" }, "u-owner");
  await updateJobFor(sql, { id: t.id, technician: "Jesus Garcia" }, "u-owner");
  assert.deepEqual((await inbox("u-oliver")).map((n) => n.body.slice(0, 11)), ["You're on S", "You're off "]);
  assert.deepEqual(await inbox("u-jesus"), []);
  // The unique index is there on a database the app made (not only through the migration).
  const idx = await sql.query("select indexname from pg_indexes where tablename = 'desk_techs' and indexname = 'desk_techs_user_uidx'");
  assert.equal(idx.length, 1);
  await assert.rejects(sql.query("update desk_techs set user_id = 'u-oliver' where name = 'Lance Oden'"), /unique|duplicate/i);
  // A ticket flagged as a duplicate: hidden from the lists, so no ping.
  const d = await openTicketFor(sql, { kind: "service", customer: "Test Cafe", received: "2026-12-01", technician: null });
  await sql.query("update service_jobs set duplicate_of = $1 where id = $2", [t.id, d.id]);
  await updateJobFor(sql, { id: d.id, technician: "Oliver Garcia" }, "u-owner");
  assert.equal((await inbox("u-oliver")).length, 2);
});

test("menu badges: each page's overdue and due-today items; nothing later or unscheduled", () => {
  const item = (kind, id, date) => ({ kind, id, label: "", customer: "", detail: null, status: null, date, time: null, partner: null, preInspection: null, urgent: false });
  const today = "2026-12-03";
  assert.deepEqual(
    fy.menuBadges([item("service", 1, "2026-12-01"), item("service", 2, today), item("tlc", 3, today), item("pm", 4, "2026-12-05"), item("install", 5, null), item("install", 6, "2026-11-30")], today),
    { "/service": 2, "/tlc": 1, "/installs": 1 },
  );
  assert.deepEqual(fy.menuBadges([], today), {});
});
