/**
 * "For You" on the home page (Chuy, 12/3: "make it easy to notify or show the techs what is pending for them when they
 * open the app"). A tech's open work, grouped by when it is due. Pure: the server builds the items, the screen and
 * node --test group them.
 */
import { addDays } from "./clock.ts";
import { isoDayOrNull } from "./iso.ts";

export type ForYouKind = "service" | "tlc" | "pm" | "install";

export type ForYouItem = {
  kind: ForYouKind;
  id: number;
  /** "Service call SC-…", "PM #12", "Install WO-…". */
  label: string;
  customer: string;
  /** Equipment or the issue, for a second line. */
  detail: string | null;
  status: string | null;
  date: string | null;
  time: string | null;
  /** The second tech on a ticket ("with Oliver Garcia"), when it isn't you. */
  partner: string | null;
  /** Installs: the pre-inspection, when it hasn't passed. */
  preInspection: string | null;
  urgent: boolean;
};

export type ForYouBucket = "overdue" | "today" | "week" | "later" | "unscheduled";

export const FOR_YOU_BUCKETS: { key: ForYouBucket; label: string }[] = [
  { key: "overdue", label: "Overdue" },
  { key: "today", label: "Today" },
  { key: "week", label: "Next 7 days" },
  { key: "unscheduled", label: "No day set" },
  { key: "later", label: "Later" },
];

export function bucketOf(date: string | null | undefined, today: string): ForYouBucket {
  const day = isoDayOrNull(date);
  if (!day) return "unscheduled";
  if (day < today) return "overdue";
  if (day === today) return "today";
  return day <= addDays(today, 7) ? "week" : "later";
}

/** The items in each bucket, by day then time (no time last), then by label. Empty buckets are left out. */
export function groupForYou(items: readonly ForYouItem[], today: string): { key: ForYouBucket; label: string; items: ForYouItem[] }[] {
  const order = (a: ForYouItem, b: ForYouItem) =>
    (a.date ?? "").localeCompare(b.date ?? "") ||
    (a.time ?? "99:99").localeCompare(b.time ?? "99:99") ||
    Number(b.urgent) - Number(a.urgent) ||
    a.label.localeCompare(b.label);
  return FOR_YOU_BUCKETS.map((b) => ({ ...b, items: items.filter((i) => bucketOf(i.date, today) === b.key).sort(order) })).filter((b) => b.items.length);
}

/** "3 overdue · 2 today": the line under the heading. */
export function forYouSummary(items: readonly ForYouItem[], today: string): string {
  const n = (k: ForYouBucket) => items.filter((i) => bucketOf(i.date, today) === k).length;
  const parts = [n("overdue") ? `${n("overdue")} overdue` : null, n("today") ? `${n("today")} today` : null, n("week") ? `${n("week")} in the next 7 days` : null];
  const out = parts.filter(Boolean).join(" · ");
  return out || (items.length ? `${items.length} open, none due this week` : "Nothing open for you");
}

/** The menu pages a tech's work is on. */
export type MenuBadgeRoute = "/service" | "/tlc" | "/pms" | "/installs";
const ROUTE_OF: Record<ForYouKind, MenuBadgeRoute> = { service: "/service", tlc: "/tlc", pm: "/pms", install: "/installs" };

/** Menu badges (12/3): how many of the tech's items on each page are overdue or due today. Pages with none are left out. */
export function menuBadges(items: readonly ForYouItem[], today: string): Partial<Record<MenuBadgeRoute, number>> {
  const out: Partial<Record<MenuBadgeRoute, number>> = {};
  for (const i of items) {
    const b = bucketOf(i.date, today);
    if (b !== "overdue" && b !== "today") continue;
    const r = ROUTE_OF[i.kind];
    out[r] = (out[r] ?? 0) + 1;
  }
  return out;
}
