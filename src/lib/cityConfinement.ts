// ── THE CITY BOUNDARY ──────────────────────────────────────────────────────────────────────────
//
// ONE PLACE. The city-manager predicate is written twice — adminAuth.ts:46 and capabilities.ts:64
// — and two copies of a gate is how they drift. This one lives here and is imported by both, by
// every route that enforces it, and by the rail that draws the courtesy version of it.
//
// A BOUNDARY, NOT A ROLE — AND THAT IS WHY is_admin DOES NOT WIN HERE.
//
//   is_city_manager  is a ROLE. An admin who somehow also carries it is still an admin, because
//                    the role describes what they DO. So is_admin wins (adminAuth.ts:43-45).
//   a CITY_IDENTIFIER is a BOUNDARY. It describes what an account may SEE. An admin flag inside a
//                    boundary does not widen it — it would erase it.
//
// The two rules therefore disagree ON PURPOSE. Do not "fix" the inconsistency: making is_admin win
// here turns a confined account into an unconfined one the moment anybody ticks a box, which is
// the whole failure this column exists to prevent.
//
// THE COLUMN IS app_users.city_identifier — the one the User access screen's city select already
// writes, and the one cityManagerGate already scopes on. There is no second "which city" column:
// 0131 added one, 0132 dropped it. Proven safe against production first — no account carried a
// city_identifier without is_city_manager, so redefining "has a city" as "is confined to it"
// changed nobody.
//
// is_city_manager REMAINS INDEPENDENT. It decides membership of the city-manager ledger and the
// pay pages; it does NOT decide confinement. A city and no city-manager box is exactly the Warsaw
// shape: scoped everywhere, and absent from that ledger.
//
// NULL MEANS UNCONFINED.

import { resolveCityScope, cityNameFor } from "./cityScope";
import { isCmMatchMarked, isCityManagerMatchRoute } from "./cityManagerMatchAccess";

/** The shape both auth layers already carry. */
export type ConfinableRow = { city_identifier?: unknown; is_admin?: unknown };

/**
 * The city this account is confined to, or null if it is not confined.
 *
 * VALIDATED AGAINST THE ALLOWLIST, not returned raw. city_identifier is free text (0120 put no
 * CHECK on it, deliberately), and a typo like "waw" or "WAW " would compare equal to
 * nothing and scope the account to an empty page that looks exactly like a working one. An
 * unrecognised value is therefore NOT "unconfined" — see isConfined below.
 */
export function confinedCity(row: ConfinableRow | null | undefined): string | null {
  if (!row) return null;
  const raw = typeof row.city_identifier === "string" ? row.city_identifier : "";
  if (!raw) return null;
  return resolveCityScope(raw)?.identifier ?? null;
}

/**
 * Is this account confined at all?
 *
 * TRUE FOR AN UNRECOGNISED VALUE TOO. If the column holds something the allowlist does not know,
 * the account is confined to a city that cannot be resolved — the safe reading is "confined and
 * showing nothing", never "unconfined and showing everything". confinedCity() returns null there,
 * so every scoped query filters on a city that matches no row.
 */
export function isConfined(row: ConfinableRow | null | undefined): boolean {
  if (!row) return false;
  const raw = typeof row.city_identifier === "string" ? row.city_identifier.trim() : "";
  return raw.length > 0;
}

/** Whose name an account held to `city` may see: somebody of that city, or somebody held to none. */
export function worksWith(person: ConfinableRow, city: string | null): boolean {
  return !isConfined(person) || (city !== null && confinedCity(person) === city);
}

/** The display name for the confined city — "Warsaw" for WAW. */
export function confinedCityName(row: ConfinableRow | null | undefined): string | null {
  const id = confinedCity(row);
  return id ? cityNameFor(id) : null;
}

/**
 * THE SIX PAGES, and nothing else. Keyed on the capability each page gates on today, so this list
 * cannot drift from the permission model: matchops covers Gameday Ops, Player Lookup, Promo Codes
 * and Reviews; chats covers Match Chats and Player Chats.
 *
 * GROWTH (Ryan, 2026-10-31): a confined account that HOLDS can_access_growth reads 2026 Daily
 * Matches for its own city, read only. Confinement still grants nothing: the column must be ticked.
 * Only /api/growth/field-goals and /api/app/growth are allowed below, and both scope the rows to the
 * session's city; every other Growth route stays refused by the allowlist, and 0170's
 * growth_pages_readable() still refuses a confined account every write at PostgREST.
 */
