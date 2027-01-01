/* THE STAFF APP'S MATCH SHEET (Ryan, 2026-12-31; Figma 23793:62): what the phone is sent so that it holds no rule of
 * its own. The switch, the one number and the "makes the match" question are the board's functions' answers
 * (src/lib/playersNeeded.ts); the manager rows carry Manager Pay's own rate; the waitlist is the panel's model.
 * Source checks sit beside them because the routes' guards and what they write cannot be seen from a unit. */
import { readFileSync } from "node:fs";
import { appNeeded, appSee, appMakes, neededLanded, neededStored, noStepInForce, storedWords, pickPlayersNeeded, playersSee, adjustNumber, makesMatchNow, MADE_IS_MADE, type NeededRead } from "../src/lib/playersNeeded";
import { sheetDiscountRefusal, sheetManagers, sheetPrice, sheetWaitlist } from "../src/lib/appSheet";
import { pricePairFrom } from "../src/lib/matchDiscount";
import { payAmount } from "../src/lib/managerPayCompute";
import { pickWaitlist } from "../src/lib/waitlistModel";

let pass = 0; const fails: string[] = [];
const is = (m: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`  ✓ ${m}`); }
  else { fails.push(m); console.log(`  ✗ ${m} got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); }
};
const strip = (f: string) => readFileSync(f, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\/?\*)/.test(l)).join("\n");
// Production 21934 as read on 2026-12-31: waiting, 3 real, minimum 11, Show now off and allowed.
const waiting = { matchId: 21934, markInForce: 12, neededNow: 2, waitingForMinimum: true, minPlayers: 11, realPlayers: 3, fakePlayers: 6, fakeLimit: 6,
  shown: { counted: 9, moreToPlay: 2 }, showNow: false, showNowInForce: false, showNowRefused: null, realMoreToPlay: 8 };
const shown = { ...waiting, waitingForMinimum: false, shown: { counted: 9, moreToPlay: 0 }, showNow: true, showNowInForce: true };
const made = { ...waiting, waitingForMinimum: false, realPlayers: 12, shown: { counted: 14, moreToPlay: 0 }, realMoreToPlay: 0 };
const read = (raw: object): NeededRead => ({ state: "reading", reading: pickPlayersNeeded(raw)! });
const sent = (raw: object) => ({ ...appNeeded(read(raw)), ...appSee(read(raw)) }) as Record<string, unknown>;

console.log("\nthe switch, as the board's functions decide it");
is("waiting: To play is on, Spots left can be tapped, the number is to play", [sent(waiting).see, sent(waiting).number], [{ toPlay: "sel", spotsLeft: "tap", why: null }, "toPlay"]);
is("  the same answer the board's row gets", [sent(waiting).see, sent(waiting).number], [playersSee(pickPlayersNeeded(waiting)), adjustNumber(pickPlayersNeeded(waiting))]);
is("shown spots left while waiting: Spots left is on, To play can be tapped, the number is spots left", [sent(shown).see, sent(shown).number, sent(shown).showNowInForce], [{ toPlay: "tap", spotsLeft: "sel", why: null }, "spotsLeft", true]);
is("really made: To play is locked, with the board's reason", sent(made).see, { toPlay: "locked", spotsLeft: "sel", why: MADE_IS_MADE });
is("an API with no Show now: Spots left is locked", (sent({ ...waiting, showNow: undefined }).see as { spotsLeft: string }).spotsLeft, "locked");
is("a match on today's rules is sent nothing at all: no switch", [appNeeded({ state: "none" }), appSee({ state: "none" })], [null, null]);
is("a reading that could not be taken says so and sends no switch", [appNeeded({ state: "unreadable", error: "x" })?.waitingForMinimum, appSee({ state: "unreadable", error: "x" })], [null, null]);
is("the switch rides beside the reading the live app was built on, which keeps its own keys", Object.keys(appNeeded(read(waiting)) ?? {}).sort(), ["fakePlayers", "highest", "lowest", "markInForce", "minPlayers", "moreToPlay", "neededNow", "realPlayers", "waitingForMinimum"]);
is("what the app read before this is still there, unchanged", [sent(waiting).waitingForMinimum, sent(waiting).moreToPlay, sent(waiting).lowest, sent(waiting).highest, sent(waiting).minPlayers, sent(waiting).realPlayers, sent(waiting).fakePlayers], [true, 2, 1, 8, 11, 3, 6]);

/* NO STEP IN FORCE YET. Production 22359 on 2026-12-31, five days out: markInForce null, steps 2,2,2,2,2, 0 fake and
 * 10 more to play. Spots left on then off left 8 fake and 2 more to play, and nothing took it back. */
console.log("\nno step in force yet: the switch is locked, the To play number is not");
const far = { ...waiting, markInForce: null, neededNow: null, realPlayers: 0, fakePlayers: 0, minPlayers: 10, shown: { counted: 0, moreToPlay: 10 }, ladder: { fakeNeeded36h: 2, fakeNeeded24h: 2, fakeNeeded12h: 2, fakeNeeded6h: 2, fakeNeeded3h: 2 } };
is("waiting with no step in force: both sides locked, the side players are on still shown, no reason given", sent(far).see, { toPlay: "sel", spotsLeft: "locked", why: null, frozen: true });
is("  the same match shown spots left: To play is locked too, so it cannot be flipped back into the fill", sent({ ...far, waitingForMinimum: false, showNow: true, showNowInForce: true }).see, { toPlay: "locked", spotsLeft: "sel", why: null, frozen: true });
is("  the control: the same match with a step in force is not locked", [sent({ ...far, markInForce: 36 }).see, noStepInForce(pickPlayersNeeded({ ...far, markInForce: 36 }))], [{ toPlay: "sel", spotsLeft: "tap", why: null }, false]);
is("  a made match is not this case: its own lock and reason stay", sent({ ...made, markInForce: null }).see, { toPlay: "locked", spotsLeft: "sel", why: MADE_IS_MADE });
is("  the number is still to play, and Cancels below has no part in the lock", [sent(far).number, "frozen" in (sent(far).makes as object ?? {})], ["toPlay", false]);
const board = readFileSync("src/components/GamedayBoard.tsx", "utf8");
is("the website's row: both segments are off when locked, greyed, with no title", [
  board.includes('disabled={frozen || see.toPlay === "locked"'), board.includes('disabled={frozen || see.spotsLeft === "locked"'),
  board.includes("frozen ? undefined : !canEdit ?"), board.includes(".gdo .gsegs.frz .gseg.on:disabled{opacity:.35;cursor:not-allowed}")], [true, true, true, true]);
is("  To play now stays usable there: its buttons do not read the lock", [board.includes("disabled={!canEdit || shownNeeded == null || shownNeeded <= NEEDED_NOW_MIN}"), board.includes("disabled={!canEdit || (shownNeeded != null && shownNeeded >= neededNowMax(needed!))}"), /gday-make-(down|up)"[^>]*\n\s*disabled=\{[^}]*frozen/.test(board)], [true, true, false]);
is("  Cancels below stays usable: its buttons do not read the lock", /data-testid="gday-step-(down|up)"[^>]*\n\s*disabled=\{[^}]*frozen/.test(board), false);

console.log("\nthe To play verdict reads what MatchDay stored");
is("a step in force: landed when it is the number sent", [neededLanded({ ...waiting, neededNow: 3, markInForce: 12 }, 3), neededLanded({ ...waiting, neededNow: 2, markInForce: 12 }, 3)], [true, false]);
is("no step in force, every step written: landed, though neededNow reads nothing", neededLanded({ ...far, ladder: { fakeNeeded36h: 9, fakeNeeded24h: 9, fakeNeeded12h: 9, fakeNeeded6h: 9, fakeNeeded3h: 9 } }, 9), true);
is("  the old judgement of the same answer was not applied", pickPlayersNeeded({ ...far })?.neededNow === 9, false);
is("  the steps as they were: not landed, and the line says what is stored", [neededLanded(far, 9), storedWords(neededStored(far))], [false, "steps 2, 2, 2, 2, 2"]);
is("  one step differing is not landed", neededLanded({ ...far, ladder: { fakeNeeded36h: 9, fakeNeeded24h: 9, fakeNeeded12h: 9, fakeNeeded6h: 9, fakeNeeded3h: 2 } }, 9), false);
is("the line's words: the step in force, the steps, or nothing", [storedWords({ neededNow: 3, steps: [3, 3, 3, 3, 3] }), storedWords({ neededNow: null, steps: [9, 9, null, 9, 9] }), storedWords({ neededNow: null, steps: null }), storedWords(undefined)], ["3", "steps 9, 9, none, 9, 9", "nothing", "nothing"]);
const pn = strip("src/app/api/matchday/[env]/matches/[id]/players-needed/route.ts");
is("the route judges and answers with what was stored", [pn.includes("applied: (_b, after) => neededLanded(after, needed)"), pn.includes("stored: neededStored(afterRaw)"), board.includes("but it stored ${storedWords(j?.stored as NeededStored | undefined)} rather than ${needed}.")], [true, true, true]);

console.log("\na lower Cancels below that makes the match");
is("waiting with 3 real: 3 or fewer makes it, with the board's question", sent(waiting).makes, { atOrBelow: 3, question: makesMatchNow(pickPlayersNeeded(waiting), 3)!.question });
is("  the question names Game on and the players", /sends Game on to 3 players/.test(String((sent(waiting).makes as { question: string }).question)), true);
is("  one above is not asked about", makesMatchNow(pickPlayersNeeded(waiting), 4), null);
is("shown spots left but still waiting: still asked", (sent(shown).makes as { atOrBelow: number }).atOrBelow, 3);
is("a made match: nothing to ask", [sent(made).makes, appMakes(pickPlayersNeeded(made)!)], [null, null]);

console.log("\nthe manager rows");
const m = (x: object) => ({ id: 1, maxPlayerCount: 18, isCancelled: false, managerId: 7, manager: { id: 7, firstName: "Luis", lastName: "Mendoza" }, secondManagerId: null, secondManager: null, ...x });
is("one manager: the name and Manager Pay's own rate", sheetManagers(m({})), [{ slot: "managerId", id: 7, name: "Luis Mendoza", pay: payAmount(18, false) }]);
is("a tournament-size match pays its rate", sheetManagers(m({ maxPlayerCount: 36 }))[0]!.pay, payAmount(36, false));
is("two managers: one row each, in the editor's slots, at the co-managed rate", sheetManagers(m({ maxPlayerCount: 36, secondManagerId: 8, secondManager: { id: 8, firstName: "Ana", lastName: "Ruiz" } })),
  [{ slot: "managerId", id: 7, name: "Luis Mendoza", pay: payAmount(36, true) }, { slot: "secondManagerId", id: 8, name: "Ana Ruiz", pay: payAmount(36, true) }]);
is("no manager: no row", sheetManagers(m({ managerId: null, manager: null })), []);
is("a cancelled match pays nothing", sheetManagers(m({ isCancelled: true }))[0]!.pay, 0);
is("the id from the person when the row has no id column", sheetManagers(m({ managerId: undefined }))[0]!.id, 7);
is("no name sent: never blank", sheetManagers(m({ manager: { id: 7 } }))[0]!.name, "Manager 7");

console.log("\nthe waitlist popup");
const at = (t: string) => ({ createdAt: t, updatedAt: t });
const holds = { match: { kickoff: "2026-12-31T03:00:00.000Z" }, serverNow: "2026-12-31T01:30:00.000Z", rows: [
  { userId: 11, name: "Diego R", email: "d@example.com", phoneNumber: "+12105550142", where: "WAITLIST", current: true, spots: 1, waitlistEntryId: 5, waitlist: { position: 2 }, times: at("2026-12-31T01:00:00.000Z") },
  { userId: 12, name: "Sam K", email: null, phoneNumber: null, where: "WAITLIST", current: true, spots: 2, waitlistEntryId: 4, waitlist: { position: 1 }, times: at("2026-12-31T00:30:00.000Z") },
  { userId: 13, name: "On The Match", email: null, phoneNumber: "+12105550100", where: "SPOT", current: true, spots: 1, waitlistEntryId: null, waitlist: null, times: at("2026-12-30T20:00:00.000Z") },
  { userId: 14, name: "Tournament Spot", email: null, phoneNumber: null, where: "TOURNAMENT_SPOT", current: true, spots: 1, waitlistEntryId: null, waitlist: null, times: at("2026-12-30T21:00:00.000Z") },
] };
const line = (() => { try { return sheetWaitlist(pickWaitlist(holds).rows); } catch (e) { return String(e); } })();
is("in MatchDay's order, with the number as shown and as it copies, and nothing else of the person", line, Array.isArray(line) ? [
  { position: 1, name: "Sam K", phone: null, phoneCopy: null, spots: 2 },
  { position: 2, name: "Diego R", phone: "+1 210 555 0142", phoneCopy: "+12105550142", spots: 1 },
] : "the holds view did not parse");
is("  no email and no user id leave the route's shape", Array.isArray(line) ? line.every((r) => !("email" in r) && !("userId" in r)) : false, true);
is("an answer that is not the holds view fails the read, never reads as nobody waiting", (() => { try { pickWaitlist({}); return "no throw"; } catch { return "throws"; } })(), "throws");

console.log("\nthe routes");
const wl = strip("src/app/api/app/[env]/matches/[id]/waitlist/route.ts");
is("the waitlist route only reads", [/export const GET/.test(wl), /export (async function|const) (POST|PUT|DELETE|PATCH)/.test(wl), /apiWrite|recordWrite/.test(wl)], [true, false, false]);
is("  behind the app's read gate, then the city of the LIVE match, before anything is answered", [wl.indexOf("authenticateApp(") < wl.indexOf("readRefusal(") && wl.indexOf("readRefusal(") < wl.indexOf("apiGet<"), wl.indexOf("cityAllowed(") < wl.indexOf("sheetWaitlist("), wl.includes("CONFINED_CITY_ERROR"), wl.includes("status: 403")], [true, true, true, true]);
is("  the review account gets it masked", wl.includes("export const GET = reviewMasked(getRoute)"), true);
const today = strip("src/app/api/app/[env]/today/route.ts");
is("Gameday carries the manager rows from the list row it already holds: no request added", [today.includes("managers: sheetManagers(raw0)"), today.split("apiGet").length - 1, today.split("readAppRows(").length - 1], [true, 0, 1]);
const adj = strip("src/app/api/app/[env]/matches/[id]/adjust/route.ts");
is("the switch is the desktop's own show-now handler, once, and writes nothing itself", [adj.split("desktopShowNowPut").length - 1, /apiWrite\(/.test(adj)], [2, false]);
is("  sent by itself, never with a number", adj.includes("Send showNow by itself. Nothing was changed."), true);
is("  judged by the board's verdict on the match read back", adj.includes("showNowVerdict(wantSee, after.state === \"reading\" ? after.reading : null, live.capacity)"), true);
is("the question is asked before any write, and only of an app that says it can ask", [adj.indexOf("makesMatchNow(needed.state") < adj.indexOf("const saveId = randomUUID()"), adj.includes("\"confirmMakesMatch\" in body && body.confirmMakesMatch !== true"), adj.includes("status: 409")], [true, true, true]);
is("  an app that sends nothing about it (the live one) is not asked", /body && "confirmMakesMatch" in body/.test(adj), true);
is("the sheet's read carries the managers from the match it already read", adj.includes("managers: sheetManagers(m.match)"), true);
is("  and the switch under its own key, on the read and after every save", [adj.split("playersSee: see }").length - 1, adj.split("playersSee: seeNow }").length - 1, adj.split("playersSee: seeAfter }").length - 1], [1, 3, 1]);
is("the pill for a sheet opened off Gameday: only when asked, only still to come, one list for the match's own day and city, beside the reading", [adj.includes('searchParams.get("app") === "1"'), adj.includes("wantApp && toCome && day ? readAppRows(env, day, [{ id: Number(id), cityId: typeof cityId === \"number\" ? cityId : null }], { sideBySide: 1 })"), adj.indexOf("readPlayersNeeded(env, id, m.match),") < adj.indexOf("wantApp && toCome && day ?") && adj.indexOf("const [reading, app] = await Promise.all([") < adj.indexOf("readPlayersNeeded(env, id, m.match),"), adj.includes("app: appCard(appRow)"), /\/matches\/\$\{id\}`\)[^\n]*holdSummary/.test(adj)], [true, true, true, true, false]);
is("  after the city check, so another city's pill is never read for a confined account", adj.indexOf("CONFINED_CITY_ERROR }, { status: 403 });") < adj.indexOf("wantApp && toCome && day ?"), true);
is("the app's route refuses the switch with no step in force, before any write, and not a To play number", [adj.includes("if (wantSee != null && needed.state === \"reading\" && noStepInForce(needed.reading)) {"), adj.indexOf("noStepInForce(needed.reading)") < adj.indexOf("const saveId = randomUUID()"), /wantMore != null\) && needed\.state === "reading" && noStepInForce/.test(adj)], [true, true, false]);
is("extra pay: nothing here invents a route for it", [/extra-?pay/i.test(adj), /extra-?pay/i.test(today), /extra-?pay/i.test(wl)], [false, false, false]);

