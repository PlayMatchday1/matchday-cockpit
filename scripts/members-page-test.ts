import "server-only"; // no-op under --conditions=react-server
// THE MEMBERS PAGE — its rules, tested where they live (src/lib/membersPageModel.ts).
//   NODE_OPTIONS=--conditions=react-server npx tsx scripts/members-page-test.ts
//
// A money-and-membership screen: it ends memberships, re-prices them and sets city prices. Every
// assertion below is on a COMPUTED value; the three source checks at the end exist only where an
// HTTP boundary makes the behaviour unobservable here, and each asserts the negative as well.

import { readFileSync } from "node:fs";
import {
  searchMembers, searchSummary, tabCounts, inTab, tabRows, pageOf, nextCell, statusChip, isCustomPrice,
  listPriceLabel, nextFirstLabel, membersCsv, planPriceRefusal, strikeFineRefusal, strikeFineTaxLine,
  durationDays, durationLabel, personTag, paidByMembership, rowView, sortRows, defaultSort, pageList, rangeLabel, PAGE_SIZE, CSV_HEADERS,
  membersStrikeControl, gateStrikeRemove, strikeRemoveFacts, finalCharge, finalChargeLine, commentRefusal, twoFacts, factsFromVerdict, endConfirmCopy,
  STRIKE_BACKEND_FIX_LIVE, STRIKE_REMOVE_OFF_REASON, type MemberRow, type RowStripe,
  ALL_CITIES, cityPills, memberCityName, CANCEL_COL_TABS, sortRows as sortAll,
} from "../src/lib/membersPageModel";
import { priceRefusal, endRefusal, centsFromDollars } from "../src/lib/membershipAdminModel";
import { isFakeAccountEmail } from "../src/lib/membershipStats";
import { strikeControl } from "../src/lib/playerLookupModel";
import { planSubEnds, endRowFrom, isEndCandidate } from "../src/lib/stripeSubEnds";

let pass = 0, fail = 0;
const ok = (n: string) => { pass++; console.log(`  ok  ${n}`); };
const bad = (n: string, d = "") => { fail++; console.log(`  XX  ${n} ${d}`); };
const is = (n: string, got: unknown, want: unknown) =>
  (JSON.stringify(got) === JSON.stringify(want) ? ok(n) : bad(n, `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`));
const yes = (n: string, c: boolean, d = "") => (c ? ok(n) : bad(n, d));

// 2026-11-13 18:00 Chicago (CST, UTC-6).
const NOW = Date.parse("2026-11-14T00:00:00Z");
const M = (o: Partial<MemberRow>): MemberRow => ({
  membershipId: 1, userId: 1, city: "ATX", slug: "ATX1", firstName: "Kofi", lastName: "Mensah", email: "kofi.m@example.com",
  phone: "+15125550142", status: "ACTIVE", priceDollars: 66, activationDate: "2024-03-01T15:00:00Z", canceledAt: null,
  cancelReason: null, comment: null, suspendedTo: null, strikePoints: 0, absentOwed: 0, ...o,
});

const ROWS: MemberRow[] = [
  M({ membershipId: 1, userId: 1 }),
  M({ membershipId: 2, userId: 2, firstName: "David", lastName: "Garcia", email: "dgarcia@example.com", priceDollars: 59, phone: "+19565550119" }),
  M({ membershipId: 3, userId: 3, city: "HOU", slug: "HOU3", firstName: "Maria", lastName: "Garcia", email: "maria.g@example.com", phone: "+17135550100" }),
  M({ membershipId: 4, userId: 4, city: "HOU", slug: "HOU4", firstName: "Luis", lastName: "Garcia", email: "luis.garcia@example.com", status: "CANCELED", canceledAt: "2026-08-31T20:00:00Z" }),
  M({ membershipId: 5, userId: 5, firstName: "Hudson", lastName: "Reyes", email: "hudson.r@example.com", canceledAt: "2026-10-31T21:00:00Z", strikePoints: 1, absentOwed: 12 }),
  M({ membershipId: 6, userId: 6, firstName: "Blake", lastName: "Turner", status: "PAST_DUE", email: "blake.t@example.com" }),
  M({ membershipId: 7, userId: 7, firstName: "Bryan", lastName: "Ortiz", suspendedTo: "2026-11-20T00:00:00Z", strikePoints: 4, email: "bryan.o@example.com" }),
  M({ membershipId: 8, userId: 8, firstName: "Comp", lastName: "Player", status: "ADDED_FROM_ADMIN", email: "comp@example.com" }),
  // A rejoin: user 9 holds a CANCELED row and a newer ACTIVE one.
  M({ membershipId: 9, userId: 9, city: "DFW", firstName: "Ana", lastName: "Lopez", email: "ana@example.com", status: "CANCELED", activationDate: "2024-01-01T00:00:00Z", canceledAt: "2024-06-01T00:00:00Z" }),
  M({ membershipId: 10, userId: 9, city: "DFW", firstName: "Ana", lastName: "Lopez", email: "ana@example.com", activationDate: "2025-02-01T00:00:00Z" }),
];

