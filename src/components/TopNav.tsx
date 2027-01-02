"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import MatchdayClubhouseLogo from "@/components/MatchdayClubhouseLogo";
import { usePathname } from "next/navigation";
import {
  canAccess,
  displayName,
  useAuth,
  type AppUser,
  type PageName,
} from "@/lib/useAuth";
import { useCrmUnreadCount } from "@/lib/useCrmUnreadCount";
import { useCrmAwaitingCount } from "@/lib/useCrmAwaitingCount";
import { useFaviconUnreadDot } from "@/lib/useFaviconUnreadDot";
import UnreadCountCircle from "@/components/UnreadCountCircle";
import { isConfined } from "@/lib/cityConfinement";
import { useViewing, ViewAsList } from "@/components/ViewAs";

type Tab = {
  href: string;
  label: string;
  match: (p: string) => boolean;
};

type GatedTab = Tab & {
  // Page-permission tabs use the existing PageName / canAccess
  // mechanism. Admin-only tabs (Player Chat, Match Chats) don't
  // map to a PageName today — they render whenever is_admin is
  // true.
  page: PageName;
};

// Primary header tabs, left→right: Home · Finance · Growth · Player Lifecycle ·
// Match Ops · Tech (Test is appended separately, admin-only, unchanged).
// A tab shows when the user can reach at least one thing under it. Chats and
// Field Pipeline moved under Match Ops; Tech Roadmap under Tech; Membership
// under Player Lifecycle — it is a rail item there now, not a peer up here.
// Its URL is unchanged, which is why this tab matches BOTH prefixes.
type PrimaryTab = {
  label: string;
  href?: string; // undefined → disabled placeholder
  disabled?: boolean;
  badge?: boolean; // show the chats-unread badge (Match Ops)
  visible: (u: AppUser | null) => boolean;
  match: (p: string) => boolean;
};

const PRIMARY_TABS: PrimaryTab[] = [
  {
    label: "Home",
    href: "/home",
    visible: (u) => canAccess(u, "home"),
    match: (p) => p.startsWith("/home"),
  },
  {
    label: "Finance",
    href: "/admin/finance",
    visible: (u) => canAccess(u, "finance"),
    match: (p) => p.startsWith("/admin/finance"),
  },
  {
    // GROWTH — the tab whose name this app spent two pushes freeing. /growth and
    // can_access_growth belonged to Player Lifecycle until 2026-08-23; both now mean this.
    label: "Growth",
    href: "/growth",
    visible: (u) => canAccess(u, "growth"),
    match: (p) => p.startsWith("/growth"),
  },
  {
    label: "Player Lifecycle",
    href: "/lifecycle",
    // Reachable on either permission: someone who holds only `membership` still has a section to
    // open, and the tab now leads to a rail that will show them their half of it.
    visible: (u) => canAccess(u, "lifecycle") || canAccess(u, "membership"),
    // /membership is a section of this tab that lives outside its path, so it is matched here or
    // the tab would go dark on the page the user is standing on.
    match: (p) => p.startsWith("/lifecycle") || p.startsWith("/membership"),
  },
  // Phase 24 (corrected) — ONE Match Ops entry, as it always was. The Daily Ops / Back Office
  // split lives in the LEFT SIDEBAR, not up here: it is a switch between two halves of one
  // section, not two top-level sections. tabForPath still derives which half is active — it just
  // drives the rail now.
  {
    label: "Match Ops",
    href: "/match-ops",
    badge: true,
    // reachable if the user can open the Match Ops pages (Master Schedule, Slate Review, Reviews,
    // Field Ops, …) OR the Chats sub-permission.
    visible: (u) => canAccess(u, "matchops") || canAccess(u, "chats"),
    match: (p) => p.startsWith("/match-ops"),
  },
  {
    label: "Tech",
    href: "/tech",
    visible: (u) => canAccess(u, "tech"),
    match: (p) => p.startsWith("/tech"),
  },
];

