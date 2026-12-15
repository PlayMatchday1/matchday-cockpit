import "server-only"; // no-op under --conditions=react-server
// The match panel's roster edits, tested where the rules actually live.
//   NODE_OPTIONS=--conditions=react-server npx tsx scripts/roster-edit-model-test.ts
//
// The browser suite proves the WIRING (no request until Save, the guard, the layout). This proves
// the RULES: what counts as a change, what order the writes go in, how a shuffled team sorts, what
// a duplicate spot does, and that no logged payload can carry a phone number.

import {
  emptyPending, normalizePending, pendingCount, effectiveRow, sortedTeam, spotsOfTeam,
  planMove, savePlan, clearApplied, teamCountConsequence,
  teamDropStranded, stageTeamCountWithFakes, teamDropError, teamDropFromRows, teamDropMessage,
  type Pending, type RosterOrigin, type EditRow,
} from "../src/lib/rosterEditModel";
import { phoneLast4 } from "../src/lib/changeLog";
import { classifyMatchSpots } from "../src/lib/gamedaySpots";
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
const ok = (n: string) => { pass++; console.log(`  ok  ${n}`); };
const bad = (n: string, d = "") => { fail++; console.log(`  XX  ${n} ${d}`); };
const eq = (n: string, got: unknown, want: unknown) =>
  JSON.stringify(got) === JSON.stringify(want) ? ok(n) : bad(n, `\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`);
const is = (n: string, got: unknown, want: unknown) => (got === want ? ok(n) : bad(n, `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`));

const row = (umId: number, team: number, playerNumber: number | null, name: string, phone: string | null = "+15125550000", fake = false): EditRow =>
  /* ITEMISED: EditRow gained playerId, member and email. The factory defaults playerId to the umId,
   * so every fixture below keeps one row per person and the existing assertions are unchanged —
   * a shared playerId is what makes a guest, and no fixture here was ever testing that. */
  ({ umId, team, playerNumber, name, phone, fake, playerId: umId, member: false, email: null,
     paid: 0, charged: 0, credit: 0, paidStatus: null });

// A 2-team match whose API order is deliberately shuffled — the real shape measured on production,
// where 55 of 95 teams came back out of order.
const ORIGIN: RosterOrigin = {
  teams: [{ id: 91, teamNumber: 1, name: "White" }, { id: 92, teamNumber: 2, name: "Green" }],
  rows: [
    row(1, 1, 9, "Wanda Nine"), row(2, 1, 4, "Wes Four"), row(3, 1, 5, "Will Five"),
    row(4, 1, 1, "Wynn One"), row(5, 1, 2, "Wade Two"), row(6, 1, 3, "Wren Three"),
    row(7, 2, 1, "Gina One"), row(8, 2, 2, "Gus Two"), row(9, 2, 4, "Gwen Four"),
  ],
};
const P = () => emptyPending();

console.log("\nRULE 1 — the diff IS the request body: a value returned to itself is not a change");
{
  const p = normalizePending({ ...P(), moves: { 2: { team: 1, playerNumber: 4 } } }, ORIGIN);
  eq("a move onto the row's OWN current team+spot is dropped", p.moves, {});
  is("...so it does not count", pendingCount({ ...P(), moves: { 2: { team: 1, playerNumber: 4 } } }, ORIGIN), 0);
}
{
  const p = normalizePending({ ...P(), names: { 91: "White" } }, ORIGIN);
  eq("a rename to the COMMITTED name is dropped", p.names, {});
  eq("...and a rename with only whitespace is dropped", normalizePending({ ...P(), names: { 91: "   " } }, ORIGIN).names, {});
  eq("a genuine rename survives, trimmed", normalizePending({ ...P(), names: { 91: "  Whites  " } }, ORIGIN).names, { 91: "Whites" });
}
is("teamCount equal to the current count is not a change", normalizePending({ ...P(), teamCount: 2 }, ORIGIN).teamCount, null);
is("teamCount different from the current count IS a change", normalizePending({ ...P(), teamCount: 4 }, ORIGIN).teamCount, 4);
{
  // a move for a row that is also being REMOVED is a wasted write against a real player
  const p = normalizePending({ ...P(), moves: { 3: { team: 2, playerNumber: 7 } }, removes: [3] }, ORIGIN);
  eq("a move on a row that is also being removed is dropped", Object.keys(p.moves), []);
  is("...and the removal stands", p.removes.length, 1);
}
{
  // team count applies FIRST, so a move into a team that is about to be deleted can never work
  const p = normalizePending({ ...P(), teamCount: 2, moves: { 1: { team: 4, playerNumber: 1 } } }, ORIGIN);
  eq("a move into a team a pending count reduction deletes is dropped", Object.keys(p.moves), []);
}
is("a removal for an unknown user-match is dropped", normalizePending({ ...P(), removes: [999] }, ORIGIN).removes.length, 0);