console.log("\n— search covers every city and every status, whatever the picker says (frame 6) —");
const g = searchMembers(ROWS, "garcia");
is("'garcia' finds the three Garcias", g.map((r) => r.membershipId).sort(), [2, 3, 4]);
is("  and they span two cities", [...new Set(g.map((r) => r.city))].sort(), ["ATX", "HOU"]);
yes("  and a PAST member is among them", g.some((r) => r.status === "CANCELED"));
is("the summary line names counts and the picked city", searchSummary(g, "Austin"), "3 members in 2 cities · Austin selected");
is("CONTROL: a city other than the picker's is reachable on its own", searchMembers(ROWS, "maria").map((r) => r.city), ["HOU"]);
is("two words must both match (first and last name)", searchMembers(ROWS, "luis garcia").map((r) => r.membershipId), [4]);
is("a phone fragment matches the digits whatever the formatting", searchMembers(ROWS, "(956) 555").map((r) => r.membershipId), [2]);
is("email matches", searchMembers(ROWS, "hudson.r@").map((r) => r.membershipId), [5]);
is("a rejoined player appears once, as the live membership", searchMembers(ROWS, "lopez").map((r) => r.membershipId), [10]);
is("no match is an empty list…", searchMembers(ROWS, "zzzzqq"), []);
yes("  …CONTROL: the same function on a real name in the same rows is not empty", searchMembers(ROWS, "kofi").length === 1);
is("one character is not a search", searchMembers(ROWS, "g"), []);
is("a comped member is findable (nothing hides ADDED_FROM_ADMIN)", searchMembers(ROWS, "comp player").map((r) => r.status), ["ADDED_FROM_ADMIN"]);

console.log("\n— tabs: Cancelling, Past due and Suspended are views inside Current —");
const atx = ROWS.filter((r) => r.city === "ATX");
is("counts for Austin (rows 1, 2, 5, 6, 7, 8)", tabCounts(atx, NOW), { current: 6, cancelling: 1, pastdue: 1, retriesended: 0, suspended: 1, past: 0 });
// PAST DUE SPLIT (2026-12-01): retrying stays in Past due; Stripe giving up moves the row to Retries ended only.
{
  const pd = (state: "retrying" | "retries_ended", stripeStatus: string) => ({ state, stripeStatus, attempts: 1, nextRetryAt: null, failedAt: "2026-12-01T05:00:00Z", amountCents: 7199, failureCode: "insufficient_funds" });
  const retrying = M({ status: "PAST_DUE", pastDue: pd("retrying", "past_due") });
  const ended = M({ status: "PAST_DUE", pastDue: pd("retries_ended", "past_due") });
  yes("a member Stripe is retrying is in Past due", inTab(retrying, "pastdue", NOW) && !inTab(retrying, "retriesended", NOW));
  yes("a member Stripe stopped retrying is in Retries ended and not in Past due", inTab(ended, "retriesended", NOW) && !inTab(ended, "pastdue", NOW));
  yes("CONTROL: a mirror PAST_DUE with no Stripe facts stays in Past due", inTab(ROWS[5], "pastdue", NOW));
}
yes("a cancelling member is also Current (frame 1 lists Hudson there)", inTab(ROWS[4], "current", NOW) && inTab(ROWS[4], "cancelling", NOW));
yes("CONTROL: a member without a cancel date is not Cancelling", !inTab(ROWS[0], "cancelling", NOW));
yes("a suspension in the past is not Suspended", !inTab(M({ suspendedTo: "2026-11-01T00:00:00Z" }), "suspended", NOW));
yes("a comped member is Current", inTab(ROWS[7], "current", NOW));
yes("Past is CANCELED only", inTab(ROWS[3], "past", NOW) && !inTab(ROWS[3], "current", NOW));
is("a tab is one city", tabRows(ROWS, "HOU", "current", NOW).map((r) => r.membershipId), [3]);

/* ADDED 2026-11-16 (Ryan): city pills. Each count is that city's Current tab count; All cities first. */
const nm = (id: string) => memberCityName(id, (x) => ({ ATX: "Austin", HOU: "Houston" } as Record<string, string>)[x] ?? null);
const pills = cityPills(ROWS, NOW, nm);
for (const c of pills.cities) is(`  ${c.name}'s pill equals its Current tab`, c.count, tabRows(ROWS, c.identifier, "current", NOW).length);
is("  All cities is the sum of the pills, and the All cities Current tab", pills.all, tabRows(ROWS, ALL_CITIES, "current", NOW).length);
yes("  pills are biggest first", pills.cities.every((c, i, a) => i === 0 || a[i - 1].count >= c.count));
const withNyc = cityPills([...ROWS, M({ membershipId: 90, userId: 90, city: "NYC" }), M({ membershipId: 91, userId: 91, city: "WAW", status: "CANCELED", canceledAt: "2026-01-01T00:00:00Z" })], NOW, nm);
/* CHANGED 2026-11-17 (Ryan): NYC is not a MatchDay city. The route passes MatchDay rows only, so NYC
 * gets no pill there; cityPills itself still names a city it is given, by its id when unmapped. */
yes("  a city it is given gets a pill, an unmapped one named by its id", withNyc.cities.some((c) => c.identifier === "NYC" && c.name === "NYC" && c.count === 1));
yes("  CONTROL: a city with no Current members gets none", !withNyc.cities.some((c) => c.identifier === "WAW") && withNyc.cities.length > 0);
yes("All cities' tab spans cities", new Set(tabRows(ROWS, ALL_CITIES, "current", NOW).map((r) => r.city)).size > 1);
/* ADDED 2026-11-16 (Ryan): cancel columns on Cancelling and Past only, each sortable. */
is("cancel columns show on Cancelling and Past only", CANCEL_COL_TABS, ["cancelling", "past"]);
const cx = [M({ membershipId: 81, canceledAt: "2026-10-02T00:00:00Z", cancelReason: "Too expensive", comment: "b" }),
  M({ membershipId: 82, canceledAt: null, cancelReason: null, comment: null }),
  M({ membershipId: 83, canceledAt: "2026-09-02T00:00:00Z", cancelReason: "Moved away", comment: "a" })]
  .map((r) => ({ ...r, ...rowView(r, undefined, null, NOW, 6650) }));
