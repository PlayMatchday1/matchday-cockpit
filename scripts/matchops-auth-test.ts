// Phase 23 Step 2 Part D — the Match Ops READ gate + the deny-by-default census.
//
// The e2e harness can't simulate a non-admin: server-side auth reads the REAL app_users row, not the
// browser mock. So the gate DECISIONS are proven here as pure functions (every flag shape), and the
// route→gate wiring is proven structurally. Together these give the "no-flags is denied everywhere"
// proof without needing a real Deonna account.
//   NODE_OPTIONS="--conditions=react-server" npx tsx scripts/matchops-auth-test.ts

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { adminGate, deriveMatchOpsFlags, type AppUserRow } from "../src/lib/adminAuth";
import { matchOpsReadGate, E2E_SERVICE_EMAIL } from "../src/lib/matchOpsAuth";
import { canReadPromos } from "../src/lib/promoAccess";
import { can, denial, E2E_SERVICE_EMAIL, CITY_MANAGER_CONFINED_ERROR, type Capability } from "../src/lib/capabilities";
import { cityManagerGate, assertCityScope } from "../src/lib/cityManagerAuth";

const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");

let PASS = 0, FAIL = 0;
const ok = (n: string) => { PASS++; console.log(`  ok  ${n}`); };
const bad = (n: string, d = "") => { FAIL++; console.log(`  XX  ${n} — ${d}`); };
const is = (n: string, got: unknown, want: unknown) => (JSON.stringify(got) === JSON.stringify(want) ? ok(n) : bad(n, `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`));

// ── flag shapes ──
const ADMIN = { id: "u-admin", is_admin: true, can_access_matchops: true, can_edit_matches: true, can_manage_players: true, can_manage_promos: true };
// Deonna's REAL granted set after Part D round 2: Match Ops READ + MANAGE PLAYERS (ban). Nothing else
// — no EDIT MATCHES, no MANAGE PROMOS, not is_admin.
const DEONNA = { id: "u-deonna", is_admin: false, can_access_matchops: true, can_edit_matches: false, can_manage_players: true, can_manage_promos: false };
// Match Ops read and NOTHING else — the shape that must still be refused every write, ban included.
const MATCHOPS_ONLY = { id: "u-ro", is_admin: false, can_access_matchops: true, can_edit_matches: false, can_manage_players: false, can_manage_promos: false };
const NOFLAGS = { id: "u-none" }; // every flag absent → every derived permission false
const E2E = { id: "u-e2e", is_admin: false, can_access_matchops: true, is_service_account: true };
const PROMO_ADMIN = { id: "u-pa", is_admin: true, can_access_matchops: true, can_manage_promos: false };
const DEONNA_EMAIL = "deonna@playmatchday.com";

console.log("adminGate — is_admin only, deny by default:");
is("admin passes", adminGate(ADMIN).ok, true);
is("Deonna (non-admin) is denied 403 'Admin access required'", adminGate(DEONNA), { ok: false, status: 403, error: "Admin access required" });
is("no-flags account is denied", adminGate(NOFLAGS).ok, false);
is("missing row is denied", adminGate(null).ok, false);

console.log("\nmatchOpsReadGate — can_access_matchops, NOT is_admin; deny by default:");
is("Deonna (can_access_matchops, non-admin) READS", matchOpsReadGate(DEONNA, DEONNA_EMAIL).ok, true);
is("an admin (also holds Match Ops) READS", matchOpsReadGate(ADMIN, "admin@playmatchday.com").ok, true);
// an admin must NEVER be locked out of a read even if their row lacks can_access_matchops (no regression)
is("an admin WITHOUT can_access_matchops still READS (is_admin is sufficient)", matchOpsReadGate({ id: "a2", is_admin: true }, "a2@playmatchday.com").ok, true);
// a non-admin with matchops but nothing else still reads; a non-admin with neither is denied
is("a non-admin with NEITHER flag is denied", matchOpsReadGate({ id: "n2", is_admin: false, can_access_matchops: false }, "n2@x.com").ok, false);
is("no-flags account is DENIED (deny by default)", matchOpsReadGate(NOFLAGS, "x@playmatchday.com").ok, false);
is("missing row is denied", matchOpsReadGate(null, "x@x").ok, false);
// the E2E service account, keyed on EMAIL, even though its row carries can_access_matchops
is("E2E service account is BLOCKED by email", matchOpsReadGate(E2E, E2E_SERVICE_EMAIL), { ok: false, status: 403, error: "Service accounts cannot access Match Ops" });
is("E2E constant is the expected email", E2E_SERVICE_EMAIL, "clubhouse-e2e@playmatchday.com");
// and by the is_service_account flag regardless of email (belt-and-suspenders)
is("any is_service_account row is blocked regardless of email", matchOpsReadGate({ ...E2E, id: "svc" }, "someone-else@x.com").ok, false);

console.log("\nWRITE flags stay gated (read open ≠ write open):");
is("a Match-Ops-only account derives NO write flags", deriveMatchOpsFlags(MATCHOPS_ONLY), { canEditMatches: false, canManagePlayers: false, canManagePromos: false, canEditMemberships: false });
is("Deonna derives MANAGE PLAYERS only — never EDIT MATCHES or MANAGE PROMOS", deriveMatchOpsFlags(DEONNA), { canEditMatches: false, canManagePlayers: true, canManagePromos: false, canEditMemberships: false });

/* ── EDIT MEMBERSHIPS IS NOT GATED ON MATCH OPS, AND THAT IS THE RULING (0195) ────────────────
 * The three flags above are `&& matchops` because they are powers exercised inside Match Ops.
 * EDIT MEMBERSHIPS moves money — ending one cancels a live Stripe subscription immediately with no
 * refund — so 0195 gave it EDIT CREDITS' shape: neither implied by can_access_matchops nor
 * cascaded off by it. These two assertions are the pair that proves BOTH directions. */
is("EDIT MEMBERSHIPS does NOT require Match Ops — it is granted on its own",
  deriveMatchOpsFlags({ can_edit_memberships: true }).canEditMemberships, true);
is("  CONTROL: while EDIT MATCHES on the same row still does require it",
  deriveMatchOpsFlags({ can_edit_matches: true }).canEditMatches, false);
is("  and holding Match Ops alone never confers it",
  deriveMatchOpsFlags({ can_access_matchops: true }).canEditMemberships, false);
/* A ROW FROM BEFORE THE MIGRATION HAS NO SUCH COLUMN. adminAuth selects "*", so the field reads
 * undefined and must DENY rather than throw — this is what lets code deploy ahead of a migration. */
is("  a row with no can_edit_memberships column denies rather than throwing",
  deriveMatchOpsFlags({ can_access_matchops: true, can_edit_matches: true }).canEditMemberships, false);
is("an admin WITHOUT manage-promos still cannot write promos", deriveMatchOpsFlags(PROMO_ADMIN).canManagePromos, false);
is("manage-promos requires Match Ops too (flag true but no matchops → false)", deriveMatchOpsFlags({ can_manage_promos: true }).canManagePromos, false);
is("manage-promos true + matchops → true", deriveMatchOpsFlags({ can_manage_promos: true, can_access_matchops: true }).canManagePromos, true);

// ── structural census: route → gate wiring, pinned so a silent move/relax fails the gate ──
console.log("\nCENSUS — route → gate wiring (deny by default, moved one at a time):");
const API = "src/app/api";
const routeFiles: string[] = [];
(function walk(dir: string) { for (const e of readdirSync(dir)) { const p = join(dir, e); if (statSync(p).isDirectory()) walk(p); else if (e === "route.ts") routeFiles.push(p); } })(API);

// READ THE CODE, NOT THE PROSE. These detectors used to grep the raw file, so a route that merely
// NAMED a gate in a comment was counted as using it — which is a false positive in the one direction
// that matters: it inflates the census and makes a real addition indistinguishable from a mention.
// (It fired the moment a route explained, in its header, why is_admin short-circuits the
// can_access_* flags.) Comments are stripped first; string literals are left alone, since a gate
// name in a literal is worth a second look.
const code = (f: string) => readFileSync(f, "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")   // block comments
  .replace(/^\s*\/\/.*$/gm, "");      // line comments
const importsMatchOpsRead = routeFiles.filter((f) => code(f).includes("authenticateMatchOpsRead"));
const importsCredits = routeFiles.filter((f) => readFileSync(f, "utf8").includes("authenticateCredits"));
/* THE ADMIN GATES: authenticateAdmin, and authenticateOpsAdmin (2026-12-22, opsLead.ts), which is the
 * same gate with one more way in: an Ops lead, on the routes behind a Match Ops page. The census below
 * still lists every route on either; the Ops ones are named separately, right after it. */
const importsAdmin = routeFiles.filter((f) => /authenticate(Ops)?Admin\b/.test(code(f)));
const importsOpsAdmin = routeFiles.filter((f) => /authenticateOpsAdmin\b/.test(code(f)));
const rel = (p: string) => p.replace("src/app/api/", "");

