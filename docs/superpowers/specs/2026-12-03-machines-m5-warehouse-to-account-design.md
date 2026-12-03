# One Record Per Machine, M5 part 1: warehouse → account as one step, and "Machines that were here"

Chuy approved the approaches on 12/3 ("yes, your picks"). Plan: `docs/superpowers/plans/2026-12-03-machines-m5.md` (next).
Builds on M4 (#230, migration 0151): every machine has a stored status and a timeline of status events.

## Why

M5 of the One Record Per Machine plan: "each move becomes one step that updates everything together, one kind of
move per PR". Today a move is several separate saves across the warehouse record (`assets`), the account unit
(`account_equipment`) and the request or install. A failure part-way leaves them disagreeing, and that drift is what
Equipment Mismatches and Link Check keep showing (M1 found 80 serials on both an account and an unsold warehouse
record).

Chuy, 12/3: start with **warehouse → account**. "The history of asset should follow the machine, but leave a history
of it on the account during the time it was there." He picked a **"machines that were here"** record on the account.

## Goals

1. **Stock Assign is one step.** An Assign (Admin direct, or a request an Admin approves) saves the request's decision,
   the warehouse record and the account unit together, or none of them.
2. **Installed is one step.** Marking an install Installed also takes its warehouse records off "Pulled for install"
   and puts them at the account, together with the Installed flag, or none of it.
3. **The machine's history follows it.** The account unit lands on the warehouse record's machine, serial or not, so
   the warehouse history (received, rack moves, holds, the request, rebuilds) stays on one timeline. This closes M1's
   known gap, where a no-serial unit got a new machine on reaching the account.
4. **One event per real move.** The timeline shows "pulled" when the machine leaves the rack for an install and
   "placed" when it's installed. It no longer shows "placed" when the install list is merely saved.
5. **"Machines that were here"** on the account: every machine that was at the account and left (other than by
   retire), when it was there, where it went, and a link to its history for that stay.

## Non-goals

- Other moves (account → account, back to stock, rebuild, retire). They come in later M5 PRs. Retire stays as it is
  (Chuy, 12/2).
- Fixing old drift in the data. Installs already Installed whose warehouse records still read "Pulled for install"
  get counted and listed on Link Check, read-only. A fix button is a later offer, and nothing changes live data
  during publish.
- Changing what the Equipment tab shows for a pending install. Its units stay listed, as today.
- Undoing Installed. Un-marking an install doesn't move its warehouse records back; Return to barn exists for that.
- Ticket (service job) assignments. `assignAssetToServiceFor` pulls a record for a ticket. A ticket finishing isn't an
  install, and it stays as it is.

## Anti-goals (a failure even if it works)

- A move that can still end half-done: a warehouse record saying "at the account" with no unit there, or an install
  Installed with its records still pulled.
- A unit quietly taken off another account with nothing left behind on that account.
- A save that used to work now failing, other than a move that is refused and leaves everything as it was.
- Business rules moved into SQL that Grok and Cursor can't follow. The move's logic stays in TypeScript.

## Constraints

- Team rules (`AGENTS.project.md`). Migrations run during the publish build against live Neon. The two checks must
  pass before a PR. Never run imports, cleanups or deletes against production.
- The app has no multi-statement transactions today. Each `sql.query` is its own transaction, and `sql.as(actor,
  action)` runs one statement with `katz.actor` and `katz.action` set. Production uses a `pg` Pool (`src/lib/db.ts`
  `createNeonSql`), which can hold one client for several statements. PGlite has `pg.transaction`.
- M4's deferred triggers refresh a machine's status at the end of each transaction. One transaction therefore gives
  one refresh and at most one event per machine.
- M1's trigger keeps a no-serial record on the machine it's given (`katz_machine_for`). Marking a machine
  `merged_into` another moves the rows that link to it (M2: ticket units, install lists, PM links, and so on), but not
  the account unit or warehouse record that holds it. So "this unit is that record's machine" means either giving the
  unit the record's machine on insert, or setting the unit's `machine_id` to the record's machine and then marking its
  old machine `merged_into` the record's.
- Install machine lists store model and serial only, with no warehouse record id. A no-serial record and its unit can
  only be paired by model.
- Two paths mark an install Installed: the install window's save (`updateInstall`, `src/lib/ops/api.ts` ~1987) and the
  Corrigo import (`src/lib/ops/corrigo-import.ts` ~895, which sets `equip_status`). The import never builds an
  install's account units (`syncInstallUnits`); opening the install does. The list sync skips a row whose serial is
  on another account and notes it on the install (`inspection-api.ts` ~1243). Moving it is a move request's job.
- High risk: migrations/ and an import (Corrigo), so the PR gets a fresh Fable review.

## Approaches

**The move itself.**
- **A. Run several saves as one step in the app (picked).** A small transaction helper on the database client holds
  one connection, runs the move's saves in order, and keeps them all or none. The move's rules stay in TypeScript, and
  every later M5 move reuses the helper. Risk: a helper inside the step that grabs its own connection (a fresh
  `getSql()`) would slip outside it. A test that makes the last save fail and checks the first was undone guards it.
- B. One database function per move. All-or-nothing by design, but the rules live in SQL inside a migration, harder
  for the other agents to edit, and every tweak needs a migration.
- C. One large SQL statement (writable CTEs), as the rebuild pull does. Nothing new needed, but Assign's branches (a
  unit already there, a blank unit taking the serial, the lock check) get hard to read.

