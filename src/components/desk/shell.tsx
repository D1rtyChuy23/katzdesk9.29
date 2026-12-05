import { Link, useRouter, useRouterState } from "@tanstack/react-router";
import {
  BarChart3,
  Link2,
  BookOpen,
  Boxes,
  ClipboardList,
  Library,
  CalendarClock,
  CalendarRange,
  Coffee,
  Globe,
  Hammer,
  Handshake,
  MapPin,
  MapPinned,
  Menu,
  MessageSquare,
  Package,
  Settings2,
  SlidersHorizontal,
  Store,
  Truck,
  Users,
  Warehouse,
  Wrench,
  ListChecks,
  Receipt,
  Container,
  ClipboardCheck,
  MapPinOff,
  TriangleAlert,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { getForYou } from "@/lib/ops/for-you-api";
import { menuBadges } from "@/lib/ops/for-you";
import { SignedIn, SignedOut, UserButton } from "@/lib/auth/gates";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { LAST_PATH_KEY, RESUMED_KEY, readPrefs } from "@/lib/ops/prefs";
import type { DeskRole } from "@/lib/ops/access";
import { homeFor, menuFor, WAREHOUSE_PAGES, type MenuGroup, type MenuItem, type MenuTo } from "@/lib/ops/side-menu";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { GlobalSearch } from "./search";
import { NotifyBell } from "./notify-bell";
import { ThemeToggle } from "./theme-toggle";
import { ShortcutsDialog } from "./shortcuts";
import { Skeleton } from "@/components/ui/separator";
import { MyViewBar } from "./my-view-bar";
import { CalendarDock, PendingCalendarPop } from "./pending-calendar";

/** Pages whose lists actually narrow when My View is on — the toggle is noise elsewhere. */
const MY_VIEW_ROUTES: string[] = ["/", "/planner", "/service", "/tlc", "/pms", "/installs", "/pipeline", "/rebuilds", "/customers", "/map"];

/** Each page's menu icon. The layout and who sees what are in side-menu.ts (11/14). */
const ICONS: Record<MenuTo, typeof CalendarClock> = {
  "/": CalendarClock,
  "/planner": CalendarRange,
  "/customers": Store,
  "/map": MapPinned,
  "/address-report": MapPinOff,
  "/recipes": BookOpen,
  "/customer-names": ListChecks,
  "/pipeline": Handshake,
  "/installs": Truck,
  "/handoff": MessageSquare,
  "/service": Wrench,
  "/pms": Settings2,
  "/tlc": Coffee,
  "/runbook-readiness": ClipboardCheck,
  "/network": Globe,
  "/assets": Container,
  "/unit-mismatches": TriangleAlert,
  "/warehouse": Warehouse,
  "/locations": MapPin,
  "/modules": Package,
  "/rebuilds": Hammer,
  "/parts": Boxes,
  "/inventory": ClipboardList,
  "/library": Library,
  "/invoices": Receipt,
  "/analytics": BarChart3,
  "/settings": SlidersHorizontal,
  "/access": Users,
  "/link-check": Link2,
};

function itemActive(pathname: string, item: MenuItem) {
  if (item.exact) return pathname === item.to;
  return pathname === item.to || pathname.startsWith(`${item.to}/`);
}

/**
 * Menu badges (Chuy, 12/3): for a tech linked on the roster, how many of their own items on Tickets, TLC + Factor, PMs
 * and the Install Board are overdue or due today. The same data as For You on the home page (one shared query).
 */
function useMenuBadges(enabled: boolean): Partial<Record<string, number>> {
  const q = useQuery({ queryKey: ["dashboard", "for-you"], queryFn: () => getForYou(), refetchInterval: 60_000, refetchOnWindowFocus: true, enabled });
  return useMemo(() => (q.data?.tech ? menuBadges(q.data.items, q.data.today) : {}), [q.data]);
}

function NavItemLink({
  item,
  pathname,
  onNavigate,
  badge,
}: {
  item: MenuItem;
  pathname: string;
  onNavigate?: () => void;
  badge?: number;
}) {
  const active = itemActive(pathname, item);
  const Icon = ICONS[item.to];
  return (
    <li>
      <Link
        to={item.to}
        onClick={onNavigate}
        className={cn(
          "relative flex items-center gap-2.5 rounded-md px-3 py-2 text-sm transition-colors",
          active
            ? "bg-cream/10 font-medium text-white before:absolute before:inset-y-1.5 before:left-0 before:w-[3px] before:rounded-full before:bg-katz-gold"
            : "text-cream/65 hover:bg-cream/6 hover:text-cream",
        )}
      >
        <Icon className={cn("size-4", active ? "text-katz-gold" : "text-cream/50")} />
        {item.label}
        {badge ? (
          <span
            className="ml-auto min-w-5 rounded-full bg-katz-gold px-1.5 text-center text-[11px] leading-5 font-semibold text-ink tabular-nums"
            aria-label={`${badge} of yours overdue or due today`}
            title={`${badge} of yours overdue or due today`}
            data-testid="nav-badge"
          >
            {badge}
          </span>
        ) : null}
      </Link>
    </li>
  );
}

function NavGroup({
  group,
  pathname,
  onNavigate,
  badges,
}: {
  group: MenuGroup;
  pathname: string;
  onNavigate?: () => void;
  badges: Partial<Record<string, number>>;
}) {
  return (
    <div data-testid="nav-group" data-group={group.label || "top"}>
      {group.label ? <p className="px-3 text-[10px] font-semibold tracking-[0.2em] text-cream/40 uppercase">{group.label}</p> : null}
      <ul className={group.label ? "mt-2 space-y-0.5" : "space-y-0.5"}>
        {group.items.map((item) => (
          <NavItemLink key={item.to} item={item} pathname={pathname} onNavigate={onNavigate} badge={badges[item.to]} />
        ))}
      </ul>
    </div>
  );
}

function NavLinks({
  onNavigate,
  isAdmin,
  role,
}: {
  onNavigate?: () => void;
  isAdmin?: boolean;
  role?: DeskRole | null;
}) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const groups = menuFor(role, isAdmin);
  const badges = useMenuBadges(!!role);
  return (
    <nav className="flex flex-col gap-5" data-testid="side-nav">
      {groups.map((group) => (
        <NavGroup
          key={group.label}
          group={group}
          pathname={pathname}
          onNavigate={onNavigate}
          badges={badges}
        />
      ))}
    </nav>
  );
}

