import { createServerFn } from "@tanstack/react-start";
import { getSql, type Sql } from "@/lib/db";
import { canReviewNames, deskMiddleware } from "@/lib/ops/access";
import { isWalkIn, normalizeCustomerKey } from "@/lib/ops/customer-key";
import { findUnitMismatches, type UnitMismatch } from "@/lib/ops/inspection-api";
import { classifyPulledRecord, placeInstalledRecords, leftMachines, staleOnAccountRows, type KeptReason, type PulledRecord, type StaleReason, type StaleRow } from "@/lib/ops/machine-moves";

/**
 * Link Check (Phase 0 of "One Record Per Machine Plan", Chuy 11/24): a read-only look at how records point at customers
 * and machines today, before any customer id or machine record is added. Writes nothing. Admins only.
 */

export const LINK_CHECK_ADMIN_ONLY = "Link Check is for admins: sign in as an admin to see it.";

/** A table and the column that stores a customer by name. `rewritten`: rename and merge rewrite it today. */
export type NameLink = {
  table: string;
  column: string;
  label: string;
  rewritten: boolean;
  /** The account id beside this name (phases C1, C2 and C3), when it has one. */
  idColumn?: string;
  /**
   * A history row (phase C3): its name stays as it was (choice 2), so its id is kept through a rename, a removal or a
   * merge. Another account's name, or a removed account, is how a rename leaves it, not a problem; off the rule means a
   * row with no id whose name finds an account now.
   */
  sticky?: boolean;
};

export const NAME_LINKS: NameLink[] = [
  { table: "service_jobs", column: "customer", label: "Tickets", rewritten: true, idColumn: "customer_id" },
  { table: "pm_jobs", column: "customer", label: "PMs", rewritten: true, idColumn: "customer_id" },
  { table: "installs", column: "customer", label: "Installs", rewritten: true, idColumn: "customer_id" },
  { table: "deals", column: "customer", label: "Deals", rewritten: true, idColumn: "customer_id" },
  { table: "recipes", column: "customer", label: "Recipes", rewritten: true, idColumn: "customer_id" },
  { table: "account_equipment", column: "customer", label: "Account equipment", rewritten: true, idColumn: "customer_id" },
  { table: "account_equipment_retired", column: "customer", label: "Retired equipment", rewritten: true, idColumn: "customer_id" },
  { table: "assets", column: "customer_owned", label: "Warehouse: customer-owned", rewritten: true, idColumn: "customer_owned_id" },
  { table: "assets", column: "sold_to", label: "Warehouse: sold to", rewritten: true, idColumn: "sold_to_id" },
  { table: "assets", column: "stock_hold_customer", label: "Warehouse: held for", rewritten: true, idColumn: "stock_hold_customer_id" },
  // Rename rewrites only the pending ones; decided ones keep the old name.
  { table: "asset_stock_actions", column: "customer", label: "Stock actions (pending only renamed)", rewritten: false, idColumn: "customer_id", sticky: true },
  { table: "rebuilds", column: "account", label: "Rebuilds", rewritten: true, idColumn: "account_id" },
  { table: "modules", column: "assigned_customer", label: "Modules", rewritten: true, idColumn: "assigned_customer_id" },
  { table: "modules", column: "location", label: "Modules: location", rewritten: true },
  { table: "directory_customers", column: "parent_account", label: "Accounts: parent account", rewritten: false },
  { table: "wo_history", column: "customer", label: "Work order history", rewritten: true, idColumn: "customer_id" },
  { table: "network_accounts", column: "customer", label: "Network accounts", rewritten: true, idColumn: "customer_id" },
  { table: "customer_providers", column: "customer", label: "Customer providers", rewritten: true, idColumn: "customer_id" },
  { table: "invoices", column: "customer", label: "Invoices: customer", rewritten: false, idColumn: "customer_id", sticky: true },
  { table: "invoices", column: "bill_account", label: "Invoices: bill account", rewritten: false },
  { table: "invoices", column: "bill_name", label: "Invoices: bill name", rewritten: false },
  { table: "module_stops", column: "customer", label: "Module stops", rewritten: false, idColumn: "customer_id", sticky: true },
  { table: "equipment_history", column: "customer", label: "Equipment history", rewritten: false },
  { table: "equipment_move_requests", column: "from_customer", label: "Move requests: from", rewritten: false, idColumn: "from_customer_id", sticky: true },
  { table: "equipment_move_requests", column: "to_customer", label: "Move requests: to", rewritten: false, idColumn: "to_customer_id", sticky: true },
  { table: "desk_notifications", column: "customer", label: "Notifications", rewritten: false },
];

