# Year-End Inventory Count Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An Inventory Count area in KatzDesk where the team counts every warehouse and tech vehicle on their phones,
and the admin closes the count and downloads the number to enter in NetSuite for every item.

**Architecture:** One additive migration adds count, sheet, line, history, model → item and Lease / Loan snapshot
tables. Pure rules live in `inventory.ts`, `inventory-seed.ts` and `inventory-totals.ts`, so they can be tested
without a database. Server functions in `inventory-api.ts`, `inventory-models.ts`, `inventory-seed-api.ts`,
`inventory-pulls.ts` and `inventory-export.ts` read and write through Postgres. Two pages: `/inventory`, the admin page
with setup and progress, and `/inventory/$sheetId`, the phone sheet.

**Tech Stack:** TanStack Start server functions (`createServerFn` + `deskMiddleware` + zod), react-query, Postgres
(PGlite in tests), SheetJS `xlsx` (vendored), node:test with `scripts/node-resolve-hook.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-01-inventory-count-design.md` (approved by Chuy, 12/1).

**Two PRs, one branch line:** Tasks 1–8 are PR 1, due around Dec 5. Tasks 9–15 are PR 2, due around Dec 10, built on
PR 1's branch after PR 1 merges.

## Global Constraints

- **Migration:** additive only, `migrations/0149_inventory_count.sql`, the next free number after `0148`. No other
  migration in either PR unless a task proves one is needed.
- **Before each PR:** `node --test scripts/library-file-rules.test.mjs` and `npx tsc --noEmit` pass, and so does the
  full suite (`npm test`, about 45 minutes, run in the background).
- **High risk:** both PRs are high risk (a migration, the workbook import, NetSuite numbers). Each gets a fresh Fable
  review given only the diff and the goal.
- **Production:** never run anything against production. The workbook seed runs on production only when Chuy presses
  Apply.
- **No outside writes:** the count never changes a ticket, invoice, warehouse machine (`assets`), account machine
  (`account_equipment`) or part (`billing_items`).
- **Counts:** a count box takes whole numbers from 0 up. Anything else is refused with exactly "Numbers only". Blank
  means not counted.
- **Save state:** each line saves on its own and shows exactly "Saving…", "Saved" or "Not saved — tap to retry". A line
  that didn't save is never shown as saved.
- **Who and when:** every save records the username (`desk_accounts.username`, else "Teammate") and the time.
- **Who can count:** Admin, Service and Warehouse accounts (a blank `desk_role` reads as Service) can count on any open
  sheet; Sales can't.
- **Admin only:** start, set up, seed, switch a sheet's mode, clear a sheet, close, reopen, edit locations and edit
  model → item (`canReviewNames`).
- **One open count:** only one count can be open at a time. The database enforces it.
- **Locations:** the defaults are `"Houston - WH"`, `"Dallas WH"` and `"San Antonio WH"`. Bill McKinley is Dallas WH,
  Lance Oden is San Antonio WH, everyone else is Houston - WH (`WAREHOUSE_RULES` in `billing-rules.ts`). They're stored
  in `desk_settings` under key `inventory_locations`.
- **Counted items:** a `billing_items` row that is `active`, has `hidden_at is null` and `merged_into is null`, has
  `kind not in ('trip','labor')`, and an `item_class` that isn't `'Service'`. A null class counts.
- **Number to enter:** `Enter in NetSuite = Counted + Lease / Loan units + unbilled pulls from before the count −
  billed pulls from after the count`.
- **Cost and value:** those columns only for `canSeeCost(sql, userId)`.
- **Wording:** plain words on screen, and the exact strings this plan gives in quotes.
- **Commits:** every commit ends with:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and
  `Claude-Session: https://claude.ai/code/session_01FMEv3Aze1ffs18GsMYri6i`.

## Review Focus

1. **A save that fails on a weak barn signal** must leave the line "Not saved — tap to retry" with the typed number kept,
   never "Saved". Task 7 tests the pure `lineSaveState` reducer.
2. **Two people counting one line at once:** the last save wins, and the second phone is told "Ryan also counted this:
   4 → 5". Task 4.
3. **The workbook seed run twice, or after someone counted:** no line is added twice and no counted number changes.
   Task 6.
4. **A count that's closed:** every save, add, Done, switch and seed is refused with "This count is closed". Task 4
   and Task 12.
5. **A pull whose item no sheet counted, or whose tech has no sheet:** it's treated as before the count and added back
   when unbilled. Task 9.

---

## File Structure

| File | Responsibility |
|---|---|
| `migrations/0149_inventory_count.sql` | The six new tables and their constraints. |
| `src/lib/ops/inventory.ts` | Pure rules: locations, default sheet plans, count parsing, bin order, machine stock class, labels. |
| `src/lib/ops/inventory-api.ts` | Server: state, start, sheets, lines, saves, adds, Done, mode, clear; PR 2 adds close, reopen and progress. |
| `src/lib/ops/inventory-models.ts` | Server: model → item table, suggestions, "Needs an item". |
| `src/lib/ops/inventory-seed.ts` | Pure: read the Technician Stock workbook into seed rows. |
| `src/lib/ops/inventory-seed-api.ts` | Server: seed preview and apply. |
| `src/lib/ops/inventory-pulls.ts` | Server (PR 2): Open Pulls, billed status, before or after the count, Bill these first. |
| `src/lib/ops/inventory-lease.ts` | Server (PR 2): Lease / Loan units per item, Can't place, Ownership not set, snapshot. |
| `src/lib/ops/inventory-totals.ts` | Pure (PR 2): per item and per location totals, and the number to enter in NetSuite. |
| `src/lib/ops/inventory-export.ts` | Server (PR 2): the Excel workbook. |
| `src/routes/_app/inventory.tsx` | The admin page: setup, sheet list, locations, model → item, seed; PR 2 adds progress, Bill these first, close and export. |
| `src/routes/_app/inventory_.$sheetId.tsx` | The phone sheet. |
| `src/components/desk/inventory-line.tsx` | One count line: count box or There / Missing, save state, conflict notice. |
| `src/lib/ops/side-menu.ts` | The "Inventory Count" menu item. |
| `scripts/inventory-*.test.mjs` | Tests, one file per task. |

