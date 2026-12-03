/**
 * Sends the assignment pings (Chuy, 12/3): a tech put on, taken off, or kept on a service call, TLC, PM or install
 * that moved to another day or time hears it in the bell. Only a tech linked to a Desk sign-in on the roster gets one
 * (never a name guess: two techs can share a name), and never the person who made the change. Closed work sends
 * nothing. A ping that cannot be sent never blocks the save.
 */
import type { Sql } from "@/lib/db";
import { assignmentChanges, assignmentPingText, whenLabel, workLabel, type AssignKind, type AssignState } from "./assign-pings";
import { deliverPings } from "./notify";
import { sameTech } from "./tech-match";

export async function pingAssignment(
  sql: Pick<Sql, "query">,
  opts: {
    fromUserId: string;
    kind: AssignKind;
    id: number;
    customer: string | null | undefined;
    wo?: string | null;
    callId?: string | null;
    before: AssignState | null;
    after: AssignState;
    /** Completed, cancelled or installed: nobody is pinged. */
    closed?: boolean;
  },
): Promise<number> {
  try {
    if (opts.closed) return 0;
    const changes = assignmentChanges(opts.before, opts.after);
    if (!changes.length) return 0;
    // One small read: the roster's techs that have a sign-in (no link yet, or no column yet: nobody to tell).
    const linked = await sql
      .query<{ name: string; user_id: string }>(
        `select t.name, t.user_id from desk_techs t join desk_accounts a on a.user_id = t.user_id
          where t.active = true and a.approved = true and coalesce(a.denied, false) = false`,
      )
      .then((rows) => rows.map((r) => ({ name: r.name, userId: r.user_id })))
      .catch(() => [] as { name: string; userId: string }[]);
    if (!linked.length) return 0;
    const work = workLabel(opts.kind, { id: opts.id, wo: opts.wo, callId: opts.callId });
    const when = whenLabel(opts.after.date, opts.after.time);
    let sent = 0;
    for (const change of changes) {
      const tech = linked.find((t) => sameTech(t.name, change.tech));
      if (!tech?.userId || tech.userId === opts.fromUserId) continue;
      // Each on its own: one that cannot be delivered never keeps the next from going.
      try {
        const res = await deliverPings(sql as Sql, {
          fromUserId: opts.fromUserId,
          body: assignmentPingText(change, work, String(opts.customer ?? ""), when),
          entityType: opts.kind,
          entityId: opts.id,
          toUserIds: [tech.userId],
        });
        sent += res.sent.length;
      } catch (e) {
        console.error("[assign-pings] not sent to one tech:", e instanceof Error ? e.message : e);
      }
    }
    return sent;
  } catch (e) {
    console.error("[assign-pings] not sent:", e instanceof Error ? e.message : e);
    return 0;
  }
}
