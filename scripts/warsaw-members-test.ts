// Offline suite: WARSAW ON THE MEMBERS PAGE. NODE_OPTIONS=--conditions=react-server npx tsx scripts/warsaw-members-test.ts
// Asserts on computed values (src/lib/warsawMembers.ts, warsawMembersAccess.ts). The rows are shaped like the ones
// read from staging 2027-01-02, with made-up people.
import { readFileSync } from "node:fs";
import {
  backendIsReady, cityResult, day, dayNear, endCopy, endResult, fineRefusalW, firstPriceRefusal, fold, grosze, inWTab, isStripeRefusal, kindSplit,
  memberPriceResult, monthsLabel, monthsOf, paidLabel, priceRefusalW, typed, warsawCsv, warsawRow, wCounts, wView, W_TABS, zl, type WarsawRow,
} from "../src/lib/warsawMembers";
import { canEditWarsawMembers, WARSAW_OPEN, WARSAW_PREVIEW_KEY, canSeeWarsawMembers, warsawOnly } from "../src/lib/warsawMembersAccess";
import { assertConfinedRoute } from "../src/lib/cityConfinement";
import { can, E2E_SERVICE_EMAIL } from "../src/lib/capabilities";
import { withOpsLead } from "../src/lib/opsLead";
import { pageOf, searchMembers, sortRows } from "../src/lib/membersPageModel";

