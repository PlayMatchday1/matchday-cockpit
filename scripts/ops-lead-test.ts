// Offline suite: scripts/run-suites.mjs runs it with NODE_OPTIONS=--conditions=react-server. Set the same to run it by hand.
// OPS LEAD (Ryan, 2026-12-22; src/lib/opsLead.ts): an Ops lead does everything in Match Ops, in every
// city, as an admin there. Two halves:
//   1. THE DECISION, on computed values: who is an Ops lead, what their row reads as, what stays shut.
//   2. THE INVENTORY: every is_admin term left in the Ops pages and routes, by file, each with its
//      reason. A NEW "admins only" inside Ops fails here until it asks isOpsAdmin instead (or is added
//      below with a reason). This half reads source because the thing it guards is a check nobody has
//      written yet; it counts terms per file rather than matching an expression, so a refactor that
//      keeps the count does not break it, and a positive control proves the scan finds what it looks for.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isOpsLead, isOpsAdmin, withOpsLead, OPS_LEAD_GRANTS } from "../src/lib/opsLead";
import { can } from "../src/lib/capabilities";
import { matchOpsReadGate } from "../src/lib/matchOpsAuth";
import { deriveMatchOpsFlags } from "../src/lib/adminAuth";
import { canEditFieldRecords } from "../src/lib/fieldOpsWriteRules";
import { appAccess, canChangeManagerPay } from "../src/lib/appModel";

let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log(`  ✓ ${name}`); };

// An Ops lead with NO box ticked: the level alone must be enough.
const LEAD = { id: "1", email: "lead@playmatchday.com", is_ops_lead: true };
const PLAIN = { id: "2", email: "p@playmatchday.com", can_access_matchops: true };
const ADMIN = { id: "3", email: "a@playmatchday.com", is_admin: true };

console.log("\n── who is an Ops lead ──");
t("the column makes one", () => assert.equal(isOpsLead(LEAD), true));
t("no column, no level (a deploy before the migration)", () => assert.equal(isOpsLead({ ...LEAD, is_ops_lead: undefined }), false));
t("a service account never is", () => assert.equal(isOpsLead({ ...LEAD, is_service_account: true }), false));
t("the E2E account never is, by email", () => assert.equal(isOpsLead({ ...LEAD, email: "clubhouse-e2e@playmatchday.com" }), false));
t("a city manager never is: their city boundary stays", () => assert.equal(isOpsLead({ ...LEAD, is_city_manager: true, city_identifier: "ATX" }), false));
t("a city-confined account never is", () => assert.equal(isOpsLead({ ...LEAD, city_identifier: "WAW" }), false));
t("an Ops admin is an admin or an Ops lead", () => { assert.equal(isOpsAdmin(LEAD), true); assert.equal(isOpsAdmin(ADMIN), true); assert.equal(isOpsAdmin(PLAIN), false); assert.equal(isOpsAdmin(null), false); });

console.log("\n── what the row reads as ──");
const row = withOpsLead(LEAD) as Record<string, unknown>;
t("every Ops box reads ticked", () => { for (const k of OPS_LEAD_GRANTS) assert.equal(row[k], true, k); });
t("is_admin is never set", () => assert.equal(row.is_admin, undefined));
t("Finance, Growth, Tech, Home, Lifecycle and Org are not touched", () => { for (const k of ["can_access_finance", "can_access_growth", "can_access_tech", "can_access_home", "can_access_lifecycle", "can_access_org"]) assert.equal(row[k], undefined, k); });
t("anyone else's row comes back as it was", () => assert.equal(withOpsLead(PLAIN), PLAIN));

console.log("\n── the gates, with no box ticked ──");
t("the Match Ops read gate admits the row as loaded", () => assert.equal(matchOpsReadGate(withOpsLead(LEAD), LEAD.email).ok, true));
t("  …and refuses the same account without the level (the control)", () => assert.equal(matchOpsReadGate({ id: "1", email: LEAD.email }, LEAD.email).ok, false));
t("the write flags derive true", () => assert.deepEqual(deriveMatchOpsFlags(withOpsLead(LEAD)), { canEditMatches: true, canManagePlayers: true, canManagePromos: true, canEditMemberships: true }));
for (const cap of ["matchops", "chats", "membership", "editMatches", "managePlayers", "managePromos", "editCredits", "editMemberships", "sendMessages"] as const) {
  t(`can(${cap}) on the RAW row (a route's own fresh read)`, () => assert.equal(can(LEAD, cap, LEAD.email), true));
}
for (const cap of ["finance", "growth", "tech", "home", "lifecycle", "org", "grantAccess"] as const) {
  t(`can(${cap}) stays shut`, () => assert.equal(can(LEAD, cap, LEAD.email), false));
}
t("the staff app reads matches and changes manager pay with no box ticked", () => { assert.equal(appAccess(LEAD, null).canReadMatches, true); assert.equal(appAccess(LEAD, null).tier, "operator"); assert.equal(canChangeManagerPay(LEAD, false), true); });
t("  …and a plain account with no boxes does neither (the control)", () => { assert.equal(appAccess({ id: "9" }, null).canReadMatches, false); assert.equal(canChangeManagerPay({ id: "9" }, false), false); });
t("Field Ops: the record is editable (pencil, trash, Add contact, + Add field, the end date)", () => assert.equal(canEditFieldRecords({ isAdmin: isOpsAdmin(LEAD), isCityManager: false }), true));
t("  …and not for a plain Match Ops account (the control)", () => assert.equal(canEditFieldRecords({ isAdmin: isOpsAdmin(PLAIN), isCityManager: false }), false));