is("  Cancel date sorts, blanks last", sortAll(cx, { key: "canceled", dir: "asc" }).map((r) => r.membershipId), [83, 81, 82]);
is("  Cancel reason sorts, blanks last", sortAll(cx, { key: "reason", dir: "asc" }).map((r) => r.membershipId), [83, 81, 82]);
is("  Comment sorts, blanks last even descending", sortAll(cx, { key: "comment", dir: "desc" }).map((r) => r.membershipId), [81, 83, 82]);
is("  City sorts by name", sortAll([{ ...cx[0], city: "HOU", cityName: "Houston" }, { ...cx[2], city: "ATX", cityName: "Austin" }], { key: "city", dir: "asc" }).map((r) => r.city), ["ATX", "HOU"]);
// CHANGED 2026-11-16: the page size went from 25 to 50 (Ryan), so this case passes its old size of 25
// explicitly; the 50 case below it is new.
const pg = pageOf(Array.from({ length: 51 }, (_, i) => i), 3, 25);
is("paging: page 3 of 51 rows is the last row", [pg.rows, pg.page, pg.pages, pg.total], [[50], 3, 3, 51]);
const pg50 = pageOf(Array.from({ length: 101 }, (_, i) => i), 3);
is("paging at 50: page 3 of 101 rows is the last row", [pg50.rows, pg50.page, pg50.pages, pg50.total], [[100], 3, 3, 101]);
is("paging: a page past the end is clamped", pageOf([1, 2], 9).page, 1);

console.log("\n— the Next column comes from evidence only —");
is("the billing rule: the 1st of next month in Chicago", nextFirstLabel(NOW), "Dec 1");
is("  across a year end", nextFirstLabel(Date.parse("2026-12-15T18:00:00Z")), "Jan 1, 2027");
is("  CONTROL: 23:30 on Nov 30 in Chicago is still November", nextFirstLabel(Date.parse("2026-12-01T05:30:00Z")), "Dec 1");
/* CHANGED 2026-11-16 (Ryan): Next payment is the date only; the price moved to its own column. The two
 * assertions that read the price from nextCell's sub now read it from listPriceLabel, the Price column. */
is("an active member: Dec 1, the date only", nextCell(ROWS[0], undefined, NOW, 6650), { main: "Dec 1", sub: null, tone: "plain", at: "2026-12-01T06:00:00Z" });
is("the Price column: the plan price", listPriceLabel(ROWS[0], 6650), "$66.50");
is("a custom price shows whole dollars", listPriceLabel(ROWS[1], 6650), "$59");
yes("…and is marked Custom price", isCustomPrice(ROWS[1], 6650) && statusChip(ROWS[1], NOW, 6650)?.label === "Custom price");
yes("CONTROL: a plan-priced member is not", !isCustomPrice(ROWS[0], 6650) && statusChip(ROWS[0], NOW, 6650) === null);
is("with no plan read, the list does not guess cents", listPriceLabel(ROWS[0], null), "$66");
const sched: RowStripe = { cancelAtPeriodEnd: true, currentPeriodEnd: "2026-12-01T05:59:59Z", endReadAt: "2026-11-13T09:15:00Z" };
is("cancelling with Stripe scheduled: Ends Nov 30 (the last second of November, Chicago)", nextCell(ROWS[4], sched, NOW, 6650).main, "Ends Nov 30");
is("cancel_at wins when set", nextCell(ROWS[4], { cancelAt: "2026-12-15T12:00:00Z" }, NOW, 6650).main, "Ends Dec 15");
is("cancelling, read but not scheduled: says so, no date", nextCell(ROWS[4], { cancelAtPeriodEnd: false, endReadAt: "2026-11-13T09:15:00Z" }, NOW, 6650),
  { main: "Cancelling", sub: "Stripe not scheduled", tone: "warn", at: null });
is("cancelling, never read: says so, no date", nextCell(ROWS[4], undefined, NOW, 6650).sub, "end not read from Stripe yet");
// CHANGED 2026-11-16 (Ryan): past due shows the next retry date, the failed charge underneath.
is("past due: Stripe's next retry, the failed charge underneath", nextCell(ROWS[5], { failedAt: "2026-11-01T11:00:00Z", failedAmountCents: 7199, nextRetryAt: "2026-11-16T12:00:00Z" }, NOW, 6650),
  { main: "Retries Nov 16", sub: "Failed Nov 1 · $71.99", tone: "bad", at: "2026-11-16T12:00:00Z" });