/**
 * How a stored name finds its account, the way the app and a backfill would: accounts on the list (not archived) first.
 * - `exact`: one listed account with that very name;
 * - `case`: one listed account by name in other capitals (`lower(x) = lower(name)`, as rename and the lists match);
 * - `trimmed`: one listed account only once spaces at the ends are dropped (`lower(btrim(...))`, as some saves match);
 * - `several`: more than one listed account by either;
 * - `loose`: no listed account by those, but the desk's customer key (punctuation, spacing) finds one or more;
 * - `archivedOnly`: no listed account at all, but an archived one (removed, or merged away) has the name;
 * - `none`: no account; `walkin`, `blank`: not an account.
 */
export type NameMatch = "exact" | "case" | "trimmed" | "several" | "loose" | "archivedOnly" | "none" | "walkin" | "blank";

/** `archived`: off the list (removed, or merged away). `inactive`: NetSuite Inactive, or Retired when `retired`. */
export type Account = { id: number; name: string; archived: boolean; merged?: boolean; inactive?: boolean; retired?: boolean };

export type NameIndex = {
  exact: Map<string, Account[]>;
  lowered: Map<string, Account[]>;
  trimmed: Map<string, Account[]>;
  keyed: Map<string, Account[]>;
  archived: Map<string, Account[]>;
};

/** Postgres's btrim(x): spaces only, not tabs, newlines or no-break spaces. */
const btrim = (s: string) => s.replace(/^ +| +$/g, "");
const lower = (s: string) => s.toLowerCase();

export function indexAccounts(accounts: Account[]): NameIndex {
  const ix: NameIndex = { exact: new Map(), lowered: new Map(), trimmed: new Map(), keyed: new Map(), archived: new Map() };
  const add = (m: Map<string, Account[]>, k: string, a: Account) => {
    if (!k) return;
    const list = m.get(k);
    if (list) list.push(a);
    else m.set(k, [a]);
  };
  for (const a of accounts) {
    if (a.archived) {
      add(ix.archived, lower(btrim(a.name)), a);
      add(ix.archived, normalizeCustomerKey(a.name), a);
      continue;
    }
    add(ix.exact, a.name, a);
    add(ix.lowered, lower(a.name), a);
    add(ix.trimmed, lower(btrim(a.name)), a);
    add(ix.keyed, normalizeCustomerKey(a.name), a);
  }
  return ix;
}

export function matchName(name: string | null | undefined, ix: NameIndex): { match: NameMatch; accounts: Account[] } {
  const raw = String(name ?? "");
  if (!raw.trim()) return { match: "blank", accounts: [] };
  if (isWalkIn(raw)) return { match: "walkin", accounts: [] };
  const exact = ix.exact.get(raw) ?? [];
  if (exact.length === 1) return { match: "exact", accounts: exact };
  const lowered = ix.lowered.get(lower(raw)) ?? [];
  if (lowered.length === 1) return { match: "case", accounts: lowered };
  if (lowered.length > 1) return { match: "several", accounts: lowered };
  const trimmed = ix.trimmed.get(lower(btrim(raw))) ?? [];
  if (trimmed.length === 1) return { match: "trimmed", accounts: trimmed };
  if (trimmed.length > 1) return { match: "several", accounts: trimmed };
  const keyed = ix.keyed.get(normalizeCustomerKey(raw)) ?? [];
  if (keyed.length) return { match: "loose", accounts: keyed };
  const gone = ix.archived.get(lower(btrim(raw))) ?? ix.archived.get(normalizeCustomerKey(raw)) ?? [];
  if (gone.length) return { match: "archivedOnly", accounts: gone };
  return { match: "none", accounts: [] };
}

export type NameSample = { name: string; rows: number; accounts: { id: number; name: string; archived: boolean; inactive: boolean }[] };

export type NameLinkReport = {
  table: string;
  column: string;
  label: string;
  rewritten: boolean;
  /** A history row whose id is kept through a rename (NameLink.sticky). */
  sticky?: boolean;
  /** False when this database has no such table or column. */
  present: boolean;
  rows: number;
  names: number;
  /** Rows (not names) by how their name finds an account. */
  byMatch: Record<NameMatch, number>;
  /** Rows whose one listed account is Inactive or Retired (they link, but the account takes no new work). */
  inactiveRows: number;
  /**
   * Columns linked by account id (phases C1 and C2): rows with an id, without one (a name that isn't blank or walk-in), and
   * rows whose id's account has another name than the row (after a rename these should be none).
   */
  /** `offRule`: rows whose id isn't what the rule gives for their name now (should be none). */
  ids?: { linked: number; unlinked: number; disagree: number; onRemoved: number; offRule: number };
  /** Up to 50 names each, most rows first. */
  samples: { none: NameSample[]; several: NameSample[]; loose: NameSample[]; archived: NameSample[]; trimmed: NameSample[] };
};

const emptyMatch = (): Record<NameMatch, number> => ({ exact: 0, case: 0, trimmed: 0, several: 0, loose: 0, archivedOnly: 0, none: 0, walkin: 0, blank: 0 });
const emptySamples = (): NameLinkReport["samples"] => ({ none: [], several: [], loose: [], archived: [], trimmed: [] });