console.log("\nthe PRICE card and its save");
const at10 = { registrationPrice: 1000, normalPrice: null, isCancelled: false, endDateUtc: "2027-01-02T02:00:00.000Z" }, off8 = { ...at10, registrationPrice: 800, normalPrice: 1000 };
const T = Date.parse("2027-01-02T00:00:00.000Z"), ten = { registrationPrice: 1000, normalPrice: null }, eight = { registrationPrice: 800, normalPrice: 1000 };
const no = (want: number | null, seenP: typeof ten | typeof eight, match: object, t = T) => { const r = sheetDiscountRefusal(want, seenP, match as Record<string, unknown>, t); return r ? [r.status, r.priceChanged ?? false] : null; };
is("the two prices, only where the API has discounts", [sheetPrice(at10), sheetPrice(off8), sheetPrice({ registrationPrice: 1000 })], [ten, eight, null]);
is("set, change, clear, and cents pass", [no(800, ten, at10), no(700, eight, off8), no(null, eight, off8), no(750, ten, at10)], [null, null, null, null]);
is("the match editor's limits: not at or above the normal price, not $0", [no(1000, ten, at10), no(1200, eight, off8), no(0, ten, at10)], [[400, false], [400, false], [400, false]]);
is("the price moved since staff saw it: refused, marked, and the new price said", [no(800, ten, { ...at10, registrationPrice: 1200 }), no(null, eight, at10), /now \$12\.00 with no discount/.test(sheetDiscountRefusal(800, ten, { ...at10, registrationPrice: 1200 }, T)!.error), /now \$8\.00, normally \$10\.00/.test(sheetDiscountRefusal(700, ten, off8, T)!.error)], [[409, true], [409, true], true, true]);
is("cancelled and ended are refused; a match under way is not", [no(800, ten, { ...at10, isCancelled: true }), no(800, ten, at10, Date.parse(at10.endDateUtc)), no(800, ten, at10, Date.parse(at10.endDateUtc) - 1)], [[409, false], [409, false], null]);
is("a free match is refused", no(100, { registrationPrice: 0, normalPrice: null }, { ...at10, registrationPrice: 0 }), [400, false]);
is("an API without discounts is refused", no(800, ten, { ...at10, normalPrice: undefined }), [409, false]);
is("the seen price must be whole", [pricePairFrom(ten), pricePairFrom({ registrationPrice: 1000 }), pricePairFrom(null), pricePairFrom({ registrationPrice: "10", normalPrice: null })], [ten, null, null, null]);
const put = strip("src/app/api/matchday/[env]/matches/[id]/route.ts");
is("the save is the match editor's own PUT, checked before the first write and written first", [adj.includes('call("price", desktopMatchPut,'), adj.indexOf("sheetDiscountRefusal(") < adj.indexOf("const saveId = randomUUID()"), adj.indexOf('call("price"') < adj.indexOf('call("minimum"'), /registrationPrice:/.test(adj)], [true, true, true, false]);
is("  after the city check", adj.lastIndexOf("CONFINED_CITY_ERROR }, { status: 403 })") < adj.indexOf("sheetDiscountRefusal(wantPrice"), true);
is("  the PUT checks the seen price on its own read, before it writes, and only when it is sent", [put.includes("if (body?.priceSeen !== undefined) {"), put.indexOf("priceMovedRefusal(seen, cached)") > put.indexOf("let cached = await apiGet"), put.indexOf("priceMovedRefusal(seen, cached)") < put.indexOf("await recordWrite(")], [true, true, true]);

console.log(`\napp-sheet: ${pass} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
