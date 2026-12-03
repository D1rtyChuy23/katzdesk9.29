/** Which database backend is active. */
export type DbSource = "neon" | "pglite";

// An empty/whitespace DATABASE_URL (an easy misconfig in deploy UIs) must mean
// "unset" — otherwise production would silently run on the PGLite fallback.
const rawDatabaseUrl =
  typeof process !== "undefined" ? process.env.DATABASE_URL : undefined;
const databaseUrl =
  rawDatabaseUrl && rawDatabaseUrl.trim() ? rawDatabaseUrl : undefined;

/**
 * Active backend: real **Neon** when `DATABASE_URL` is set (deployed / configured
 * sandbox), otherwise a local embedded **PGLite** (Postgres compiled to WASM) so
 * the app has a working database even with nothing configured — the live preview
 * included. Swap in Neon later by just setting `DATABASE_URL`; no code changes.
 */
export const dbSource: DbSource = databaseUrl ? "neon" : "pglite";

/**
 * Minimal shared SQL surface, satisfied by both Neon and PGLite. Both the
 * tagged-template and `.query()` forms resolve to an array of row objects:
 *
 *   const sql = await getSql();
 *   const rows = await sql`select * from todos where id = ${id}`; // parameterized
 *   const rows2 = await sql.query("select * from todos where id = $1", [id]);
 */
export interface Sql {
  <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]>;
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<T[]>;
  /**
   * The same client, but each statement runs in its own transaction that first records who is writing (and, for a
   * move, retire or put-back, what): the equipment history triggers read it (11/19, src/lib/ops/unit-history.ts).
   */
  as?(actor: string, action?: string | null): Sql;
  /**
   * Several statements as one step (M5, 12/3): `fn`'s saves are kept together or not at all. `who` names the person
   * and the action once for every save in it (else the signed-in person of the request). Inside, `tx.as` names its own
   * statement, and `tx.transaction` runs inline. Every save in the step must go through `tx`.
   */
  transaction?<T>(fn: (tx: Sql) => Promise<T>, who?: { actor: string; action?: string | null }): Promise<T>;
}

/**
 * Init state lives on globalThis as promises: dev HMR creates new instances of
 * this module, and two instances racing module-level state would open a second
 * pool or run two concurrent PGLite migration passes (whose duplicate
 * `_migrations` insert rejects — and would get memoized, poisoning every later
 * `getSql()`). A failed init clears its slot so the next call retries.
 */
const globalRef = globalThis as typeof globalThis & {
  __pgSqlPromise__?: Promise<Sql>;
  __pgliteInstance__?: Promise<import("@electric-sql/pglite").PGlite>;
  __pgliteFileInstance__?: Promise<import("@electric-sql/pglite").PGlite>;
  __pgliteKatz__?: Promise<import("@electric-sql/pglite").PGlite>;
  __pgliteRestored__?: Promise<import("@electric-sql/pglite").PGlite>;
  __pgliteDesk__?: Promise<import("@electric-sql/pglite").PGlite>;
  __pgliteMigrateChain__?: Promise<void>;
  /** The migration file names on disk the last time they were all applied (see applyMigrationsAddedOnDisk). */
  __pgliteDiskMigrationsSeen__?: string;
};

/**
 * Result-type parity: Postgres sends every value as text plus a type OID — the
 * JS value is the DRIVER's parsing choice, and pg and PGLite disagree (pg:
 * int8 -> string, date -> local-midnight Date; PGLite: int8 -> BigInt, which
 * JSON.stringify rejects, date -> UTC Date). Normalize both so preview and
 * production return identical, JSON-safe shapes:
 *   int8/bigint (incl. count(*)) -> number (past 2^53 loses precision — cast
 *                                   `::text` if you ever need huge integers)
 *   date                         -> 'YYYY-MM-DD' string
 *   interval                     -> Postgres interval text
 * numeric already comes back as a string on both (arbitrary precision).
 */
const OID_INT8 = 20;
const OID_DATE = 1082;
const OID_INTERVAL = 1186;
const identity = (v: string) => v;

export type Run = <T>(text: string, params: unknown[]) => Promise<T[]>;

/** Wrap a query runner in the tagged-template + `.query()` `Sql` surface. */
/** Runs one statement after setting katz.actor and katz.action for its transaction. */
export type RunAs = <T>(actor: string, action: string, text: string, params: unknown[]) => Promise<T[]>;
/** Opens one connection's transaction, runs `fn` with a runner bound to it, then commits, or rolls back and rethrows. */
export type Begin = <T>(fn: (run: Run) => Promise<T>) => Promise<T>;

