// Offline suite: scripts/run-suites.mjs runs it with NODE_OPTIONS=--conditions=react-server.
// CITY MANAGERS IN THE STAFF APP (2026-11-06): the City manager preset works in the staff app,
// confined to the city, and changes nothing on the desktop. Every gate decision for the preset row,
// marked (a staff-app request the server vouched for) and unmarked (every desktop request).
import assert from "node:assert/strict";
import { can, type Capability } from "../src/lib/capabilities";
import { matchOpsReadGate } from "../src/lib/matchOpsAuth";
import { isCityManagerConfined } from "../src/lib/adminAuth";
import { assertConfinedRoute } from "../src/lib/cityConfinement";
import { markStaffApp, STAFF_APP_KEY } from "../src/lib/staffAppForward";
import { markCmMatch, shouldMarkCmMatch, isCityManagerMatchRoute } from "../src/lib/cityManagerMatchAccess";
import { CITY_MANAGER_PRESET_ON, CITY_MANAGER_PRESET_OFF, holdsCityManagerPreset } from "../src/lib/cityManagerPreset";
import { scopeWeekToCity } from "../src/lib/appManagerPayScope";
import type { ManagerPayWeekPayload, ManagerRow } from "../src/lib/managerPayCompute";

let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log(`  ✓ ${name}`); };

const preset: Record<string, unknown> = { id: "g", email: "g@x.com", is_city_manager: true, city_identifier: "ATX" };
for (const k of CITY_MANAGER_PRESET_ON) preset[k] = true;
for (const k of CITY_MANAGER_PRESET_OFF) preset[k] = false;
const app = markStaffApp(preset);
const desk = preset;

console.log("\n── the preset row ──");
t("holdsCityManagerPreset recognises it", () => assert.equal(holdsCityManagerPreset(preset), true));
t("…and not with a stray credit grant", () => assert.equal(holdsCityManagerPreset({ ...preset, can_edit_credits: true }), false));
t("the mark is not a column a row can carry by accident", () => assert.equal(STAFF_APP_KEY.startsWith("__"), true));

/* RULE CHANGED (Ryan, 2026-12-10): "city managers should be able to manage everything ops-related for
 * their own city, on the web Clubhouse and in the staff app. Stop locking things by default." The
 * desktop no longer refuses every capability for a city manager with a city: their own columns decide,
 * confined to the city, as for any confined account. Kept locked on the desktop: Growth, Player
 * Lifecycle, Finance and Admin. A city manager with NO city keeps the old total lockout. */
console.log("\n── desktop (unmarked): their own grants, confined; Growth locked ──");
for (const cap of ["matchops", "editMatches", "chats", "sendMessages"] as Capability[]) {
  t(`desktop ${cap} granted`, () => assert.equal(can(desk, cap, "g@x.com"), true));
}
for (const cap of ["growth", "lifecycle", "finance", "grantAccess"] as Capability[]) {
  t(`desktop ${cap} refused`, () => assert.equal(can(desk, cap, "g@x.com"), false));
}
t("desktop EDIT CREDITS follows the column (off in the preset)", () => assert.equal(can(desk, "editCredits", "g@x.com"), false));
t("desktop + EDIT CREDITS ticked: granted", () => assert.equal(can({ ...desk, can_edit_credits: true }, "editCredits", "g@x.com"), true));
t("desktop Match Ops read gate admits", () => assert.equal(matchOpsReadGate(desk, "g@x.com").ok, true));
t("Promo Codes read only: MANAGE PROMOS refused even when ticked (2026-12-10)", () => assert.equal(can({ ...desk, can_manage_promos: true }, "managePromos", "g@x.com"), false));
t("...the promo list route is on their route list", () => assert.equal(assertConfinedRoute(desk, "https://x/api/promos/list").ok, true));
t("not city-manager-confined on the desktop", () => assert.equal(isCityManagerConfined(desk), false));
const noCity = { ...preset, city_identifier: null };
t("a city manager with NO city: still city-manager-confined", () => assert.equal(isCityManagerConfined(noCity), true));
for (const cap of ["matchops", "editMatches", "chats", "sendMessages", "growth", "editCredits"] as Capability[]) {
  t(`no city: ${cap} refused`, () => assert.equal(can({ ...noCity, can_edit_credits: true }, cap, "g@x.com"), false));
}
t("no city: Match Ops read gate refuses", () => assert.equal(matchOpsReadGate(noCity, "g@x.com").ok, false));
// (No route-list check for a no-city row: the route list only binds confined rows. The gates above refuse it first.)

