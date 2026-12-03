import { createServerFn } from "@tanstack/react-start";
import { dropOffAccountTicketUnits } from "@/lib/ops/ticket-units";
import { fillInstallDatesFor } from "./install-date-fill";
import { nextCallId } from "@/lib/ops/call-id";
import { z } from "zod";
import { getSql, oneStep, type Sql } from "@/lib/db";
import { installedStep } from "@/lib/ops/machine-moves";
import { canReviewNames, deskMiddleware } from "@/lib/ops/access";
import { CLOSED_CALL, CLOSED_PM } from "@/lib/ops/lookups";
import { DEFAULT_PM_STYLE } from "@/lib/ops/pm-runbook";
import { todayChicago } from "@/lib/ops/clock";
import {
  accountIndex,
  attachableHits,
  boardStatus,
  completedOnUpdate,
  corrigoReopens,
  corrigoReviewReason,
  crossCyclePairs,
  customerDiffers,
  customerFitsHit,
  deskHasWrapped,
  exactMachines,
  indexHits,
  isWalkIn,
  pickKeeper,
  preferFileCustomerInstalls,
  installStatusFromCorrigo,
  resolvePreviewRow,
  resolveRowAccount,
  settleInstallRows,
  withoutVisitWos,
  withSiblingWos,
  woMatchKey,
  type AccountIndex,
  type CorrigoBoard,
  type CorrigoHit,
  type CorrigoPreviewPart,
  type CorrigoPreviewRow,
  type CorrigoRecord,
  type OpenInstall,
} from "@/lib/ops/corrigo";
import { stripServiceChannelId } from "@/lib/ops/billing-rules";
import { walkInAccountName, walkInSiteRefusal, type WalkInSite } from "@/lib/ops/walk-in-account";
import { nameKey } from "@/lib/ops/wo-history";
import { LIVE_INVOICE_SQL, UNCHANGED_SINCE_READ } from "@/lib/ops/ticket-billing-api";
import { installMachines, parseMachinesJson } from "@/lib/ops/machines";
import { INSTALL_WOS_SQL, dropInstallWo, loadInstallWos, recordInstallWo } from "@/lib/ops/install-work-orders";
import { customersStrictlyMatch } from "@/lib/ops/clean-names";
import { moveInstallUnits } from "@/lib/ops/install-projects";
import { attachHeldReview, reconcileServiceDuplicates, tryMergeServiceDuplicate, type HeldReview } from "@/lib/ops/wo-duplicates";
import { lockedNameFor } from "@/lib/ops/clean-names-api";
import { liveInstallIds, mergedInstallTarget, sameWoRun } from "@/lib/ops/ticket-install-merge";

export type CorrigoApplyResult = {
  updated: number;
  created: number;
  /** Rows not written: no exact account to write them with (the import never adds one), or a ticket left on Walk-In. */
  refused?: { wo: string; customer: string | null; reason: string }[];
  review: {
    id: number;
    wo: string;
    customer: string | null;
    status: string;
    technician: string | null;
    entityType: CorrigoBoard;
    reason?: "open" | "wrap" | "merge" | "created";
    note?: string;
    /** The import made this ticket. */
    created?: boolean;
  }[];
};

const ready = async () => {
  const { ensureSeeded } = await import("@/lib/ops/seed.server");
  await ensureSeeded();
  return getSql();
};

function jobBoard(kind: string | null | undefined): CorrigoBoard {
  return kind === "tlc" ? "tlc" : "service";
}

/**
 * The received date, else the Chicago day of the ticket's first activity entry (the tables keep no created date),
 * else its completed date.
 */
function receivedDateSql(table: string, entityType: string): string {
  return `coalesce(${table}.received,
            (select (min(a.created_at) at time zone 'America/Chicago')::date from activity a
              where a.entity_type = ${entityType} and a.entity_id = ${table}.id),
            ${table}.completed_at)`;
}

function receivedSql(table: string, entityType: string): string {
  return `to_char(${receivedDateSql(table, entityType)}, 'YYYY-MM-DD') as received`;
}

