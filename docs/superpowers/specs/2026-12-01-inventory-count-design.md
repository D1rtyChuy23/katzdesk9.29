# Year-End Inventory Count — Design

Status: draft for Chuy's approval (2026-12-01). Approach A, picked by Chuy on 12/1. Built as two PRs on
D1rtyChuy23/katzdesk9.29 (part 1), with part 2 to follow in January.

## Why

Katz Coffee counts every warehouse and every tech vehicle at the end of the year. The admin then puts the counts into
NetSuite so its on-hand numbers are right. Until now the count was one shared spreadsheet (the "Inventory - Technician
Stock" workbook): each tech had a column for his vehicle, the warehouses had columns, and a total was added at the
end. That sheet let people type text into count cells, kept no record of who counted what or when, had everyone
editing one file, and was hard to use on a phone.

Chuy's words (11/30–12/1): "make it easy on the team on counting items and documenting it"; "admin gets those and they
are put into netsuite so the numbers become accurate"; "All warehouses and tech vehicles. all total get added at the
end."

Success: the team counts the last two weeks of December on their phones; the admin watches progress in one place,
pushes unbilled tickets through, closes the count, and downloads one file with the number to enter in NetSuite for
every item. Next year the same page runs the next count, with this year's on file.

## Goals (part 1, live by ~Dec 15)

1. An admin starts a named count ("2026 Year-End") with one sheet per place.
2. Techs and warehouse staff count on phones: numbers only, blank means not counted, 0 means counted none.
3. Warehouse equipment sheets can be counted either by checking off KatzDesk's machine list or by item (a switch per
   sheet).
4. Vehicle sheets start from the last counts in the Technician Stock workbook, with ticket history as a backup.
5. The admin sees progress, flags, and a "Bill these first" list of unbilled parts.
6. Closing freezes the counts; the export gives per-location subtotals, a grand total, Open Pulls, the Lease / Loan
   section and the number to enter in NetSuite.

## Part 2 (early January, its own design pass)