// Secondary tabs (user-name dropdown).
const SECONDARY_TABS: GatedTab[] = [
  {
    href: "/data",
    label: "Data",
    page: "tech",
    match: (p) => p.startsWith("/data"),
  },
  {
    href: "/docs",
    label: "Docs",
    page: "tech",
    match: (p) => p.startsWith("/docs"),
  },
];

export default function TopNav() {
  const pathname = usePathname();
  const { appUser, signOut } = useAuth();
  // The Match Ops pill badge = player-chat threads AWAITING a human reply — the
  // one actionable Match Ops count, shared with the rail badge and the Player
  // Chats metrics pill via the same query, so all three can never disagree.
  const awaiting = useCrmAwaitingCount();
  // The favicon dot is a DIFFERENT, per-viewer signal: "you have unread chats"
  // (Trello-style presence dot, no number). Deliberately not the awaiting count.
  const crmUnread = useCrmUnreadCount();
  useFaviconUnreadDot(crmUnread);

  const visiblePrimary = PRIMARY_TABS.filter(
    (t) => t.disabled || t.visible(appUser),
  );
  const isAdmin = !!appUser?.is_admin;
  const adminActive = pathname === "/admin";

  return (
    // STICKY, BECAUSE THE RAILS ARE FIXED. The rails sit at `top: var(--nav-h)` against the
    // VIEWPORT; this header was `position: static` and scrolled away, so from the first pixel of
    // scroll the rails hung 64px below nothing and the vacated strip read as a gap. The offset was
    // never wrong — the two elements simply did not agree about what they were anchored to.
    //
    // z-[35]: above the rails (z-30) so content and rail scroll under it, below every scrim and
    // drawer (z-40 and up) so a modal still covers the nav.
    <header
      className="sticky z-[35] hidden bg-deep-green text-cream md:block"
      // Under the View as bar when there is one (--va-h, 0 otherwise); the bar then pays the notch.
      style={{ top: "var(--va-h)", paddingTop: "var(--sat)" }}
    >
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <div className="flex items-center justify-between gap-2 sm:gap-4" style={{ height: "calc(var(--nav-h) - var(--va-bar))" }}>
          <Link href="/home" className="flex shrink-0 items-center gap-2">
            {/* Inlined SVG (fill=currentColor) tinted with the header's `mint`
                accent token via text-mint; 22px tall, width auto. The svg
                carries its own role/aria-label ("MatchDay Clubhouse"), which
                becomes this link's accessible name. */}
            <MatchdayClubhouseLogo className="h-[22px] w-auto text-mint" />
          </Link>
          {/* Primary tabs. Hidden on small screens — the user-menu
              dropdown picks up the slack as a hamburger surrogate.
              Above lg: full padding; between sm and lg: tighter
              padding so the row doesn't wrap. */}
          <nav className="hidden flex-1 items-center justify-center gap-0.5 md:flex">
            {visiblePrimary.map((tab) => {
              if (tab.disabled) {
                return <PrimaryLink key={tab.label} label={tab.label} disabled />;
              }
              const active = pathname ? tab.match(pathname) : false;
              return (
                <PrimaryLink
                  key={tab.href}
                  href={tab.href}
                  active={active}
                  label={tab.label}
                  badgeCount={tab.badge ? awaiting : 0}
                />
              );
            })}
            {/* The Test tab is removed from the primary nav: /admin/test framed
                mockups from public/mockups/, which is served without auth. The
                mockups now live in docs/mockups/ and the public copies are
                deleted. */}
          </nav>
          {appUser ? (
            <UserMenu
              name={displayName(appUser)}
              isAdmin={isAdmin}
              showViewAs={isAdmin && !isConfined(appUser)}
              adminActive={adminActive}
              pathname={pathname}
              canAccessSecondary={(page: PageName) => canAccess(appUser, page)}
              onSignOut={signOut}
              // On mobile (md:hidden zone) the dropdown also holds
              // the primary tabs so we don't lose access to them.
              mobilePrimaryTabs={visiblePrimary
                .filter((t) => !t.disabled && t.href)
                .map((t) => ({
                  href: t.href as string,
                  label: t.label,
                  match: t.match,
                }))}
            />
          ) : (
            <div className="shrink-0" />
          )}
        </div>
      </div>
    </header>
  );
}

