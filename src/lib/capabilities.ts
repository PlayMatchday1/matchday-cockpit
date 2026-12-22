// THE CHECKBOXES ON THE USER ACCESS SCREEN ARE THE ACCESS CONTROL.
//
// If a box is ticked, the thing works. `is_admin` gates exactly one thing — the User access screen
// itself, which is who may grant permissions. Nothing else.
//
// WHY THIS FILE EXISTS. Routes used to require `is_admin` AND a flag. An admin can grant themselves
// any flag, so "admin AND the flag" only ever meant "admin" — which made every checkbox on that
// screen decoration. Measured: of 16 accounts, exactly one non-admin held can_edit_matches, and no
// non-admin has ever landed a match edit. The flag had never granted anything to anyone.
//
// PURE, AND IMPORTED BY BOTH SIDES. useAuth cannot be loaded outside a browser (it builds the
// Supabase client at module scope) and the server auth helpers cannot be loaded inside one. This
// module imports NOTHING, so the route that enforces a capability and the panel that offers it call
// THE SAME FUNCTION — not two implementations kept in step by a test.
//
// THE TWO THINGS THAT ARE NOT PAGE GATES, and survive:
//   * the E2E service account, refused every capability (belt-and-braces over the DB trigger)
//   * city managers, confined to their own city's pages
// Neither is a permission a checkbox can grant, which is exactly why neither is one.

export type CapRow = Record<string, unknown>;

// A capability is a column on app_users. The name maps to the box on the User access screen.
export type Capability =
  // Page access — the broad "can they open this section" flags.
  | "home" | "finance" | "lifecycle" | "growth" | "membership" | "matchops" | "chats" | "tech" | "org"
  // Write grants — each nested under Match Ops on the grid, each off by default.
  | "editMatches" | "managePlayers" | "managePromos" | "editCredits" | "editMemberships" | "sendMessages"
  // The ONE thing is_admin still means: who may grant permissions.
  | "grantAccess";

const COLUMN: Record<Capability, string> = {
  home: "can_access_home", finance: "can_access_finance", lifecycle: "can_access_lifecycle",
  growth: "can_access_growth", membership: "can_access_membership", matchops: "can_access_matchops", chats: "can_access_chats",
  tech: "can_access_tech", org: "can_access_org",
  editMatches: "can_edit_matches", managePlayers: "can_manage_players",
  managePromos: "can_manage_promos", editCredits: "can_edit_credits",
  editMemberships: "can_edit_memberships",
  sendMessages: "can_send_messages",
  grantAccess: "is_admin",
};

// The write grants are exercised INSIDE Match Ops, so they also need the section they live in.
// EDIT CREDITS is deliberately not one of them: adjusting a balance is not a Match Ops power and
// must not arrive as a side effect of a read grant. EDIT MEMBERSHIPS (0195) is excluded for the
// same reason and by the same ruling — re-pricing or ending a live subscription moves money, so it
// stands alone. It is also NOT tied to can_access_membership: that flag opens the membership
// REPORTS, and reading a dashboard must not confer the ability to cancel a paying member.
const NEEDS_MATCHOPS: ReadonlySet<Capability> = new Set<Capability>([
  "editMatches", "managePlayers", "managePromos",
]);

export const LABEL: Record<Capability, string> = {
  home: "Home", finance: "Finance", lifecycle: "Player Lifecycle", growth: "Growth",
  membership: "Membership",
  matchops: "Match Ops", chats: "Chats", tech: "Tech", org: "Org",
  editMatches: "EDIT MATCHES", managePlayers: "MANAGE PLAYERS", managePromos: "MANAGE PROMOS",
  editCredits: "EDIT CREDITS", editMemberships: "EDIT MEMBERSHIPS", sendMessages: "SEND MESSAGES",
  grantAccess: "Admin",
};

// Keyed on EMAIL, not full_name — a machine account must never hold a write, whatever its row says.
import { isConfined, CONFINED_CAPABILITIES, CONFINED_ERROR, type ConfinableRow } from "./cityConfinement";
import { withOpsLead } from "./opsLead";

