// M5 (Chuy approved 12/3): several saves as one step. The database client's `transaction` keeps them all or none,
// names who did it once, and runs a step inside a step inline. Made-up data.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ||= "postgres://127.0.0.1:9/katzdesk-test-unused";

const { machinesDb } = await import("./machines-test-db.mjs");
const { oneStep, poolBegin, makeSql } = await import("../src/lib/db.ts");

const count = async (q, table) => (await q(`select count(*)::int as n from ${table}`))[0].n;
const unit = (tx, serial) =>
  tx.query("insert into account_equipment (customer, catalog_model, equipment_name, serial) values ('ZZ Lopez Cafe', 'Bunn ITCB-DV', 'Bunn ITCB-DV', $1) returning id", [serial]);

test("a step that throws keeps none of its saves", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const before = await count(q, "assets");
    await assert.rejects(
      sql.transaction(async (tx) => {
        await tx.query("insert into assets (kind, model, serial, qty, site, status) values ('equip', 'Bunn ITCB-DV', 'ZZ-TX-1', 1, 'barn-back', 'ready')");
        throw new Error("zz stop");
      }),
      /zz stop/,
    );
    assert.equal(await count(q, "assets"), before);
  } finally {
    await close();
  }
});

test("a step names who did it once, for every save in it", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const [{ id }] = await sql.transaction((tx) => unit(tx, "ZZ-TX-2"), { actor: "boss.zz", action: "assign" });
    const [h] = await q("select actor, action from equipment_history where unit_id = $1 order by id limit 1", [id]);
    assert.deepEqual(h, { actor: "boss.zz", action: "assign" });
  } finally {
    await close();
  }
});

test("tx.as inside a step sets its statement and then the step's own", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const [{ id }] = await unit(sql, "ZZ-TX-3");
    await sql.transaction(
      async (tx) => {
        await tx.as("tech.zz", "move").query("update account_equipment set equipment_name = 'Zz one' where id = $1", [id]);
        await tx.query("update account_equipment set equipment_name = 'Zz two' where id = $1", [id]);
      },
      { actor: "boss.zz", action: "update" },
    );
    const rows = await q("select actor from equipment_history where unit_id = $1 and field = 'equipment_name' and new_value in ('Zz one', 'Zz two') order by id", [id]);
    assert.deepEqual(
      rows.map((r) => r.actor),
      ["tech.zz", "boss.zz"],
    );
  } finally {
    await close();
  }
});

test("a step inside a step runs inline", async () => {
  const { sql, q, close } = await machinesDb();
  try {
    const before = await count(q, "account_equipment");
    assert.equal(await sql.transaction((tx) => tx.transaction(async () => 7)), 7);
    await assert.rejects(
      sql.transaction(async (tx) => {
        await unit(tx, "ZZ-TX-4");
        await tx.transaction(async () => {
          throw new Error("zz inner");
        });
      }),
      /zz inner/,
    );
    assert.equal(await count(q, "account_equipment"), before, "the inner throw undid the outer step's save");
  } finally {
    await close();
  }
});

test("oneStep runs fn(sql) on a client with no transaction", async () => {
  const calls = [];
  const sql = makeSql(async (text) => {
    calls.push(text);
    return [];
  });
  assert.equal(sql.transaction, undefined);
  assert.equal(await oneStep(sql, async (tx) => (await tx.query("select 1"), tx === sql)), true);
  assert.deepEqual(calls, ["select 1"]);
});

test("poolBegin rolls back and releases on a throw, and keeps the first error", async () => {
  const calls = [];
  let released = 0;
  let releasedWith = null;
  const client = {
    async query(text) {
      calls.push(text.split(/\s/)[0]);
      if (text === "rollback") throw new Error("zz rollback broke");
      return { rows: [] };
    },
    release(err) {
      released += 1;
      releasedWith = err ?? null;
    },
  };
  const begin = poolBegin({ connect: async () => client });
  await assert.rejects(
    begin(async (run) => {
      await run("select 1", []);
      throw new Error("zz the step's own");
    }),
    /zz the step's own/,
  );
  assert.deepEqual(calls, ["begin", "set", "set", "select", "rollback"], "the step's lock and idle limits are set first");
  assert.equal(released, 1);
  assert.ok(releasedWith instanceof Error, "a client whose rollback failed is dropped, not reused");
});