console.log("\nRULE 2 — save ORDER, because the writes are not atomic");
{
  const p: Pending = { teamCount: 4, moves: { 5: { team: 2, playerNumber: 7 } }, removes: [1], names: { 91: "Whites" } };
  const plan = savePlan(p, ORIGIN);
  eq("the plan is teamCount → move → remove → rename, in that order", plan.map((w) => w.kind), ["shape", "move", "remove", "teams"]);
  is("TEAM COUNT IS FIRST — a move to team 3 is invalid while the match still has two teams", plan[0].kind, "shape");
  is("renames are LAST — the only edit that cannot invalidate another", plan[plan.length - 1].kind, "teams");
  eq("the shape write sends teamNumbers and nothing else", (plan[0] as { fields: unknown }).fields, { teamNumbers: 4 });
  is("every write carries a human label for its own outcome line", plan.every((w) => typeof w.label === "string" && w.label.length > 0), true);
}
{
  const p: Pending = { teamCount: null, moves: { 6: { team: 2, playerNumber: 8 }, 2: { team: 2, playerNumber: 9 } }, removes: [5, 3], names: {} };
  const plan = savePlan(p, ORIGIN);
  eq("moves and removals are ordered deterministically, so a retry walks the same sequence",
    plan.map((w) => `${w.kind}:${(w as { umId: number }).umId}`), ["move:2", "move:6", "remove:3", "remove:5"]);
}
is("an empty pending state plans no writes", savePlan(P(), ORIGIN).length, 0);

console.log("\nclearApplied — forget what is now reality, never undo it");
{
  let p: Pending = { teamCount: 4, moves: { 5: { team: 2, playerNumber: 7 } }, removes: [1], names: { 91: "Whites" } };
  const plan = savePlan(p, ORIGIN);
  p = clearApplied(p, plan[0]);
  is("the applied team count stops being pending", p.teamCount, null);
  is("...and the untouched move is still pending", Object.keys(p.moves).length, 1);
  p = clearApplied(p, plan[1]);
  is("the applied move stops being pending", Object.keys(p.moves).length, 0);
  is("...while the removal and rename remain, for a deliberate retry", p.removes.length + Object.keys(p.names).length, 2);
}

