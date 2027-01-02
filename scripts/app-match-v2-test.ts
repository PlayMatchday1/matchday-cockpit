/* STAFF APP MATCH v2: which desktop path a team count takes, what the size stepper offers, how an
 * add's money is worded, and how a search term is read (src/lib/appMatchV2.ts). Ryan, 2026-10-30.
 * Pure rules, asserted offline; every refusal has a presence control beside it. */
import { readFileSync } from "node:fs";
import { shrinkSaveOrder } from "../src/lib/sizeShrinkSave";
import type { PlannedWrite } from "../src/lib/rosterEditModel";
import { minClampPatch, suggestedSize } from "../src/lib/rosterEditModel";
import { fakesFollowingSpotsLeft } from "../src/lib/fakeLadder";
import { fakesToMake } from "../src/lib/match193Fields";
import { bibFixMoves, detailsMatch, overflowFakes, reduceSizes, moneyLine, phoneLast4, pickerCapacityWrites, searchTerm, sizeBounds, sizeRefusal, sizeWrites, teamChangeSizes, teamsPath } from "../src/lib/appMatchV2";

let pass = 0, fail = 0;
const ok = (m: string) => { pass++; console.log(`  ok  ${m}`); };
const bad = (m: string, d = "") => { fail++; console.log(`  XX  ${m} ${d}`); };
const is = (m: string, got: unknown, want: unknown) => (JSON.stringify(got) === JSON.stringify(want) ? ok(m) : bad(m, `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`));

console.log("\nteam count: the desktop's own path");
is("2 -> 4 is Convert to 4", teamsPath(2, 4), "convert-4");
is("4 -> 2 is Reduce to 2", teamsPath(4, 2), "reduce-2");
is("3 -> 2 is Reduce to 2", teamsPath(3, 2), "reduce-2");
is("2 -> 3 is the picker", teamsPath(2, 3), "picker");
is("3 -> 4 is the picker", teamsPath(3, 4), "picker");
is("4 -> 3 is the picker", teamsPath(4, 3), "picker");
is("no change is no path", teamsPath(3, 3), null);
is("5 teams is not offered", teamsPath(2, 5), null);

console.log("\npicker capacity: the desktop's teamCountWrites, diffed");
is("2 x 9 -> 3 teams writes 27 and no rung", pickerCapacityWrites({ maxPlayerCount: 18, maxTeamSize2Team: 18 }, 2, 3), { maxPlayerCount: 27 });
is("3 x 9 -> 4 teams raises a stale 4-team rung", pickerCapacityWrites({ maxPlayerCount: 27, maxTeamSize4Team: 22 }, 3, 4), { maxPlayerCount: 36, maxTeamSize4Team: 36 });
is("a higher saved 4-team rung is left alone", pickerCapacityWrites({ maxPlayerCount: 27, maxTeamSize4Team: 44 }, 3, 4), { maxPlayerCount: 36 });
is("a capacity that does not divide writes nothing beside the count", pickerCapacityWrites({ maxPlayerCount: 19 }, 2, 3), {});

