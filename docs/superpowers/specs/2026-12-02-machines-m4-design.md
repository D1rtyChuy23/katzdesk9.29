# M4: machine status and events — design

From: Claude — 2026-12-02 — for: Chuy. Approved by Chuy in chat on 12/2 ("Go"). Phase M4 of
`claude/One Record Per Machine Plan.md` (project doc): "Machine events and current status, kept up to date from the old
tables", checked by "Equipment Mismatches rebuilt from machines agrees".

## Intent

Every machine (M1's `machines` table) gets a current status and a timeline that starts at publish, kept up to date from
the old tables. Nothing about how a save works changes: that's M5, which turns each move into one step.

## Approaches (Chuy picked C)

- **A. Work status out on each read, store nothing.** No drift, but no timeline, and not "kept up to date".
- **B. Each move function writes its own events.** 30+ move paths (sell, assign, pull, return, retire, put back, refurb,
  install sync, imports); one missed path is a wrong status, and M5 rewrites them anyway.
- **C. One status rule, refreshed by the database whenever an old record changes (chosen).** Every path is covered,
  imports included; the timeline is written only when a machine's status or place actually changes.

## Decided (Chuy, 12/2)

- Until M5, a move between accounts (today two saves: retire from A, add to B) shows as two events, "retired" then
  "put on B". Events are never guess-merged.
- The timeline starts at publish. Past moves stay in the History the Machine page already reads from the old tables.
  No backfilled events.

## The status rule (`katz_machine_state(machine_id)`)

One function reads a machine's records and gives its state as JSON. First match wins:

1. **At an account**: an account unit (`account_equipment`) has the machine. The newest, if old data has two.
   `customer`, `customer_id`. `also_in_warehouse` when an in-stock warehouse record also has it (the serials Link
   Check already counts as "on an account and an unsold warehouse record").
2. **On a rebuild**: a rebuild machine row pulled and not yet stocked. `rebuild_id`, `rebuild` (its title).
3. **A warehouse record** (`assets`; the best one if several: assigned, then in place, then sold, then removed):
   - `assigned` → **pulled for a job** (`install_id`, `job_id`);
   - a `sold_to` on a ready, deployed or at-account record → **at an account** by its warehouse record (`customer`,
     `customer_id` from `sold_to_id`);
   - `sold` (status or site) → **sold** (`customer` = sold to);
   - `removed` (status or site) → **removed**;
   - otherwise → **in stock** (`site`, `spot` = pallet-level-line).
4. **Retired**: only a retired copy whose unit isn't back. `customer` it was retired from.
5. **No record** (`none`): every record is gone (a warehouse record deleted by rack review).

A machine merged into another (`merged_into`) has status `merged`; its target is refreshed.

## What's stored

- `machines.status` (text), `machines.state` (jsonb: the rule's output), `machines.status_at` (the time of its last
  status event; empty until it has one).
- `machine_events`: `machine_id`, `at`, `kind`, `from` and `to` (jsonb states), `actor` and `action` (from
  `katz.actor`/`katz.action`, as equipment history records them), `source_table`, `source_id`.
- Event kinds, from the change of status or place: `received`, `placed`, `moved` (account to account), `put_back`,
  `pulled` (for a job), `returned` (to stock), `to_rebuild`, `from_rebuild`, `moved_in_warehouse` (site or spot),
  `sold`, `retired`, `removed`, `gone`, `merged`, `changed` (anything else). A change of `also_in_warehouse` alone
  updates the state without an event. `put_back` only onto the account it was retired from; retired at A and added at
  B is `retired`, then `placed`. A record after every record was gone is `received`.
- The same account: by its id when both states have one, else by name in any capitals. A customer rename or merge
  (`customer-identity.ts`) tags its writes with the action `rename`, so the state follows the new name or id with no
  event, and equipment history reads "Account renamed" rather than "Moved" (review fix, 12/2).

## How it's kept up to date

Deferred row triggers (like M2's follow triggers) on `account_equipment`, `account_equipment_retired`, `assets` and
`rebuild_machines` call `katz_machine_refresh(machine_id, table, id)` for the old and new machine of each changed row,
when the columns the rule reads change. They fire on every update and compare the columns themselves, because a
record's machine changes in its own BEFORE trigger on a serial edit, which an "update of" trigger doesn't see. A
trigger on `machines.merged_into` refreshes both machines, and one on `rebuilds.title` refreshes the machines on it. The refresh
compares the fresh state with the stored one and writes the event only on a change. It only ever writes `machines` and
`machine_events`; a failure inside it is caught and logged so it can never block a save (a stale status shows on Link
Check instead).

The migration fills every machine's current state, with no events. Like 0138–0148, it waits at most 15s for a lock.

## What you see

- **Machine page:** the status in the header ("At ZZ Diner", "In stock · Barn · back rack A-2-3", "On rebuild …"), with
  "also in the warehouse" when it applies; status events in History.
- **Link Check → Machines:** machines per status; "also in the warehouse"; stored status vs. a fresh read (should be 0
  different); events so far.
- **Link Check → Equipment Mismatches both ways:** installs with a mismatch by today's rules and by machine (a list row
  and a visit unit on the same machine match; rows with no machine fall back to today's rule), and the installs where
  the two disagree.

## The check before M5

Stored status always matches a fresh read (0 different), and Equipment Mismatches by machine agrees with today's list,
with any difference listed and explained.

## Left to the builder

Exact column names, the event wording on the page, query shapes, and how Link Check lays the numbers out.
