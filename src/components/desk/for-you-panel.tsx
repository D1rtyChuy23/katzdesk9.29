import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Bell, ClipboardList } from "lucide-react";
import { whenLabel } from "@/lib/ops/assign-pings";
import { forYouSummary, groupForYou, type ForYouItem } from "@/lib/ops/for-you";
import { getForYou } from "@/lib/ops/for-you-api";
import type { DeskRole } from "@/lib/ops/my-view";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { OpenLink } from "./open-link";

const KIND_LABEL: Record<ForYouItem["kind"], string> = { service: "Service", tlc: "TLC", pm: "PM", install: "Install" };

/**
 * "For You" at the top of the home page (Chuy, 12/3): the open work of the tech linked to this sign-in, grouped by when
 * it is due, each a tap away; unread pings; installs whose pre-inspection hasn't passed. A Service sign-in with no tech
 * linked is told how to link one. Refreshes with the dashboard, every minute, and when the app comes back to the front.
 */
export function ForYouPanel({ role }: { role: DeskRole }) {
  // Under "dashboard": every save that refreshes the dashboard refreshes this too.
  const q = useQuery({ queryKey: ["dashboard", "for-you"], queryFn: () => getForYou(), refetchInterval: 60_000, refetchOnWindowFocus: true });
  const [later, setLater] = useState(false);
  const d = q.data;
  if (!d) return null;
  if (!d.tech) {
    if (role !== "service") return null;
    return (
      <section className="rounded-xl border border-dashed border-border bg-card px-4 py-3 text-sm" data-testid="for-you-unlinked">
        <p className="font-medium">For You</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Your sign-in isn&apos;t linked to your name on the tech roster yet, so your work can&apos;t show here. Ask whoever keeps the roster (Settings →
          Service Tech Roster) to link it.
        </p>
      </section>
    );
  }
  const groups = groupForYou(d.items, d.today);
  const shown = groups.filter((g) => g.key !== "later" || later);
  const laterCount = groups.find((g) => g.key === "later")?.items.length ?? 0;
  return (
    <section className="rounded-xl border border-border bg-card" data-testid="for-you">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 font-display text-lg font-medium tracking-tight">
            <ClipboardList className="size-5 text-primary" aria-hidden />
            For You · {d.tech}
          </h2>
          <p className="text-xs text-muted-foreground" data-testid="for-you-summary">
            {forYouSummary(d.items, d.today)}
          </p>
        </div>
        {d.unread ? (
          <p className="inline-flex items-center gap-1.5 rounded-full bg-warning/15 px-2.5 py-1 text-xs font-medium" data-testid="for-you-unread">
            <Bell className="size-3.5" aria-hidden />
            {d.unread} unread {d.unread === 1 ? "ping" : "pings"}: tap the bell
          </p>
        ) : null}
      </div>
      {shown.length ? (
        <div className="divide-y divide-border">
          {shown.map((g) => (
            <div key={g.key} data-testid={`for-you-${g.key}`}>
              <p className={cn("px-4 pt-3 text-[11px] font-semibold tracking-wide uppercase", g.key === "overdue" ? "text-destructive" : "text-muted-foreground")}>
                {g.label} · {g.items.length}
              </p>
              <ul className="pb-2">
                {g.items.map((i) => (
                  <li key={`${i.kind}-${i.id}`}>
                    <OpenLink entityType={i.kind} id={i.id} className="block px-4 py-2.5 hover:bg-muted active:bg-muted">
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1" data-testid="for-you-item">
                        <Badge variant="outline" size="tight">
                          {KIND_LABEL[i.kind]}
                        </Badge>
                        <span className="min-w-0 font-medium break-words">{i.customer || i.label}</span>
                        {i.urgent ? (
                          <Badge variant="danger" size="tight">
                            Urgent
                          </Badge>
                        ) : null}
                        {i.preInspection ? (
                          <Badge variant="warn" size="tight" data-testid="for-you-pre">
                            Pre-inspection: {i.preInspection}
                          </Badge>
                        ) : null}
                      </span>
                      <span className="mt-0.5 block text-xs text-muted-foreground">
                        {[i.label, whenLabel(i.date, i.time) || null, i.status, i.partner ? `with ${i.partner}` : null, i.detail].filter(Boolean).join(" · ")}
                      </span>
                    </OpenLink>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : (
        <p className="px-4 py-3 text-sm text-muted-foreground">Nothing open for you right now.</p>
      )}
      {laterCount && !later ? (
        <button type="button" className="w-full border-t border-border px-4 py-2.5 text-left text-xs font-medium text-primary hover:bg-muted" onClick={() => setLater(true)} data-testid="for-you-later">
          {laterCount} more later on: show
        </button>
      ) : null}
    </section>
  );
}