export const E2E_SERVICE_EMAIL = "clubhouse-e2e@playmatchday.com";

export { CONFINED_ERROR };

export const CITY_MANAGER_CONFINED_ERROR =
  "Not available for your role. City managers have their own city's match pages (Gameday Ops, Master Schedule, Slate Review, Lapsed Spots, Match Promotion), Manager Pay and Reviews.";

/** A city manager is confined to /city/* regardless of which boxes their row carries. */
/** STAFF_APP_KEY in staffAppForward.ts, restated because this module imports nothing it can avoid. */
const STAFF_APP_KEY = "__clubhouseStaffApp";
/** CM_MATCH_KEY in cityManagerMatchAccess.ts: a city manager on a desktop match-management route. */
const CM_MATCH_KEY = "__clubhouseCmMatch";

/** A city manager is confined to /city/* regardless of which boxes their row carries, EXCEPT in the
 *  staff app: a row the server marked as reached through it (staffAppForward.ts) is an ordinary
 *  confined account there, so its ticked boxes work for its own city. */
/* OPS ARE OPEN TO CITY MANAGERS BY DEFAULT (Ryan, 2026-12-10): "city managers should be able to manage
 * everything ops-related for their own city ... Stop locking things by default." A city manager WITH
 * a city is now an ordinary city-confined account everywhere (cityConfinement.ts): the route
 * allowlist, the city boundary and every write's own grant decide, exactly as for Warsaw. This
 * lockout is kept only for a city manager row with NO city at all, which has no boundary to confine
 * it to and so must not fall through to unconfined. The locked areas (Finance, Growth on the
 * desktop, Tech, Manager Pay admin, staff admin) are refused by confinedBlocks and the allowlist. */
export function isCityManagerConfined(row: CapRow | null | undefined): boolean {
  return !!row && row.is_city_manager === true && row.is_admin !== true && !isConfined(row as ConfinableRow)
    && row[STAFF_APP_KEY] !== true && row[CM_MATCH_KEY] !== true;
}

/** A city manager (not an admin) with a city: the account Ryan's 2026-12-10 rule opens ops to. */
export function isCityManagerWithCity(row: CapRow | null | undefined): boolean {
  return !!row && row.is_city_manager === true && row.is_admin !== true && isConfined(row as ConfinableRow);
}

/* THE CITY BOUNDARY, IMPORTED — not a third copy of a predicate. */
function confinedBlocks(row: CapRow | null | undefined, cap: Capability): boolean {
  if (!isConfined(row as ConfinableRow)) return false;
  // A confined account keeps EXACTLY the six pages' capabilities. It must NOT go down the
  // isCityManagerConfined path below, which returns false for everything — that path locks an
  // account out of Match Ops entirely, and these six pages ARE Match Ops.
  /* GROWTH STAYS LOCKED FOR A CITY MANAGER ON THE DESKTOP (Ryan, 2026-12-10: locked are Finance,
   * Growth, Tech, pay and staff admin). The staff app's Growth tab (2026 Daily Matches, their city,
   * read only) was already theirs and is left as it was: the row is marked there. */
  if (cap === "growth" && isCityManagerWithCity(row) && (row as CapRow)[STAFF_APP_KEY] !== true) return true;
  /* PROMO CODES ARE READ ONLY FOR A CITY MANAGER (Ryan, 2026-12-10), whatever MANAGE PROMOS says. */
  if (cap === "managePromos" && isCityManagerWithCity(row)) return true;
  if (CONFINED_CAPABILITIES.has(cap)) return false;
  // Write grants still resolve on their own column. Confinement decides WHERE, not WHAT: it
  // neither grants a write nor revokes one, it scopes the data the write acts on. can_manage_promos
  // stays the only thing standing between this account and a 100%-off code, exactly as today.
  if (NEEDS_MATCHOPS.has(cap)) return false;
  /* SEND MESSAGES, IN THE STAFF APP ONLY (Ryan, 2026-11-06). Player Chats' send route has always
   * read can_send_messages straight off the row for a confined account (crmAuth.ts), while the staff
   * app's match chat asks can(), which refused it here. Inside the staff app the column now decides
   * for a confined account too; every send there is already confined to the match's or thread's
   * city. The desktop's own can("sendMessages") callers are unchanged. */
  if (cap === "sendMessages" && (row as CapRow)[STAFF_APP_KEY] === true) return false;
  /* A CITY MANAGER'S OWN GRANTS DECIDE, ON THE DESKTOP TOO (2026-12-10): Send messages (match chat
   * replies) and Edit credits, each still bounded to their city by the route that uses it. */
  if ((cap === "sendMessages" || cap === "editCredits") && isCityManagerWithCity(row)) return false;
  /* EDIT CREDITS, FOR A CITY MANAGER (Ryan, 2026-12-03: "give credit" is one of the match actions a
   * manager runs). The credits routes have always decided on the column alone (creditsGate) and bound
   * the PLAYER to the account's city (playerCityAllowed), so this changes no server answer for a
   * route; it makes can() agree with them for a city manager in the staff app or on a desktop match
   * route, so the control is offered where the route already allows it. Other confined accounts are
   * unchanged here. */
  if (cap === "editCredits" && (row as CapRow).is_city_manager === true
      && ((row as CapRow)[STAFF_APP_KEY] === true || (row as CapRow)[CM_MATCH_KEY] === true)) return false;
  return true;
}