console.log("\nteam size");
is("bounds start at the team with the most real players, up to 12", sizeBounds(2, [8, 6]), { min: 8, max: 12 });
is("never below 5 a side", sizeBounds(2, [3, 2]), { min: 5, max: 12 });
is("5 a side is allowed", sizeRefusal(2, 5, [1, 1]), null);
is("4 a side is refused", typeof sizeRefusal(2, 4, [1, 1]), "string");
is("13 a side is refused", typeof sizeRefusal(2, 13, [1, 1]), "string");
is("presence control: 12 a side is accepted", sizeRefusal(2, 12, [1, 1]), null);
is("below a team's real players is refused", typeof sizeRefusal(2, 7, [8, 6]), "string");
is("presence control: that team's own real count is accepted", sizeRefusal(2, 8, [8, 6]), null);
is("all the real players must fit too", typeof sizeRefusal(2, 7, [7, 7], 15), "string");
is("presence control: 14 real fit 2 x 7", sizeRefusal(2, 7, [7, 7], 14), null);
is("a fraction is refused", typeof sizeRefusal(3, 7.5, [1]), "string");
const P = (userMatchId: number, team: number, bib: number, fake: boolean) => ({ userMatchId, team, bib, fake });
const nine = [...[1, 2, 3, 4, 5, 6, 7].map((b) => P(b, 1, b, false)), P(8, 1, 8, true), P(9, 1, 9, true), ...[1, 2, 3, 4, 5].map((b) => P(20 + b, 2, b, false))];
is("9 to 8 a side takes one fake off the full team, highest bib first", overflowFakes(nine, 8), [9]);
is("9 to 7 takes both of that team's fakes", overflowFakes(nine, 7), [9, 8]);
is("presence control: a size that fits takes nothing", overflowFakes(nine, 9), []);
is("real players alone overflowing is null, never a real removal", overflowFakes(nine, 6), null);
const leftover = [P(1, 1, 1, false), P(2, 1, 10, true), P(3, 1, 12, true), P(4, 1, 2, true)];
is("a fake on a bib above the new size comes off even when the team fits", overflowFakes(leftover, 9), [3, 2]);
is("presence control: at 12 a side those bibs stay", overflowFakes(leftover, 12), []);
is("3 teams writes the total only", sizeWrites({ maxPlayerCount: 27 }, 3, 8), { maxPlayerCount: 24 });
is("2 teams writes the stored size, raising the rung", sizeWrites({ maxPlayerCount: 18, maxTeamSize2Team: 18 }, 2, 10), { maxPlayerCount: 20, maxTeamSize2Team: 20 });
is("2 teams going down leaves a higher rung", sizeWrites({ maxPlayerCount: 20, maxTeamSize2Team: 20 }, 2, 9), { maxPlayerCount: 18 });

console.log("\nmoney after an add, from the row read back");
is("free", moneyLine({ paidStatus: "FREE", amount: 0, totalAmount: 0, creditAmount: 0 }), "Added · free");
is("charged", moneyLine({ paidStatus: "PAID", amount: 1200, totalAmount: 1200, creditAmount: 0 }), "Added · charged $12");
is("credit", moneyLine({ paidStatus: "PAID", totalAmount: 0, creditAmount: 900 }), "Added · $9 credit used");
is("not on the roster", moneyLine(null), "Added · not on the roster when read back");
is("unpaid, nothing charged, is said", moneyLine({ paidStatus: "WAITING", totalAmount: 0 }), "Added · waiting, nothing charged");

console.log("\nsearch terms");
is("an id", searchTerm("1483"), { kind: "id", id: "1483" });
is("a formatted phone", searchTerm("(512) 555-0188"), { kind: "phone", digits: "5125550188" });
is("a +1 phone", searchTerm("+1 512 555 0188"), { kind: "phone", digits: "5125550188" });
is("an email", searchTerm("ryan+devb@playmatchday.com"), { kind: "email", text: "ryan+devb@playmatchday.com" });
is("too short to search", searchTerm("ab"), null);
is("phone last four only", phoneLast4("+15125550188"), "0188");

console.log("\nreduce to 2: the sizes offered");
is("5 real: 5 to 12 (5 is the desktop's floor)", reduceSizes(5), { sizes: [5, 6, 7, 8, 9, 10, 11, 12], reason: null });
is("15 real: from 8 (fits 15) up to 12", reduceSizes(15), { sizes: [8, 9, 10, 11, 12], reason: null });
is("not capped at the current size: 9v9 to 12v12 are offered", reduceSizes(10).sizes.slice(-4), [9, 10, 11, 12]);
is("presence control: 24 real fit 2 x 12 exactly", reduceSizes(24).sizes, [12]);
is("25 real: nothing fits, and it says why", reduceSizes(25).sizes, []);
is("…with a reason", typeof reduceSizes(25).reason, "string");
is("13 a side is never offered", reduceSizes(1).sizes.includes(13), false);