is("past due with no retry scheduled says so, no date", nextCell(ROWS[5], { failedAt: "2026-11-01T11:00:00Z", failedAmountCents: 7199, nextRetryAt: null }, NOW, 6650).main, "No retry scheduled");
is("past: Stripe's end date beats MatchDay's", nextCell(ROWS[3], { endedAt: "2026-09-01T04:59:59Z" }, NOW, 6650).main, "Ended Aug 31");
is("past, another year: the year is shown", nextCell(ROWS[8], undefined, NOW, 6650).main, "Ended May 31, 2024");
// CHANGED 2026-11-16 (Ryan): $0 members read "No charge"; a comp is one.
is("a comp has no charge", nextCell(ROWS[7], undefined, NOW, 6650).main, "No charge");
is("a $0 member has no charge", nextCell(M({ priceDollars: 0 }), undefined, NOW, 6650), { main: "No charge", sub: null, tone: "muted", at: null });
is("CONTROL: a $66 member has a Dec 1 charge", nextCell(M({}), undefined, NOW, 6650).main, "Dec 1");
is("cancelling: the end date, labelled", nextCell(ROWS[4], { cancelAt: "2027-01-01T05:59:59Z" }, NOW, 6650).main, "Ends Dec 31");

console.log("\n— duration, tags and paid since start —");
is("duration: under 60 days in days", durationLabel(59), "59 days");
is("  one day is singular", durationLabel(1), "1 day");
is("  60 days is 1 month (whole months only)", durationLabel(60), "1 mo");
is("  224 days is 7 months", durationLabel(224), "7 mo");
is("  23 months stays months", durationLabel(730), "23 mo");
is("  two years and more: years and months", durationLabel(1000), "2 yr 8 mo");
is("  an exact two years has no months part", durationLabel(731), "2 yr");
is("a current member's duration runs to now", durationDays(M({ activationDate: "2026-11-01T00:00:00Z" }), undefined, NOW), 13);
is("a past member's duration runs to Stripe's end, not to now", durationDays(ROWS[3], { endedAt: "2024-04-01T15:00:00Z" }, NOW), 31);
is("  without Stripe's end, to MatchDay's cancel date", durationDays(ROWS[8], undefined, NOW), 152);
is("@playmatchday.com is Staff", personTag("ryan@playmatchday.com"), "Staff");
/* CHANGED 2026-11-16 (Ryan): @matchday.com accounts are fake players, not members. There is no Test
 * tag; loadMemberRows drops them before any tab, search, count or CSV (membershipStats isFakeAccountEmail). */
is("@matchday.com gets no tag (it never reaches the page)", personTag("qa+1@MatchDay.com"), null);
yes("@matchday.com is a fake account", isFakeAccountEmail("qa+1@MatchDay.com"));
yes("  CONTROL: @playmatchday.com is not (staff stay listed)", !isFakeAccountEmail("ryan@playmatchday.com"));
yes("  CONTROL: an ordinary address is not", !isFakeAccountEmail("hudson@gmail.com") && !isFakeAccountEmail(null));
is("CONTROL: a player is neither", personTag("kofi.m@example.com"), null);
is("CONTROL: a lookalike domain is neither", personTag("x@notmatchday.com"), null);
const paid = paidByMembership({
  invoices: [{ membershipId: 5, cents: 7199, paymentIntent: "pi_a" }, { membershipId: 5, cents: 7199, paymentIntent: "pi_b" }, { membershipId: 6, cents: 0, paymentIntent: null }],
  reversals: [{ paymentIntent: "pi_b", cents: -7199 }, { paymentIntent: "pi_a", cents: -7199 }, { paymentIntent: "pi_a", cents: 7199 }, { paymentIntent: "pi_other", cents: -500 }],
});
is("paid: invoices summed, a refund and a lost dispute taken off, a won dispute added back", paid.get(5), 7199);
is("  a reversal on a charge that is not a membership invoice touches nothing", [...paid.keys()].sort(), [5, 6]);
is("  a $0 member has paid $0, not nothing", paid.get(6), 0);
const rv = rowView(M({ email: "x@playmatchday.com", priceDollars: 59 }), undefined, 14398, NOW, 6650);
is("rowView carries the tag, the custom price and the paid total", [rv.tag, rv.custom, rv.listPrice, rv.paidCents], ["Staff", true, "$59", 14398]);

console.log("\n— sorting covers the whole tab, then pages —");
const many = Array.from({ length: 120 }, (_, i) => M({ membershipId: i + 1, userId: i + 1, firstName: `P${String(120 - i).padStart(3, "0")}`, activationDate: new Date(Date.parse("2025-01-01T00:00:00Z") + i * 86_400_000).toISOString(), strikePoints: i % 5 }));
const vMany = many.map((r) => ({ ...r, ...rowView(r, undefined, r.membershipId * 100, NOW, 6650) }));
is("the page size is 50", PAGE_SIZE, 50);
is("default: Since, oldest first", defaultSort("current"), { key: "since", dir: "asc" });
is("Past opens on its most recent ends", defaultSort("past"), { key: "next", dir: "desc" });
const byName = sortRows(vMany, { key: "member", dir: "asc" });
is("sorted by name, page 3 starts at the 101st name of the WHOLE tab", pageOf(byName, 3).rows[0].name, "P101 Mensah");
is("  descending flips it", sortRows(vMany, { key: "member", dir: "desc" })[0].name, "P120 Mensah");
is("sorted by paid, highest first", sortRows(vMany, { key: "paid", dir: "desc" })[0].paidCents, 12000);
is("sorted by since, newest first", sortRows(vMany, { key: "since", dir: "desc" })[0].membershipId, 120);
const withEmpty = [{ ...vMany[0], paidCents: null }, vMany[1], vMany[2]];
is("an empty value sorts last ascending…", sortRows(withEmpty, { key: "paid", dir: "asc" }).map((r) => r.membershipId), [2, 3, 1]);
is("  …and last descending", sortRows(withEmpty, { key: "paid", dir: "desc" }).map((r) => r.membershipId), [3, 2, 1]);
is("ties keep the membership id order, so a page never reshuffles", sortRows(vMany, { key: "strikes", dir: "asc" }).slice(0, 3).map((r) => r.membershipId), [1, 6, 11]);
const nexts = [ROWS[0], ROWS[4], ROWS[7]].map((r) => ({ ...r, ...rowView(r, r.membershipId === 5 ? { cancelAt: "2026-11-30T12:00:00Z" } : undefined, 0, NOW, 6650) }));
is("sorted by next payment: Ends Nov 30 before Dec 1, No charge last", sortRows(nexts, { key: "next", dir: "asc" }).map((r) => r.next.main), ["Ends Nov 30", "Dec 1", "No charge"]);
is("the range label", rangeLabel(1, 167), "1–50 of 167");
is("  the last page", rangeLabel(4, 167), "151–167 of 167");
is("page buttons with gaps", pageList(6, 12), [1, null, 4, 5, 6, 7, 8, null, 12]);
is("  CONTROL: a short list has no gaps", pageList(1, 3), [1, 2, 3]);
is("search is no longer capped at 50 results", searchMembers(many, "mensah").length, 120);