export const CONFINED_CAPABILITIES: ReadonlySet<string> = new Set(["matchops", "chats", "growth"]);

/** The rail's six, by their MATCH_OPS_SECTIONS keys. The rail is a courtesy; the server decides. */
export const CONFINED_RAIL_KEYS: readonly string[] = [
  "gameday", "player-lookup",
  /* VEO. Warsaw has camera matches, so a confined operator needs the page that says whether their
   * films landed. The boundary is NOT this list — /api/veo/day filters mdapi_matches on
   * city_identifier from the SESSION, in SQL. This only decides what appears in the rail. */
  "veo",
  "promos", "reviews", "match-chats", "player-chats",
  /* SEVENTH, AND THE FIRST WRITE SURFACE A CONFINED ACCOUNT HAS. Everything above it is read-only;
   * Master Schedule carries Copy match and the inline editor so a new market can build its own
   * schedule. The write boundary is NOT this list — it is assertMatchInScope on the editor's save
   * and the fieldId check on create (099147a). This only decides what appears in the rail. */
  /* "master", NOT "master-schedule". These are MATCH_OPS_SECTIONS keys, and that section's key is
   * "master" while its href is /match-ops/master-schedule. The href spelling was written here and
   * never matched, so Master Schedule has been filtered out of every confined rail since the day
   * it was added — six items rendered, not seven. verify-confined-rail now asserts every entry in
   * this list resolves to a real section key, which is what would have caught it. */
  "master",
  /* FIELDS (2026-10-25): the field records a new market builds its schedule on. The boundary is NOT
   * this list: /api/fields, /api/fields/phones and /api/fields/photos scope every read and write
   * to the account's market (fieldScope.ts, fieldScopeServer.ts), and the venue and cost half of
   * the page (fin_venues, US finance data) is not requested for a confined account at all. */
  "fields",
  /* LOCATIONS, scoped to the account's market (2026-10-23): where its players say they live, against
   * its fields. The boundary is NOT this list — /api/matchops/market-locations* take the scope from
   * the SESSION (marketLocationsAuth.ts) and filter player_area_seen and mdapi_matches in SQL. The
   * rail item also shows only for a confined city that HAS a scope (sections.tsx, scopedOnly). */
  "market-locations",
];

export const CONFINED_ERROR =
  "This account is confined to one city. That page is outside it.";

export const CONFINED_CITY_ERROR =
  "That resource is not in your city.";

/**
 * THE PER-REQUEST REFUSAL. Call it with whatever city the request NAMES — a ?city= param, a
 * match's city_identifier, a path segment — before doing anything with it.
 *
 * HIDING A CONTROL DOES NOT STOP A REQUEST. A confined account can type another city's id into a
 * URL as easily as anyone; this is what turns that into a 403 instead of another city's data.
 * Comparison is exact against the resolved identifier, so a request naming "waw" is refused
 * rather than quietly accepted.
 */
export function assertConfinedScope(
  row: ConfinableRow | null | undefined,
  requested: string | null | undefined,
): { ok: true } | { ok: false; status: number; error: string } {
  if (!isConfined(row)) return { ok: true };
  return assertScope(confinedCity(row), requested, true);
}

/**
 * THE SAME REFUSAL, for callers that already hold the RESOLVED scope rather than the row — the
 * Match Ops and capability gates both hand one out, and re-deriving it from a shimmed row object
 * at each call site is how a check ends up reading a field nobody sets.
 *
 * `confined` says whether the caller is bounded at all: a null scope means "unconfined" for an
 * ordinary account and "confined to something unresolvable" for a bounded one, and those two must
 * not collapse into the same answer.
 */
export function assertScope(
  scope: string | null,
  requested: string | null | undefined,
  confined = true,
): { ok: true } | { ok: false; status: number; error: string } {
  if (!confined) return { ok: true };
  // Confined to a value the allowlist does not know: refuse everything that names a city.
  if (!scope) return { ok: false, status: 403, error: CONFINED_ERROR };
  // Nothing named => the account's own scope applies and the query filters on it.
  if (requested === null || requested === undefined || requested === "") return { ok: true };
  if (String(requested).trim() !== scope) {
    return { ok: false, status: 403, error: CONFINED_CITY_ERROR };
  }
  return { ok: true };
}