export function reportNameLink(link: NameLink, counts: { name: string | null; n: number }[], ix: NameIndex): NameLinkReport {
  const byMatch = emptyMatch();
  const samples = emptySamples();
  let rows = 0;
  let names = 0;
  let inactiveRows = 0;
  const bucket: Partial<Record<NameMatch, keyof NameLinkReport["samples"]>> = { none: "none", several: "several", loose: "loose", archivedOnly: "archived", trimmed: "trimmed" };
  for (const c of [...counts].sort((a, b) => b.n - a.n)) {
    rows += c.n;
    if (c.name != null) names += 1;
    const m = matchName(c.name, ix);
    byMatch[m.match] += c.n;
    const key = bucket[m.match];
    if (key && samples[key].length < 50)
      samples[key].push({
        name: String(c.name ?? ""),
        rows: c.n,
        accounts: m.accounts.map((a) => ({ id: a.id, name: a.name, archived: !!a.archived, inactive: !!a.inactive })),
      });
    if ((m.match === "exact" || m.match === "case" || m.match === "trimmed") && m.accounts[0]!.inactive) inactiveRows += c.n;
  }
  return { ...link, present: true, rows, names, byMatch, inactiveRows, samples };
}

export type MachineReport = {
  accountUnits: { total: number; withSerial: number; noSerial: number; staleKey: number; locked: number };
  retiredUnits: number;
  /** Every kind of record (equipment, dispensers, modules). */
  warehouse: { total: number; withSerial: number; noSerial: number; bulk: number; byStatus: { status: string; n: number }[]; byKind: { kind: string; n: number }[] };
  /** Serials as one machine would be keyed (migration 0137's key; placeholders and short ones don't count). */
  serials: {
    distinct: number;
    accountOnly: number;
    warehouseOnly: number;
    /** On an account unit and an unsold warehouse record. Deployed is how a placed machine reads; ready or held is not. */
    bothActive: number;
    bothNotDeployed: number;
    /** On an account unit and only sold warehouse records. */
    bothSold: number;
    /** On more than one unsold warehouse record (old data, before 0137). */
    warehouseTwice: number;
    /** On more than one account unit (old data, before 0137). */
    accountTwice: number;
  };
  /**
   * The machines table (phase M1), when it's there. expected: distinct serials plus units with no serial (the plan's
   * check), which should equal total less empty. unlinked: records that should have a machine and don't. offSerial:
   * records whose serial isn't their machine's (both should be 0).
   */
  machines?: {
    total: number;
    withSerial: number;
    noSerial: number;
    /** No record points at it, and it wasn't merged into another (a serial cleared off its only record). */
    empty: number;
    /** Its records all went to another machine (merged_into). */
    merged: number;
    expected: number;
    unlinked: { account: number; retired: number; warehouse: number };
    offSerial: number;
  };
  /**
   * Each machine's stored status (phase M4, 0151), when it's there. different: machines whose stored state isn't what
   * their records say now (should be 0; a save the triggers missed shows here), with up to 10 of their ids.
   */
  machineStatus?: {
    byStatus: { status: string; n: number }[];
    alsoInWarehouse: number;
    /** M5 part 2: units Return to barn took off an account, kept as hidden copies (not on any Retired list). */
    returnedCopies?: number;
    different: number;
    differentSamples: number[];
    events: number;
  };
  /**
   * M4's check: Equipment Mismatches counted today's way and by machine (a list row and a visit unit on the same machine
   * claim each other first). Installs with a mismatch each way, and the installs where the two ways disagree.
   */
  mismatchesBothWays?: { today: number; byMachine: number; differ: { installId: number; customer: string; today: string; byMachine: string }[] };
  /**
   * M5: warehouse records still pulled for an install that's Installed, by why (the Installed step's own rule):
   * waiting on a move, locked, no unit to pair, or can be placed (old drift, or one pulled onto an install that was
   * Installed already: the step would place it). Empty: none.
   */
  pulledInstalled?: { reason: PulledInstalledReason; count: number; samples: { assetId: number; installId: number; customer: string }[] }[];
  /**
   * Machines on a rack whose unit is still listed on an account, by why (12/4): returned after it was placed (Return
   * before #244 left the unit; "Take them off" handles these), or not (a person checks which record is right).
   */
  staleOnAccount?: { reason: StaleReason; count: number; samples: StaleRow[] }[];
  /** Machines on that list a person left as they are (12/4): a loaner, a shop machine. Undo puts one back. */
  staleLeft?: (StaleRow & { by: string | null; at: string })[];
  links: { rebuildMachinesNoAsset: number; rebuildMachinesMissingAsset: number; modulesMissingUnit: number; ticketUnits: number; inspectionUnits: number };
  /**
   * The rows that name one of a machine's records, with the machine itself (phase M2), when they have the column.
   * missing: the row's link gives a machine and the row has none; off: the row is on another machine (both should be 0).
   * Rows whose link gives none (a module on no unit, a PM unit keyed by a piece with no serial) count in rows only.
   */
  machineLinks?: MachineLinkRow[];
  /** Installs whose machine list has rows, and those rows without a unit id. */
  installLists: { installs: number; rows: number; rowsWithoutUnit: number; rowsDangling: number };
};