console.log("\nITEM 5 — each team sorts by spot ascending, nulls last, collisions visible");
{
  const s = sortedTeam(ORIGIN, P(), 1);
  eq("White renders 1..N in order despite the API returning 9,4,5,1,2,3", s.map((x) => x.spot), [1, 2, 3, 4, 5, 9]);
  eq("...and the names follow their spots", s.map((x) => x.row.name), ["Wynn One", "Wade Two", "Wren Three", "Wes Four", "Will Five", "Wanda Nine"]);
  eq("Green sorts too", sortedTeam(ORIGIN, P(), 2).map((x) => x.spot), [1, 2, 4]);
  is("no row is marked as colliding when every spot is unique", s.some((x) => x.collision), false);
}
{
  const withNull: RosterOrigin = { ...ORIGIN, rows: [...ORIGIN.rows, row(10, 1, null, "Nula Nospot")] };
  const s = sortedTeam(withNull, P(), 1);
  eq("a NULL playerNumber sorts LAST, not as zero", s.map((x) => x.spot), [1, 2, 3, 4, 5, 9, null]);
  is("...it is the final row, not the first", s[s.length - 1].row.name, "Nula Nospot");
  is("...and it is not treated as a collision with anything", s.some((x) => x.collision), false);
}
{
  // Measured on production: 0 of 95 teams have a duplicate among the rows the panel renders (every
  // duplicate in the raw payload came from hidden WAITING retries). It is rare, which is exactly
  // why it must be marked — a rare wrong state that renders as normal survives forever.
  const dup: RosterOrigin = { ...ORIGIN, rows: [...ORIGIN.rows, row(11, 1, 3, "Dee Dupe")] };
  const s = sortedTeam(dup, P(), 1);
  eq("two rows sharing a spot BOTH render — neither is silently dropped", s.filter((x) => x.spot === 3).map((x) => x.row.name), ["Wren Three", "Dee Dupe"]);
  eq("...they are ADJACENT", s.map((x) => x.spot), [1, 2, 3, 3, 4, 5, 9]);
  eq("...and BOTH are marked as a collision", s.filter((x) => x.collision).map((x) => x.row.umId), [6, 11]);
  is("...while the rows around them are not", s.filter((x) => x.collision).length, 2);
}
{
  // "Pending moves sort into their NEW position immediately, so the list reads the way it will
  // look after Save" — the whole point of staging.
  const p = { ...P(), moves: { 1: { team: 1, playerNumber: 6 } } };  // Wanda 9 → 6
  eq("a pending move sorts into its NEW position at once", sortedTeam(ORIGIN, p, 1).map((x) => x.spot), [1, 2, 3, 4, 5, 6]);
  is("...and the moved row is marked", sortedTeam(ORIGIN, p, 1).find((x) => x.row.umId === 1)?.moved, true);
  const cross = { ...P(), moves: { 1: { team: 2, playerNumber: 6 } } };  // Wanda → team 2
  eq("a pending CROSS-TEAM move leaves the old team", sortedTeam(ORIGIN, cross, 1).map((x) => x.row.umId), [4, 5, 6, 2, 3]);
  eq("...and appears in the new one, in spot order", sortedTeam(ORIGIN, cross, 2).map((x) => x.spot), [1, 2, 4, 6]);
}
{
  const p = { ...P(), removes: [4] };
  is("a row pending removal still RENDERS (struck through), rather than vanishing before Save",
    sortedTeam(ORIGIN, p, 1).some((x) => x.row.umId === 4 && x.removed), true);
}

console.log("\nthe move picker — one control, two steps, swap and open spot the same gesture");
{
  const spots = spotsOfTeam(ORIGIN, P(), 2, 6);
  eq("the grid offers every spot up to the team's capacity", spots.map((s) => s.n), [1, 2, 3, 4, 5, 6]);
  eq("...naming who holds each one", spots.map((s) => s.who?.name ?? null), ["Gina One", "Gus Two", null, "Gwen Four", null, null]);
  is("an OCCUPIED spot is offered, not blocked — picking it is the swap", spots.find((s) => s.n === 1)?.who?.name, "Gina One");
}
{
  const p = planMove(P(), ORIGIN, ORIGIN.rows[0], 2, 3);   // Wanda (t1 #9) → team 2 spot 3, empty
  eq("moving into an EMPTY spot stages ONE move", Object.keys(p.moves), ["1"]);
  eq("...to exactly where it was aimed", p.moves[1], { team: 2, playerNumber: 3 });
}
{
  const p = planMove(P(), ORIGIN, ORIGIN.rows[0], 2, 1);   // Wanda (t1 #9) → team 2 spot 1, held by Gina
  eq("moving onto an OCCUPIED spot stages TWO moves — it is a swap", Object.keys(p.moves).sort(), ["1", "7"]);
  eq("...the mover takes the target spot", p.moves[1], { team: 2, playerNumber: 1 });
  eq("...and the occupant takes the mover's old place", p.moves[7], { team: 1, playerNumber: 9 });
  const plan = savePlan(p, ORIGIN);
  is("a swap is TWO separate writes — the API has no swap and no transaction", plan.length, 2);
}
{
  // moving a player back to where they came from, in two steps, must leave NOTHING pending
  let p = planMove(P(), ORIGIN, ORIGIN.rows[0], 2, 3);
  p = planMove(p, ORIGIN, ORIGIN.rows[0], 1, 9);
  is("a move OUT and back again is not a change", pendingCount(p, ORIGIN), 0);
}

console.log("\nthe consequence line, stated BEFORE the click");
{
  const line = teamCountConsequence(ORIGIN, P(), 1)!;
  is("dropping to 1 team names the team removed", line.includes("Team 2 is removed"), true);
  is("...and counts the players who move", line.includes("3 players move to team 1"), true);
  is("...and refuses to claim it knows where the server puts them", line.includes("the SERVER decides where"), true);
  is("growing the team count says nobody moves", teamCountConsequence(ORIGIN, P(), 4)!.includes("Nobody moves"), true);
  is("the current count has no consequence to state", teamCountConsequence(ORIGIN, P(), 2), null);
  const withMove = { ...P(), teamCount: 4, moves: { 1: { team: 4, playerNumber: 1 } } };
  is("a reduction warns that it will drop pending moves into removed teams",
    teamCountConsequence(ORIGIN, withMove, 2)?.includes("pending move") ?? false, false); // 2 is the current count → no line
  is("...and does warn when the reduction is real",
    teamCountConsequence({ ...ORIGIN, teams: [...ORIGIN.teams, { id: 93, teamNumber: 3, name: "Blue" }, { id: 94, teamNumber: 4, name: "Black" }] }, withMove, 2)!.includes("pending move"), true);
}