console.log("\nevery team count change: 5 to 12 a side (Ryan, 2026-11-05; 5 from 2027-01-02)");
{
  const T = (...reals: number[]) => reals.map((real, i) => ({ teamNumber: i + 1, real }));
  // THE BUG: a 2-team match at 11 going to 4 was offered 11 and nothing else.
  is("2 -> 4 with 3 real players: every size from 5 to 12", teamChangeSizes("convert-4", 4, 3, T(2, 1)).sizes, [5, 6, 7, 8, 9, 10, 11, 12]);
  is("2 -> 4 with 22 real players: still every size, 4 x 6 holds 22", teamChangeSizes("convert-4", 4, 22, T(11, 11)).sizes, [6, 7, 8, 9, 10, 11, 12]);
  is("2 -> 4 with 26 real: never below what holds them, so from 7", teamChangeSizes("convert-4", 4, 26, T(13, 13)).sizes, [7, 8, 9, 10, 11, 12]);
  is("convert-4 deals every team again, so a full team of 11 does not block 5 a side", teamChangeSizes("convert-4", 4, 11, T(11, 0)).sizes[0], 5);
  is("2 -> 3 (the picker): nobody moves, so never below the fullest team that stays", teamChangeSizes("picker", 3, 12, T(9, 3)).sizes, [9, 10, 11, 12]);
  is("4 -> 3 (the picker): team 4 goes, teams 1 to 3 keep their players", teamChangeSizes("picker", 3, 14, T(4, 4, 4, 2)).sizes, [5, 6, 7, 8, 9, 10, 11, 12]);
  is("…and the team that goes still has to fit somewhere: 25 real over 3 teams is 9 a side", teamChangeSizes("picker", 3, 25, T(6, 6, 6, 7)).sizes[0], 9);
  is("3 -> 4 (the picker): the new team is empty, the others keep theirs", teamChangeSizes("picker", 4, 21, T(7, 7, 7)).sizes, [7, 8, 9, 10, 11, 12]);
  is("4 -> 2 is the reduce rule: 15 real from 8 a side", teamChangeSizes("reduce-2", 2, 15, T(4, 4, 4, 3)).sizes, [8, 9, 10, 11, 12]);
  is("a team fuller than 12 that stays: nothing, with the reason", [teamChangeSizes("picker", 3, 13, T(13, 0)).sizes, typeof teamChangeSizes("picker", 3, 13, T(13, 0)).reason], [[], "string"]);
  is("49 real over 4 teams: nothing, with the reason", typeof teamChangeSizes("convert-4", 4, 49, T(25, 24)).reason, "string");
  is("presence control: the reason is null when something is offered", teamChangeSizes("convert-4", 4, 3, T(2, 1)).reason, null);
}

