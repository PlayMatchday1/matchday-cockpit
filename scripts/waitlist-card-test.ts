/* THE WAITLIST CARD IN THE MATCH PANEL (src/lib/waitlistModel.ts): who is waiting, in line order, from the staff
 * holds view (GET /admin/matches/:id/holds), and the phone numbers that can be copied. The row shapes are the
 * backend's (staff-holds.service.ts StaffHoldRow), as production 22226 sent them on 2026-12-30 with the people
 * changed: three waiting, five released entries behind them, nineteen spot rows. */
import { readFileSync } from "node:fs";
import { joinedLabel, phoneShown, phoneToCopy, pickWaitlist, wallOffsetMinutes, withMembers } from "../src/lib/waitlistModel";

let pass = 0; const fails: string[] = [];
const is = (m: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`  ✓ ${m}`); }
  else { fails.push(m); console.log(`  ✗ ${m} got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); }
};
const throws = (m: string, f: () => unknown) => { let t = false; try { f(); } catch { t = true; } is(m, t, true); };

let holdId = 500;
const hold = (x: object) => ({
  userId: 1, name: "Sample Player", email: "p@example.com", phoneNumber: "+15125550101", where: "SPOT", status: "CHARGED", current: true,
  spots: 1, guests: 0, team: 1, bib: 1, waitlist: null, amount: 900, serviceFee: 74, creditUsed: 0, onCard: 974, chargedAmount: 974,
  currency: "usd", holdId: holdId++, userMatchId: null, waitlistEntryId: null, paymentIntentId: null, setupIntentId: null,
  times: { createdAt: "2026-12-30T20:00:00.000Z", placeHoldAt: null, fixCardBy: null, leftAt: null, chargedAt: null, releasedAt: null, failedAt: null, updatedAt: "2026-12-30T20:00:00.000Z" },
  releaseReason: null, lastError: null, ...x,
});
const waiting = (userId: number, name: string, position: number | null, entry: number, created: string, x: object = {}) => hold({
  userId, name, where: "WAITLIST", status: "CARD_SAVED", current: true, team: null, bib: null, waitlistEntryId: entry,
  waitlist: { position, autoConfirm: false, priority: false }, times: { createdAt: created, updatedAt: created }, ...x,
});
const view = (rows: unknown[], x: object = {}) => ({
  serverNow: "2026-12-31T02:25:34.683Z",
  match: { id: 22226, name: "m", kickoff: "2026-12-31T03:00:00.000Z", holdRules: true, state: "ON", isCancelled: false, minPlayers: 11, counted: 17, maxPlayers: 18 },
  totals: { waitlist: 3, tournamentSpots: 0 }, rows, ...x,
});
// As the backend orders it: current spots, then the waitlist in line order, then history newest first.
const real = view([
  hold({ userId: 11, name: "On The Roster", userMatchId: 9001 }),
  waiting(98, "Sample Player A", 1, 58, "2026-12-30T23:37:38.621Z", { status: "HELD", amount: 0, onCard: 0, phoneNumber: "+15125550101" }),
  waiting(66, "Sample Player B", 2, 59, "2026-12-30T23:41:23.449Z", { phoneNumber: "+15125550102" }),
  waiting(83, "Sample Player C", 3, 75, "2026-12-31T00:29:11.505Z", { spots: 2, guests: 1, phoneNumber: "+15125550103" }),
  waiting(83, "Sample Player C", null, 74, "2026-12-31T00:28:46.615Z", { status: "RELEASED", current: false, releaseReason: "LEFT_WAITLIST" }),
  waiting(67, "Left Earlier", null, 50, "2026-12-30T23:07:08.277Z", { status: "RELEASED", current: false, releaseReason: "LEFT_WAITLIST" }),
]);

console.log("\nthe three states of the panel");
const none = pickWaitlist(view([hold({ userId: 11, userMatchId: 9001 })]));
is("nobody waiting: no rows (no tag, no card)", none.rows, []);
is("  and the answer was read (the control): kickoff and the clock came through", [none.kickoff, none.serverNow], ["2026-12-31T03:00:00.000Z", "2026-12-31T02:25:34.683Z"]);
const three = pickWaitlist(real);
is("three waiting: three rows, in line order", three.rows.map((r) => `${r.position} ${r.name}`), ["1 Sample Player A", "2 Sample Player B", "3 Sample Player C"]);
is("  a row carries what the card shows", three.rows[0], { position: 1, userId: 98, name: "Sample Player A", phone: "+15125550101", email: "p@example.com", spots: 1, joinedAt: "2026-12-30T23:37:38.621Z", member: false });
throws("an answer that is not a holds view fails the read, it is not 'nobody waiting'", () => pickWaitlist({ message: "Internal server error" }));
throws("  nor is an empty answer", () => pickWaitlist(null));
throws("  nor a rows that is not a list", () => pickWaitlist({ rows: {} }));

console.log("\nwho is in the line");
is("people on the roster are not in it", three.rows.some((r) => r.userId === 11), false);
is("someone who left the waitlist is not in it (current false)", three.rows.some((r) => r.userId === 67), false);
is("someone who left and joined again is in it once, at their current place", three.rows.filter((r) => r.userId === 83).map((r) => r.position), [3]);
is("the order is MatchDay's position, not the order the rows arrive in", pickWaitlist(view([waiting(3, "Third", 3, 3, "2026-12-30T10:00:00.000Z"), waiting(1, "First", 1, 1, "2026-12-30T12:00:00.000Z"), waiting(2, "Second", 2, 2, "2026-12-30T11:00:00.000Z")])).rows.map((r) => r.name), ["First", "Second", "Third"]);
is("  so a player moved to the front is first though they joined last", pickWaitlist(view([waiting(1, "Front", 1, 9, "2026-12-30T18:00:00.000Z", { waitlist: { position: 1, autoConfirm: false, priority: true } }), waiting(2, "Earlier", 2, 4, "2026-12-30T09:00:00.000Z")])).rows.map((r) => r.name), ["Front", "Earlier"]);
is("a card still being confirmed has no place in the line and is left out, as the row tag's count leaves it out", pickWaitlist(view([waiting(1, "In line", 1, 1, "2026-12-30T12:00:00.000Z"), waiting(2, "Paying", null, 2, "2026-12-30T12:05:00.000Z", { status: "PAYING" })])).rows.map((r) => r.name), ["In line"]);
is("the player and a guest: 2 spots", three.rows[2].spots, 2);
is("no name on the account: the backend's 'No name' is kept", pickWaitlist(view([waiting(1, "No name", 1, 1, "2026-12-30T12:00:00.000Z")])).rows[0].name, "No name");
is("no phone on file: null, never an empty string", pickWaitlist(view([waiting(1, "A", 1, 1, "2026-12-30T12:00:00.000Z", { phoneNumber: null }), waiting(2, "B", 2, 2, "2026-12-30T12:00:00.000Z", { phoneNumber: "  " })])).rows.map((r) => r.phone), [null, null]);

console.log("\nthe tournament list is kept apart");
const withTournament = pickWaitlist(view([
  waiting(1, "Waitlist One", 1, 1, "2026-12-30T12:00:00.000Z"),
  hold({ userId: 5, name: "Tournament One", where: "TOURNAMENT_SPOT", status: "HELD", waitlistEntryId: 7, waitlist: null }),
  hold({ userId: 6, name: "Tournament Two", where: "TOURNAMENT_SPOT", status: "HELD", waitlistEntryId: 8, waitlist: null }),
  hold({ userId: 7, name: "Tournament Gone", where: "TOURNAMENT_SPOT", status: "RELEASED", current: false, waitlistEntryId: 9, waitlist: null }),
]));
is("tournament spots are never rows of the card", withTournament.rows.map((r) => r.name), ["Waitlist One"]);
is("  and they are counted beside it, current ones only", withTournament.tournamentSpots, 2);
is("a match with none says 0", three.tournamentSpots, 0);

console.log("\nMember or Daily, from the roster's own source");
is("the ids the membership read returned are members, the rest are not", withMembers(three.rows, new Set([98, 83])).map((r) => r.member), [true, false, true]);
is("a member is not read off a zero hold: the row with nothing on the card is Daily until the read says otherwise", withMembers(three.rows, new Set()).map((r) => r.member), [false, false, false]);

console.log("\nwhen they joined");
is("the entry's EARLIEST hold, when a hold was made again later", pickWaitlist(view([
  waiting(1, "A", 1, 40, "2026-12-29T15:00:00.000Z", { status: "RELEASED", current: false }),
  waiting(1, "A", 1, 40, "2026-12-30T22:00:00.000Z"),
])).rows.map((r) => [r.position, r.joinedAt]), [[1, "2026-12-29T15:00:00.000Z"]]);
is("joining again is a new entry: the old entry's time is not carried over", three.rows[2].joinedAt, "2026-12-31T00:29:11.505Z");
const off = wallOffsetMinutes({ date: "2026-12-30", time: "21:00" }, "2026-12-31T03:00:00.000Z");
is("the match's offset from its own two clocks: 9:00 PM on the wall, 03:00 UTC, so Central is 6 hours behind", off, -360);
is("  Pacific", wallOffsetMinutes({ date: "2026-12-30", time: "19:00" }, "2026-12-31T03:00:00.000Z"), -480);
is("  Warsaw in summer", wallOffsetMinutes({ date: "2026-07-01", time: "19:00" }, "2026-07-01T17:00:00.000Z"), 120);
is("  no offset from half an answer, or from a gap that is not a time zone", [wallOffsetMinutes(null, "2026-12-31T03:00:00.000Z"), wallOffsetMinutes({ date: "2026-12-30", time: "21:00" }, null), wallOffsetMinutes({ date: "2026-12-30", time: "21:00" }, "2026-12-28T03:00:00.000Z"), wallOffsetMinutes({ date: "2026-12-30", time: "21:07" }, "2026-12-31T03:00:00.000Z")], [null, null, null, null]);
const now = "2026-12-31T02:25:34.683Z"; // 8:25 PM on Dec 30 in Austin
is("the same day on the match's clock: the time", joinedLabel("2026-12-30T23:37:38.621Z", now, off), "Joined 5:37 PM");
is("  past midnight UTC is still the same evening there", joinedLabel("2026-12-31T00:29:11.505Z", now, off), "Joined 6:29 PM");
is("an earlier day: the date too", joinedLabel("2026-12-29T22:12:00.000Z", now, off), "Joined Dec 29, 4:12 PM");
is("  earlier day is judged on the match's clock, not UTC: 11:30 PM the night before", joinedLabel("2026-12-30T05:30:00.000Z", now, off), "Joined Dec 29, 11:30 PM");
is("noon and midnight read 12, not 0", [joinedLabel("2026-12-30T18:00:00.000Z", now, off), joinedLabel("2026-12-30T06:05:00.000Z", now, off)], ["Joined 12:00 PM", "Joined 12:05 AM"]);
is("no time, or no offset: nothing, rather than a time in the wrong zone", [joinedLabel(null, now, off), joinedLabel("2026-12-30T23:37:38.621Z", now, null), joinedLabel("not a date", now, off)], [null, null, null]);

console.log("\nthe phone number that is copied");
is("the full number with its + and country code", phoneToCopy("+15125550101"), "+15125550101");
is("  no spaces, brackets or dashes", [phoneToCopy("+1 512 555 0101"), phoneToCopy("+1 (512) 555-0101"), phoneToCopy(" +48 600 700 800 ")], ["+15125550101", "+15125550101", "+48600700800"]);
is("a number stored without a + is copied as its digits: no country code is made up", phoneToCopy("512-555-0101"), "5125550101");
is("no phone: nothing to copy (and so no icon)", [phoneToCopy(null), phoneToCopy(undefined), phoneToCopy(""), phoneToCopy("n/a")], [null, null, null, null]);
is("shown spaced, as in the design, for +1", phoneShown("+15125550101"), "+1 512 555 0101");
is("  any other number is shown as it is stored", [phoneShown("+48600700800"), phoneShown("5125550101"), phoneShown("+1512555010")], ["+48600700800", "5125550101", "+1512555010"]);
is("  what is shown and what is copied are the same number", phoneToCopy(phoneShown("+15125550101")), "+15125550101");
is("no phone: nothing shown", [phoneShown(null), phoneShown(" ")], [null, null]);

/* SOURCE, because who may read it and what it costs MatchDay cannot be seen from here. Pairings, with negatives. */
console.log("\nthe route and the panel");
const strip = (f: string) => readFileSync(f, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\/?\*)/.test(l)).join("\n");
const route = strip("src/app/api/matchday/[env]/waitlist/[matchId]/route.ts");
const roster = strip("src/app/api/matchday/[env]/roster/[matchId]/route.ts");
is("control: both routes were read", [route.length > 500, roster.includes("authenticateMatchOpsRead(req)")], [true, true]);
is("it is guarded as the roster's read is: the Match Ops read, then the city boundary on the id", [route.includes("authenticateMatchOpsRead(req)"), route.includes("assertMatchInScope(auth.supabase, auth.confinedCity, matchId, env)")], [true, true]);
is("  the boundary comes before MatchDay is asked", route.indexOf("assertMatchInScope(") < route.indexOf("apiGet<"), true);
is("one read of MatchDay, the holds view of this one match", [route.split("apiGet<").length - 1, route.includes("`/admin/matches/${matchId}/holds`")], [1, true]);
is("  it only reads: no write, no other verb", /apiWrite|export async function (POST|PUT|PATCH|DELETE)/.test(route), false);
is("  no retry in it", /retry|setTimeout/i.test(route), false);
is("membership is the roster's own source", [route.includes('.from("mdapi_subscriptions").select("user_id").eq("status", "ACTIVE")'), roster.includes('.from("mdapi_subscriptions").select("user_id").eq("status", "ACTIVE")')], [true, true]);
is("a failed read answers an error status, never an empty list", [/status = e instanceof NotAuthorizedError \? 403 : .* : 502/.test(route), /catch[^}]*rows: \[\]/.test(route)], [true, false]);
const board = strip("src/components/GamedayBoard.tsx");
is("the Gameday list does not ask for the names", /\/waitlist\/|waitlistModel/.test(board), false);
for (const f of ["src/app/api/matchday/[env]/gameday/route.ts", "src/app/api/city/gameday/route.ts"])
  is(`  nor does ${f.includes("city/") ? "the city managers'" : "the board's"} list route`, /\/holds|waitlistModel/.test(strip(f)), false);
const panel = strip("src/components/MatchPanel.tsx");
is("the panel reads it from its own route", panel.includes("`/api/matchday/${env}/waitlist/${matchId}`"), true);
is("the copy button stops its click and stages nothing", [panel.includes("e.stopPropagation();\n    let ok = false;"), /function CopyPhone[\s\S]*?\n}\n/.exec(panel)?.[0].match(/setField|togglePick|stage[A-Z]|onDirtyChange/) ?? null], [true, null]);
is("city managers reach the route by the explicit list", strip("src/lib/cityManagerMatchAccess.ts").includes("\\/waitlist\\/[^/]+$/"), true);

console.log(`\nwaitlist-card: ${pass} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