async function loadHits(sql: Awaited<ReturnType<typeof getSql>>): Promise<CorrigoHit[]> {
  const jobs = await sql.query<{
    id: number;
    wo: string | null;
    status: string;
    customer: string | null;
    kind: string;
    duplicate_of: number | null;
    done: boolean;
    completed_at: string | null;
    ns_so: string | null;
    has_charges: boolean;
    received: string | null;
    po: string | null;
    issue: string | null;
    equipment: string | null;
    work_done: string | null;
    corrigo_net: string | null;
    invoiced: boolean;
    corrigo_id: string | null;
    merged_install_id: number | null;
    service_location: string | null;
  }>(
    `select id, wo, status, customer, kind, duplicate_of, done, service_location,
            to_char(completed_at, 'YYYY-MM-DD') as completed_at, ns_so,
            exists (select 1 from ticket_charges c where c.job_id = service_jobs.id) as has_charges,
            ${receivedSql("service_jobs", "service_jobs.kind")},
            po, issue, equipment, work_done, corrigo_net::text as corrigo_net, ${LIVE_INVOICE_SQL("service_jobs.id")} as invoiced, corrigo_id, merged_install_id
       from service_jobs
      where coalesce(wo, '') <> ''
      order by id asc`,
  );
  const pms = await sql.query<{
    id: number;
    wo: string | null;
    status: string;
    customer: string | null;
    done: boolean;
    completed_at: string | null;
    received: string | null;
    work_done: string | null;
    service_location: string | null;
  }>(
    `select id, wo, status, customer, done, to_char(completed_at, 'YYYY-MM-DD') as completed_at, work_done, service_location,
            ${receivedSql("pm_jobs", "'pm'")}
       from pm_jobs
      where coalesce(wo, '') <> ''
      order by id asc`,
  );
  const installs = await sql.query<{
    id: number;
    wo: string | null;
    status: string | null;
    customer: string;
    complete: boolean;
    completed_at: string | null;
    received: string | null;
    work_done: string | null;
  }>(
    // One hit per work order: an install project is found by any of its WOs. Each WO is dated by its own row (the
    // day it came onto the install), else by the install, so after the wrap an old project's WO isn't this cycle's.
    `select i.id, w.wo, i.equip_status as status, i.customer, i.complete, to_char(i.completed_at, 'YYYY-MM-DD') as completed_at, i.work_done,
            to_char(coalesce(
              (select x.received from install_work_orders x where x.install_id = i.id and x.wo = w.wo limit 1),
              ${receivedDateSql("i", "'install'")}), 'YYYY-MM-DD') as received
       from installs i join ${INSTALL_WOS_SQL} w on w.install_id = i.id
      where i.archived = false
      order by i.id asc`,
  );
  // A ticket an Admin merged into an install (10/30) is that install's: its WO and its Corrigo id find the install (or
  // the install it went into since, however many install merges on), never the hidden ticket. When that install was
  // archived, the ticket stays a hit of its own, so the row goes on nothing and is refused (applyCorrigoRows) instead of
  // opening a new ticket.
  const mergedIds = [...new Set(jobs.map((r) => r.merged_install_id).filter((id): id is number => id != null).map(Number))];
  const live = await liveInstallIds(sql, mergedIds);
  const liveIds = [...new Set(live.values())];
  const liveRows = liveIds.length
    ? await sql.query<{ id: number; customer: string; equip_status: string | null; complete: boolean; completed_at: string | null; work_done: string | null }>(
        `select t.id, t.customer, t.equip_status, t.complete, to_char(t.completed_at, 'YYYY-MM-DD') as completed_at, t.work_done
           from installs t
          where t.id = any($1::int[]) and t.archived = false`,
        [liveIds],
      )
    : [];
  const liveById = new Map(liveRows.map((t) => [Number(t.id), t]));
  const targets = new Map(
    [...live].flatMap(([mergedId, id]) => {
      const t = liveById.get(id);
      return t ? [[mergedId, t] as const] : [];
    }),
  );
  const installWos = await loadInstallWos(sql, [...installs.map((r) => r.id), ...[...targets.values()].map((t) => Number(t.id))]);
  const intoInstall = (r: (typeof jobs)[number]) => (r.merged_install_id == null ? undefined : targets.get(Number(r.merged_install_id)));
  return [
    ...jobs.filter((r) => !intoInstall(r)).map((r) => ({
      board: jobBoard(r.kind),
      id: r.id,
      status: r.status,
      customer: r.customer,
      wo: r.wo,
      duplicateOf: r.duplicate_of ?? null,
      done: !!r.done,
      completedAt: r.completed_at,
      billedSo: r.ns_so,
      hasCharges: !!r.has_charges,
      received: r.received,
      po: r.po,
      issue: r.issue,
      equipment: r.equipment,
      workDone: r.work_done,
      corrigoNet: r.corrigo_net == null ? null : Number(r.corrigo_net),
      invoiced: !!r.invoiced,
      corrigoId: r.corrigo_id,
      mergedInstallId: r.merged_install_id == null ? null : Number(r.merged_install_id),
      serviceLocation: r.service_location,
    })),
    ...jobs.flatMap((r) => {
      const t = intoInstall(r);
      if (!t) return [];
      const id = Number(t.id);
      return [
        {
          board: "install" as const,
          id,
          status: t.complete ? "Installed" : t.equip_status || "Not Ready",
          customer: t.customer,
          wo: r.wo,
          done: !!t.complete,
          completedAt: t.completed_at,
          // The day the ticket came in is its WO's day.
          received: r.received,
          wos: installWos.get(id) ?? [],
          workDone: t.work_done,
          corrigoId: r.corrigo_id,
          // The merged ticket's own Corrigo net: the preview shows it changing, and Confirm writes it there (11/15).
          corrigoNet: r.corrigo_net == null ? null : Number(r.corrigo_net),
        },
      ];
    }),
    ...pms.map((r) => ({
      board: "pm" as const,
      id: r.id,
      status: r.status,
      customer: r.customer,
      wo: r.wo,
      done: !!r.done,
      completedAt: r.completed_at,
      received: r.received,
      workDone: r.work_done,
      serviceLocation: r.service_location,
    })),
    ...installs.map((r) => ({
      board: "install" as const,
      id: r.id,
      status: r.complete ? "Installed" : r.status || "Not Ready",
      customer: r.customer,
      wo: r.wo,
      done: !!r.complete,
      completedAt: r.completed_at,
      received: r.received,
      wos: installWos.get(r.id) ?? [],
      workDone: r.work_done,
    })),
  ];
}

/**
 * Open installs (not archived, not complete; WOs or not), each with its machine models and work orders, and the
 * equipment catalog they are read with.
 */
async function loadOpenInstalls(sql: Sql): Promise<{ installs: OpenInstall[]; catalog: string[] }> {
  const catalog = (
    await sql.query<{ name: string }>("select name from directory_equipment where archived = false and coalesce(name, '') <> ''")
  ).map((r) => r.name);
  const rows = await sql.query<{
    id: number;
    customer: string;
    equip_status: string | null;
    completed_at: string | null;
    equipment: string | null;
    serial: string | null;
    power_voltage: string | null;
    machines: string | null;
    work_done: string | null;
  }>(
    `select id, customer, equip_status, to_char(completed_at, 'YYYY-MM-DD') as completed_at, equipment, serial, power_voltage, machines, work_done
       from installs
      where archived = false and complete = false
      order by id`,
  );
  const wos = await loadInstallWos(sql, rows.map((r) => r.id));
  const installs = rows.map((r): OpenInstall => {
    // The saved rows as saved: a row that is only a serial stays a row here (the install window folds it into the row
    // above), so an unknown unit is never guessed into a match.
    const saved = parseMachinesJson(r.machines);
    const { machines, typed } = saved.length ? { machines: saved, typed: false } : installMachines(r, catalog);
    // Each saved machine row names its machine on its own; a row that reads as nothing is an unknown unit.
    const each = machines.map((m) => exactMachines([m.equipment], catalog));
    const exact = typed ? exactMachines([r.equipment ?? ""], catalog) : each.every(Boolean) ? (each as string[][]).flat() : null;
    return {
      board: "install",
      id: r.id,
      status: r.equip_status || "Not Ready",
      customer: r.customer,
      wo: null,
      completedAt: r.completed_at,
      workDone: r.work_done,
      // Read exactly, so "2 x Bunn TB3" counts two and a loose or guessed name ("Cameo", "TB3 / ITCB") counts none.
      machines: exact ?? [],
      summary: machines.map((m) => m.equipment.trim()).filter(Boolean).join(", "),
      wos: wos.get(r.id) ?? [],
    };
  });
  return { installs, catalog };
}

async function findExistingHit(
  sql: Awaited<ReturnType<typeof getSql>>,
  matchKey: string,
  preferredBoard?: CorrigoBoard | null,
  fileCustomer?: string | null,
  wrapped?: boolean,
  today?: string,
  row?: { statusRaw: string | null; completedAt: string | null; fileCustomer?: string | null; serviceLocation?: string | null } | null,
): Promise<CorrigoHit | null> {
  if (!matchKey) return null;
  const hits = await loadHits(sql);
  const rolled = wrapped ?? deskHasWrapped(hits);
  const match = indexHits(hits).get(matchKey) ?? { unique: null, conflicts: [] };
  const group = [
    ...(match.unique ? [match.unique] : []),
    ...match.conflicts,
  ]
    .filter((h, i, all) => all.findIndex((x) => x.board === h.board && x.id === h.id) === i)
    // A ticket at another Corrigo service location is another job (12/1): a row Confirm looks up by its number never
    // goes on it. Neither does a ticket of another customer, below (a differing customer's update is only ever the
    // preview's row, ticked by the person).
    .filter((h) => customerFitsHit(h, { account: fileCustomer, customer: row?.fileCustomer, location: row?.serviceLocation }));
  const attachable = preferFileCustomerInstalls(attachableHits(group, fileCustomer, rolled, today, row), fileCustomer);
  // Of those, another customer's ticket is left alone (after the wrap rules, which count every customer on the number).
  const names = { account: fileCustomer, customer: row?.fileCustomer ?? fileCustomer };
  return pickKeeper(attachable.filter((h) => h.board === "install" || !customerDiffers(h.customer, names)), preferredBoard);
}