/** `compact`: on a phone (the menu drawer) the logo and wordmark sit on one short row so the whole menu fits. */
function Brand({ compact = false, role }: { compact?: boolean; role?: DeskRole | null }) {
  return (
    <Link
      to={homeFor(role)}
      className={cn("group flex flex-col items-start px-4", compact && "max-sm:w-fit max-sm:flex-row max-sm:items-center max-sm:gap-3")}
      aria-label="Katz Desk home"
      data-testid="brand-block"
    >
      <img
        src="/brand/katz-coffee-mark.svg"
        alt="Katz Coffee"
        width={334}
        height={177}
        className={cn(
          "h-auto w-[8.5rem] drop-shadow-[0_6px_16px_rgb(0_0_0/0.45)] transition-transform group-hover:-rotate-1",
          compact && "max-sm:w-16",
        )}
      />
      <span className={cn("mt-3 font-display text-2xl leading-none font-medium tracking-tight text-cream", compact && "max-sm:mt-0 max-sm:text-xl")}>
        Katz <span className="italic text-cream/70">Desk</span>
      </span>
      <span
        className={cn(
          "mt-2 flex items-center gap-2 text-[10px] font-semibold tracking-[0.22em] text-katz-gold uppercase",
          compact && "max-sm:hidden",
        )}
      >
        <span aria-hidden className="h-px w-5 bg-katz-gold/60" />
        Service And Sales
      </span>
    </Link>
  );
}

/** Two cloud swirls from the Katz artwork, faint enough to sit behind the menu. */
function SidebarClouds() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
      <span className="katz-cloud katz-cloud-slow -right-16 top-40 w-56 -scale-x-100 opacity-[0.05]" />
      <span className="katz-cloud -bottom-6 -left-14 w-72 opacity-[0.08]" />
    </div>
  );
}

