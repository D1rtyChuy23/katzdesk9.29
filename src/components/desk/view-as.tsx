import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye } from "lucide-react";
import { getMyAccess } from "@/lib/ops/access";
import { listTechs } from "@/lib/ops/roster";
import { serializeViewAs, VIEW_AS_COOKIE, VIEW_AS_ROLES, type ViewAsRole } from "@/lib/view-as";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";

/**
 * "View as" (Chuy, 12/3): an Admin previews the desk as another role, optionally as a roster tech, read-only. The
 * choice is a browser cookie the server honors only for a real Admin (src/lib/view-as.server.ts). Starting or exiting
 * reloads the desk, so every screen reads it fresh.
 */
const EIGHT_HOURS = 8 * 60 * 60;

function startViewAs(role: ViewAsRole, tech: string | null) {
  const secure = typeof location !== "undefined" && location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${VIEW_AS_COOKIE}=${serializeViewAs({ role, tech })}; Max-Age=${EIGHT_HOURS}; Path=/; SameSite=Lax${secure}`;
  window.location.reload();
}

export function exitViewAs() {
  document.cookie = `${VIEW_AS_COOKIE}=; Max-Age=0; Path=/; SameSite=Lax`;
  window.location.reload();
}

/** On every page while previewing: who you're viewing as, that it's read-only, and Exit. */
export function ViewAsBanner() {
  const me = useQuery({ queryKey: ["access", "me"], queryFn: () => getMyAccess() });
  const v = me.data?.viewAs;
  if (!v) return null;
  return (
    <div
      role="status"
      className="sticky top-0 z-40 flex flex-wrap items-center justify-between gap-2 border-b border-amber-300 bg-amber-100 px-4 py-2 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100"
      data-testid="view-as-banner"
    >
      <span className="min-w-0">
        <span className="font-medium">Viewing as {v.label}</span>
        {" — read-only. "}
        {v.tech && !v.techLinked ? `${v.tech} has no Desk sign-in linked yet. ` : ""}
        <span className="opacity-80">You're signed in as {v.realUsername}.</span>
      </span>
      <Button type="button" size="sm" variant="outline" className="max-sm:h-10" onClick={exitViewAs} data-testid="view-as-exit">
        Exit
      </Button>
    </div>
  );
}

/** Settings → View as, for Admins (and while previewing, to switch or exit). */
export function ViewAsSection() {
  const me = useQuery({ queryKey: ["access", "me"], queryFn: () => getMyAccess() });
  const [role, setRole] = useState<ViewAsRole>("service");
  const [tech, setTech] = useState("");
  const show = !!me.data && (me.data.isAdmin || !!me.data.viewAs);
  const roster = useQuery({ queryKey: ["roster"], queryFn: () => listTechs(), enabled: show });
  if (!show) return null;
  const techs = (roster.data?.techs ?? []).filter((t) => t.active);
  const now = me.data?.viewAs;
  return (
    <section className="rounded-xl border border-border bg-card p-5" data-testid="view-as-section">
      <div className="flex items-start gap-2">
        <span className="mt-0.5 text-muted-foreground">
          <Eye className="size-4" />
        </span>
        <div>
          <h2 className="font-display text-lg font-medium tracking-tight">View as</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            See the desk as Service, Sales or Admin, or as one tech, without signing out. Read-only: nothing can be saved
            while you preview, and nobody&apos;s role or roster link changes. Data the server filters by role (cost and
            margin, a Sales rep&apos;s own accounts) still shows as for you. Some edit buttons the server decides may still show; saving is refused either way.
          </p>
        </div>
      </div>
      {now ? <p className="mt-3 text-sm font-medium">Now viewing as {now.label}.</p> : null}
      <div className="mt-3 grid gap-2 sm:grid-cols-[10rem_minmax(0,1fr)_auto] sm:items-end">
        <label className="grid gap-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
          Role
          <SelectField aria-label="View as role" data-testid="view-as-role" value={role} onChange={(e) => setRole(e.target.value as ViewAsRole)}>
            {VIEW_AS_ROLES.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
          </SelectField>
        </label>
        <label className="grid gap-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
          Tech (optional)
          <SelectField aria-label="View as tech" data-testid="view-as-tech" value={tech} onChange={(e) => setTech(e.target.value)}>
            <option value="">No one in particular</option>
            {techs.map((t) => (
              <option key={t.id} value={t.name}>
                {t.name}
                {t.userId ? "" : " (no sign-in linked)"}
              </option>
            ))}
          </SelectField>
        </label>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" className="max-sm:h-10" data-testid="view-as-start" onClick={() => startViewAs(role, tech || null)}>
            {now ? "Switch" : "Start"}
          </Button>
          {now ? (
            <Button type="button" size="sm" variant="outline" className="max-sm:h-10" onClick={exitViewAs}>
              Exit
            </Button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