export type MachineLinkRow = { table: string; label: string; rows: number; linked: number; missing: number; off: number };

/** Migration 0147's tables, in the order Link Check lists them. */
export const MACHINE_LINKS: { table: string; label: string }[] = [
  { table: "ticket_units", label: "Ticket units" },
  { table: "install_inspection_units", label: "Install machine lists" },
  { table: "pm_runbook_units", label: "PM runbook units" },
  { table: "pm_runbook_unit_links", label: "PM unit links" },
  { table: "machine_parts", label: "PM parts" },
  { table: "modules", label: "Modules" },
  { table: "equipment_move_requests", label: "Move requests" },
  { table: "rebuild_machines", label: "Rebuild machines" },
];

export type LinkCheck = {
  at: string;
  accounts: { total: number; listed: number; inactive: number; retired: number; archived: number; merged: number; withNetsuiteId: number; sameNameOtherCase: number };
  nameLinks: NameLinkReport[];
  machines: MachineReport;
  /** Row counts of the larger tables a backfill would touch (choice 7 in the plan). */
  tableRows: { table: string; rows: number }[];
};

const n = (v: unknown) => Number(v ?? 0) || 0;

async function columnsOf(sql: Sql): Promise<Set<string>> {
  const rows = await sql.query<{ t: string; c: string }>(
    "select table_name as t, column_name as c from information_schema.columns where table_schema = current_schema()",
  );
  return new Set(rows.map((r) => `${r.t}.${r.c}`));
}

async function count(sql: Sql, text: string, params: unknown[] = []): Promise<number> {
  return n((await sql.query<{ n: number }>(text, params))[0]?.n);
}