console.log("\n— the cancel callout's last charge is the final one still to come —");
const paidNov1 = { cents: 7199, at: "2026-11-01T11:02:00Z" };
// 41910's shape: cancel_at_period_end, end == period end → no renewal left; the final charge was Nov 1.
const f41910 = finalCharge("2026-12-01T04:59:59Z", "2026-12-01T04:59:59Z", 6650, paidNov1);
is("ends Nov 30 (end = period end): the final charge is the one paid Nov 1", finalChargeLine(f41910), "Last charge $71.99 (incl. tax) on Nov 1");
// 39534's shape: cancel_at a month past the period end → the Dec 1 renewal is the final charge.
const f39534 = finalCharge("2027-01-01T04:59:59Z", "2026-12-01T04:59:59Z", 6650, paidNov1);
is("ends Dec 31 (end after the period end): the Dec 1 renewal is the final charge", finalChargeLine(f39534), "Last charge $66.50 + tax on Dec 1, still to come");
is("  the renewal date is the period end, not the cancel day", f39534.kind === "upcoming" && f39534.at, "2026-12-01T04:59:59Z");
is("the 05:59:59Z boundary names the same day", finalChargeLine(finalCharge("2027-01-01T05:59:59Z", "2026-12-01T05:59:59Z", 6650, paidNov1)), "Last charge $66.50 + tax on Dec 1, still to come");
is("an end a few seconds off the period end is not a renewal", finalCharge("2026-12-01T05:00:10Z", "2026-12-01T04:59:59Z", 6650, paidNov1).kind, "paid");
is("no Stripe end at all: unknown, not a guess", finalChargeLine(finalCharge(null, "2026-12-01T04:59:59Z", 6650, paidNov1)), "Last charge unknown");
is("an upcoming renewal with no price read says so", finalChargeLine(finalCharge("2027-01-01T04:59:59Z", "2026-12-01T04:59:59Z", null, null)), "Last charge the current price + tax on Dec 1, still to come");

console.log("\n— no write without a reason —");
const live = { id: 5, statusRaw: "ACTIVE", stripeSubscriptionId: "sub_x", canceledAt: null, price: 6650 };
yes("End refuses an empty reason", endRefusal(live, "") !== null);
yes("End refuses whitespace", endRefusal(live, "   ") !== null);
is("CONTROL: End accepts a real reason", endRefusal(live, "Moving"), null);
yes("a comment cannot be cleared", commentRefusal("", "Asked to cancel") !== null);
yes("…or blanked with spaces", commentRefusal("   ", "Asked to cancel") !== null);
yes("an unchanged comment is not sent", commentRefusal("Asked to cancel", "Asked to cancel ") !== null);
is("CONTROL: a new comment is allowed", commentRefusal("Moved to Dallas", "Asked to cancel"), null);
is("CONTROL: a first comment on an empty one is allowed", commentRefusal("First note", null), null);

console.log("\n— strike Remove: one switch, both states checked explicitly —");
/* FLIPPED ON 2026-11-13 (backend v407/v408, per Ryan). Every off-state assertion below is the one this
 * suite carried while the switch was off, now called with live=false explicitly, so turning the switch
 * back off is still covered; the on-state assertions are new. */
const removable = strikeControl({ id: 38035, penaltyPoint: 1, active: true }, "2026-12-30T00:00:00Z", NOW);
yes("PRECONDITION: Player Lookup's own rule would allow this strike", removable.enabled);
yes("the switch is ON in this build", STRIKE_BACKEND_FIX_LIVE === true);
const gated = membersStrikeControl(removable, false);
yes("OFF: Remove is disabled on the Members page", gated.enabled === false);
is("OFF:   and says why", gated.why, STRIKE_REMOVE_OFF_REASON);
const onCtl = membersStrikeControl(removable, true);
is("ON: Remove is enabled on the Members page, labelled Remove", [onCtl.enabled, onCtl.label], [true, "Remove"]);
is("ON: and the build's default is the ON state", membersStrikeControl(removable), onCtl);
yes("an expired strike stays disabled for its own reason, switch on", membersStrikeControl(strikeControl({ id: 1, penaltyPoint: 1, active: true }, "2026-11-01T00:00:00Z", NOW), true).enabled === false);
const pl = gateStrikeRemove(removable, false);
is("OFF: Player Lookup's Remove is disabled and keeps its own label", [pl.enabled, pl.label, pl.why], [false, "Remove 1", STRIKE_REMOVE_OFF_REASON]);
is("CONTROL: the gate changes nothing but enabled and why", { ...pl, enabled: removable.enabled, why: removable.why }, removable);
is("ON: Player Lookup's control is exactly its own rule", gateStrikeRemove(removable, true), removable);
is("OFF: the fine's tax line names the city rate", strikeFineTaxLine(8.25, false), "plus 8.25% tax · clears strikes and suspension");
is("ON: the fine has no tax", strikeFineTaxLine(8.25), "no tax · clears strikes and suspension");