const SET_WHO = "select set_config('katz.actor', $1, true), set_config('katz.action', $2, true)";
const READ_ONLY = /^\s*(select|with)\b/i;
/** The tables the equipment history watches: a write to one of them in a signed-in request names its person. */
const EQUIPMENT_TABLES = /\b(account_equipment|account_equipment_retired|install_inspection_units|installs)\b/i;
/** The signed-in person of this request, when deskMiddleware set one (src/lib/request-actor.server.ts). */
function requestActor(): string | null {
  const store = (globalThis as { __katzRequestActor__?: { getStore(): { actor: string } | undefined } }).__katzRequestActor__;
  return store?.getStore()?.actor ?? null;
}
const WRITES = /\b(insert|update|delete|merge)\b/i;

export function makeSql(given: Run, runAs?: RunAs, begin?: Begin): Sql {
  // In a signed-in request, a write to the equipment tables names its person for the history triggers.
  const run: Run = runAs
    ? <T>(text: string, params: unknown[]) => {
        const actor = requestActor();
        return actor && EQUIPMENT_TABLES.test(text) && !(READ_ONLY.test(text) && !WRITES.test(text))
          ? runAs<T>(actor, "", text, params)
          : given<T>(text, params);
      }
    : given;
  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    // Rebuild with $1, $2, … placeholders so values stay parameterized.
    let text = strings[0];
    for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
    return run<T>(text, values);
  }) as unknown as Sql;
  sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    run<T>(text, params);
  // A plain read writes nothing to record, so it skips the transaction.
  if (runAs)
    sql.as = (actor: string, action?: string | null) =>
      makeSql((text, params) => (READ_ONLY.test(text) && !WRITES.test(text) ? given(text, params) : runAs(actor, action ?? "", text, params)));
  if (begin)
    sql.transaction = <T>(fn: (tx: Sql) => Promise<T>, who?: { actor: string; action?: string | null }) =>
      begin(async (run) => {
        const actor = who?.actor ?? requestActor();
        const own = actor ? { actor, action: who?.action ?? "" } : null;
        if (own) await run(SET_WHO, [own.actor, own.action]);
        return fn(stepSql(run, own));
      });
  return sql;
}

/** The client inside a step: one connection, no transaction of its own per statement. */
function stepSql(run: Run, own: { actor: string; action: string } | null): Sql {
  const tx = makeSql(run);
  tx.as = (actor: string, action?: string | null) =>
    makeSql(async <T>(text: string, params: unknown[]) => {
      await run(SET_WHO, [actor, action ?? ""]);
      const rows = await run<T>(text, params);
      await run(SET_WHO, own ? [own.actor, own.action] : ["", ""]);
      return rows;
    });
  tx.transaction = <T>(fn: (inner: Sql) => Promise<T>) => fn(tx);
  return tx;
}

/** Runs `fn` as one step when the client can (production and PGlite can), else as today, statement by statement. */
export async function oneStep<T>(sql: Sql, fn: (tx: Sql) => Promise<T>, who?: { actor: string; action?: string | null }): Promise<T> {
  return sql.transaction ? sql.transaction(fn, who) : fn(sql);
}

type PoolClient = { query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>; release(err?: Error | boolean): void };

/** A step on a `pg` Pool: one client, begin, the step, commit; a throw rolls back (keeping the step's own error). */
export function poolBegin(pool: { connect(): Promise<PoolClient> }): Begin {
  return async <T>(fn: (run: Run) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    // A client whose rollback failed is in an unknown state: the pool drops it rather than hand it to the next request.
    let broken: Error | undefined;
    try {
      await client.query("begin");
      // A step never waits on a lock for long, and a stalled one gives its locks back (M5 review).
      await client.query("set local lock_timeout = '15s'");
      await client.query("set local idle_in_transaction_session_timeout = '30s'");
      const out = await fn(async <R>(text: string, params: unknown[]) => (await client.query(text, params)).rows as R[]);
      await client.query("commit");
      return out;
    } catch (e) {
      await client.query("rollback").catch((r: unknown) => {
        broken = r instanceof Error ? r : new Error(String(r));
      });
      throw e;
    } finally {
      client.release(broken);
    }
  };
}

/** The app's client on a PGlite database (dev, the sandbox, and the tests). */
export function pgliteSql(pg: import("@electric-sql/pglite").PGlite): Sql {
  return makeSql(
    async <T>(text: string, params: unknown[]) => (await pg.query<T>(text, params)).rows,
    async <T>(actor: string, action: string, text: string, params: unknown[]) =>
      pg.transaction(async (tx) => {
        await tx.query(SET_WHO, [actor, action]);
        return (await tx.query<T>(text, params)).rows;
      }),
    <T>(fn: (run: Run) => Promise<T>) => pg.transaction((tx) => fn(async <R>(text: string, params: unknown[]) => (await tx.query<R>(text, params)).rows)),
  );
}

