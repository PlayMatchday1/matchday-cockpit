// Offline suite: scripts/run-suites.mjs runs it with NODE_OPTIONS=--conditions=react-server. Set the same to run it by hand.
/* THE MONTH VIEW AND THE COPY BUTTON.
 *
 * WHAT THESE GUARD. A copy that drops a field creates a LIVE, SELLABLE match with the wrong price
 * or the wrong capacity — production 18408 sold 44 spots at $0 because a nine-key copy body left
 * registrationPrice out and the API defaults an absent price to 0. And a month grid that buckets
 * dates through a Date drops a 9pm Sunday match into Monday, because start_date is local wall
 * clock despite the Z.
 *
 * Both failure modes render as a perfectly normal-looking screen. Hence the controls.
 */

import { readFileSync } from "node:fs";
import { buildCopyBody, droppedByCopy, copyConfirmLine, wallClockLabel, COPY_FIELDS } from "../src/lib/copyMatch";
import * as f193 from "../src/lib/match193Fields";
import {
  buildMonthGrid, applyFilters, fieldsAvailable, reconcileFields, fieldCountLabel,
  defaultRange, rangeTitle, isoDow, priceLabel, visibleSpan, inRangeMatches, fieldsByCity,
  dayMatchCounts, type GridMatch,
} from "../src/lib/monthGrid";
import { MASTER_SCHEDULE_WEEK_START, WEEK_START, weekEndOnOrAfter, weekStartOnOrBefore } from "../src/lib/weekStart";
import { EDITABLE_KEYS, FIRST_MATCH_FREE_KEY, firstMatchFreeOnCreate } from "../src/lib/matchEditModel";