console.log("\n5 A SIDE: 10 SPOTS (Ryan, 2027-01-02; production 22743, Invicto Futsal)");
{
  // 22743 as it read on 2027-01-02: 2 x 6, minimum 8, both 2-team numbers 12.
  const INVICTO = { maxPlayerCount: 12, maxTeamSize2Team: 12, maxTeamSize4Team: 20, minPlayerCount: 8, teams: [{}, {}], startDateUtc: "2027-01-06T02:45:00.000Z",
    fakeSpotLeft36h: 10, fakeSpotLeft24h: 8, fakeSpotLeft12h: 6, fakeSpotLeft6h: 4, fakeSpotLeft3h: 4 };
  is("2 x 5 writes 10 spots AND the 2-team total, or MatchDay grows it back to 12 at 9 players", sizeWrites(INVICTO, 2, 5), { maxPlayerCount: 10, maxTeamSize2Team: 10 });
  is("…a 2-team total above the spots is a decision and is kept", sizeWrites({ ...INVICTO, maxTeamSize2Team: 14 }, 2, 5), { maxPlayerCount: 10 });
  is("…6 a side is as before: from 2 x 7 the total stays 14", sizeWrites({ ...INVICTO, maxPlayerCount: 14, maxTeamSize2Team: 14 }, 2, 6), { maxPlayerCount: 12 });
  is("3 x 5 is 15 and 4 x 5 is 20", [sizeWrites(INVICTO, 3, 5).maxPlayerCount, sizeWrites(INVICTO, 4, 5).maxPlayerCount], [15, 20]);
  is("growing to 3 teams carries 5 a side: 15", pickerCapacityWrites({ ...INVICTO, maxPlayerCount: 10 }, 2, 3), { maxPlayerCount: 15 });

  is("a minimum of 12 is saved as 10 with the size", minClampPatch({ ...INVICTO, minPlayerCount: 12 }, { maxPlayerCount: 10 }), { minPlayerCount: 10 });
  is("a minimum typed above 10 spots is saved as 10", minClampPatch({ ...INVICTO, maxPlayerCount: 10 }, { minPlayerCount: 11 }), { minPlayerCount: 10 });
  is("a minimum of 8 is left alone", minClampPatch(INVICTO, { maxPlayerCount: 10 }), {});
  is("an edit to the price clamps nothing", minClampPatch({ ...INVICTO, maxPlayerCount: 10, minPlayerCount: 12 }, { registrationPrice: 900 }), {});
  is("4 x 5 holds 20, so a minimum of 12 stays", minClampPatch({ ...INVICTO, minPlayerCount: 12 }, { maxPlayerCount: 20, teamNumbers: 4 }), {});
  is("6 a side is untouched, even with a minimum above the spots", minClampPatch({ ...INVICTO, minPlayerCount: 14 }, { maxPlayerCount: 12 }), {});
  is("a team count sent alone clamps nothing", minClampPatch({ ...INVICTO, minPlayerCount: 14 }, { teamNumbers: 3 }), {});
  is("a new match: everything in the body", minClampPatch({}, { maxPlayerCount: 10, teamNumbers: 2, minPlayerCount: 12 }), { minPlayerCount: 10 });

  /* FAKES NEVER FILL A REAL SPOT: at every mark and every real count, real + fake <= 10, and the spots left
   * open are the step's number or whatever the real players left. */
  const kick = Date.parse(INVICTO.startDateUtc);
  const over: string[] = []; let fakesSeen = 0;
  for (const h of [40, 30, 20, 10, 5, 1]) for (let real = 0; real <= 10; real++) {
    const f = fakesFollowingSpotsLeft({ ...INVICTO, maxPlayerCount: 10 }, real, kick - h * 3_600_000);
    fakesSeen += f.target;
    if (real + f.target > 10 || 10 - real - f.target < Math.min(f.spotsLeft, 10 - real)) over.push(`${h}h real ${real} fake ${f.target}`);
  }
  is("spots left: no fake takes a spot a real player could have", over, []);
  is("…positive control: fakes were placed", fakesSeen > 0, true);
  const made: string[] = [];
  for (let min = 2; min <= 10; min++) for (let real = 0; real < min; real++) {
    const f = fakesToMake(min, real, 2);
    if (real + f >= min || real + f > 9) made.push(`min ${min} real ${real} fake ${f}`);
  }
  is("spots to make: real + fake stays under the minimum, so a spot is always open", made, []);
  is("…positive control: 8 to make, 0 real, 2 to go is 6 fakes", fakesToMake(8, 0, 2), 6);

  is("5 is never the suggestion for a match of 6 or more", [suggestedSize([5, 6, 7], 9), suggestedSize([5, 6, 7], null), suggestedSize([5, 6, 7], 7)], [6, 6, 7]);
  is("…a 5 a side match keeps 5", suggestedSize([5, 6, 7], 5), 5);
  is("…and 5 is opened on when nothing else is left", suggestedSize([5], null), 5);
}