let pass = 0; const fails: string[] = [];
const yes = (m: string, c: boolean, d = "") => { if (c) { pass++; console.log(`  ✓ ${m}`); } else { fails.push(m); console.log(`  ✗ ${m} ${d}`); } };
const eq = (m: string, a: unknown, b: unknown) => yes(m, JSON.stringify(a) === JSON.stringify(b), `got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);

const NOW = Date.parse("2027-02-21T12:00:00Z");
const raw = (o: Record<string, unknown> = {}) => ({
  membershipId: 1, userId: 11, status: "ACTIVE", kind: "SUBSCRIPTION", cityIdentifier: "WAW", amountCents: 19950, currency: "pln", timeZone: "Europe/Warsaw",
  currentPeriodEnd: "2027-03-12T22:59:59.000Z", isMemberNow: true, renewalOff: false, nextChargeAt: "2027-03-12T22:59:59.000Z", nextChargeAmountCents: 19950,
  isPastDue: false, waitingOnBank: false, waitingOnBankUntil: null, phoneNumber: "+48600555142", memberEmail: "k@example.com", firstName: "Kacper", lastName: "Nowak",
  activationDate: "2027-01-12T10:00:00.000Z", price: 199, strikePoints: 0, cityIdentifierAndMemberId: "WAW1", ...o });
const row = (o: Record<string, unknown> = {}): WarsawRow => warsawRow(raw(o))!;
const blik = (o: Record<string, unknown> = {}) => row({ membershipId: 2, userId: 12, kind: "ONE_TIME_MONTH", nextChargeAt: null, nextChargeAmountCents: null, currentPeriodEnd: "2027-03-20T22:59:59.000Z", ...o });

console.log("money and rows");
eq("grosze are kept: 199.50 zł, not the list's whole 199", wView(row(), 19900, NOW).listPrice, "199.50 zł");
eq("the sort value keeps them too", row().priceDollars, 199.5);
const throws = (f: () => unknown) => { try { f(); return false; } catch { return true; } };
yes("a row from another city is an error, not a Warsaw member", throws(() => warsawRow(raw({ cityIdentifier: "ATX" }))));
yes("a row in another currency is an error", throws(() => warsawRow(raw({ currency: "usd" }))));
yes("POSITIVE CONTROL: the same row in złoty is fine", !throws(() => warsawRow(raw())));
eq("a backend without the endpoints is not ready", [backendIsReady({ data: [], limit: 1, page: 1, totalItems: 0 }), backendIsReady(null)], [false, false]);
eq("POSITIVE CONTROL: the new one is, even with no members", backendIsReady({ data: [], totalMatching: 0 }), true);

console.log("dates, in the member's own zone");
eq("a period ending 22:59:59Z is that day in Warsaw", day("2027-03-12T22:59:59.000Z", "Europe/Warsaw"), "Mar 12");
eq("half past eleven at night UTC is the next day there", day("2027-03-12T23:30:00.000Z", "Europe/Warsaw"), "Mar 13");
eq("another year is named", dayNear("2028-03-12T12:00:00Z", "Europe/Warsaw", NOW), "Mar 12, 2028");

console.log("next payment and chips");
const next = (r: WarsawRow) => wView(r, 19950, NOW).next.main;
eq("a card member shows their own charge date", next(row()), "Mar 12");
eq("a BLIK month shows Ends", next(blik()), "Ends Mar 20");
eq("a card member with renewal off shows Ends", next(row({ renewalOff: true, nextChargeAt: null })), "Ends Mar 12");
eq("waiting on the bank shows the deadline", next(row({ waitingOnBank: true, waitingOnBankUntil: "2027-02-23T01:00:00Z", nextChargeAt: null })), "Confirm by Feb 23");
eq("an ended BLIK month with no ended date uses its period", next(blik({ status: "CANCELED", isMemberNow: false, canceledAt: null })), "Ended Mar 20");
eq("custom price: a card member off the plan price", wView(row(), 19900, NOW).custom, true);
eq("  not one at it, and never a BLIK month", [wView(row(), 19950, NOW).custom, wView(blik({ amountCents: 100 }), 19950, NOW).custom], [false, false]);

console.log("status buttons");
const people = [row(), blik(), row({ membershipId: 3, renewalOff: true, nextChargeAt: null }), row({ membershipId: 4, waitingOnBank: true }), row({ membershipId: 5, status: "PAST_DUE", isPastDue: true }),
  row({ membershipId: 6, suspendedTo: "2027-02-25T00:00:00Z" }), row({ membershipId: 7, suspendedTo: "2027-02-20T00:00:00Z" }), blik({ membershipId: 8, status: "CANCELED", isMemberNow: false }), blik({ membershipId: 9, isMemberNow: false })];
eq("counts", wCounts(people, NOW), { current: 7, ending: 2, waiting: 1, pastdue: 1, suspended: 1, past: 2 });
eq("card and BLIK add up to Current", kindSplit(people), { card: 6, blik: 1 });
yes("every member is in Current or Past, never both", people.every((r) => inWTab(r, "current", NOW) !== inWTab(r, "past", NOW)));

console.log("1,000 members");
const many = Array.from({ length: 1000 }, (_, i) => wView(row({ membershipId: i + 1, userId: i + 1, lastName: `Nowak${i}`, amountCents: 10000 + i }), 19900, NOW));
const byPrice = sortRows(many, { key: "price", dir: "desc" }), last = pageOf(byPrice, 20);
eq("sorting and paging cover all of them", [pageOf(byPrice, 1).rows[0].listPrice, last.pages, last.rows.at(-1)!.listPrice, last.total], ["109.99 zł", 20, "100.00 zł", 1000]);
eq("the CSV has every one and a header", warsawCsv(many).trim().split("\r\n").length, 1001);
const line = warsawCsv([wView(row({ lastName: "Zieliński" }), 19900, NOW)]).split("\r\n")[1];
yes("a CSV price keeps the grosze, and the phone is not read as a formula", line.includes(",199.50,") && line.includes("'+48600555142"), line);

console.log("search");
const names = [row({ firstName: "Michał", lastName: "Zieliński" }), row({ membershipId: 9, userId: 99, lastName: "Lis", firstName: "Zofia" })].map((r) => ({ ...r, firstName: fold(r.firstName!), lastName: fold(r.lastName!) }));
eq("michal zielinski finds Michał Zieliński", searchMembers(names, fold("michal zielinski")).map((r) => r.membershipId), [1]);
eq("and so does the name typed in full", searchMembers(names, fold("Michał Zieliński")).map((r) => r.membershipId), [1]);

console.log("amounts typed in zł");
eq("199, 199.5, 199,50 and 199 zł", ["199", "199.5", "199,50", "199 zł"].map(grosze), [19900, 19950, 19950, 19900]);
eq("anything else is refused", ["", "abc", "1.999", "-5", "1 000"].map(grosze), [null, null, null, null, null]);
eq("the box opens with what it would send", [typed(19900), typed(19950), grosze(typed(19950))], ["199", "199.50", 19950]);
eq("under 2 zł is refused, 2 zł is not", [priceRefusalW(199, null), priceRefusalW(200, null), fineRefusalW(199, null), fineRefusalW(200, null)], ["The price must be at least 2.00 zł.", null, "The fine must be at least 2.00 zł.", null]);
eq("the upper limits", [priceRefusalW(100000, null), priceRefusalW(100001, null) !== null, fineRefusalW(50000, null), fineRefusalW(50001, null) !== null], [null, true, null, true]);
eq("a typed 19900 for 199 is caught", priceRefusalW(grosze("19900"), 19900), "The price must be at most 1000.00 zł. Check for a typo.");
yes("the price it already has is not sent", /already/.test(priceRefusalW(19900, 19900) ?? ""));
yes("the first price needs the confirmation", firstPriceRefusal(null, false) !== null && firstPriceRefusal(null, true) === null);
yes("and the confirmation cannot change an existing price", firstPriceRefusal(19900, true) !== null && firstPriceRefusal(19900, false) === null);

console.log("ending a membership");
const body409 = '{"message":"Stripe did not end this membership, so nothing was changed.","errorCode":"MEMBERSHIP_NOT_ENDED","statusCode":409}';
eq("the backend's refusal is recognised, other 409s are not", [isStripeRefusal(409, body409), isStripeRefusal(409, '{"errorCode":"OTHER"}'), isStripeRefusal(502, body409)], [true, false, false]);
const refused = endResult({ kind: "refused" }, { blik: false, stripeId: "sub_1Qw8abcdefgh2Lk" });
eq("Stripe refused: still active, still charging, a red Stripe row", [refused.title, refused.facts.map((f) => f.state), refused.allGood], ["Membership not ended", ["absent", "bad"], false]);
yes("  and the words say both", /still active and still being charged/.test(refused.note!) && /still charging/.test(refused.facts[1].text) && /sub_1Qw8…2Lk/.test(refused.note!));
const ended = endResult({ kind: "ended", gone: true }, { blik: false, stripeId: null });
eq("Stripe confirmed", [ended.title, ended.facts.map((f) => f.state), ended.allGood], ["Membership ended", ["ok", "ok"], true]);
eq("a BLIK month has nothing in Stripe to cancel", endResult({ kind: "ended", gone: true }, { blik: true, stripeId: null }).facts[1].state, "absent");
yes("only a clear yes is ever called ended", (["refused", "nothing", "unknown"] as const).every((kind) => endResult({ kind }, { blik: false, stripeId: null }).title !== "Membership ended") && endResult({ kind: "ended", gone: false }, { blik: false, stripeId: null }).title !== "Membership ended");
yes("the confirm names the paid date and no automatic refund", /paid to Mar 20 and is not refunded automatically/.test(endCopy(blik(), "Michał Zieliński", NOW)) && !/Stripe/.test(endCopy(blik(), "M", NOW)) && /Stripe immediately/.test(endCopy(row(), "K", NOW)));

console.log("other results");
const priced = memberPriceResult(18900, 18900);
eq("a member's new price never claims Stripe", [priced.title, priced.facts.map((f) => f.state)], ["Price changed", ["ok", "unknown"]]);
eq("a price that did not move is not changed", memberPriceResult(18900, 19900).title, "Price not changed");
eq("an unread price is not known", memberPriceResult(18900, null).facts[0].state, "unknown");
eq("city results", [cityResult("price", 19900, true, true).title, cityResult("fine", 2000, true, true).title, cityResult("fine", 2000, false, false).title, cityResult("price", 1, null, false).facts[0].state], ["Warsaw membership is on", "Strike fine set", "Strike fine not changed", "unknown"]);

console.log("BLIK months");
const months = [{ membershipId: 2, paidAt: "2027-02-20T10:00:00Z", amountCents: 19900, refundState: "NONE", refundedCents: 0 }, { membershipId: 2, paidAt: "2027-01-20T10:00:00Z", amountCents: 19900, refundState: "PARTIAL", refundedCents: 1050 }, { membershipId: 77, paidAt: "2026-12-20T10:00:00Z", amountCents: 19900, refundState: "NONE", refundedCents: 0 }];
const mine = monthsOf(months, 2);
eq("this membership's months, oldest first", monthsLabel(mine, "Europe/Warsaw", NOW), "2 · Jan 20, Feb 20");
eq("paid less refunded", paidLabel(mine), "387.50 zł (net of refunds)");
yes("an unreadable refund is said, not counted as none", /refunds could not be read/.test(paidLabel(monthsOf([{ ...months[0], refundState: "UNKNOWN", refundedCents: null }], 2))));

console.log("who may see and change Warsaw");
const R = "can_edit_warsaw_members";
const ryan = { email: "a@x", is_admin: true, [R]: true }, admin = { email: "b@x", is_admin: true, can_edit_memberships: true, can_access_membership: true };
const joao = { email: "c@x", city_identifier: "WAW", can_access_matchops: true, can_manage_players: true, [R]: true };
const other = { ...joao, [R]: false }, austin = { ...joao, city_identifier: "ATX", is_city_manager: true }, typo = { ...joao, city_identifier: "waw" };
const lead = withOpsLead({ email: "d@x", is_ops_lead: true }), viewer = { email: "e@x", can_access_membership: true };
// 2027-01-02: these cases are the rule once the page is open (the third argument). Until then it is the admin holder's alone.
eq("change: a holder, and the Warsaw account holding it", [ryan, joao].map((r) => canEditWarsawMembers(r, null, true)), [true, true]);
eq("  not another admin, an Ops lead, a viewer, the other Warsaw account, Austin's manager or a mistyped city", [admin, lead, viewer, other, austin, typo].map((r) => canEditWarsawMembers(r, null, true)), [false, false, false, false, false, false]);
eq("  nor the E2E account, by email or by flag", [canEditWarsawMembers({ ...ryan, email: E2E_SERVICE_EMAIL }, null, true), canEditWarsawMembers({ ...ryan, is_service_account: true }, null, true)], [false, false]);
eq("  nor anyone before the migration", canEditWarsawMembers({ email: "a@x", is_admin: true }, null, true), false);
eq("see: staff who open Members, and the Warsaw account", [admin, lead, viewer, joao].map((r) => canSeeWarsawMembers(r, null, true)), [true, true, true, true]);
eq("  not the other Warsaw account or a city manager", [other, austin].map((r) => canSeeWarsawMembers(r, null, true)), [false, false]);
const everyone = [ryan, admin, lead, viewer, joao, other, austin, typo];
eq("before it is open, only the admin holder sees it", everyone.map((r) => canSeeWarsawMembers(r, null, false)), [true, false, false, false, false, false, false, false]);
eq("  and only they may change it", everyone.map((r) => canEditWarsawMembers(r, null, false)), [true, false, false, false, false, false, false, false]);
eq("  a View as by them shows the viewed person's page: theirs if they will have it, nothing if not", [joao, other, austin].map((r) => canSeeWarsawMembers({ ...r, [WARSAW_PREVIEW_KEY]: true }, null, false)), [true, false, false]);
yes("the Warsaw account gets Warsaw only", warsawOnly(joao) && !warsawOnly(ryan));
const route = (p: string) => assertConfinedRoute(joao, `https://x.test${p}`).ok;
eq("and the server refuses it the US list", ["/api/membership/members", "/api/membership/members/5", "/api/membership/warsaw", "/api/membership/warsaw/actions"].map(route), [false, false, true, true]);
eq("the right opens nothing else for it", [can(joao, "membership"), can(joao, "editMemberships"), can(joao, "finance")], [false, false, false]);

// sections.tsx pulls in the browser's database client, which needs an address to exist. Nothing is fetched.
process.env.NEXT_PUBLIC_SUPABASE_URL ??= "https://x.test"; process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??= "x";
const { visibleSections } = require("../src/app/(internal)/match-ops/sections") as typeof import("../src/app/(internal)/match-ops/sections");
const menu = (r: Record<string, unknown>) => visibleSections(r as never).some((x) => x.key === "members");
eq("Members is in the menu for the Warsaw account holding the right, not for the other one", [menu(joao), menu(other), menu(admin), menu({ ...joao, [WARSAW_PREVIEW_KEY]: true })], [WARSAW_OPEN, false, true, true]);

console.log("source (an HTTP boundary): every Warsaw route asks the gate, and changes ask for the right");
const src = (f: string) => readFileSync(`src/app/api/membership/warsaw/${f}`, "utf8");
eq("reads ask to see, the change route asks to edit", [/authenticateWarsaw\(req, "see"\)/.test(src("route.ts")), /authenticateWarsaw\(req, "see"\)/.test(src("[membershipId]/route.ts")), /authenticateWarsaw\(req, "edit"\)/.test(src("actions/route.ts"))], [true, true, true]);
eq("four status labels from the design", W_TABS.slice(0, 4).map((t) => t.label), ["Current", "Ending", "Waiting on bank", "Past due"]);
yes("zł everywhere", zl(0) === "0.00 zł");

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log("  FAILED", f); process.exit(1); }
