# Service Tech Roster for Admins, and "View as" (Chuy approved 12/3: "Yes")

Asked by Grok after the #232 check (For You and pings). Chuy approved the proposal in chat, my picks included: the
Sales Reps list opens to Admins too; an Admin previewing a tech sees that tech's pings, read-only; the roster first.

## PR 1: the roster for every Admin

**Why:** Settings shows the Service Tech Roster only to the desk owner account (or the one "roster admin" when there's
no owner), so another Admin never sees it. Chuy expects every Admin to see and edit it.

**What changes:** the owner check splits in two.
- **Every approved Admin, and the owner** (`canUserEditRoster`): the Service Tech Roster (add a tech, active,
  rebuilds-only, link a sign-in) and the Sales Reps list.
- **The owner only, as today** (`canUserOwnDesk`, the old rule):
  - setting a user's role;
  - every equipment lock (`canLockEquipment`: lock an install's customer, take a confirmed machine off a deal, approve
    the install form, drop units from an Installed install);
  - naming the "roster admin".
- `getMyAccess`: `canEditRoster` follows the first; `canAssignRoles` and `canLockEquipment` follow the second.
- **The roster card's text:** "Any Admin can add or remove names." The roster-admin picker shows only to the owner.

**Not changing:** who is the owner, sign-in, roles, or any data. No migration.

## PR 2: "View as" (preview the desk as another role)

**Why:** to check role-gated screens (For You's "sign-in isn't linked yet" for an unlinked Service user, a linked
tech's full For You list, pings) without signing out.

**What it is:**
- **Where:** Settings → "View as", for Admins only. Pick Service, Sales or Admin, and optionally a roster tech.
- **Banner:** a banner on every page reads "Viewing as Service · <tech> — Exit". Exit returns to Admin in one tap.
- **Preview data:** the menus, buttons and Settings follow the previewed role (`getMyAccess` returns its flags). For You
  and the ping list show that tech's: the tech's linked sign-in, or no tech.
- **Read-only:**
  - While previewing, the server refuses every save (every POST server function) with "Previewing as …. Exit to make
    changes."
  - The server always acts as the real Admin, so nothing is written under the tech's name, and nobody's role or roster
    link changes.
  - A page that writes on its own just by being opened writes as the Admin, as today.
- **How:** the choice lives in a browser cookie. The desk check (`deskMiddleware`) honors it only when the real sign-in
  is an approved Admin; anyone else's cookie is ignored. A preview can only show less than the Admin's real access.
- **Known gap (v1):** data the server filters by role uses the Admin's real access: cost and margin visibility, and a
  Sales rep's own-accounts filter. Screens and buttons match the previewed role; some data may show more.

**No migration.** A fresh Fable review, because it touches the sign-in check behind every server call.