console.log("\n— a strike removal's result is the route's read-back, never the status code —");
const sr = (st: string, b: [number, boolean], a: [number, boolean]) =>
  strikeRemoveFacts(true, { status: st, before: { activeStrikes: b[0], isSuspended: b[1] }, after: { activeStrikes: a[0], isSuspended: a[1] } });
is("LANDED, suspension lifted", sr("LANDED", [4, true], [3, false]).facts, [{ who: "MatchDay", state: "ok", text: "4 → 3 of 4 points · suspension lifted" }]);
is("LANDED, still suspended", sr("LANDED", [5, true], [4, true]).facts[0].text, "5 → 4 of 4 points · still suspended");
is("NOT APPLIED is red", sr("NOT APPLIED", [2, false], [2, false]).facts[0].state, "bad");
is("UNKNOWN is unknown, not ok", sr("UNKNOWN", [2, false], [2, false]).facts[0].state, "unknown");
is("a refused request shows the server's reason", strikeRemoveFacts(false, { error: "A reason is required" }).facts[0], { who: "MatchDay", state: "bad", text: "A reason is required" });
is("an ambiguous failure is unknown", strikeRemoveFacts(false, { error: "timeout", ambiguous: true }).facts[0].state, "unknown");

console.log("\n— price edits refuse invalid input —");
is("dollars to cents", centsFromDollars("66.50"), 6650);
is("three decimals is not a price", centsFromDollars("66.505"), null);
is("letters are not a price", centsFromDollars("abc"), null);
yes("member price: fractional cents refused", priceRefusal(live, 6650.5) !== null);
yes("member price: negative refused", priceRefusal(live, -100) !== null);
yes("member price: the same price refused", priceRefusal(live, 6650) !== null);
yes("member price: a closed membership refused", priceRefusal({ ...live, statusRaw: "CANCELED" }, 5900) !== null);
is("CONTROL: member price: a real change allowed", priceRefusal(live, 5900), null);
yes("city price: below the floor refused", planPriceRefusal(400, 6650) !== null);
yes("city price: above the ceiling refused (the $4,900 typo)", planPriceRefusal(490000, 6650) !== null);
yes("city price: unchanged refused", planPriceRefusal(6650, 6650) !== null);
yes("city price: no number refused", planPriceRefusal(null, 6650) !== null);
is("CONTROL: city price: $69.00 allowed", planPriceRefusal(6900, 6650), null);
is("strike fine: $20 is 2000 cents", strikeFineRefusal("20", 1500), { cents: 2000, why: null });
is("strike fine: a leading $ is fine", strikeFineRefusal("$25", 2000).cents, 2500);
for (const v of ["20.50", "0", "101", "-5", "abc", "", "1e2"]) yes(`strike fine: "${v}" refused`, strikeFineRefusal(v, 2000).why !== null);
yes("strike fine: unchanged refused", strikeFineRefusal("20", 2000).why !== null);
is("CONTROL: strike fine: the bounds themselves are allowed", [strikeFineRefusal("1", 2000).why, strikeFineRefusal("100", 2000).why], [null, null]);

