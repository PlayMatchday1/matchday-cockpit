"use client";

// Match Ops section shell. ONE rail component (ChatsRail) renders on EVERY Match
// Ops route — mounted once here, position:fixed, full-bleed against the viewport
// left edge and flush under the top nav, running the full remaining viewport
// height. Mounting it here (not inside each console) is what makes the rail's
// bounding box byte-identical across the chat 100dvh shells and the centered
// canvas pages: an inline rail would sit at a different y on each.
//
// Content is nudged right of the rail by the --mo-rail-w custom property (which
// also drives the rail's own width), so collapse animates both in lockstep. The
// centered non-chat canvas and the full-bleed chat consoles are otherwise
// untouched — only offset.
//
// Collapse is owned here: React state persists across Match Ops navigation (this
// layout does not remount between its routes) and localStorage restores it after
// a reload. One key for every route — collapse a rail on Chats and it stays
// collapsed on Master Schedule and after F5.
//
// Below the rail breakpoint the desktop rail is hidden and MatchOpsMobileBar
// carries navigation; the chat consoles and Gameday Ops render that SAME bar
// themselves (they wrap it in their own header), so we add it here only for the
// routes that do not.

import { Suspense, useEffect, useState, useMemo } from "react";
import { usePathname } from "next/navigation";
import { useAuth, isCityManager } from "@/lib/useAuth";
import { CITY_SECTIONS } from "../city/citySections";
import NotForRole from "@/components/NotForRole";

/* THE MATCH OPS PAGES A CITY MANAGER OPENS (2026-12-03): the five on their rail, the index (it
 * redirects to Gameday Ops), and the two chat consoles, whose routes have always served a city
 * manager's chats grant (crmAuth). Any other /match-ops page draws NotForRole instead of an empty
 * shell over refused reads. A courtesy: the server refuses those pages' routes regardless. */
const CM_PAGE_PREFIXES = ["/match-ops/gameday", "/match-ops/master-schedule", "/match-ops/last-week-by-city",
  "/match-ops/lapsed-spots", "/match-ops/match-promotion", "/match-ops/match-chats", "/match-ops/player-chats",
  /* THE MATCH EDITOR AND THE MATCH PANEL PAGE (2026-12-07). Master Schedule's create, copy and edit
   * all navigate to /match-ops/matches/..., and chat and change-log links open /match-ops/match-panel/...
   * Their routes are on CITY_MANAGER_MATCH_ROUTES and serve a city manager, but the list above left
   * the pages out, so a manager who clicked through from Master Schedule got NotForRole. */
  "/match-ops/matches", "/match-ops/match-panel",
  /* OPS FOR THEIR OWN CITY BY DEFAULT (Ryan, 2026-12-10; CLAUDE.md "City managers"). Each page's
   * routes scope to the session's city on the server (cityManagerMatchAccess.ts, cityConfinement.ts). */
  "/match-ops/field-ops", "/match-ops/fields", "/match-ops/player-lookup", "/match-ops/reviews", "/match-ops/inventory",
  /* Promo Codes, read only, their city (Ryan, 2026-12-10): /api/promos/list and /detail scope it (promoCityScope.ts). */
  "/match-ops/promos"];
function cityManagerMayOpen(pathname: string): boolean {
  if (pathname === "/match-ops" || pathname === "/match-ops/") return true;
  return CM_PAGE_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + "/"));
}
import ChatsRail from "./ChatsRail";
import { useSectionNav } from "@/components/SectionNav";
import { visibleSections, tabForPath } from "./sections";
import { CrmConversationProvider } from "@/lib/crmConversation";
import CrmDock from "@/components/crm/CrmDock";
import { useInbox2Choice } from "@/lib/chatsInboxChoice";

const COLLAPSE_KEY = "matchops:rail-collapsed";