console.log("\nAdjust payload: the match's people, for every account");
{
  const m = detailsMatch({ id: 1, cityName: "Austin", managerId: 5, manager: { id: 5, firstName: "Jordan", lastName: "Blake", lat: 30.1, lng: -97.7, currentLat: 30.2, currentLng: -97.8, zipCode: "78701", currentZipCode: "78701", coordinatesUpdatedAt: "2026-10-09", address: { street: "1 Main St", city: "Austin", country: "United States" }, creditAmount: 500 }, secondManager: { id: 7, firstName: "Ana", lastName: "Lopez", lat: 30.3 } });
  is("the manager keeps only id and name", m.manager, { id: 5, firstName: "Jordan", lastName: "Blake" });
  is("the second manager keeps only id and name", m.secondManager, { id: 7, firstName: "Ana", lastName: "Lopez" });
  is("the match's own keys stay", [m.id, m.cityName, (m as Record<string, unknown>).managerId], [1, "Austin", 5]);
  const flat = JSON.stringify(m);
  is("no coordinates, zip, address or credit anywhere", ["lat", "lng", "Lat", "Lng", "ZipCode", "zipCode", "address", "creditAmount", "coordinates"].filter((k) => flat.includes(`${k}"`)), []);
  is("no manager stays null", detailsMatch({ id: 2, manager: null, secondManager: undefined }).manager, null);
  is("no second manager stays null", detailsMatch({ id: 2, manager: null }).secondManager, null);
}

console.log("\na smaller size moves real players off the bibs it removes (2026-11-21)");
{
  /* MatchDay refuses 2 x 12 to 2 x 10 while a booked row stands on bib 11 or 12, even on a team of 9
   * (MAX_PLAYER_COUNT_BELOW_BOOKED). sizeRefusal passes that team, which is why the moves are needed. */
  const team1 = [...[1, 2, 3, 4, 5, 6, 7].map((b) => P(b, 1, b, false)), P(8, 1, 11, false), P(9, 1, 12, false)];
  const team2 = [...[1, 2, 3, 4].map((b) => P(20 + b, 2, b, false)), P(30, 2, 10, true)];
  const all = [...team1, ...team2];
  is("control: sizeRefusal lets a team of 9 go to 10 a side", sizeRefusal(2, 10, [9, 4], 13), null);
  is("the two real players on 11 and 12 move to bibs 8 and 9 of their own team", bibFixMoves(all, all, [], 10),
    [{ userMatchId: 8, team: 1, playerNumber: 8, fromBib: 11 }, { userMatchId: 9, team: 1, playerNumber: 9, fromBib: 12 }]);
  is("a fake on a high bib never moves (overflowFakes removes it)", bibFixMoves(all, all, [], 10).some((m) => m.userMatchId === 30), false);
  is("presence control: a size every bib fits moves nobody", bibFixMoves(all, all, [], 12), []);
  /* A row MatchDay holds that the roster hides (a checkout in progress on team 1 bib 8) is skipped. */
  const hidden = [...all, { userMatchId: 99, team: 1, bib: 8 }];
  is("a bib held by a hidden reserved row is not dealt", bibFixMoves(all, hidden, [], 10).map((m) => m.playerNumber), [9, 10]);
  /* A fake being removed frees its bib. */
  const withFake = [...team1.filter((p) => p.userMatchId !== 7), P(7, 1, 7, true)];
  is("a bib a removed fake held is free", bibFixMoves(withFake, withFake, [7], 9).map((m) => m.playerNumber), [7, 8]);
  is("…and with that fake staying at 8 a side there is one free bib for two movers, so null", bibFixMoves(withFake, withFake, [], 8), null);
  is("presence control: removing it makes room", bibFixMoves(withFake, withFake, [7], 8)?.map((m) => m.playerNumber), [7, 8]);
}