console.log("\n— two facts after end and change price (frame 5) —");
const endOk = factsFromVerdict("end", { status: "LANDED", verdict: { row: "moved", stripe: "moved", subscriptionId: "sub_1PxQ7Hd" } }, { reason: "Moving" });
is("end, both moved: two ✓ facts", endOk.facts.map((f) => [f.who, f.state]), [["MatchDay", "ok"], ["Stripe", "ok"]]);
is("  titled as done", endOk.title, "Membership ended");
yes("  MatchDay says CANCELED and the reason was saved", /CANCELED · reason saved/.test(endOk.facts[0].text));
const endSwallowed = factsFromVerdict("end", { status: "LANDED", verdict: { row: "moved", stripe: "unchanged", subscriptionId: "sub_live" } });
is("end, Stripe swallowed: MatchDay ✓ and Stripe ✕", endSwallowed.facts.map((f) => f.state), ["ok", "bad"]);
yes("  the Stripe fact names the subscription to fix by hand", endSwallowed.facts[1].text.includes("sub_live") && /STILL LIVE/.test(endSwallowed.facts[1].text));
yes("  and the whole result is not good", endSwallowed.allGood === false);
is("end, row did not move: MatchDay ✕", factsFromVerdict("end", { status: "NOT APPLIED", verdict: { row: "unchanged", stripe: "unchanged", subscriptionId: "sub_x" } }).facts[0].state, "bad");
is("end on a comp: Stripe is absent, not a failure", factsFromVerdict("end", { status: "LANDED", verdict: { row: "moved", stripe: "absent", subscriptionId: null } }).allGood, true);
is("end, Stripe unreadable: unknown, not ✓", factsFromVerdict("end", { status: "LANDED", verdict: { row: "moved", stripe: "unreadable", subscriptionId: "sub_x" } }).facts[1].state, "unknown");
is("end, no verdict at all: MatchDay unknown", factsFromVerdict("end", { status: "UNKNOWN" }).facts[0].state, "unknown");
const priceOk = factsFromVerdict("price", { status: "LANDED", verdict: { row: "moved", stripe: "moved", subscriptionId: "sub_p" } }, { cents: 5900 });
is("price, both moved: two ✓", priceOk.facts.map((f) => f.state), ["ok", "ok"]);
yes("  MatchDay names the new amount", priceOk.facts[0].text.includes("$59.00"));
const priceSwallowed = factsFromVerdict("price", { status: "LANDED", verdict: { row: "moved", stripe: "unchanged", subscriptionId: "sub_p" } }, { cents: 5900 });
yes("price, Stripe still old: ✕ with the id", priceSwallowed.facts[1].state === "bad" && priceSwallowed.facts[1].text.includes("sub_p"));
is("a strike fine has one fact, MatchDay's", twoFacts("fine", "moved", "absent", null, { cents: 2500 }).facts.map((f) => f.who), ["MatchDay"]);
is("the city plan has two", twoFacts("plan", "moved", "moved", "price_new", { cents: 6900 }).facts.map((f) => f.who), ["MatchDay", "Stripe"]);
yes("end confirm says immediate and no refund", /immediately/.test(endConfirmCopy("Hudson Reyes", false, null)) && /No refund/.test(endConfirmCopy("Hudson Reyes", false, null)));
yes("  and names the player's own end date when they already cancelled", endConfirmCopy("Hudson Reyes", true, "2026-12-01T05:59:59Z").includes("ends Nov 30"));

console.log("\n— CSV is the filter, every page, and cannot run a formula —");
/* CHANGED 2026-11-16 (Ryan): the CSV exports the table's columns, from rows already viewed and sorted.
 * The comment is no longer a column, so the quote-and-comma escape is now exercised on the name. */
const cr = M({ firstName: "=HYPERLINK(1)", lastName: 'said "hi", left' });
const csv = membersCsv([{ ...cr, ...rowView(cr, undefined, 14398, NOW, 6650) }]);
const lines = csv.trim().split("\r\n");
is("a header and one row", lines.length, 2);
is("the header is the table's columns", lines[0], CSV_HEADERS.join(","));
yes("  with Paid since start and Duration, and no Owed", lines[0].includes("Paid since start") && lines[0].includes("Duration") && !/Owed/.test(lines[0]));
yes("a cell starting with = is neutralised", lines[1].includes("'=HYPERLINK(1)"));
yes("quotes and commas are escaped", lines[1].includes('said ""hi"", left"'));
yes("the paid total is in dollars", lines[1].includes("$143.98"));
/* ADDED 2026-11-16 (Ryan): Cancel date, Cancel reason and Comment go on the end of the export. */
is("  the last three columns are Cancel date, Cancel reason and Comment", CSV_HEADERS.slice(-3), ["Cancel date", "Cancel reason", "Comment"]);
const cc = M({ canceledAt: "2026-11-02T03:00:00Z", cancelReason: "Moved away", comment: "Called, said\nshe'll be back, maybe" });
const ccLines = membersCsv([{ ...cc, ...rowView(cc, undefined, null, NOW, 6650) }]).trim().split("\r\n");
yes("  the row ends with the cancel date in Central, the reason and the comment", ccLines.slice(1).join("\r\n").endsWith(`,"Nov 1, 2026",Moved away,"Called, said\nshe'll be back, maybe"`));
yes("  CONTROL: the row without them ends with three empty cells", lines[1].endsWith(",,,"));

console.log("\n— the nightly job also reads cancelling members (0272) —");
yes("ACTIVE with a cancel date is a candidate", isEndCandidate({ status: "ACTIVE", canceled_at: "2026-10-31T21:00:00Z" }));
yes("CONTROL: ACTIVE without one is not", !isEndCandidate({ status: "ACTIVE", canceled_at: null }));
yes("CONTROL: CANCELED still is", isEndCandidate({ status: "CANCELED" }));
const plan = planSubEnds(
  [{ membership_id: 5, user_id: 5, status: "ACTIVE", canceled_at: "2026-10-31T21:00:00Z" }, { membership_id: 1, user_id: 1, status: "ACTIVE", canceled_at: null }],
  [{ md_membership_id: 5, subscription_id: "sub_5", created_at_utc: "2026-11-01T11:00:00Z" }, { md_membership_id: 1, subscription_id: "sub_1", created_at_utc: "2026-11-01T11:00:00Z" }],
  [], new Date(NOW));
is("the plan asks Stripe about the cancelling member only", plan.map((c) => c.membership_id), [5]);
const row = endRowFrom(plan[0], {
  id: "sub_5", status: "active", cancel_at: null, cancel_at_period_end: true, canceled_at: null, ended_at: null,
  start_date: 1709301600, trial_end: null, metadata: { userSubscriptionId: "5" },
  items: { data: [{ current_period_end: 1764568799 }] },
} as never, null, new Date(NOW));
is("the row stores Stripe's schedule", [row.stripe_cancel_at_period_end, row.stripe_current_period_end, row.stripe_cancel_at], [true, "2025-12-01T05:59:59.000Z", null]);