/**
 * WHAT THIS ACCOUNT ACTUALLY GETS, in one sentence, for the User access screen.
 *
 * THE SAME CONTROL PRODUCES TWO DIFFERENT RESULTS. A city plus the City Manager box scopes someone
 * to the /city/* pages; a city WITHOUT it scopes them to the Match Ops six. Describing both as
 * "six Match Ops pages" would tell four of the five existing city managers something false about
 * their own account.
 *
 * THE COUNT IS PASSED IN, NEVER WRITTEN DOWN. Callers hand it the length of the list the RAIL is
 * built from — CONFINED_RAIL_KEYS here, CITY_SECTIONS there — so the sentence cannot drift from
 * the behaviour. Writing "six" as a literal would be wrong the first time somebody adds a seventh
 * page, and wrong silently.
 */
export function confinementSummary(input: {
  cityName: string;
  isCityManager: boolean;
  pageCount: number;
}): string {
  const { cityName, isCityManager, pageCount } = input;
  return isCityManager
    ? `Confined to ${cityName} — ${pageCount} city manager ${pageCount === 1 ? "page" : "pages"} only`
    : `Confined to ${cityName} — ${pageCount} Match Ops ${pageCount === 1 ? "page" : "pages"} only`;
}


/**
 * THE ROUTES THE SIX PAGES ACTUALLY CALL — and a confined account may reach NOTHING ELSE.
 *
 * WHY THIS EXISTS. The six pages gate on can_access_matchops and can_access_chats, and a confined
 * account holds both. But those two capabilities also gate SEVENTEEN routes that belong to pages
 * outside the six — /community/* (chat automation), /manager-pay/* (the city-manager ledger this
 * account is explicitly meant never to touch), /partner-dashboards/*, /veo/codes/*, /inventory/*,
 * /match-promotion, /slate-notes, and /admin/users/permissions. Every one of those PAGES bounces
 * at the rail or an AdminGuard, and every one of those ROUTES would have answered.
 *
 * That is the failure this codebase has shipped twice and named as non-negotiable: a rail that
 * hides an item the server still serves. Hiding a page is not refusing a request.
 *
 * DENY BY DEFAULT. This is an ALLOWLIST of prefixes, not a blocklist of known-bad ones — a route
 * added tomorrow is refused until somebody puts it here on purpose, which is the only direction
 * that fails safe.
 */
export const CONFINED_ROUTE_PREFIXES: readonly string[] = [
  // Gameday Ops — the board, a match, its roster, its check-ins.
  "/api/matchday/",
  "/api/matchops/checkin/",
  // Player Lookup — search, profile, the two panels, and the registered list.
  "/api/lookup/",
  "/api/players/registered",
  // Player Finder — the same page, the same mirror, the same scope check. A confined account
  // reaches it and sees only its own city; the city SELECT is a convenience and this list plus
  // assertScope() is the boundary.
  "/api/players/finder",
  /* Promo Codes — the reads. CREATE is opened too, as an EXACT route below; edit, delete and uses
   * stay refused. This comment used to read "reads only; every write route gates on managePromos,
   * which this account lacks" and the second half of that was measured false: both Warsaw accounts
   * hold can_manage_promos. See the /api/promos/create entry for what changed and what did not. */
  "/api/promos/list",
  "/api/promos/detail/",
  "/api/promos/check",
  "/api/promos/fields",
  "/api/promos/matches",
  // Reviews.
  "/api/reviews",
  // Match Chats and Player Chats.
  "/api/match-chats/",
  "/api/crm/",
  /* The staff app's chat-to-player lookup. It is a Player Chats read, gated by authenticateCrm and
   * then the thread's own city boundary (assertThreadInScope), exactly like /api/crm/threads/{id};
   * without this entry a confined chat account could not open the player of its own thread. */
  "/api/app/chat-players/",
  /* The staff app's Growth tab (2026 Daily Matches). It reads the desktop field-goals route in
   * process, which scopes the rows to the session's city; read only. */
  "/api/app/growth",
  /* WARSAW'S MEMBERS (Ryan, 2027-01-02): every route here reads and writes Warsaw alone and asks for
   * can_edit_warsaw_members itself (warsawMembersAuth.ts), so being on this list grants nothing. The US
   * list, /api/membership/members, stays refused for a confined account. */
  "/api/membership/warsaw",
];