function createNeonSql(): Promise<Sql> {
  globalRef.__pgSqlPromise__ ??= (async () => {
    // Regular Postgres driver: node-postgres (`pg`) — works directly with Neon's
    // pooled endpoint. One pool per process; warm serverless instances reuse it.
    const { Pool, types } = await import("pg");
    types.setTypeParser(OID_INT8, Number);
    types.setTypeParser(OID_DATE, identity);
    types.setTypeParser(OID_INTERVAL, identity);
    const pool = new Pool({ connectionString: databaseUrl });
    return makeSql(
      async <T>(text: string, params: unknown[]) => {
        const res = await pool.query(text, params);
        return res.rows as T[];
      },
      async <T>(actor: string, action: string, text: string, params: unknown[]) => {
        const client = await pool.connect();
        try {
          await client.query("begin");
          await client.query(SET_WHO, [actor, action]);
          const res = await client.query(text, params);
          await client.query("commit");
          return res.rows as T[];
        } catch (e) {
          await client.query("rollback").catch(() => undefined);
          throw e;
        } finally {
          client.release();
        }
      },
      poolBegin(pool),
    );
  })().catch((err) => {
    globalRef.__pgSqlPromise__ = undefined;
    throw err;
  });
  return globalRef.__pgSqlPromise__;
}

async function createPgliteSql(): Promise<Sql> {
  // Embedded Postgres. Persist to disk in the sandbox so edits survive Vite
  // restarts. Serverless (Vercel) is read-only except /tmp — never mkdir under
  // cwd there or the function 503s on boot.
  globalRef.__pgliteDesk__ ??= (async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const parsers = {
      [OID_INT8]: Number,
      [OID_DATE]: identity,
      [OID_INTERVAL]: identity,
    };
    const serverless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
    let dataDir: string | undefined;
    if (!serverless) {
      try {
        const { mkdirSync } = await import("node:fs");
        const { resolve } = await import("node:path");
        dataDir = resolve(process.cwd(), "data/desk");
        mkdirSync(dataDir, { recursive: true });
      } catch (err) {
        console.error("[db] could not persist PGLite to disk, using memory", err);
        dataDir = undefined;
      }
    }
    const pg = dataDir ? new PGlite(dataDir, { parsers }) : new PGlite({ parsers });
    await pg.waitReady;
    await pg.exec(
      "create table if not exists _migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    return pg;
  })().catch((err) => {
    globalRef.__pgliteDesk__ = undefined;
    throw err;
  });
  const pg = await globalRef.__pgliteDesk__;

  // Apply migrations/ (the single schema source) so preview matches production.
  // SQL is inlined by the bundler via import.meta.glob (no runtime fs); applied
  // files are tracked in _migrations. Runs once per module instance, with passes
  // serialized on a global chain so concurrent callers never double-apply. A
  // migration that arrives while the server is running (a git pull) is picked up
  // by applyMigrationsAddedOnDisk below, not by this pass.
  // (0009 notifications; 0012–0015 ops; 0016–0017 provider locations/people; 0018 ping once; 0028 pre-inspection; 0029 per machine; 0032 stock actions.)
  const migrate = async (): Promise<void> => {
    const migrations = import.meta.glob("/migrations/*.sql", {
      query: "?raw",
      import: "default",
      eager: true,
    }) as Record<string, string>;
    const doneRows = await pg.query<{ name: string }>(
      "select name from _migrations",
    );
    const done = new Set(doneRows.rows.map((r) => r.name));
    for (const [path, text] of Object.entries(migrations).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const name = path.split("/").pop() as string;
      if (done.has(name)) continue;
      // Apply + record atomically (parity with scripts/migrate.mjs) so a failed
      // statement can't leave a file half-applied but untracked.
      await pg.transaction(async (tx) => {
        await tx.exec(text);
        await tx.query("insert into _migrations (name) values ($1)", [name]);
      });
    }
  };
  const pass = (globalRef.__pgliteMigrateChain__ ?? Promise.resolve())
    .catch(() => undefined) // an earlier failed pass must not wedge the chain
    .then(migrate);
  globalRef.__pgliteMigrateChain__ = pass;
  await pass;

  return pgliteSql(pg);
}

let sqlPromise: Promise<Sql> | null = null;

async function createSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/db is server-only — call getSql() from a createServerFn handler " +
        "or a server route loader, never from client code.",
    );
  }
  return dbSource === "neon" ? createNeonSql() : createPgliteSql();
}