---

## PR 1: setup, sheets and counting

### Task 1: Migration

**Files:**
- Create: `migrations/0149_inventory_count.sql`
- Test: `scripts/inventory-migration.test.mjs`

**Interfaces:**
- Produces: tables `inventory_counts`, `inventory_sheets`, `inventory_lines`, `inventory_line_history`,
  `inventory_model_items` and `inventory_lease_snapshot`.

Columns:

- **`inventory_counts`:**
  - `id serial pk`, `name text not null`;
  - `status text not null default 'open' check (status in ('open','closed'))`;
  - `opened_at timestamptz not null default now()`, `opened_by text not null`;
  - `closed_at`, `closed_by`;
  - `pull_start date not null default '2026-08-22'`;
  - `locations jsonb not null default '[]'`;
  - `created_at`, `updated_at`;
  - partial unique index `inventory_counts_one_open on inventory_counts ((true)) where status = 'open'`.
- **`inventory_sheets`:**
  - `id serial pk`, `count_id int not null references inventory_counts on delete cascade`;
  - `name text not null`, `location text not null`;
  - `kind text not null check (kind in ('parts','vehicle','equipment'))`;
  - `mode text not null default 'item' check (mode in ('item','list'))`;
  - `site text`, `tech text`, `sort int not null default 0`;
  - `done_at`, `done_by`;
  - check: `mode = 'item' or kind = 'equipment'`.