// EXACTLY the intended routes are on the read gate — no more (a further move must edit this test).
// Round 1 moved 3; round 2 moved 9 more (6 reads + the 3 dual-gate routes whose GET moved and whose
// write stayed) — the ban route is on the read gate too, but with a MANAGE PLAYERS check on top.
is("authenticateMatchOpsRead is imported by EXACTLY the 24 intended routes", importsMatchOpsRead.map(rel).sort(), [
  /* 0195 — THE THREE MEMBERSHIP WRITES. On this gate, like the strikes and ban routes, because a
   * confined operator must be refused against the SERVER's copy of the player rather than merely
   * finding the control missing from a page — and this gate is what hands the route its scope.
   * The authority on top is EDIT MEMBERSHIPS, checked before any MatchDay call and again at the
   * apiWrite chokepoint with requires:"memberships". */
  "matchday/[env]/memberships/[subscriptionId]/end/route.ts",
  "matchday/[env]/memberships/[subscriptionId]/price/route.ts",
  "matchday/[env]/memberships/add/route.ts",
  /* MEMBERS PAGE (2026-11-13) — three more membership writes on the same gate, for the same reason:
   * the gate hands the route its confinement scope. The comment save adds EDIT MEMBERSHIPS; the city
   * member price and strike fine add is_admin (read fresh per request) and refuse a confined account,
   * and apiWrite re-checks with requires:"memberships" / "admin". */
  "matchday/[env]/memberships/[subscriptionId]/comment/route.ts",
  "matchday/[env]/memberships/city/[cityAbbr]/price/route.ts",
  "matchday/[env]/memberships/city/[cityAbbr]/strike-fine/route.ts",
  /* 0266 — Player Lookup's Former staff switch. Clubhouse data only (player_former_staff), no MatchDay call. GET is
   * a Match Ops read; POST adds MANAGE PLAYERS on top, the ban route's authority, read fresh per request. */
  "lookup/former-staff/route.ts",
  // Phase 30 — the Registered Players table under Player Lookup. A pure READ of the mdapi mirror
  // (mdapi_users + mdapi_match_players), so can_access_matchops gates the whole route with no
  // write flag on top. It is on this gate rather than the admin one BECAUSE a confined account
  // must reach it: the city boundary scopes the rows, and the gate is what hands the route its
  // scope. Adding it here is the explicit edit this census exists to force.
  "players/registered/route.ts",
  // Phase 31 — Player Finder, the parameterised list that REPLACED the Registered Players table on
  // the same page. Same gate for the same reason: a confined account must reach it, and this gate
  // is what hands the route its scope. It reads the 0133/0134 views (player_finder_rows,
  // player_finder_occupancy) rather than the base tables, but the auth surface is identical.
  "players/finder/route.ts",
  // Phase 26 — Slate Review notes. Clubhouse's OWN table (slate_notes), not a MatchDay call:
  // can_access_matchops gates read AND write here, which is why the whole route is on this gate
  // with no write flag on top. Deliberately NOT recordWrite'd — change_log is for API writes.
  "slate-notes/route.ts",
  /* THE VENUE READ. GET is matchops so a city manager can SEE whether a field has a cost mapping;
     POST and PATCH on the same file are authenticateCapability(req, "finance") and are refused for
     them. Visible, not editable — the split Ryan approved. */
  "venues/route.ts",
  /* THE CITY DIRECTORY (2026-11-03). GET only: MatchDay's GET /cities + /admin/fields shaped by
     cityDirectory.ts, for Field Ops' Add venue city choices. City names and field counts, nothing
     about a person, no write. */
  "city-directory/route.ts",
  /* FIELD SCHEDULE FILES (2026-12-09, migration 0281). Field Ops' Schedule card: sign an upload to
     the private field-schedules bucket, record it, open it through a 5-minute signed URL, soft
     remove it. Clubhouse's own table and bucket, service role after this gate; every upload,
     replace and remove goes into change_log. Same gate as the Field Ops page it serves. */
  "field-ops/schedule-files/route.ts",
  /* FIELD OPS BOARD AND WRITES (2026-12-10, migration 0282). The whole Field Ops page now reads
     through board (service role, no money columns, a confined account's own city only, a city
     manager included) and changes through write (owner, No document, schedule end, the field
     record, add, remove), each scoped to the venue's city and written to change_log. */
  "field-ops/board/route.ts",
  "field-ops/write/route.ts",
  /* APPLICATIONS — Clubhouse's OWN tables (web_submissions, web_contacts), not a MatchDay call.
   * On this gate because it carries REAL NAMES, EMAILS AND PHONES for 158 people who filled in a
   * form on playmatchday.com, so it needs the same identity check player data does. A confined
   * city manager is REFUSED another city here on the row from the database — assertScope, never a
   * hidden chip — and a person whose city cannot be resolved is not shown to them at all. */
  "applications/route.ts",
  /* …and its ONE write: status / owner / notes on a contact. Deliberately NOT recordWrite'd —
   * change_log is the audit of writes that reach the MatchDay API, and burying outreach churn in
   * it would hide the writes that actually reach players. Confinement is re-checked against the
   * database on the write rather than trusted from the client's screen. */
  "applications/contact/route.ts",
  /* FIELDS — Clubhouse's field admin. On the READ gate so anyone with Match Ops can open the page
   * and see the venue-mapping gap; the WRITES sit behind EDIT MATCHES at apiWrite, which is the
   * chokepoint a route cannot forget. Not admin-only: a city manager who spots a wrong abbreviation
   * on their own field should be able to fix it, and a page nobody can open is a page that stays
   * wrong. DELETE additionally needs the caller's own EDIT MATCHES (since 2026-11-12) and refuses any
   * field that has ever hosted a match — a guard the API itself does not have. */
  "fields/route.ts",
  /* …and the cancellation numbers, on the same gate. change_log records THAT a number changed and
   * on which field, never the number: a phone number is player-adjacent PII and change_log has
   * wider access than this endpoint does. */
  "fields/phones/route.ts",
  // FIELD PHOTOS. The upload (POST /files + a presigned S3 PUT) and the gallery delete. Same gate
  // as the rest of the fields surface: a field's photos are what a player sees before they pay.
  "fields/photos/route.ts",
  // FIELD ADDRESS SEARCH (2026-12-08). GET only: one OpenStreetMap (Nominatim) lookup per search for
  // the field form's Address box. No MatchDay call, no write, nothing about a person. Same gate as the
  // form it serves. Refused to a confined account (confined-routes-test KNOWN_REFUSED): US-only.
  "fields/geocode/route.ts",
  // LAPSED-MEMBER SPOTS — a read-only list of free future spots and their holders' membership
  // state. Same Match Ops gate as the rest: it names players and the matches they are on.
  "lapsed-spots/route.ts",
  // Last Week by City (Slate Review since 2026-12-14): the report read and the Notes write, both scoped to the session's city in the route.
  "last-week-by-city/notes/route.ts",
  "last-week-by-city/route.ts",
  // Phase 26 — Manager Check-In. Marks/result are Clubhouse-only (no proven MatchDay write for
  // userStatus); the MOVE is a live MatchDay write and carries its own EDIT MATCHES check inside
  // the route, which is why the whole route sits on the read gate.
  /* MATCH MANAGERS — the roster under Player Finder. On this gate for the same reason the finder
   * above it is: a confined account must reach the page, and this gate is what hands the route its
   * scope. It is a READ of the MatchDay API's /city-managers plus our own mdapi_matches mirror, and
   * it carries real names and phones, so it needs the same identity check the player data does.
   * The route has no write half — the API exposes no add and no remove. */
  "match-managers/route.ts",
  // Match Promotion's and Slate Review's cancel history, per slot, cut to a one-city account's city (2027-01-02).
  "matchops/cancel-history/route.ts", "matchops/checkin/[matchId]/route.ts",
  // round 1
  "lookup/[env]/route.ts", "matchday/[env]/gameday/route.ts", "promos/list/route.ts",
  // round 2 — reads moved whole
  "lookup/[env]/payments/route.ts", "promos/detail/[id]/route.ts", "promos/fields/route.ts",
  "promos/matches/route.ts", "promos/check/route.ts",
  // round 2 — the one WRITE moved, onto its own flag
  "lookup/[env]/ban/route.ts",
  // App activity (0257): Match Ops read, then VIEW ACTIVITY re-read fresh, confined accounts refused.
  "lookup/[env]/activity/route.ts",
  // Membership history (2026-11-07): READ ONLY, our own tables (mdapi_subscriptions,
  // stripe_member_invoices, fin_txn), no MatchDay or Stripe call. The Membership card's permission:
  // Match Ops read, and a confined account only for a player in its city (the profile route's union).
  "lookup/[env]/membership-history/route.ts",
  // Removing a strike. The same shape as the ban write and deliberately on the same authority:
  // Match Ops read gate, an explicit MANAGE PLAYERS check before any outbound call, and
  // requires:"manage" at the write chokepoint. A penalty on a player, like suspend / expel / lift.
  "matchday/[env]/strikes/[strikeLogId]/route.ts",
  // round 2 — dual-gate: GET on the read gate, the write still authenticateAdmin + EDIT MATCHES
  "matchday/[env]/matches/[id]/route.ts", "matchday/[env]/roster/[matchId]/route.ts",
  "matchday/[env]/matches/[id]/cancel/route.ts",
  // WHO IS ON A MATCH'S WAITLIST (2026-12-30), for the match panel. GET only: the roster's read gate, then
  // assertMatchInScope on the id, so a confined account gets its own city's matches only.
  "matchday/[env]/waitlist/[matchId]/route.ts",
  // MATCHES CUT SHORT (2026-11-02). Clubhouse-only data (match_cut_short), no MatchDay call. Read on
  // the gate; the writes need admin or EDIT MATCHES, and assertMatchInScope bounds a confined account.
  // It also takes the city-manager tier (the census below), scoped to the manager's city.
  "matchday/[env]/cut-short/route.ts",
  // The match categories the API accepts (2026-12-20), for both category pickers. READ-ONLY: the API's
  // public description, no player or city data, so nothing to confine.
  "matchday/[env]/categories/route.ts",
  // A blank match on a field, for the editor (2026-10-28). READ-ONLY: the write is matches/create,
  // which stays on EDIT MATCHES. Confinement is applied to the fieldId inside the route.
  "matchday/[env]/matches/template/route.ts",
  // SPOTS TO MAKE NOW (2026-12-26): one match's players-needed reading. GET on the read gate, bounded by
  // assertMatchInScope; the PUT (players-needed-now) is on the editMatches capability, as the fakes route is.
  "matchday/[env]/matches/[id]/players-needed/route.ts",
].sort());
// ITEMISED: this asserted that exactly THREE routes still carried both gates — a read on Match Ops
// and a write on is_admin. The dual gate is gone entirely: a write now reads the capability its
// checkbox grants, so NO route holds both.
is("no route carries both a Match Ops read gate and an is_admin write gate any more",
  importsMatchOpsRead.filter((f) => /authenticateAdmin\b/.test(readFileSync(f, "utf8"))).map(rel).sort(), []);