/* ── EXACT ROUTES, NOT SUBTREES ───────────────────────────────────────────────────────────────
 * Master Schedule's week — and ONLY that path.
 *
 * IT IS HERE RATHER THAN IN THE PREFIX LIST BECAUSE A PREFIX WOULD HAVE OPENED /api/veo/codes,
 * the camera-code admin surface that city-confinement-test explicitly refuses. Adding "/api/veo"
 * above turned that assertion red, which is the allowlist behaving exactly as 099147a describes:
 * a blanket prefix exposes everything beneath it, and the only thing that caught this was a test
 * someone had already written naming the route that must stay shut.
 *
 * The week route is safe to open only because fetchVeoWeek is scoped to the caller's confined city
 * in the same commit. /api/veo/cameras, /api/veo/codes, /api/veo/intent and /api/veo/inbound stay
 * refused — a confined account reads its week and changes no fleet configuration. */
const CONFINED_ROUTE_EXACT: readonly string[] = [
  /* 2026 DAILY MATCHES, EXACT. "/api/growth/" as a prefix would open Field Pipeline, Locations,
   * VC Outreach and the rest. The route keeps only the rows whose city resolves to the session's
   * city (cityIdentifierForLabel) and recomputes the month totals from them. */
  "/api/growth/field-goals",
  "/api/veo",
  /* THE DAY VIEW, EXACT, for the reason directly above. "/api/veo/" as a prefix would open
   * /api/veo/codes and /api/veo/inbound with it. fetchVeoRange's rule applies here too: the route
   * is safe to open only because it filters mdapi_matches on city_identifier taken from the
   * SESSION, in SQL, and never from a query parameter. */
  "/api/veo/day",
  // The still frame for one recording on that page. Exact, same reason.
  "/api/veo/thumb",
  /* THE SAME READ, BATCHED. The queue list now shows a poster on every collapsed row, and one
   * request per row is thirty requests for one screen. /api/veo/thumbs takes the ids the ALREADY
   * ALLOWED /api/veo/recent just handed this account and returns the same still-frame URLs
   * /api/veo/thumb would return one at a time — no new data, no new shape, one round trip.
   *
   * STATED, BECAUSE IT IS PRE-EXISTING AND NOT INTRODUCED HERE: neither route scopes by city, so a
   * bounded account that already holds a recording id from elsewhere could read that film's poster
   * URL. That is true of /api/veo/thumb today and batching does not widen it. Worth closing on
   * both together; not closed here. */
  "/api/veo/thumbs",
  // "Recently uploaded" on the same page. Exact, same reason — and it scopes every row through the
  // recording's match or its code before returning it.
  "/api/veo/recent",
  /* MASTER SCHEDULE'S MONTH VIEW, and the THIRD time this same omission has shipped — after
   * /api/firebase-token and /api/match-managers below, both narrated there. The page rendered, the
   * filter bar rendered, and the grid then read "The range could not be loaded, this is not an
   * empty month. This account is confined to one city." — which sent everyone looking for a city
   * problem. There was none: this guard compares a PATHNAME against this list and never looks at a
   * city at all. Week view worked because /api/veo is listed; Month calls a different route.
   *
   * SAFE FOR THE SAME REASON THE DAY VIEW IS, verified rather than assumed: range/route.ts passes
   * `auth.confinedCity ?? null` and reads no ?city= at all, and fetchVeoRange filters in SQL
   * (`if (scopeCity) q = q.eq("city_identifier", scopeCity)`) BEFORE the read. Measured on the live
   * mirror: scoped to WAW, September returns 5 matches, every one Warsaw, against 454 across 8
   * cities unconfined.
   *
   * EXACT, NOT A PREFIX. "/api/veo/" would open codes, cameras, intent and inbound with it; the
   * assertion in city-confinement-test that keeps all four refused is what caught that the first
   * time and it still passes unchanged. */
  "/api/veo/range",
  /* MONTH VIEW'S LIVE COUNTS (2026-10-28), exact. Unlike /api/veo/resync (refused: a caller-driven
   * fleet re-pull of any week, on demand), this one re-pulls only TODAY ONWARD inside a capped
   * window and only when the mirror is over 5 minutes old, so calling it again changes nothing.
   * It returns timestamps, never a match; the counts themselves still arrive through the scoped
   * /api/veo/range above. Ryan asked for confined staff to see live counts too. */
  "/api/veo/live-counts",
  /* THE DOOR TO THE CHATS PAGE, and it was shut while every room behind it was open.
   *
   * /api/match-chats/ is on the prefix list, so a confined account's chat LIST rendered perfectly —
   * two active, one upcoming, two past, all Warsaw. The message pane then failed, because opening a
   * thread needs a Firebase custom token and THIS route was on no list. The refusal reads "This
   * account is confined to one city. That page is outside it.", which sent everyone looking for a
   * city that did not resolve. Nothing about the city was wrong: city_identifier is "WAW" on both
   * accounts, the list resolved it, and this guard never compares a city at all — it compares a
   * PATHNAME against this allowlist.
   *
   * EXACT, NOT A PREFIX, for the reason the Veo entry above records: "/api/firebase" as a prefix
   * would open anything added beneath it later. */
  "/api/firebase-token",
  /* PROMO CREATE, AND ONLY CREATE. A confined operator could read the Promo Codes page and every
   * code on it, and the one thing the page exists to do was refused. The comment beside the promo
   * READ routes in the prefix list said "reads only; every write route gates on managePromos,
   * which this account lacks" — and that premise is no longer true. MEASURED 2026-09-19: six
   * accounts hold can_manage_promos and TWO OF THEM ARE THE WARSAW ACCOUNTS, so the capability
   * was never what was stopping them. This list was.
   *
   * WHICH MAKES THE ORDER WORTH STATING: authenticateCapability checks the capability FIRST and
   * this allowlist second, and confinedBlocks() returns false for managePromos because it is in
   * NEEDS_MATCHOPS. So a confined holder of the flag passed the capability gate and died here,
   * on CONFINED_ERROR — a refusal whose words are about pages, on a request about a write.
   *
   * NO CITY SCOPE COMES WITH IT, DELIBERATELY. A promo carries no city: POST /admin/promocodes
   * takes code, dates, discount, uses, targetUserType and targetMatchType and nothing else, so a
   * code is redeemable estate-wide unless it is pinned to specific fields or matches. Ryan's
   * ruling is that this is acceptable, because a code is not discoverable — you have to be given
   * the string — and a redemption is visible in reporting either way. So a confined account gets
   * all five targetMatchType values like anyone else, and nothing here validates that a field or
   * match id belongs to the caller's city.
   *
   * REPLACED FOR WARSAW ON 2027-01-02 (Ryan): "only codes limited to Warsaw fields". The reads and create now enforce it
   * themselves (promoCityScope.ts ownFieldsOnly); the paragraph above still holds for any US account.
   *
   * EDIT AND DELETE STAY SHUT, and the reason is the same missing field: a promo has no owner, so
   * "his own codes" cannot be expressed, and opening delete would let one city's operator remove
   * another city's code. A follow-up, not this change.
   *
   * EXACT, NOT A PREFIX. "/api/promos/" would open edit, delete and uses along with it — the same
   * trap the Veo entries above are written to avoid. */
  "/api/promos/create",
  /* MATCH MANAGERS — the collapsible roster under Player Finder, on the SAME PAGE a confined
   * account already reaches. Adding it here is the whole lesson of the firebase-token entry above:
   * the page opened, the panel rendered, and one route it calls was on no list. The route scopes
   * the roster to the caller's confined city in the same commit, and a confined account naming
   * another city is refused by assertScope rather than quietly re-pointed.
   *
   * EXACT, NOT A PREFIX. There is nothing beneath this path today, and a prefix is a promise about
   * routes that do not exist yet. */
  "/api/match-managers",
  /* STAFF NAMES (2027-01-02): who marked a review. Ids and names only for a confined account (api/staff/route.ts). */
  "/api/staff",
  /* VIEW AS (2027-01-02), every page's own frame. Answers the admin viewing as this account, and only with this account's
   * own row, or a read judged as this account's (lib/viewAsDb.ts). Starting one is refused to a confined account. */
  "/api/view-as",
  "/api/view-as/db",
  /* PLAYER PROFILES (2026-12-06): a city manager's own city's Player Card picks, at /city/player-profiles.
   * Safe because the route takes the scope from the SESSION (confinedCity), refuses a ?city= that
   * disagrees and refuses a confined city that is not one of ours. It still needs Player Lifecycle
   * access or the city-manager tier; being on this list grants neither. EXACT, not a prefix. */
  "/api/lifecycle/player-profiles",
  /* LOCATIONS (the scoped tab), three EXACT reads. Safe because each one resolves the scope from the
   * session and filters in the query (marketLocationsAuth.ts, locationsLoaders.ts); no ?city= is
   * read. Exact, not "/api/matchops/", which would open /api/matchops/checkin/* wholesale for routes
   * not yet written. /api/growth/locations/* stays refused: it is the unscoped estate-wide page. */
  "/api/matchops/market-locations",
  "/api/matchops/market-locations/map",
  "/api/matchops/market-locations/open-next",
  /* FIELDS (2026-10-25), three EXACT routes. Safe because every handler scopes on the session's
   * market before it reads or writes: the list is filtered to the market's cities, and a field id
   * or city id outside it is refused (fieldScopeServer.ts) before the API is written. Exact, not
   * "/api/fields/", so a route added beneath later is refused until it is listed on purpose. */
  "/api/fields",
  "/api/fields/phones",
  "/api/fields/photos",
  /* "/api/venues" STAYS OFF THIS LIST, on purpose, now that /api/fields is on it. It was added and
   * taken back out on the day it was first considered, with the note that an allowlist entry with
   * no reachable subject grants the read silently on the day /api/fields opens up. That day is
   * today, and the decision is the opposite: fin_venues is US finance data (rates, costs, the
   * mapping to revenue), so the Fields page does not request it for a confined account and hides
   * the Venue and cost section and the Venue column. The writes were always refused by the finance
   * capability and still are. */
];