/**
 * The account a name is, exactly (Grok's rule through Chuy, 10/28; it replaces adding an account for every new name):
 * a locked clean-list name first, then a live account by its exact name (case and spacing aside). A ServiceChannel id
 * at the end is dropped. A removed account and anything else: null. Walk-In is the existing "Walk - In"
 * account when that row is on the list; it is never created here.
 */
export async function accountNameFor(sql: Pick<Sql, "query">, raw: string | null | undefined): Promise<string | null> {
  const name = stripServiceChannelId(raw);
  if (!name) return null;
  if (isWalkIn(name)) return walkInAccountName(sql);
  const locked = await lockedNameFor(sql as Sql, name);
  if (locked) return locked;
  const hit = await sql.query<{ name: string }>(
    `select name from directory_customers
      where archived = false and lower(regexp_replace(btrim(name), '\\s+', ' ', 'g')) = $1
      order by id limit 1`,
    [nameKey(name)],
  );
  return hit[0]?.name ?? null;
}

/** Every account, for matching a file's names exactly. */
async function loadAccountIndex(sql: Pick<Sql, "query">): Promise<AccountIndex> {
  const rows = await sql.query<{ name: string; archived: boolean; name_locked: boolean; walk_in: boolean }>(
    "select name, archived, name_locked, walk_in from directory_customers order by id",
  );
  return accountIndex(rows.map((r) => ({ name: r.name, archived: !!r.archived, locked: !!r.name_locked, walkIn: r.walk_in === true })));
}

/**
 * The account each preview row is written with (exact names only), and the rows that need one picked. An install the
 * row goes on keeps its own name; an update with no exact match keeps its ticket's account unless that is Walk-In.
 */
export function withAccounts(rows: CorrigoPreviewRow[], records: CorrigoRecord[], idx: AccountIndex): CorrigoPreviewRow[] {
  const byKey = new Map(records.map((r) => [r.rowKey ?? r.matchKey, r]));
  return rows.map((row) => {
    if (row.action === "skip") return row;
    const rec = byKey.get(row.rowKey ?? row.matchKey) ?? { customer: row.fileCustomer, serviceLocation: row.serviceLocation ?? null };
    const acct = resolveRowAccount(rec, row.existingCustomer, idx);
    // A new install's option names the account the file matched exactly.
    const installOptions = row.installOptions?.map((o) => (o.id == null && !o.newFrom ? { ...o, customer: acct.name } : o)) ?? null;
    const own = row.board === "install" && !!row.customer && (row.byAccount || (!!row.existingCustomer && row.customer === row.existingCustomer));
    if (own && !isWalkIn(row.customer)) return { ...row, installOptions, account: { status: "kept" as const, name: row.customer, note: null }, needsReview: false };
    const site = walkInBoard(row.board);
    const blocked = !!acct.name && !!site && isWalkIn(acct.name);
    const account = blocked ? { ...acct, note: walkInSiteRefusal(site, acct.name) } : acct;
    return { ...row, installOptions, customer: acct.name, account, needsReview: !acct.name || blocked };
  });
}

/** A PM, install or TLC cannot be filed on Walk - In. A service ticket can. */
function walkInBoard(board: string): WalkInSite | null {
  if (board === "pm" || board === "install" || board === "tlc") return board;
  return null;
}

async function logCorrigo(
  sql: Awaited<ReturnType<typeof getSql>>,
  board: CorrigoBoard,
  id: number,
  actor: string,
  detail: string,
) {
  await sql.query(
    `insert into activity (entity_type, entity_id, actor_name, action, detail)
     values ($1, $2, $3, 'corrigo', $4)`,
    [board === "tlc" ? "tlc" : board, id, actor, detail],
  );
}

function completedLog(date: ReturnType<typeof completedOnUpdate>, desk: string | null, file: string | null): string {
  if (date.change === "moved") return ` · completed ${desk} → ${file}`;
  if (date.change === "set") return ` · completed ${file}`;
  if (date.change === "cleared") return ` · completed ${desk} → (cleared, reopened)`;
  if (date.change === "billed") {
    return ` · completed kept ${desk || "no date"} (billed; ${file ? `Corrigo says ${file}` : "Corrigo reopened it"})`;
  }
  return "";
}

/** An update keeps the ticket's own spelling (WO-0870) when it is the same number. */
function storedWo(current: string | null, wo: string): string {
  return current && woMatchKey(current) === woMatchKey(wo) ? current : wo;
}

const recordInput = z.object({
  rawWo: z.string(),
  matchKey: z.string().regex(/^\d+$/),
  rowKey: z.string().max(400).optional(),
  canonicalWo: z.string(),
  technician: z.string().nullable(),
  completedAt: z.string().nullable(),
  completedRaw: z.string().nullable(),
  workDone: z.string().nullable(),
  statusRaw: z.string().nullable(),
  issue: z.string().nullable(),
  customer: z.string().nullable(),
  po: z.string().nullable(),
  callType: z.string().nullable(),
  equipment: z.string().nullable().optional(),
  serviceLocation: z.string().max(300).nullable().optional(),
  contact: z.string().max(200).nullable().optional(),
  phone: z.string().max(80).nullable().optional(),
  createdAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  priority: z.string().max(60).nullable().optional(),
  corrigoId: z.string().max(80).nullable().optional(),
  total: z.number().nullable().optional(),
});

/**
 * The browser reads the file and sends only these fields, a chunk at a time (Vercel refuses a request over ~4.5 MB).
 * It settles the install rows over the whole file again (settleInstallRows), so a later chunk's row sees what an
 * earlier chunk's row puts on an install.
 */
const previewInput = z.object({
  records: z.array(recordInput).max(2000),
});