function isServiceAccount(row: CapRow | null | undefined, email?: string | null): boolean {
  if (!row) return false;
  if (row.is_service_account === true) return true;
  const e = (email ?? (row.email as string | undefined) ?? "").toLowerCase();
  return e === E2E_SERVICE_EMAIL;
}

/**
 * Does this row hold the capability? THE FLAG DECIDES — there is no is_admin term.
 *
 * is_admin is NOT consulted as an extra requirement anywhere, and is only consulted as a
 * SUFFICIENT condition for the page-access flags, which is how it has always behaved: an admin
 * opening a page they hold no box for is not a privilege escalation, it is the tool working. What
 * changed is that the flag alone is now enough for everyone else.
 */
export function can(rawRow: CapRow | null | undefined, cap: Capability, email?: string | null): boolean {
  if (!rawRow) return false;
  // AN OPS LEAD HOLDS EVERY OPS BOX (opsLead.ts). Applied here as well as where rows are loaded, so a
  // route that reads its own fresh row and asks can() gets the same answer.
  const row = withOpsLead(rawRow);
  if (isServiceAccount(row, email)) return false;
  if (isCityManagerConfined(row)) return false;
  // BEFORE the is_admin term below, and before grantAccess — the boundary beats the flag.
  if (confinedBlocks(row, cap)) return false;
  if (cap === "grantAccess") return row.is_admin === true;
  if (NEEDS_MATCHOPS.has(cap) && row.can_access_matchops !== true) return false;
  if (row[COLUMN[cap]] === true) return true;
  // is_admin remains sufficient for PAGE access only — never for a write grant, which must be
  // ticked explicitly even for an admin so the grid says what is true.
  // is_admin is sufficient for page access — but NOT inside a boundary. confinedBlocks() has
  // already returned true for every page outside the six, so this line cannot widen one.
  return !NEEDS_MATCHOPS.has(cap) && cap !== "editCredits" && cap !== "sendMessages"
    && row.is_admin === true;
}

/** The refusal, in the words the person needs — used by the route AND the panel. */
export function denial(row: CapRow | null | undefined, cap: Capability, email?: string | null): string | null {
  if (can(row, cap, email)) return null;
  if (!row) return "Not a cockpit user.";
  if (isServiceAccount(row, email)) return "Service accounts hold no permissions.";
  if (isCityManagerConfined(row)) return CITY_MANAGER_CONFINED_ERROR;
  if (confinedBlocks(row, cap)) return CONFINED_ERROR;
  if (NEEDS_MATCHOPS.has(cap) && row.can_access_matchops !== true) {
    return `${LABEL[cap]} is exercised inside Match Ops — you need Match Ops access as well.`;
  }
  return `${LABEL[cap]} is required. Ask an admin to tick it on the User access screen.`;
}