/**
 * Is this path one of the confined pages' routes?
 *
 * The pathname is taken from the REQUEST, so it cannot be spoofed by a body or a header, and the
 * comparison is a plain prefix match on an allowlist — no regex to get subtly wrong.
 */
export function isConfinedRouteAllowed(pathname: string): boolean {
  const p = (pathname || "").split("?")[0];
  if (CONFINED_ROUTE_EXACT.includes(p)) return true;
  return CONFINED_ROUTE_PREFIXES.some((prefix) => p === prefix || p.startsWith(prefix));
}

/** The refusal for a route outside the six, with the path named so a 403 is debuggable. */
export function assertConfinedRoute(
  row: ConfinableRow | null | undefined,
  reqUrl: string,
): { ok: true } | { ok: false; status: number; error: string } {
  if (!isConfined(row)) return { ok: true };
  let pathname = reqUrl;
  try { pathname = new URL(reqUrl).pathname; } catch { /* already a path */ }
  if (isConfinedRouteAllowed(pathname)) return { ok: true };
  // A city manager the server marked for a desktop match-management route (cityManagerMatchAccess.ts).
  // Lapsed Spots, Slate Review notes and Match Promotion are on that list and not on the confined
  // six's: each of those routes scopes itself to the session's city.
  /* AND NOW ANY CITY MANAGER WITH A RESOLVABLE CITY, marked or not (Ryan, 2026-12-10: ops are open to
   * city managers by default). An unresolvable city gets nothing here: the route would otherwise run
   * with no scope to push into its query. */
  const r = row as Record<string, unknown>;
  const cm = isCmMatchMarked(r) || (r.is_city_manager === true && r.is_admin !== true);
  if (cm && confinedCity(row) !== null && isCityManagerMatchRoute(pathname)) return { ok: true };
  return { ok: false, status: 403, error: CONFINED_ERROR };
}