export async function linkCheckFor(sql: Sql, userId: string): Promise<LinkCheck> {
  if (!(await canReviewNames(sql, userId))) throw new Error(LINK_CHECK_ADMIN_ONLY);
  const cols = await columnsOf(sql);
  const has = (t: string, c: string) => cols.has(`${t}.${c}`);

  const col = (c: string, expr: string, otherwise = "false") => (has("directory_customers", c) ? expr : otherwise);
  const accountsRaw = await sql.query<{ id: number; name: string; archived: boolean; inactive: boolean; retired: boolean; netsuite: boolean }>(
    `select id, name,
            ${col("archived", "coalesce(archived, false)")} as archived,
            ${col("inactive", "coalesce(inactive, false)")} as inactive,
            ${col("retired_at", "retired_at is not null")} as retired,
            ${col("netsuite_id", "coalesce(btrim(netsuite_id::text), '') <> ''")} as netsuite
       from directory_customers`,
  );
  const accounts: Account[] = accountsRaw.map((a) => {
    const name = String(a.name ?? "");
    return { id: Number(a.id), name, archived: !!a.archived, merged: !!a.archived && / · merged \d+$/.test(name), inactive: !!a.inactive, retired: !!a.retired };
  });
  const ix = indexAccounts(accounts);
  const listed = accounts.filter((a) => !a.archived);
  const sameNameOtherCase = [...indexAccounts(listed).trimmed.values()].filter((l) => l.length > 1).reduce((s, l) => s + l.length, 0);

  const nameLinks: NameLinkReport[] = [];
  for (const link of NAME_LINKS) {
    if (!has(link.table, link.column)) {
      nameLinks.push({ ...link, present: false, rows: 0, names: 0, byMatch: emptyMatch(), inactiveRows: 0, samples: emptySamples() });
      continue;
    }
    const counts = await sql.query<{ name: string | null; n: number }>(
      `select ${link.column}::text as name, count(*)::int as n from ${link.table} group by 1`,
    );
    const report = reportNameLink(link, counts.map((c) => ({ name: c.name, n: n(c.n) })), ix);
    if (link.idColumn && has(link.table, link.idColumn)) {
      // Column names come from NAME_LINKS above, never from a request.
      const name = `t.${link.column}`;
      const id = `t.${link.idColumn}`;
      const ids = (
        await sql.query<Record<string, number>>(
          `select count(*) filter (where ${id} is not null)::int as linked,
                  count(*) filter (where ${id} is null and coalesce(btrim(${name}), '') <> ''
                                     and regexp_replace(lower(${name}), '[^a-z0-9]+', '', 'g') <> 'walkin')::int as unlinked,
                  count(*) filter (where d.id is not null and lower(btrim(d.name)) <> lower(btrim(coalesce(${name}, ''))))::int as disagree,
                  count(*) filter (where d.archived)::int as on_removed,
                  count(*) filter (where ${link.sticky ? `${id} is null and katz_customer_id(${name}) is not null` : `${id} is distinct from katz_customer_id(${name})`})::int as off_rule
             from ${link.table} t left join directory_customers d on d.id = ${id}`,
        )
      )[0]!;
      report.ids = { linked: n(ids.linked), unlinked: n(ids.unlinked), disagree: n(ids.disagree), onRemoved: n(ids.on_removed), offRule: n(ids.off_rule) };
    }
    nameLinks.push(report);
  }

  // Machines. The serial key is migration 0137's (the desk's key); placeholders and short keys don't count.
  const counts1 = (
    await sql.query<Record<string, number>>(
      `select count(*)::int as total,
              count(*) filter (where katz_serial_counts(coalesce(nullif(serial_key, ''), katz_serial_key(serial))))::int as with_serial,
              count(*) filter (where coalesce(serial_key, '') <> '' and serial_key is distinct from katz_serial_key(serial))::int as stale_key,
              count(*) filter (where locked_at is not null)::int as locked
         from account_equipment`,
    )
  )[0]!;
  // Retired only: a unit Return to barn took off (M5 part 2) is counted on its own below.
  const retiredUnits = has("account_equipment_retired", "id")
    ? await count(sql, `select count(*)::int as n from account_equipment_retired${has("account_equipment_retired", "off_kind") ? " where off_kind is distinct from 'returned'" : ""}`)
    : 0;
  const wh = (
    await sql.query<Record<string, number>>(
      `select count(*)::int as total,
              count(*) filter (where katz_serial_counts(katz_serial_key(serial)))::int as with_serial,
              count(*) filter (where coalesce(qty, 1) > 1)::int as bulk
         from assets`,
    )
  )[0]!;
  const byStatus = (await sql.query<{ status: string; n: number }>("select coalesce(status, '') as status, count(*)::int as n from assets group by 1 order by 2 desc")).map((r) => ({
    status: r.status || "(none)",
    n: n(r.n),
  }));
  const byKind = (await sql.query<{ kind: string; n: number }>("select coalesce(kind, '') as kind, count(*)::int as n from assets group by 1 order by 2 desc")).map((r) => ({
    kind: r.kind || "(none)",
    n: n(r.n),
  }));
  const serials = (
    await sql.query<Record<string, number>>(
      `with acct as (
         select coalesce(nullif(serial_key, ''), katz_serial_key(serial)) as k, count(*) as units from account_equipment group by 1
       ), wh as (
         select katz_serial_key(serial) as k, count(*) filter (where status <> 'sold') as active,
                count(*) filter (where status not in ('sold', 'deployed')) as instock, count(*) as total from assets group by 1
       ), keys as (
         select coalesce(a.k, w.k) as k, coalesce(a.units, 0) as units, coalesce(w.active, 0) as active, coalesce(w.instock, 0) as instock,
                coalesce(w.total, 0) as wtotal
           from acct a full join wh w on w.k = a.k
       )
       select count(*)::int as distinct_keys,
              count(*) filter (where units > 0 and wtotal = 0)::int as account_only,
              count(*) filter (where units = 0 and wtotal > 0)::int as warehouse_only,
              count(*) filter (where units > 0 and active > 0)::int as both_active,
              count(*) filter (where units > 0 and instock > 0)::int as both_instock,
              count(*) filter (where units > 0 and wtotal > 0 and active = 0)::int as both_sold,
              count(*) filter (where active > 1)::int as warehouse_twice,
              count(*) filter (where units > 1)::int as account_twice
         from keys where katz_serial_counts(k)`,
    )
  )[0]!;
  // Phase M1: the machines table and its links (0143). The same rule as katz_machine_for.
  const UNIT_KEY = "coalesce(nullif(serial_key, ''), katz_serial_key(serial))";
  const machineTable = has("machines", "id") && has("account_equipment", "machine_id") && has("assets", "machine_id") && has("account_equipment_retired", "machine_id");
  const machineRow = machineTable
    ? (
        await sql.query<Record<string, number>>(
          `with recs as (
             select ${UNIT_KEY} as k, machine_id, 'account' as t, id, null::int as unit_id, null::int as merged_to from account_equipment
             union all
             select katz_serial_key(serial), machine_id, 'warehouse', id, null, null from assets
              where kind <> 'module' and (coalesce(qty, 1) <= 1 or katz_serial_counts(katz_serial_key(serial)))
             union all
             select ${UNIT_KEY}, machine_id, 'retired', id, unit_id,
                    case when coalesce(links ->> 'merged_into', '') ~ '^[0-9]+$' then (links ->> 'merged_into')::int end
               from account_equipment_retired
           )
           select (select count(*) from machines)::int as total,
                  (select count(*) from machines where serial_key is not null)::int as with_serial,
                  (select count(*) from machines where merged_into is not null)::int as merged,
                  (select count(*) from machines m
                    where m.merged_into is null
                      and not exists (select 1 from account_equipment a where a.machine_id = m.id)
                      and not exists (select 1 from assets a where a.machine_id = m.id)
                      and not exists (select 1 from account_equipment_retired r where r.machine_id = m.id))::int as empty,
                  (select count(distinct k) from recs where katz_serial_counts(k))::int as distinct_keys,
                  (select count(*) from recs r where not katz_serial_counts(r.k)
                      -- A retired unit with no serial shares a machine when its unit is back on an account, or it
                      -- was merged into a unit that is.
                      and not (r.t = 'retired' and exists (select 1 from account_equipment a where a.id = r.unit_id or a.id = r.merged_to)))::int as no_serial,
                  (select count(*) from recs where machine_id is null and t = 'account')::int as unlinked_account,
                  (select count(*) from recs where machine_id is null and t = 'retired')::int as unlinked_retired,
                  (select count(*) from recs where machine_id is null and t = 'warehouse')::int as unlinked_warehouse,
                  (select count(*) from recs r join machines m on m.id = r.machine_id
                    where katz_serial_counts(r.k) and m.serial_key is distinct from r.k)::int as off_serial`,
        )
      )[0]!
    : null;
  // Phase M4: the stored status, and how many disagree with a fresh read of their records.
  const statusRow =
    machineTable && has("machines", "state")
      ? (
          await sql.query<{ by_status: { status: string; n: number }[] | null; also: number; different: number; samples: number[] | null; events: number }>(
            `with fresh as (select id, state, katz_machine_state(id) as now from machines)
             select (select json_agg(json_build_object('status', st, 'n', n) order by n desc, st)
                       from (select coalesce(status, 'not set') as st, count(*)::int as n from machines group by 1) s) as by_status,
                    (select count(*) from machines where state ->> 'also_in_warehouse' = 'true')::int as also,
                    (select count(*) from fresh where state is distinct from now)::int as different,
                    (select array_agg(id order by id) from (select id from fresh where state is distinct from now order by id limit 10) x) as samples,
                    (select count(*) from machine_events)::int as events`,
          )
        )[0]!
      : null;
  const pulledInstalled = machineTable ? await pulledForInstalled(sql) : null;
  const staleOnAccount = machineTable ? groupStale(await staleOnAccountRows(sql)) : null;
  const staleLeft = machineTable ? await leftRows(sql) : null;
  const returnedCopies = has("account_equipment_retired", "off_kind")
    ? await count(sql, "select count(*)::int as n from account_equipment_retired where off_kind = 'returned'")
    : null;
  const mismatchesBothWays = statusRow && has("account_equipment", "machine_id") ? compareMismatches(...(await Promise.all([findUnitMismatches(sql), findUnitMismatches(sql, { byMachine: true })]))) : null;
  const links = {
    rebuildMachinesNoAsset: has("rebuild_machines", "asset_id") ? await count(sql, "select count(*)::int as n from rebuild_machines where asset_id is null") : 0,
    rebuildMachinesMissingAsset: has("rebuild_machines", "asset_id")
      ? await count(sql, "select count(*)::int as n from rebuild_machines r where r.asset_id is not null and not exists (select 1 from assets a where a.id = r.asset_id)")
      : 0,
    modulesMissingUnit: has("modules", "assigned_unit_id")
      ? await count(
          sql,
          "select count(*)::int as n from modules m where m.assigned_unit_id is not null and not exists (select 1 from account_equipment u where u.id = m.assigned_unit_id)",
        )
      : 0,
    ticketUnits: has("ticket_units", "job_id") ? await count(sql, "select count(*)::int as n from ticket_units") : 0,
    inspectionUnits: has("install_inspection_units", "equipment_id") ? await count(sql, "select count(*)::int as n from install_inspection_units") : 0,
  };
  // Install lists as machines.ts reads them: rows with an equipment name; a unit link counts only when that unit exists.
  const listRows = await sql.query<{ machines: string | null }>("select machines from installs where coalesce(btrim(machines), '') not in ('', '[]')");
  const unitIds = new Set((await sql.query<{ id: number }>("select id from account_equipment")).map((r) => Number(r.id)));
  let listInstalls = 0;
  let rowsTotal = 0;
  let rowsWithoutUnit = 0;
  let rowsDangling = 0;
  for (const r of listRows) {
    let list: unknown;
    try {
      list = JSON.parse(String(r.machines));
    } catch {
      continue; // typed text, not a list
    }
    if (!Array.isArray(list)) continue;
    const real = list.filter((m) => m && typeof m === "object" && String((m as { equipment?: unknown }).equipment ?? "").trim());
    if (!real.length) continue;
    listInstalls += 1;
    for (const m of real) {
      rowsTotal += 1;
      const id = Number((m as { unitId?: unknown }).unitId);
      if (!(id > 0)) rowsWithoutUnit += 1;
      else if (!unitIds.has(id)) rowsDangling += 1;
    }
  }

  // Phase M2: by the same rule the rows' triggers use (0147's katz_link_machine_of).
  const machineLinks: MachineLinkRow[] = [];
  for (const l of MACHINE_LINKS) {
    if (!has(l.table, "machine_id")) continue;
    const [row] = await sql.query<{ rows: number; linked: number; missing: number; off: number }>(
      `select count(*)::int as rows, count(machine_id)::int as linked,
              count(*) filter (where machine_id is null and m is not null)::int as missing,
              count(*) filter (where machine_id is not null and m is not null and machine_id <> m)::int as off
         from (select t.machine_id, katz_link_machine_of($1, to_jsonb(t)) as m from ${l.table} t) x`,
      [l.table],
    );
    machineLinks.push({ ...l, rows: n(row?.rows), linked: n(row?.linked), missing: n(row?.missing), off: n(row?.off) });
  }

  const tableRows: { table: string; rows: number }[] = [];
  for (const t of [...new Set(NAME_LINKS.map((l) => l.table))]) {
    if (!has(t, "id") && ![...cols].some((c) => c.startsWith(`${t}.`))) continue;
    tableRows.push({ table: t, rows: await count(sql, `select count(*)::int as n from ${t}`) });
  }
  tableRows.sort((a, b) => b.rows - a.rows);

  return {
    at: new Date().toISOString(),
    accounts: {
      total: accounts.length,
      listed: listed.length,
      inactive: listed.filter((a) => a.inactive && !a.retired).length,
      retired: listed.filter((a) => a.retired).length,
      archived: accounts.filter((a) => a.archived && !a.merged).length,
      merged: accounts.filter((a) => a.merged).length,
      withNetsuiteId: accountsRaw.filter((a) => a.netsuite).length,
      sameNameOtherCase,
    },
    nameLinks,
    machines: {
      accountUnits: { total: n(counts1.total), withSerial: n(counts1.with_serial), noSerial: n(counts1.total) - n(counts1.with_serial), staleKey: n(counts1.stale_key), locked: n(counts1.locked) },
      retiredUnits,
      warehouse: { total: n(wh.total), withSerial: n(wh.with_serial), noSerial: n(wh.total) - n(wh.with_serial), bulk: n(wh.bulk), byStatus, byKind },
      serials: {
        distinct: n(serials.distinct_keys),
        accountOnly: n(serials.account_only),
        warehouseOnly: n(serials.warehouse_only),
        bothActive: n(serials.both_active),
        bothNotDeployed: n(serials.both_instock),
        bothSold: n(serials.both_sold),
        warehouseTwice: n(serials.warehouse_twice),
        accountTwice: n(serials.account_twice),
      },
      links,
      ...(machineRow
        ? {
            machines: {
              total: n(machineRow.total),
              withSerial: n(machineRow.with_serial),
              noSerial: n(machineRow.total) - n(machineRow.with_serial),
              empty: n(machineRow.empty),
              merged: n(machineRow.merged),
              expected: n(machineRow.distinct_keys) + n(machineRow.no_serial),
              unlinked: { account: n(machineRow.unlinked_account), retired: n(machineRow.unlinked_retired), warehouse: n(machineRow.unlinked_warehouse) },
              offSerial: n(machineRow.off_serial),
            },
          }
        : {}),
      ...(statusRow
        ? {
            machineStatus: {
              byStatus: (statusRow.by_status ?? []).map((b) => ({ status: b.status, n: Number(b.n) })),
              alsoInWarehouse: n(statusRow.also),
              ...(returnedCopies != null ? { returnedCopies } : {}),
              different: n(statusRow.different),
              differentSamples: (statusRow.samples ?? []).map(Number),
              events: n(statusRow.events),
            },
          }
        : {}),
      ...(mismatchesBothWays ? { mismatchesBothWays } : {}),
      ...(pulledInstalled ? { pulledInstalled } : {}),
      ...(staleOnAccount ? { staleOnAccount } : {}),
      ...(staleLeft ? { staleLeft } : {}),
      ...(machineLinks.length ? { machineLinks } : {}),
      installLists: { installs: listInstalls, rows: rowsTotal, rowsWithoutUnit, rowsDangling },
    },
    tableRows,
  };
}