console.log("\n── the inventory: is_admin terms left in Ops ──");
/* Every Ops page and the routes behind them. A file here with an is_admin term NOT listed in ALLOWED fails. */
const ROOTS = [
  "src/app/(internal)/match-ops",
  ...["field-ops", "matchday", "crm", "match-chats", "lookup", "promos", "reviews", "inventory", "veo", "manager-pay", "city-check-ins",
    "match-promotion", "lapsed-spots", "applications", "offers", "schedule-master", "partner-dashboards", "community", "matchops",
    "membership", "slate-notes", "last-week-by-city", "covers", "admin/disputes", "venues", "app"].map((d) => `src/app/api/${d}`),
];
const FILES = ["CitiesFieldsLens", "InventoryDashboard", "MatchPanel", "MembersView", "CheckInsStatusCard", "GamedayBoard", "PlayerLookup", "PromoCodes",
  "DisputesView", "ApplicationsView", "FieldsView", "VeoMasterSchedule", "VeoDayOps", "AdminGuard", "PagePermissionGuard"].map((f) => `src/components/${f}.tsx`)
  .concat(["useDisputesCount", "useBotQuestionsCount", "usePartnerDashboardsCount", "useManagerPayAttnCount", "useCrmAwaitingCount", "useCrmUnreadCount"].map((f) => `src/lib/${f}.ts`));
/** file -> [how many terms, why each is not an Ops "admins only"]. */
const ALLOWED: Record<string, [number, string]> = {
  "src/app/(internal)/match-ops/layout.tsx": [1, "city manager and not an admin: which rail a city manager gets"],
  "src/app/(internal)/match-ops/sections.tsx": [1, "city manager and not an admin: a city manager's own list"],
  "src/app/(internal)/match-ops/slate-review/LastWeekByCityView.tsx": [1, "city manager and not an admin: hides the city filter"],
  "src/app/(internal)/match-ops/manager-pay/ManagerPayView.tsx": [1, "payload.isAdmin, set by the server for everyone the route admits"],
  "src/app/api/crm/threads/[id]/assign/route.ts": [1, "the assignee: an admin, the Chats box, or an Ops lead (isOpsLead, same line)"],
  "src/app/api/app/view-as/route.ts": [1, "the role label on the View as list (\"Admin\"); starting a View as stays admins only, in viewAs.ts"],
  "src/app/api/app/dev/sign-in/route.dev.ts": [1, "the local dev sign-in's list of grants it refuses to carry; not a check"],
  "src/components/AdminGuard.tsx": [4, "the non-Ops admin guard, and city manager and not an admin; an Ops page passes `ops`"],
  "src/components/PagePermissionGuard.tsx": [2, "city manager and not an admin: the Not for your role notice"],
};
const walk = (p: string): string[] => { try { return statSync(p).isDirectory() ? readdirSync(p).flatMap((f) => walk(join(p, f))) : /\.tsx?$/.test(p) ? [p] : []; } catch { return []; } };
const TERM = /\bis_admin\b|\.isAdmin\b/g;
const termsIn = (src: string) => src.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*|\{\/\*)/.test(l)).reduce((k, l) => k + (l.replace(/\/\/.*$/, "").match(TERM)?.length ?? 0), 0);
const files = [...new Set([...ROOTS.flatMap(walk), ...FILES])];
t("the scan finds a term where one is known to be (positive control)", () => assert.equal(termsIn(readFileSync("src/app/(internal)/match-ops/sections.tsx", "utf8")), 1));
t("the scan reads the Ops files", () => assert.ok(files.length > 150, `${files.length} files`));
const found = new Map<string, number>();
for (const f of files) { let src = ""; try { src = readFileSync(f, "utf8"); } catch { continue; } const k = termsIn(src); if (k) found.set(f, k); }
if (process.argv.includes("--list")) for (const [f, k] of found) console.log(`    ${k}  ${f}`);
t("no Ops file asks is_admin outside the list above (ask isOpsAdmin instead)", () => {
  const extra = [...found].filter(([f, k]) => k > (ALLOWED[f]?.[0] ?? 0)).map(([f, k]) => `${f}: ${k} (allowed ${ALLOWED[f]?.[0] ?? 0})`);
  assert.deepEqual(extra, []);
});
t("the list above carries nothing that is gone", () => {
  const stale = Object.entries(ALLOWED).filter(([f, [k]]) => (found.get(f) ?? 0) < k).map(([f, [k]]) => `${f}: allowed ${k}, found ${found.get(f) ?? 0}`);
  assert.deepEqual(stale, []);
});

console.log(`\n${n} passed, 0 failed`);
