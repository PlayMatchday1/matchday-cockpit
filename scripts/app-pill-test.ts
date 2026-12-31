/* THE APP PILL ON A GAMEDAY OPS ROW (src/lib/appPill.ts): what the player app shows for a match in its lists, from
 * the row the app itself is sent (GET /matches: holdSummary, maxPlayerCount, _count.players). The words follow the
 * app's own rule and order (frontend-193 src/v193/home/slate.ts rowStatus, tilePill). The holdSummary shapes are
 * the backend's (hold-summary.ts); the WAITING one is staging 14175 as read on 2026-12-29. */
import { readFileSync } from "node:fs";
import { appCard, appPill, appRowAfterReading, pickAppHold, pickAppRow, waitlistCountMissing, waitlistTag, type AppRow } from "../src/lib/appPill";

let pass = 0; const fails: string[] = [];
const is = (m: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`  ✓ ${m}`); }
  else { fails.push(m); console.log(`  ✗ ${m} got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); }
};
const sum = (x: object) => ({
  state: "MADE", minPlayers: 10, counted: 12, moreToPlay: 0, spotsLeft: 5, full: false, tournament: null,
  waitlist: { open: false, count: 0, myPosition: null }, ...x,
});
const listRow = (holdSummary: unknown, x: object = {}) => ({ id: 7, name: "m", maxPlayerCount: 18, _count: { players: 13 }, holdSummary, ...x });
const row = (holdSummary: unknown, x: object = {}): AppRow => pickAppRow(listRow(holdSummary, x))!.row;
const words = (r: AppRow | null) => { const p = appPill(r); return p ? `${p.hot}|${p.trophy ? "T" : ""}|${p.rest}` : null; };

console.log("\nreading the player list's row");
is("the id and the three things the pill reads", pickAppRow(listRow(sum({}))), { id: 7, row: { hold: { state: "MADE", moreToPlay: 0, spotsLeft: 5, full: false, tournamentLeft: null, waitlistOpen: false, waitlistCount: 0 }, maxPlayerCount: 18, players: 13 } });
is("staging 14175 as sent", pickAppHold({ state: "WAITING", minPlayers: 10, counted: 8, moreToPlay: 2, spotsLeft: 10, full: false, tournament: null, waitlist: { open: false, count: 0, myPosition: null } }), { state: "WAITING", moreToPlay: 2, spotsLeft: 10, full: false, tournamentLeft: null, waitlistOpen: false, waitlistCount: 0 });
is("holdSummary null (today's rules): no hold, the two numbers kept", row(null), { hold: null, maxPlayerCount: 18, players: 13 });
is("a state this file does not know is not guessed at", pickAppHold(sum({ state: "CANCELLED" })), null);
is("a row without an id is not a row", pickAppRow({ holdSummary: sum({}) }), null);

console.log("\nthe five rows of the design");
is("waiting for players: 4 MORE TO PLAY", words(row(sum({ state: "WAITING", moreToPlay: 4, spotsLeft: 13 }))), "4|| MORE TO PLAY");
is("made with spots left: GAME ON · 5 LEFT", words(row(sum({ state: "MADE", spotsLeft: 5 }))), "GAME ON|| \u00b7 5 LEFT");
is("waiting, switched to Spots left (the backend sends MADE, 0 more to play): GAME ON · 7 LEFT", words(row(sum({ state: "MADE", moreToPlay: 0, spotsLeft: 7 }))), "GAME ON|| \u00b7 7 LEFT");
is("made and full, tournament building: GAME ON, the trophy, 4 MORE", words(row(sum({ state: "TOURNAMENT_BUILDING", spotsLeft: 0, full: true, tournament: { on: false, open: true, spots: 12, taken: 8, left: 4, mine: false }, waitlist: { open: true, count: 0, myPosition: null } }))), "GAME ON|T| 4 MORE");
is("full with the waitlist open: FULL · JOIN WAITLIST", words(row(sum({ state: "FULL", spotsLeft: 0, full: true, waitlist: { open: true, count: 3, myPosition: null } }))), "FULL|| \u00b7 JOIN WAITLIST");

console.log("\nthe app's order and its other cases");
is("building to a tournament comes before full, as in the app", words(row(sum({ state: "TOURNAMENT_BUILDING", full: true, spotsLeft: 0, tournament: { left: 2 }, waitlist: { open: true } }))), "GAME ON|T| 2 MORE");
is("FULL with no waitlist to join (a spot held in a waitlist turn): FULL", words(row(sum({ state: "FULL", spotsLeft: 1, full: false, waitlist: { open: false } }))), "FULL||");
is("the tournament is on with spots: GAME ON · 3 LEFT", words(row(sum({ state: "TOURNAMENT_ON", spotsLeft: 3, tournament: { on: true, left: 0 } }))), "GAME ON|| \u00b7 3 LEFT");
is("WAITING with 0 more to play is spots left without GAME ON, as the app words it", words(row(sum({ state: "WAITING", moreToPlay: 0, spotsLeft: 6 }))), "6|| SPOTS LEFT");
is("1 spot is not 1 spots", words(row(sum({ state: "WAITING", moreToPlay: 0, spotsLeft: 1 }))), "1|| SPOT LEFT");
is("made with no maximum: GAME ON alone, no number invented", words(row(sum({ spotsLeft: null }))), "GAME ON||");
is("the number is the backend's spotsLeft, never max less players", words(row(sum({ spotsLeft: 9 }), { maxPlayerCount: 18, _count: { players: 17 } })), "GAME ON|| \u00b7 9 LEFT");

console.log("\ntoday's rules (no holdSummary): the app's own subtraction of the row's two numbers");
is("18 less 13: 5 SPOTS LEFT", words(row(null)), "5|| SPOTS LEFT");
is("full: FULL", words(row(null, { _count: { players: 18 } })), "FULL||");
is("a number missing: no pill", [words(row(null, { maxPlayerCount: null })), words(row(null, { _count: {} }))], [null, null]);

console.log("\nno pill");
is("no row from the player list (cancelled, started, or the list was not read)", [appPill(null), appPill(undefined)], [null, null]);

console.log("\nafter a save: the answer that came back");
const waiting = row(sum({ state: "WAITING", moreToPlay: 2, spotsLeft: 10 }));
is("still waiting: the reading's more to play is taken", words(appRowAfterReading(waiting, { waitingForMinimum: true, moreToPlay: 3 })), "3|| MORE TO PLAY");
is("  and nothing else on the row changes", appRowAfterReading(waiting, { waitingForMinimum: true, moreToPlay: 3 })?.hold?.spotsLeft, 10);
is("switched to Spots left: the reading has no spots left, so nothing is taken and the list reload decides", appRowAfterReading(waiting, { waitingForMinimum: false, moreToPlay: 0 }), null);
is("a made row is not turned back into waiting by a reading", appRowAfterReading(row(sum({})), { waitingForMinimum: true, moreToPlay: 2 }), null);
is("no row, or no reading: nothing", [appRowAfterReading(null, { waitingForMinimum: true, moreToPlay: 2 }), appRowAfterReading(waiting, null)], [null, null]);

/* THE WAITLIST TAG under the pill (Figma 23774:3969). The count is holdSummary.waitlist.count as sent (backend
 * hold-summary.spec.ts: a full match reads waitlist { open: true, count: 3 }). */
console.log("\nthe waitlist tag: the three states of the design");
const tag = (r: AppRow | null) => { const t = waitlistTag(r); return t ? `${t.words}|${t.open ? "amber" : "plain"}` : null; };
const full3 = row(sum({ state: "FULL", spotsLeft: 0, full: true, waitlist: { open: true, count: 3, myPosition: null } }));
const open3 = row(sum({ state: "MADE", spotsLeft: 4, full: false, waitlist: { open: false, count: 3, myPosition: null } }));
is("nobody waiting: no tag", tag(row(sum({ state: "MADE", spotsLeft: 4 }))), null);
is("  and the same row still has its pill (the control: the row was read)", words(row(sum({ state: "MADE", spotsLeft: 4 }))), "GAME ON|| \u00b7 4 LEFT");
is("  full with nobody waiting: no tag either", tag(row(sum({ state: "FULL", spotsLeft: 0, full: true, waitlist: { open: true, count: 0, myPosition: null } }))), null);
is("3 waiting on a full match: 3 ON WAITLIST, plain", tag(full3), "3 ON WAITLIST|plain");
is("3 waiting with 4 spots open: 3 ON WAITLIST, amber", tag(open3), "3 ON WAITLIST|amber");
is("  the pill beside it is unchanged by the tag", [words(full3), words(open3)], ["FULL|| \u00b7 JOIN WAITLIST", "GAME ON|| \u00b7 4 LEFT"]);

console.log("\nthe waitlist tag: its other cases");
is("the number is the backend's count as sent", waitlistTag(row(sum({ state: "FULL", spotsLeft: 0, full: true, waitlist: { open: true, count: 11 } })))?.count, 11);
is("1 waiting: 1 ON WAITLIST", tag(row(sum({ state: "FULL", spotsLeft: 0, full: true, waitlist: { open: true, count: 1 } }))), "1 ON WAITLIST|plain");
is("a free spot kept for a waitlist turn (full stays true, 1 spot left): plain, the line is being moved in", tag(row(sum({ state: "FULL", spotsLeft: 1, full: true, waitlist: { open: true, count: 2 } }))), "2 ON WAITLIST|plain");
is("still waiting for its minimum with people in the line and spots open: amber", tag(row(sum({ state: "WAITING", moreToPlay: 2, spotsLeft: 6, full: false, waitlist: { open: false, count: 2 } }))), "2 ON WAITLIST|amber");
is("the tournament list is not added: 4 tournament spots taken, nobody on the waitlist, no tag", tag(row(sum({ state: "TOURNAMENT_BUILDING", spotsLeft: 0, full: true, tournament: { on: false, open: true, spots: 8, taken: 4, left: 4, mine: false }, waitlist: { open: true, count: 0 } }))), null);
is("  and with 2 on the waitlist beside them the tag says 2, not 6", tag(row(sum({ state: "TOURNAMENT_BUILDING", spotsLeft: 0, full: true, tournament: { on: false, open: true, spots: 8, taken: 4, left: 4, mine: false }, waitlist: { open: true, count: 2 } }))), "2 ON WAITLIST|plain");
is("today's rules (no holdSummary): no count is sent, so no tag", tag(row(null, { _count: { players: 18 } })), null);
is("no row from the player list: no tag", [tag(null), waitlistTag(undefined)], [null, null]);
const noCount = row(sum({ state: "FULL", spotsLeft: 0, full: true, waitlist: { open: true } }));
is("a count that was not sent is not a zero: read as null", noCount.hold?.waitlistCount, null);
is("  no tag for it", tag(noCount), null);
is("  and it is counted as missing, for the header", waitlistCountMissing([noCount, full3, row(null), null, undefined]), 1);
is("  a count that is not a number is missing too", waitlistCountMissing([row(sum({ waitlist: { open: false, count: "3" } }))]), 1);
is("nothing is missing when every count was sent, zeros included", waitlistCountMissing([full3, open3, row(sum({})), row(null), null]), 0);
is("after a save the row keeps its count", waitlistTag(appRowAfterReading(row(sum({ state: "WAITING", moreToPlay: 2, spotsLeft: 6, waitlist: { open: false, count: 2 } })), { waitingForMinimum: true, moreToPlay: 3 }))?.count, 2);

/* SOURCE, because the load on the backend cannot be seen from here: the player list is read by the list routes, a
 * list at a time, and nothing reads it per match. Negatives beside the positives. */
console.log("\nhow the player list is read");
const strip = (f: string) => readFileSync(f, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\/?\*)/.test(l)).join("\n");
const live = strip("src/lib/appPillLive.ts");
is("it is GET /matches by day", live.includes("apiGet<{ data?: unknown[]; totalItems?: number }>(env, `/matches`") && live.includes("fromDate: date, toDate: date"), true);
is("  never a match by id", /\/matches\/\$\{/.test(live), false);
is("no retry in it", /retry|setTimeout/i.test(live), false);
is("nothing is read when no match is still to come", live.includes("if (wanted.length === 0) return"), true);
for (const f of ["src/app/api/matchday/[env]/gameday/route.ts", "src/app/api/city/gameday/route.ts"]) {
  const src = strip(f);
  is(`${f.includes("city/") ? "city managers'" : "the board's"} route reads it once, after the scope`, [src.split("readAppRows(").length - 1, src.indexOf("readAppRows(") > src.indexOf("withSpots(")], [1, true]);
}
is("the waitlist count adds no read: the pill file makes no request", /apiGet|fetch\(/.test(strip("src/lib/appPill.ts")), false);
is("  and the day's read is still the only place the player list is asked for", strip("src/lib/appPillLive.ts").split("apiGet").length - 1, 2);
is("the board never asks for it itself", /\/matches\?|appPillLive/.test(strip("src/components/GamedayBoard.tsx")), false);

/* THE STAFF APP'S GAMEDAY CARD (Figma 23784:62): the phone is sent the words these same functions give, so it has
 * no rule of its own. Its read rides on the route the app already calls. */
console.log("\nthe staff app's card: the same words, sent");
is("open spots, nobody waiting: the pill, no tag", appCard(row(sum({ state: "MADE", spotsLeft: 3 }))), { pill: { hot: "GAME ON", rest: " \u00b7 3 LEFT", trophy: false }, waitlist: null });
is("spots open while 3 wait: the pill and the amber tag", appCard(open3), { pill: { hot: "GAME ON", rest: " \u00b7 4 LEFT", trophy: false }, waitlist: { count: 3, words: "3 ON WAITLIST", open: true } });
is("full with 12 waiting: FULL · JOIN WAITLIST beside the plain tag", appCard(row(sum({ state: "FULL", spotsLeft: 0, full: true, waitlist: { open: true, count: 12 } }))), { pill: { hot: "FULL", rest: " \u00b7 JOIN WAITLIST", trophy: false }, waitlist: { count: 12, words: "12 ON WAITLIST", open: false } });
is("no pill, no tag: a row with nothing to say never shows a tag on its own", appCard(row(sum({ state: "WAITING", moreToPlay: 0, spotsLeft: null, waitlist: { open: false, count: 2 } }))), { pill: null, waitlist: null });
is("  the control: the same row with spots left has both", appCard(row(sum({ state: "WAITING", moreToPlay: 0, spotsLeft: 6, waitlist: { open: false, count: 2 } }))).waitlist?.count, 2);
is("no row: neither", appCard(null), { pill: null, waitlist: null });
is("a count that was not sent: the pill, no tag, never a zero", appCard(noCount), { pill: { hot: "FULL", rest: " \u00b7 JOIN WAITLIST", trophy: false }, waitlist: null });
{
  const src = strip("src/app/api/app/[env]/today/route.ts");
  is("the staff app's route reads the player list once, after the scope", [src.split("readAppRows(").length - 1, src.indexOf("readAppRows(") > src.indexOf("cityAllowed(")], [1, true]);
  is("  only for matches that survived the scope", src.includes("const wanted = scoped.filter("), true);
  is("  the cities' lists together, six in flight; the board's two routes still read in turn", [src.includes("readAppRows(env, date!, wanted, { sideBySide: APP_LISTS_IN_FLIGHT })"), src.includes("const APP_LISTS_IN_FLIGHT = 6;"), /sideBySide/.test(strip("src/app/api/matchday/[env]/gameday/route.ts") + strip("src/app/api/city/gameday/route.ts"))], [true, true, false]);
  is("  together is one request per city on the day and never the list twice", [live.includes("await mapLimit(lists, opts.sideBySide, async (cityId) => { requests++; await readList(env, date, cityId, rows); });"), live.includes("if (wanted.some((w) => w.cityId == null)) lists.push(null);")], [true, true]);
  is("  beside the reads it already waits for: started before them, awaited after", [src.indexOf("const appRead = readAppRows(") < src.indexOf("await fetchVenueMaxPlayers("), src.indexOf("await appRead") > src.indexOf("await summariesLive(")], [true, true]);
  is("  a row is given only to a match that was asked for", src.includes("want.has(id) ? app.rows.get(id)"), true);
  is("  it says when the read failed and how many counts are missing", [src.includes("appError: app.error"), src.includes("waitlistMissing: waitlistCountMissing(")], [true, true]);
  is("  the words come from the board's functions, not from the route", [src.includes("app: appCard(ar)"), /JOIN WAITLIST|ON WAITLIST|SPOTS LEFT/.test(src)], [true, false]);
}

console.log(`\napp-pill: ${pass} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
