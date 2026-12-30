/* ONE NUMBER AND A SWITCH FOR WHAT PLAYERS SEE (Ryan, 2026-12-29; src/lib/playersNeeded.ts; the backend's "Show
 * now"). The switch's positions, which number the one box holds, the question before a minimum that makes the
 * match, the refusals in this screen's words, the line after a tap, and the row's cancels-in countdown, all from
 * the backend's own answer shapes (backend docs/1.93-show-now.md and matches.service.ts playersNeededOf at
 * 4b075a44; the sentences from hold-rules.ts). */
import { readFileSync } from "node:fs";
import {
  appNeeded, isWaiting, pickPlayersNeeded, showNowVerdict, spotsLeftRefusal, moreToPlayRefusal, playersSee, adjustNumber,
  canGoBackToWaiting, gameOnLine, makesMatchNow, seeRefusal, SEE_REFUSALS, MADE_IS_MADE, NO_SHOW_NOW_HERE, NOT_FILLING, type NeededRead,
} from "../src/lib/playersNeeded";
import { isMade, minsToDeadline, showsDeadline, type ApiMatch } from "../src/lib/gamedayModel";
import { trimMatch } from "../src/lib/gamedayApiShape";

let pass = 0; const fails: string[] = [];
const is = (m: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`  ✓ ${m}`); }
  else { fails.push(m); console.log(`  ✗ ${m} got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); }
};

// Minimum 10, 3 real, 5 fake, capacity 18: the match in the design. Waiting, Show now off and allowed.
const off = {
  matchId: 21659, ladder: {}, markInForce: 24, neededNow: 2, waitingForMinimum: true, minPlayers: 10, realPlayers: 3,
  fakePlayers: 5, fakeLimit: 6, shown: { counted: 8, moreToPlay: 2 },
  showNow: false, showNowInForce: false, showNowAt: null, showNowBy: null, showNowRefused: null, realMoreToPlay: 7,
};
// The same match shown now, as the doc's example answers: waitingForMinimum FALSE, fakeLimit null, 0 more to play.
const on = {
  ...off, waitingForMinimum: false, fakeLimit: null, fakePlayers: 8, shown: { counted: 11, moreToPlay: 0 },
  showNow: true, showNowInForce: true, showNowAt: "2026-12-29T18:22:34.000Z", showNowBy: { id: 30796, name: "Staff Name" },
  added: 3, removed: 0,
};
const CARD = "Show now can't be turned on for this match: its city uses card holds. It only works where players pay when they join.";
const NEEDS = "Show now can only be turned on for a match on the 1.93 rules.";
const NOT_WAITING = "Show now can only be turned on while a match waits for its minimum. This match is already on, or has no minimum to reach, so it shows spots left already.";
const cardHolds = { ...off, showNowRefused: CARD };
const made = { ...off, waitingForMinimum: false, fakeLimit: null, shown: null, showNowRefused: NOT_WAITING, realMoreToPlay: null };
// Staging today, and production before 2cddbd75: the reading without any of the new keys.
const old = { matchId: 1, markInForce: 24, neededNow: 2, waitingForMinimum: true, minPlayers: 10, realPlayers: 3, fakePlayers: 5, fakeLimit: 6, shown: { counted: 8, moreToPlay: 2 } };
const P = (x: object) => pickPlayersNeeded(x)!;

console.log("\nreading the answer");
is("off: the setting, and the real players still needed", [P(off).showNow, P(off).showNowInForce, P(off).showNowRefused, P(off).realMoreToPlay, P(off).shownCounted], [false, false, null, 7, 8]);
is("on: in force, 11 counted, 0 more to play, still 7 real players short", [P(on).showNow, P(on).showNowInForce, P(on).shownCounted, P(on).moreToPlay, P(on).realMoreToPlay, P(on).waitingForMinimum], [true, true, 11, 0, 7, false]);
is("a refusal is read as the backend worded it (staging 14175 sent exactly this, 2026-12-29)", P(cardHolds).showNowRefused, CARD);
is("an API without the fields: showNow is null, never false", [P(old).showNow, P(old).showNowInForce, P(old).showNowRefused], [null, false, null]);

console.log("\nthe Players see switch");
is("waiting: To play is on, Spots left can be tapped", playersSee(P(off)), { toPlay: "sel", spotsLeft: "tap", why: null });
is("switched to Spots left: Spots left is on, To play can be tapped", playersSee(P(on)), { toPlay: "tap", spotsLeft: "sel", why: null });
is("really made: Spots left is on, To play is locked with the reason", playersSee(P(made)), { toPlay: "locked", spotsLeft: "sel", why: MADE_IS_MADE });
is("  locked for every made match until the backend has a way back", [canGoBackToWaiting(P(made)), canGoBackToWaiting(P(on))], [false, false]);
is("a made match that still has the setting on, not in force: locked the same", playersSee(P({ ...made, showNow: true }))?.toPlay, "locked");
is("card holds, waiting: Spots left can still be tapped, the tap says why not", playersSee(P(cardHolds)), { toPlay: "sel", spotsLeft: "tap", why: null });
is("an API without the fields, waiting: Spots left is locked, never a live button", playersSee(P(old)), { toPlay: "sel", spotsLeft: "locked", why: NO_SHOW_NOW_HERE });
is("no reading (today's rules): no switch", [playersSee(null), playersSee(undefined)], [null, null]);

console.log("\nthe one number box");
is("waiting, To play: the spots to make number", adjustNumber(P(off)), "toPlay");
is("switched to Spots left, though the server says waitingForMinimum false: spots left", [P(on).waitingForMinimum, adjustNumber(P(on))], [false, "spotsLeft"]);
is("made, and a match with no reading: spots left", [adjustNumber(P(made)), adjustNumber(null)], ["spotsLeft", "spotsLeft"]);
is("the line under the row", gameOnLine("3:45 PM", 10), "Players see GAME ON. It still cancels at 3:45 PM if under 10 real players.");

console.log("\na lower minimum that makes the match");
const Q = "This makes the match now and sends Game on to 3 players. It cannot be undone by raising the minimum again.";
is("3 real, new minimum 3: asked, in Ryan's words", makesMatchNow(P(off), 3), { players: 3, question: Q });
is("3 real, new minimum 2: asked", makesMatchNow(P(off), 2)?.players, 3);
is("control: 3 real, new minimum 4: not asked", makesMatchNow(P(off), 4), null);
is("shown as made but still waiting: asked", makesMatchNow(P(on), 3)?.question, Q);
is("already made: not asked", makesMatchNow(P(made), 3), null);
is("no reading: not asked", makesMatchNow(null, 3), null);
is("1 player is not 1 players", makesMatchNow(P({ ...off, realPlayers: 1 }), 1)?.question, "This makes the match now and sends Game on to 1 player. It cannot be undone by raising the minimum again.");

console.log("\nthe backend's refusals, in this screen's words");
is("by errorCode", [seeRefusal("SHOW_NOW_NOT_WITH_CARD_HOLDS", CARD), seeRefusal("SHOW_NOW_NOT_WAITING", NOT_WAITING), seeRefusal("SHOW_NOW_NEEDS_193", NEEDS)], [SEE_REFUSALS.SHOW_NOW_NOT_WITH_CARD_HOLDS, SEE_REFUSALS.SHOW_NOW_NOT_WAITING, SEE_REFUSALS.SHOW_NOW_NEEDS_193]);
is("by the sentence the reading carries (no code there)", [seeRefusal(null, CARD), seeRefusal(null, NOT_WAITING), seeRefusal(null, NEEDS)], [SEE_REFUSALS.SHOW_NOW_NOT_WITH_CARD_HOLDS, SEE_REFUSALS.SHOW_NOW_NOT_WAITING, SEE_REFUSALS.SHOW_NOW_NEEDS_193]);
is("none of the three says Show now", Object.values(SEE_REFUSALS).some((t) => /show now/i.test(t)), false);
is("  control: the backend's own sentences do", [CARD, NOT_WAITING, NEEDS].every((t) => /show now/i.test(t)), true);
is("another refusal is shown as the backend worded it", seeRefusal("MATCH_IS_CANCELLED", "This match is cancelled."), "This match is cancelled.");
is("nothing said: null", seeRefusal(null, null), null);

console.log("\nthe line after the switch is tapped");
is("Spots left, landed: what players see and the fakes", showNowVerdict(true, P(on), 18), { s: "landed", msg: "LANDED: players now see GAME ON, 7 spots left \u00b7 8 fake" });
is("  1 spot is not 1 spots", showNowVerdict(true, P({ ...on, shown: { counted: 17, moreToPlay: 0 } }), 18).msg, "LANDED: players now see GAME ON, 1 spot left \u00b7 8 fake");
is("  no capacity known: no number invented", showNowVerdict(true, P(on), null).msg, "LANDED: players now see GAME ON, spots left \u00b7 8 fake");
is("To play, landed: back to more to play", showNowVerdict(false, P(off), 18), { s: "landed", msg: "LANDED: players now see 2 more to play \u00b7 5 fake" });
is("To play, and the match was made meanwhile: landed, and said", showNowVerdict(false, P(made), 18).s, "landed");
is("Spots left asked, still more to play: not applied", showNowVerdict(true, P(off), 18), { s: "failed", msg: "NOT APPLIED: MatchDay answered, but players still see more to play." });
is("  with a reason: the reason, in this screen's words", showNowVerdict(true, P(cardHolds), 18).msg, `NOT APPLIED: ${SEE_REFUSALS.SHOW_NOW_NOT_WITH_CARD_HOLDS}`);
is("saved but not in force: not applied", showNowVerdict(true, P({ ...made, showNow: true }), 18).s, "failed");
is("To play asked, still spots left: not applied", showNowVerdict(false, P(on), 18), { s: "failed", msg: "NOT APPLIED: MatchDay answered, but players still see spots left." });
is("nothing read back: not applied, never landed", [showNowVerdict(true, null, 18).s, showNowVerdict(true, P(old), 18).s], ["failed", "failed"]);

/* THE ROW'S "CANCELS IN" COUNTDOWN (gamedayModel showsDeadline): short on real players, auto-cancel armed, still to
 * come, and NOT a match the backend has marked made. */
console.log("\nthe cancels-in countdown");
const now = Date.parse("2026-12-30T18:00:00Z");
const row = (x: object = {}): ApiMatch => ({
  id: 1, name: "m", startDate: "2026-12-30T16:00:00.000Z", startDateUtc: "2026-12-30T22:00:00.000Z", isCancelled: false,
  autoCanceled: true, autoCanceledMinutes: 60, minPlayerCount: 10, maxPlayerCount: 18, _count: { players: 9, fakePlayers: 3 }, ...x,
} as unknown as ApiMatch);
is("control: waiting, 6 real of 10: shown, 3 hours to the deadline", [showsDeadline(row({ holdRules: true, holdState: "WAITING" }), now), minsToDeadline(row(), now)], [true, 180]);
is("  it is kickoff less autoCanceledMinutes", minsToDeadline(row({ autoCanceledMinutes: 90 }), now), 150);
is("control: today's rules, no holdState: shown, as before", showsDeadline(row(), now), true);
is("made by the backend's mark, 6 real of 10: NOT shown", [isMade(row({ holdRules: true, holdState: "ON" })), showsDeadline(row({ holdRules: true, holdState: "ON" }), now)], [true, false]);
is("holdState ON without holdRules is not read as made", isMade(row({ holdState: "ON" })), false);
is("a row with no holdState is never read as made", [isMade(row({ holdRules: true })), showsDeadline(row({ holdRules: true }), now)], [false, true]);
is("the list row carries the mark only as a string", [trimMatch({ id: 1, holdRules: true, holdState: "ON" } as never).holdState, "holdState" in trimMatch({ id: 1, holdRules: true } as never), "holdState" in trimMatch({ id: 1, holdState: null } as never)], ["ON", false, false]);

console.log("\nspots left while it is shown now");
const shown: NeededRead = { state: "reading", reading: P(on) }, filling: NeededRead = { state: "reading", reading: P(off) };
is("control: refused while filling and not shown", spotsLeftRefusal(filling)?.status, 409);
is("allowed while shown now, here and in the fakes route (isWaiting false)", [spotsLeftRefusal(shown), isWaiting(shown)], [null, false]);
is("more to play is refused while shown now", moreToPlayRefusal(shown, 2), { status: 409, error: NOT_FILLING });
is("the staff app's reading is unchanged by the new keys", Object.keys(appNeeded(filling)!).sort(), ["fakePlayers", "highest", "lowest", "markInForce", "minPlayers", "moreToPlay", "neededNow", "realPlayers", "waitingForMinimum"]);

/* SOURCE, because an HTTP boundary and a login stand between this suite and the route: one write, to show-now,
 * with the body { on }, through recordWrite, on the editMatches gate inside the city scope, and the refusal read
 * beforehand comes before it. Negatives beside each positive. */
console.log("\nthe route");
const src = readFileSync("src/app/api/matchday/[env]/matches/[id]/show-now/route.ts", "utf8");
const code = src.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
is("one write call in the file", code.split("apiWrite(").length - 1, 1);
is("  it is the PUT to show-now with { on }", code.includes('apiWrite(env, "PUT", `/admin/matches/${id}/show-now`, { on }, actor)'), true);
is("  inside recordWrite", code.indexOf("recordWrite(") > 0 && code.indexOf("recordWrite(") < code.indexOf("apiWrite(env,"), true);
is("gate: editMatches, then the city scope, both before the write", [code.indexOf('authenticateCapability(req, "editMatches")'), code.indexOf("assertMatchInScope(auth.supabase, auth.confinedCity, id, env)"), code.indexOf("recordWrite(")].every((n, i, a) => n > 0 && (i === 0 || n > a[i - 1])), true);
is("  no admin-only gate", /authenticateAdmin\b|is_admin/.test(code), false);
is("the refusal read beforehand stops it before the write", code.indexOf("before.showNowRefused") > 0 && code.indexOf("before.showNowRefused") < code.indexOf("recordWrite("), true);
is("a 403's errorCode is read for the plain sentence", code.includes("seeRefusal(code, said)") && code.includes("matchdayErrorCode(e.bodySnippet)"), true);
is("no GET handler: the setting is read with players-needed", /export async function GET/.test(code), false);

console.log(`\nshow-now: ${pass} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