function PrimaryLink({
  href,
  active = false,
  label,
  badgeCount = 0,
  disabled = false,
}: {
  href?: string;
  active?: boolean;
  label: string;
  badgeCount?: number;
  disabled?: boolean;
}) {
  // Padding reduced lg:px-4 → lg:px-3 vs the old 4-tab nav so 7 tabs
  // (6 primary + Test) fit at 1024px without wrapping. See ship report.
  const base =
    "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-sm font-medium tracking-tight transition lg:px-3";
  if (disabled || !href) {
    return (
      <span
        title="Coming soon"
        aria-disabled="true"
        className={`${base} cursor-default text-cream/35`}
      >
        {label}
      </span>
    );
  }
  return (
    <Link
      href={href}
      // Test affordances: the ACTIVE tab is derived state (from the route), and Phase 24 turns one
      // Match Ops tab into two — so a suite has to be able to read which one is lit.
      data-testid="topnav-tab"
      data-tab={label}
      data-active={active ? "true" : "false"}
      aria-current={active ? "page" : undefined}
      className={`${base} ${
        active
          ? "bg-mint text-deep-green"
          : "text-cream/80 hover:bg-deep-green-soft hover:text-cream"
      }`}
    >
      <span>{label}</span>
      {badgeCount > 0 && <UnreadCountCircle count={badgeCount} />}
    </Link>
  );
}

