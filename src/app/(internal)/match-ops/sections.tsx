"use client";

// THE Match Ops navigation list — one array, one file. Every Match Ops nav
// surface (the desktop rail ChatsRail, the mobile MatchOpsMobileBar, and the
// section layout's access gate) reads from here. Previously the list lived in
// three places (layout.tsx, ChatsRail.tsx, and the mobile header) and drifted;
// one place per fact means they can't disagree again.
//
// `badge` names WHICH count feeds an item's badge, not a number — the count
// itself is fetched once by the shared hook and rendered by each surface, hidden
// at zero (a false zero is worse than no badge).

import type { AppUser, PageName } from "@/lib/useAuth";
import { canAccess, isCityManager, isOpsAdmin } from "@/lib/useAuth";
import { isConfined, confinedCity, CONFINED_RAIL_KEYS } from "@/lib/cityConfinement";
import { canEditWarsawMembers } from "@/lib/warsawMembersAccess";
import { locationScopeForCity } from "@/lib/locationScopes";

// Phase 24 — Match Ops is TWO TABS: what you do today, and what you manage over weeks.
// THE ROUTES DID NOT MOVE. Every href is still /match-ops/*, there is still ONE route group and
// ONE layout. This is a presentation split in the nav only, and it has to stay that way: the docked
// chat survives navigation solely because match-ops/layout.tsx does not remount between these
// routes. A second route group would mean a second layout, tearing down CrmConversationProvider and
// its crm-stream-v2 channel on every crossing — that is Phase 19 Step 3a destroyed. It would also
// churn every e2e path and break bookmarks. Keep the section in the DATA, never in the URL.
export type MatchOpsTab = "daily" | "back";
export type MatchOpsGroup =
  | "Operations" | "Conversations"                 // daily
  | "Scheduling" | "Fields" | "People" | "System"; // back office
// PROMO CODES IS A MATCH OPS READ. It was gated on "promos" (can_manage_promos) until the client
// caught up with Phase 23 Part D, which opened /api/promos/list, /detail, /check, /fields and
// /matches to Match Ops. One account in the estate holds that write flag, so the rail hid the page
// from fifteen people the server would have served — five of them admins. The WRITE controls on
// the screen carry the flag now; the link does not.
// in visibleSections. The Promo Codes screen ships behind MANAGE PROMOS (Phase 18b).
// "membership" (2026-11-13): the Members page reads /api/membership/members, gated on that capability.
export type MatchOpsAccess = "matchops" | "tech" | "chats" | "admin" | "finance" | "membership";

// WHAT A RAIL DRAWS, independent of who may open it. The rail, the mobile app bar and the screen
// sheet render THIS; Match Ops adds its own permission/tab fields on top. Splitting the shape out
// is what lets the city-manager tier reuse the real chrome instead of growing a second nav: one
// component, two callers — the difference is the LIST, not the UI.
export type RailItem = {
  key: string;
  group: string; // "" renders no heading — see ChatsRail (a single group is not structure)
  label: string;
  href: string;
  desc: string; // one-line, used by the mobile sheet
  icon: React.ReactNode;
  badge?: "awaiting" | "manager-pay" | "partner-dashboards" | "disputes" | "bot-questions"; // which shared count feeds this item's badge
  /** An optional `data-testid` for the item's LABEL. The Link itself always stays `rail-item`. */
  testId?: string;
};

export type MatchOpsSection = RailItem & {
  section: MatchOpsTab;
  group: MatchOpsGroup;
  access: MatchOpsAccess;
  /** Shown ONLY to an account confined to a city that has a Locations scope (locationScopes.ts) —
   *  the Poland tab is that market's page, not a page for every Match Ops viewer. */
  scopedOnly?: true;
};

function I({ children }: { children: React.ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {children}
    </svg>
  );
}