/* ── THE CITY BOUNDARY ON A PLAYER-GRAIN ROUTE ─────────────────────────────────────────────────
 *
 * THE RULE IS A UNION: a confined account may act on a player whose STATED HOME CITY is its city,
 * OR who has PLAYED AT LEAST ONE MATCH in its city.
 *
 * ── THIS FILE USED TO ARGUE THE OPPOSITE, AND THE DATA INVERTED THE ARGUMENT ───────────────────
 * The comment here read: "a roster-based test breaks on real people — someone who plays in Warsaw
 * but prefers Austin, someone who prefers Warsaw and has never played. A stated preference is the
 * only city that exists at player level." Both halves were wrong in the same direction.
 *
 * The first half named a hypothetical. MEASURED on production 2026-09-19, he is two people:
 * Junior Mafunga (88519, home Austin, +48 mobile, two matches at Hala Pilkarska Bemowo) and Sulav
 * Lama (88512, home New York City, +48 mobile, two matches there). Neither has ever played a match
 * in the city they named. Both were invisible to the Warsaw account, and the lookup route's own
 * header had predicted exactly them.
 *
 * The second half is answered by the union rather than by an intersection. A Warsaw signup who has
 * never played is still in scope BECAUSE HOME CITY IS STILL ONE OF THE TWO BRANCHES. The finder
 * once ANDed these two tests instead of ORing them and lost every registered-but-never-played
 * signup; OR keeps them and adds the travellers. AND and OR are not a detail here, they are the
 * whole difference between the bug and the fix.
 *
 * IT IS STILL PLAYER-EDITABLE ON ONE BRANCH, KNOWINGLY. A player can change their own preferable
 * city, so that branch bounds WHO AN OPERATOR MAY ACT ON, not who may enter the set. The played-in
 * branch cannot be self-served: it is a match a player actually turned up to in that city.
 *
 * NULL HOME CITY IS NOT A REFUSAL BY ITSELF ANY MORE. It refuses only when the played-in branch is
 * also false. A player with no stated city who played in Warsaw is a Warsaw player. Derive the
 * population rather than quoting it: the figure once written here (4,187), the one in an earlier
 * brief (4,010) and the live number are three stale snapshots of a moving count.
 *
 * DENY BY DEFAULT ON THE EVIDENCE. playedInScope defaults to FALSE, so a caller that forgets to
 * gather it gets today's narrower answer rather than an accidental widening. The failure direction
 * of a forgotten argument is a 403, never an unintended grant. */