// User-name dropdown trigger + menu panel. On mobile (md:hidden) it
// also surfaces the primary tabs so we don't strand users on small
// screens after promoting Player Chat / Match Chats to primary.
function UserMenu({
  name,
  isAdmin,
  showViewAs,
  adminActive,
  pathname,
  canAccessSecondary,
  onSignOut,
  mobilePrimaryTabs,
}: {
  name: string;
  isAdmin: boolean;
  showViewAs: boolean;
  adminActive: boolean;
  pathname: string | null;
  canAccessSecondary: (page: PageName) => boolean;
  onSignOut: () => void;
  mobilePrimaryTabs: Tab[];
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onPointer(e: MouseEvent | TouchEvent) {
      const target = e.target as Node | null;
      if (ref.current && target && !ref.current.contains(target)) {
        setOpen(false);
      }
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("touchstart", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("touchstart", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const visibleSecondary = SECONDARY_TABS.filter((t) =>
    canAccessSecondary(t.page),
  );
  const showAdmin = isAdmin;
  const viewing = useViewing();
  const [picking, setPicking] = useState(false);
  useEffect(() => { if (!open) setPicking(false); }, [open]);

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-haspopup="menu"
        className="flex items-center gap-1 rounded-full px-3 py-1 text-xs font-medium text-cream/80 transition hover:bg-deep-green-soft hover:text-cream"
      >
        <span className="hidden sm:inline">{name}</span>
        <span aria-hidden className="text-[10px] leading-none">
          {open ? "▴" : "▾"}
        </span>
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 z-20 mt-2 w-52 overflow-hidden rounded-md border border-cream-line bg-white py-1 text-deep-green shadow-lg shadow-deep-green/20"
        >
          {/* Mobile-only primary tabs. md:hidden so desktop never
              shows duplicates. */}
          <div className="md:hidden">
            {mobilePrimaryTabs.map((t) => {
              const active = pathname ? t.match(pathname) : false;
              return (
                <Link
                  key={t.href}
                  href={t.href}
                  role="menuitem"
                  onClick={() => setOpen(false)}
                  className={`block px-3 py-1.5 text-sm transition hover:bg-cream-soft ${
                    active ? "bg-mint-soft font-bold" : ""
                  }`}
                >
                  {t.label}
                </Link>
              );
            })}
            {mobilePrimaryTabs.length > 0 && (
              <div aria-hidden className="my-1 h-px bg-cream-line" />
            )}
          </div>

          {visibleSecondary.map((t) => {
            const active = pathname ? t.match(pathname) : false;
            return (
              <Link
                key={t.href}
                href={t.href}
                role="menuitem"
                onClick={() => setOpen(false)}
                className={`block px-3 py-1.5 text-sm transition hover:bg-cream-soft ${
                  active ? "bg-mint-soft font-bold" : ""
                }`}
              >
                {t.label}
              </Link>
            );
          })}
          {showAdmin && (
            <Link
              href="/admin"
              role="menuitem"
              onClick={() => setOpen(false)}
              className={`block px-3 py-1.5 text-sm transition hover:bg-cream-soft ${
                adminActive ? "bg-mint-soft font-bold" : ""
              }`}
            >
              Admin
            </Link>
          )}
          {showAdmin && (
            <Link
              href="/sms-log"
              role="menuitem"
              onClick={() => setOpen(false)}
              className={`block px-3 py-1.5 text-sm transition hover:bg-cream-soft ${
                pathname?.startsWith("/sms-log") ? "bg-mint-soft font-bold" : ""
              }`}
            >
              SMS Log
            </Link>
          )}
          {showViewAs && !viewing && (
            <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={picking} data-testid="view-as-open" onClick={() => setPicking((p) => !p)}
              className={`flex w-full items-center justify-between px-3 py-1.5 text-left text-sm transition hover:bg-[#e8f7ef] ${picking ? "bg-[#e8f7ef]" : ""}`}>
              View as <span aria-hidden className="text-xs text-[#82948d]">›</span>
            </button>
          )}
          {(visibleSecondary.length > 0 || showAdmin) && (
            <div aria-hidden className="my-1 h-px bg-cream-line" />
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onSignOut();
            }}
            className="block w-full px-3 py-1.5 text-left text-sm text-deep-green/75 transition hover:bg-cream-soft hover:text-deep-green"
          >
            Sign out
          </button>
          <div aria-hidden className="my-1 h-px bg-cream-line" />
          <BuildStamp />
        </div>
      )}
      {open && picking && !viewing && (
        <div role="menu" aria-label="View as" className="absolute right-[212px] top-[125px] z-20 w-[242px] rounded border border-[#dde5e1] bg-white shadow-[0_6px_18px_rgba(0,0,0,0.14)]">
          <ViewAsList />
        </div>
      )}
    </div>
  );
}

// Build stamp — the deployed commit + build time, shown at the bottom of the account
// menu on every page. Values are inlined at build (next.config env): NEXT_PUBLIC_COMMIT_SHA
// = VERCEL_GIT_COMMIT_SHA (or "local" in dev), NEXT_PUBLIC_BUILD_TIME = build instant.
// Makes "is my push deployed?" a one-glance check instead of a diagnostic round.
function BuildStamp() {
  const sha = process.env.NEXT_PUBLIC_COMMIT_SHA ?? "local";
  const shortSha = sha === "local" ? "local" : sha.slice(0, 7);
  const builtIso = process.env.NEXT_PUBLIC_BUILD_TIME ?? "";
  const builtLabel = builtIso
    ? new Date(builtIso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : "";
  return (
    <div className="px-3 py-1.5 text-[11px] leading-tight text-deep-green/45" title={`commit ${sha}${builtIso ? ` · built ${builtIso}` : ""}`}>
      <span className="font-mono">{shortSha}</span>
      {builtLabel ? <span> · {builtLabel}</span> : null}
    </div>
  );
}