let pass = 0; const fails: string[] = [];
const ok = (m: string) => { pass++; console.log(`  ✓ ${m}`); };
const bad = (m: string, d = "") => { fails.push(`${m}${d ? ` — ${d}` : ""}`); console.log(`  ✗ ${m}${d ? ` — ${d}` : ""}`); };
const is = (m: string, got: unknown, want: unknown) =>
  JSON.stringify(got) === JSON.stringify(want) ? ok(m) : bad(m, `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);

/* ── THE SOURCE MATCH. Every editable field set to a DISTINCT, non-default value, so a copy that
 * silently drops one is visible rather than coincidentally right. */
const SRC = {
  id: 18408, name: "Parmer Stadium - Premier", description: "d", type: "REGULAR", category: "OPEN",
  startDate: "2026-09-04T19:30:00.000Z", endDate: "2026-09-04T21:00:00.000Z",
  fieldId: 1585, maxPlayerCount: 36, isFreeMember: false,
  managerId: 42, secondManagerId: 43, managerIntro: "intro",
  registrationPrice: 1500, additionalSpotPrice: 500, guestCount: 2,
  fakeSpotLeft36h: 1, fakeSpotLeft24h: 2, fakeSpotLeft12h: 3, fakeSpotLeft6h: 4, fakeSpotLeft3h: 5,
  autoCanceled: true, autoCanceledMinutes: 90, minPlayerCount: 8, isAutoBump: true,
  maxTeamSize2Team: 18, maxTeamSize4Team: 36,
  teams: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }],
  field: { title: "Parmer" },
  // Never copied — the roster and the instance's own identity.
  players: [{ id: 1 }], _count: { players: 44 }, starRating: 4.5, starRatingCount: 9,
  isCancelled: false, createdAt: "2026-08-25T17:00:03Z", updatedAt: "2026-08-26T00:00:00Z",
};

console.log("\nTHE COPY BODY CARRIES EVERY FIELD THE CREATE ROUTE ACCEPTS");
{
  const body = buildCopyBody(SRC);
  /* THE ONE THAT COST $660. registrationPrice was REFUSED by the old nine-key list, so a copy
   * landed at 0 and sold 44 spots against $15 siblings. */
  is("  registrationPrice is carried", body.registrationPrice, 1500);
  is("  …and every other money/capacity field",
    [body.additionalSpotPrice, body.maxPlayerCount, body.minPlayerCount, body.maxTeamSize2Team, body.maxTeamSize4Team],
    [500, 36, 8, 18, 36]);
  is("  managers are carried", [body.managerId, body.secondManagerId], [42, 43]);
  is("  teamNumbers is DERIVED from the teams array, not read off the match", body.teamNumbers, 4);
  is("  …and defaults to 2 when there is no teams array", buildCopyBody({ ...SRC, teams: undefined }).teamNumbers, 2);

  /* WALL CLOCK, PASSED THROUGH. The whole reason this file exists twice over. */
  is("  startDate is BYTE-IDENTICAL to the source", body.startDate, SRC.startDate);
  is("  endDate too", body.endDate, SRC.endDate);
  const LIB = readFileSync("src/lib/copyMatch.ts", "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  is("  and no Date is constructed anywhere in the copy model", /new Date\(/.test(LIB), false);
  // CONTROL: the scan fires on real code.
  is("  control: the Date scan fires on a string that has one", /new Date\(/.test("const d = new Date(x);"), true);

  /* NOTHING PLAYER-SHAPED. A copy is a new fixture, not a clone of who turned up. */
  for (const k of ["id", "players", "_count", "starRating", "starRatingCount", "isCancelled", "createdAt", "updatedAt", "teams", "field"]) {
    if (!(k in body)) ok(`  ${k} is NOT copied`);
    else bad(`${k} must not be copied`, "THE CREATE ROUTE REFUSES IT AND A COPY IS NOT A CLONE OF A ROSTER");
  }
  // CONTROL: those keys ARE on the source, so their absence is a decision and not an empty input.
  is("  control: the source really carries them", ["players", "_count", "starRating"].every((k) => k in SRC), true);

  /* EVERY EDITABLE KEY THE EDITOR CAN SET IS IN THE COPY SET. Derived, not listed — a key added to
   * EDITABLE_KEYS tomorrow is carried without anyone remembering to come back here. */
  const missing = EDITABLE_KEYS.filter((k) => !COPY_FIELDS.includes(k));
  is("  COPY_FIELDS covers every EDITABLE_KEY", missing, []);
  is("  …which is 27 fields in total", COPY_FIELDS.length, 27);
  // And the body actually carried them all, because the fixture sets them all.
  const carried = EDITABLE_KEYS.filter((k) => k in body).length;
  is("  the body carries all 18 editable fields the fixture sets", carried, EDITABLE_KEYS.length);

  // An absent optional stays ABSENT rather than being sent as null.
  const sparse = buildCopyBody({ id: 1, name: "n", startDate: "2026-09-04T19:30:00.000Z", fieldId: 2 });
  is("  an absent optional is not sent as null", "registrationPrice" in sparse, false);
  is("  droppedByCopy names what the route will not take", droppedByCopy(SRC).includes("players"), true);
}

console.log("\nTHE CONFIRM IS ONE LINE, AND IT READS THE WALL CLOCK AS TEXT");
{
  const line = copyConfirmLine(SRC);
  for (const part of ["Parmer Stadium - Premier", "Parmer", "Sep 4", "7:30 PM"]) {
    if (line.includes(part)) ok(`  it names ${part}`);
    else bad(`the confirm names ${part}`, line);
  }
  is("  19:30 reads as 7:30 PM — the pitch's clock, not the server's", wallClockLabel("2026-09-04T19:30:00.000Z"), "Sep 4, 7:30 PM");
  is("  midnight reads as 12:00 AM", wallClockLabel("2026-09-04T00:15:00.000Z"), "Sep 4, 12:15 AM");
  is("  noon reads as 12:00 PM", wallClockLabel("2026-09-04T12:00:00.000Z"), "Sep 4, 12:00 PM");
  is("  a missing date says so rather than inventing one", wallClockLabel(null), "date unknown");
  // CONTROL: a late-evening time is exactly where a Date would have shifted the day.
  is("  control: 11:30 PM stays on its own day", wallClockLabel("2026-09-04T23:30:00.000Z"), "Sep 4, 11:30 PM");
}

console.log("\nTHE COPY FLOW: confirm, create, then the editor — and nothing opens on a failure");
{
  const VIEW = readFileSync("src/components/VeoMasterSchedule.tsx", "utf8");
  const code = VIEW.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  /* CHANGED DELIBERATELY, 2026-09-04. Copy stopped being one write behind a window.confirm and
   * became a date picker: press Copy, click the days, press Create. Three of these four assertions
   * are unchanged in BODY — they moved from doCopy to enterCopy/runCopies and their selectors
   * followed. The fourth is a real behaviour change and is inverted rather than deleted, so the
   * old flow cannot come back unnoticed:
   *
   *   THERE IS NO window.confirm ANY MORE. The picker IS the confirmation — every date, its time
   *   and any collision are on screen before Create is pressed, which is a better place for that
   *   decision than a modal listing one date. copyConfirmLine stays exported and tested above; it
   *   is the line the confirm used, kept because nothing else states a copy in one sentence. */
  is("  there is no confirm dialog — the picker is the confirmation",
    /window\.confirm\(/.test(code), false);
  is("  control — the picker exists to have replaced it", /data-testid="copy-bar"/.test(code), true);
  is("  it posts the copy body to the create route",
    /buildCopyBody\(copySrc, \{ iso, hhmm \}\)/.test(code) && /matches\/create/.test(code), true);
  is("  it reads the SOURCE live, not off the week payload",
    /matches\/\$\{drawerId\}`, \{$/m.test(code) || /matches\/\$\{drawerId\}`/.test(code), true);
  is("  a failed create opens nothing", /NO EDITOR OPENS/i.test(VIEW), true);
  /* THE WRITES ARE SEQUENTIAL. There is no Idempotency-Key on this API and a write is never
   * retried, so firing the creates together makes a partial failure un-attributable. */
  is("  the creates are awaited in a loop, never Promise.all",
    /for \(const \[iso, hhmm\] of/.test(code) && !/Promise\.all/.test(code), true);
  is("  …and it checks the outcome, not just res.ok",
    /j\.outcome === "LANDED"/.test(code) && /j\.outcome === "UNKNOWN"/.test(code), true);
  /* AN UNKNOWN IS NOT A FAILURE, and the distinction is the point: outcome UNKNOWN means the route
   * could not read back what it wrote, so the copy may well exist. Showing it as failed invites a
   * second press on an API with no Idempotency-Key. */
  is("  UNKNOWN is recorded as its own outcome, not folded into FAILED",
    /outcome: "UNKNOWN"/.test(code) && /outcome: "FAILED"/.test(code), true);
  is("  …and it says to reload before pressing again", /Reload before pressing again/.test(code), true);
  /* CHANGED DELIBERATELY with the picker: NO EDITOR OPENS. Four matches cannot share one drawer,
   * and the old flow opened it only because there was exactly one copy. Inverted rather than
   * deleted so the single-copy behaviour cannot return unnoticed. */
  is("  the editor does NOT open on a new id", /setDrawerId\(Number\(j\.id\)\)/.test(code), false);
  is("  the grid re-reads instead, WITHOUT a repull",
    /if \(view === "month" && range\) await loadRange\(range\);/.test(code), true);
  is("  control — the repull form exists elsewhere, so its absence here is a choice",
    /loadRange\(range, true\)/.test(code), true);
  /* THE VEO FLAG IS CLUBHOUSE-SIDE — veo_intent, keyed on match_api_id. MatchDay has no camera
   * field, so it cannot ride the create body and is copied by a second write. */
  is("  the Veo flag is copied by a POST to veo/intent", /\/api\/veo\/intent/.test(code) && /matchApiId: j\.id/.test(code), true);
  /* THE SOURCE'S FLAG IS CAPTURED, NOT READ AT RUN TIME — and that was a bug, not a style point.
   * enterCopy calls setDrawerId(null) so the drawer does not cover the calendar; drawerVeo returns
   * false when drawerId is null; runCopy read drawerVeo. So NO copy ever carried the camera.
   * Measured 2026-09-10 with writes intercepted: source marked, one create, zero intent writes. */
  is("  …only when the source had it, captured at copy time", /if \(copyVeo\.veo\)/.test(code), true);
  is("  …and drawerVeo is no longer read inside the copy run",
    /if \(drawerVeo\)/.test(code), false);
  is("  control: drawerVeo still exists and still drives the checkbox",
    /const drawerVeo = useMemo/.test(code) && /checked=\{drawerVeo\}/.test(code), true);
  /* AND THE OVERRIDE IS NOT WRITTEN WHEN THE SLOT ALREADY MARKS THE COPY. An override survives its
   * pattern being turned off, so writing one unconditionally pinned every copy marked forever. */
  is("  the new match's slot is resolved before the override is written",
    /\/api\/veo\/slot-intent\?\$\{q\}/.test(code) && /coveredByPattern/.test(code), true);
  is("  …and the override is skipped when the pattern already covers it",
    /if \(!coveredByPattern\)/.test(code), true);
  is("  …with the PICKED weekday, not the source's",
    /Number\(iso\.slice\(0, 4\)\)[\s\S]{0,90}getDay\(\)/.test(code), true);
  // CONTROL: the old navigate-to-a-form behaviour is gone.
  is("  control: it no longer navigates to /matches/new", /matches\/new\?from=/.test(code), false);
}

console.log("\nEXPORT WORKLIST IS GONE FROM THE TOOLBAR");
{
  const VIEW = readFileSync("src/components/VeoMasterSchedule.tsx", "utf8");
  is("  the button is absent", /Export worklist/.test(VIEW), false);
  // CONTROL: the scan can see a button that IS still there.
  is("  control: the scan still finds Copy match", /Copy match/.test(VIEW), true);
  /* THE HANDLER IS NOW DEAD TOO, AND IT WENT (2026-09-10). This used to assert the opposite —
   * "exportWorklist survives because the Veo panel still calls it" — which was right while the Veo
   * coverage view existed and rendered its "Export CSV" link. Ryan removed that view, so the
   * handler lost its last caller and the reason this assertion gave for keeping it expired with it.
   * Asserted as absence, with the same control above proving the scan can still see what is there. */
  /* COMMENTS STRIPPED: the component's comment recording the removal naturally names what it
   * removed, and an assertion matching its own explanation would go red for the right change. */
  const CODE = VIEW.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");
  is("  …and so is the handler, now that no view calls it", /exportWorklist/.test(CODE), false);
  is("  …and the worklist diff it read went with it", /needEmoji|needClubhouse/.test(CODE), false);
  is("  control: the strings really were there (the comment still names them)",
    [/exportWorklist/.test(VIEW), /needEmoji/.test(VIEW)], [true, true]);
}

console.log("\nTHE MONTH GRID: whole weeks, Monday first (MASTER_SCHEDULE_WEEK_START), padding days show their matches");
{
  const M = (id: number, date: string, minutes: number, venue: string, city = "Austin"): GridMatch =>
    ({ apiId: id, city, date, time: "7:00 PM", minutes, venue, name: `m${id}`, veo: false });
  const MS = [
    M(1, "2026-09-01", 1140, "NEMP"), M(2, "2026-09-01", 1110, "Hattrick"),
    M(3, "2026-09-30", 1200, "Parmer"), M(4, "2026-08-31", 1200, "NEMP"),
    M(5, "2026-09-05", 1200, "NEMP", "Houston"),
  ];
  const r = defaultRange("2026-09-15");
  is("  the default range is the calendar month", r, { from: "2026-09-01", to: "2026-09-30" });
  is("  …titled by it", rangeTitle(r.from, r.to), "September 2026");

  const g = buildMonthGrid(r.from, r.to, MS, "2026-09-15");
  is("  every row is exactly seven days", g.every((w) => w.length === 7), true);
  // MONDAY START AGAIN (2026-10-20): Sunday-first from 2026-10-03 (isoDow 7 / 6).
  is("  it starts on a Monday", isoDow(g[0][0].iso), 1);
  is("  …and ends on a Sunday", isoDow(g[g.length - 1][6].iso), 7);
  is("  September 2026 is five rows", g.length, 5);
  const first = g[0][0];
  // MONDAY START: the first pad is Monday 31 Aug.
  is("  the leading pad is out of range", [first.iso, first.inRange], ["2026-08-31", false]);
  /* AN OUT-OF-RANGE DAY SHOWS ITS MATCHES (2026-10-25). It used to be emptied, and the visible
   * Nov 1 cell on the October view read as a day with no matches. It stays out of range (muted)
   * and keeps what falls on it. Match 4 is on 31 Aug, the first pad cell on a Monday start. This
   * assertion body was changed on purpose for that behaviour change; it is not a refactor. */
  const aug31 = g[0][0];
  is("  …and the 31 Aug pad is out of range but holds match 4, which is on that date",
    [aug31.iso, aug31.inRange, aug31.matches.map((m) => m.apiId)], ["2026-08-31", false, [4]]);
  is("  control: match 4 IS in the input on that date", MS.some((m) => m.date === "2026-08-31"), true);
  is("  the phone map counts the padding day too", dayMatchCounts(g).get("2026-08-31"), 1);

  /* THE FETCH COVERS THE WHOLE VISIBLE SPAN, and the count covers the month. */
  is("  the visible span is the month padded to whole Monday weeks", visibleSpan(r), { from: "2026-08-31", to: "2026-10-04" });
  is("  …never more than six days a side: a 92-day range pads to at most 104",
    (() => { const v = visibleSpan({ from: "2026-07-01", to: "2026-09-30" });
      return Math.round((Date.parse(`${v.to}T00:00:00Z`) - Date.parse(`${v.from}T00:00:00Z`)) / 86400000) <= 104; })(), true);
  is("  the in-range set leaves the padding-day match out", inRangeMatches(MS, r).map((m) => m.apiId), [1, 2, 3, 5]);
  is("  control: no range, no matches", inRangeMatches(MS, null), []);
  const sep1 = g.flat().find((d) => d.iso === "2026-09-01")!;
  is("  a day's matches sort by time", sep1.matches.map((m) => m.minutes), [1110, 1140]);
  is("  today is marked", g.flat().find((d) => d.iso === "2026-09-15")!.isToday, true);

  /* A RANGE ACROSS A MONTH BOUNDARY KEEPS GOING AS CONSECUTIVE WEEKS. */
  const x = buildMonthGrid("2026-09-28", "2026-10-11", MS, "2026-09-15");
  // MONDAY START: Mon 28 Sep – Sun 11 Oct is exactly two Monday weeks.
  is("  a cross-month range is consecutive weeks", [x.length, x[0][0].iso, x[x.length - 1][6].iso],
    [2, "2026-09-28", "2026-10-11"]);
  is("  …with no gap between them", weekStartOnOrBefore("2026-10-05", MASTER_SCHEDULE_WEEK_START), "2026-10-05");
  is("  control: weekEndOnOrAfter of a Sunday is itself", weekEndOnOrAfter("2026-10-11", MASTER_SCHEDULE_WEEK_START), "2026-10-11");

  /* THE TEAM'S OCTOBER 2026 (2026-10-20): first row Mon 28 Sep, Oct 1 under THU, Oct 25 the SUN at
   * the end of a row, last row ending Sun 1 Nov, today (Tue 20 Oct) under TUE. */
  const o = buildMonthGrid("2026-10-01", "2026-10-31", [], "2026-10-20");
  const col = (iso: string) => o.find((w) => w.some((d) => d.iso === iso))!.findIndex((d) => d.iso === iso);
  is("  October: first row starts Mon 28 Sep, last row ends Sun 1 Nov", [o[0][0].iso, o[o.length - 1][6].iso], ["2026-09-28", "2026-11-01"]);
  is("  October: Oct 1 is column 3 (THU), Oct 25 column 6 (SUN), Oct 20 column 1 (TUE)",
    [col("2026-10-01"), col("2026-10-25"), col("2026-10-20")], [3, 6, 1]);
  is("  October: today is marked on Oct 20", o.flat().filter((d) => d.isToday).map((d) => d.iso), ["2026-10-20"]);
  /* THE OPEX CALENDAR KEEPS SUNDAY. The shared default did not move; only the Master Schedule passes Monday. */
  is("  control: the shared WEEK_START (OpEx) is still Sunday", WEEK_START, 0);
  is("  control: an explicit Sunday grid still starts Sun 27 Sep", buildMonthGrid("2026-10-01", "2026-10-31", [], "2026-10-20", 0)[0][0].iso, "2026-09-27");
}

console.log("\nTHE FILTERS: city single, field MULTI, count always honest");
{
  const M = (id: number, venue: string, city = "Austin"): GridMatch =>
    ({ apiId: id, city, date: "2026-09-01", time: "7:00 PM", minutes: 1140, venue, name: `m${id}`, veo: false });
  const MS = [M(1, "NEMP"), M(2, "Hattrick"), M(3, "Parmer"), M(4, "NEMP", "Houston")];

  is("  no selection means ALL", applyFilters(MS, null, new Set()).length, 4);
  is("  two fields shows both and nothing else",
    applyFilters(MS, null, new Set(["NEMP", "Parmer"])).map((m) => m.apiId), [1, 3, 4]);
  is("  deselecting one leaves the other",
    applyFilters(MS, null, new Set(["Parmer"])).map((m) => m.apiId), [3]);
  is("  clearing shows everything again", applyFilters(MS, null, new Set()).length, 4);
  is("  city narrows it too", applyFilters(MS, "Houston", new Set()).map((m) => m.apiId), [4]);

  /* THE CHIP ROW IS BUILT FROM WHAT IS THERE, so it can never offer an empty filter. */
  is("  the field list comes from the matches present", fieldsAvailable(MS, null), ["Hattrick", "NEMP", "Parmer"]);
  is("  …scoped by city", fieldsAvailable(MS, "Houston"), ["NEMP"]);
  /* WITH NO CITY SELECTED THE LIST IS GROUPED BY CITY, cities and fields each in name order. */
  is("  …and grouped by city when none is selected", fieldsByCity(MS),
    [{ city: "Austin", fields: ["Hattrick", "NEMP", "Parmer"] }, { city: "Houston", fields: ["NEMP"] }]);
  is("  control: an empty board has no groups", fieldsByCity([]), []);
  /* CHANGING CITY KEEPS ONLY THE FIELDS THE NEW CITY HAS (pickCity in VeoMasterSchedule). */
  is("  switching to Houston keeps NEMP and drops Hattrick",
    [...reconcileFields(new Set(["NEMP", "Hattrick"]), fieldsAvailable(MS, "Houston")).kept], ["NEMP"]);
  is("  …and switching to All cities keeps both",
    [...reconcileFields(new Set(["NEMP", "Hattrick"]), fieldsAvailable(MS, null)).kept], ["NEMP", "Hattrick"]);

  /* A SELECTION THAT NO LONGER HAS MATCHES IS DROPPED AND SAID. */
  const rec = reconcileFields(new Set(["NEMP", "Gone", "Also Gone"]), ["NEMP", "Parmer"]);
  is("  a field with no matches is dropped", [...rec.kept], ["NEMP"]);
  is("  …and named, so it is not a silent change", rec.dropped, ["Also Gone", "Gone"]);
  is("  control: nothing is dropped when everything is still available",
    reconcileFields(new Set(["NEMP"]), ["NEMP", "Parmer"]).dropped, []);

  is("  the label says All when nothing is picked", fieldCountLabel(new Set(), ["a", "b", "c"]), "All fields (3)");
  is("  …and the subset when something is", fieldCountLabel(new Set(["a"]), ["a", "b", "c"]), "1 of 3 fields");
  is("  singular is handled", fieldCountLabel(new Set(["a"]), ["a"]), "1 of 1 field");
}

console.log("\nTHE MONTH VIEW SHARES THE WEEK VIEW'S EDITOR, AND ITS ROWS GROW TO FIT");
{
  const VIEW = readFileSync("src/components/VeoMasterSchedule.tsx", "utf8");
  const code = VIEW.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  /* ONE DRAWER, MOUNTED ONCE AT PAGE LEVEL. Both views call the same openCard, so "the same editor
   * component" is structural rather than a promise. */
  is("  Month calls the same openCard the week view calls", /<MonthView[\s\S]{0,200}onOpen=\{openCard\}/.test(code), true);
  /* THE PROPERTY IS UNCHANGED, THE COMPONENT IS NOT. MatchDrawer is gone: Master Schedule opens
   * MatchSidePanel, the same panel Gameday Ops and Veo open, so the two editors that had drifted
   * are one component again. What this still asserts is what it always asserted — ONE editor on
   * the page, mounted outside the view branch so month and week share it. */
  is("  …and there is exactly one match panel on the page", (code.match(/<MatchSidePanel/g) ?? []).length, 1);
  is("  …mounted outside the view branch", code.indexOf("<MatchSidePanel") > code.indexOf("view === \"month\""), true);
  is("  …and it is the SAME panel Gameday Ops opens, not a copy",
    (code.match(/from "@\/components\/MatchSidePanel"/g) ?? []).length, 1);
  is("  …with MatchDrawer gone from the tree", code.match(/<MatchDrawer/g), null);
  /* IN-PLACE UPDATE ON SAVE SURVIVED THE SWAP, and that mattered: MatchSidePanel had no onSaved,
   * and the alternative was reloading the week on every save — a round trip this file's own
   * patchCard comment calls a regression. MatchPanel now hands back the RE-READ match in the same
   * shape MatchEditor produced, so patchCard takes it unchanged. */
  is("  saving patches the card in place", /onSaved=\{\(patch\) => patchCard\(drawerId, patch\)\}/.test(code), true);
  is("  …from the re-read, not from what was sent",
    /const after = j\.match as MatchData \| undefined;[\s\S]{0,400}onSaved\(\{/.test(
      readFileSync("src/components/MatchPanel.tsx", "utf8")), true);

  /* CHANGED DELIBERATELY, 2026-09-01. These two assertions used to pin the OPPOSITE: a fixed
   * 126px cell whose list scrolled inside itself. That hid most of a busy day — September 2026 has
   * days holding 21 matches and the cell showed about five, behind a 5px scrollbar. The row now
   * grows to its busiest day. Both assertions are inverted rather than deleted, so the old
   * behaviour cannot come back unnoticed. */
  is("  a day cell has a MINIMUM height, not a fixed one", /\.vms-mcell\{min-height:126px/.test(VIEW), true);
  is("  control: the fixed height is gone", /\.vms-mcell\{height:126px/.test(VIEW), false);
  /* SCOPED TO THE CELL'S OWN RULE, 2026-09-03. This scanned the WHOLE stylesheet for
   * `overflow-y:auto`, which meant it failed the moment anything else on the page scrolled — the
   * phone layout's field sheet holds 23 fields and must. A selector broad enough to match a
   * different element passes and fails on the wrong subject; the thing being asserted is that the
   * DAY CELL's list does not scroll, so that is the rule it now reads. */
  const MLIST = VIEW.slice(VIEW.indexOf(".vms-mlist{"), VIEW.indexOf("}", VIEW.indexOf(".vms-mlist{")));
  is("  control: the cell's list rule was located", MLIST.startsWith(".vms-mlist{") && MLIST.length > 20, true);
  is("  …and its list does NOT scroll inside itself", /overflow-y:auto/.test(MLIST), false);
  is("  control: the scan WOULD catch it there", /overflow-y:auto/.test(".vms-mlist{overflow-y:auto}"), true);
  is("  control: …the list rule is still present to have been checked", /\.vms-mlist\{padding:0 6px 6px/.test(VIEW), true);
  is("  the webkit scrollbar styling went with it", /vms-mlist::-webkit-scrollbar/.test(VIEW), false);
  /* EQUAL HEIGHTS PER ROW come from the grid, so the grid must still be a grid. If .vms-mweek ever
   * became a flex row, cells would size independently and the row would go ragged. */
  is("  a week is a 7-column grid, which is what equalises the row",
    /\.vms-mweek\{display:grid;grid-template-columns:repeat\(7,1fr\)\}/.test(VIEW), true);

  console.log("  -- the price --");
  is("  the entry renders a price element", /data-testid="month-price"/.test(code), true);
  is("  …only when priceLabel returns non-null", /priceLabel\(m\.price, m\.city\) !== null &&/.test(code), true);
  is("  …and it never truncates", /\.vms-mprice\{flex:0 0 auto;[^}]*white-space:nowrap/.test(VIEW), true);
  is("  control: the price rule carries NO ellipsis", /\.vms-mprice\{[^}]*text-overflow/.test(VIEW), false);
  is("  control: the FIELD beside it is the one that ellipses", /\.vms-mitem span\{[^}]*text-overflow:ellipsis/.test(VIEW), true);
  is("  the tooltip carries the untruncated text, count and price included",
    /title=\{\[m\.time, m\.venue, m\.name, countLabel\(m\), priceLabel\(m\.price, m\.city\)/.test(code), true);
  is("  the mirror read actually selects the column", /registration_price/.test(readFileSync("src/lib/veoSchedule.ts", "utf8")), true);
  is("  …and carries it through as null, never 0", /registration_price \?\? null/.test(readFileSync("src/lib/veoSchedule.ts", "utf8")), true);

  /* THE BACKTICK TRAP, NOW GUARDED. This file's CSS lives in a template literal, so a single
   * backtick inside a CSS comment ends the literal and the rest of the stylesheet becomes
   * JavaScript. It cost a broken build twice, most recently while writing the comment above. */
  const CSS = VIEW.slice(VIEW.indexOf(".vms-mdow{"), VIEW.indexOf(".vms-mempty{"));
  is("  no backtick anywhere inside the CSS template literal", CSS.includes("`"), false);
  is("  control: the slice really is the stylesheet", CSS.includes(".vms-mcell{") && CSS.length > 500, true);
  is("  the day's count renders in the corner", /data-testid="month-daycount"/.test(code), true);
  is("  one compact line: time then field", /<b>\{m\.time\}<\/b>/.test(code), true);
  is("  …or the NAME when the filter is one field", /singleField \? m\.name : m\.venue/.test(code), true);

  // The range is fetched, the stamp follows the view, and Refresh re-pulls the range.
  is("  Month has its own range fetch", /\/api\/veo\/range\?from=/.test(code), true);
  is("  the freshness stamp follows the view", /view === "month" \? \(monthData\?\.dataAsOf/.test(code), true);
  is("  Refresh re-pulls the whole visible range", /if \(view === "month" && range\) \{ void loadRange\(range, true\); return; \}/.test(code), true);
  is("  the view and filters are persisted", /localStorage\.setItem\(VMS_PREFS/.test(code), true);
  // A failed range read is an error, never an empty grid.
  is("  a failed range is an ERROR, not an empty month", /this is not an empty month/i.test(VIEW), true);
}

console.log("\nTHE PRICE IS CENTS, AND NULL IS NOT ZERO");
{
  /* THE CONTRACT CHANGED HERE, DELIBERATELY, and these expectations changed with it: the cents
   * are dropped when there are none. $12.00 was noise in a 145px cell. What did NOT change is
   * that a price is never ROUNDED — 990 is still $9.90, because $10 is a price nobody is charged
   * — and that null and zero stay different facts. Those are the assertions below that still
   * carry the same values they always did. */
  is("1500 cents is $15, not $1,500 and not $15.00", priceLabel(1500), "$15");
  is("500 cents is $5", priceLabel(500), "$5");
  is("900 cents is $9", priceLabel(900), "$9");
  is("1200 cents is $12", priceLabel(1200), "$12");
  is("a Warsaw match is in złoty, by name or code", [priceLabel(4900, "Warsaw"), priceLabel(4950, "WAW"), priceLabel(0, "Warsaw")], ["49 zł", "49.50 zł", "0 zł"]);
  is("  control: an Austin match is in dollars", priceLabel(4900, "Austin"), "$49");
  is("990 cents keeps both decimals", priceLabel(990), "$9.90");
  is("  …and is NOT rounded to a price nobody is charged", priceLabel(990) === "$10", false);
  is("1250 cents keeps them too", priceLabel(1250), "$12.50");
  is("3900 cents is $39", priceLabel(3900), "$39");
  is("100 cents is $1", priceLabel(100), "$1");
  is("a cent is not lost", priceLabel(1), "$0.01");
  /* CONTROL: the two branches must actually differ. If the whole-dollar branch ever swallowed the
   * other, every assertion above that only checked a whole dollar would still pass. */
  is("  control: a whole dollar and a part dollar render differently",
    [priceLabel(1200), priceLabel(1250)], ["$12", "$12.50"]);

  /* THE WHOLE POINT. Null renders NOTHING and zero renders $0, and these are different facts:
   * a match with no price recorded is not a free match. 347 of the 10,170 matches in the mirror
   * carry a real 0 — collapsing the two would relabel every one of them. */
  is("null renders NOTHING", priceLabel(null), null);
  is("undefined renders NOTHING", priceLabel(undefined), null);
  is("ZERO renders $0, because that is what it is", priceLabel(0), "$0");
  /* CONTROL: the two cases must not agree. If priceLabel ever returned null for 0 — or "$0.00"
   * for null — every assertion above that only checked one of them could still pass. */
  is("  control: null and zero do not produce the same thing", priceLabel(null) === priceLabel(0), false);
  is("  control: …and zero is not falsy-swallowed into null", priceLabel(0) === null, false);
  // Garbage in does not become $NaN on the page.
  is("a non-number renders NOTHING", priceLabel("1500" as unknown as number), null);
  is("NaN renders NOTHING", priceLabel(Number.NaN), null);
  is("Infinity renders NOTHING", priceLabel(Number.POSITIVE_INFINITY), null);

  /* THE GRID CARRIES IT. A price that never reaches GridMatch cannot be rendered, and the type
   * being optional means a missing one is a type-level non-event rather than a crash. */
  const withPrice: GridMatch = {
    apiId: 1, city: "Austin", date: "2026-09-08", time: "7:00 PM", minutes: 1140,
    venue: "PARMER", name: "Match", veo: false, price: 1500,
  };
  const grid = buildMonthGrid("2026-09-01", "2026-09-30", [withPrice], "2026-09-01");
  const cell = grid.flat().find((d) => d.iso === "2026-09-08");
  is("  the grid preserves the price through bucketing", cell?.matches[0]?.price, 1500);
  is("  control: the match was actually placed", cell?.matches.length, 1);
}

/* ── A COPY KEEPS THE FREE FIRST MATCH SWITCH (Ryan, 2026-11-21) ─────────────────────────────
 * A switched-off field must stay off when its matches are copied. The copy carries the source's
 * value only when the source has a real boolean, and the create route's rule lets a non-admin send
 * `false` only as a copy of a match that is off. */
{
  console.log("\nthe free first match switch on a copy");
  const base = { id: 7, name: "n", startDate: "2026-11-24T19:00:00.000Z", endDate: "2026-11-24T20:30:00.000Z", fieldId: 2, maxPlayerCount: 20 };
  is("  an OFF source copies OFF", buildCopyBody({ ...base, [FIRST_MATCH_FREE_KEY]: false })[FIRST_MATCH_FREE_KEY], false);
  is("  control: an ON source copies ON", buildCopyBody({ ...base, [FIRST_MATCH_FREE_KEY]: true })[FIRST_MATCH_FREE_KEY], true);
  is("  a source without the key sends no key (never null)", FIRST_MATCH_FREE_KEY in buildCopyBody(base), false);
  is("  a non-boolean is not carried", FIRST_MATCH_FREE_KEY in buildCopyBody({ ...base, [FIRST_MATCH_FREE_KEY]: null }), false);
  is("  it is not reported as dropped", droppedByCopy({ ...base, [FIRST_MATCH_FREE_KEY]: false }).includes(FIRST_MATCH_FREE_KEY), false);
  is("  …and COPY_FIELDS is unchanged (it is not an editable key)", COPY_FIELDS.includes(FIRST_MATCH_FREE_KEY), false);

  console.log("\nthe create route's rule (firstMatchFreeOnCreate)");
  is("  no key: fine", firstMatchFreeOnCreate(undefined, false, null).ok, true);
  is("  admin, off, no source: fine", firstMatchFreeOnCreate(false, true, null).ok, true);
  is("  non-admin, on: fine (the backend default)", firstMatchFreeOnCreate(true, false, null).ok, true);
  is("  non-admin, off, copy of an OFF match: fine", firstMatchFreeOnCreate(false, false, false).ok, true);
  const r1 = firstMatchFreeOnCreate(false, false, true);
  is("  non-admin, off, copy of an ON match: refused 403", r1.ok ? null : r1.status, 403);
  const r2 = firstMatchFreeOnCreate(false, false, null);
  is("  non-admin, off, no readable source: refused 403", r2.ok ? null : r2.status, 403);
  const r3 = firstMatchFreeOnCreate("false", true, null);
  is("  a string is refused 400, admin or not", r3.ok ? null : r3.status, 400);
}

/* 1.93 ON A COPY (2026-12-24): the Master Schedule copy keeps Not a tournament, the field number and the match's
 * own notes, and the create's read-back names what did not land. Runtime values, not source text. */
{
  const bcb = buildCopyBody, dbc = droppedByCopy, f = f193;
  const src193 = { id: 9, name: "A", description: "d", type: "REGULAR", startDate: "2027-01-08T19:00:00.000Z", endDate: "2027-01-08T20:00:00.000Z",
    fieldId: 1, maxPlayerCount: 18, isFreeMember: false, registrationPrice: 900, teams: [{}, {}],
    notTournament: true, fieldNumber: " 3A ", featured: true, isNewMatch: true, minPlayers4Team: 24,
    ownNotes: ["Use the north gate", "  "], notes: ["Field note", "Use the north gate"] };
  const b = bcb(src193);
  is("193 copy: Not a tournament is kept when on", b.notTournament, true);
  is("  the field number is kept, trimmed", b.fieldNumber, "3A");
  is("  the match's own notes are kept, blank ones dropped", JSON.stringify(b.ownNotes), JSON.stringify(["Use the north gate"]));
  is("  the field's notes are not sent as the match's", "notes" in b, false);
  is("  Featured and New match are not carried by this copy", "featured" in b || "isNewMatch" in b, false);
  is("  none of the three is reported as dropped", ["notTournament", "fieldNumber", "ownNotes"].some((k) => dbc(src193).includes(k)), false);
  const plain = bcb({ ...src193, notTournament: false, fieldNumber: null, ownNotes: [] });
  is("  off, empty and no notes send nothing", ["notTournament", "fieldNumber", "ownNotes"].some((k) => k in plain), false);
  const old = bcb({ id: 9, name: "A", description: "d", type: "REGULAR", startDate: "2027-01-08T19:00:00.000Z", endDate: "2027-01-08T20:00:00.000Z", fieldId: 1, maxPlayerCount: 18, isFreeMember: false, teams: [{}, {}] });
  is("  a source without the keys (today's production API) sends none", ["notTournament", "fieldNumber", "ownNotes", "minPlayers4Team"].some((k) => k in old), false);

  is("193 field number: cleared box against stored null is the same", f.sameFieldNumber("", null), true);
  is("  a trailing space against the stored trimmed value is the same", f.sameFieldNumber("11 ", "11"), true);
  is("  a different number is not", f.sameFieldNumber("11", "12"), false);
  const sent = { featured: true, isNewMatch: false, notTournament: true, fieldNumber: "3A", minPlayers4Team: 24, ownNotes: ["a"] };
  is("193 read-back: all as sent names nothing", f.notLanded193(sent, { ...sent }).length, 0);
  is("  each one that differs is named", f.notLanded193(sent, { featured: false, isNewMatch: false, notTournament: true, fieldNumber: null, minPlayers4Team: 24, ownNotes: [] }).map((r) => r.label).join("|"),
    [f.FEATURED_LABEL, f.FIELD_NUMBER_LABEL, f.OWN_NOTES_LABEL].join("|"));
  is("  a key the create did not send is never flagged", f.notLanded193({ featured: true }, { featured: true }).length, 0);
  const body: Record<string, unknown> = { ownNotes: ["x".repeat(141)] };
  is("193 notes: a note over 140 characters is refused 400", f.checkOwnNotesWrite(body, { ownNotes: [] })?.status, 400);
  is("  11 notes are refused 400", f.checkOwnNotesWrite({ ownNotes: Array.from({ length: 11 }, (_, i) => `n${i}`) }, { ownNotes: [] })?.status, 400);
  is("  an API without match notes is refused 409", f.checkOwnNotesWrite({ ownNotes: ["a"] }, { id: 1 })?.status, 409);
}

/* THE FULL EDITOR'S COPY CARRIES MATCH NOTES (second review, 2026-12-25). The editor's meta was built from a
 * list without ownNotes, so its copy sent none while the suite only covered Master Schedule's buildCopyBody.
 * Runtime over the two halves the editor uses (meta from the source read, then the copy), plus a source
 * pairing because the component itself cannot run here: it must use both, and must not read notes any other way. */
{
  const f = f193;
  const read = { id: 9, featured: true, isNewMatch: false, notTournament: true, fieldNumber: "3A", minPlayers4Team: 24,
    ownNotes: ["Use the north gate", " "], notes: ["Field note", "Use the north gate"], holdRules: true };
  const state = Object.fromEntries(f.present193(read).map((k) => [k, (read as Record<string, unknown>)[k]]));
  const meta = { id: read.id, ...f.editorMeta193(read) };
  is("193 editor copy: meta keeps the source's own notes", JSON.stringify(meta.ownNotes), JSON.stringify(read.ownNotes));
  const sent = f.editorCopy193(state, meta);
  is("  the copy sends them, blank ones dropped", JSON.stringify(sent.ownNotes), JSON.stringify(["Use the north gate"]));
  is("  the field's notes are not copied", "notes" in sent, false);
  is("  Featured and New match go as the form shows them", `${sent.featured}|${sent.isNewMatch}`, "true|false");
  is("  a source with no notes sends no key", "ownNotes" in f.editorCopy193(state, { id: 9, ...f.editorMeta193({ ...read, ownNotes: [] }) }), false);
  is("  an API without match notes sends no key", "ownNotes" in f.editorCopy193({}, { id: 9, ...f.editorMeta193({ id: 9 }) }), false);
  const ED = readFileSync("src/app/(internal)/match-ops/matches/[id]/MatchEditor.tsx", "utf8");
  is("  the editor builds meta with editorMeta193", /setMeta\(\{[\s\S]{0,900}?\.\.\.editorMeta193\(m\)/.test(ED), true);
  is("  the editor's copy uses editorCopy193 on state and meta", /editorCopy193\(state, meta\)/.test(ED), true);
  is("  and reads notes no other way", /copiedOwnNotes|OWN_NOTES_KEY/.test(ED), false);
}

/* THE SPOTS TO MAKE LADDER (Ryan, 2026-12-26; match193Fields.ts). A COPY GETS THE DEFAULT, 2 at every step, from
 * both copy paths and never the source's values; nothing at all against an API without the ladder. A 0 is
 * stopped before it is sent. */
{
  const f = f193;
  const ladder = { fakeNeeded36h: 4, fakeNeeded24h: 3, fakeNeeded12h: null, fakeNeeded6h: 2, fakeNeeded3h: 1 };
  const src = { id: 9, name: "n", startDate: "2026-09-04T19:30:00.000Z", fieldId: 2, maxPlayerCount: 18, ...ladder };
  const body = buildCopyBody(src);
  is("spots to make: Master Schedule's copy sends the default, not the source's values", JSON.stringify(f.FAKE_NEEDED_KEYS.map((k) => body[k])), JSON.stringify([2, 2, 2, 2, 2]));
  is("  control: the source's values were not the default", f.fakeNeededOnDefault(src), false);
  is("  none of the five is reported as dropped", droppedByCopy(src).some((k) => k.startsWith("fakeNeeded")), false);
  const without = buildCopyBody({ id: 9, name: "n", startDate: "2026-09-04T19:30:00.000Z", fieldId: 2, maxPlayerCount: 18 });
  is("  a source without the ladder sends none of the keys", f.FAKE_NEEDED_KEYS.some((k) => k in without), false);
  is("  shown on a match on the 1.93 rules", f.showsFakeNeeded({ ...ladder, holdRules: true }), true);
  is("  not shown with 1.93 off, though the API sends the five keys (production 21668)", f.showsFakeNeeded({ ...ladder, holdRules: false }), false);
  is("  not shown where the API does not say", f.showsFakeNeeded(ladder), false);
  is("  four of five keys is not a ladder", f.hasFakeNeeded({ ...ladder, fakeNeeded3h: undefined }), false);
  const state = Object.fromEntries(f.present193(src).map((k) => [k, (src as Record<string, unknown>)[k]]));
  const sent = f.editorCopy193(state, { id: 9 });
  is("  the full editor's copy sends the default too", JSON.stringify(f.FAKE_NEEDED_KEYS.map((k) => sent[k])), JSON.stringify([2, 2, 2, 2, 2]));
  is("  and its step two never lays the source's values over the copy", f.FAKE_NEEDED_KEYS.some((k) => f.copied193(src).includes(k)), false);
  is("  control: step two still keeps Min players, 4 teams", f.copied193({ ...src, minPlayers4Team: 28 }).includes("minPlayers4Team"), true);
  is("  the chip: minimum less real less the box", f.fakesToMake(10, 1, 2), 7);
  is("  never below 0", f.fakesToMake(10, 9, 2), 0);
  is("  an empty box means no fakes", f.fakesToMake(10, 1, null), 0);
  const w: Record<string, unknown> = { fakeNeeded36h: "" };
  is("  a write: an empty box goes as null", [f.check193Writes(w, src), w.fakeNeeded36h], [null, null]);
  const zero = f.check193Writes({ fakeNeeded36h: 0 }, src);
  is("  a 0 is refused 400 before it is sent, in the agreed words", [zero?.status, zero?.error], [400, "Use 1 or more, or leave it empty for no fake players."]);
  is("  control: 1 passes", f.check193Writes({ fakeNeeded36h: 1 }, src), null);
  is("  a fraction is refused 400 here", f.check193Writes({ fakeNeeded36h: 1.5 }, src)?.status, 400);
  is("  an API without the ladder is refused 409, nothing sent", f.check193Writes({ fakeNeeded36h: 2 }, { id: 1 })?.status, 409);
  is("  on the default: 2 at every step", [f.fakeNeededOnDefault({ fakeNeeded36h: 2, fakeNeeded24h: 2, fakeNeeded12h: 2, fakeNeeded6h: 2, fakeNeeded3h: 2 }), f.fakeNeededOnDefault(ladder)], [true, false]);
}

console.log(`\nmonth-and-copy: ${pass} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log(`  FAILED: ${f}`); process.exit(1); }