console.log("\n— source checks, only where an HTTP boundary hides the behaviour —");
/* WHY THESE ARE SOURCE ASSERTIONS. Whether the search text reaches MatchDay is a property of what the
 * route sends over HTTP, which no pure function here can show. Each pairs a positive with a negative. */
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
const data = strip(readFileSync("src/lib/membersPageData.ts", "utf8"));
const route = strip(readFileSync("src/app/api/membership/members/route.ts", "utf8"));
const view = strip(readFileSync("src/components/MembersView.tsx", "utf8"));
// The parameter object of every list-endpoint call in the data layer, however it is wrapped.
const listCalls = [...data.matchAll(/apiGet<[\s\S]*?>\(env, "\/admin\/subscriptions", \{([\s\S]*?)\}\)/g)].map((m) => m[1]);
yes("POSITIVE: the staging walk calls the list endpoint, with sortColumn membershipId", listCalls.length === 1 && /sortColumn: "membershipId"/.test(listCalls[0]));
yes("NEGATIVE: no list-endpoint call carries email or q", listCalls.length > 0 && listCalls.every((c) => !/\b(email|q)\b/.test(c)));
yes("NEGATIVE: the members route makes no MatchDay call of its own", !/\bapiGet\(|\bapiWrite\(/.test(route));
yes("POSITIVE: the route searches in memory", /searchMembers\(pool, q\)/.test(route));
// SELECTOR-PATH EDIT (2026-11-13): the disabled expression gained `|| !canManage` when Remove was wired.
yes("POSITIVE: the Remove button's state comes from membersStrikeControl", /membersStrikeControl\(strikeControl\(/.test(view) && /data-testid="strike-remove" disabled=\{!ctl\.enabled \|\| !canManage\}/.test(view));
// REPLACES "no strike DELETE is wired" — the switch is on, so Remove now does something; what it must
// do is send a reason, and only from the confirm.
const strikeCalls = [...view.matchAll(/authFetch\(`\/api\/matchday\/\$\{ENV\}\/strikes\/\$\{([^}]+)\}`, \{([\s\S]*?)\}\);/g)];
yes("POSITIVE: the Members page sends exactly one strike removal, with a reason", strikeCalls.length === 1 && /reason: reason\.trim\(\)/.test(strikeCalls[0][2]) && /method: "DELETE"/.test(strikeCalls[0][2]));
yes("NEGATIVE: that removal is refused without a reason before it is sent", /if \(!reason\.trim\(\) \|\| log\.id == null\) return;/.test(view));

const lookup = strip(readFileSync("src/components/PlayerLookup.tsx", "utf8"));
const strikeRoute = strip(readFileSync("src/app/api/matchday/[env]/strikes/[strikeLogId]/route.ts", "utf8"));
yes("POSITIVE: Player Lookup's Remove state goes through the switch", /gateStrikeRemove\(strikeControl\(/.test(lookup));
yes("NEGATIVE: Player Lookup has no ungated strikeControl call", !/(?<!gateStrikeRemove\()strikeControl\(\{/.test(lookup));
const gateAt = strikeRoute.indexOf("if (!STRIKE_BACKEND_FIX_LIVE)"), firstCall = strikeRoute.search(/\bapi(Get|Write)\(/);
yes("POSITIVE: the strikes route refuses while the switch is off", gateAt > 0);
yes("NEGATIVE: and no MatchDay call comes before that refusal", firstCall > gateAt, `gate ${gateAt}, first call ${firstCall}`);

// ENDING: Stripe's refusal in plain words, and the unpaid invoice said before the confirm (2027-01-02).
async function endWords() {
  const { errToResponse } = await import("../src/lib/membershipRouteErrors"), { WriteFailedError } = await import("../src/lib/matchdayStageApi");
  const { STRIPE_REFUSED_END } = await import("../src/lib/endMembershipWords");
  const body = '{"statusCode":409,"message":"Stripe did not end this membership, so nothing was changed.","errorCode":"MEMBERSHIP_NOT_ENDED"}';
  const made = (status: number, b: string) => Object.assign(Object.create(WriteFailedError.prototype), { name: "WriteFailedError", message: "x", status, bodySnippet: b }) as Error;
  const r = errToResponse(made(409, body)), j = (await r.json()) as { error: string; stripeRefused?: boolean };
  is("a Stripe refusal is a 409 staff can read", [r.status, j.error, j.stripeRefused], [409, STRIPE_REFUSED_END, true]);
  yes("  it says the player is still a member and can still be charged", /still a member and can still be charged/.test(j.error));
  const other = (await errToResponse(made(409, '{"message":"busy"}')).json()) as { stripeRefused?: boolean };
  yes("  another 409 is not called a Stripe refusal", other.stripeRefused !== true);
  const view = readFileSync("src/components/MembersView.tsx", "utf8");
  yes("Members says it before the confirm for a past due member", /PAST_DUE" \|\| row\.pastDue\) && <div[^>]*>\{PAST_DUE_END\}/.test(view));
  yes("Player Lookup says it too", /\{IF_PAST_DUE_END\}/.test(readFileSync("src/components/PlayerLookup.tsx", "utf8")));
}
void endWords().then(() => {
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0 || pass === 0) process.exit(1);
}, (e) => { console.error(e); process.exit(1); });