Comparison against NetSuite's on-hand numbers (variance qty and value), a vendor summary, and a "not counted" list of
NetSuite items that nobody counted. Needs a NetSuite on-hand export and the Preferred Vendor from the NetSuite items
file (KatzDesk's parts table has no vendor today). Not designed further here.

## Non-goals

- Live, running stock levels in KatzDesk. The count is a once-a-year snapshot.
- Writing anything to NetSuite. The admin enters the numbers by hand.
- Changing KatzDesk's warehouse records, account machines or parts from the count. The count only records.
- Moving NetSuite to per-location stock. KatzDesk keeps the location groups so the same logic can move to NetSuite
  later (Chuy, 12/1), but today the admin enters whatever NetSuite takes.
- Offline counting. Each line saves as it's entered (see Constraints).

## Anti-goals (would make this a failure even if it works)

- A count that comes off NetSuite twice for one pull, or not at all.
- Losing a count someone typed, or a count that can't say who entered it and when.
- Any change to a ticket, invoice, warehouse machine, account machine or part because of the count.
- A tech needing training to count: it should read like a checklist.

## Constraints

- Stack: TanStack Start server functions with `deskMiddleware` and zod, react-query, Postgres (Neon live, PGlite in
  tests). New tables by additive migration only (next free number after `0148`).
- Migrations run in Grok's publish build; the import of the workbook is pressed by Chuy on production.
- Every PR: `node --test scripts/library-file-rules.test.mjs` and `npx tsc --noEmit` pass; reports list PR, SHA, tests,
  files, production actions and a Not verified line. Migrations and the workbook import make both PRs high risk: each
  gets a fresh Fable review.
- Phones in the barns may have weak signal: each line saves on its own, shows "Saving…" / "Saved" / "Not saved — tap to
  retry", and an unsaved line is never shown as saved.
- Cost and value columns follow the existing cost visibility setting (`cost_visible_roles`; Admin always sees them).

## Approaches considered

- **A. A count area inside KatzDesk (picked by Chuy, 12/1).** Own tables for counts, sheets and lines; phone sheets;
  admin page; export. Gains: numbers only, who/when on every line, last year kept, the list/by-item switch. Costs: a
  migration and two PRs in two weeks.
- **B. KatzDesk builds the spreadsheet and reads it back.** Generate the old workbook shape pre-filled, the team fills
  it in Excel, the admin uploads it. Fastest, nothing new for techs, but brings back text in count cells, no who/when,
  one shared file and a poor phone experience; checking off machines doesn't work in a sheet. Rejected: it works
  against the reason for the change.

## Places, locations and sheets

A **location** is a stock group the counts add up under. Three to start, named as NetSuite names them:

| Location | Sheets in it (defaults) |
|---|---|
| Houston - WH | Houston parts room; one equipment sheet per Houston site (Barn · back rack, Barn · front rack, Lobby, Service Room, Production, Training, Staging area); vehicles of Ryan Gloria, Charles Foster, Oliver Garcia, Joshua Harper, Brandon Chappell |
| Dallas WH | Bill McKinley's vehicle; Dallas equipment sheet |
| San Antonio WH | Lance Oden's vehicle; San Antonio equipment sheet |

- Locations and which tech belongs to which location are an admin setting (stored in `desk_settings`), seeded from the
  table above. Bill → Dallas and Lance → San Antonio match `WAREHOUSE_RULES` in `billing-rules.ts`; everyone else is
  Houston. Adding a tech or a location needs no code change.
- **Starting a count**, the admin sees the default sheet list and can untick sheets, add a sheet (name, location,
  kind) or move a sheet to another location. Vehicle sheets are offered for active service techs on the roster
  (`serviceTechs()` in `roster.ts`, leaving out "3rd Party"); Elias is inactive and isn't offered. Jesus Garcia is on the
  roster: his vehicle is offered unticked (builder's default; the admin ticks it if he carries stock).
- **Out of State** machines (`site = 'out-of-state'`) get their own equipment sheet, unticked by default, in Houston.
  My call: they can't be walked like the barns, so the admin decides.
- Only one count can be open at a time.

### Sheet kinds

- **By item** (parts rooms, vehicles, and equipment sheets switched to by item): a list of items with a count box each,
  plus search over the parts catalog and "Add an item not on the list".
- **KatzDesk list** (equipment sheets only, the default for them): every machine KatzDesk has at that site, grouped by
  rack spot (pallet / level / line for the barns), each with **There** / **Missing**, plus "Found a machine not on the
  list" (model, serial, spot, note).

The switch between the two is on each equipment sheet. It can be changed until the first entry on that sheet; after
that the admin must clear the sheet first (a confirmed action that empties that sheet's lines only). This stops a
half-checked list from being mixed with item counts.

## What each sheet starts with

- **Houston parts room:** every live counted-class item that has a bin, in bin order (rack, then shelf, then bin,
  numbers compared as numbers), plus any item the workbook's Warehouse column had stock of. Items without a bin come
  after, by part number. **Machine items** (items a warehouse model is tied to in the model → item table) are counted on
  the equipment sheets, not here: the parts room doesn't start with them, the workbook seed skips them for the parts
  room (listed in its preview), and adding one to the parts room warns "Counted on the equipment sheets". Equipment-class
  accessories kept on shelves (no machine model tied to them) are parts-room items. My call (builder check, 12/1), so a
  machine can't be counted twice.
- **Vehicle sheets:** the items that tech's column in the Technician Stock workbook had stock of (quantity > 0). Then,
  as a backup, parts that tech put on tickets in KatzDesk in the last 12 months that aren't already on the list. A tech
  missing from the workbook (Brandon) starts from ticket history only.
- **KatzDesk list equipment sheets:** the machines described under Equipment below.
- **Old numbers are not shown to counters.** The sheet shows the item, not the workbook's last count, so people count
  what's there rather than confirming a number (a blind count). The admin's view shows last count against this count
  for flagged lines. My call; a reason to show it would be speed, at the cost of accuracy.
- "Live counted-class item": a `billing_items` row that is `active`, not hidden (`hidden_at is null`), not merged
  (`merged_into is null`), `kind` not trip/labor, and `item_class` anything but Service (Parts, Water Filters,
  Equipment, Dispensers, or no class yet: unclassed live parts exist and must be findable). Search on a sheet uses the
  same set.

### The workbook seed

- The admin uploads the Inventory - Technician Stock workbook on the count's setup page. KatzDesk reads it, shows a
  preview, and fills starting lists only when the admin presses Apply. It reads the item tabs (Parts - Water Filters,
  Accessories - Equipment, Not Listed), columns Item, Item Name, Description and the location columns by header name:
  Warehouse, Ryan - #46, Charles - E350, Oliver - #24, Josh - #26, Bill - DFW, Lance - SA/ATX. Elias - #16 is ignored.
  Column headers are matched by name, never by position.
- Each workbook column maps to one sheet: Warehouse → Houston parts room; each tech column → that tech's vehicle.
- Item matching: the Item code with any `PREFIX:` dropped, then the same key rules as the equipment import
  (`mpnKey` on SKU, then on `mfr_part`); a key two live parts share is not matched.
- The preview lists: rows matched per sheet, rows not matched (with the code), and cells that aren't a whole number
  ("l", "`", "1`", "=-Q10" are known), which are skipped. Pink "discontinued" shading is ignored: an item on the
  starting list costs nothing if it isn't there.
- Applying adds starting lines (blank count, source "workbook", with the workbook number kept for the admin's view). It
  never changes a line someone has counted, and running it twice doesn't add lines twice.
- The import writes only to this count's lines. It runs on production when Chuy presses Apply.

## Counting

- One line per item per sheet (by item), or per machine per sheet (list). Each save records the value, the username,
  and the time. The line's history (every value it has had, who, when) is kept, so the admin can see if a count was
  changed.
- Count boxes accept whole numbers from 0 up; anything else is refused on the spot with "Numbers only". Blank = not
  counted. Clearing a number back to blank is allowed and recorded.
- Any approved account with the Admin, Service or Warehouse role can count on any open sheet (accounts aren't linked to
  roster names, so a sheet can't be limited to its tech). Admin only: start, set up, seed, switch, clear, close and
  reopen a count, and edit locations.
- Two people on one sheet: last save wins per line; the line shows who saved it last. If a line changed since this
  phone loaded it, the save goes through and the phone shows "Ryan also counted this: 4 → 5".
- A sheet can be marked **Done** by whoever counted it. Done is a progress marker, not a lock; editing a Done sheet
  un-marks it.
- "Add an item not on the list" searches live counted-class items. An item that isn't in the catalog at all can be
  added as free text (description and quantity, plus an optional part number); these go on the export's "Not in
  KatzDesk" list for the admin and are not totalled per item.

## Equipment

### Katz Warehouse machines (KatzDesk list sheets)

- Machines are `assets` rows at the sheet's site whose `status` is `ready`, `deployed` or `assigned` (in this code
  `deployed` means placed at a Katz site off the barn racks, so Lobby, Service Room, Production, Training, San Antonio and
  Out of State machines are `deployed`), sorted by pallet, level, line, then model. Katz stock follows `IN_STOCK` in
  `account-equip-edit.ts` (no `sold_to`), plus refurbs whose `sold_to` is Katz Coffee Service Dept., which are Katz's
  own (flagged "On a refurb").
- Machines sold to a customer (`sold_to` set to anyone but Service Dept.), customer-owned machines
  (`customer_owned_id` or `customer_owned` set) and machines on a stock hold for a customer are shown, marked "Not Katz
  stock", and can be checked off, but they are left out of the totals. My call: they're physically there, so checking
  them helps the records, but they aren't Katz inventory.
- Lobby, Training and Production machines are counted like the rest, each site its own sheet. If those aren't
  inventory in NetSuite, the admin unticks those sheets at setup. My call.
- **Bulk rows and modules:** a line for an `assets` row with `qty` 1 is There / Missing. A row with `qty` above 1
  (carafes, airpots, bulk stock) shows "N on record" and asks "How many are here?" (a number, 0 up). Module rows
  (`kind = 'module'`) are on the equipment sheets like machines and count through model → item. My call.
- Each machine counts toward a NetSuite item through its model. A **model → item** table (admin page) ties each model
  name to one live item. KatzDesk pre-fills suggestions from account machines that already pair that catalog model
  with a Part # (the most common Part #, only when it maps to one live item); the admin confirms or picks. Models with
  no item are listed as "Needs an item" and don't count toward any item until set. The table is kept between counts.
- "Found a machine not on the list" asks for the model (picked from the catalog models) and serial; it counts toward
  the model's item, and goes on the "Fix in KatzDesk" list.
- At close, the "Fix in KatzDesk" list has every machine marked Missing and every machine found that wasn't listed,
  with its spot, for the admin to fix in the Warehouse page. The count never moves a warehouse record.

### Lease / Loan (taken from records)

- Every current `account_equipment` unit whose ownership reads as Loaned or Leased (`ownershipGroup()` in
  `equipment-analytics.ts`), totalled per item by its Part # (matched with the same live-part keys as
  `loadFillParts()` in `account-equip-import.ts`).
- Units with no Part # or a Part # that isn't one live item go on a "Can't place" list (account, model, serial, Part #)
  and aren't totalled until fixed on the account.
- Units with no ownership set get their own count next to the total, not in it, with a list.
- Owned and sold units are left out. Retired units (`account_equipment_retired`) are left out.
- Taken live while the count is open (for a preview) and frozen at close; the export says the date.
- Lease / Loan is its own section, not under a location. **Its units go into the number to enter in NetSuite**
  (Chuy, 12/1: "Add them in"), as last year's "Katz Warehouse + Lease / Loan = Item Total" did.

## Open Pulls

A **pull** is a part line on a bill whose ticket or record has no live NetSuite invoice yet. NetSuite takes the part off
when the bill posts (Chuy, 12/1), so until then the part is off the shelf but still on NetSuite's books.

- Sources: the KatzDesk sources Parts Usage already reads, with its de-duplication (`part-usage-api.ts`, sources 1–3):
  a service or TLC ticket's Charges; the approved invoice of a PM, install or rebuild; and parts logged on a PM's
  machines before its invoice is approved (a PM billed on a ticket counts on that ticket). Only `part` lines; deals,
  trip, labor and equipment lines are not pulls. Service Dept. tickets with no bill are shop work and not pulls.
  Cancelled tickets, duplicates and removed records are left out, as Parts Usage does, so nothing counts twice.
- Start date: only records completed on or after the NetSuite start count (an admin setting on the count, default
  2026-08-22, the day after the QuickBooks history ends). A ticket attached to a QuickBooks history work order counts as
  billed. Otherwise a ticket billed in QuickBooks would sit on "Bill these first" for good. My call.
- "Live NetSuite invoice" uses the existing rules: `LIVE_INVOICE_SQL` for tickets, live (not Voided)
  `record_ns_invoices` for PMs and installs. A Sales Order alone doesn't count as billed, with one exception:
  **refurbs** (rebuild invoices billed to Katz Coffee Service Dept.) count as billed once their invoice is on a Sales
  Order (`invoices.on_sales_order_at` set), because KatzDesk never sees those NetSuite invoices (Chuy, 12/1). KatzDesk only learns of an
  invoice when it comes back through Billing Backfill, so the admin should run Billing Backfill before exporting; the
  export says this at the top.
- Item: the line's item matched to a live part by SKU or MPN key. A line that matches no part is listed, not totalled.
- Location: the location the ticket bills from (its latest invoice's location, else `warehouseForTech`, else Houston),
  the same rule Export Billing uses.
- Lines are deleted and rewritten on every bill save, so a line's own timestamp is not when the part was used. The
  **pull day** is the ticket's or record's completed date, else its received date.
- Each pull is compared with the **counted day** of the line it most likely came from: the tech's vehicle sheet if that
  sheet counted the item, else the location's parts room sheet if it counted the item. If no sheet counted the item, the
  pull is treated as before the count.

### The number to enter in NetSuite

Per item (and per item per location):

`Enter in NetSuite = Counted + Lease / Loan units + unbilled pulls from before the count − billed pulls from after the count`

(Lease / Loan units are only on equipment items; Chuy, 12/1.)

- A pull from before the count, still unbilled: off the shelf, not in the count, NetSuite will take it off later — add
  it back.
- A pull from after the count, already billed: it was on the shelf when counted, and NetSuite already took it off —
  take it off.
- A pull from before the count that's billed, or after the count and unbilled, needs nothing.
- Same-day pulls (pull day = counted day) are treated as before the count and flagged "Same day — check" on the export.
- Billing status is read when the export is built, not at close, because it's NetSuite's state at the moment the
  admin enters numbers that matters. The export shows when it was built.

### Bill these first

While a count is open, the admin page lists every ticket or record with unbilled pulls: date, WO, customer, tech,
location, parts and quantities, and a link to it. A row drops off once its invoice comes back. The admin can close the
count with rows left; those items carry the add-back above.

## Counting window (process, Chuy 12/1)

Stock keeps moving over two weeks, and KatzDesk only corrects for parts pulled on bills. So each location is counted
in one stretch, and receiving, van restocks and machines leaving are held for that location until its sheets are
done. KatzDesk supports this, it doesn't enforce it:
- Each sheet shows its first and last count times; the admin page shows each location's span (first line counted to
  last sheet Done) and flags a location whose sheets span more than 2 days. My call on the 2 days.
- The export's Summary lists each location's count span.

## Admin page

- Progress per sheet: lines counted / starting lines, Done or not, last entry (who, when).
- Flags: lines whose count is 100 or more; lines that changed by 100 or more, or by 10× or more, against the workbook
  number. (Text can't be entered, so it needs no flag.)
- The "Bill these first" list, "Needs an item" models, "Can't place" Lease / Loan units.
- Close: freezes every sheet (read-only), snapshots Lease / Loan, records who and when. Reopen (Admin): unfreezes;
  the next close takes a new snapshot. Both go on the count's history.

## Export (Excel, built on demand)

Built with the repo's `xlsx` library, like the other reports. Tabs:

1. **Summary** — count name, opened, closed, built at; reminder to run Billing Backfill first; per location: units and
   value (value only for cost-visible roles); sheets done / not done; counts of Open Pulls, Fix in KatzDesk, Can't place,
   Needs an item, Not in KatzDesk.
2. **Count** — one row per item: Item (NetSuite item as keyed on a Sales Order), Part #, Description, Class; one column
   per sheet grouped by location, with a subtotal column after each location; Counted Total; Lease / Loan; Open Pulls
   added back; Billed after count taken off; Enter in NetSuite; Unit Cost; Value; Flags.
3. **By Location** — one row per item per location: Counted, added back, taken off, Enter in NetSuite. Lease / Loan is
   its own row ("Lease / Loan") per equipment item.
4. **Equipment** — per equipment item: Katz Warehouse units, Lease / Loan units, total, unit cost, value (the old
   "Counts by Section" shape).
5. **Open Pulls** — every pull: pull day, record, customer, tech, location, item, qty, billed or not, before / after /
   same day, which sheet it was compared with.
6. **Fix in KatzDesk** — missing and found machines.
7. **Lease / Loan issues** — Can't place units and Ownership not set units.
8. **Not in KatzDesk** — free-text items added on sheets.

## Data (new tables, additive)

- `inventory_counts`: id, name, status (`open` / `closed`), opened_at/by, closed_at/by, settings snapshot (locations).
- `inventory_sheets`: id, count_id, name, location, kind (`vehicle` / `parts` / `equipment`), mode (`item` / `list`),
  site (for equipment), tech (for vehicles), done_at/by, sort.
- `inventory_lines`: id, sheet_id, billing_item_id (nullable), asset_id (nullable, list mode), free-text fields,
  qty (nullable int ≥ 0; on list lines There = 1, Missing = 0, a bulk row its number), machine state (`there` /
  `missing` / `found`, list lines only), source (`start` / `workbook` / `history` / `added` / `found`), workbook_qty,
  counted_at/by, unique per sheet + item or sheet + asset.
- `inventory_line_history`: line_id, old, new, by, at.
- `inventory_lease_snapshot`: count_id, rows frozen at close.
- `inventory_model_items`: model name → billing_item_id, set_by, set_at.

## Left to the builder

- Screen layout and styling (follow the Parts page and phone-first patterns already in the app); how sheets are
  reached from the Parts catalog (a link or tab to Inventory Count).
- Exact column order and formatting in the export.
- Splitting the work into the two PRs: PR 1 (around Dec 5) setup, sheets, phone counting, list mode, model → item,
  workbook seed; PR 2 (around Dec 10) admin progress, Bill these first, pulls math, Lease / Loan, close/reopen, export.
- Test data: made-up items, techs and machines, as in the other suites.

## Decided by Chuy (12/1)

- Approach A. Brandon is on Houston WH. Vehicle sheets start from the workbook, ticket history as backup.
- Lease / Loan units go into the number to enter in NetSuite.
- Refurb parts count as billed once the refurb's invoice is on a Sales Order.
- Each location is counted in one stretch, with receiving, restocks and machines leaving held until it's done.

## Calls I made (for Chuy to check)

1. Blind count: counters don't see the workbook's last number.
2. Machines sold to a customer, customer-owned or on hold are checked off but not totalled.
3. Out of State gets its own sheet, unticked by default.
4. Pull day is the ticket's completed date (else received), because bill lines are rewritten on each save.
5. Same-day pulls count as before the count and are flagged.
6. Apart from refurbs, a Sales Order alone isn't billed; only a NetSuite invoice is.
7. Any Admin, Service or Warehouse account can count any sheet.
8. Free-text "not in KatzDesk" items are listed, not totalled.
9. Flags at 100+ or a 10× change against the workbook.
10. Machine items are counted on the equipment sheets only, so a machine can't be counted twice.
11. Lobby, Training and Production machines are counted, each its own sheet the admin can untick.
12. Bulk rows take a number; Eversys modules are counted.
13. Pulls use the sources Parts Usage reads, with its de-dup.
14. Pulls start at the NetSuite start (2026-08-22); a ticket billed in QuickBooks counts as billed.
15. Live parts with no class are counted.
16. A location whose sheets span more than 2 days is flagged.