/* THE PICKER'S WRITE ORDER (2026-11-21). The picker lives in the route, behind the HTTP boundary, so
 * its order is read from source, on the pairings: removals, bib fixes, the opening, the team count,
 * the chosen spots. A positive control first: the block must be found at all. */
{
  const route = readFileSync("src/app/api/app/[env]/matches/[id]/roster/route.ts", "utf8");
  const a = route.indexOf('if (path === "picker") {', route.indexOf('op === "teams"'));
  const blk = a > 0 ? route.slice(a, route.indexOf("        if (expectCap == null)", a)) : "";
  if (a > 0 && blk.length > 200) ok("control: the picker block is found"); else bad("control: the picker block is found", String(blk.length));
  const at = (k: string) => blk.indexOf(k);
  const order = ["for (const um of drop)", "for (const f of ok ? fixes : [])", 'matchPut("opening"', 'roster("shape"', 'matchPut("capacity"'].map(at);
  if (order.every((x) => x > 0) && order.every((x, i) => i === 0 || order[i - 1] < x)) ok("picker: removals, bib fixes, opening, team count, chosen spots, in that order");
  else bad("picker: removals, bib fixes, opening, team count, chosen spots, in that order", JSON.stringify(order));
  if (/if \(!ok && openTo != null\) await matchPut\("restore"/.test(blk)) ok("picker: the opening goes back once when the team count does not land");
  else bad("picker: the opening goes back once when the team count does not land");
  if (/realOnRemoved\.length > 0\) \{\s*return Response\.json/.test(blk)) ok("picker: a real player on a removed team refuses before any write");
  else bad("picker: a real player on a removed team refuses before any write");
}

console.log("\nthe match panel's Save when a team gets smaller (2026-11-21)");
{
  const shape3: PlannedWrite = { kind: "shape", label: "Set 3 teams", fields: { teamNumbers: 3 } };
  const mv: PlannedWrite = { kind: "move", label: "Move A", umId: 5, team: 3, playerNumber: 1 };
  const rm: PlannedWrite = { kind: "remove", label: "Remove fake", umId: 7 };
  const ren: PlannedWrite = { kind: "teams", label: "Rename", teamId: 1, fields: { name: "Whites" } };
  /* SPOTS PER TEAM 12 to 10 on 2 teams: removals, then the bib fixes, then the moves, then the PUT. */
  const a = shrinkSaveOrder([mv, rm], { maxPlayerCount: 20 }, 2, 24);
  is("12 to 10 a side shrinks, to 10", [a.shrinks, a.capAfter], [true, 10]);
  is("…the removals run first", a.removes.map((w) => w.kind), ["remove"]);
  is("…no team count change, so nothing is folded and the PUT keeps the spots", [a.folded, a.changesLeft], [[], { maxPlayerCount: 20 }]);
  /* TEAMS 2 to 3 at 3 x 8 over 2 x 11: smaller, and the spots ride on the shape. */
  const b = shrinkSaveOrder([shape3, mv, rm, ren], { maxPlayerCount: 24, name: "x" }, 2, 22);
  is("2 x 11 to 3 x 8 shrinks to 8", [b.shrinks, b.capAfter, b.teamsAfter], [true, 8, 3]);
  is("…the shape carries the spots, in one write", b.shape && b.shape.kind === "shape" ? b.shape.fields : null, { teamNumbers: 3, maxPlayerCount: 24 });
  is("…and the PUT keeps only what is left", b.changesLeft, { name: "x" });
  is("…the staged moves and renames come after the shape, in savePlan's order", b.rest.map((w) => w.kind), ["move", "teams"]);
  /* TEAMS 2 to 3 at 3 x 11: the team size holds, but the shape alone over 22 would read 7 a team. */
  const c = shrinkSaveOrder([shape3, mv], { maxPlayerCount: 33 }, 2, 22);
  is("2 x 11 to 3 x 11 does not shrink", c.shrinks, false);
  is("…but the spots still ride on the shape", c.rest.map((w) => (w.kind === "shape" ? w.fields : w.kind)), [{ teamNumbers: 3, maxPlayerCount: 33 }, "move"]);
  is("…and nothing is left for the PUT", c.changesLeft, {});
  /* Control: a bigger size changes nothing about the order. */
  const d = shrinkSaveOrder([mv, rm], { maxPlayerCount: 24 }, 2, 20);
  is("control: 10 to 12 a side keeps savePlan's order and the PUT", [d.shrinks, d.rest.map((w) => w.kind), d.changesLeft], [false, ["move", "remove"], { maxPlayerCount: 24 }]);
  /* 2 to 3 with no spots change shrinks too: 22 over 3 is 7 a team. */
  const e = shrinkSaveOrder([shape3], {}, 2, 22);
  is("2 to 3 with the spots left at 22 is 7 a team, so it shrinks", [e.shrinks, e.capAfter], [true, 7]);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
