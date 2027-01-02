// CITY MANAGERS RUN THEIR OWN CITY'S MATCHES ON THE DESKTOP (Ryan, 2026-12-03).
//
// Until now a city manager on the desktop was refused every Match Ops route whatever their row
// carried (isCityManagerConfined, Phase 29b), and could adjust matches only in the staff app, where
// the server marks the row (staffAppForward.ts) and they become an ordinary confined account.
//
// THIS DOES THE SAME THING ON THE DESKTOP, FOR MATCH MANAGEMENT ONLY. resolveSessionUser marks a
// city manager's row when, and only when, the request's path is one of the routes below. A marked
// row is a confined account: its own grants work (EDIT MATCHES, EDIT CREDITS), the city boundary
// applies to every read and write (assertMatchInScope, playerCityAllowed, the per-route scope
// checks), and every MatchDay write goes through recordWrite into change_log under their name.
// SINCE 2026-12-10 a city manager with a city is a confined account on EVERY route (capabilities.ts
// isCityManagerConfined), so the confined pages' routes (cityConfinement.ts: Gameday, Player Lookup,
// Fields, Reviews, chats, Master Schedule's week) answer them too. This list adds the ops routes the
// confined six never had. Refused as before: Finance, Manager Pay admin, Partner Dashboards, User
// access, Members, Tech, Settings, and desktop Growth.
//
// AN EXPLICIT LIST, NOT A PREFIX OF /api/matchday/. That prefix also carries memberships and
// strikes; a route added under it next month must be denied to a city manager by default.
//
// The rail (sections.tsx CITY_MANAGER_RAIL_KEYS) is a courtesy. This list is the boundary.
//
// PURE: no imports, so the bare node test runner can load it.

/** The key resolveSessionUser sets on a city manager's row for one of these routes. Never a column. */
export const CM_MATCH_KEY = "__clubhouseCmMatch";

/** Path patterns, matched against the pathname only (never the query string). */
export const CITY_MANAGER_MATCH_ROUTES: readonly RegExp[] = [
  // Gameday Ops, the match panel and editor: read, edit, cancel, delete, create/copy, roster
  // (add, remove, move, cancel a spot), fakes, size changes, cut short, fixed ladder.
  /^\/api\/matchday\/[^/]+\/gameday$/,
  /^\/api\/matchday\/[^/]+\/matches(\/.*)?$/,
  /^\/api\/matchday\/[^/]+\/roster\/[^/]+$/,
  // Who is on a match's waitlist, for the match panel: a read, scoped to the match's city like the roster.
  /^\/api\/matchday\/[^/]+\/waitlist\/[^/]+$/,
  /^\/api\/matchday\/[^/]+\/cut-short$/,
  /^\/api\/matchday\/[^/]+\/fixed-ladder(\/[^/]+)?$/,
  // Give a player credit (EDIT CREDITS, bounded to players in their city by playerCityAllowed).
  /^\/api\/matchday\/[^/]+\/players\/[^/]+\/credits$/,
  // Check-in on the match panel.
  /^\/api\/matchops\/checkin\/[^/]+$/,
  // The manager picker on a match, and adding or removing a match manager in their city.
  /^\/api\/match-managers$/,
  // Master Schedule (VeoMasterSchedule): its week reads and Veo intent.
  /^\/api\/veo(\/(day|thumb|thumbs|recent|range|live-counts))?$/,
  // Lapsed Spots, Slate Review notes, Match Promotion: each scoped to the session's city in its route.
  /^\/api\/lapsed-spots$/,
  /^\/api\/slate-notes$/,
  // Slate Review (the Last Week by City report since 2026-12-14): the report and its Notes, both scoped to the session's city.
  /^\/api\/last-week-by-city(\/notes)?$/,
  /^\/api\/match-promotion$/,
  // The cancel history on both pages above: slots and counts of the session's city, no person.
  /^\/api\/matchops\/cancel-history$/,
  /* OPS FOR THEIR OWN CITY, BY DEFAULT (Ryan, 2026-12-10; CLAUDE.md "City managers"). Each route below
   * scopes to the session's city in its own handler:
   *   Field Ops: board, write and schedule files keep to fields whose city resolves to the session's.
   *   Inventory: the list and every edit, delete and manager removal judge the stored row's city.
   *   Master Schedule's camera chip and pattern: assertMatchInScope, and the slot's city. */
  /^\/api\/field-ops\/(board|write|schedule-files)$/,
  /^\/api\/inventory\/(list|delete-manager|[0-9a-f-]{36})$/,
  /^\/api\/veo\/(intent|slot-intent)$/,
  /* Field cover photos (Ryan, 2026-12-10): every field, cover and match id is checked against the
   * session's city in fieldCoversServer.ts (scopeField / scopeCover / scopeMatches). */
  /^\/api\/covers\/(status|fields\/\d+(\/default)?|matches(\/\d+)?|covers\/\d+)$/,
];

export function isCityManagerMatchRoute(pathname: string): boolean {
  const p = (pathname || "").split("?")[0];
  return CITY_MANAGER_MATCH_ROUTES.some((re) => re.test(p));
}

/** Is this row a city manager (not an admin) the server marked for a match route? */
export function isCmMatchMarked(row: Record<string, unknown> | null | undefined): boolean {
  return !!row && row[CM_MATCH_KEY] === true;
}

/** A copy of the row, marked. Only resolveSessionUser calls this, and only for the routes above. */
export const markCmMatch = <R extends Record<string, unknown>>(row: R): R => ({ ...row, [CM_MATCH_KEY]: true });

/** Should resolveSessionUser mark this row for this path? A city manager who is not an admin. */
export function shouldMarkCmMatch(row: Record<string, unknown>, pathname: string): boolean {
  return row.is_city_manager === true && row.is_admin !== true && isCityManagerMatchRoute(pathname);
}
