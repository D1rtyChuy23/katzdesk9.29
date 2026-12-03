// M5 (Chuy approved 12/3): every way an install becomes Installed runs the Installed step. That covers the install
// window's save, the Corrigo import, a ticket merged into an Installed install, and an approved move request for one.
// Made-up data.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ||= "postgres://127.0.0.1:9/katzdesk-test-unused";

const { machinesDb, CAFE, OTHER, MODEL } = await import("./machines-test-db.mjs");
const api = await import("../src/lib/ops/api.ts");
const { syncInstallUnits } = await import("../src/lib/ops/inspection-api.ts");
const { parseCorrigoMatrix } = await import("../src/lib/ops/corrigo.ts");
const C = await import("../src/lib/ops/corrigo-import.ts");
const M = await import("../src/lib/ops/ticket-install-merge.ts");
const P = await import("../src/lib/ops/serial-pull.ts");
const R = await import("../src/lib/ops/move-requests.ts");

const asset = async (q, serial) =>
  (
    await q(
      "insert into assets (kind, model, serial, qty, site, pallet, level, line_no, status) values ('equip', $1, $2, 1, 'barn-back', 'A', 1, 1, 'ready') returning id, machine_id",
      [MODEL, serial],
    )
  )[0];
async function install(q, f = {}) {
  const [{ id }] = await q("insert into installs (customer, equipment, wo) values ($1, $2, $3) returning id", [CAFE, MODEL, f.wo ?? null]);
  await q("insert into install_inspections (install_id, override_reason, override_by) values ($1, 'zz test', 'boss.zz')", [id]);
  return Number(id);
}
async function pulled(sql, q, serial, f = {}) {
  const a = await asset(q, serial);
  const id = await install(q, f);
  await api.assignAssetToInstallFor(sql, { assetId: a.id, installId: id }, { userId: "u_tech" });
  await syncInstallUnits(sql, id);
  return { a, id };
}
const record = async (q, id) => (await q("select status, site, sold_to from assets where id = $1", [id]))[0];
const isInstalled = async (q, id) => (await q("select complete from installs where id = $1", [id]))[0].complete;
const kinds = async (q, mid) => (await q("select kind from machine_events where machine_id = $1 order by id", [mid])).map((r) => r.kind);

test("the install window's Installed save moves the pulled record", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const { a, id } = await pulled(sql, q, "ZZ-WN-1");
    await api.updateInstallFor(sql, { id, equipStatus: "Installed" }, { userId: "u_boss" });
    assert.equal(await isInstalled(q, id), true);
    assert.deepEqual(await record(q, a.id), { status: "at-account", site: "account", sold_to: CAFE });
    assert.deepEqual((await kinds(q, a.machine_id)).slice(-2), ["pulled", "placed"]);
    const [u] = await q("select install_date from account_equipment where created_by_install = $1", [id]);
    assert.ok(u, "the install's unit is on the account");
  } finally {
    await close();
  }
});

test("a window save whose step fails leaves the install not Installed and the record pulled", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const { a, id } = await pulled(sql, q, "ZZ-WN-2");
    await q("alter table assets add constraint zz_fail check (site <> 'account') not valid");
    await assert.rejects(api.updateInstallFor(sql, { id, equipStatus: "Installed" }, { userId: "u_boss" }), /zz_fail/);
    assert.equal(await isInstalled(q, id), false);
    assert.equal((await record(q, a.id)).status, "assigned");
  } finally {
    await close();
  }
});

test("a Corrigo row that installs it moves the record; one already Installed runs nothing", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const { a, id } = await pulled(sql, q, "ZZ-CG-1", { wo: "WO-7811" });
    const { records } = parseCorrigoMatrix([["ST#", "Operational Status", "Date/Time Completed"], ["7811", "Completed", "12/02/2026"]]);
    const preview = await C.previewCorrigoRecords(sql, records);
    const out = await C.applyCorrigoRows(sql, preview.rows, "Chuy");
    assert.deepEqual(out.refused ?? [], []);
    assert.equal(await isInstalled(q, id), true);
    assert.equal((await record(q, a.id)).status, "at-account");
    const events = (await kinds(q, a.machine_id)).length;
    await C.applyCorrigoRows(sql, (await C.previewCorrigoRecords(sql, records)).rows, "Chuy");
    assert.equal((await kinds(q, a.machine_id)).length, events, "a row on an Installed install moves nothing again");
  } finally {
    await close();
  }
});