**"Machines that were here".**
- **A. Read it from M4's timeline (picked).** Every status event stores the state the machine left and the state it
  went to, with the account's name and id, so no new table is needed. It starts from M4's publish (12/2), like the
  timeline. Earlier departures exist only as Retired copies.
- B. A "stays" table written on every move. Faster to read, but one more copy to keep in step, which is what M5 is
  removing.

Two PRs: **PR A**, the move, then **PR B**, "machines that were here".

## PR A: warehouse → account as one step

### 1. The transaction helper

- `Sql` gets an optional `transaction<T>(fn: (tx: Sql) => Promise<T>, who?: { actor: string; action?: string | null }):
  Promise<T>`.
  - Neon: one pool client, `begin`, `set_config('katz.actor' / 'katz.action', …, true)` when `who` is given, `fn(tx)`,
    then `commit`, or `rollback` and rethrow.
  - PGlite: `pg.transaction`.
- `tx` is a full `Sql`: tagged template and `query`. `tx.as(actor, action)` inside a transaction only sets the two
  settings on the same connection, with no nested `begin`. `tx.transaction(fn)` runs `fn(tx)` (no nesting).
- Code inside a step uses only `tx`. Anything that today reaches for its own client inside these paths is passed `tx`.
- **My call:** a client with no `transaction` (some test clients) runs `fn(sql)` as today, without the all-or-nothing
  guarantee. Production and PGlite always have one. The move tests use a client that does.

### 2. Stock Assign