export type PulledInstalledReason = KeptReason | "can be placed";
const PULLED_ORDER: PulledInstalledReason[] = ["waiting on a move", "locked", "no unit to pair", "can be placed"];

const STALE_ORDER: StaleReason[] = ["returned after it was placed", "no Return on record", "its unit was added after it came back"];

/** Machines on a rack and still listed on an account, grouped by why (up to 100 each: the review list shows them all). */
function groupStale(rows: StaleRow[]): NonNullable<MachineReport["staleOnAccount"]> {
  return STALE_ORDER.flatMap((reason) => {
    const mine = rows.filter((r) => r.reason === reason);
    return mine.length ? [{ reason, count: mine.length, samples: mine.slice(0, 100) }] : [];
  });
}

/** The machines left as they are, still on a rack and on an account, with who left them and when. */
async function leftRows(sql: Sql): Promise<NonNullable<MachineReport["staleLeft"]>> {
  const who = new Map((await leftMachines(sql)).map((x) => [x.machineId, x]));
  return (await staleOnAccountRows(sql, { left: true })).map((r) => ({ ...r, by: who.get(r.machineId)?.by ?? null, at: who.get(r.machineId)?.at ?? "" }));
}

/** Warehouse records still pulled for an Installed install, grouped by why (up to 5 samples each). */
export async function pulledForInstalled(sql: Sql): Promise<NonNullable<MachineReport["pulledInstalled"]>> {
  const rows = await sql.query<PulledRecord & { install_id: number; customer: string; customer_id: number | null }>(
    `select a.id, a.model, a.serial, a.machine_id, a.locked_by, i.id as install_id, i.customer, i.customer_id
       from assets a join installs i on i.id = a.install_id
      where a.status = 'assigned' and (coalesce(i.complete, false) or coalesce(i.equip_status, '') = 'Installed')
      order by a.id`,
  );
  const groups = new Map<PulledInstalledReason, NonNullable<MachineReport["pulledInstalled"]>[number]>();
  for (const r of rows) {
    const verdict = await classifyPulledRecord(sql, r, { id: Number(r.install_id), customer: r.customer, customer_id: r.customer_id });
    const reason: PulledInstalledReason = verdict.kind === "placeable" ? "can be placed" : verdict.kind;
    const g = groups.get(reason) ?? { reason, count: 0, samples: [] };
    g.count += 1;
    if (g.samples.length < 5) g.samples.push({ assetId: Number(r.id), installId: Number(r.install_id), customer: r.customer });
    groups.set(reason, g);
  }
  return PULLED_ORDER.flatMap((reason) => (groups.has(reason) ? [groups.get(reason)!] : []));
}