export default function MatchOpsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { appUser } = useAuth();
  const pathname = usePathname() ?? "";
  // The full-bleed 100dvh treatment is for the chat CONSOLES only. The
  // /match-ops/match-chats/automation config page is a normal scrolling page and
  // must get the rail offset like every other route, so it is excluded here.
  const isChat =
    (pathname.startsWith("/match-ops/match-chats") ||
      pathname.startsWith("/match-ops/player-chats")) &&
    !pathname.startsWith("/match-ops/match-chats/automation");
  // Gameday Ops carries its OWN in-page screen picker (the "Gameday Ops ▾" title
  // button + bottom sheet), so the shared horizontal tab strip is suppressed there —
  // otherwise the phone would show two navs, and a horizontal nav scroller the
  // redesign exists to kill. Every other non-chat route still gets the strip.
  const isGameday = pathname === "/match-ops/gameday";
  // The dock is HIDDEN on Player Chats itself (the full inbox + conversation is already there) and
  // shown on every other Match Ops screen, so a pinned chat follows the operator everywhere else.
  const isPlayerChats = pathname.startsWith("/match-ops/player-chats");

  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    try {
      setCollapsed(window.localStorage.getItem(COLLAPSE_KEY) === "1");
    } catch {
      /* private mode */
    }
  }, []);
  const toggle = () =>
    setCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(COLLAPSE_KEY, next ? "1" : "0");
      } catch {
        /* private mode */
      }
      return next;
    });

  /* PLAYER CHATS 2.0 (Figma 20851:45): on that page only, the rail is a 64px icon rail. The stored
   * collapse preference is left alone, so every other Match Ops page keeps its own width. The rail's
   * own button still works there: it opens the rail for this visit (peek) without saving it. */
  const { on: inbox2On } = useInbox2Choice(appUser?.id ?? null);
  const narrowRail = isPlayerChats && inbox2On === true;
  const [peek, setPeek] = useState(false);
  useEffect(() => { if (!narrowRail) setPeek(false); }, [narrowRail]);

  /* A city manager's rail is their own list (citySections.tsx), the same one /city shows, so the
   * match pages and Manager Pay / Reviews sit in one menu. No Daily Ops / Back Office switch. */
  const cmRail = isCityManager(appUser) && !appUser?.is_admin;
  const hasRail = cmRail || visibleSections(appUser).length > 0;
  /* THE CURRENT TAB'S SCREENS, published to the shell's one app bar. The tab is derived from the
   * route, so there is no tab state to fall out of sync with where the operator actually is. */
  const barItems = useMemo(() => visibleSections(appUser, tabForPath(pathname)), [appUser, pathname]);
  useSectionNav(!hasRail ? null : cmRail ? { items: CITY_SECTIONS, label: "City", showSwitch: false }
    : { items: barItems, label: "Match Ops", showSwitch: true });
  const railCollapsed = narrowRail ? !peek : collapsed;
  const railW = narrowRail && !peek ? "64px" : collapsed && !narrowRail ? "60px" : "212px";

  return (
    <>
      {hasRail && (
        <div
          className="fixed left-0 z-30 hidden lg:block"
          style={{
            top: "calc(env(safe-area-inset-top, 0px) + var(--nav-h))",
            height: "calc(100dvh - env(safe-area-inset-top, 0px) - var(--nav-h))",
            width: railW,
            transition: "width .18s ease-out",
          }}
        >
          {cmRail
            ? <ChatsRail collapsed={railCollapsed} onToggle={toggle} items={CITY_SECTIONS} showSwitch={false} label="City" />
            : <ChatsRail collapsed={railCollapsed} onToggle={narrowRail ? () => setPeek((p) => !p) : toggle} />}
        </div>
      )}
      <div
        style={{ "--mo-rail-w": railW } as React.CSSProperties}
        // Non-chat section pages go FULL-BLEED on a phone: break out of the app
        // shell's 32px horizontal padding (AuthGate's `px-8`) so cards run edge to
        // edge, the same full-screen treatment Gameday Ops has. Only below the
        // 900px rail breakpoint; desktop keeps the rail offset and shell padding.
        // Chat consoles own their full-bleed 100dvh shells, so they opt out.
        className={isChat ? undefined : "lg:pl-[var(--mo-rail-w)] max-[899px]:w-screen max-[899px]:ml-[calc(50%-50vw)]"}
      >
        {/* Non-chat routes get the mobile screen-picker app bar here (Gameday Ops
            carries its own in-header picker; chat consoles render the pill strip
            inside their inbox). */}
        {/* Phase 19 Step 2 B1: the CRM conversation/inbox data layer lives here, mounted once in
            the layout (which does not remount between Match Ops routes) so the open conversation
            survives navigation. Suspense wraps it because it reads useSearchParams (view +
            deep-link ?threadId). Every route is a consumer; only Player Chats reads it today. */}
        <Suspense fallback={null}>
          <CrmConversationProvider>
            {cmRail && !cityManagerMayOpen(pathname) ? <NotForRole /> : children}
            {/* Phase 19 Step 3a: the docked player chat, a sibling of {children} INSIDE the provider
                so it reads the same conversations map. Hidden on Player Chats (full inbox is there). */}
            {!isPlayerChats && <CrmDock />}
          </CrmConversationProvider>
        </Suspense>
      </div>
    </>
  );
}