test("a Corrigo row whose step fails goes on refused and writes nothing for that row", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const { a, id } = await pulled(sql, q, "ZZ-CG-2", { wo: "WO-7812" });
    await q("alter table assets add constraint zz_fail check (site <> 'account') not valid");
    const { records } = parseCorrigoMatrix([["ST#", "Operational Status", "Date/Time Completed"], ["7812", "Completed", "12/02/2026"]]);
    const out = await C.applyCorrigoRows(sql, (await C.previewCorrigoRecords(sql, records)).rows, "Chuy");
    assert.match(out.refused?.[0]?.reason ?? "", /couldn't move/);
    assert.equal(await isInstalled(q, id), false);
    assert.equal((await record(q, a.id)).status, "assigned");
  } finally {
    await close();
  }
});

test("an approved move request for an Installed install brings the record along", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    await q("insert into account_equipment (customer, catalog_model, equipment_name, serial, serial_key) values ($1, $2, $2, 'ZZ-MR-1', katz_serial_key('ZZ-MR-1'))", [OTHER, MODEL]);
    const { a, id } = await pulled(sql, q, "ZZ-MR-1");
    await q("update installs set complete = true, equip_status = 'Installed' where id = $1", [id]);
    assert.equal((await record(q, a.id)).status, "assigned", "waiting on the move");
    await P.pullSerial(sql, "u_tech", { serial: "ZZ-MR-1", installId: id, machineIndex: 0, moveFrom: OTHER });
    const [ask] = await q("select id from equipment_move_requests where decided_at is null");
    await R.decideMoveRequest(sql, "u_boss", ask.id, true);
    assert.deepEqual(await record(q, a.id), { status: "at-account", site: "account", sold_to: CAFE });
  } finally {
    await close();
  }
});

test("a save that marks Installed and takes a unit off ends Installed, as it did, with the record placed", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const a = await asset(q, "ZZ-RM-1");
    const [{ id: raw }] = await q("insert into installs (customer, equipment, equip_status) values ($1, 'Bunn ITCB-DV, Test grinder', 'Ready') returning id", [CAFE]);
    const id = Number(raw);
    await q("insert into install_inspections (install_id, override_reason, override_by) values ($1, 'zz test', 'boss.zz')", [id]);
    await api.assignAssetToInstallFor(sql, { assetId: a.id, installId: id }, { userId: "u_tech" });
    await syncInstallUnits(sql, id);
    await api.updateInstallFor(sql, { id, equipStatus: "Installed", machines: [{ equipment: MODEL, serial: "ZZ-RM-1", powerVoltage: "" }] }, { userId: "u_boss" });
    assert.deepEqual((await q("select complete, equip_status from installs where id = $1", [id]))[0], { complete: true, equip_status: "Installed" });
    assert.equal((await record(q, a.id)).status, "at-account");
  } finally {
    await close();
  }
});

test("a ticket merged into an Installed install sends its pulled record through", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const a = await asset(q, "ZZ-TM-1");
    const id = await install(q, { wo: "WO-7901" });
    // The install lists the machine (its serial typed on the row), so its unit is on the account.
    await q("update installs set serial = 'ZZ-TM-1' where id = $1", [id]);
    await syncInstallUnits(sql, id);
    await q("update installs set complete = true, equip_status = 'Installed' where id = $1", [id]);
    const [{ id: job }] = await q(
      "insert into service_jobs (kind, call_id, customer, wo, status, received) values ('service', 'C7901', $1, 'WO-7901', 'Open', current_date) returning id",
      [CAFE],
    );
    await api.assignAssetToServiceFor(sql, { assetId: a.id, customer: CAFE, jobId: Number(job) }, { userId: "u_tech" });
    const p = await M.previewTicketInstallMergeFor(sql, "u_boss", { jobId: Number(job), installId: id });
    assert.equal(p.refusal, null, p.refusal ?? "");
    await M.mergeTicketIntoInstallFor(sql, "u_boss", { jobId: Number(job), installId: id, stamps: p.stamps });
    assert.deepEqual(await record(q, a.id), { status: "at-account", site: "account", sold_to: CAFE });
  } finally {
    await close();
  }
});

test("fix: a Corrigo row that installs it on another account moves its units first, then places the record there", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const { a, id } = await pulled(sql, q, "ZZ-CM-1", { wo: "WO-7813" });
    const { records } = parseCorrigoMatrix([["ST#", "Operational Status", "Date/Time Completed"], ["7813", "Completed", "12/02/2026"]]);
    const preview = await C.previewCorrigoRecords(sql, records);
    preview.rows[0].customer = OTHER;
    const out = await C.applyCorrigoRows(sql, preview.rows, "Chuy");
    assert.deepEqual(out.refused ?? [], []);
    assert.deepEqual(await q("select customer from account_equipment where serial = 'ZZ-CM-1'"), [{ customer: OTHER }], "one unit, moved");
    assert.deepEqual(await record(q, a.id), { status: "at-account", site: "account", sold_to: OTHER });
  } finally {
    await close();
  }
});

