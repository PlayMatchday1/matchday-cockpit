/* WHICH NUMBER STAFF CHANGE ON A 1.93 MATCH (src/lib/playersNeeded.ts): "more to play" while it waits for its
 * minimum, spots left otherwise. The decisions the staff app's Adjust route makes before it writes anything. */
import { readFileSync } from "node:fs";
import { appNeeded, moreToPlayRefusal, pickPlayersNeeded, spotsLeftRefusal, STILL_FILLING, NOT_FILLING, NEEDED_UNREADABLE, type NeededRead } from "../src/lib/playersNeeded";
import { buildReducePlan, type ReducePlayer } from "../src/lib/reduceTwoTeams";

let pass = 0; const fails: string[] = [];
const is = (m: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`  ✓ ${m}`); }
  else { fails.push(m); console.log(`  ✗ ${m} got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); }
};
// Minimum 10, 4 real, 4 fakes: the backend's own answer shape (matches.service.ts playersNeededOf).
const raw = { matchId: 1, markInForce: 24, neededNow: 2, waitingForMinimum: true, minPlayers: 10, realPlayers: 4, fakePlayers: 4, fakeLimit: 5, shown: { counted: 8, moreToPlay: 2 } };
const read = (x: object = {}): NeededRead => ({ state: "reading", reading: pickPlayersNeeded({ ...raw, ...x })! });
const none: NeededRead = { state: "none" }, bad: NeededRead = { state: "unreadable", error: "HTTP 500" };
const made = read({ waitingForMinimum: false, fakeLimit: null, shown: null });

console.log("\nspots left");
is("refused while the match is filling, in Ryan's words", spotsLeftRefusal(read()), { status: 409, error: STILL_FILLING });
is("  the words", STILL_FILLING, "This match is still filling. Update the staff app to change this number.");
is("allowed once made", spotsLeftRefusal(made), null);
is("allowed where the API has none of it", spotsLeftRefusal(none), null);
is("refused when it cannot be read", spotsLeftRefusal(bad), { status: 502, error: NEEDED_UNREADABLE });

console.log("\nmore to play");
is("1 and the top are allowed", [moreToPlayRefusal(read(), 1), moreToPlayRefusal(read(), 6)], [null, null]);
is("0 and past the top are not", [moreToPlayRefusal(read(), 0)?.status, moreToPlayRefusal(read(), 7)?.error], [400, "More to play must be between 1 and 6."]);
is("a new Cancels below moves the top", [moreToPlayRefusal(read(), 8, 12), moreToPlayRefusal(read(), 6, 8)?.error], [null, "More to play must be between 1 and 4."]);
is("a Cancels below the real players already meet leaves nothing to set", moreToPlayRefusal(read(), 1, 4)?.status, 400);
is("refused once made, never turned into spots left", moreToPlayRefusal(made, 2), { status: 409, error: NOT_FILLING });
is("refused where the API has none of it", moreToPlayRefusal(none, 2)?.status, 409);
is("refused when it cannot be read", moreToPlayRefusal(bad, 2)?.status, 502);

console.log("\nwhat the app is sent");
is("the number players see, and its limits", (({ waitingForMinimum, moreToPlay, lowest, highest }: Record<string, unknown>) => [waitingForMinimum, moreToPlay, lowest, highest])(appNeeded(read()) as never), [true, 2, 1, 6]);
is("  what players see, not the setting, right after a join", appNeeded(read({ realPlayers: 5, shown: { counted: 9, moreToPlay: 1 } })), { waitingForMinimum: true, moreToPlay: 1, lowest: 1, highest: 5, minPlayers: 10, realPlayers: 5, fakePlayers: 4, markInForce: 24, neededNow: 2 });
is("made: no number and no limits", (({ waitingForMinimum, moreToPlay, highest }: Record<string, unknown>) => [waitingForMinimum, moreToPlay, highest])(appNeeded(made) as never), [false, null, null]);
is("nothing at all where the API has none of it", appNeeded(none), null);
is("unreadable is said, never read as made", appNeeded(bad)?.waitingForMinimum, null);

console.log("\nReduce to 2 while filling: no rung, so spots left takes no fake off");
const players: ReducePlayer[] = Array.from({ length: 8 }, (_, i) => ({ userMatchId: i + 1, team: (i % 4) + 1, playerNumber: Math.floor(i / 4) + 1, createdAt: `2026-01-0${i + 1}`, name: `P${i}`, isCancelled: false, isFake: i >= 4 }));
const shape = { maxPlayerCount: 32, maxTeamSize2Team: 18, teamCount: 4 };
is("control: spots left 12 of 18 with 4 real keeps 2 of 4", buildReducePlan({ ...shape, rungInForce: 12 }, players, 9).fakeKeepCount, 2);
is("filling: all 4 stay", buildReducePlan({ ...shape, rungInForce: null }, players, 9).fakeKeepCount, 4);

/* SOURCE, because the order of two HTTP calls cannot be seen from here: the refusal comes before the first write, and
 * "Cancels below" before more to play. Run for real on staging 2026-12-26. */
console.log("\nthe order in the Adjust route");
const src = readFileSync("src/app/api/app/[env]/matches/[id]/adjust/route.ts", "utf8");
const at = ["spotsLeftRefusal(needed)", 'await call("minimum"', 'await call("spots-ladder"', 'await call("more-to-play"'].map((s) => src.indexOf(s));
is("all four are there, in that order", at.every((n, i) => n > (i ? at[i - 1] : 0)), true);

console.log(`\nmore-to-play: ${pass} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
