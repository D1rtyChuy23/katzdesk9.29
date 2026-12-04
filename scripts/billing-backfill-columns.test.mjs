// Billing Backfill with NetSuite's own column names (Grok through Chuy, 12/3). Ledgertron's Dec 3 invoice export is
// headed `invoice,amount,sales_order,wo,customer,invoice_date,status`: "status" and "amount" weren't read, so every
// invoice already on a ticket looked unchanged (INV10198 stayed Open $300.00 though NetSuite has it Paid In Full at
// $0.00) and every new one was skipped for "No Invoice Status in the file". The header and the INV10198 and INV10838
// rows are as in that file; the tickets are made up.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

await register("./node-resolve-hook.mjs", import.meta.url);
process.env.DATABASE_URL ||= "postgres://127.0.0.1:9/katzdesk-test-unused";

const bf = await import("../src/lib/ops/billing-backfill.ts");
const api = await import("../src/lib/ops/billing-backfill-api.ts");

const MIGRATIONS = new URL("../migrations/", import.meta.url);
const migrations = readdirSync(MIGRATIONS).filter((n) => n.endsWith(".sql")).sort();

async function fresh() {
  const pg = new PGlite();
  for (const name of migrations) await pg.exec(readFileSync(new URL(name, MIGRATIONS), "utf8"));
  await pg.query("insert into desk_accounts (user_id, username, approved, is_admin, desk_role) values ('u-owner', 'chuy', true, true, 'admin')");
  return { pg, query: async (text, params) => (await pg.query(text, params)).rows };
}

let n = 0;
async function ticket(sql, o) {
  n += 1;
  return (
    await sql.query(
      `insert into service_jobs (kind, call_id, customer, wo, status, technician, received, completed_at, ns_so)
       values ('service', $1, $2, $3, 'Completed', 'Ryan Gloria', $4, $5, $6) returning id`,
      [`SC-COL-${n}`, o.customer, o.wo, o.received ?? "2026-11-10", o.completed ?? "2026-11-12", o.so ?? null],
    )
  )[0].id;
}