test("fix: the step's own list sync keeps its history actions (no 'install' action)", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const a = await asset(q, "ZZ-HA-1");
    const id = await install(q, { wo: "WO-7814" });
    await api.assignAssetToInstallFor(sql, { assetId: a.id, installId: id }, { userId: "u_tech" });
    const { records } = parseCorrigoMatrix([["ST#", "Operational Status", "Date/Time Completed"], ["7814", "Completed", "12/02/2026"]]);
    await C.applyCorrigoRows(sql, (await C.previewCorrigoRecords(sql, records)).rows, "Chuy");
    const actions = (await q("select distinct h.action from equipment_history h join account_equipment e on e.id = h.unit_id where e.serial = 'ZZ-HA-1'")).map((r) => r.action);
    assert.ok(actions.length, "the step's sync made the unit");
    assert.ok(!actions.includes("install"), `actions: ${actions.join(", ")}`);
  } finally {
    await close();
  }
});

test("fix: a failed Installed save leaves no '→ Installed' activity line", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const { id } = await pulled(sql, q, "ZZ-AL-1");
    await q("alter table assets add constraint zz_fail check (site <> 'account') not valid");
    await assert.rejects(api.updateInstallFor(sql, { id, equipStatus: "Installed" }, { userId: "u_boss" }), /zz_fail/);
    assert.deepEqual(await q("select detail from activity where entity_type = 'install' and entity_id = $1 and detail like '%→ Installed%'", [id]), []);
  } finally {
    await close();
  }
});

test("fix: an Installed save logs its status change once the step is done", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const { id } = await pulled(sql, q, "ZZ-AL-2");
    await api.updateInstallFor(sql, { id, equipStatus: "Installed" }, { userId: "u_boss" });
    assert.equal((await q("select count(*)::int as n from activity where entity_type = 'install' and entity_id = $1 and detail like '%→ Installed%'", [id]))[0].n, 1);
  } finally {
    await close();
  }
});

test("fix: a placement failure doesn't undo an approved move; the record stays pulled", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    await q("insert into account_equipment (customer, catalog_model, equipment_name, serial, serial_key) values ($1, $2, $2, 'ZZ-MF-1', katz_serial_key('ZZ-MF-1'))", [OTHER, MODEL]);
    const { a, id } = await pulled(sql, q, "ZZ-MF-1");
    await q("update installs set complete = true, equip_status = 'Installed' where id = $1", [id]);
    await P.pullSerial(sql, "u_tech", { serial: "ZZ-MF-1", installId: id, machineIndex: 0, moveFrom: OTHER });
    const [ask] = await q("select id from equipment_move_requests where decided_at is null");
    await q("alter table assets add constraint zz_fail check (site <> 'account') not valid");
    await R.decideMoveRequest(sql, "u_boss", ask.id, true);
    assert.ok((await q("select decided_at from equipment_move_requests where id = $1", [ask.id]))[0].decided_at);
    assert.equal((await record(q, a.id)).status, "assigned");
  } finally {
    await close();
  }
});

test("fix: a placement failure doesn't fail a done ticket merge", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const a = await asset(q, "ZZ-TF-1");
    const id = await install(q, { wo: "WO-7902" });
    await q("update installs set serial = 'ZZ-TF-1' where id = $1", [id]);
    await syncInstallUnits(sql, id);
    await q("update installs set complete = true, equip_status = 'Installed' where id = $1", [id]);
    const [{ id: job }] = await q(
      "insert into service_jobs (kind, call_id, customer, wo, status, received) values ('service', 'C7902', $1, 'WO-7902', 'Open', current_date) returning id",
      [CAFE],
    );
    await api.assignAssetToServiceFor(sql, { assetId: a.id, customer: CAFE, jobId: Number(job) }, { userId: "u_tech" });
    const p = await M.previewTicketInstallMergeFor(sql, "u_boss", { jobId: Number(job), installId: id });
    await q("alter table assets add constraint zz_fail check (site <> 'account') not valid");
    await M.mergeTicketIntoInstallFor(sql, "u_boss", { jobId: Number(job), installId: id, stamps: p.stamps });
    assert.equal((await record(q, a.id)).status, "assigned");
  } finally {
    await close();
  }
});
