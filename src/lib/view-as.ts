/**
 * "View as" (Chuy, 12/3): an Admin previews the desk as Service, Sales or Admin, optionally as a roster tech, without
 * signing out. Read-only: the server always acts as the real Admin, and refuses every save while previewing. The
 * choice lives in a browser cookie; the server honors it only for a real, approved Admin (view-as.server.ts).
 * Shared by the browser and the server.
 */
import type { DeskAccess } from "@/lib/ops/access";
import { isDeskAdmin } from "@/lib/ops/admin-role";

export type ViewAsRole = "service" | "sales" | "admin";
export type ViewAs = { role: ViewAsRole; tech: string | null };
/** The preview as the server resolved it: the roster tech (with its linked sign-in) and who is really looking. */
export type Previewed = { viewAs: ViewAs; tech: { name: string; userId: string | null } | null; realUsername: string };
export type ViewAsInfo = { role: ViewAsRole; tech: string | null; techLinked: boolean; realUsername: string; label: string };

export const VIEW_AS_COOKIE = "katz_view_as";
export const VIEW_AS_ROLES: { id: ViewAsRole; label: string }[] = [
  { id: "service", label: "Service" },
  { id: "sales", label: "Sales" },
  { id: "admin", label: "Admin" },
];
const TECH_MAX = 100;

export function serializeViewAs(v: ViewAs): string {
  return encodeURIComponent(JSON.stringify({ role: v.role, tech: v.tech }));
}

/** The cookie read back: a known role, and a tech name that's short enough to be one. Anything else is no preview. */
export function parseViewAs(raw: string | null | undefined): ViewAs | null {
  if (!raw) return null;
  // The server's cookie reader decodes the value already; a value that isn't decoded yet is read too.
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    try {
      v = JSON.parse(decodeURIComponent(raw));
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== "object") return null;
  const { role, tech } = v as { role?: unknown; tech?: unknown };
  if (!VIEW_AS_ROLES.some((r) => r.id === role)) return null;
  const name = typeof tech === "string" ? tech.trim().replace(/\s+/g, " ") : "";
  return { role: role as ViewAsRole, tech: name && name.length <= TECH_MAX ? name : null };
}

/**
 * Who sees Settings → View as: anyone the desk treats as an Admin (the old is_admin flag or the Admin role,
 * isDeskAdmin), and anyone already previewing, to switch or exit. The server checks the same way (isAdminAccount).
 */
export function showViewAs(me: { isAdmin?: boolean | null; role?: string | null; viewAs?: unknown } | null | undefined): boolean {
  return !!me && (isDeskAdmin(me) || !!me.viewAs);
}

export function viewAsLabel(v: ViewAs): string {
  const role = VIEW_AS_ROLES.find((r) => r.id === v.role)?.label ?? v.role;
  return v.tech ? `${role} · ${v.tech}` : role;
}

/** POST reads whose names don't say so, that screens load through; each checked to write nothing (12/3). */
const POST_READS = new Set(["coreHoleForModels", "driveTable", "driveLine", "historyForNames", "possibleDuplicates"]);

/** A server function that only reads, by its name: GET ones always, POST ones named like a read, and POST_READS. */
export function isReadCall(name: string): boolean {
  return /^(get|list|load|preview|search|find|lookup|check|read|fetch)[A-Z]/.test(name) || POST_READS.has(name);
}

/** While previewing, the refusal for a call that would save something; null when it may run. */
export function previewGate(v: ViewAs | null, method: string, name: string): string | null {
  if (!v) return null;
  if (method.toUpperCase() === "GET" || isReadCall(name)) return null;
  return `Previewing as ${viewAsLabel(v)}. Exit to make changes.`;
}

/**
 * The access the screens see while previewing: the previewed role's screens and none of the owner's powers. An Admin
 * preview is an Admin who isn't the owner. `linked` is the previewed tech's own sign-in, when it has one.
 */
export function accessAs(real: DeskAccess, p: Previewed, linked: { canAddCustomers: boolean } | null): DeskAccess & { viewAs: ViewAsInfo } {
  const admin = p.viewAs.role === "admin";
  return {
    ...real,
    isAdmin: admin,
    role: p.viewAs.role,
    canAddCustomers: admin || (linked?.canAddCustomers ?? false),
    canEditRoster: admin,
    canAssignRoles: false,
    canLockEquipment: false,
    viewAs: {
      role: p.viewAs.role,
      tech: p.viewAs.tech,
      techLinked: !!p.tech?.userId,
      realUsername: p.realUsername,
      label: viewAsLabel(p.viewAs),
    },
  };
}
