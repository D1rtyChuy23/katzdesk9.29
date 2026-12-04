# One Record Per Machine, M5 part 2: back to stock as one step

Chuy, 12/4: "Next pr". His picks:
- a returned machine's account unit comes **off the account**, not retired, and shows under "Machines that were here";
- a locked account unit **doesn't block** the return.

This builds on part 1 (`2026-12-03-machines-m5-warehouse-to-account-design.md`).

## The problem today

Return to barn (`returnAssetToWarehouseFor`) moves the warehouse record back to a rack. It never touches the account. The unit the Assign or the Installed step put there stays listed. The result:
- the account shows a machine that is sitting on a rack;
- the machine's timeline never says it came back;
- a second Assign of the same record makes a second unit on another account.

The Fable review of part 1 reproduced this (finding 1). Part 1 fixed the shared machine, but not the stale unit.

## Goals

1. **One step.** Return to barn moves the record to its rack and takes the machine's account unit off the account, together or not at all (`oneStep`).
2. **Off the account, not retired.**
   - The unit leaves the account's equipment list and doesn't appear on the Retired list (no Put back).
   - Its record and its links (pre-inspection units and photos, PM runbook links, ticket units) are kept as a hidden copy in `account_equipment_retired`, marked `off_kind = 'returned'`.
   - Nothing linked to it is lost. A delete would cascade those links away.
3. **One event.** The timeline shows one "returned" (account → stock). "Machines that were here" lists the stay as "back to the warehouse", with History ›.
4. **A lock doesn't block it** (Chuy). The copy keeps who had locked it and when, so the lock is on record.
5. **The Return form says so before it saves:** "SN … on <account> comes off the account."

## Which unit comes off

- Every account unit on the record's machine (`account_equipment.machine_id = assets.machine_id`), usually one.
- A record with no machine, or a machine with no unit, returns as today.
- This applies only to a record **at the account** (`status = 'at-account'`, or `sold_to` set and not sold).
  - A record still pulled for a pending install is out of scope: it is "Remove" from the install, as today. A pending install's own unit stays on its list.
  - Sold records keep the owner's rule and stay out of scope.

## Steps inside the one step

1. The checks Return has today: rack, level, bay, hold. The record's own lock: an assignment's lock comes off, a person's lock still waits for the owner, as today.
2. For each unit on the machine:
   - **An Eversys module still on the unit refuses the return.** The message names it, the same message Retire gives ("Swap it or return it first").
   - Otherwise:
     - take it off open install lists (as Retire does);
     - copy it with `off_kind = 'returned'`;
     - drop its links (they're kept in the copy);
     - delete it.

     The account unit's own lock is not checked (Chuy).
3. The warehouse record goes to its rack (today's update), with the activity line and the rack-arrival flag.

The serial guard and M4's deferred status trigger run at commit, so the machine is read once: "returned".

## Migration 0154 (additive)

- `alter table account_equipment_retired add column if not exists off_kind text;` — null means retired; `'returned'` means off the account by a return.
- `katz_machine_state` (0153): the retired-copy lookups skip `off_kind = 'returned'` copies. Otherwise, a machine returned and later sold to the same account would read "retired".
- No fill, and no data changes at publish.

## Reads that change

- **The Retired list** (`listRetiredUnits`) and its counts leave out `off_kind = 'returned'`.
- **Put back** refuses a returned copy.
- **Link Check:** one count of "returned copies", read-only.

## Non-goals

- Account → account moves and rebuilds: later M5 PRs.
- Units that were returned before this PR. Those records are already on racks, with their units still listed on accounts. Link Check counts them ("on a rack, unit still on an account"). A fix button, like Place them, is a later offer.
- Undoing a return. Assign it again.

## Risks and checks

- **High risk:** a migration, and it removes account rows. A Fable review is given only the diff and the goal.
- **Tests:**
  - return with one unit, with none, with two;
  - a locked unit;
  - an Eversys module (refused, nothing saved);
  - links kept in the copy;
  - a failure part-way keeps nothing;
  - the Retired list and Put back skip the copy;
  - the machine reads "stock" with one "returned" event;
  - "Machines that were here" shows the stay;
  - a later sale to the same account reads "sold", not "retired".
- **Not verified until publish:** 0154 on Neon.