/**
 * Get the shared, **server-only** SQL client. Neon when `DATABASE_URL` is set,
 * otherwise the local PGLite fallback. Memoized — safe to call per request.
 *
 * Schema comes from `migrations/*.sql`, auto-applied before the first query on
 * both backends — define tables there, never inline in server functions.
 */
export function getSql(): Promise<Sql> {
  sqlPromise ??= createSql().catch((err) => {
    sqlPromise = null; // don't memoize failures — let the next call retry
    throw err;
  });
  if (dbSource !== "pglite") return sqlPromise;
  return sqlPromise.then(async (sql) => {
    await applyMigrationsAddedOnDisk();
    return sql;
  });
}

/**
 * Preview only (PGLite on a disk, never serverless). The migration glob in
 * createPgliteSql is fixed when this module is first compiled, and the dev
 * server does not compile it again when a `git pull` adds a migration file (nor
 * re-run the pass when other files change), so a pulled migration used to wait
 * for a full restart while the pulled code already queried its new columns
 * ("column … does not exist" until then). Before each use, the migrations folder
 * on disk is compared with what this server last applied; a new file is applied
 * the same way as at startup (one transaction, recorded in `_migrations`). One
 * directory listing per call; the database is read only when the folder changed.
 * A migration that fails throws here, so the error shows instead of a silent
 * half-updated schema, and the next call tries again.
 */
async function applyMigrationsAddedOnDisk(): Promise<void> {
  if (typeof process === "undefined" || process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) return;
  let fs: typeof import("node:fs");
  let dir: string;
  let names: string[];
  try {
    fs = await import("node:fs");
    const { resolve } = await import("node:path");
    dir = resolve(process.cwd(), "migrations");
    names = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return; // no migrations folder next to the running server: nothing to compare
  }
  const seen = names.join("\n");
  if (globalRef.__pgliteDiskMigrationsSeen__ === seen) return;
  const pg = await globalRef.__pgliteDesk__;
  if (!pg) return;
  const { join } = await import("node:path");
  const pass = (globalRef.__pgliteMigrateChain__ ?? Promise.resolve())
    .catch(() => undefined) // an earlier failed pass must not wedge the chain
    .then(async () => {
      const done = new Set(
        (await pg.query<{ name: string }>("select name from _migrations")).rows.map((r) => r.name),
      );
      for (const name of names) {
        if (done.has(name)) continue;
        const text = fs.readFileSync(join(dir, name), "utf8");
        await pg.transaction(async (tx) => {
          await tx.exec(text);
          await tx.query("insert into _migrations (name) values ($1)", [name]);
        });
        console.log(`[db] applied ${name} (it arrived while the server was running)`);
      }
    });
  globalRef.__pgliteMigrateChain__ = pass;
  await pass;
  globalRef.__pgliteDiskMigrationsSeen__ = seen;
}

/**
 * The shared PGLite instance (preview only), with `migrations/*.sql` applied.
 * Lets Better Auth persist to the SAME embedded DB as app data in preview (via a
 * Kysely dialect). Throws when `DATABASE_URL` is set (that path uses Neon).
 */
export async function getPglite(): Promise<import("@electric-sql/pglite").PGlite> {
  if (dbSource !== "pglite") {
    throw new Error("getPglite() is only available on the PGLite fallback (no DATABASE_URL)");
  }
  await getSql();
  const pg = await globalRef.__pgliteDesk__;
  if (!pg) throw new Error("PGLite instance failed to initialize");
  return pg;
}

/**
 * Finish DB bootstrap before the server handles traffic.
 *
 * - **PGLite** (preview / no `DATABASE_URL`): open the in-memory DB and apply
 *   `migrations/*.sql`. Idempotent — concurrent callers share one promise.
 * - **Neon**: no-op (pool is created lazily on first query).
 *
 * Vite `configureServer` awaits this at dev startup; production imports of this
 * module kick it off immediately (see bottom of file).
 */
export function ensureDbReady(): Promise<void> {
  if (dbSource !== "pglite") return Promise.resolve();
  return getSql().then(() => undefined);
}

// Server-only eager start: kick PGLite bootstrap as soon as this module loads in
// Node. Client bundles never hit this path (`getSql` throws in the browser).
const globalBoot = globalThis as typeof globalThis & {
  __pgBootstrapPromise__?: Promise<void>;
};
if (typeof window === "undefined" && dbSource === "pglite") {
  globalBoot.__pgBootstrapPromise__ ??= ensureDbReady().catch((err) => {
    globalBoot.__pgBootstrapPromise__ = undefined;
    console.error("[db] PGLite bootstrap failed:", err);
    // Do not rethrow — an unhandled rejection here takes down the whole
    // serverless isolate (HTTP 503 on every request).
  });
}