export const MATCH_OPS_SECTIONS: MatchOpsSection[] = [
  // DAILY OPS — today's rhythm: 8 items in 2 groups.
  { key: "gameday", section: "daily", group: "Operations", label: "Gameday Ops", href: "/match-ops/gameday", desc: "Today's matches, soonest first — what's about to go wrong", access: "matchops", icon: <I><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></I> },
  { key: "veo", section: "daily", group: "Operations", label: "Veo", href: "/match-ops/veo", desc: "One day of camera matches — which films landed, which missed", access: "matchops", icon: <I><rect x="2.5" y="6.5" width="12" height="11" rx="2.5" /><path d="m14.5 11 6-3.5v9L14.5 13z" /></I> },
  { key: "player-lookup", section: "daily", group: "Operations", label: "Player Lookup", href: "/match-ops/player-lookup", desc: "One player — account, membership, matches; add or remove them", access: "matchops", icon: <I><circle cx="11" cy="8" r="3.6" /><path d="M4 20a7 7 0 0 1 12.2-4.6" /><circle cx="17.5" cy="16.5" r="3.2" /><path d="M19.8 18.8 22 21" /></I> },
  { key: "members", section: "daily", group: "Operations", label: "Members", href: "/match-ops/members", desc: "Every member by city — price, strikes, comment, end or re-price", access: "membership", icon: <I><circle cx="12" cy="8" r="3.6" /><path d="M5 20a7 7 0 0 1 14 0" /><path d="M16.5 4.5l1.5 1.5 3-3" /></I> },
  // DISPUTES (2026-11-18): Stripe chargebacks with the evidence we hold. Admins only for now: the route
  // gate is authenticateAdmin, and the detail carries the saved IP address and device for the evidence.
  { key: "disputes", section: "daily", group: "Operations", label: "Disputes", href: "/match-ops/disputes", desc: "Stripe chargebacks — the evidence we hold, and the packet to answer them", access: "admin", icon: <I><path d="M12 3 4 6v6c0 4.5 3.4 8.2 8 9 4.6-.8 8-4.5 8-9V6z" /><path d="M12 8v5M12 16.5v.01" /></I>, badge: "disputes" },
  { key: "promos", section: "daily", group: "Operations", label: "Promo Codes", href: "/match-ops/promos", desc: "Discount codes — live and past; create a new one", access: "matchops", icon: <I><path d="M8.5 3.5h7l5 5v7l-5 5h-7l-5-5v-7z" /><circle cx="12" cy="12" r="2.4" /></I> },
  // OFFERS: popup deals in the app. Moved from Growth (2026-10-31); /growth/offers 308s here. Match Ops
  // access, decided on the server by offersGate (src/lib/offersServer.ts), so the link and the routes agree.
  { key: "offers", section: "daily", group: "Operations", label: "Offers", href: "/match-ops/offers", desc: "Popup deals for the players you pick", access: "matchops", icon: <I><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z" /><circle cx="7.5" cy="7.5" r="1.5" /></I> },
  // PUSH NOTIFICATIONS: a message to the players you pick, with or without an offer. Same access and backend as
  // Offers (offersGate); the list also shows the pushes that go with offers.
  { key: "push-notifications", section: "daily", group: "Operations", label: "Push Notifications", href: "/match-ops/push-notifications", desc: "A message to the players you pick", access: "matchops", icon: <I><path d="M18 8.5a6 6 0 0 0-12 0c0 6-2.5 7.5-2.5 7.5h17S18 14.5 18 8.5z" /><path d="M10.3 20a2 2 0 0 0 3.4 0" /></I> },
  { key: "reviews", section: "daily", group: "Operations", label: "Reviews", href: "/match-ops/reviews", desc: "Per-match ratings and manager standings", access: "matchops", icon: <I><path d="m12 4 2.4 4.9 5.4.8-3.9 3.8.9 5.4-4.8-2.6-4.8 2.6.9-5.4L4.2 9.7l5.4-.8z" /></I> },
  { key: "match-chats", section: "daily", group: "Conversations", label: "Match Chats", href: "/match-ops/match-chats", desc: "One in-app chat per match", access: "chats", icon: <I><path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 8.9 8.9 0 0 1-3.8-.9L3 21l1.9-5.1A8.4 8.4 0 0 1 12 3.1a8.4 8.4 0 0 1 9 8.4z" /></I> },
  { key: "player-chats", section: "daily", group: "Conversations", label: "Player Chats", href: "/match-ops/player-chats", desc: "1:1 threads with players", access: "chats", icon: <I><circle cx="9" cy="8" r="3.4" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0" /><path d="M17 7.5a3 3 0 0 1 0 6M18.5 20a6 6 0 0 0-3-5.2" /></I>, badge: "awaiting" },
  // BOT QUESTIONS (0277, Ryan 2026-11-29): what the bot asked Ryan. Admins only; the badge is the open count.
  { key: "bot-questions", section: "daily", group: "Conversations", label: "Bot Questions", href: "/match-ops/player-chats/bot-questions", desc: "What the bot asked you", access: "admin", icon: <I><circle cx="12" cy="12" r="9" /><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6" /><path d="M12 17h.01" /></I>, badge: "bot-questions" },
  // BACK OFFICE — the weeks-long rhythm: 8 items in 4 groups.
  { key: "master", section: "back", group: "Scheduling", label: "Master Schedule", href: "/match-ops/master-schedule", desc: "Recurring weekly slots, by city", access: "matchops", icon: <I><rect x="3" y="4" width="18" height="17" rx="2.5" /><path d="M3 9h18M8 2v4M16 2v4" /></I> },
  { key: "slate-review", section: "back", group: "Scheduling", label: "Slate Review", href: "/match-ops/slate-review", desc: "Every city's week: cancels, reviews, notes and money", access: "matchops", icon: <I><path d="M4 5h16v14H4z" /><path d="M8 9h8M8 13h8M8 17h5" /></I> },
  { key: "match-promotion", section: "back", group: "Scheduling", label: "Match Promotion", href: "/match-ops/match-promotion", desc: "Weekly push plan — channels, timing, coverage", access: "matchops", icon: <I><path d="M3 11v2a1 1 0 0 0 1 1h3l5 4V6L7 10H4a1 1 0 0 0-1 1Z" /><path d="M16 9a4 4 0 0 1 0 6" /></I> },
  // FIELD PIPELINE LEFT MATCH OPS for /growth/field-pipeline. It was the one item here gated on
  // `tech` rather than `matchops` — chasing venues is a Growth activity that had been parked in an
  // operations rail. Nothing replaces it; the Fields group is Field Ops and Inventory now.
  // FIELDS — the field records themselves: create, edit, and the venue mapping gap. Sits above
  // Field Ops because Field Ops is about tonight and this is about the record.
  { key: "fields", section: "back", group: "Fields", label: "Fields", href: "/match-ops/fields", desc: "Every pitch, and its venue mapping", access: "matchops", icon: <I><circle cx="12" cy="12" r="9" /><path d="M12 3v18M3 12h18" /></I> },
  { key: "ops", section: "back", group: "Fields", label: "Field Ops", href: "/match-ops/field-ops", desc: "Tonight's fields and staff", access: "matchops", icon: <I><rect x="2.5" y="5.5" width="19" height="13" rx="2" /><path d="M12 5.5v13" /><circle cx="12" cy="12" r="3" /></I> },
  { key: "inventory", section: "back", group: "Fields", label: "Inventory", href: "/match-ops/inventory", desc: "Balls, bibs and manager reports", access: "matchops", icon: <I><path d="M21 8l-9-5-9 5 9 5 9-5z" /><path d="M3 8v8l9 5 9-5V8" /><path d="M12 13v8" /></I> },
  // LOCATIONS MOVED TO GROWTH (2026-10-08): /growth/locations. /match-ops/locations 308s there.
  // The item below is the SCOPED one (2026-10-23): one market's players and fields, in km, for the
  // accounts confined to it. Its own path, because /match-ops/locations already redirects.
  { key: "market-locations", section: "back", group: "Fields", label: "Locations", href: "/match-ops/market-locations", desc: "Where players in your market live, against your fields", access: "matchops", scopedOnly: true, icon: <I><path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11z" /><circle cx="12" cy="10" r="2.4" /></I> },
  { key: "manager-pay", section: "back", group: "People", label: "Manager Pay", href: "/match-ops/manager-pay", desc: "What each manager is owed, and the Gusto file", access: "matchops", icon: <I><rect x="2.5" y="6" width="19" height="12" rx="2.5" /><circle cx="12" cy="12" r="2.6" /><path d="M6 9.5v5M18 9.5v5" /></I>, badge: "manager-pay" },
  { key: "check-ins", section: "back", group: "People", label: "City Manager Check-Ins", href: "/match-ops/check-ins", desc: "Who has submitted this month, and when they are paid", access: "matchops", icon: <I><path d="M4.5 5.5h15v14h-15z" /><path d="M4.5 9.5h15" /><path d="M8 3v3M16 3v3" /><path d="M8.5 14l2.2 2.2 4.3-4.3" /></I> },
  /* APPLICATIONS — everyone who filled in a form on playmatchday.com. `matchops`, not `tech`,
   * because a city manager has a real reason to see who applied in their own city — and the route
   * confines them to it on the identity from the database, refusing another city rather than
   * hiding a chip. */
  { key: "applications", section: "back", group: "People", label: "Applications", href: "/match-ops/applications", desc: "Team applications and partner leads from the website", access: "matchops", icon: <I><path d="M6 3.5h9l4 4V20a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1z" /><path d="M14.5 3.5V8H19M8.5 12.5h7M8.5 16h5" /></I> },
  { key: "partner-dashboards", section: "back", group: "People", label: "Partner Dashboards", href: "/match-ops/partner-dashboards", desc: "Per-venue revenue pages partners see at their link", access: "tech", icon: <I><rect x="3" y="4" width="18" height="14" rx="2" /><path d="M7 20h10M7 9h5M7 13h9" /></I>, badge: "partner-dashboards" },
  { key: "lapsed-spots", section: "back", group: "People", label: "Lapsed Spots", href: "/match-ops/lapsed-spots", desc: "Free future spots held by someone who is no longer a member", access: "matchops", icon: <I><path d="M12 21s-7.5-4.6-7.5-10A4.5 4.5 0 0 1 12 8.4 4.5 4.5 0 0 1 19.5 11c0 5.4-7.5 10-7.5 10z" /><path d="M9 3.5 15 9" /></I> },
  { key: "change-log", section: "back", group: "System", label: "Change Log", href: "/match-ops/change-log", desc: "Every production write, and whether it landed", access: "matchops", icon: <I><path d="M4 5h16v14H4z" /><path d="M8 9h8M8 13h6" /><circle cx="17.5" cy="16.5" r="2.2" /></I> },
];

/** The Match Ops pages a city manager opens on the desktop, by MATCH_OPS_SECTIONS key. Every key must
 *  resolve to a real section; Master Schedule's key is "master", not its href. */
export const CITY_MANAGER_RAIL_KEYS: readonly string[] = ["gameday", "player-lookup", "reviews", "master", "slate-review", "match-promotion", "fields", "ops", "inventory", "lapsed-spots", "promos"];

// The sections this viewer may actually open (a bounce is worse than a hidden
// item). Every rail/strip filters through this — the gate is still each route's.
export function visibleSections(
  appUser: AppUser | null | undefined,
  tab?: MatchOpsTab,
): MatchOpsSection[] {
  // A CONFINED ACCOUNT SEES EXACTLY SIX ITEMS — Back Office, Finance and Tech are ABSENT, not
  // greyed. This is a COURTESY: every one of those pages is refused at the server too, and the
  // rail has been wrong in both directions before (an item hidden that the server would serve, and
  // an item hidden that the server already granted). The list is in cityConfinement.ts so the rail
  // and the gate cannot drift into disagreeing about which six.
  const bounded = isConfined(appUser ?? undefined);
  /* A CITY MANAGER (not an admin) SEES THE MATCH-MANAGEMENT PAGES ONLY (2026-12-03). The server's
   * list is cityManagerMatchAccess.ts; this is the courtesy that matches it. Their own rail
   * (citySections.tsx) also carries Manager Pay and Reviews under /city. */
  if (isCityManager(appUser) && !appUser?.is_admin) {
    return MATCH_OPS_SECTIONS.filter((s) =>
      (tab === undefined || s.section === tab) && CITY_MANAGER_RAIL_KEYS.includes(s.key));
  }
  return MATCH_OPS_SECTIONS.filter((s) =>
    // MEMBERS, for the Warsaw account holding its own right (Ryan, 2027-01-02): Warsaw's members only.
    (bounded && s.key === "members" && (tab === undefined || s.section === tab) && canEditWarsawMembers(appUser as unknown as Record<string, unknown>, appUser?.email)) ||
    (tab === undefined || s.section === tab) &&
    (!bounded || CONFINED_RAIL_KEYS.includes(s.key)) &&
    (!s.scopedOnly || (bounded && locationScopeForCity(confinedCity(appUser ?? undefined)) != null)) &&
    // AN OPS ADMIN (an admin or an Ops lead, opsLead.ts) OPENS EVERY ITEM HERE, whatever box the item names.
    ((!bounded && isOpsAdmin(appUser)) || (s.access !== "admin" && canAccess(appUser ?? null, s.access as PageName))),
  );
}

// NO NEW PERMISSION. Whatever gates Match Ops gates both tabs identically — `access` is untouched
// above and nothing here consults the tab. The split decides which items a surface DRAWS, never who
// may open them; each route keeps its own gate.

// The ACTIVE TAB IS DERIVED from the route — there is no tab state anywhere. Longest href match
// wins so /match-ops/match-chats/automation resolves to its parent item.
export function tabForPath(pathname: string): MatchOpsTab {
  let best: MatchOpsSection | null = null;
  for (const s of MATCH_OPS_SECTIONS) {
    if (pathname === s.href || pathname.startsWith(s.href + "/")) {
      if (!best || s.href.length > best.href.length) best = s;
    }
  }
  // Bare /match-ops (and anything unrecognised) belongs to Daily Ops, which is where it redirects.
  return best ? best.section : "daily";
}

// The two top-nav tabs. href points at the first item of each tab so the nav can never link at a
// route that does not exist.
export const MATCH_OPS_TABS: { tab: MatchOpsTab; label: string; href: string }[] = [
  { tab: "daily", label: "Daily Ops", href: "/match-ops/gameday" },
  { tab: "back", label: "Back Office", href: "/match-ops/master-schedule" },
];

// THE MATCH OPS LANDING TARGET. Gameday Ops is the front door — it is what "Match Ops" means to
// someone tapping it — but a viewer who cannot open it must never be sent there. A city manager
// holds neither Gameday Ops nor most of Daily Ops, and a 403 on the section's own nav entry is
// worse than landing somewhere arbitrary. So: Gameday Ops if reachable, otherwise the first item in
// THIS viewer's own list (which is already permission-filtered), otherwise null for the caller to
// fall back on firstAllowedPath.
export function matchOpsLandingHref(appUser: AppUser | null | undefined): string | null {
  const daily = visibleSections(appUser, "daily");
  const gameday = daily.find((s) => s.key === "gameday");
  if (gameday) return gameday.href;
  return daily[0]?.href ?? visibleSections(appUser, "back")[0]?.href ?? null;
}

// Where a viewer should land inside a tab — the first item they can actually open.
export function firstSectionHref(appUser: AppUser | null | undefined, tab: MatchOpsTab): string | null {
  return visibleSections(appUser, tab)[0]?.href ?? null;
}

// THE ICON FOR A KEY. Exported so another surface can reuse the EXACT glyph rather than copy the
// path data: the city-manager rail shows Gameday Ops, Reviews and Manager Pay, and they must be
// the same marks an admin sees or the two rails slowly stop being the same application.
export function iconFor(key: string): React.ReactNode | null {
  return MATCH_OPS_SECTIONS.find((s) => s.key === key)?.icon ?? null;
}