/** What the played-in branch needs to know, gathered by the caller from the mirror. */
export type ScopeEvidence = {
  /** The player's stated city NAME ("Warsaw"), from the payload or the mirror row. */
  homeCityName?: string | null;
  /** The player's stated city ABBR ("WAW"), when the payload carries one. */
  homeCityAbbr?: string | null;
  /** True when this player has >= 1 non-cancelled spot in a match in the confined city. */
  playedInScope?: boolean;
};

/**
 * THE ONE DECISION, and every enforcement point calls it rather than re-writing the OR.
 *
 * There are four of them in the lookup route alone (the mirror query, the mirror post-filter, the
 * API post-filter and the profile 403) plus the three write gates, and a union written seven times
 * is a union that will disagree with itself.
 */
export function playerInConfinedScope(confinedCity: string | null, ev: ScopeEvidence): boolean {
  if (!confinedCity) return true; // unconfined accounts are unaffected
  if (ev.playedInScope === true) return true;
  // `abbr` IS the same identifier app_users stores ("WAW"), so the common path needs no name
  // mapping at all. The name is a fallback for a payload that omits abbr, never the primary test.
  const abbr = typeof ev.homeCityAbbr === "string" ? ev.homeCityAbbr.trim() : "";
  if (abbr) return abbr === confinedCity;
  const name = typeof ev.homeCityName === "string" ? ev.homeCityName.trim() : "";
  const want = cityNameFor(confinedCity);
  return !!name && !!want && name === want;
}

/**
 * The write gate for credits, strikes and ban, reading the API's player payload.
 *
 * THE SHAPE CHANGED AND THE THIRD ARGUMENT IS WHY. The payload this receives is
 * GET /admin/players/{id}, which carries preferableCity and NO match history at all, so the
 * played-in branch cannot be answered from it. The caller resolves that against the mirror and
 * passes the answer in. The alternative was making this function async and giving a pure predicate
 * a database dependency, which would have put a network call inside every gate and made the rule
 * untestable offline.
 */
export function playerCityAllowed(
  confinedCity: string | null,
  player: Record<string, unknown>,
  playedInScope = false,
): boolean {
  if (!confinedCity) return true;
  const pc = player.preferableCity as Record<string, unknown> | null | undefined;
  return playerInConfinedScope(confinedCity, {
    homeCityAbbr: pc && typeof pc.abbr === "string" ? pc.abbr : null,
    homeCityName: pc && typeof pc.name === "string" ? pc.name : null,
    playedInScope,
  });
}