// ── EDIT CREDITS (Phase 27) — the money route, and the ONE route on a gate of its own ──────────
// It is registered here so it can never drift onto a shared gate: the whole point of the grant is
// that nobody acquires the ability to move money as a side effect of Match Ops.
console.log("\nEDIT CREDITS — its own gate, deliberately outside Match Ops:");
/* TWO NOW, AND THE SECOND IS REGISTERED HERE ON PURPOSE. credit-all runs the same adjustment the
 * per-player route runs, once per player on one match — the manager-no-show case Ryan asked for. It
 * holds the SAME gate rather than a gentler one: a whole-roster payout is not a lesser act than a
 * single one. The list stays EXACT so a third route cannot arrive unnoticed. */
is("exactly TWO routes are on the credits gate", importsCredits.map(rel).sort(), [
  "matchday/[env]/matches/[id]/credit-all/route.ts",
  "matchday/[env]/players/[playerId]/credits/route.ts",
]);
{
  const f = importsCredits[0];
  const src = f ? readFileSync(f, "utf8") : "";
  is("the credits route exists", !!f, true);
  is("...and does NOT use authenticateAdmin (an admin is not automatically allowed to move money)", /authenticateAdmin\b/.test(src), false);
  is("...and does NOT use authenticateMatchOpsRead (Match Ops does not include it)", /authenticateMatchOpsRead\b/.test(src), false);
  is("BOTH its GET and its POST are gated", (src.match(/authenticateCredits\(req\)/g) ?? []).length, 2);
  is("...the write names the credits authority at the apiWrite chokepoint", /"credits"\s*\)/.test(src), true);
  is("...it re-reads the balance and race-checks before writing", /raceCheck\(/.test(src), true);
  is("...it goes through recordWrite (never a bare apiWrite)", /recordWrite\(/.test(src), true);
  is("...it logs the REASON", /field: "Reason"/.test(src), true);
  is("...and never reads a name, phone or email onto the log", /phone|email(?!:? auth\.email|Email)/i.test(src.slice(src.indexOf("const changes"), src.indexOf("supabaseLogStore"))), false);
}
// PATH EDIT 2026-10-31. The block above reads importsCredits[0], which is credit-all, so it has never
// covered the single-player route. That route's write moved to src/lib/creditWrite.ts: the same write
// assertions, pointed at it, and the gate on the route itself.
{
  const route = code("src/app/api/matchday/[env]/players/[playerId]/credits/route.ts");
  const src = code("src/lib/creditWrite.ts");
  is("BOTH its GET and its POST are gated", (route.match(/authenticateCredits\(req\)/g) ?? []).length, 2);
  is("...the write names the credits authority at the apiWrite chokepoint", /"credits"\s*\)/.test(src), true);
  is("...it re-reads the balance and race-checks before writing", /raceCheck\(/.test(src), true);
  is("...it goes through recordWrite (never a bare apiWrite)", /recordWrite\(/.test(src), true);
  is("...it logs the REASON", /field: "Reason"/.test(src), true);
}
// no OTHER route may reference the credits flag — a second money surface must be a deliberate edit here
// A SECOND MONEY SURFACE MUST BE A DELIBERATE EDIT HERE — and this is one, acknowledged rather
// than filtered away. admin/users/permissions does NOT consume can_edit_credits to authorise a
// credit write; it is the route that GRANTS it, so the flag appears in its allowlist and its
// labels. Granting the right to move money is worth the same deliberate edit as spending it.
is("no other route reads can_edit_credits directly",
  routeFiles.filter((f) => /can_edit_credits/.test(code(f))).map(rel).sort(),
  ["admin/users/permissions/route.ts"]);

// the remaining is_admin surface: 28 − 6 routes that moved WHOLE = 22 (the 3 dual-gate ones still
// count), + 1 for Phase 29's /admin/users/city-manager (granting the tier is an ADMIN act — the
// tier itself is not admin-gated, the act of handing it out is) = 23.
// +1 Phase 29 city-manager grant, +2 Phase 30 (auth-status, resend-invite), +1 Phase 31
// (promos/uses — admin AND can_manage_promos, because it returns player contact details) = 26.
// +2 Phase 18d — promos/edit/[id] and promos/delete/[id] (the latter serves DELETE *and* the
// PATCH restore). Both are production WRITES on a promo, so they sit with create on
// authenticateAdmin + MANAGE PROMOS, not on the Match Ops read gate the promo READS use = 28.
// +1 Phase 31b — admin/users/delete. Deleting an account is an ADMIN act, and it moved server-side
// precisely because the browser could not do it: RLS on app_users grants SELECT only, so the old
// client-side DELETE matched zero rows and returned 204 with error null. THIS COUNT IS THE CENSUS
// CATCHING A NEW SURFACE, which is what it is for — the route appears here BECAUSE it calls
// authenticateAdmin, and its gate is asserted for real below (a non-admin gets 403, not merely a
// listing) = 29.
// +1 Phase 31d — sync/app-store-monthly. The Apple monthly archive: admin OR the cron secret, and
// nothing unauthenticated. Its own route rather than a step inside app-store-installs, because that
// step has been starved at +288s against a 300s ceiling and an archive that silently does not run
// is the failure this area keeps producing = 31.
// ITEMISED: was 31, then 6 — is_admin gated ONE thing, the User access screen, which is who may
// grant permissions; every other route reads the flag its checkbox grants.
// +2 admin/fields (read) and admin/fields/assign (write) — the field-ID → venue mapping admin.
// is_admin because the read builds its list from EVERY match and EVERY paid registration in the
// estate, and because the mapping the write edits is what Finance keys cost and revenue
// attribution off. There is no narrower flag that means "may re-attribute money", and inventing
// one to avoid growing this list would be the permission equivalent of a comment.
// THE CENSUS CAUGHT BOTH, one at a time, which is exactly what it is for.
is("authenticateAdmin guards the User access screen and the Fields mapping admin", importsAdmin.map(rel).sort(),
   ["admin/fields/route.ts", "admin/fields/assign/route.ts",
    // The exclude toggle — one boolean on fin_venue_fields, decided by the same right as the
    // assignment it sits beside: both decide whether a field's money counts toward a venue.
    "admin/fields/exclude/route.ts",
    // +1 admin/stripe-sub-ends (2026-10-14) — the READ-ONLY probes gating the Stripe end-date
    // backfill. is_admin because they read production MatchDay player records and Stripe customers
    // by email; no narrower flag means "may read Stripe customers". GET only; nothing is written.
    "admin/stripe-sub-ends/route.ts",
    // +1 admin/mdapi-gate-probe (2026-11-18) — times the MatchDay gate's slot round trip from a
    // production function. is_admin because it takes slots in the gate every staff screen shares;
    // it sends nothing to MatchDay and reads no player data.
    "admin/mdapi-gate-probe/route.ts",
    // +1 admin/staff-credits (2026-10-21) — Credits given by staff, READ-ONLY. is_admin because
    // Ryan made it admins only: it names which staff member gave which player money, and why.
    "admin/staff-credits/route.ts",
    // +1 admin/credits (2026-11-10) — Finance › Credits, the monthly player credits report, READ-ONLY.
    // is_admin because it absorbed Staff Credits, which Ryan made admins only, and carries its figures.
    "admin/credits/route.ts",
    // +1 admin/credits/rebuild (2026-11-10) — overwrite one stored month of the credits report with a fresh rebuild,
    // logged to change_log. is_admin because the report it rewrites is admins only.
    "admin/credits/rebuild/route.ts",
    // +4 admin/disputes (2026-11-18) — Match Ops › Disputes: the Stripe dispute list, its badge count, one dispute's
    // evidence (carries the saved IP and device) and the Copy evidence log. Admins only, Ryan's call for now.
    "admin/disputes/route.ts",
    "admin/disputes/count/route.ts",
    "admin/disputes/[id]/route.ts",
    "admin/disputes/[id]/copy/route.ts",
    // +6 admin/disputes (2026-12-16) — the evidence packet: the plan and PDF download, one generated record page,
    // the staff files on a dispute, the Stage in Stripe draft write (submit false), the Stripe read-back, and the
    // app screen library. Admins only, like the rest of the page.
    "admin/disputes/[id]/packet/route.ts",
    "admin/disputes/[id]/record/route.ts",
    "admin/disputes/[id]/files/route.ts",
    "admin/disputes/[id]/override/route.ts", // +1 (2026-12-17): Fight anyway, a staff decision in change_log. Admins only.
    "admin/disputes/[id]/stage/route.ts",
    "admin/disputes/[id]/stripe/route.ts",
    "admin/disputes/screens/route.ts",
    // +1 admin/disputes/[id]/claim (2026-12-16) — "Cardholder says they cancelled on", kept by us. Admins only.
    "admin/disputes/[id]/claim/route.ts",
    // +1 admin/disputes/[id]/withdraw (2026-12-16) — "Withdraw draft" clears our staged evidence in Stripe. Admins only.
    "admin/disputes/[id]/withdraw/route.ts",
    "admin/users/all-tabs-preset/route.ts", "admin/users/auth-status/route.ts", "admin/users/city-manager-preset/route.ts", "admin/users/city-manager/route.ts", "admin/users/delete/route.ts", "admin/users/list/route.ts",
    "admin/users/match-permissions/route.ts", "admin/users/permissions/route.ts",
    "admin/users/resend-invite/route.ts",
    // +1 admin/users/phone (2026-10-29) — a staff member's mobile number for staff app sign-in by
    // text code. is_admin, like every other User access write.
    "admin/users/phone/route.ts",
    // +1 admin/push-switches (2026-10-30) — the staff app push kill switch per event. is_admin
    // because Ryan made it admin-only: it stops a notification type for every staff member at once.
    "admin/push-switches/route.ts",
    // +1 admin/release-193/[env]/cities (2026-12-13) — the app 1.93 page: Keep today's payments per city
    // (PUT /admin/cities/:id { useHolds }) and the stamp, logged to change_log; the per-city 1.93 switch
    // (holdRulesEnabled) came off it 2026-12-24, the backend no longer reads it.
    // is_admin because the backend makes it admins only and it changes how a whole city is charged.
    "admin/release-193/[env]/cities/route.ts",
    // +1 city-check-ins/[id] — DELETE one city manager check-in. is_admin because the card's
    // control is gated on is_admin, and the file this was copied from (/api/inventory/[id]) gates
    // on the matchops CAPABILITY while its own header claims authenticateAdmin. Copying that would
    // have made the visible gate a courtesy: matchops is held by non-admin operators, any of whom
    // could have deleted another city's check-in through the API with the button hidden from them.
    "city-check-ins/[id]/route.ts",
    // +1 admin/finance/cancel-charge (2026-12-07): Field Costs' per-match "Field didn't charge this
    // one" one-off. is_admin, like every other Field Costs write.
    "admin/finance/cancel-charge/route.ts"].sort());
/* THE FIRST authenticateAdmin ROUTE OUTSIDE admin/, AND IT IS NAMED RATHER THAN WAIVED. The
 * original assertion was "every one of those is under admin/". That was true until this route, and
 * the property is worth keeping teeth on: it is what lets a reader assume an admin-only route is
 * visible as one in the tree. So the exception is an explicit SET, not a relaxed predicate — a
 * SECOND route appearing outside admin/ still fails this, which is the whole point of a census.
 *
 * Nothing security-critical keys on the prefix: confinement is an ALLOWLIST
 * (isConfinedRouteAllowed), so a path absent from it is refused whatever it is called. The
 * adminAuth.ts comment about "/api/admin/*" is an observation, not a rule anything enforces. */
is("  …of those, the Ops admin gate (an admin or an Ops lead) is on Disputes and the check-in delete, and nothing else",
   importsOpsAdmin.map(rel).sort(),
   importsAdmin.map(rel).filter((f) => f.startsWith("admin/disputes/") || f === "city-check-ins/[id]/route.ts").sort());
is("  …and no Ops-gated route also calls the plain admin gate", importsOpsAdmin.filter((f) => /authenticateAdmin\b/.test(code(f))).map(rel), []);
const ADMIN_OUTSIDE_ADMIN_DIR = ["city-check-ins/[id]/route.ts"];
is("  …and every one of those is under admin/, bar the one named exception",
   importsAdmin.map(rel).filter((f) => !f.startsWith("admin/")).sort(), ADMIN_OUTSIDE_ADMIN_DIR.sort());

// Phase 18d — every promo WRITE is gated on MANAGE PROMOS, and the check is in the route (not
// only on the button). A route that forgot it would 200 for any admin.
for (const f of ["promos/create/route.ts", "promos/edit/[id]/route.ts", "promos/delete/[id]/route.ts"]) {
  // PATH EDIT 2026-10-31: the create route's write moved to src/lib/promoWrite.ts. Comments stripped so a
  // mention in prose can't satisfy the two assertions below it.
  const src = code(`src/app/api/${f}`) + (f.startsWith("promos/create") ? code("src/lib/promoWrite.ts") : "");
  is(`${f} checks canManagePromos in the ROUTE`, /canManagePromos/.test(src), true);
  is(`${f} passes requires:"promos" to apiWrite (the unbypassable chokepoint)`, /"promos"/.test(src), true);
  is(`${f} records the write into change_log`, /recordWrite/.test(src), true);
}
// The restore verb is PATCH — confirmed from the Retool prod export (restoreDeletedPromocode).
// Pinned because it was briefed as POST: wiring POST would 404 on a path that looks correct.
is("restore is wired as PATCH /admin/promocodes/{id}/restore, not POST",
  /const method[^\n]*"DELETE" : "PATCH"/.test(readFileSync("src/app/api/promos/delete/[id]/route.ts", "utf8"))
  && /promocodes\/\$\{id\}\/restore/.test(readFileSync("src/app/api/promos/delete/[id]/route.ts", "utf8")), true);
// A retried delete must be IMPOSSIBLE, not merely harmless: the route re-reads deletedAt and
// refuses a no-op before any outbound request.
is("delete refuses an already-deleted code before sending anything",
  /already deleted[\s\S]{0,120}noop: true/.test(readFileSync("src/app/api/promos/delete/[id]/route.ts", "utf8")), true);
is("the promo USES route is gated on MANAGE PROMOS, not the Match Ops read gate the other promo reads use",
  /canManagePromos/.test(readFileSync("src/app/api/promos/uses/[id]/route.ts", "utf8"))
  && !/authenticateMatchOpsRead/.test(readFileSync("src/app/api/promos/uses/[id]/route.ts", "utf8")), true);
is("...and the admin-user routes are exactly these five",
  importsAdmin.map(rel).filter((f) => /admin\/users\//.test(f)).sort(),
  // NOT invite/ — that one is gated on isProvisioningOwner (stricter than admin), deliberately.
  ["admin/users/all-tabs-preset/route.ts", "admin/users/auth-status/route.ts", "admin/users/city-manager-preset/route.ts", "admin/users/city-manager/route.ts", "admin/users/delete/route.ts", "admin/users/list/route.ts",
   "admin/users/match-permissions/route.ts", "admin/users/permissions/route.ts",
   "admin/users/resend-invite/route.ts", "admin/users/phone/route.ts"].sort());

// LISTED IS NOT GATED. Appearing in the census only proves the file mentions authenticateAdmin;
// it does not prove the gate runs BEFORE anything happens. Pin that the delete route checks auth
// as its first act and refuses before it reads a body or touches a store — the live 401/403 is
// asserted in scripts/e2e/verify-user-delete.mjs and verify-city-confinement.mjs.
{
  const src = readFileSync("src/app/api/admin/users/delete/route.ts", "utf8");
  const gateAt = src.indexOf("await authenticateAdmin(req)");
  is("the delete route's FIRST act is the admin gate", gateAt > -1 && gateAt < src.indexOf("req.json()"), true);
  is("...and it returns immediately when the gate refuses", /if \(!auth\.ok\) return Response\.json/.test(src), true);
  is("...it uses the gate's service-role client, not a browser one", /auth\.supabase/.test(src), true);
  is("...deleting your own account is refused", /cannot delete your own account/i.test(src), true);
  is("...and the Supabase Auth identity goes too — a delete that leaves it is not a delete",
    /auth\.admin\.deleteUser\(/.test(src), true);
}

// THE PERMISSIONS ROUTE — listed is not gated, same as the delete. The live 401/403 is asserted in
// verify-user-permissions.mjs; these pin the properties a text search CAN establish.
{
  const src = readFileSync("src/app/api/admin/users/permissions/route.ts", "utf8");
  const gateAt = src.indexOf("await authenticateAdmin(req)");
  is("the permissions route's FIRST act is the admin gate", gateAt > -1 && gateAt < src.indexOf("req.json()"), true);
  is("...it uses the gate's service-role client", /auth\.supabase/.test(src), true);
  // `key` becomes a column name in an UPDATE. An allowlist is the difference between a permission
  // toggle and an arbitrary write to app_users.
  is("...the settable columns are an ALLOWLIST, not whatever the request names",
    /BOOLEAN_KEYS = \[/.test(src) && /is not a permission this route may set/.test(src), true);
  is("...is_service_account is NOT settable through it", !/["']is_service_account["']/.test(src.slice(src.indexOf("BOOLEAN_KEYS"), src.indexOf("] as const"))), true);
  is("...removing your own admin is refused", /cannot remove your own admin/i.test(src), true);
  // The verdict must come from a re-read; `error: null` on zero rows is what hid this bug.
  is("...the UPDATE reads back with .select() and treats zero rows as a failure",
    /\.select\("id"\)/.test(src) && /matched no rows/.test(src), true);
  is("...and migration 0124's exclusivity surfaces as a stated 409",
    /mapAppUsersConstraint/.test(src) && /status: 409/.test(src), true);
}

// the five Deonna must STILL be refused stay is_admin-gated (authenticateAdmin, or authenticateCrm + an is_admin check)
// Comments are not gates — two of these routes still DESCRIBED the old is_admin gate after moving.
const requiresAdmin = (f: string) => { const s = stripComments(readFileSync(f, "utf8")); return /authenticateAdmin\b/.test(s) || (/authenticateCrm\b/.test(s) && /auth\.isAdmin/.test(s)); };
for (const [name, f] of [
  ["change log", "src/app/api/changelog/route.ts"],
  ["veo codes", "src/app/api/veo/codes/route.ts"],
  ["manager pay (year report)", "src/app/api/manager-pay/manager-year/route.ts"],
  ["sms-log", "src/app/api/sms-log/route.ts"],
  ["canned responses", "src/app/api/crm/canned-responses/route.ts"],
] as const) {
  // ITEMISED: was "still requires is_admin (Deonna stays 403 there)". The Change Log reads the
  // Tech flag now — the box that names it — so a Tech holder can open it without being an admin.
  is(`${name} gates on a capability, not is_admin`, !requiresAdmin(f), true);
}

// promos WRITE is untouched: still authenticateAdmin + canManagePromos (read opened, write did not)
// ITEMISED: was "still authenticateAdmin + MANAGE PROMOS". The is_admin half is gone; the grant
// its checkbox names is now sufficient, which is the whole point of the change.
{ const s = readFileSync("src/app/api/promos/create/route.ts", "utf8");
  is("promos/create gates on MANAGE PROMOS alone", /authenticateCapability\(req, "managePromos"\)/.test(s) && !/authenticateAdmin\b/.test(s), true); }
// the promos READS no longer require MANAGE PROMOS (round 1 opened list; round 2 opened the other four)
for (const r of ["list", "detail/[id]", "fields", "matches", "check"]) {
  const s = readFileSync(`src/app/api/promos/${r}/route.ts`, "utf8");
  is(`promos/${r} read no longer gates on canManagePromos`, /canManagePromos/.test(s), false);
}

// ── /api/veo/* — CLOSING A CENSUS BLIND SPOT ──
// The census pinned the match-ops read gate exactly and counted the admin gate, but it never
// enumerated the veo routes. Adding a GET to /api/veo/intent therefore changed an auth surface
// without the gate noticing — a census with a hole is worse than a known gap, so the veo surface
// is now pinned by name. Each entry states the gate it sits behind; changing one must edit this.
{
  const veoDir = "src/app/api/veo";
  const veoRoutes: string[] = [];
  (function walk(d: string) { for (const e of readdirSync(d)) { const q = join(d, e); if (statSync(q).isDirectory()) walk(q); else if (e === "route.ts") veoRoutes.push(q); } })(veoDir);
  const gateOf = (f: string) => {
    // Comments are not gates: veo/codes still DESCRIBES the old is_admin gate in its header.
    const src = stripComments(readFileSync(f, "utf8"));
    if (/authenticateAdmin\b/.test(src)) return "admin";
    if (/authenticateCrm\b/.test(src)) return "crm";
    if (/authenticateCapability/.test(src)) return "capability";
    if (/VEO_INBOUND_SECRET/.test(src)) return "shared-secret";
    if (/CRON_SECRET/.test(src)) return "cron-secret"; // ADDED 2026-12-30 with veo/lookup, the first scheduled veo route
    return "NONE";
  };
  // sorted: the walk order is directory order, which is not a fact worth asserting
  const map = Object.fromEntries(veoRoutes.map((f) => [f.replace("src/app/api/", ""), gateOf(f)] as const).sort((a, b) => a[0].localeCompare(b[0])));
  is("every /api/veo route is pinned to a named gate (a NONE here is an unauthenticated route)", map, {
    "veo/[id]/flag/route.ts": "crm",         // confirm an inferred placement — one boolean, cannot post
    "veo/[id]/route.ts": "crm",              // resolve a queued review item
    /* ADDED 2026-12-30. The Veo films tab of Automated posts: switches, cameras, last films. Each also
     * refuses anyone who is not an admin or an Ops lead, and none is on the city-confined allowlist. */
    "veo/automation/cameras/[id]/route.ts": "capability",
    "veo/automation/route.ts": "capability",
    "veo/automation/shadow/route.ts": "capability",
    "veo/cameras/route.ts": "crm",
    "veo/codes/[id]/route.ts": "capability",  // ITEMISED: was "admin" — now Match Ops
    "veo/codes/route.ts": "capability",       // ITEMISED: was "admin" — now Match Ops
    /* ADDED 2026-09-05. The Daily Ops day view: one day of camera matches and their films. Same
     * gate and the same session-resolved city scope as /api/veo — a confined account reads its own
     * city's day, filtered in SQL, and the route takes no city parameter to override it. */
    "veo/day/route.ts": "crm",
    "veo/inbound/route.ts": "shared-secret", // machine-to-machine from the Gmail forwarder, no session
    "veo/intent/route.ts": "crm",
    /* ADDED 2026-10-28. Month view's live counts: re-pulls today onward into the mirror only when
     * it is over 5 minutes old. Same gate as /api/veo/range, the read it refreshes. */
    "veo/live-counts/route.ts": "crm",
    /* ADDED 2026-12-30. The Veo lookup retry job, every 10 minutes. No session: the cron secret on both verbs. */
    "veo/lookup/route.ts": "cron-secret",
    /* ADDED 2026-09-01. Re-pulls one week of matches from MatchDay into the mirror for Master
     * Schedule's Refresh. It writes the MIRROR, never MatchDay, so it is gated as a Match Ops
     * action (capability "matchops") rather than as a match write. */
    /* ADDED 2026-09-01. The Month view's data: a date RANGE instead of a Monday-anchored week.
     * Same gate and same session-resolved city scope as /api/veo — it is the same read. */
    "veo/range/route.ts": "crm",
    /* ADDED 2026-09-06. "Recently uploaded" — the same recordings ordered by ARRIVAL rather than by
     * match day. Same gate; the city scope is resolved through the recording's match or its code,
     * because veo_recordings carries no city of its own. */
    "veo/recent/route.ts": "crm",
  // The drift count between intent and the camera emoji. crm-gated, and deliberately OUTSIDE the
  // confined allowlist — see KNOWN_REFUSED in confined-routes-test.ts.
  "veo/reconcile/route.ts": "crm",
    "veo/resync/route.ts": "capability",            // GET (read one match's intent) + POST (toggle it)
    "veo/route.ts": "crm",
  // The recurring camera rule. Same gate, same deliberate refusal for a confined account.
  "veo/slot-intent/route.ts": "crm",
    /* ADDED 2026-09-05. Reads one recording's og:image so the viewer can show a real still frame
     * instead of a black rectangle. Same gate; the Veo URL comes from the ROW, never the request,
     * and its host is checked besides. Listed LAST because this map is compared key-order against
     * an alphabetical scan of the directory, and "thumb" sorts after "route.ts". */
    "veo/thumb/route.ts": "crm",
    /* +1 for the queue posters. READ-ONLY, and the same crm gate as veo/thumb, veo/day and
     * veo/recent beside it — it is veo/thumb batched for a list, and it writes nothing. It is on
     * the confined
     * allowlist: same data as veo/thumb, one round trip. */
    "veo/thumbs/route.ts": "crm",
  });
  // and the one unauthenticated route really does compare its secret rather than merely mention it
  { const inbound = readFileSync("src/app/api/veo/inbound/route.ts", "utf8");
    is("veo/inbound compares its shared secret in constant time", /timingSafeEqual|constantTime/.test(inbound), true); }
}

// ── /api/covers/* — FIELD COVER PHOTOS, pinned by name (merged into feature/offers 2026-11-02) ──
// These routes never name authenticateMatchOpsRead themselves: every handler calls coversGate (or coversStatus),
// which does, in src/lib/fieldCoversServer.ts. So the census above cannot see them, and this block is where they are
// counted. Each route file's every exported handler must call the gate, and the gate itself is pinned below.
{
  const dir = "src/app/api/covers";
  const files: string[] = [];
  (function walk(d: string) { for (const e of readdirSync(d)) { const q = join(d, e); if (statSync(q).isDirectory()) walk(q); else if (e === "route.ts") files.push(q); } })(dir);
  const handlers = (src: string) => (src.match(/export async function (GET|POST|PUT|PATCH|DELETE)\b/g) ?? []).length;
  const map = Object.fromEntries(files.map((f) => {
    const src = stripComments(readFileSync(f, "utf8"));
    const gated = (src.match(/await coversGate\(req, (true|false)\)/g) ?? []).length;
    const status = /return coversStatus\(req\)/.test(src) ? 1 : 0;
    return [f.replace("src/app/api/", ""), handlers(src) > 0 && gated + status === handlers(src) ? `gated ${handlers(src)}/${handlers(src)}` : `UNGATED (${gated + status} of ${handlers(src)})`] as const;
  }).sort((x, y) => x[0].localeCompare(y[0])));
  is("every /api/covers route, and every handler in it, goes through the covers gate", map, {
    "covers/covers/[coverId]/route.ts": "gated 4/4",
    "covers/fields/[fieldId]/default/route.ts": "gated 1/1",
    // 2026-12-20: cover framing (row, Home card, field card) for the Default and named covers, PUT only. It replaces
    // the 2026-12-16 row crop route (focus/route.ts, coverFocusY), removed with the Row crop control.
    "covers/fields/[fieldId]/framing/route.ts": "gated 1/1",
    // +2 (2026-12-16): the field map's walking steps (GET read-only for another city, PUT) and its map image (PUT)
    "covers/fields/[fieldId]/map/image/route.ts": "gated 1/1",
    "covers/fields/[fieldId]/map/route.ts": "gated 2/2",
    "covers/fields/[fieldId]/route.ts": "gated 2/2",
    "covers/matches/[matchId]/route.ts": "gated 2/2",
    "covers/matches/route.ts": "gated 1/1",
    "covers/status/route.ts": "gated 1/1",
  });
  const lib = stripComments(readFileSync("src/lib/fieldCoversServer.ts", "utf8"));
  const gate = lib.slice(lib.indexOf("export async function coversGate"), lib.indexOf("export async function coversStatus"));
  const status = lib.slice(lib.indexOf("export async function coversStatus"), lib.indexOf("export const coversGet"));
  const at = (x: string) => { const i = gate.indexOf(x); return i < 0 ? Infinity : i; };
  is("coversGate's first act is the Match Ops read gate", at("await authenticateMatchOpsRead(req)") < Math.min(at("confinedCity"), at("coversTarget()"), at("canEditMatches")), true);
  /* RULE CHANGED (Ryan, 2026-12-10: "open them to city managers for their city"). The gate no longer refuses every
   * confined account; it refuses one whose city cannot be resolved and hands the rest a scope that every handler
   * must check. Which confined accounts reach these routes at all is the route list's job (city managers only). */
  is("...it refuses a confined account whose city cannot be resolved", /auth\.confined && \(!auth\.confinedCity \|\| !scopeName\)\) return \{ ok: false/.test(gate), true);
  {
    const dir = join(process.cwd(), "src/app/api/covers");
    const files = (function walk(d: string): string[] { return readdirSync(d).flatMap((n) => { const q = join(d, n); return statSync(q).isDirectory() ? walk(q) : n === "route.ts" ? [q] : []; }); })(dir)
      .filter((f) => !f.includes("/status/"));
    const short = files.filter((f) => { const src = readFileSync(f, "utf8"); return (src.match(/export async function /g) ?? []).length !== (src.match(/\bscope(Field|Cover|Matches)\(/g) ?? []).length; });
    is(`...every handler that takes an id checks it against the city (${files.length} route files; short: ${short.map((f) => f.slice(dir.length)).join(", ") || "none"})`, files.length >= 5 && short.length === 0, true);
  }
  is("...it closes (503) without the Offers config", /coversTarget\(\)/.test(gate) && /status: 503/.test(gate), true);
  is("...writes need EDIT MATCHES and the signed-in person's email", /if \(write\)/.test(gate) && /!auth\.canEditMatches/.test(gate) && /!ctx\.staff/.test(gate), true);
  is("coversStatus also starts at the Match Ops read gate", /authenticateMatchOpsRead\(req\)/.test(status), true);
  is("the covers writes name EDIT MATCHES at the apiWrite chokepoint", (lib.match(/ctx\.actor, "edit"/g) ?? []).length, 2);
}

// the third gate in the system (authenticateCrm) also denies a no-flags account — so the compositional
// claim "no-flags is denied on every gated route" holds for the CRM surface too. Asserted at source.
{ const s = readFileSync("src/lib/crmAuth.ts", "utf8");
  is("authenticateCrm denies a no-flags account (!isAdmin && !canAccessChats → 403)", /!isAdmin\s*&&\s*!canAccessChats/.test(s), true); }

// ── Phase 25 — the CITY MANAGER tier, the THIRD gate ──
//
// Its whole reason to exist is that it is NOT can_access_matchops: that flag opens twelve routes
// and would hand a city manager every one of them, plus anything added later, silently.
console.log("\ncityManagerGate — a third tier, deny by default, scope REQUIRED:");
const CITYMGR = { id: "u-cm", is_admin: false, is_city_manager: true, city_identifier: "DFW" };
is("a city manager passes and gets their SCOPE back", cityManagerGate(CITYMGR, "cm@playmatchday.com"), { ok: true, cityIdentifier: "DFW" });
is("a city manager with NO city is refused (never 'all cities')",
  cityManagerGate({ id: "u-nc", is_city_manager: true }, "nc@x.com").ok, false);
is("a blank/whitespace city is refused too", cityManagerGate({ id: "u-b", is_city_manager: true, city_identifier: "   " }, "b@x.com").ok, false);
is("a no-flags account is refused", cityManagerGate(NOFLAGS, "x@playmatchday.com").ok, false);
is("missing row is refused", cityManagerGate(null, "x@x").ok, false);
// an ADMIN is NOT a city manager — this gate answers "which city are you scoped to", and an admin
// has no scope to hand back. Deliberate asymmetry with matchOpsAuth, where is_admin IS sufficient.
is("an ADMIN does not satisfy the city-manager gate (no scope to return)", cityManagerGate(ADMIN, "admin@playmatchday.com").ok, false);
// Deonna holds Match Ops, which must NOT imply the city tier
is("a Match Ops operator does NOT get the city tier for free", cityManagerGate(DEONNA, DEONNA_EMAIL).ok, false);
is("the E2E service account is BLOCKED by email", cityManagerGate({ id: "e", is_city_manager: true, city_identifier: "ATX" }, E2E_SERVICE_EMAIL).ok, false);
is("any is_service_account row is blocked regardless of email",
  cityManagerGate({ id: "e2", is_city_manager: true, city_identifier: "ATX", is_service_account: true }, "someone@x.com").ok, false);
// the city tier grants NO match-ops write flags
is("the city tier derives NO Match Ops write flags", deriveMatchOpsFlags(CITYMGR), { canEditMatches: false, canManagePlayers: false, canManagePromos: false, canEditMemberships: false });
// and it does NOT open the Match Ops read gate
is("a city manager is REFUSED by the Match Ops read gate (separate tiers)", matchOpsReadGate(CITYMGR, "cm@playmatchday.com").ok, false);

console.log("\nassertCityScope — the SERVER-SIDE refusal (not a hidden UI row):");
is("a match in the caller's own city passes", assertCityScope("DFW", "DFW"), { ok: true });
is("a match in ANOTHER city is REFUSED 403", assertCityScope("DFW", "ATX"), { ok: false, status: 403, error: "That match is not in your city." });
is("case and whitespace do not open a hole", assertCityScope("DFW", " dfw "), { ok: true });
is("a spoofed ?city= for another city is refused", assertCityScope("DFW", "atx").ok, false);
is("naming no city applies the caller's own scope", assertCityScope("DFW", null), { ok: true });

// CENSUS: the city gate is opt-in, route by route.
// Phase 29b adds city/gameday — the tier's third and last page, READ ONLY. Growing this list is
// the moment to ask whether the new route scopes from the SESSION and refuses a ?city= naming
// another city; both are asserted below.
{ const importsCity = routeFiles.filter((f) => readFileSync(f, "utf8").includes("authenticateCityManager"));
  is("authenticateCityManager is imported by EXACTLY the intended routes (a new one must edit this test)",
    importsCity.map(rel).sort(), ["city/gameday/route.ts", "manager-pay/city-week/route.ts", "matchday/[env]/cut-short/route.ts"]); }
// cut-short: the city tier's FIRST WRITE, scoped from the SESSION. The manager's own city is the
// scope, and every write passes assertMatchInScope with it before touching the table.
{ const cs = readFileSync("src/app/api/matchday/[env]/cut-short/route.ts", "utf8");
  is("cut-short takes the city manager's scope from the session, never a param", /scopeCity: cm\.cityIdentifier/.test(cs) && !/searchParams\.get\("city"\)/.test(cs), true);
  is("cut-short checks the match's city before every write (POST and DELETE)", (cs.match(/assertMatchInScope\(a\.w\.supabase, a\.w\.scopeCity, matchId, env\)/g) ?? []).length, 2); }

// ── THE CONFINEMENT (Phase 29b): the tier is RESTRICTIVE, not additive ──
// The leak: a city manager also held can_access_matchops, and matchOpsReadGate requires exactly
// that flag and knew nothing about the tier — so the whole estate opened, Player Lookup included.
// The full assertion set lives in scripts/city-confinement-test.ts; these pin the WIRING here so
// a future edit to either gate cannot quietly drop it.
for (const f of ["src/lib/adminAuth.ts", "src/lib/matchOpsAuth.ts"]) {
  is(`${f.split("/").pop()} enforces isCityManagerConfined`, /isCityManagerConfined/.test(readFileSync(f, "utf8")), true);
}
// Every city route must take its scope from the session and REFUSE a mismatched ?city= — a silent
// fallback to another city (or to "all") is the leak wearing a different shape.
for (const f of ["src/app/api/city/gameday/route.ts", "src/app/api/reviews/route.ts"]) {
  const src = readFileSync(f, "utf8");
  is(`${f.split("/api/")[1]} refuses a ?city= naming another city (403, not a fallback)`,
    /searchParams\.get\("city"\)/.test(src) && /403/.test(src) && /cannot read/i.test(src), true);
}

// ── THE WALK: whole paths, not routes in isolation ──
//
// A route-by-route census cannot catch the failure that actually hurts: a panel that OPENS and then
// 403s on the next click. So we resolve each step's gate FROM THE HANDLER SOURCE (the table below
// cannot drift from the code), run the real pure gate functions against a real flag row, and assert
// the whole sequence — every step, in order — with no denial anywhere.

type Method = "GET" | "POST" | "PUT";
type Flag = "canEditMatches" | "canManagePlayers" | "canManagePromos";
type Step = { label: string; file: string; method: Method; flag?: Flag };

// The body of ONE handler — so a route with an open GET and a gated POST is read per method, never
// as a whole file (which is exactly how a dual-gate route would fool a file-level grep).
function handlerBody(file: string, method: Method): string {
  const s = readFileSync(file, "utf8");
  const i = s.indexOf(`export async function ${method}(`);
  if (i < 0) throw new Error(`${file}: no ${method} handler`);
  const rest = s.slice(i + 10);
  const j = rest.search(/\nexport async function |\nfunction errToResponse/);
  return j < 0 ? rest : rest.slice(0, j);
}

// The DECISION for one step, using the gate the handler really calls + the flag check it really has.
function decide(step: Step, row: AppUserRow, email: string): { ok: boolean; status?: number; why?: string } {
  const body = handlerBody(step.file, step.method);
  const usesMatchOps = /authenticateMatchOpsRead\(req\)/.test(body);
  const usesAdmin = /authenticateAdmin\(req\)/.test(body);
  // ITEMISED: decide() knew only two gates. Writes now authenticate on the CAPABILITY their
  // checkbox grants, so a third is recognised — and a route on it is decided by can(), the same
  // function the route and the panel call.
  const capMatch = /authenticateCapability\(req, "([a-zA-Z]+)"\)/.exec(body);
  const gates = [usesMatchOps, usesAdmin, !!capMatch].filter(Boolean).length;
  if (gates !== 1) return { ok: false, status: 500, why: `${step.label}: expected exactly one gate` };
  if (capMatch) {
    const cap = capMatch[1] as Capability;
    if (!can(row, cap, email)) return { ok: false, status: 403, why: denial(row, cap, email) ?? "refused" };
    return { ok: true };
  }
  // the declared flag must ACTUALLY be checked in that handler — a table entry can't claim a check
  // the code doesn't perform
  if (step.flag && !new RegExp(`auth\\.${step.flag}`).test(body)) return { ok: false, status: 500, why: `${step.label}: no auth.${step.flag} check in source` };
  const g = usesMatchOps ? matchOpsReadGate(row, email) : adminGate(row);
  if (!g.ok) return { ok: false, status: g.status, why: g.error };
  if (step.flag && !deriveMatchOpsFlags(row)[step.flag]) return { ok: false, status: 403, why: `missing ${step.flag}` };
  return { ok: true };
}

const R = (p: string) => `src/app/api/${p}/route.ts`;
// Deonna's actual click path through Gameday Ops.
const PANEL_PATH: Step[] = [
  { label: "board (gameday)", file: R("matchday/[env]/gameday"), method: "GET" },
  { label: "tile → panel opens (match detail)", file: R("matchday/[env]/matches/[id]"), method: "GET" },
  { label: "panel roster read-back", file: R("matchday/[env]/roster/[matchId]"), method: "GET" },
  { label: "cancel preview (live credit numbers)", file: R("matchday/[env]/matches/[id]/cancel"), method: "GET" },
];
const BAN: Step = { label: "ban (suspend/expel/lift)", file: R("lookup/[env]/ban"), method: "POST", flag: "canManagePlayers" };
// Every write she must STILL be refused, asserted individually.
const WRITES: Step[] = [
  { label: "PUT match (save edits)", file: R("matchday/[env]/matches/[id]"), method: "PUT", flag: "canEditMatches" },
  { label: "POST roster op", file: R("matchday/[env]/roster/[matchId]"), method: "POST", flag: "canEditMatches" },
  { label: "POST cancel (execute)", file: R("matchday/[env]/matches/[id]/cancel"), method: "POST", flag: "canEditMatches" },
];
const LOOKUP: Step[] = [
  { label: "player lookup search", file: R("lookup/[env]"), method: "GET" },
  { label: "player payments (why was I charged twice)", file: R("lookup/[env]/payments"), method: "GET" },
];

console.log("\nTHE WALK — Deonna's exact flag set, board → tile → panel → roster → cancel preview:");
{
  const results = PANEL_PATH.map((s) => ({ s, d: decide(s, DEONNA, DEONNA_EMAIL) }));
  for (const { s, d } of results) is(`  ${s.label} — opens`, d.ok, true);
  // the end-to-end claim: the WHOLE path, no denial at any step
  is("THE WHOLE PATH walks with zero 403s (panel never opens-then-403s)", results.filter((r) => !r.d.ok).map((r) => `${r.s.label}: ${r.d.why}`), []);
}

console.log("\nDeonna's reads on Player Lookup:");
for (const s of LOOKUP) is(`  ${s.label} — opens`, decide(s, DEONNA, DEONNA_EMAIL).ok, true);

console.log("\nBAN — the one write she holds:");
is("Deonna CAN ban (MANAGE PLAYERS)", decide(BAN, DEONNA, DEONNA_EMAIL).ok, true);
is("Match Ops WITHOUT manage-players CANNOT ban → 403", decide(BAN, MATCHOPS_ONLY, "ro@playmatchday.com"), { ok: false, status: 403, why: "missing canManagePlayers" });
is("an admin without manage-players CANNOT ban either", decide(BAN, { id: "a3", is_admin: true, can_access_matchops: true }, "a3@x.com").ok, false);

console.log("\nEvery other write still refuses her — asserted individually:");
for (const s of WRITES) is(`  ${s.label} — REFUSED`, decide(s, DEONNA, DEONNA_EMAIL).ok, false);

console.log("\nA no-flags account is denied EVERYTHING (deny by default):");
for (const s of [...PANEL_PATH, ...LOOKUP, BAN, ...WRITES]) {
  const d = decide(s, NOFLAGS, "nobody@playmatchday.com");
  is(`  ${s.label} — 403`, { ok: d.ok, status: d.status }, { ok: false, status: 403 });
}

console.log("\nThe E2E service account stays blocked, keyed on EMAIL:");
for (const s of [...PANEL_PATH, ...LOOKUP, BAN]) {
  const d = decide(s, { id: "e2e2", can_access_matchops: true }, E2E_SERVICE_EMAIL);
  is(`  ${s.label} — blocked`, { ok: d.ok, why: d.why }, { ok: false, why: "Service accounts cannot access Match Ops" });
}

// The ban route must report LANDED / NOT APPLIED — a 2xx is not proof, and this write is
// player-facing (it revokes platform access). Asserted at source.
console.log("\n/ban outcome reporting (a 2xx is not proof):");
{ const s = readFileSync(R("lookup/[env]/ban"), "utf8");
  is("ban goes through recordWrite (change_log, with the actor)", /recordWrite\(/.test(s) && /actorEmail: auth\.email/.test(s), true);
  is("ban re-reads and returns LANDED / NOT APPLIED", /"NOT APPLIED"/.test(s) && /landed/.test(s), true); }
{ const s = readFileSync("src/components/PlayerLookup.tsx", "utf8");
  is("the ban UI refuses to report success on landed:false", /j\?\.landed === false/.test(s), true); }

// ── THE PROMO CLIENT GATE ────────────────────────────────────────────────────────────────────
//
// The screen was gated on canManagePromos — the WRITE flag — while /api/promos/list enforced the
// Match Ops READ gate. One account in the estate holds the write flag, so fifteen people (five of
// them admins) were shown a refusal for a list the server would have returned. These assertions
// pin the client predicate TO the server gate, so the two cannot drift apart again.
console.log("\ncanReadPromos — the CLIENT mirror of matchOpsReadGate:");
const CITY_MGR = { id: "u-cm", is_admin: false, is_city_manager: true, city_identifier: "ATX", can_access_matchops: true };
const SHAPES: [string, Record<string, unknown>, string][] = [
  ["admin + manage-promos (Ryan)", ADMIN, "admin@playmatchday.com"],
  ["admin WITHOUT manage-promos (5 of 6 admins)", PROMO_ADMIN, "pa@playmatchday.com"],
  ["Deonna — matchops, no promos", DEONNA, DEONNA_EMAIL],
  ["matchops and nothing else", MATCHOPS_ONLY, "ro@playmatchday.com"],
  ["no flags at all", NOFLAGS, "nobody@playmatchday.com"],
  ["E2E service account", E2E, E2E_SERVICE_EMAIL],
  ["city manager (confined to /city)", CITY_MGR, "cm@playmatchday.com"],
];
for (const [label, row, email] of SHAPES) {
  const server = matchOpsReadGate(row as AppUserRow, email).ok;
  const client = canReadPromos(row);
  is(`  ${label} — client agrees with the server (${server ? "may read" : "refused"})`, client, server);
}

console.log("\nthe promo SCREEN opens on the read; the WRITE flag is a separate question:");
is("Deonna may READ promo codes", canReadPromos(DEONNA), true);
is("Deonna may NOT write them", deriveMatchOpsFlags(DEONNA).canManagePromos, false);
is("an admin without manage-promos may READ", canReadPromos(PROMO_ADMIN), true);
is("…and still may NOT write", deriveMatchOpsFlags(PROMO_ADMIN).canManagePromos, false);
is("a no-flags account may NOT read", canReadPromos(NOFLAGS), false);
is("the write flag was NOT widened by is_admin", deriveMatchOpsFlags({ is_admin: true, can_access_matchops: true }).canManagePromos, false);

console.log("\nthe rail and the screen are wired to the read, not the write:");
{
  const sec = readFileSync("src/app/(internal)/match-ops/sections.tsx", "utf8");
  const promoItem = sec.split("\n").find((l) => /key: "promos"/.test(l)) ?? "";
  is("the Promo Codes rail item is gated on matchops", /access: "matchops"/.test(promoItem), true);
  is("…and no longer on the write grant", /access: "promos"/.test(promoItem), false);
  // POSITIVE CONTROL: the same line-scan proves it can see an access clause at all.
  is("  control — the scan found the rail item and its access clause", /access: "/.test(promoItem), true);
  is("the dead 'promos' branch is gone from visibleSections", /s\.access === "promos"/.test(sec), false);
  is("…and 'promos' is off the MatchOpsAccess union (it would silently hide the item)", /\| "promos"/.test(sec), false);
}
{
  const ui = readFileSync("src/components/PromoCodes.tsx", "utf8");
  is("the screen-level denial keys on canReadPromos", /!mayRead/.test(ui), true);
  is("…and NOT on the write flag", /if \(appUser && !mayManage\)/.test(ui), false);
  is("mayManage is still derived (it gates the affordances)", /const mayManage = canManagePromos\(appUser\)/.test(ui), true);
  is("'+ New promo code' is DISABLED, not hidden, without the flag", /data-testid="promo-new" disabled=\{!mayManage\}/.test(ui), true);
  is("Edit is disabled without the flag", /data-testid="detail-edit" disabled=\{!p \|\| !mayManage\}/.test(ui), true);
  is("Delete is disabled without the flag", /data-testid="detail-delete" disabled=\{!mayManage\}/.test(ui), true);
  is("Restore is disabled without the flag", /data-testid="detail-restore" disabled=\{!mayManage\}/.test(ui), true);
  is("each greyed control carries a reason", /title=\{mayManage \? undefined : noWrite\}/.test(ui), true);
}

console.log("\nthe USES panel is UNCHANGED — admin AND manage-promos, because it shows contact details:");
{
  const src = readFileSync(R("promos/uses/[id]"), "utf8");
  // ITEMISED: was "still uses authenticateAdmin". It reads MANAGE PROMOS now — the flag that
  // names the capability, including sight of the contact details this route returns.
  is("uses/[id] gates on MANAGE PROMOS", /authenticateCapability\(req, "managePromos"\)/.test(src), true);
  is("uses/[id] still requires canManagePromos on top", /!auth\.canManagePromos/.test(src), true);
  is("uses/[id] did NOT move to the Match Ops read gate", /authenticateMatchOpsRead/.test(src), false);
  is("Deonna is refused it by the admin gate", adminGate(DEONNA).ok, false);
  is("an admin without manage-promos is refused it by the flag", deriveMatchOpsFlags(PROMO_ADMIN).canManagePromos, false);
  const ui = readFileSync("src/components/PromoCodes.tsx", "utf8");
  is("the panel RENDERS the refusal rather than swallowing it", /data-testid="uses-error">\{d\.error\}/.test(ui), true);
}

// ── THE CHECKBOXES ARE THE ACCESS CONTROL ────────────────────────────────────────────────────
//
// ITEMISED CHANGE. This block previously asserted the OLD rule — that matchEditAccess equalled
// `adminGate(row).ok && deriveMatchOpsFlags(row).canEditMatches`, i.e. is_admin AND the flag — and
// that the panel was pinned to the route by an EQUIVALENCE test because the two could not share a
// call. Both premises are gone: is_admin is no longer required for any feature, and the panel and
// route now call the same `can()`. Six assertions were replaced by the ones below, which assert
// what WORKS rather than what is refused.
console.log("\nevery write grant works for a NON-ADMIN who holds it:");
const holder = (col: string) => ({ id: "u-h", is_admin: false, can_access_matchops: true, [col]: true });
for (const [label, cap, col] of [
  ["EDIT MATCHES", "editMatches", "can_edit_matches"],
  ["MANAGE PLAYERS", "managePlayers", "can_manage_players"],
  ["MANAGE PROMOS", "managePromos", "can_manage_promos"],
  ["SEND MESSAGES", "sendMessages", "can_send_messages"],
] as [string, Capability, string][]) {
  is(`  a non-admin with ${label} HAS it`, can(holder(col), cap), true);
  is(`  …and a non-admin without ${label} does NOT`, can({ id: "u-n", is_admin: false, can_access_matchops: true }, cap), false);
}
// EDIT CREDITS is deliberately NOT nested under Match Ops — moving a balance is not a Match Ops
// power and must not arrive as a side effect of a read grant.
is("  a non-admin with EDIT CREDITS has it WITHOUT Match Ops", can({ id: "u-c", is_admin: false, can_edit_credits: true }, "editCredits"), true);
is("  …and without the flag does not", can({ id: "u-c2", is_admin: false, can_access_matchops: true }, "editCredits"), false);

console.log("\nis_admin is NOT required for any feature:");
for (const [label, cap, col] of [
  ["EDIT MATCHES", "editMatches", "can_edit_matches"],
  ["MANAGE PROMOS", "managePromos", "can_manage_promos"],
] as [string, Capability, string][]) {
  is(`  ${label}: the flag alone is enough — no admin term`, can(holder(col), cap), true);
}
is("is_admin still gates the User access screen, and only that", can({ id: "u-a", is_admin: true }, "grantAccess"), true);
is("  …a non-admin cannot grant access however many flags they hold",
   can({ id: "u-b", is_admin: false, can_access_matchops: true, can_edit_matches: true, can_manage_promos: true }, "grantAccess"), false);

console.log("\nReviews and Gameday Ops open on the MATCH OPS box, not on Admin:");
{
  // These two were missed by the capability sweep: both the /city page and the /api/reviews route
  // accepted "Admin OR the City Manager tier" and never looked at Match Ops, so a Match Ops holder
  // was refused a page that lives inside Match Ops. Deonna hit exactly this.
  is("a NON-admin Match Ops holder may open Reviews", can(DEONNA, "matchops", DEONNA_EMAIL), true);
  is("  …and Gameday Ops, which had the identical gate", can(DEONNA, "matchops", DEONNA_EMAIL), true);
  is("  …someone with NEITHER is still refused", can(NOFLAGS, "matchops", "nobody@playmatchday.com"), false);

  const route = stripComments(readFileSync("src/app/api/reviews/route.ts", "utf8"));
  is("the Reviews route asks the Match Ops capability", /can\(sess\.row, "matchops"/.test(route), true);
  is("  …and no longer refuses on Admin-or-tier", /requires Admin or the City Manager tier/.test(route), false);
  is("  control — the scan does see the route's source", /cityManagerGate/.test(route), true);
  // The city tier still reaches its own pages: these ARE their pages.
  is("  …the city-manager path is preserved alongside it", /cm\.ok/.test(route), true);

  for (const [label, f] of [
    ["Reviews", "src/app/(internal)/city/reviews/page.tsx"],
    ["Gameday Ops", "src/app/(internal)/city/gameday/page.tsx"],
  ]) {
    const page = stripComments(readFileSync(f, "utf8"));
    is(`the ${label} page asks the same predicate as its route`, /canAccess\(appUser \?\? null, "matchops"\)/.test(page), true);
    is(`  …${label} no longer gates on appUser.is_admin`, /&& !appUser\?\.is_admin\) \{/.test(page), false);
  }
}

console.log("\nthe two things that are NOT page gates survive:");
is("the E2E service account holds nothing (by row flag)", can({ id: "e", is_service_account: true, can_access_matchops: true, can_edit_matches: true }, "editMatches"), false);
is("…and by EMAIL, whatever the row says", can({ id: "e2", can_access_matchops: true, can_edit_matches: true }, "editMatches", E2E_SERVICE_EMAIL), false);
is("a city manager is confined regardless of flags", can({ id: "cm", is_city_manager: true, can_access_matchops: true, can_edit_matches: true }, "editMatches"), false);
is("  …and the refusal says where to go", denial({ id: "cm", is_city_manager: true }, "matchops"), CITY_MANAGER_CONFINED_ERROR);

console.log("\nthe panel and the route make the SAME call, not two that agree:");
{
  const ui = readFileSync("src/components/MatchPanel.tsx", "utf8");
  is("MatchPanel reads matchEditAccess", /matchEditAccess\(appUser\)/.test(ui), true);
  const lib = readFileSync("src/lib/matchEditAccess.ts", "utf8");
  is("…which is a thin read of capabilities.can", /can\(row, "editMatches"/.test(lib), true);
  // COMMENTS ARE NOT CODE. This scan matched the comment that EXPLAINS the removal — the same trap
  // that has bitten this suite before. Strip them before asserting on source.
  const libCode = lib.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  is("…and no longer restates the gate", /is_admin/.test(libCode), false);
  const route = readFileSync(R("matchday/[env]/matches/[id]"), "utf8");
  is("the match write route gates on the editMatches CAPABILITY", /authenticateCapability\(req, "editMatches"\)/.test(route), true);
  is("…and no longer on is_admin", /authenticateAdmin/.test(route), false);
  is("  control — the scan does see the route's source", /recordWrite/.test(route), true);
}
{
  // Every promo WRITE moved too, and the USES panel with them.
  for (const f of ["promos/create", "promos/edit/[id]", "promos/delete/[id]", "promos/uses/[id]"]) {
    const src = readFileSync(R(f), "utf8");
    is(`${f} gates on managePromos, not is_admin`,
       /authenticateCapability\(req, "managePromos"\)/.test(src) && !/authenticateAdmin/.test(src), true);
  }
}

console.log(`\n${PASS} passed, ${FAIL} failed`);
process.exit(FAIL === 0 ? 0 : 1);