console.log("\n── staff app (marked): the preset's grants, confined ──");
for (const cap of ["matchops", "editMatches", "chats", "sendMessages", "growth"] as Capability[]) {
  t(`app ${cap} granted`, () => assert.equal(can(app, cap, "g@x.com"), true));
}
t("app Match Ops read gate admits", () => assert.equal(matchOpsReadGate(app, "g@x.com").ok, true));
/* CHANGED 2026-12-03 BY RYAN'S RULING, not to make it pass: "give credit" is a match action a city
 * manager runs. Was: refused even if the column were ticked. Now the column decides, as the credits
 * routes always have (creditsGate), bounded to the city's players (playerCityAllowed). */
t("app EDIT CREDITS refused while the column is off", () => assert.equal(can(app, "editCredits", "g@x.com"), false));
t("app EDIT CREDITS granted once the column is ticked", () => assert.equal(can({ ...app, can_edit_credits: true }, "editCredits", "g@x.com"), true));
t("…but not for a confined NON-manager in the app (Warsaw tier unchanged)", () => assert.equal(can(markStaffApp({ id: "w", city_identifier: "WAW", can_access_matchops: true, can_edit_credits: true }), "editCredits", "w@x.com"), false));
t("app EDIT MEMBERSHIPS refused even if ticked", () => assert.equal(can({ ...app, can_edit_memberships: true }, "editMemberships", "g@x.com"), false));
t("app MANAGE PLAYERS refused (not in the preset)", () => assert.equal(can(app, "managePlayers", "g@x.com"), false));
t("app Finance refused", () => assert.equal(can(app, "finance", "g@x.com"), false));
t("an unmarked row without the preset still refused in the app", () => assert.equal(can(markStaffApp({ id: "y", is_city_manager: true, city_identifier: "HOU" }), "matchops"), false));
t("an admin flag never rides along: grantAccess refused", () => assert.equal(can(app, "grantAccess"), false));

console.log("\n── the route allowlist still binds a marked city manager ──");
for (const p of ["/api/matchday/production/matches/1", "/api/lookup/production", "/api/growth/field-goals", "/api/crm/threads", "/api/match-chats/active", "/api/reviews"]) {
  t(`allowed ${p}`, () => assert.equal(assertConfinedRoute(app, `http://x${p}`).ok, true));
}
for (const p of ["/api/admin/users/permissions", "/api/finance/summary", "/api/manager-pay/aliases", "/api/lifecycle/acquisition", "/api/veo/codes"]) {
  t(`refused ${p}`, () => assert.equal(assertConfinedRoute(app, `http://x${p}`).ok, false));
}

console.log("\n── Warsaw (confined, not a city manager): desktop send unchanged ──");
const waw = { id: "w", city_identifier: "WAW", can_access_matchops: true, can_access_chats: true, can_send_messages: true };
t("desktop can(sendMessages) still false", () => assert.equal(can(waw, "sendMessages"), false));
t("staff app can(sendMessages) follows the column", () => assert.equal(can(markStaffApp(waw), "sendMessages"), true));

console.log("\n── Managers week, scoped to one city ──");
const m = (id: number, city: string, pay: number) => ({ matchId: id, cityIdentifier: city, fieldTitle: null, startDate: "", centralDate: "", centralWeekday: "", centralTime: "", name: `M${id}`, maxPlayerCount: 20, payAmount: pay, role: "primary" as const, coManaged: false });
const row = (name: string, city: string, matches: ReturnType<typeof m>[], adj = 0, notes: string | null = null): ManagerRow => ({ managerEmail: `${name}@x`, managerName: name, managerId: 1, cityIdentifier: city, matches, matchCount: matches.length, baseTotal: matches.reduce((s, x) => s + x.payAmount, 0), adjustment: adj, adjustmentNotes: notes, adjustmentAt: null, total: matches.reduce((s, x) => s + x.payAmount, 0) + adj, addedManually: false, adjustmentId: null });
const sec = (city: string, managers: ManagerRow[], unassigned = 0) => ({ cityIdentifier: city, managers, matches: Array.from({ length: unassigned }, (_, i) => ({ isCancelled: false, primaryManagerName: null, secondManagerName: null, matchId: 900 + i })) as never, matchCount: 0, baseTotal: 0, adjustment: 0, total: 0 });
// Two-city managers: "A" mostly Austin with one Houston match; "H" mostly Houston with one Austin match.
const week = { weekStart: "w", weekEnd: "w", payDate: "w", computedAt: "", isAdmin: true, network: {} as never,
  attention: { count: 9, unassigned: 9, noEmail: 0, bareAdjustment: 0 },
  cities: [
    sec("ATX", [row("A", "ATX", [m(1, "ATX", 50), m(2, "ATX", 50), m(3, "HOU", 50)], 20, null)]),
    sec("HOU", [row("H", "HOU", [m(4, "HOU", 50), m(5, "HOU", 50), m(6, "ATX", 40)], 10, "bonus")], 3),
  ] } as unknown as ManagerPayWeekPayload;