- **`inventory_lines`:**
  - `id serial pk`, `sheet_id int not null references inventory_sheets on delete cascade`;
  - `billing_item_id int references billing_items`, `asset_id int references assets on delete set null`;
  - `free_description text`, `free_part_number text`;
  - `found_model text`, `found_serial text`, `found_spot text`, `found_note text`;
  - `qty int check (qty >= 0)`;
  - `state text check (state in ('there','missing','found'))`;
  - `record_qty int` (the asset's `qty` when the line was made);
  - `source text not null check (source in ('start','workbook','history','added','found','free'))`;
  - `workbook_qty int`, `counted_at timestamptz`, `counted_by text`;
  - `created_at timestamptz not null default now()`;
  - unique `(sheet_id, billing_item_id)` where `billing_item_id is not null and asset_id is null`;
  - unique `(sheet_id, asset_id)` where `asset_id is not null`.
- **`inventory_line_history`:** `id serial pk`,
  `line_id int not null references inventory_lines on delete cascade`, `old_qty int`, `new_qty int`, `old_state text`,
  `new_state text`, `by text not null`, `at timestamptz not null default now()`.
- **`inventory_model_items`:** `model text primary key` (stored as written; the lookup uses `lower(btrim(model))`
  through a unique index), `billing_item_id int not null references billing_items`, `set_by text not null`,
  `set_at timestamptz not null default now()`.
- **`inventory_lease_snapshot`:** `id serial pk`,
  `count_id int not null references inventory_counts on delete cascade`, `billing_item_id int`, `units int not null`,
  `problem text check (problem in ('cant_place','not_set'))`, `account text`, `model text`, `serial text`,
  `part_number text`, `taken_at timestamptz not null default now()`.

- [ ] **Step 1: Write the failing test** `scripts/inventory-migration.test.mjs`. It applies every migration to PGlite,
  following the `freshDb` pattern in `scripts/corrigo-net-refresh.test.mjs`, then asserts:
  - a second open count is refused, and after the first is closed, a new open count is allowed;
  - `qty = -1` is refused;
  - `mode = 'list'` on a `kind = 'vehicle'` sheet is refused;
  - one item twice on one sheet is refused, and one asset twice on one sheet is refused;
  - deleting a count deletes its sheets, lines and history.
- [ ] **Step 2: Run** `node --experimental-strip-types --test scripts/inventory-migration.test.mjs`. Expected: FAIL,
  `relation "inventory_counts" does not exist`.
- [ ] **Step 3: Write the migration.** Use `create table if not exists` and `create index if not exists` throughout.
  Open the file with a header comment: Chuy, 12/1, year-end count, additive only.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `Inventory count: tables (migration 0149)`.

### Task 2: Pure rules

**Files:**
- Create: `src/lib/ops/inventory.ts`
- Test: `scripts/inventory-rules.test.mjs`

**Interfaces:**
- Consumes: `serviceTechs()` from `roster.ts` and `WAREHOUSE_RULES` from `billing-rules.ts`.
- Produces:
  - `DEFAULT_LOCATIONS = ["Houston - WH", "Dallas WH", "San Antonio WH"] as const`
  - `type LocationSettings = { locations: string[]; techLocations: Record<string, string> }`
  - `defaultLocationSettings(): LocationSettings` (techLocations: Bill McKinley → "Dallas WH", Lance Oden → "San Antonio WH")
  - `techLocation(tech: string, s: LocationSettings): string`, which falls back to `"Houston - WH"`
  - `type SheetKind = "parts" | "vehicle" | "equipment"`, `type SheetMode = "item" | "list"`
  - `type SheetPlan = { name: string; location: string; kind: SheetKind; mode: SheetMode; site: string | null; tech: string | null; include: boolean }`
  - `defaultSheetPlans(techs: { name: string; active: boolean; rebuildsOnly?: boolean }[], s: LocationSettings): SheetPlan[]`
  - `parseCount(raw: string): { ok: true; qty: number | null } | { ok: false; message: "Numbers only" }`
  - `compareBins(a: { rack: string | null; shelf: string | null; bin: string | null } | null, b: same | null): number`
  - `type StockClass = "katz" | "refurb" | "not-katz"`
  - `machineStockClass(a: { sold_to: string | null; customer_owned: string | null; customer_owned_id: number | null; stock_hold: string | null; stock_hold_customer: string | null }): StockClass`
  - `COUNTED_ITEM_SQL(alias: string): string`, the Global Constraints rule as a SQL predicate
  - `vehicleSheetName(tech: string): string`, giving `"Ryan Gloria's vehicle"`

The default sheet plans, in this order:
1. **"Houston parts room":** kind parts, mode item, Houston - WH.
2. **One equipment sheet per site, mode list:**
   - Houston - WH: barn-back, barn-front, front-lobby, service-room, production, training and staging, each named by
     `SITE_LABEL` from `warehouse.ts`;
   - Houston - WH: out-of-state, with `include: false`;
   - dallas → Dallas WH;
   - san-antonio → San Antonio WH.
3. **One vehicle sheet per tech in `serviceTechs(techs)`,** leaving out "3rd Party", at `techLocation(...)`. "Jesus
   Garcia" gets `include: false`.

- [ ] **Step 1: Write the failing tests.** Test names and assertions:
  - "default sheets: parts room, one per site, one per service tech":
    - the names include `"Houston parts room"`, `"Barn · back rack"`, `"Bill McKinley's vehicle"` and
      `"Brandon Chappell's vehicle"`;
    - Bill's sheet is `"Dallas WH"`;
    - `"Out of State"` and `"Jesus Garcia's vehicle"` have `include: false`;
    - no sheet for "3rd Party", or for an inactive or rebuilds-only tech.
  - "parseCount accepts whole numbers and blank":
    - `"0"` → 0, `" 12 "` → 12, `""` → null;
    - `"1.5"`, `"-1"`, `"l"`, `` "`" `` and `"1`"` → `{ ok: false, message: "Numbers only" }`.
  - "compareBins orders rack, then shelf and bin as numbers":
    - `A-2-10` after `A-2-9`;
    - `A-10-1` after `A-9-1`;
    - `B-1-1` after `A-99-99`;
    - null sorts last.
  - "machineStockClass":
    - no `sold_to` → `katz`;
    - `sold_to` "Katz Coffee Service Dept." → `refurb` (use `isServiceDeptAccount`);
    - `sold_to` "ZZ Diner" → `not-katz`;
    - `customer_owned_id` set → `not-katz`;
    - `stock_hold_customer` set → `not-katz`.
- [ ] **Step 2: Run** `node --experimental-strip-types --test scripts/inventory-rules.test.mjs`. Expected: FAIL, module
  not found.
- [ ] **Step 3: Implement** the Produces list in `src/lib/ops/inventory.ts`. Keep it pure, with no database import.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `Inventory count: pure rules`.

### Task 3: Starting a count, and its sheets

**Files:**
- Create: `src/lib/ops/inventory-api.ts`
- Test: `scripts/inventory-start.test.mjs`

**Interfaces:**
- Consumes: Task 1's tables; Task 2's `defaultSheetPlans`, `COUNTED_ITEM_SQL`, `compareBins`, `machineStockClass` and
  `techLocation`; `loadTechs` from `roster.ts`; `canReviewNames` from `access.ts`.
- Produces:
  - `canCount(sql: Sql, userId: string): Promise<boolean>`
  - `loadLocationSettings(sql: Sql): Promise<LocationSettings>`
  - `saveLocationSettings(sql: Sql, s: LocationSettings): Promise<void>`
  - `startCount(sql: Sql, actor: string, input: { name: string; sheets: SheetPlan[] }): Promise<{ countId: number }>`
  - `loadInventoryState(sql: Sql, userId: string): Promise<InventoryState>`, where `InventoryState = { count: { id: number; name: string; status: "open" | "closed"; openedAt: string; closedAt: string | null } | null; sheets: SheetSummary[]; plans: SheetPlan[]; settings: LocationSettings; canAdmin: boolean; canCount: boolean }`
  - `SheetSummary = { id: number; name: string; location: string; kind: SheetKind; mode: SheetMode; counted: number; lines: number; done: boolean; lastBy: string | null; lastAt: string | null }`
  - Server functions: `getInventory` (GET), `startInventoryCount` (POST, admin), `setInventoryLocations` (POST, admin).
  - `MACHINE_ITEM_IDS_SQL`: the ids of items any `inventory_model_items` row points to. Task 5 fills that table;
    here it's only read.

Starting lines, written in the same transaction as the count:
- **Parts room:** every counted item with a bin, ordered by `compareBins` (applied in TS after the select), then counted
  items without a bin by `sku`. Machine items are left out. `source = 'start'`.
- **Equipment sheet, list mode:** one line per `assets` row at the sheet's site with
  `status in ('ready','deployed','assigned')`, ordered by `pallet, level, line_no, lower(model)`, with `asset_id`,
  `record_qty = qty` and `source = 'start'`.
- **Vehicle:** parts on desk tickets in the last 12 months whose `technician` is the sheet's tech (`sameTech`), as
  counted items, with `source = 'history'`.
- **Refused:** a blank name ("Name the count"), a sheet list with nothing included ("Pick at least one sheet"), or a
  count already open ("A count is already open: <name>").

- [ ] **Step 1: Write the failing tests** (PGlite, made-up items, assets, techs and tickets):
  - "an admin starts a count; its sheets and starting lines":
    - the parts room lines follow bin order across `A-2-9`, `A-2-10` and `B-1-1`, then the binless items;
    - a hidden item, a Service-class item and a merged item are absent;
    - a null-class item is present;
    - the barn sheet lists the two `ready` machines and the `deployed` lobby machine on the Lobby sheet;
    - a `sold` machine and a `removed` one are absent;
    - Ryan's vehicle has the part from his ticket 30 days ago, and not the one from 400 days ago.
  - "only an Admin can start; Sales can't count": a service account's `startInventoryCount` throws
    "Only an Admin can start a count."; `canCount` is false for sales and true for a blank role.
  - "one open count": a second start throws `A count is already open: 2026 Year-End`.
  - "unticked sheets aren't made": Out of State and Jesus Garcia's vehicle aren't in the sheets.
  - "locations save and come back":
    - `saveLocationSettings` then `loadLocationSettings` returns the new tech map;
    - a sheet planned for an unknown location is refused with `Unknown location: X`.
- [ ] **Step 2: Run** `node --experimental-strip-types --test scripts/inventory-start.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the Produces list. Server functions follow the pattern in `address-report-api.ts`:
  `ready()`, `deskMiddleware`, a zod validator, and `actorName`.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `Inventory count: start a count with its sheets`.

### Task 4: Counting on a sheet

**Files:**
- Modify: `src/lib/ops/inventory-api.ts`
- Test: `scripts/inventory-counting.test.mjs`

**Interfaces:**
- Consumes: Task 3's `canCount`, the tables, and `parseCount`.
- Produces:
  - `LineView = { id: number; kind: "item" | "machine" | "bulk" | "free" | "found"; itemId: number | null; sku: string | null; description: string; bin: string | null; asset: { model: string; serial: string | null; spot: string | null; stockClass: StockClass; recordQty: number } | null; qty: number | null; state: "there" | "missing" | "found" | null; countedBy: string | null; countedAt: string | null; machineItem: boolean }`
  - `loadSheet(sql, sheetId): Promise<{ sheet: SheetSummary & { closed: boolean; countName: string }; lines: LineView[] }>`
  - `saveLine(sql, actor, input: { lineId: number; qty?: number | null; state?: "there" | "missing"; seenAt: string | null }): Promise<{ line: LineView; alsoCounted: { by: string; from: number | null; to: number | null } | null }>`
  - `addItemLine(sql, actor, { sheetId, billingItemId })`
  - `addFreeLine(sql, actor, { sheetId, description, partNumber, qty })`
  - `addFoundMachine(sql, actor, { sheetId, model, serial, spot, note })`
  - `setSheetDone(sql, actor, { sheetId, done })`
  - `setSheetMode(sql, actor, { sheetId, mode })` (admin)
  - `clearSheet(sql, actor, { sheetId })` (admin)
  - `searchCountItems(sql, q: string): Promise<{ id: number; sku: string; description: string; bin: string | null; machineItem: boolean }[]>`, capped at 25
  - The matching server functions: `getInventorySheet`, `saveInventoryLine`, `addInventoryItem`, `addInventoryFreeText`,
    `addInventoryFoundMachine`, `setInventorySheetDone`, `setInventorySheetMode`, `clearInventorySheet`,
    `searchInventoryItems`.

Rules:
- **Machine lines:** a line for an asset with `record_qty = 1` takes a state; `there` stores `qty = 1` and `missing`
  stores 0. A bulk line (`record_qty > 1`) takes a qty.
- **Every save:** writes `inventory_line_history`, sets `counted_at` and `counted_by`, and clears the sheet's `done_at`.
- **Conflicts:** when the line's `counted_at` isn't `seenAt`, the save still goes through, and `alsoCounted` names who
  saved it last and their value.
- **Closed count:** every write refuses with "This count is closed".
- **Mode switch:** refuses with "Clear the sheet first" when any line has a qty or state.
- **Clear:** deletes the sheet's lines and makes its starting lines again for its mode. For by item on an equipment
  sheet, it starts empty.
- **Found machine:** `found_model` must be a live `directory_equipment` name. Otherwise it refuses with "Pick a model
  from the list".
- **Free text:** needs a description and a qty from `parseCount`.

- [ ] **Step 1: Write the failing tests:**
  - "a count saves with who and when, and keeps its history":
    - three saves (blank → 4 → 5 → blank) leave 3 history rows;
    - `counted_by` is the actor.
  - "two people, one line": phone A saves 4; phone B, with the older `seenAt`, saves 5; B gets
    `alsoCounted = { by: "A", from: 4, to: 5 }` and the line is 5.
  - "There / Missing on a machine, a number on a bulk row": there → qty 1; missing → qty 0; the bulk row takes 30 of
    `record_qty` 36.
  - "a closed count refuses every write": save, add, Done and mode switch each throw "This count is closed".
  - "the mode switch needs a clear sheet":
    - the switch refuses after one save;
    - after `clearSheet` it goes through, and the sheet has no lines in item mode.
  - "Done is a marker, not a lock": Done, then a save, gives `done: false`.
  - "search finds counted items and marks machine items": an item tied to a model reads `machineItem: true`.
  - "nothing outside the count changes": after the run, `assets`, `account_equipment`, `billing_items` and
    `service_jobs` row counts and a checksum query match the start.
- [ ] **Step 2: Run** `node --experimental-strip-types --test scripts/inventory-counting.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the Produces list. Each write runs in one statement or one transaction, and the closed
  check sits inside it, joined to `inventory_counts.status`.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `Inventory count: counting on a sheet`.

### Task 5: Model → item

**Files:**
- Create: `src/lib/ops/inventory-models.ts`
- Test: `scripts/inventory-models.test.mjs`

**Interfaces:**
- Consumes: the `inventory_model_items` table, and `loadFillParts` from `account-equip-import.ts` (part keys).
- Produces:
  - `ModelRow = { model: string; machines: number; itemId: number | null; itemLabel: string | null; suggestion: { itemId: number; label: string; fromUnits: number } | null }`
  - `loadModelItems(sql): Promise<ModelRow[]>`: every distinct `assets.model` at the warehouse sites, with
    `status in ('ready','deployed','assigned')`
  - `setModelItem(sql, actor, { model: string; billingItemId: number | null })` (admin; null removes it)
  - `modelItemFor(sql): Promise<Map<string, number>>`, keyed by `lower(btrim(model))`
  - Server functions: `getInventoryModels` and `setInventoryModel`.
- **Suggestion:** across `account_equipment` rows whose `lower(btrim(catalog_model))` equals the model, the most common
  `part_number` that `loadFillParts` maps to exactly one live part. On a tie, no suggestion.

- [ ] **Step 1: Write the failing tests:**
  - "suggestions come from account machines' Part #": 3 units of "ZZ Brewer" with Part # `ZZB-1` and one with `ZZB-2`
    suggest `ZZB-1`'s item, `fromUnits: 3`.
  - "a tie or an unknown Part # gives no suggestion".
  - "set, change and clear": setting an item then clearing it leaves no row; only an Admin can set.
  - "Needs an item": a model with no row is listed with `itemId: null`.
- [ ] **Step 2: Run** `node --experimental-strip-types --test scripts/inventory-models.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the Produces list.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `Inventory count: model to item table`.

### Task 6: Workbook seed

**Files:**
- Create: `src/lib/ops/inventory-seed.ts` (pure) and `src/lib/ops/inventory-seed-api.ts`
- Test: `scripts/inventory-seed.test.mjs`

**Interfaces:**
- Consumes: `mpnKey` from `mpn-rules.ts`; the sheets and lines from Tasks 3 and 4; `modelItemFor` from Task 5.
- Produces:
  - `SEED_TABS = ["Parts - Water Filters", "Accessories - Equipment", "Not Listed"]`
  - `SEED_COLUMNS = { Warehouse: "parts", "Ryan - #46": "Ryan Gloria", "Charles - E350": "Charles Foster", "Oliver - #24": "Oliver Garcia", "Josh - #26": "Joshua Harper", "Bill - DFW": "Bill McKinley", "Lance - SA/ATX": "Lance Oden" }`.
    "Elias - #16" is ignored.
  - `SeedRow = { column: string; code: string; qty: number }`
  - `SeedProblem = { tab: string; row: number; column: string; code: string; value: string }`
  - `parseStockWorkbook(book: XLSX.WorkBook): { rows: SeedRow[]; problems: SeedProblem[]; missingTabs: string[] }`.
    Headers are matched by name, never position, and the header row is found by its "Item" cell. `code` is the Item
    with any `PREFIX:` before the last colon removed. Only `qty > 0` is kept, and cells that aren't a whole number go
    to `problems`.
  - `previewSeed(sql, countId, rows): Promise<SeedPreview>`, where `SeedPreview = { bySheet: { sheetId: number; name: string; add: number; already: number }[]; unmatched: { code: string; column: string }[]; machineItems: { code: string }[]; noSheet: string[] }`
  - `applySeed(sql, actor, countId, rows): Promise<{ added: number }>`, admin only
  - Server functions `previewInventorySeed` and `applyInventorySeed`. The browser reads the file with `XLSX.read`,
    calls `parseStockWorkbook`, and sends the `rows`, at most 5,000.
- **Matching:** the code's `mpnKey` against live parts' `sku`, then `mfr_part`. A key two live parts share is unmatched.
- **Apply:**
  - adds a line (`source = 'workbook'`, `workbook_qty`) only where the sheet has no line for that item;
  - where a line exists and nobody has counted it, it sets `workbook_qty` and nothing else;
  - it never touches a counted line;
  - machine items aren't added to the parts room;
  - a column whose sheet isn't in the count goes to `noSheet`.

- [ ] **Step 1: Write the failing tests** with an in-memory workbook built using `XLSX.utils.aoa_to_sheet`:
  - "headers by name, prefixes dropped, text counts flagged":
    - a tab whose columns are reordered still reads;
    - `PARTS:RAN23000066` → `RAN23000066`;
    - cells `"l"`, `` "`" ``, `"1`"` and `"=-Q10"` are problems;
    - the Elias column is ignored.
  - "preview matches by SKU then MPN; a shared key is unmatched".
  - "apply twice adds once; a counted line is never changed":
    - run 1 adds N lines;
    - run 2 adds 0;
    - a line counted as 7 before run 2 is still 7, and its `workbook_qty` is unchanged.
  - "machine items stay off the parts room": an item tied to a model in `inventory_model_items` is in `machineItems`,
    not added.
  - "Brandon has no column": his sheet keeps its ticket-history lines only.
  - "a closed count refuses the seed": throws "This count is closed".
- [ ] **Step 2: Run** `node --experimental-strip-types --test scripts/inventory-seed.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the Produces list.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `Inventory count: seed from the Technician Stock workbook`.

### Task 7: The pages

**Files:**
- Create: `src/routes/_app/inventory.tsx`, `src/routes/_app/inventory_.$sheetId.tsx` and
  `src/components/desk/inventory-line.tsx`
- Modify:
  - `src/lib/ops/side-menu.ts`: add `{ to: "/inventory", label: "Inventory Count", noSales: true }` under Shop after
    Item Catalog, add `"/inventory"` to `WAREHOUSE_PAGES` and to the `MenuTo` union;
  - `src/components/desk/shell.tsx`: add an icon for `/inventory` (`ClipboardList` from lucide-react);
  - `src/routes/_app/parts.tsx`: an "Inventory Count" link in its header;
  - `src/routeTree.gen.ts`, regenerated by `npx vite build`.
- Test: `scripts/inventory-pages.test.mjs`, and an update to `scripts/side-menu.test.mjs`

**Interfaces:**
- Consumes: every server function from Tasks 3–6.
- Produces:
  - `lineSaveState(prev: SaveState, ev: { type: "typed" | "sent" | "saved" | "failed"; value?: string }): SaveState`
    in `inventory-line.tsx`, exported for the test.
  - `SaveState = { value: string; status: "idle" | "saving" | "saved" | "failed" }`.
  - Labels: "Saving…", "Saved" and "Not saved — tap to retry".

The pages:
- **`/inventory` with no open count (admin):** a name box (default "<year> Year-End"), the default sheet list with
  ticks and a location per sheet, and a "Start the count" button.
- **`/inventory` with an open count:**
  - the sheet list grouped by location, with counted / lines, Done, and last entry, each sheet opening its page;
  - admin sections: Locations, Model → item ("Needs an item" first), and "Fill from the Technician Stock workbook"
    (upload, preview, Apply);
  - non-admins see only the sheet list.
- **`/inventory/$sheetId`:**
  - phone-first, one column;
  - a search box at the top that adds an item, with "Add an item not on the list" (free text);
  - item lines show a number box;
  - list mode groups machine lines by spot, each with There / Missing buttons, or "N on record · How many are here?"
    for bulk rows, plus "Found a machine not on the list";
  - each line shows its save state and "Ryan also counted this: 4 → 5" when `alsoCounted` comes back;
  - "Mark this sheet done" at the bottom;
  - a closed count shows read-only with "This count is closed".
- **Keyboard:** a number box saves on blur and on Enter; Enter moves to the next box.
- **Blind count:** the phone sheet never shows `workbook_qty` (it isn't in `LineView`). A "Not Katz stock" machine
  shows that tag, and an "On a refurb" machine shows that one.

- [ ] **Step 1: Write the failing tests:**
  - "lineSaveState never shows Saved after a failure":
    - typed "4" → sent → failed gives `{ value: "4", status: "failed" }`;
    - then sent → saved gives `saved`;
    - typing again after saved gives `idle`.
  - Source checks on the pages, as other suites do with `readFileSync`:
    - the three save labels;
    - "Numbers only";
    - "This count is closed";
    - `data-testid="inventory-line"`, `data-testid="inventory-start"`, `data-testid="inventory-seed"` and
      `data-testid="inventory-models"`.
  - `side-menu.test.mjs`: Warehouse sees `/inventory`; Sales doesn't.
- [ ] **Step 2: Run** `node --experimental-strip-types --test scripts/inventory-pages.test.mjs scripts/side-menu.test.mjs`.
  Expected: FAIL.
- [ ] **Step 3: Implement** the pages, following `parts.tsx`'s react-query patterns and the existing `Button` and
  `Input` components. Regenerate the route tree with `npx vite build`.
- [ ] **Step 4: Run the tests again, then look at the pages.**
  - Expected: the tests PASS.
  - Then run the dev server with seeded local data, sign in, and check at 390px and 1280px wide:
    - start a count;
    - count three lines;
    - stop the server mid-save and see "Not saved — tap to retry";
    - mark the sheet Done.
- [ ] **Step 5: Commit** with the message `Inventory count: the admin page and the phone sheet`.

### Task 8: PR 1

- [ ] **Step 1:** Run `npx tsc --noEmit`, then `node --test scripts/library-file-rules.test.mjs`, then `npm test` in the
  background. Expected: all pass, or every failure named in the report with whether it also fails on main.
- [ ] **Step 2: Fable review.** Give a fresh Fable subagent the diff and the spec's Why and Goals only. Check every
  finding with a test before fixing.
- [ ] **Step 3: Open the PR** with the standard body: From line, What changed, Review, Files, How to test, Tests, Ran
  against production: nothing, and Not verified. Not verified must name `0149_inventory_count.sql` (not run on a real
  database) and the seed (not tried on the real workbook, unless Chuy has sent it).

---

## PR 2: pulls, Lease / Loan, close and export

### Task 9: Open Pulls

**Files:**
- Create: `src/lib/ops/inventory-pulls.ts`
- Test: `scripts/inventory-pulls.test.mjs`

**Interfaces:**
- Consumes:
  - `PART_USES_CTE` from `part-usage-api.ts`, with `source = 'desk'` and `type <> 'deal'`;
  - `LIVE_INVOICE_SQL` from `billing-rules.ts`;
  - live `record_ns_invoices`, with a status not voided;
  - `invoices.on_sales_order_at` for rebuilds;
  - `wo_history.job_id` (billed in QuickBooks);
  - `warehouseForTech`;
  - each ticket's latest `ticket_invoices` location.
- Produces:
  - `Pull = { type: string; refId: number; label: string | null; customer: string | null; tech: string | null; location: string; partId: number; qty: number; pullDay: string | null; billed: boolean; sheetId: number | null; countedDay: string | null; when: "before" | "after" | "same" | "uncounted" }`
  - `loadPulls(sql, countId): Promise<Pull[]>`
  - `billTheseFirst(pulls: Pull[]): { type: string; refId: number; label: string | null; customer: string | null; tech: string | null; location: string; pullDay: string | null; parts: { partId: number; qty: number }[] }[]`,
    unbilled only, oldest first
- **Rules:**
  - The pull day is `used_on`.
  - Only pulls with `pullDay >= count.pull_start` count.
  - Service Dept. tickets with no bill (`isServiceDeptAccount`) aren't pulls.
  - Rebuilds are billed when `on_sales_order_at is not null`.
  - The sheet is the tech's vehicle sheet if it counted the part, else the location's parts room if it counted the
    part, else none (`"uncounted"`, treated as before).
  - The counted day is the line's `counted_at` in Chicago time.
  - `pullDay < countedDay` → before; `>` → after; `=` → same.

- [ ] **Step 1: Write the failing tests:**
  - "billed means a live NetSuite invoice; a rebuild, its Sales Order; QuickBooks history counts as billed": one case
    each, plus a voided invoice reading unbilled.
  - "before, after, same and uncounted":
    - Ryan's van counted the part on 12/20; his pulls on 12/18, 12/22 and 12/20 are before, after and same;
    - Charles has no sheet, so his pull compares with the parts room;
    - a part nobody counted is `uncounted`.
  - "pulls before the NetSuite start don't count": `used_on` 2026-08-01 is absent.
  - "shop work isn't a pull": a Service Dept. ticket with charges and no bill is absent.
  - "location follows the bill": Lance's unbilled ticket → San Antonio WH; a ticket whose invoice says Dallas WH →
    Dallas WH.
  - "Bill these first groups unbilled pulls by record".
- [ ] **Step 2: Run** `node --experimental-strip-types --test scripts/inventory-pulls.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the Produces list.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `Inventory count: Open Pulls`.

### Task 10: Lease / Loan

**Files:**
- Create: `src/lib/ops/inventory-lease.ts`
- Test: `scripts/inventory-lease.test.mjs`

**Interfaces:**
- Consumes: `ownershipGroup` from `equipment-analytics.ts`, `loadFillParts` from `account-equip-import.ts`, and the
  `inventory_lease_snapshot` table.
- Produces:
  - `LeaseLoan = { byItem: Map<number, number>; cantPlace: { account: string; model: string; serial: string | null; partNumber: string | null }[]; notSet: { account: string; model: string; serial: string | null }[] }`
  - `leaseLoanNow(sql): Promise<LeaseLoan>`
  - `snapshotLeaseLoan(sql, countId): Promise<void>`
  - `leaseLoanFor(sql, countId): Promise<LeaseLoan>`: the snapshot when the count is closed, else `leaseLoanNow`

- [ ] **Step 1: Write the failing tests:**
  - "Loaned and Leased units count per item by Part #": "Loaner", "loan" and "Lease" all count.
  - "Owned and sold units are left out, retired units too".
  - "no Part #, or one two parts share, is Can't place".
  - "ownership not set is its own list, outside the total".
  - "the snapshot freezes it": after the snapshot, a new loaned unit doesn't change `leaseLoanFor` on the closed count.
- [ ] **Step 2: Run** `node --experimental-strip-types --test scripts/inventory-lease.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the Produces list.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `Inventory count: Lease / Loan from account records`.

### Task 11: Totals and the number to enter

**Files:**
- Create: `src/lib/ops/inventory-totals.ts` (pure)
- Test: `scripts/inventory-totals.test.mjs`

**Interfaces:**
- Consumes: `Pull` (Task 9), `LeaseLoan` (Task 10), and line rows from Task 4.
- Produces:
  - `CountedLine = { sheetId: number; location: string; partId: number; qty: number }`
  - `ItemTotal = { partId: number; bySheet: Record<number, number>; byLocation: Record<string, { counted: number; addBack: number; takeOff: number; enter: number }>; counted: number; leaseLoan: number; addBack: number; takeOff: number; enter: number; flags: string[] }`
  - `countTotals(lines: CountedLine[], pulls: Pull[], lease: LeaseLoan, workbook: Map<string, number>): ItemTotal[]`
- **Machine lines:** they turn into `CountedLine` through model → item before this call. Lines on a model with no item
  are left out, and the admin sees them under "Needs an item". Lines whose `stockClass` is `not-katz` are left out of
  every total; `refurb` lines count.
- **The formula:** `addBack` is unbilled pulls whose `when` is before, same or uncounted; `takeOff` is billed pulls
  whose `when` is after; `enter = counted + leaseLoan + addBack − takeOff`. Lease / Loan goes into `enter` only, never
  into `byLocation`.
- **Flags:**
  - `"Same day — check"` when any pull is same;
  - `"100 or more"` when `counted >= 100`;
  - `"Changed 10× or by 100+"` against `workbook` (keyed `${sheetId}:${partId}`);
  - `"Counted on parts room and equipment sheets"` when a machine item has qty on both kinds.

- [ ] **Step 1: Write the failing tests:**
  - "the four pull cases":
    - counted 12; an unbilled before pull of 2 → enter 14;
    - a billed after pull of 1 → 13;
    - a billed before pull → unchanged;
    - an unbilled after pull → unchanged.
  - "Lease / Loan adds to enter, not to a location": counted 5, leaseLoan 20 → enter 25; `byLocation["Houston - WH"].enter`
    is 5.
  - "same day adds back and flags".
  - "flags at 100+ and 10×".
  - "one machine item on both kinds is flagged".
  - "Not Katz stock machines aren't totalled; refurbs are": done by the caller's mapping, so test it with a small
    `toCountedLines(lines, modelItems)` helper exported from `inventory-totals.ts`.
- [ ] **Step 2: Run** `node --experimental-strip-types --test scripts/inventory-totals.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** `countTotals`.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `Inventory count: totals and the number to enter in NetSuite`.

### Task 12: Close, reopen and progress

**Files:**
- Modify: `src/lib/ops/inventory-api.ts`
- Test: `scripts/inventory-close.test.mjs`

**Interfaces:**
- Consumes: `snapshotLeaseLoan`, `loadPulls`, `billTheseFirst` and `countTotals`.
- Produces:
  - `closeCount(sql, actor, countId)`: sets `closed`, `closed_at` and `closed_by`, and takes the snapshot
  - `reopenCount(sql, actor, countId)`: refused while another count is open
  - `loadProgress(sql, countId): Promise<{ sheets: SheetSummary[]; locationSpans: { location: string; first: string | null; last: string | null; days: number | null; flagged: boolean }[]; flags: { sheetId: number; lineId: number; text: string }[]; billTheseFirst: ReturnType<typeof billTheseFirst>; needsItem: ModelRow[]; cantPlace: LeaseLoan["cantPlace"]; notSet: LeaseLoan["notSet"] }>`
  - Server functions: `closeInventoryCount`, `reopenInventoryCount` and `getInventoryProgress` (all admin).
- **Location span:** from the first `counted_at` to the last sheet's `done_at`, or the last `counted_at` when a sheet
  isn't Done. Flagged when it's more than 2 days.

- [ ] **Step 1: Write the failing tests:**
  - "close freezes every sheet and snapshots Lease / Loan".
  - "reopen unfreezes; the next close takes a new snapshot".
  - "reopen is refused while another count is open".
  - "a location over 2 days is flagged".
  - "progress lists Bill these first, Needs an item and Can't place".
- [ ] **Step 2: Run** `node --experimental-strip-types --test scripts/inventory-close.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the Produces list.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `Inventory count: close, reopen and progress`.

### Task 13: The export

**Files:**
- Create: `src/lib/ops/inventory-export.ts`
- Test: `scripts/inventory-export.test.mjs`

**Interfaces:**
- Consumes: Tasks 9–12, and `canSeeCost` from `cost-access.ts`.
- Produces:
  - `inventoryWorkbook(sql, countId, opts: { showCost: boolean; builtAt: string }): Promise<{ filename: string; mime: string; base64: string }>`,
    following the `partUsageWorkbook` pattern
  - Server function `exportInventoryCount` (admin)
- **Tabs, in order, with these names:** "Summary", "Count", "By Location", "Equipment", "Open Pulls", "Fix in
  KatzDesk", "Lease Loan issues" and "Not in KatzDesk". Excel tab names can't hold "/".
- **Count tab columns:**
  - Item (`billing_items.item`), Part # (`sku`), Description, Class;
  - one column per sheet, grouped by location, each group followed by "<Location> subtotal";
  - "Counted Total", "Lease / Loan", "Open Pulls added back", "Billed after count taken off", "Enter in NetSuite";
  - "Unit Cost" and "Value" only when `showCost`;
  - "Flags".
- **Text cells:** Part # and Item are text cells (`cell.t = "s"`, `z = "@"`), as in `partUsageWorkbook`.
- **Summary:** its first lines are the count name, opened, closed and built at, and the exact line "Run Billing
  Backfill before entering these numbers: KatzDesk only knows a bill posted once its invoice comes back." Then per
  location: units, value (cost only), sheets done / not done, and each location's count span.

- [ ] **Step 1: Write the failing tests:**
  - "eight tabs in order".
  - "a Count row adds up": the numbers from Task 11's cases appear in the right columns.
  - "no cost columns without cost access": the Count header has no "Unit Cost" when `showCost` is false.
  - "Part # stays text": `0123` stays `"0123"`.
  - "the Summary says to run Billing Backfill first".
- [ ] **Step 2: Run** `node --experimental-strip-types --test scripts/inventory-export.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the Produces list.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit** with the message `Inventory count: the Excel export`.

### Task 14: Admin page, part 2

**Files:**
- Modify: `src/routes/_app/inventory.tsx`
- Test: `scripts/inventory-pages.test.mjs` (extend it)

The admin page gains:
- a Progress section: sheets with counted / lines and Done; location spans, with the flag "Counted over more than 2
  days"; and line flags;
- a "Bill these first" list linking each record (tickets to `/service?open=<id>`, the way other pages link them);
- "Close the count" (with a confirm), "Reopen" and "Download the count (Excel)".

- [ ] **Step 1: Write the failing source checks:**
  - `data-testid="inventory-progress"`, `data-testid="inventory-bill-first"` and `data-testid="inventory-close"`;
  - the strings "Bill these first", "Close the count" and "Download the count (Excel)".
- [ ] **Step 2: Run** `node --experimental-strip-types --test scripts/inventory-pages.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the admin page changes.
- [ ] **Step 4: Run the tests again, then look at the page.**
  - Expected: the tests PASS.
  - Then, in the dev server with local data: close the count, download the file, open it, and check that a row's
    Enter in NetSuite matches the hand math.
- [ ] **Step 5: Commit** with the message `Inventory count: progress, Bill these first, close and export on the admin page`.

### Task 15: PR 2

- [ ] **Step 1:** As in Task 8, Step 1.
- [ ] **Step 2: Fable review**, given the diff and the spec's Open Pulls, Number to enter and Export sections.
- [ ] **Step 3: Open the PR** with the standard body. Not verified must name the pulls and totals not run on live data,
  and the export not checked against NetSuite.