const csv = (rows) => rows.map((r) => r.map((c) => (/[",\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : String(c))).join(",")).join("\n") + "\n";
const file = (name, rows) => ({ name, base64: Buffer.from(csv(rows)).toString("base64") });

const DEC3_HEAD = ["invoice", "amount", "sales_order", "wo", "customer", "invoice_date", "status"];
const MULLI = "MulliRico Cafe & Bakery";
const TOSTADA = "Tostada Regia - Long Point";

const invoicesOf = async (sql, id) =>
  (await sql.query("select ns_invoice, ns_so, invoice_date::text as d, status, total::text, amount_remaining::text as remaining from ticket_invoices where job_id = $1 order by ns_invoice", [id])).map(
    (r) => `${r.ns_invoice} ${r.ns_so ?? "-"} ${r.d ?? "-"} ${r.status} ${r.total ?? "-"} ${r.remaining ?? "-"}`,
  );

/** WO-1131: invoiced already (locked), INV10198 Open $300.00 as the 11/19 file had it, plus an older invoice unchanged. */
async function mulliRico(sql) {
  const id = await ticket(sql, { wo: "WO-1131", customer: MULLI, so: "SO8638" });
  await sql.query("update service_jobs set billed_at = '2026-11-19 15:00-06', po = 'PO 4410', corrigo_net = 300 where id = $1", [id]);
  await sql.query("insert into ticket_charges (job_id, item, description, qty, rate, kind, sort) values ($1, 'Service : SERVICELABOR', 'Labor', 2, 150, 'labor', 1)", [id]);
  await sql.query(
    `insert into ticket_invoices (job_id, ns_invoice, ns_so, invoice_date, status, total, amount_remaining, source) values
       ($1, 'INV10198', 'SO8638', '2026-11-19', 'Open', 300, 300, 'so'),
       ($1, 'INV10002', 'SO8638', '2026-11-14', 'Paid In Full', 120, 0, 'so')`,
    [id],
  );
  return id;
}

test("the Dec 3 export's columns: INV10198 is an update, Open $300.00 → Paid In Full $0.00, and nothing else on the ticket changes", async () => {
  const sql = await fresh();
  const id = await mulliRico(sql);
  const f = [
    file("ns-invoices-2026-12-03.csv", [
      DEC3_HEAD,
      ["INV10198", "0.00", "SO8638", "WO-1131", MULLI, "2026-11-19", "Paid In Full"],
      ["INV10002", "120.00", "SO8638", "WO-1131", MULLI, "2026-11-14", "Paid In Full"],
    ]),
  ];
  const p = await api.previewBillingBackfillFor(sql, f, "u-owner");
  const plan = p.plans[0];
  assert.equal(plan.status, "invoices", `locked: invoices only (${plan.reason})`);
  const inv = Object.fromEntries(plan.invoices.map((i) => [i.invoice, i]));
  assert.equal(inv.INV10198.change, "updated");
  assert.deepEqual(inv.INV10198.before, { status: "Open", total: 300, remaining: 300 });
  assert.deepEqual([inv.INV10198.status, inv.INV10198.total, inv.INV10198.remaining], ["Paid In Full", 0, 0], "Paid In Full: nothing left");
  assert.equal(inv.INV10002.change, "same", "an invoice NetSuite hasn't changed is already there, not an update");
  assert.equal(p.counts.invoicesUpdated, 1);
  assert.equal(p.counts.invoicesNew, 0);
  // The file's columns, as read.
  assert.deepEqual(p.sheets[0].missing, []);
  assert.ok(p.sheets[0].used.includes("status → Invoice status"), p.sheets[0].used.join(" | "));
  assert.ok(p.sheets[0].used.includes("amount → Invoice total"), p.sheets[0].used.join(" | "));

  await api.applyBillingBackfillFor(sql, f, "u-owner", { hash: p.hash, skip: [] });
  assert.deepEqual(await invoicesOf(sql, id), ["INV10002 SO8638 2026-11-14 Paid In Full 120.00 0.00", "INV10198 SO8638 2026-11-19 Paid In Full 0.00 0.00"]);
  const job = (
    await sql.query(
      "select ns_so, po, discount_kind, corrigo_net::text as corrigo_net, to_char(billed_at at time zone 'America/Chicago', 'YYYY-MM-DD') as billed_on from service_jobs where id = $1",
      [id],
    )
  )[0];
  assert.deepEqual(job, { ns_so: "SO8638", po: "PO 4410", discount_kind: null, corrigo_net: "300.00", billed_on: "2026-11-19" }, "SO, P.O., discount, Corrigo net and billed date kept");
  const lines = await sql.query("select item, qty::text, rate::text from ticket_charges where job_id = $1", [id]);
  assert.deepEqual(lines, [{ item: "Service : SERVICELABOR", qty: "2.00", rate: "150.00" }], "charges kept");
  const log = (await sql.query("select detail from activity where entity_id = $1 and detail like 'Billing Backfill%'", [id]))[0].detail;
  assert.match(log, /INV10198 Open → Paid In Full, total \$300\.00 → \$0\.00 \(\$0\.00 remaining\)/);
  assert.match(log, /charges, P\.O\., discount and SO kept \(locked\)/);
  const [run] = await api.listBackfillRunsFor(sql, "u-owner");
  assert.equal(run.written.invoices, 1);
  assert.deepEqual([run.written.invoicesNew, run.written.invoicesUpdated], [0, 1], "Past runs: updates counted like adds");
  // Rerun: already there.
  const again = await api.previewBillingBackfillFor(sql, f, "u-owner");
  assert.equal(again.plans[0].status, "same");
  await sql.pg.close?.();
});

test("a new invoice in that file is written with its status, and its amount as the total", async () => {
  const sql = await fresh();
  const id = await ticket(sql, { wo: "WO-1182", customer: TOSTADA, received: "2026-11-24", completed: "2026-11-26" });
  const f = [file("ns-invoices-2026-12-03.csv", [DEC3_HEAD, ["INV10838", "229.00", "SO9186", "WO-1182", TOSTADA, "2026-11-30", "Open"]])];
  const p = await api.previewBillingBackfillFor(sql, f, "u-owner");
  const plan = p.plans[0];
  assert.equal(plan.status, "write");
  const [inv] = plan.invoices;
  assert.deepEqual([inv.change, inv.status, inv.total, inv.remaining], ["new", "Open", 229, null], "Open: what's left isn't in the file, so it isn't made up");
  assert.ok(!plan.warnings.some((w) => /no Invoice Status/.test(w)));
  assert.deepEqual([p.counts.invoicesNew, p.counts.invoicesUpdated], [1, 0]);
  await api.applyBillingBackfillFor(sql, f, "u-owner", { hash: p.hash, skip: [] });
  assert.deepEqual(await invoicesOf(sql, id), ["INV10838 SO9186 2026-11-30 Open 229.00 -"]);
});

test("an explicit Invoice status or Invoice total column wins over a bare Status or Amount, and a line's Amount stays a line's", () => {
  const read = bf.readBackfillSheets([
    {
      file: "both.csv",
      sheets: [
        {
          name: "Sheet1",
          matrix: [
            ["Status", "WO", "Invoice #", "Invoice status", "Amount", "Invoice total"],
            ["Billed", "WO-0901", "INV901", "Open", "999", "150"],
          ],
        },
      ],
    },
    {
      file: "charges.csv",
      sheets: [
        {
          name: "Sheet1",
          matrix: [
            ["WO", "Invoice #", "Item", "Qty", "Rate", "Amount", "Status"],
            ["WO-0902", "INV902", "Service : SERVICELABOR", "2", "150", "300", "Open"],
          ],
        },
      ],
    },
  ]);
  const [a, b] = read.invoices;
  assert.deepEqual([a.status, a.total], ["Open", 150], "the explicit columns");
  assert.equal(read.lines[0].amount, 300, "a charges sheet's Amount is the line's");
  assert.equal(b.total, null, "a sheet with lines doesn't read Amount as an invoice's total");
  assert.equal(b.status, "Open");
});

test("a file of invoices with no status column says so once, up front, and names the columns it didn't use", () => {
  const read = bf.readBackfillSheets([
    { file: "no-status.csv", sheets: [{ name: "Sheet1", matrix: [["invoice", "amount", "wo", "Memo"], ["INV903", "50", "WO-0903", "WO-0903, tech Zz"]] }] },
  ]);
  const [s] = read.sheets;
  assert.deepEqual(s.missing, ["Invoice status"]);
  assert.deepEqual(s.unused, ["Memo"]);
  assert.match(bf.sheetColumnsNote(s), /No Invoice status column: its new invoices are left out, and the ones already here keep their own status\./);
});

test("Paid In Full with no remaining in the file means nothing is left; other statuses keep what's stored", () => {
  const read = bf.readBackfillSheets([
    {
      file: "x.csv",
      sheets: [
        {
          name: "Sheet1",
          matrix: [
            ["invoice", "amount", "wo", "status", "amount remaining"],
            ["INV904", "80", "WO-0904", "Paid In Full", ""],
            ["INV905", "80", "WO-0905", "Open", ""],
            ["INV906", "80", "WO-0906", "Paid In Full", "12.5"],
          ],
        },
      ],
    },
  ]);
  assert.deepEqual(
    read.invoices.map((i) => [i.invoice, i.remaining]),
    [
      ["INV904", 0],
      ["INV905", null],
      ["INV906", 12.5],
    ],
    "a number in the file is never overridden",
  );
});

test("the preview says what NetSuite changed on an invoice already here, field by field, and the screen uses it", () => {
  const i = { before: { status: "Open", total: 300, remaining: 300 }, status: "Paid In Full", total: 0, remaining: 0 };
  assert.equal(bf.invoiceChangeText(i), "Open → Paid In Full · total $300.00 → $0.00 · left $300.00 → $0.00");
  assert.equal(bf.invoiceChangeText({ ...i, total: 300 }), "Open → Paid In Full · left $300.00 → $0.00", "only what changed");
  assert.equal(bf.invoiceChangeText({ ...i, before: null }), "", "a new invoice has nothing before");
  const screen = readFileSync(new URL("../src/components/desk/billing-backfill.tsx", import.meta.url), "utf8");
  assert.match(screen, /will update · \$\{invoiceChangeText\(i\)/);
  assert.match(screen, /data-testid="backfill-invoice-counts"/);
  assert.match(screen, /data-testid="backfill-columns"/);
  assert.match(screen, /invoiceCountText\(writable\)/, "the Write button counts new and updated invoices");
  assert.match(screen, /r\.written\.invoicesUpdated/, "Past runs split new and updated");
});

// ── Fable review fixes (12/3) ──────────────────────────────────────────────────────────────────────────────────────

const sheetOf = (matrix, name = "x.csv") => bf.readBackfillSheets([{ file: name, sheets: [{ name: "Sheet1", matrix }] }]);

test("fix 1: a bare Amount that takes a stored total to $0.00 says to check the invoice in NetSuite before Write", async () => {
  const sql = await fresh();
  await mulliRico(sql);
  const p = await api.previewBillingBackfillFor(sql, [file("ns.csv", [DEC3_HEAD, ["INV10198", "0.00", "SO8638", "WO-1131", MULLI, "2026-11-19", "Paid In Full"]])], "u-owner");
  assert.ok(
    p.plans[0].warnings.some((w) => /NetSuite's Amount takes INV10198's total from \$300\.00 to \$0\.00\. Check in NetSuite that the invoice itself is \$0, not just paid, before you Write\./.test(w)),
    p.plans[0].warnings.join(" | "),
  );
});

test("fix 1: when every Paid In Full row's bare Amount is $0.00, the sheet says the Amount may be what's left to pay", () => {
  const paidZero = sheetOf([
    ["invoice", "amount", "wo", "status"],
    ["INV1", "0.00", "WO-0001", "Paid In Full"],
    ["INV2", "0", "WO-0002", "Paid In Full"],
    ["INV3", "0.00", "WO-0003", "Paid In Full"],
    ["INV4", "120", "WO-0004", "Open"],
  ]);
  assert.ok(paidZero.sheets[0].warnings.some((w) => /Every Paid In Full row's Amount is \$0\.00/.test(w)), paidZero.sheets[0].warnings.join(" | "));
  const paidReal = sheetOf([
    ["invoice", "amount", "wo", "status"],
    ["INV1", "0.00", "WO-0001", "Paid In Full"],
    ["INV2", "300", "WO-0002", "Paid In Full"],
    ["INV3", "75", "WO-0003", "Paid In Full"],
  ]);
  assert.deepEqual(paidReal.sheets[0].warnings, [], "one $0 invoice among real totals is just a $0 invoice");
});

test("fix 2: an invoice on several rows with different bare Amounts (a line-level export) gets no total, and the sheet says why", () => {
  const read = sheetOf([
    ["invoice", "amount", "wo", "status"],
    ["INV10198", "150.00", "WO-1131", "Open"],
    ["INV10198", "150.00", "WO-1131", "Open"],
    ["INV10198", "300.00", "WO-1131", "Open"],
    ["INV10200", "80", "WO-1140", "Open"],
    ["INV10200", "80", "WO-1140", "Open"],
  ]);
  assert.deepEqual(
    read.invoices.map((i) => [i.invoice, i.total]),
    [
      ["INV10198", null],
      ["INV10198", null],
      ["INV10198", null],
      ["INV10200", 80],
      ["INV10200", 80],
    ],
    "the same Amount twice is one invoice's total",
  );
  assert.ok(read.sheets[0].warnings.some((w) => /INV10198 is on 3 rows with different Amounts/.test(w)), read.sheets[0].warnings.join(" | "));
});

test("fix 3: a bare Status is the invoice's only when it is an invoice status, and only in a sheet of invoices", () => {
  const billed = sheetOf([
    ["WO", "Invoice #", "Status"],
    ["WO-0901", "INV901", "Billed"],
    ["WO-0902", "INV902", "Pending Approval"],
    ["WO-0903", "INV903", "Paid"],
  ]);
  assert.deepEqual(
    billed.invoices.map((i) => [i.invoice, i.status]),
    [
      ["INV901", ""],
      ["INV902", "Pending Approval"],
      ["INV903", "Paid"],
    ],
  );
  assert.ok(billed.sheets[0].warnings.some((w) => /Status "Billed" isn't an invoice status, so it isn't read/.test(w)), billed.sheets[0].warnings.join(" | "));
  // A Sales Order export: its Status is the SO's, and its Amount isn't an invoice's total.
  const so = sheetOf([
    ["sales_order", "wo", "customer", "status", "amount"],
    ["SO9999", "WO-0904", "Zz Bean Cafe", "Closed", "300"],
  ]);
  assert.deepEqual([so.invoices[0].so, so.invoices[0].invoice, so.invoices[0].soStatus, so.invoices[0].status, so.invoices[0].total], ["SO9999", "", "Closed", "", null]);
  assert.ok(so.sheets[0].used.includes("status → SO status"), so.sheets[0].used.join(" | "));
  assert.ok(!so.sheets[0].used.some((u) => /Invoice total/.test(u)));
});

test("fix 4: with no remaining in the file, a status or total NetSuite changed leaves what's left unknown, not stale", async () => {
  const sql = await fresh();
  const id = await mulliRico(sql);
  const p = await api.previewBillingBackfillFor(
    sql,
    [
      file("ns.csv", [
        DEC3_HEAD,
        ["INV10198", "0.00", "SO8638", "WO-1131", MULLI, "2026-11-19", "Voided"],
        ["INV10002", "120.00", "SO8638", "WO-1131", MULLI, "2026-11-14", "Paid In Full"],
      ]),
    ],
    "u-owner",
  );
  const inv = Object.fromEntries(p.plans[0].invoices.map((i) => [i.invoice, i]));
  assert.deepEqual([inv.INV10198.change, inv.INV10198.status, inv.INV10198.total, inv.INV10198.remaining], ["updated", "Voided", 0, null], "Voided: what's left isn't $300 any more");
  assert.equal(inv.INV10002.change, "same", "nothing NetSuite changed: what's stored stands");
  // Open, total changed, no remaining column: unknown.
  await sql.query("update ticket_invoices set status = 'Open', total = 300, amount_remaining = 300 where job_id = $1 and ns_invoice = 'INV10198'", [id]);
  const q = await api.previewBillingBackfillFor(sql, [file("ns.csv", [DEC3_HEAD, ["INV10198", "250.00", "SO8638", "WO-1131", MULLI, "2026-11-19", "Open"]])], "u-owner");
  assert.deepEqual([q.plans[0].invoices[0].total, q.plans[0].invoices[0].remaining], [250, null]);
});

test("fix 5: a file with no SO column keeps the invoice's Sales Order", async () => {
  const sql = await fresh();
  await mulliRico(sql);
  const p = await api.previewBillingBackfillFor(sql, [file("ns.csv", [["invoice", "wo", "status"], ["INV10198", "WO-1131", "Paid In Full"]])], "u-owner");
  const [inv] = p.plans[0].invoices.filter((i) => i.invoice === "INV10198");
  assert.deepEqual([inv.so, inv.source], ["SO8638", "so"]);
});

test("the invoice badge counts what Write writes by default: a WO held for another account isn't in it", async () => {
  const sql = await fresh();
  await ticket(sql, { wo: "WO-1182", customer: TOSTADA, received: "2026-11-24", completed: "2026-11-26" });
  await ticket(sql, { wo: "WO-1183", customer: "Zz Other Cafe", received: "2026-11-24", completed: "2026-11-26" });
  const p = await api.previewBillingBackfillFor(
    sql,
    [
      file("ns.csv", [
        DEC3_HEAD,
        ["INV10838", "229.00", "SO9186", "WO-1182", TOSTADA, "2026-11-30", "Open"],
        ["INV10839", "99.00", "SO9187", "WO-1183", "Zz Somebody Else LLC", "2026-11-30", "Open"],
      ]),
    ],
    "u-owner",
  );
  assert.equal(p.counts.held, 1, "WO-1183 is billed to another account in NetSuite");
  assert.equal(p.counts.invoicesNew, 1);
});