const atx = scopeWeekToCity(week, "ATX");
const hou = scopeWeekToCity(week, "HOU");
t("Austin view: one section, Austin", () => assert.deepEqual(atx.cities.map((c) => c.cityIdentifier), ["ATX"]));
t("Austin view: A keeps only Austin matches", () => assert.deepEqual(atx.cities[0].managers.find((r) => r.managerName === "A")!.matches.map((x) => x.matchId), [1, 2]));
t("Austin view: H appears with their one Austin match", () => assert.deepEqual(atx.cities[0].managers.find((r) => r.managerName === "H")!.matches.map((x) => x.matchId), [6]));
t("Austin view: no Houston match id anywhere", () => assert.equal(JSON.stringify(atx.cities).includes('"cityIdentifier":"HOU"'), false));
t("Austin view: H's adjustment stays with Houston", () => assert.equal(atx.cities[0].managers.find((r) => r.managerName === "H")!.adjustment, 0));
t("Austin view: totals recomputed (50+50+20 + 40)", () => assert.equal(atx.cities[0].total, 160));
t("Austin view: attention is Austin's (A's bare adjustment), not the estate's 9", () => assert.deepEqual(atx.attention, { unassigned: 0, noEmail: 0, bareAdjustment: 1, count: 1 }));
t("Houston view: 3 unassigned Houston matches, no bare adjustment", () => assert.deepEqual(hou.attention, { unassigned: 3, noEmail: 0, bareAdjustment: 0, count: 3 }));
t("Houston view: A appears with only match 3", () => assert.deepEqual(hou.cities[0].managers.find((r) => r.managerName === "A")!.matches.map((x) => x.matchId), [3]));