export async function previewCorrigoRecords(sql: Sql, records: CorrigoRecord[]): Promise<CorrigoPreviewPart> {
  const hits = await loadHits(sql);
  const wrapped = deskHasWrapped(hits);
  const today = todayChicago();
  const index = indexHits(hits);
  // Corrigo's own work order id, when the report has one, finds its ticket whatever the WO number.
  const byCorrigoId = new Map(hits.filter((h) => h.corrigoId?.trim() && !h.duplicateOf).map((h) => [h.corrigoId!.trim(), h]));
  const { installs, catalog } = await loadOpenInstalls(sql);
  const accounts = await loadAccountIndex(sql);
  // Rows are applied in order: a second row for one install adds its WO to the first row's.
  const rows = withAccounts(
    settleInstallRows(
      withoutVisitWos(
        records.map((rec) => {
          const byId = rec.corrigoId?.trim() ? byCorrigoId.get(rec.corrigoId.trim()) : undefined;
          const match = byId ? { unique: byId, conflicts: [] } : (index.get(rec.matchKey) ?? { unique: null, conflicts: [] });
          // The account the row's customer names, so a ticket filed under it is the row's customer's (12/1).
          const fileAccount = resolveRowAccount(rec, null, accounts).name;
          return resolvePreviewRow(rec, match, { wrapped, today, installs, catalog, fileAccount, byCorrigoId: !!byId });
        }),
      ),
    ),
    records,
    accounts,
  );
  // A pre-install visit's other way (the install ticket) gets its account read the same way.
  for (const r of rows) if (r.preInstall) r.preInstall = { ...r.preInstall, asInstall: withAccounts([r.preInstall.asInstall], records, accounts)[0]! };
  // So does a reused number's new ticket (12/1).
  for (const r of rows) if (r.reusedNumber) r.reusedNumber = { ...r.reusedNumber, asNew: withAccounts([r.reusedNumber.asNew], records, accounts)[0]! };
  // One number for two customers in this file (12/1: WO-1123): when another row claims the ticket as its own
  // customer's, the row that differs is a new ticket, still unticked.
  const claimed = new Set(rows.filter((r) => r.action === "update" && r.jobId != null && !r.reusedNumber).map((r) => `${r.board}:${r.jobId}`));
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (!r.reusedNumber || !claimed.has(`${r.board}:${r.jobId}`)) continue;
    const text = `${r.reusedNumber.note}, and another row of this file is that ticket's own. Left unticked: tick it to add it as a new ticket`;
    rows[i] = { ...r.reusedNumber.asNew, holdBack: true, descriptionNotes: [...(r.reusedNumber.asNew.descriptionNotes ?? []), { text, warn: true }] };
  }
  const unmapped = [
    ...new Set(rows.map((r) => r.statusUnmapped).filter((s): s is string => !!s)),
  ];
  return {
    updateCount: rows.filter((r) => r.action === "update").length,
    createCount: rows.filter((r) => r.action === "create").length,
    skipped: rows.filter((r) => r.action === "skip").length,
    conflictCount: rows.filter((r) => !!r.conflictIds?.length).length,
    wrapCount: rows.filter((r) => r.wrapRepeat).length,
    unmapped,
    rows,
  };
}

/** The Corrigo import is Admin only (10/28): the preview and the write both check. */
export async function requireCorrigoAdmin(sql: Sql, userId: string) {
  if (!(await canReviewNames(sql, userId))) throw new Error("Only an Admin can import a Corrigo report.");
}

export const previewCorrigoImport = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: z.infer<typeof previewInput>) => previewInput.parse(d))
  .handler(async ({ data, context }) => {
    const sql = await ready();
    await requireCorrigoAdmin(sql, context.userId);
    return previewCorrigoRecords(sql, data.records);
  });

const applyRow = z.object({
  wo: z.string(),
  rawWo: z.string().optional(),
  matchKey: z.string().optional(),
  /** A reused number's new ticket (12/1): written as a new ticket, never put on a ticket with its number. */
  newTicket: z.boolean().optional(),
  canonicalWo: z.string().optional(),
  matchNote: z.string().nullable().optional(),
  customer: z.string().nullable(),
  fileCustomer: z.string().nullable().optional(),
  existingCustomer: z.string().nullable().optional(),
  fileWalkIn: z.boolean().optional(),
  action: z.enum(["update", "create", "skip"]),
  board: z.enum(["service", "tlc", "pm", "install"]).optional(),
  boardLabel: z.string().nullable().optional(),
  jobId: z.number().nullable(),
  oldStatus: z.string().nullable(),
  newStatus: z.string(),
  statusUnmapped: z.string().nullable(),
  statusRaw: z.string().nullable(),
  technician: z.string().nullable(),
  completedAt: z.string().nullable(),
  completedRaw: z.string().nullable().optional(),
  workDone: z.string().nullable(),
  workDoneFill: z.string().nullable().optional(),
  workDoneFrom: z.string().nullable().optional(),
  issue: z.string().nullable(),
  wrapRepeat: z.boolean().optional(),
  shared: z.string().nullable().optional(),
  byEquipment: z.boolean().optional(),
  byAccount: z.boolean().optional(),
  installNewFrom: z.string().regex(/^\d+$/).nullable().optional(),
  installSiblings: z
    .array(z.object({ wo: z.string(), status: z.string().nullable(), completedAt: z.string().nullable() }))
    .max(200)
    .nullable()
    .optional(),
  conflictIds: z
    .array(z.object({ board: z.enum(["service", "tlc", "pm", "install"]), id: z.number() }))
    .nullable()
    .optional(),
  // 10/28: what else a row writes. Each is checked again here; the preview only shows it.
  po: z.string().max(120).nullable().optional(),
  poChange: z.object({ from: z.string().nullable(), to: z.string().max(120) }).nullable().optional(),
  issueChange: z.object({ from: z.string().nullable(), to: z.string().max(20000) }).nullable().optional(),
  equipmentChange: z.object({ from: z.string().nullable(), to: z.string().max(4000) }).nullable().optional(),
  createdAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  serviceLocation: z.string().max(300).nullable().optional(),
  contact: z.string().max(200).nullable().optional(),
  phone: z.string().max(80).nullable().optional(),
  corrigoId: z.string().max(80).nullable().optional(),
  corrigoNet: z.number().nullable().optional(),
  callTypeValue: z.string().max(60).nullable().optional(),
  visitInstallId: z.number().int().nullable().optional(),
  visitFromInstall: z.object({ installIds: z.array(z.number().int()).max(20), matchKey: z.string().max(40) }).nullable().optional(),
  urgency: z.string().max(30).nullable().optional(),
});

const applyInput = z.object({
  rows: z.array(applyRow).max(2000),
});

/** " · Corrigo net $300.00 → $465.00" when Corrigo's total changed the saved one (11/15). */
function netLog(before: string | number | null | undefined, after: number | null | undefined): string {
  if (after == null) return "";
  const was = before == null || before === "" ? null : Number(before);
  if (was != null && Math.abs(was - after) <= 0.005) return "";
  return ` · Corrigo net ${was == null ? "none" : `$${was.toFixed(2)}`} → $${after.toFixed(2)}`;
}

/**
 * The Corrigo net on tickets merged into this install (or one merged into it since) under this WO (11/15): reference
 * only, never charges or invoices. Only this install's, and only tickets from the file row's WO run (WO numbers started
 * over in July 2026), so an older WO with the same number is left alone. Each logs the change.
 */
async function refreshMergedTicketNet(sql: Sql, installId: number, matchKey: string, net: number, day: string | null, actor: string) {
  const digits = matchKey.replace(/\D/g, "");
  if (!digits) return;
  const merged = await sql.query<{ id: number; wo: string | null; merged_install_id: number; received: string | null; corrigo_net: string | null }>(
    `select id, wo, merged_install_id, to_char(received, 'YYYY-MM-DD') as received, corrigo_net::text as corrigo_net
       from service_jobs where merged_install_id is not null and wo like $1 and corrigo_net is distinct from $2::numeric`,
    [`%${digits}%`, net],
  );
  const live = await liveInstallIds(sql, [...new Set(merged.map((m) => Number(m.merged_install_id)))]);
  for (const m of merged) {
    if (woMatchKey(m.wo ?? "") !== matchKey || live.get(Number(m.merged_install_id)) !== installId || !sameWoRun(m.received, day)) continue;
    await sql.query("update service_jobs set corrigo_net = $2::numeric, updated_at = now() where id = $1", [m.id, net]);
    await logCorrigo(sql, "service", Number(m.id), actor, `Corrigo import · ${m.wo}${netLog(m.corrigo_net, net)} (merged into install #${installId})`);
  }
}