export function AppShell({
  children,
  isAdmin,
  role = null,
}: {
  children: ReactNode;
  isAdmin?: boolean;
  role?: DeskRole;
}) {
  const { user, isPending } = useCurrentUserState();
  const [open, setOpen] = useState(false);
  const menuDue = Object.values(useMenuBadges(!!role)).reduce((n: number, v) => n + (v ?? 0), 0);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const router = useRouter();

  useEffect(() => {
    if (!user) return;
    if (sessionStorage.getItem(RESUMED_KEY)) return;
    sessionStorage.setItem(RESUMED_KEY, "1");
    if (!readPrefs().resumeLast) {
      if (role === "warehouse") {
        router.history.push("/warehouse");
        return;
      }
      if (role === "sales" && (pathname === "/" || pathname === "")) {
        router.history.push("/customers");
      }
      return;
    }
    const last = window.localStorage.getItem(LAST_PATH_KEY);
    if (last && last !== pathname && last !== "/login") {
      router.history.push(last);
    }
  }, [user, pathname, router, role]);

  useEffect(() => {
    if (!user || role !== "warehouse") return;
    const allowed = WAREHOUSE_PAGES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
    if (!allowed) router.history.push("/warehouse");
  }, [user, role, pathname, router]);

  useEffect(() => {
    if (!user) return;
    if (pathname === "/login") return;
    window.localStorage.setItem(LAST_PATH_KEY, pathname);
  }, [user, pathname]);

  if (isPending) {
    return (
      <div className="flex min-h-svh">
        <aside className="hidden w-60 shrink-0 bg-ink md:block" />
        <div className="flex-1 p-6">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="mt-6 h-32 w-full" />
        </div>
      </div>
    );
  }

  if (!user) {
    return <>{children}</>;
  }

  return (
    <CalendarDock>
    <div className="flex min-h-svh bg-background">
      <a
        href="#desk-main"
        className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:m-3 focus:rounded-md focus:bg-primary focus:px-3 focus:py-2 focus:text-primary-foreground"
      >
        Skip to content
      </a>
      <aside className="sticky top-0 hidden h-svh w-60 shrink-0 flex-col overflow-hidden bg-gradient-to-b from-ink to-[#241c15] text-ink-foreground md:flex">
        <SidebarClouds />
        <div className="relative px-2 pt-5 pb-4">
          <Brand role={role} />
        </div>
        <div className="relative flex-1 overflow-y-auto px-2 pb-4">
          <NavLinks isAdmin={isAdmin} role={role} />
        </div>
        <div className="relative border-t border-cream/10 p-3">
          <p className="px-1 text-[11px] text-cream/40">Signed in</p>
          <div className="mt-1 text-cream [&_button]:text-cream/70 [&_span]:text-cream">
            <UserButton />
          </div>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header
          className="sticky top-0 z-20 flex min-h-16 flex-wrap items-center gap-2 border-b border-border/70 bg-background/85 px-3 py-2.5 backdrop-blur-md md:px-8"
        >
          <div className="relative z-10 flex w-full flex-wrap items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            className="relative md:hidden"
            onClick={() => setOpen(true)}
            aria-label={menuDue ? `Open menu (${menuDue} of yours overdue or due today)` : "Open menu"}
            data-testid="open-menu"
          >
            <Menu className="size-5" />
            {/* A tech with work overdue or due today: a dot, so the badges inside are found (12/3). */}
            {menuDue ? <span className="absolute top-1.5 right-1.5 size-2.5 rounded-full bg-katz-gold ring-2 ring-background" data-testid="open-menu-dot" /> : null}
          </Button>
          {/* Phones show the logo only, so the menu, logo, My View, theme and bell fit on one row. */}
          <Link to={homeFor(role)} className="flex items-center gap-2 max-sm:min-h-10 md:hidden">
            <img src="/brand/katz-coffee-mark.svg" alt="Katz Coffee" width={334} height={177} className="h-7 w-auto" />
            <span className="font-display text-lg leading-none font-medium tracking-tight max-sm:hidden">
              Katz <span className="italic text-muted-foreground">Desk</span>
            </span>
          </Link>
          {role === "warehouse" ? null : (
            <div className="order-last w-full min-w-0 md:order-none md:flex md:w-auto md:flex-1 md:justify-end">
              <GlobalSearch />
            </div>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-2 max-sm:gap-1">
            {role === "warehouse" || !MY_VIEW_ROUTES.includes(pathname) ? null : <MyViewBar />}
            <ThemeToggle />
            <NotifyBell />
            <div className="hidden sm:block md:hidden">
              <SignedIn>
                <UserButton />
              </SignedIn>
              <SignedOut>
                <Link to="/login" className="text-sm">
                  Sign in
                </Link>
              </SignedOut>
            </div>
          </div>
          </div>
        </header>
        <main id="desk-main" className="min-w-0 flex-1 overflow-x-hidden px-3 py-5 md:px-8 md:py-7">
          {children}
        </main>
      </div>

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="left" className="flex w-64 flex-col overflow-hidden bg-gradient-to-b from-ink to-[#241c15] p-0 text-ink-foreground sm:max-w-64">
          <SidebarClouds />
          <div className="relative shrink-0 px-2 py-5 max-sm:py-3">
            <Brand compact role={role} />
          </div>
          <div className="sheet-scroll relative min-h-0 flex-1 overflow-y-auto px-2">
            <NavLinks onNavigate={() => setOpen(false)} isAdmin={isAdmin} role={role} />
          </div>
          <div className="relative shrink-0 border-t border-cream/10 p-3 max-sm:py-2">
            <p className="px-1 text-[11px] text-cream/40 max-sm:hidden">Signed in</p>
            <div className="mt-1 text-cream max-sm:mt-0 [&_button]:text-cream/70 [&_span]:text-cream">
              <UserButton />
            </div>
          </div>
        </SheetContent>
      </Sheet>
      <ShortcutsDialog />
    </div>
    {role === "warehouse" ? null : <PendingCalendarPop />}
    </CalendarDock>
  );
}