console.log("\n── desktop match management (Ryan 2026-12-03): marked on the match routes only ──");
{
  const MATCH_ROUTES = [
    "/api/matchday/production/gameday", "/api/matchday/production/matches/17516", "/api/matchday/production/matches/17516/cancel",
    "/api/matchday/production/matches/create", "/api/matchday/stage/roster/17516", "/api/matchday/production/cut-short",
    "/api/matchday/production/fixed-ladder/9", "/api/matchday/production/players/123/credits",
    "/api/matchday/production/matches/17516/credit-all", "/api/matchops/checkin/17516", "/api/match-managers",
    "/api/veo/day", "/api/lapsed-spots", "/api/slate-notes", "/api/match-promotion",
  ];
  const NOT_MATCH = [
    "/api/matchday/production/memberships/add", "/api/matchday/production/memberships/sub_1/end",
    "/api/matchday/production/strikes/5", "/api/admin/users", "/api/admin/credits", "/api/promos/create",
    "/api/promos/list", "/api/lookup/players", "/api/fields", "/api/partner-dashboards/cancellation-override",
    // RULE CHANGED (2026-12-10): /api/veo/intent left this list; Master Schedule's camera chip is an
    // ops control, and the route now checks the match's city (assertMatchInScope). Listed above instead.
    "/api/schedule-master/remove", "/api/changelog", "/api/veo/intentx", "/api/finance/pnl",
    "/api/lapsed-spots/extra", "/api/match-promotionx", "/api/slate-notes/../admin/users",
  ];
  for (const r of ["/api/covers/status", "/api/covers/fields/10", "/api/covers/fields/10/default", "/api/covers/matches", "/api/covers/matches/21917", "/api/covers/covers/5"])
    t(`cover route ${r} (2026-12-10)`, () => assert.equal(isCityManagerMatchRoute(r), true));
  for (const r of ["/api/covers/fields/x", "/api/covers/fields/10/other", "/api/covers/covers"])
    t(`not a cover route ${r}`, () => assert.equal(isCityManagerMatchRoute(r), false));
  for (const r of ["/api/veo/intent", "/api/veo/slot-intent", "/api/field-ops/board", "/api/field-ops/write", "/api/field-ops/schedule-files", "/api/inventory/list"])
    t(`ops route ${r} (2026-12-10)`, () => assert.equal(isCityManagerMatchRoute(r), true));
  for (const r of MATCH_ROUTES) t(`match route ${r}`, () => assert.equal(isCityManagerMatchRoute(r), true));
  for (const r of NOT_MATCH) t(`not a match route ${r}`, () => assert.equal(isCityManagerMatchRoute(r), false));
  t("the query string never widens it", () => assert.equal(isCityManagerMatchRoute("/api/admin/users?x=/api/lapsed-spots"), false));

  const marked = markCmMatch(preset);
  t("a city manager on a match route is marked", () => assert.equal(shouldMarkCmMatch(preset, "/api/matchday/production/matches/1"), true));
  t("…not on a finance route", () => assert.equal(shouldMarkCmMatch(preset, "/api/admin/credits"), false));
  t("an admin is never marked (needs no lift)", () => assert.equal(shouldMarkCmMatch({ ...preset, is_admin: true }, "/api/lapsed-spots"), false));
  t("a non-manager is never marked", () => assert.equal(shouldMarkCmMatch({ ...preset, is_city_manager: false }, "/api/lapsed-spots"), false));
  t("marked: not city-manager-confined", () => assert.equal(isCityManagerConfined(marked), false));
  t("marked: Match Ops read gate admits", () => assert.equal(matchOpsReadGate(marked, "g@x.com").ok, true));
  t("marked: EDIT MATCHES granted", () => assert.equal(can(marked, "editMatches", "g@x.com"), true));
  t("marked: EDIT CREDITS follows the column (off here)", () => assert.equal(can(marked, "editCredits", "g@x.com"), false));
  t("marked + EDIT CREDITS ticked: granted", () => assert.equal(can({ ...marked, can_edit_credits: true }, "editCredits", "g@x.com"), true));
  t("marked: finance still refused", () => assert.equal(can(marked, "finance", "g@x.com"), false));
  t("marked: Admin (grantAccess) still refused", () => assert.equal(can(marked, "grantAccess", "g@x.com"), false));
  t("marked: confined route admits Lapsed Spots", () => assert.equal(assertConfinedRoute(marked, "https://x/api/lapsed-spots").ok, true));
  t("marked: confined route refuses a non-match route", () => assert.equal(assertConfinedRoute(marked, "https://x/api/admin/users").ok, false));
  // RULE CHANGED (2026-12-10): an unmarked city manager with a city reaches the ops routes too.
  t("unmarked: confined route admits Lapsed Spots", () => assert.equal(assertConfinedRoute(preset, "https://x/api/lapsed-spots").ok, true));
  t("unmarked: confined route admits Field Ops", () => assert.equal(assertConfinedRoute(preset, "https://x/api/field-ops/board").ok, true));
  t("unmarked: confined route admits Inventory edits", () => assert.equal(assertConfinedRoute(preset, "https://x/api/inventory/0b6c8c6e-1111-4222-8333-944455556666").ok, true));
  t("unmarked: confined route still refuses User access", () => assert.equal(assertConfinedRoute(preset, "https://x/api/admin/users").ok, false));
  t("unmarked: confined route still refuses Manager Pay admin", () => assert.equal(assertConfinedRoute(preset, "https://x/api/manager-pay/rates").ok, false));
  t("a Warsaw-style confined account (not a city manager) still refuses Field Ops", () => assert.equal(assertConfinedRoute({ id: "w", city_identifier: "WAW" }, "https://x/api/field-ops/board").ok, false));
  t("unmarked desktop row is no longer city-manager-confined", () => assert.equal(isCityManagerConfined(preset), false));
}

console.log(`\n${n} passed, 0 failed`);
