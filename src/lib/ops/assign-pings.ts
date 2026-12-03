/**
 * Assignment pings (Chuy, 12/3: "make it easy to notify or show the techs what is pending for them"). When a service
 * call, TLC, PM or install gets a tech, loses one, or moves to another day or time, the tech hears it in the bell.
 * Pure: what changed for whom, and what the ping says. The server sends it (assign-pings-server.ts).
 */
import { timeLabel } from "./day-board.ts";
import { isoDayOrNull } from "./iso.ts";
import { canonicalTechName, sameTech } from "./tech-match.ts";

export type AssignKind = "service" | "tlc" | "pm" | "install";

/** The assignment as it stands: primary tech, second tech (tickets only), the day and the time of day. */
export type AssignState = {
  technician: string | null | undefined;
  technician2?: string | null | undefined;
  date: unknown;
  time?: string | null | undefined;
};

export type AssignChange = { tech: string; why: "assigned" | "removed" | "moved" };

function techsOf(s: AssignState): string[] {
  return [s.technician, s.technician2].map((t) => (t ?? "").trim()).filter(Boolean);
}

/**
 * Who to tell, and why: a tech newly on the work ("assigned"), one taken off it ("removed"), and a tech who stays on it
 * when its day or time changes to a real day ("moved"). The same tech spelled another way ("Pedro Jr" / "Pedro Jr.")
 * is no change. A primary who becomes the second tech (or back) is no change either.
 */
export function assignmentChanges(before: AssignState | null, after: AssignState): AssignChange[] {
  const was = before ? techsOf(before) : [];
  const now = techsOf(after);
  const out: AssignChange[] = [];
  for (const t of now) if (!was.some((w) => sameTech(w, t))) out.push({ tech: canonicalTechName(t) ?? t, why: "assigned" });
  for (const t of was) if (!now.some((n) => sameTech(n, t))) out.push({ tech: canonicalTechName(t) ?? t, why: "removed" });
  if (before) {
    const day = isoDayOrNull(after.date);
    const moved = day != null && (day !== isoDayOrNull(before.date) || (after.time ?? null) !== (before.time ?? null));
    if (moved) for (const t of now) if (was.some((w) => sameTech(w, t))) out.push({ tech: canonicalTechName(t) ?? t, why: "moved" });
  }
  return out;
}

/** "Fri, Dec 4, 9a" / "Fri, Dec 4": the day (and time) the work is on. Empty when there is no day. */
export function whenLabel(date: unknown, time?: string | null): string {
  const day = isoDayOrNull(date);
  if (!day) return "";
  const dt = new Date(`${day}T12:00:00Z`);
  const d = dt.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  const t = timeLabel(time);
  return t ? `${d}, ${t}` : d;
}

/** "Service call SC-202612-004", "TLC WO-1000", "PM #12", "Install": how the ping names the work. */
export function workLabel(kind: AssignKind, ref: { id: number; wo?: string | null; callId?: string | null }): string {
  const num = (ref.wo ?? "").trim() || (ref.callId ?? "").trim();
  if (kind === "pm") return num ? `PM ${num}` : `PM #${ref.id}`;
  if (kind === "install") return num ? `Install ${num}` : "Install";
  const what = kind === "tlc" ? "TLC" : "Service call";
  return num ? `${what} ${num}` : `${what} #${ref.id}`;
}

/** The ping's text: "You're on Service call SC-… for Ninfa's, Fri, Dec 4, 9a." */
export function assignmentPingText(change: AssignChange, work: string, customer: string, when: string): string {
  const at = customer.trim() ? ` for ${customer.trim()}` : "";
  if (change.why === "assigned") return `You're on ${work}${at}${when ? `, ${when}` : " (no day set yet)"}.`;
  if (change.why === "removed") return `You're off ${work}${at}.`;
  return `${work}${at} moved to ${when}.`;
}