console.log("\neffectiveRow — what the UI draws is what Save will send");
{
  const p = { ...P(), moves: { 2: { team: 2, playerNumber: 5 } }, removes: [3] };
  eq("a moved row reports its NEW place", effectiveRow(ORIGIN.rows[1], p, ORIGIN), { team: 2, playerNumber: 5, moved: true, removed: false });
  eq("a removed row reports itself removed", effectiveRow(ORIGIN.rows[2], p, ORIGIN), { team: 1, playerNumber: 5, moved: false, removed: true });
  eq("an untouched row reports the server's values", effectiveRow(ORIGIN.rows[0], p, ORIGIN), { team: 1, playerNumber: 9, moved: false, removed: false });
}

console.log("\nPII — a phone is shown on screen and NEVER logged");
{
  // The panel now renders a full phone number. change_log has different access rules and a longer
  // life than the panel, and the standing rule there is last-4 via phoneLast4(). These assert that
  // NOTHING the save plan produces can carry a phone — the plan IS what becomes the request body
  // and the change labels, so if a number cannot appear here it cannot reach the log.
  const phoned: RosterOrigin = {
    teams: ORIGIN.teams,
    rows: [row(1, 1, 1, "Wynn One", "+15125551234"), row(2, 1, 2, "Wade Two", "+15125559876")],
  };
  const p: Pending = { teamCount: 4, moves: { 1: { team: 2, playerNumber: 3 } }, removes: [2], names: { 91: "Whites" } };
  const plan = savePlan(p, phoned);
  const serialised = JSON.stringify(plan);
  const phones = phoned.rows.map((r) => r.phone!);

  is("the plan covers every pending edit (so this is not vacuously clean)", plan.length, 4);
  is("no full phone number appears anywhere in the write plan",
    phones.some((ph) => serialised.includes(ph)), false);
  is("...nor any 7+ digit run that could be one",
    /\d{7,}/.test(serialised.replace(/"umId":\d+|"teamId":\d+/g, "")), false);
  is("the plan DOES carry the name, which is what a log entry is allowed to say",
    serialised.includes("Wynn One") && serialised.includes("Wade Two"), true);

  // MUTATION: put a phone where the code must never put one, and prove the assertion goes red.
  // Without this, "no phone found" could mean the check simply cannot see one.
  const mutated = JSON.stringify(plan.map((w) => ({ ...w, label: `${w.label} ${phones[0]}` })));
  is("MUTATION — the same check FAILS when a phone is planted in the plan",
    phones.some((ph) => mutated.includes(ph)), true);
  is("MUTATION — and the digit-run check catches it too", /\d{7,}/.test(mutated.replace(/"umId":\d+|"teamId":\d+/g, "")), true);

  // and the sanctioned form is still what the log rule asks for
  is("phoneLast4 is what a log may hold instead", phoneLast4("+15125551234"), "1234");
}
{
  // ...and the SERVER half. The client cannot send a phone, but the route builds change_log's
  // `changes` itself from the players payload — which DOES carry phoneNumber now. Assert on the
  // source: the phone may be read only in the GET mapping, never anywhere the POST handler
  // (recordWrite, the change labels, nameOf) can reach.
  const src = readFileSync("src/app/api/matchday/[env]/roster/[matchId]/route.ts", "utf8");
  const postHalf = src.slice(src.indexOf("export async function POST"));
  is("the roster route DOES read the phone (so this is not vacuous)", /phoneNumber/.test(src), true);
  is("...only in GET — the POST half, which is what builds change_log, never touches it",
    /phone/i.test(postHalf), false);
  is("the change labels are built from names, which a log entry may hold", /nameOf\(/.test(postHalf), true);

  // MUTATION: put a phone read into the POST half and prove the assertion goes red.
  const mutatedPost = postHalf.replace("const nameOf =", "const leak = (p) => p.user?.phoneNumber;\n  const nameOf =");
  is("MUTATION — the same check FAILS when the POST half reads a phone", /phone/i.test(mutatedPost), true);
}


console.log("\nSTRANDED ON A REMOVED TEAM (2026-12-14): a reduction takes the fakes off and refuses while a real player is there");
{
  // The 21868 shape: four teams, a reduction to two, fakes and one real player on teams 3 and 4.
  const FOUR: RosterOrigin = {
    teams: [{ id: 1, teamNumber: 1, name: "A" }, { id: 2, teamNumber: 2, name: "B" }, { id: 3, teamNumber: 3, name: "C" }, { id: 4, teamNumber: 4, name: "D" }],
    rows: [
      row(10, 1, 1, "Ana Kept"), row(11, 2, 9, "Ben Kept"),
      row(20, 3, 1, "Fake C1", null, true), row(21, 3, 4, "Fake C4", null, true), row(22, 4, 2, "Fake D2", null, true),
      row(30, 4, 3, "Rosa Stranded"),
    ],
  };
  const s = teamDropStranded(FOUR, P(), 2);
  eq("the fakes on teams 3 and 4 are found", s.fakes.map((r) => r.umId), [20, 21, 22]);
  eq("the real player on team 4 is found", s.reals.map((r) => r.umId), [30]);
  eq("nothing is stranded when the count goes UP", teamDropStranded(FOUR, P(), 4), { fakes: [], reals: [] });

  const st = stageTeamCountWithFakes(P(), FOUR, 2, []);
  eq("staging 2 teams stages the three stranded fakes for removal", [...st.pending.removes].sort((a, b) => a - b), [20, 21, 22]);
  eq("...and remembers them as its own", st.auto, [20, 21, 22]);
  is("...and never stages a REAL player's removal", st.pending.removes.includes(30), false);
  const back = stageTeamCountWithFakes(st.pending, FOUR, 4, st.auto);
  eq("going back to 4 teams un-stages them", back.pending.removes, []);
  const mine = stageTeamCountWithFakes({ ...P(), removes: [10] }, FOUR, 2, []);
  const mineBack = stageTeamCountWithFakes(mine.pending, FOUR, 4, mine.auto);
  eq("...but a removal the operator staged survives the round trip", mineBack.pending.removes, [10]);

  const err = teamDropError(FOUR, st.pending);
  is("the save is blocked while a real player is on a removed team", typeof err, "string");
  is("...and the block names them and their seat", /Rosa Stranded \(team 4 #3\)/.test(err ?? ""), true);
  const moved: Pending = { ...st.pending, moves: { 30: { team: 2, playerNumber: 1 } } };
  is("moving the real player onto a kept team clears the block", teamDropError(FOUR, moved), null);
  const unstaged: Pending = { ...moved, removes: [20, 21] };
  is("a fake left on a removed team, un-staged by hand, blocks too", /1 fake is still on team 3 and 4/.test(teamDropError(FOUR, unstaged) ?? ""), true);
  is("no block without a reduction", teamDropError(FOUR, P()), null);

  const plan = savePlan(moved, FOUR);
  eq("a REDUCTION sends the moves and removals BEFORE the shape, so nobody is on a team when it goes",
    plan.map((w) => w.kind), ["move", "remove", "remove", "remove", "shape"]);
}
{
  // The Gameday flag reads the list payload: counted rows on a team the match no longer has.
  const L = { fakeUsers: new Set([501, 502]), memberAt: () => false, codeOf: () => "" };
  const m = { id: 21868, startDateUtc: "2026-12-15T04:00:00.000Z", registrationPrice: 1200, teams: [{ teamNumber: 1 }, { teamNumber: 2 }],
    players: [
      { id: 1, userId: 501, paidStatus: "FREE", team: 3, playerNumber: 4 },
      { id: 2, userId: 502, paidStatus: "FREE", team: 1, playerNumber: 2 },
      { id: 3, userId: 900, paidStatus: "PAID", amount: 1200, team: 4, playerNumber: 2 },
      { id: 4, userId: 901, paidStatus: "WAITING", team: 4, playerNumber: 3 },
    ] };
  const sp = classifyMatchSpots(m, L);
  eq("the stranded fake is flagged with its user-match id", sp.stranded?.fakes, [{ umId: 1, team: 3, playerNumber: 4 }]);
  eq("the stranded real player is flagged by seat only", sp.stranded?.reals, [{ team: 4, playerNumber: 2 }]);
  is("a fake on a team that exists is not flagged (positive control: it is counted as a fake)", sp.fake, 2);
  eq("a WAITING row is not counted, so it is not flagged either", sp.stranded?.reals.length, 1);
  eq("a match with no team list flags nothing", classifyMatchSpots({ ...m, teams: [] }, L).stranded, { fakes: [], reals: [] });
}


console.log("\nTHE FULL MATCH EDITOR (2026-12-14): the same team-drop rule, off roster rows");
{
  const rows = [
    { umId: 10, team: 1, playerNumber: 1, name: "Ana Kept", fake: false },
    { umId: 20, team: 3, playerNumber: 1, name: "Fake C1", fake: true },
    { umId: 22, team: 4, playerNumber: 2, name: "Fake D2", fake: true },
    { umId: 23, team: 2, playerNumber: 5, name: "Fake B5", fake: true },
  ];
  const d = teamDropFromRows(rows, 4, 2);
  eq("4 to 2 removes exactly the fakes on teams 3 and 4", d.removeFakes.map((r) => r.umId), [20, 22]);
  is("...and a fake on a kept team is left alone (positive control: it IS a fake)", d.removeFakes.some((r) => r.umId === 23), false);
  is("...and nothing blocks it with no real player there", d.error, null);
  const withReal = teamDropFromRows([...rows, { umId: 30, team: 4, playerNumber: 3, name: "Rosa Stranded", fake: false }], 4, 2);
  is("a real player on a removed team blocks the save", typeof withReal.error, "string");
  is("...named with their seat", /Rosa Stranded \(team 4 #3\)/.test(withReal.error ?? ""), true);
  eq("...and is never in the removal list", withReal.removeFakes.map((r) => r.umId), [20, 22]);
  eq("going UP removes nothing and blocks nothing", teamDropFromRows(rows, 2, 4), { removeFakes: [], reals: [], error: null });
  eq("an unchanged count removes nothing", teamDropFromRows(rows, 4, 4).removeFakes, []);
  eq("a 3 to 2 drop removes the team 3 fake only", teamDropFromRows(rows.filter((r) => r.team !== 4), 3, 2).removeFakes.map((r) => r.umId), [20]);

  // ONE SENTENCE ON BOTH SCREENS: the panel's refusal and the editor's are the same words.
  const FOUR: RosterOrigin = {
    teams: [{ id: 1, teamNumber: 1, name: "A" }, { id: 2, teamNumber: 2, name: "B" }, { id: 3, teamNumber: 3, name: "C" }, { id: 4, teamNumber: 4, name: "D" }],
    rows: [row(10, 1, 1, "Ana Kept"), row(30, 4, 3, "Rosa Stranded")],
  };
  is("the match panel and the full editor refuse in the same words",
    teamDropError(FOUR, { ...P(), teamCount: 2 }), teamDropFromRows([{ umId: 30, team: 4, playerNumber: 3, name: "Rosa Stranded", fake: false }], 4, 2).error);
  is("teamDropMessage is null when nothing is in the way", teamDropMessage([], 0, 4, 2), null);

  /* SOURCE PAIRING, because save() is a component handler behind an HTTP boundary: the removals must
   * come off a FRESH read and run BEFORE the match PUT, and Save must be disabled on the refusal.
   * Narrow to the pairing, and assert the negative (no PUT ahead of the removal block). */
  const ed = readFileSync("src/app/(internal)/match-ops/matches/[id]/MatchEditor.tsx", "utf8");
  const saveAt = ed.indexOf("const save = async");
  const body = ed.slice(saveAt, ed.indexOf("const revert =", saveAt));
  const dropAt = body.indexOf("teamDropFromRows(dropRowsOf(rjson.players)");
  const removeAt = body.indexOf('kind: "remove"');
  const putAt = body.indexOf('method: "PUT"');
  is("save() re-reads the roster and runs the team-drop rule on it", dropAt > 0, true);
  is("...the fake removals are sent through the roster route", removeAt > dropAt, true);
  is("...and the match PUT comes after them", putAt > removeAt, true);
  is("NEGATIVE: there is no PUT ahead of the removal block", body.slice(0, removeAt).includes('method: "PUT"'), false);
  is("Save is disabled while the refusal stands", /disabled=\{saving \|\| !canEdit \|\| !!shapeErr \|\| !!dropErr/.test(ed), true);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