Both `requestStockAssign` (an Admin assigning directly) and `decideStockAction` (approving a request) run as one step,
tagged with the approver as actor and the action `assign`:
- the request row (`asset_stock_actions`: insert approved, or mark the pending one approved);
- the warehouse record (`finalizeAssign`'s update, unchanged);
- the account unit (`putOnAccount`).

What changes in `putOnAccount`:
- **The machine follows.** A new unit is inserted with `machine_id` = the warehouse record's machine. A blank unit of
  the same model that takes the serial (today's `accountUnitWithSerial` branch) gets its machine merged into the
  record's, unless they're already the same. With a serial, M1 already puts them on one machine.
- **A serial already on another account.** Today the unit is quietly rewritten to the new account. Now:
  - The unit still moves in place and keeps its id, so its tickets, PMs and links come along.
  - The move is no longer silent. Equipment history records it under the `assign` action, M4 writes a "moved" event,
    and PR B shows it on the old account under "were here".
  - The Assign window (direct) and the approve list both say "SN … is on <account>. Approving moves it here." before
    the button is pressed.
- A locked unit still refuses (`assertUnlocked`), and the whole step is undone.
- Equipment history gets a new action `assign`, labelled "Placed from the warehouse" (`unit-history.ts`
  `HistoryAction` and `ACTION_LABEL`, and the Machine page's verb).

### 3. Installed

When a save turns an install Installed (it wasn't before, it is after), one step does all of this:
- **Its units first.** The step runs the install's list sync, as opening the install does, so its account units
  exist. The Corrigo import never ran it.
- **Each warehouse record** (`assets` with `install_id` = the install and `status = 'assigned'`) whose machine now has
  a unit on this account ends the way an approved Assign leaves a record:
  - `status = 'at-account'`, `site = 'account'`, no rack spot;
  - `sold_to` and `sold_to_id` = the install's account;
  - the "System (assigned)" lock cleared;
  - `install_id` kept, so the record still names its install;
  - an activity line "Installed at <account> with install #N".
- **No-serial pairing.** Each record with no serial is paired with a unit of the same model that has no serial and
  that this install made (`created_by_install`) or lists. The pairs go in id order, skipping units already on a
  warehouse machine and locked units. The unit's `machine_id` becomes the record's machine, and its old machine is
  marked `merged_into` the record's, so M2 moves its rows.
- **A record that can't go stays pulled, and Installed still goes through.** That covers three cases:
  - its serial is on another account, waiting on a move request;
  - a person (not "System (assigned)") has locked it;
  - it has no serial and no unit to pair with.
  Link Check lists each one with its reason (§5). Installed never refuses because of a record (anti-goal: a save that
  worked now failing).
- **The Installed flag** (`complete`, `equip_status`) is written in the same step, after the records. Only a real
  error rolls the step back. Then the install is not Installed, its records stay pulled, and the window shows the
  error.

Callers, all running the same step:
- **The install window** (`updateInstall`). The step runs after the save's other writes. The rest of the save stays
  as it is.
- **The Corrigo import.** For a row that turns an install Installed, the row's update and the step run in one
  transaction. A failure puts that row on the import's refused list (`refused`, with the reason), and the run carries
  on. Rows that don't change Installed are untouched.
- **A ticket merged into an install that's already Installed** (`ticket-install-merge.ts`). The pulled records it
  brings over go through the step.
- **A move request approved** (`decideMoveRequest`) for a serial whose install is already Installed. Once the unit is
  on the account, that record goes through the step.

### 4. The M4 rule: "pulled" until it's installed

`katz_machine_state` (migration 0151) puts an account unit first. A pending install's units are already on the account,
so a pulled machine reads "At <account>" before it's installed, and "placed" fires when the list is saved.

The new migration replaces the function so that, before the account-unit rule, it checks for a warehouse record with
`status = 'assigned'` and an `install_id` whose install isn't Installed. If every account unit on the machine was made
by that install (`created_by_install`), the state is `job` (`install_id`). An account unit from anywhere else still
wins, as today.

A deferred trigger on `installs` (update of `complete` or `equip_status`) refreshes the machines of that install's
assigned records and of the units it made, so the "placed" event comes at Installed. Same style as 0151:
`katz_machine_refresh`, never blocking the save, and a 15s lock timeout.

**A retired copy beats an at-account warehouse record (my call).** Retire doesn't touch the warehouse record. Once a
machine shares its record (Goal 3), retiring the unit would leave it reading "At <account> (by its warehouse record)"
with no "retired" event. In the replaced function, a retired copy with no live unit wins over a record that reads
"account" only through `sold_to`. It doesn't win over one in stock, assigned, sold or removed. Retire itself is
unchanged (Chuy, 12/2).

**Known limit (my call).** A no-serial unit made by a pending install has its own machine until Installed pairs it.
That machine still gets "placed" when the list is saved, and "merged" at Installed. The record's machine, which
carries on, gets one "placed" at Installed. Pairing earlier would mean guessing by model before the install is
done.

**The fill.** The migration re-reads every machine's state, as 0151 did, with no events and `status_at` left as it is.
Machines that now read `job` change quietly.

### 5. Link Check

Under the Machines section, "Pulled for an install that's Installed": warehouse records with `status = 'assigned'`
whose install is Installed. They're counted by reason, with the first few of each listed (record, install #, account):
- **waiting on a move:** its serial is on another account;
- **locked:** a person locked it;
- **no unit to pair:** no serial and no unit to pair with;
- **can be placed:** everything else. That's old drift from before M5, or a record pulled onto an install that was
  already Installed; the step would place it. (Renamed from "from before M5" after the Fable review: those later pulls
  can make it grow.)

### 6. Checks

- **Tests (PGlite, real migrations, made-up data):**
  - Assign direct and approved: one step, one "placed" event, the unit on the record's machine with and without a
    serial, and a failure in the unit save undoing the record and the request.
  - A serial on another account: it moves in place with a "moved" event.
  - Installed through the window and through the Corrigo import: records at the account, pairing, a failure leaving
    the install not Installed (the import's row on `refused`);
  - a record that stays pulled, for each reason, with Installed still going through;
  - a ticket merged into an Installed install, and a move request approved afterwards;
  - retiring a unit whose machine shares an at-account record reads "Retired".
  - The rule tweak: "pulled" until Installed, then "placed" once.
  - The helper on its own: rollback, `as` inside a step, and no nesting.
- **Live (Chuy presses, Grokatron reads):**
  - one real Assign approved;
  - one real install marked Installed;
  - each machine shows one "placed" event, and its warehouse record reads at the account;
  - Link Check "different" stays 0.

## PR B: "Machines that were here"

- **Where:** the account's equipment list, under Retired, in the account window and wherever that list shows (the
  ticket window), like Retired.
- **What a row is.** A **stay** is one machine's time at the account. It's read from the departure:
  - It ends with a status event whose `from_state` is at this account and whose `to_state` isn't.
  - It starts with that machine's previous event, if that event put it at an account. A customer rename or merge
    changes the account's name or id with no event, so the arrival may name the old account. With no such event, the
    stay began before 12/2.
  - Only ended stays are listed; current machines are on the Equipment list.
  - Stays ended by `retired` are left out, because they're on Retired, where Put back lives.
  - Stays ended by `merged` are left out. The machine wasn't moved, it became another machine record (pairing, or a
    blank unit taking a serial), and that machine carries on.
  - A machine that came and went twice has two rows.
- **"At this account"** uses M4's rule (`katz_machine_same_customer`): by account id when the state has one, else by
  name in any capitals. A stay that ended at an account before it was merged away stays with that account.
- **Row:**
  - model and serial ("no serial");
  - the dates: "12/4 – 1/15", or "before 12/2 – 1/15" when the stay began before M4's timeline;
  - where it went, from the end event's `to_state`: "moved to <account>", "back to the warehouse", "sold to <account>",
    "pulled for install #N", "onto a rebuild", "no record left";
  - "History ›".
- **Sketch:**
  ```
  Machines that were here · 2
    Bunn ITCB-DV · SN ITCB083077   12/4 – 1/15 · moved to Zz Diner     History ›
    Mahlkonig E65S · no serial     12/9 – 2/2 · back to the warehouse   History ›
  ```
- **"History ›"** opens `/machines/:id?from=YYYY-MM-DD&to=YYYY-MM-DD`. The Machine page then shows only that period's
  history, with a line "Showing <from> – <to> at <account> · Show all".
- **No new table.** It's read from `machine_events`. An index on the account in `from_state`/`to_state` is the
  builder's call, if the read is slow.
- **Checks:**
  - tests with made-up events: a move away, back to the warehouse, sold, retired (left out), merged (left out), came
    back and left again, an account merged into this one after the machine arrived, and a stay from before 12/2;
  - live: the list on an account that has had a move since 12/2.

## Calls I made after the builder check (12/3)

- Installed never refuses because of one warehouse record. A record it can't move stays pulled, and Link Check lists
  it with the reason.
- The step builds the install's units first (the Corrigo import never did). A serial on another account still waits
  for its move request, and the record follows when the request is approved.
- The Corrigo import runs each Installed row and its step together; a failure lands on its refused list.
- A ticket merged into an Installed install sends its pulled records through the step.
- A retired copy beats a record that's "at the account" only by its warehouse record.
- No-serial machines are paired at Installed, not before.
- "Were here" leaves out stays that ended in a machine merge, and reads a stay's start from the machine's previous
  event, so a customer merge doesn't need a merged-into record.

## Left to the builder

- Names and where the step functions live (for example `src/lib/ops/machine-moves.ts` for the Installed step and the
  pairing), and how `decideStockAction` and `requestStockAssign` are split so the step wraps exactly the writes listed.
- Whether the Assign warning reads the serial's account when the window opens or when the request is listed.
- Row order in "were here": newest departure first is the default.
- How the Machine page filters history to a period, using the same History list.