/**
 * A pre-install visit's WO comes off each live install it is on (11/14): it is its ticket's now. The install keeps its
 * status and dates; the next WO becomes its first. A WO only in installs.wo (no row) comes off too.
 */
async function moveVisitWo(sql: Sql, row: z.infer<typeof applyRow>, wo: string, actor: string) {
  const from = row.visitFromInstall;
  if (!from) return;
  for (const installId of from.installIds) {
    const live = (await sql.query<{ archived: boolean }>("select archived from installs where id = $1", [installId]))[0];
    if (!live || live.archived) continue;
    const has = ((await loadInstallWos(sql, [installId])).get(installId) ?? []).some((w) => w.matchKey === from.matchKey);
    if (!has) continue;
    const primary = await dropInstallWo(sql, installId, from.matchKey);
    await logCorrigo(sql, "install", installId, actor, `${wo} moved to its own ticket: a pre-install visit` + (primary ? ` · ${primary} is the first WO now` : ""));
  }
}

export async function applyCorrigoRows(
  sql: Sql,
  input: z.infer<typeof applyRow>[],
  actor: string,
): Promise<CorrigoApplyResult> {
  // A visit's WO comes off its install before the install's own rows are written, as the preview counted (11/14).
  const visitMove = (r: z.infer<typeof applyRow>) => r.action !== "skip" && !!r.visitFromInstall;
  const rows = [...input.filter(visitMove), ...input.filter((r) => !visitMove(r))];
  let updated = 0;
  let created = 0;
  const review: CorrigoApplyResult["review"] = [];
  const refused: NonNullable<CorrigoApplyResult["refused"]> = [];
  const heldPairs = new Map<string, HeldReview>();
  const holdKey = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  const rememberHold = (keeperId: number, extraId: number, reason: string, perRowExtra: number) => {
    const key = holdKey(keeperId, extraId);
    if (!heldPairs.has(key)) heldPairs.set(key, { keeperId, extraId, reason, perRowExtra });
  };

  const hitsForWrap = await loadHits(sql);
  const wrapped = deskHasWrapped(hitsForWrap);
  const today = todayChicago();
  let wrapRepeat = false;
  let shared: string | null = null;

  function maybeReview(
    board: CorrigoBoard,
    id: number,
    wo: string,
    customer: string | null,
    status: string,
    technician: string | null,
    closed: boolean,
    created = false,
  ) {
    const reason = corrigoReviewReason({ created, closed, wrapRepeat });
    if (!reason) return;
    const note = reason === "wrap" && shared ? { note: shared } : {};
    const cur = review.find((r) => r.entityType === board && r.id === id);
    if (cur) {
      if (reason === "wrap") Object.assign(cur, { reason, ...note });
      return;
    }
    review.push({ id, wo, customer, status, technician, entityType: board, reason, created, ...note });
  }

  for (const row of rows) {
    if (row.action === "skip") continue;
    const wo = row.canonicalWo || row.wo;
    let board = (row.board ?? "service") as CorrigoBoard;
    const matchKey = row.matchKey || woMatchKey(wo);
    let action = row.action;
    let jobId = row.jobId;
    wrapRepeat = !!row.wrapRepeat;
    shared = row.shared ?? null;
    // The row goes on an open install picked for the account (by equipment or not), not on one with its WO.
    const picked = !!(row.byAccount || row.byEquipment);
    if (action === "update" && !jobId && board === "install" && row.installNewFrom) {
      // The new install an earlier row of this import opened (this chunk or an earlier one): the one with its WO.
      const opened = await sql.query<{ id: number }>(
        `select w.install_id as id from install_work_orders w join installs i on i.id = w.install_id
          where i.archived = false and w.match_key = $1 order by w.install_id desc limit 1`,
        [row.installNewFrom],
      );
      if (opened[0]) jobId = opened[0].id;
      else action = "create";
    }
    if (action === "update" && jobId && board === "install") {
      // A picked install archived, completed or moved to another account since the preview, or a WO taken off its
      // install since: open a new one (or find the WO's install), as a fresh preview would. Another WO added to the
      // picked install since is fine: an install project carries several.
      const now = (
        await sql.query<{ customer: string; archived: boolean; complete: boolean }>("select customer, archived, complete from installs where id = $1", [
          jobId,
        ])
      )[0];
      const sameAccount = (name: string) =>
        customersStrictlyMatch(name, row.fileCustomer ?? row.customer) ||
        (!!row.existingCustomer && name.trim().toLowerCase() === row.existingCustomer.trim().toLowerCase());
      // A project an earlier row of this file installed (the preview showed it Installed) is still the one.
      const gone = picked
        ? !now || now.archived || (now.complete && row.oldStatus !== "Installed") || !sameAccount(now.customer)
        : !((await loadInstallWos(sql, [jobId])).get(jobId) ?? []).some((w) => w.matchKey === matchKey);
      if (gone) {
        action = "create";
        jobId = null;
      }
    }
    if (!row.newTicket && (action === "create" || (action === "update" && !jobId))) {
      const hit = await findExistingHit(sql, matchKey, board, row.customer, wrapped, row.createdAt || today, row);
      // A pre-install visit never goes on an install, even the one its WO is on (11/14): it's a ticket of its own.
      const visit = !!row.visitFromInstall || row.visitInstallId != null;
      if (hit && !(visit && hit.board === "install")) {
        action = "update";
        jobId = hit.id;
        board = hit.board;
      }
    }
    // A ticket an Admin merged into an install (10/30), from a preview read before the merge or one whose install was
    // archived: the row goes on that install (or the one it was merged into since), never on the hidden ticket, and
    // never opens a new one. An archived install takes nothing.
    if (action === "update" && jobId && (board === "service" || board === "tlc")) {
      const ticketId = jobId;
      const into = await mergedInstallTarget(sql, jobId);
      if (into) {
        if (into.liveInstallId == null) {
          refused.push({
            wo,
            customer: (row.customer ?? "").trim() || null,
            reason: `Its ticket was merged into install #${into.installId}, which was archived: nothing written`,
          });
          continue;
        }
        board = "install";
        jobId = into.liveInstallId;
        // The merged ticket's billing is still its own (10/30): its Corrigo net follows Corrigo too (11/15).
        if (row.corrigoNet != null) {
          await sql.query("update service_jobs set corrigo_net = $2::numeric, updated_at = now() where id = $1 and corrigo_net is distinct from $2::numeric", [
            ticketId,
            row.corrigoNet,
          ]);
        }
      }
    }
    // Exact account names only, and never a new account (10/28). A locked clean-list name wins over the file's spelling.
    const typed = (row.customer ?? "").trim() || null;
    // A new install in place of a picked one that is gone carries that install's name: the file's own account then.
    const chosen =
      (typed ? await accountNameFor(sql, typed) : null) ??
      (action === "create" && board === "install" && picked ? await accountNameFor(sql, row.fileCustomer) : null);
    if (action === "create" && !chosen) {
      refused.push({
        wo,
        customer: typed,
        reason: typed && !isWalkIn(typed) ? `No account is named "${typed}" (the import never adds one)` : "Walk - In isn't on the customer list. The import doesn't add it.",
      });
      continue;
    }
    /** An update keeps the ticket's own account when the row has no exact one, unless that would leave it on Walk-In. */
    const accountFor = (current: string | null): string | null | undefined => {
      if (chosen) return chosen;
      // Walk-In first: a row that says Walk-In on a ticket that is on Walk-In is refused, never kept (10/28 review).
      if (!current?.trim() || isWalkIn(current)) {
        refused.push({
          wo,
          customer: typed,
          reason: isWalkIn(typed) || isWalkIn(current) ? "Walk - In isn't on the customer list. The import doesn't add it." : "The ticket has no account: pick the real one",
        });
        return undefined;
      }
      return current;
    };

    if (action === "update" && jobId) {
      if (board === "pm") {
        const cur = await sql.query<{
          id: number;
          status: string;
          technician: string | null;
          work_done: string | null;
          completed_at: string | null;
          customer: string | null;
          wo: string | null;
        }>(
          `select id, status, technician, work_done, to_char(completed_at, 'YYYY-MM-DD') as completed_at, customer, wo
             from pm_jobs where id = $1`,
          [jobId],
        );
        if (!cur[0]) continue;
        const keptWo = storedWo(cur[0].wo, wo);
        const status = boardStatus("pm", row.statusRaw, row.completedAt, cur[0].status).status;
        const technician = row.technician || cur[0].technician;
        // Corrigo's Work Done when the file has it; else a blank Description of work takes the Problem Description (11/10).
        // The blank check is in the statement, so text typed since the preview stays. A cut-off fill the preview saw
        // (workDoneFrom) takes the fuller text only while it is still exactly that.
        const workDone = row.workDone?.trim() || null;
        const reopened = corrigoReopens("pm", row.statusRaw, row.completedAt, cur[0].status, row.completedRaw);
        const date = completedOnUpdate(row.completedAt, cur[0].completed_at, null, reopened);
        const completedAt = date.value;
        const customer = accountFor(cur[0].customer);
        if (customer === undefined) continue;
        const site = walkInSiteRefusal("pm", customer);
        if (site) {
          refused.push({ wo, customer: typed, reason: site });
          continue;
        }
        const done = CLOSED_PM.has(status);
        const pmWritten = await sql.query<{ id: number }>(
          `update pm_jobs set
              technician = $2, completed_at = $3, work_done = coalesce(nullif(btrim($4::text), ''), case when coalesce(btrim(work_done), '') = '' then $12::text when $13::text is not null and work_done = $13::text then $12::text else work_done end), status = $5,
              wo = $6, done = $7, customer = $8,
              service_location = coalesce($9, service_location), corrigo_id = coalesce($10, corrigo_id),
              received = coalesce(received, $11::date),
              updated_at = now()
            where id = $1 and moved_job_id is null
          returning id`,
          [jobId, technician, completedAt, workDone, status, keptWo, done, customer, row.serviceLocation ?? null, row.corrigoId ?? null, row.createdAt ?? null, row.workDoneFill ?? null, row.workDoneFrom ?? null],
        ).then((r) => r.length);
        if (!pmWritten) {
          // Moved to a service ticket since the preview (11/18): its WO is on the ticket now. Preview again.
          refused.push({ wo, customer: typed, reason: `PM #${jobId} was moved to a service ticket since the preview. Preview the file again.` });
          continue;
        }
        await logCorrigo(
          sql,
          "pm",
          jobId,
          actor,
          `Corrigo import · ${keptWo}${completedLog(date, cur[0].completed_at, row.completedAt)}${customerLog(cur[0].customer, customer)}`,
        );
        updated += 1;
        maybeReview("pm", jobId, keptWo, customer, status, technician, done);
        continue;
      }

      if (board === "install") {
        const cur = await sql.query<{
          id: number;
          equip_status: string | null;
          technician: string | null;
          work_done: string | null;
          completed_at: string | null;
          customer: string;
          wo: string | null;
          complete: boolean;
          customer_locked_at: unknown;
        }>(
          `select id, equip_status, technician, work_done, to_char(completed_at, 'YYYY-MM-DD') as completed_at, customer, wo, complete,
                  customer_locked_at
             from installs where id = $1 and archived = false`,
          [jobId],
        );
        if (!cur[0]) continue;
        const wos = (await loadInstallWos(sql, [jobId])).get(jobId) ?? [];
        const keptWo = wos.find((w) => w.matchKey === matchKey)?.wo ?? storedWo(cur[0].wo, wo);
        const current = cur[0].complete ? "Installed" : cur[0].equip_status || "Not Ready";
        // The same steps as the preview (settleInstallRows): with two or more WOs, the last one completed installs it.
        const next = installStatusFromCorrigo(
          { status: current, completedAt: cur[0].completed_at, wos: withSiblingWos(wos, row.installSiblings, matchKey) },
          { matchKey, canonicalWo: keptWo, statusRaw: row.statusRaw, completedAt: row.completedAt },
        );
        const equipStatus = next.status;
        const technician = row.technician || cur[0].technician;
        // As on a PM: the first WO fills a blank Description of work, and later WOs on the install don't add theirs.
        const workDone = row.workDone?.trim() || null;
        const date = next.date;
        const completedAt = next.completedAt;
        // A customer the owner locked stays as it is.
        const named = cur[0].customer_locked_at ? cur[0].customer : accountFor(cur[0].customer);
        if (named === undefined) continue;
        const customer = named ?? cur[0].customer;
        const site = walkInSiteRefusal("install", customer);
        if (site) {
          refused.push({ wo, customer: typed, reason: site });
          continue;
        }
        const complete = equipStatus === "Installed";
        // installs.wo stays the project's first WO.
        const primary = cur[0].wo?.trim() || keptWo;
        const writeInstall = (q: Sql) =>
          q.query(
            `update installs set
                technician = $2, completed_at = $3, work_done = coalesce(nullif(btrim($4::text), ''), case when coalesce(btrim(work_done), '') = '' then $9::text when $10::text is not null and work_done = $10::text then $9::text else work_done end), equip_status = $5,
                wo = $6, complete = $7, customer = $8, updated_at = now()
              where id = $1`,
            [jobId, technician, completedAt, workDone, equipStatus, primary, complete, customer, row.workDoneFill ?? null, row.workDoneFrom ?? null],
          );
        const turned = complete && !cur[0].complete;
        let unitsMoved: Awaited<ReturnType<typeof moveInstallUnits>> | null = null;
        if (turned) {
          // Installed in Corrigo (M5): the row, its units on a new account, and the install's pulled warehouse records,
          // as one step. A failure writes nothing for the row, which goes on the refused list, and the import carries on.
          try {
            await oneStep(
              sql,
              async (tx) => {
                await writeInstall(tx);
                if (customer !== cur[0].customer) unitsMoved = await moveInstallUnits(tx, jobId, cur[0].customer, customer);
                await installedStep(tx, jobId, null, null);
              },
              { actor },
            );
          } catch (e) {
            refused.push({
              wo,
              customer: typed,
              reason: `Installed in Corrigo, but its warehouse records couldn't move: ${e instanceof Error ? e.message : String(e)}. Nothing written.`,
            });
            continue;
          }
        } else {
          await writeInstall(sql);
        }
        await recordInstallWo(sql, jobId, { wo: keptWo, status: row.statusRaw, completedAt: row.completedAt, source: "corrigo", addedBy: actor });
        // A new customer takes the install's own account units with it, as the install window does.
        if (!turned && customer !== cur[0].customer) unitsMoved = await moveInstallUnits(sql, jobId, cur[0].customer, customer);
        // Completed in Corrigo: the install's new units take its date as their Install date (11/18). Corrigo fields as they were.
        if (complete) await fillInstallDatesFor(sql, jobId, actor);
        const added = !wos.some((w) => w.matchKey === matchKey);
        await logCorrigo(
          sql,
          "install",
          jobId,
          actor,
          `Corrigo import · ${keptWo}${completedLog(date, cur[0].completed_at, row.completedAt)}` +
            (row.byEquipment ? " · matched by account and equipment" : picked ? " · picked by account" : "") +
            (next.wos.length > 1 ? ` · ${next.done} of ${next.wos.length} work orders completed` : "") +
            (unitsMoved?.moved.length ? ` · moved to ${customer}: ${unitsMoved.moved.join(", ")}` : ""),
        );
        // A ticket merged into an install keeps its own billing (10/30), so its Corrigo net follows Corrigo (11/15).
        if (row.corrigoNet != null) await refreshMergedTicketNet(sql, jobId, matchKey, row.corrigoNet, row.createdAt || row.completedAt || null, actor);
        updated += 1;
        maybeReview(
          "install",
          jobId,
          keptWo,
          customer,
          equipStatus,
          technician,
          complete,
        );
        if (picked) {
          // For Review names the install the row went on, and its other work orders.
          const item = review.find((r) => r.entityType === "install" && r.id === jobId);
          const others = next.wos.filter((w) => woMatchKey(w.wo) !== matchKey).map((w) => w.wo);
          const note = `${keptWo} ${added ? "added to" : "on"} install #${jobId}${others.length ? ` with ${others.join(", ")}` : ""}`;
          if (item && !item.note) item.note = note;
        }
        continue;
      }

      const cur = await sql.query<{
        id: number;
        kind: string;
        status: string;
        technician: string | null;
        work_done: string | null;
        completed_at: string | null;
        customer: string | null;
        wo: string | null;
        ns_so: string | null;
        corrigo_net: string | null;
      }>(
        `select id, kind, status, technician, work_done, to_char(completed_at, 'YYYY-MM-DD') as completed_at, customer, wo, ns_so,
                corrigo_net::text as corrigo_net
           from service_jobs where id = $1`,
        [jobId],
      );
      if (!cur[0]) continue;
      const keptWo = storedWo(cur[0].wo, wo);
      const status = boardStatus(jobBoard(cur[0].kind), row.statusRaw, row.completedAt, cur[0].status).status;
      const technician = row.technician || cur[0].technician;
      const workDone = row.workDone?.trim() || null;
      const reopened = corrigoReopens(jobBoard(cur[0].kind), row.statusRaw, row.completedAt, cur[0].status, row.completedRaw);
      const date = completedOnUpdate(row.completedAt, cur[0].completed_at, cur[0].ns_so, reopened);
      const completedAt = date.value;
      const customer = accountFor(cur[0].customer);
      if (customer === undefined) continue;
      const site = cur[0].kind === "tlc" ? walkInSiteRefusal("tlc", customer) : null;
      if (site) {
        refused.push({ wo, customer: typed, reason: site });
        continue;
      }
      const done = CLOSED_CALL.has(status);
      const jobBoardKind = jobBoard(cur[0].kind);
      // P.O., issue and equipment as Corrigo has them now (10/28). A ticket billed or invoiced since the preview keeps its P.O.
      const saved = (
        await sql.query<{ po_written: boolean }>(
          `update service_jobs set
              technician = $2,
              -- An SO saved since the read above keeps its billing date.
              completed_at = case when nullif(btrim(ns_so), '') is null then $3::date else completed_at end,
              work_done = coalesce(nullif(btrim($4::text), ''), work_done), status = $5,
              wo = $6, done = $7, customer = $8,
              po = case when $9::text is not null and nullif(btrim(ns_so), '') is null and not ${LIVE_INVOICE_SQL("service_jobs.id")}
                          and ${UNCHANGED_SINCE_READ("service_jobs", "$1")} then $9::text else po end,
              issue = coalesce($10::text, issue),
              equipment = coalesce($11::text, equipment),
              service_location = coalesce($12::text, service_location),
              corrigo_id = coalesce($13::text, corrigo_id),
              corrigo_net = coalesce($14::numeric, corrigo_net),
              contact = coalesce(nullif(btrim(contact), ''), $15::text),
              phone = coalesce(nullif(btrim(phone), ''), $16::text),
              received = coalesce(received, $17::date),
              -- A pre-install visit links to its install once (11/14); a link already made stays.
              visit_install_id = coalesce(visit_install_id, (select i.id from installs i where i.id = $18::int and not i.archived)),
              updated_at = now()
            where id = $1 and merged_install_id is null
              -- Moved back to its PM since the preview (11/18): the ticket is closed and its WO is on the PM again.
              and not exists (select 1 from pm_ticket_moves m where m.job_id = $1 and m.undone_at is not null)
          returning ($9::text is not null and po is not distinct from $9::text) as po_written`,
          [
            jobId,
            technician,
            completedAt,
            workDone,
            status,
            keptWo,
            done,
            customer,
            row.poChange?.to ?? null,
            row.issueChange?.to ?? null,
            row.equipmentChange?.to ?? null,
            row.serviceLocation ?? null,
            row.corrigoId ?? null,
            row.corrigoNet ?? null,
            row.contact ?? null,
            row.phone ?? null,
            row.createdAt ?? null,
            row.visitInstallId ?? null,
          ],
        )
      )[0];
      // Moved to another account by the file (11/21): its machines on the old one aren't its machines any more.
      if (saved) await dropOffAccountTicketUnits(sql, jobId, cur[0].customer);
      if (!saved) {
        // Merged into an install after the check above (10/30): nothing went onto the hidden ticket. Importing the file
        // again puts the row on the install.
        const into = await mergedInstallTarget(sql, jobId);
        refused.push({
          wo,
          customer: typed,
          reason: into
            ? `Its ticket was merged into install #${into.installId} during the import: import the file again`
            : (await sql.query("select 1 from pm_ticket_moves where job_id = $1 and undone_at is not null limit 1", [jobId])).length
              ? "Its ticket was moved back to PM since the preview. Preview the file again."
              : "The ticket is no longer on the list",
        });
        continue;
      }
      await logCorrigo(
        sql,
        jobBoardKind,
        jobId,
        actor,
        (status !== cur[0].status ? `${cur[0].status} → ${status} · ${keptWo}` : `Corrigo import · ${keptWo}`) +
          completedLog(date, cur[0].completed_at, row.completedAt) +
          customerLog(cur[0].customer, customer) +
          (row.poChange && saved?.po_written ? ` · P.O. ${row.poChange.from || "none"} → ${row.poChange.to}` : "") +
          (row.issueChange ? " · issue refreshed" : "") +
          (row.equipmentChange ? " · equipment refreshed" : "") +
          netLog(cur[0].corrigo_net, row.corrigoNet),
      );
      for (const extra of row.conflictIds ?? []) {
        if (wrapRepeat) break;
        if ((extra.board === "service" || extra.board === "tlc") && extra.id !== jobId) {
          const outcome = await tryMergeServiceDuplicate(sql, jobId, extra.id, actor);
          if (typeof outcome === "object" && outcome.result === "held") {
            rememberHold(outcome.keeperId, outcome.extraId, outcome.reason, extra.id);
          }
        }
      }
      await moveVisitWo(sql, row, keptWo, actor);
      updated += 1;
      maybeReview(jobBoardKind, jobId, keptWo, customer, status, technician, done);
    } else if (action === "create") {
      // Corrigo's created date, or blank (the preview flags it): never the import day (10/28).
      const received = row.createdAt || null;
      const customer = chosen!;
      const site = walkInBoard(board);
      const blocked = site ? walkInSiteRefusal(site, customer) : null;
      if (blocked) {
        refused.push({ wo, customer: typed, reason: blocked });
        continue;
      }

      if (board === "pm") {
        const status = boardStatus("pm", row.statusRaw, row.completedAt, null).status;
        const done = CLOSED_PM.has(status);
        const inserted = await sql.query<{ id: number }>(
          `insert into pm_jobs (customer, received, status, technician, wo, work_done, completed_at, style, done, service_location, corrigo_id)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           returning id`,
          [
            customer,
            received,
            status,
            row.technician,
            wo,
            row.workDone?.trim() || row.workDoneFill || null,
            row.completedAt,
            DEFAULT_PM_STYLE,
            done,
            row.serviceLocation ?? null,
            row.corrigoId ?? null,
          ],
        );
        const id = inserted[0]?.id;
        if (id) {
          await logCorrigo(sql, "pm", id, actor, `Opened from Corrigo · ${wo}`);
          created += 1;
          maybeReview("pm", id, wo, customer, status, row.technician, done, true);
        }
        continue;
      }

      if (board === "install") {
        // A new install later rows of this file go on: its status counts their WOs too, as the preview did.
        const later = row.installSiblings?.length
          ? installStatusFromCorrigo(
              { status: "Not Ready", completedAt: null, wos: withSiblingWos([], row.installSiblings, matchKey) },
              { matchKey, canonicalWo: wo, statusRaw: row.statusRaw, completedAt: row.completedAt },
            )
          : null;
        const equipStatus = later?.status ?? boardStatus("install", row.statusRaw, row.completedAt, null).status;
        const complete = equipStatus === "Installed";
        const inserted = await sql.query<{ id: number }>(
          `insert into installs (received, customer, technician, wo, work_done, completed_at, equip_status, complete)
           values ($1, $2, $3, $4, $5, $6, $7, $8)
           returning id`,
          [
            received,
            customer,
            row.technician,
            wo,
            row.workDone?.trim() || row.workDoneFill || null,
            later ? later.completedAt : row.completedAt,
            equipStatus,
            complete,
          ],
        );
        const id = inserted[0]?.id;
        if (id) {
          await recordInstallWo(sql, id, { wo, status: row.statusRaw, completedAt: row.completedAt, received, source: "corrigo", addedBy: actor });
          await logCorrigo(sql, "install", id, actor, `Opened from Corrigo · ${wo}`);
          created += 1;
          maybeReview("install", id, wo, customer, equipStatus, row.technician, complete, true);
        }
        continue;
      }

      const kind = board === "tlc" ? "tlc" : "service";
      const status = boardStatus(board, row.statusRaw, row.completedAt, null).status;
      const done = CLOSED_CALL.has(status);
      const callId = await nextCallId(sql, received ?? todayChicago());
      const inserted = await sql.query<{ id: number; visit_install_id: number | null }>(
        `insert into service_jobs
           (kind, call_id, customer, issue, technician, status, wo, work_done, completed_at, received, call_type, urgency, done,
            po, equipment, contact, phone, service_location, corrigo_id, corrigo_net, visit_install_id)
         values
           ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, (select i.id from installs i where i.id = $21::int and not i.archived))
         returning id, visit_install_id`,
        [
          kind,
          callId,
          customer,
          row.issue,
          row.technician,
          status,
          wo,
          row.workDone,
          row.completedAt,
          received,
          row.callTypeValue || "Field Service",
          row.urgency || "Normal",
          done,
          row.po?.trim() || null,
          row.equipmentChange?.to ?? null,
          row.contact ?? null,
          row.phone ?? null,
          row.serviceLocation ?? null,
          row.corrigoId ?? null,
          row.corrigoNet ?? null,
          row.visitInstallId ?? null,
        ],
      );
      const id = inserted[0]?.id;
      if (id) {
        const linked = inserted[0]?.visit_install_id;
        await logCorrigo(sql, board, id, actor, `Opened from Corrigo · ${wo}` + (linked ? ` · pre-install visit for install #${linked}` : ""));
        // A pre-install visit whose WO was on an install (11/14): the WO is the ticket's now, so it leaves the install.
        // The install keeps its status and dates.
        await moveVisitWo(sql, row, wo, actor);
        created += 1;
        maybeReview(board, id, wo, customer, status, row.technician, done, true);
      }
    }
  }

  // After the wrap, the same number on tickets from two cycles is two jobs: the merge leaves those pairs alone.
  const otherCycle = wrapped ? crossCyclePairs(await loadHits(sql), today) : [];
  const reconciled = await reconcileServiceDuplicates(sql, actor, [
    ...[...heldPairs.values()].map((held) => ({ keeperId: held.keeperId, extraId: held.extraId })),
    ...otherCycle,
  ]);
  for (const held of reconciled.held) rememberHold(held.keeperId, held.extraId, held.reason, held.extraId);
  if (heldPairs.size) {
    const ids = [...new Set([...heldPairs.values()].flatMap((held) => [held.keeperId, held.extraId, held.perRowExtra]))];
    const extras = await sql.query<{
      id: number;
      kind: string;
      wo: string | null;
      customer: string | null;
      status: string;
      technician: string | null;
      duplicate_of: number | null;
    }>("select id, kind, wo, customer, status, technician, duplicate_of from service_jobs where id = any($1::int[])", [ids]);
    return {
      updated,
      created,
      refused,
      review: attachHeldReview(review, [...heldPairs.values()], extras),
    };
  }
  return { updated, created, refused, review };
}

/** " · customer A → B" when an update moves the ticket to another account. */
function customerLog(before: string | null, after: string | null): string {
  return after && nameKey(before) !== nameKey(after) ? ` · customer ${before || "none"} → ${after}` : "";
}

export const applyCorrigoImport = createServerFn({ method: "POST" })
  .middleware([deskMiddleware])
  .validator((d: z.infer<typeof applyInput>) => applyInput.parse(d))
  .handler(async ({ data, context }) => {
    const sql = await ready();
    await requireCorrigoAdmin(sql, context.userId);
    const actorRows = await sql.query<{ username: string }>(
      "select username from desk_accounts where user_id = $1",
      [context.userId],
    );
    return applyCorrigoRows(sql, data.rows, actorRows[0]?.username || "Teammate");
  });
