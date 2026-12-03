import { createServerFn } from "@tanstack/react-start";
import { getSql, type Sql } from "@/lib/db";
import { deskMiddleware } from "@/lib/ops/access";
import { workLabel } from "@/lib/ops/assign-pings";
import { todayChicago } from "@/lib/ops/clock";
import { cleanTime } from "@/lib/ops/day-board";
import type { ForYouItem } from "@/lib/ops/for-you";
import { flagOn } from "@/lib/ops/flag";
import { loadInspectionSummaries } from "@/lib/ops/inspection-api";
import { isoDayOrNull } from "@/lib/ops/iso";
import { isInstalled } from "@/lib/ops/install-status";
import { canonicalTechName, sameTech } from "@/lib/ops/tech-match";
import { CLOSED_CALL, CLOSED_PM } from "@/lib/ops/ticket-status";

/**
 * "For You" (Chuy, 12/3): the open service calls, TLCs, PMs and installs of the tech linked to this sign-in on the
 * roster, and how many pings are unread. A sign-in with no tech linked gets `tech: null` (the screen says how to link
 * one). Reads only.
 */
export type ForYou = { tech: string | null; today: string; items: ForYouItem[]; unread: number };

const text = (v: unknown) => (v == null ? "" : String(v).trim());

export async function forYouFor(sql: Sql, userId: string, today = todayChicago()): Promise<ForYou> {
  const unread = Number(
    (await sql.query<{ n: number }>("select count(*)::int as n from desk_notifications where user_id = $1 and read = false", [userId]).catch(() => [{ n: 0 }]))[0]?.n ?? 0,
  );
  // One small read (not the roster's whole setup on every refresh). No column yet: nobody is linked.
  const tech = (
    await sql
      .query<{ name: string }>("select name from desk_techs where user_id = $1 and active = true order by id limit 1", [userId])
      .catch(() => [] as { name: string }[])
  )[0];
  if (!tech) return { tech: null, today, items: [], unread };
  const mine = (...names: unknown[]) => names.some((n) => text(n) && sameTech(text(n), tech.name));
  const other = (a: unknown, b: unknown) => {
    const t = [a, b].map(text).find((n) => n && !sameTech(n, tech.name));
    return t ? canonicalTechName(t) ?? t : null;
  };
  const items: ForYouItem[] = [];

  const jobs = await sql.query<Record<string, unknown>>(
    `select id, kind, call_id, wo, customer, equipment, issue, status, done, scheduled, sched_time, technician, technician2, urgency
       from service_jobs
      where duplicate_of is null and merged_install_id is null and coalesce(done, false) = false`,
  );
  for (const j of jobs) {
    if (CLOSED_CALL.has(text(j.status)) || !mine(j.technician, j.technician2)) continue;
    const kind = j.kind === "tlc" ? "tlc" : "service";
    items.push({
      kind,
      id: Number(j.id),
      label: workLabel(kind, { id: Number(j.id), wo: text(j.wo) || null, callId: text(j.call_id) || null }),
      customer: text(j.customer),
      detail: text(j.issue) || text(j.equipment) || null,
      status: text(j.status) || null,
      date: isoDayOrNull(j.scheduled),
      time: cleanTime(text(j.sched_time)),
      partner: other(j.technician, j.technician2),
      preInspection: null,
      urgent: /urgent|emergency|high/i.test(text(j.urgency)),
    });
  }

  const pms = await sql.query<Record<string, unknown>>(
    `select id, wo, customer, equipment, status, done, projected, sched_time, technician
       from pm_jobs where moved_job_id is null and coalesce(done, false) = false`,
  );
  for (const p of pms) {
    if (CLOSED_PM.has(text(p.status)) || !mine(p.technician)) continue;
    items.push({
      kind: "pm",
      id: Number(p.id),
      label: workLabel("pm", { id: Number(p.id), wo: text(p.wo) || null }),
      customer: text(p.customer),
      detail: text(p.equipment) || null,
      status: text(p.status) || null,
      date: isoDayOrNull(p.projected),
      time: cleanTime(text(p.sched_time)),
      partner: null,
      preInspection: null,
      urgent: false,
    });
  }

  const installs = (
    await sql.query<Record<string, unknown>>(
      `select id, wo, customer, equipment, equip_status, complete, install_date, sched_time, technician
         from installs where archived = false and coalesce(complete, false) = false`,
    )
  ).filter((i) => mine(i.technician) && !isInstalled({ complete: flagOn(i.complete), equipStatus: text(i.equip_status) }));
  const inspections = await loadInspectionSummaries(
    sql,
    installs.map((i) => Number(i.id)),
  ).catch(() => new Map());
  for (const i of installs) {
    const overall = inspections.get(Number(i.id))?.overall ?? "Not started";
    items.push({
      kind: "install",
      id: Number(i.id),
      label: workLabel("install", { id: Number(i.id), wo: text(i.wo) || null }),
      customer: text(i.customer),
      detail: text(i.equipment) || null,
      status: text(i.equip_status) || null,
      date: isoDayOrNull(i.install_date),
      time: cleanTime(text(i.sched_time)),
      partner: null,
      preInspection: overall === "Passed" ? null : String(overall),
      urgent: false,
    });
  }
  return { tech: tech.name, today, items, unread };
}

export const getForYou = createServerFn({ method: "GET" })
  .middleware([deskMiddleware])
  .handler(async ({ context }): Promise<ForYou> => {
    // "View as" (12/3): the previewed tech's sign-in while an Admin previews.
    const { effectiveUserId } = await import("@/lib/view-as.server");
    return forYouFor(await getSql(), effectiveUserId(context.userId));
  });