/** One install's list-vs-visit mismatch in a line ("none" when the list and the visit agree). */
export function describeMismatch(m: UnitMismatch | undefined): string {
  const parts: string[] = [];
  if (m?.onlyOnPreInspection.length) parts.push(`only on the pre-inspection: ${m.onlyOnPreInspection.map((u) => `unit #${u.equipmentId}`).join(", ")}`);
  if (m?.onlyOnList.length) parts.push(`only on the list: ${m.onlyOnList.map((r) => r.serial || r.equipment).join(", ")}`);
  return parts.join("; ") || "none";
}

/** Today's Equipment Mismatches against the by-machine count: how many installs each way, and where they disagree. */
export function compareMismatches(today: UnitMismatch[], byMachine: UnitMismatch[]): NonNullable<MachineReport["mismatchesBothWays"]> {
  const real = (list: UnitMismatch[]) => new Map(list.filter((m) => m.onlyOnPreInspection.length || m.onlyOnList.length).map((m) => [m.installId, m]));
  const a = real(today);
  const b = real(byMachine);
  const differ: { installId: number; customer: string; today: string; byMachine: string }[] = [];
  for (const id of [...new Set([...a.keys(), ...b.keys()])].sort((x, y) => x - y)) {
    const t = describeMismatch(a.get(id));
    const m = describeMismatch(b.get(id));
    if (t !== m) differ.push({ installId: id, customer: (a.get(id) ?? b.get(id))!.customer, today: t, byMachine: m });
  }
  return { today: a.size, byMachine: b.size, differ };
}

/**
 * "Place them" (12/4): every warehouse record still pulled for an install that's Installed goes through the Installed
 * step, one install at a time (each its own step, so one that fails keeps none of its own saves and the rest go on).
 * A record that can't go stays pulled with its reason. Admins only, as Link Check is.
 */
export async function placePulledForInstalledFor(
  sql: Sql,
  userId: string,
): Promise<{ placed: number; kept: number; failed: { installId: number; error: string }[] }> {
  if (!(await canReviewNames(sql, userId))) throw new Error(LINK_CHECK_ADMIN_ONLY);
  const installs = await sql.query<{ id: number }>(
    `select distinct i.id from assets a join installs i on i.id = a.install_id
      where a.status = 'assigned' and (coalesce(i.complete, false) or coalesce(i.equip_status, '') = 'Installed')
      order by i.id`,
  );
  const out = { placed: 0, kept: 0, failed: [] as { installId: number; error: string }[] };
  for (const { id } of installs) {
    try {
      const r = await placeInstalledRecords(sql, Number(id), userId);
      out.placed += r.placed.length;
      out.kept += r.kept.length;
    } catch (e) {
      out.failed.push({ installId: Number(id), error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

async function ready() {
  return getSql();
}

export const placePulledForInstalled = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .handler(async ({ context }) => placePulledForInstalledFor(await ready(), context.userId));

export const getLinkCheck = createServerFn({ method: "GET" })
  .middleware([deskMiddleware])
  .handler(async ({ context }) => linkCheckFor(await ready(), context.userId));
