/* A NEW MATCH, STARTED FROM A FIELD — not copied from another match.
 *
 * WHY THIS EXISTS. Until now every match Clubhouse created was a COPY (copyMatch.ts, MatchEditor
 * create mode), so a city with fields and no matches had nothing to start from. Philadelphia
 * (field 2113, Friends Select School) was the case: the field existed, the first match could not be
 * made here.
 *
 * WHAT A COPY GOT FOR FREE, THIS HAS TO ASK FOR. A copy inherits its price and capacity from a
 * match somebody already set up. A blank match has no such source, and the one failure this path
 * must not repeat is production 18408: an absent registrationPrice, which the API defaults to 0,
 * sold 44 spots at $0. So:
 *
 *   REQUIRED, ARRIVING BLANK   name, description, price, min players, capacity now, and both format
 *                              totals, plus start and end. Measured 2026-10-28 on 805 production
 *                              matches (Sep 15 – Oct 28): capacity ran 18 / 36 / 40 / 22 / 16 / 14 and
 *                              the two format totals 22 / 18 / 0 / 14 … and 40 / 20 / 36 / 0 / 32 …,
 *                              in no combination a field's recommendedPlayerCount predicts (a field
 *                              recommending 18 carried 18/0/0, 36/18/36 and 18/18/36). Price ran
 *                              $12 / $8 / $9 / $5 / $15 / $39. There is no default to derive, so
 *                              there is none: the operator types each one.
 *
 *   PRE-FILLED, VISIBLE        the settings that ARE near-uniform on the same 805 rows, each shown in
 *                              the form and editable before anything is written:
 *                                type REGULAR 805/805 · category OPEN 775/805
 *                                autoCanceled true 785/805 · autoCanceledMinutes 75 785/805
 *                                (75 WAS the default; from 1.93 it is 60, Ryan 2026-12-13: see
 *                                AUTO_CANCEL_DEFAULT_MINUTES below)
 *                                isFreeMember true 755/805 · isAutoBump false 577/805
 *                                guestCount 10 564/805
 *
 *   ABSENT                     managers (assigned later, through the manager gate), the add-on spot
 *                              price (null on 775/805), the manager intro, and the fake ladder — the
 *                              create route fills the ladder from defaultLadder(capacity), the same
 *                              default every copy gets.
 *
 * TWO TEAMS. teamNumbers is write-only on the API and every create needs it; a new match opens as
 * two teams. Growth to four is the auto-bump path and its own total.
 *
 * WALL CLOCK. Start and end come from <input type="datetime-local"> as "YYYY-MM-DDTHH:MM" — local
 * time at the field — and get ":00.000Z" appended, the API's own (mislabelled) shape. No Date is
 * built here. */

import { EDITABLE_KEYS } from "./matchEditModel";
import { FEATURED_KEY, FIELD_NUMBER_KEY, NEW_MATCH_KEY, NOT_TOURNAMENT_KEY, cleanFieldNumber, hasFeatured, hasFieldNumber, hasNewMatch, hasNotTournament, notTournamentShown, MIN_PLAYERS_4_KEY, hasMinPlayers4, cleanMinPlayers4 } from "./match193Fields";

/* THE AUTO-CANCEL DEFAULT IS 60 MINUTES BEFORE KICKOFF (1.93, Ryan 2026-12-13). The player sees the
 * minimum as "by 6:00 PM" for a 7:00 PM match (backend-193 docs/1.93-plan.md §19.1; the backend's own
 * fallback DEFAULT_CUTOFF_MINUTES_BEFORE_KICKOFF went 75 -> 60 with it). The per-match number is
 * whatever the Clubhouse sends at create, so the default lives here. No existing match is changed. */
export const AUTO_CANCEL_DEFAULT_MINUTES = 60;

/* A COPY OF A US MATCH STILL AT THE OLD 75 GETS 60 (Ryan, 2026-12-31). A copy carried its source's
 * lead, so the old 75 kept arriving on new matches. Only 75 moves: any other value (20, 90, blank)
 * is someone's decision and is kept. WARSAW IS UNTOUCHED, and so is a source whose city is not
 * known: the city must be read and must not be Warsaw before anything changes. */
export const OLD_AUTO_CANCEL_MINUTES = 75;
export function copiedAutoCancelMinutes(sourceMinutes: unknown, cityName: unknown): unknown {
  if (sourceMinutes === "" || sourceMinutes == null || Number(sourceMinutes) !== OLD_AUTO_CANCEL_MINUTES) return sourceMinutes;
  const city = typeof cityName === "string" ? cityName.trim() : "";
  if (!city || /^(warsaw|warszawa|waw)$/i.test(city)) return sourceMinutes;
  return AUTO_CANCEL_DEFAULT_MINUTES;
}

/** Turning auto-cancel ON with no lead set (blank or 0) fills in the default, so the switch never
 *  arms a cancel at kickoff itself. An existing lead is left exactly as it is. */
export function autoCancelLeadOnSwitch(nextOn: boolean, currentMinutes: unknown): number | null {
  if (!nextOn) return null;
  const n = currentMinutes === "" || currentMinutes == null ? 0 : Number(currentMinutes);
  return Number.isFinite(n) && n > 0 ? null : AUTO_CANCEL_DEFAULT_MINUTES;
}

type Data = Record<string, unknown>;

export const NEW_MATCH_DEFAULTS: Readonly<Data> = {
  type: "REGULAR",
  category: "OPEN",
  autoCanceled: true,
  autoCanceledMinutes: AUTO_CANCEL_DEFAULT_MINUTES,
  isFreeMember: true,
  isAutoBump: false,
  guestCount: 10,
};

/** The editable keys a new match must have typed into it. Labels are what the form calls them. */
export const NEW_MATCH_REQUIRED: readonly (readonly [string, string])[] = [
  ["name", "Name"],
  ["description", "Description"],
  ["registrationPrice", "Price"],
  ["minPlayerCount", "Min players"],
  ["maxPlayerCount", "Capacity now"],
  ["maxTeamSize2Team", "Max spots, 2 teams"],
  ["maxTeamSize4Team", "Max spots, 4 teams"],
];

export const NEW_MATCH_TEAMS = 2;

/* THE TOURNAMENT NUMBERS OF A NEW 12 v 12 MATCH (Ryan, 2026-12-26): Max spots, 2 teams 24, Min players,
 * 4 teams 28, Max spots, 4 teams 40. All three are whole-match TOTALS. They pass the backend's rule
 * (28 is above 24, 40 is at least 28; tournament-rules.ts tournamentNumbersError).
 * ONLY 12 v 12 HAS DEFAULTS. No rule for another size has been given, so another size fills nothing
 * and the operator types the numbers, as before. A DEFAULT ONLY: it fills empty boxes on a new match,
 * never a box that holds a value, never a copy and never an existing match. The numbers alone do not
 * make a tournament: that also needs auto bump on, which a new match starts with off. */
export const PREFILL_12V12_CAPACITY = 24;
export const PREFILL_12V12: Readonly<Record<string, number>> = { maxTeamSize2Team: 24, [MIN_PLAYERS_4_KEY]: 28, maxTeamSize4Team: 40 };

/** The boxes to fill on a new match from a field: the 12 v 12 numbers, for each box that is still
 *  empty, when Capacity now is 24. Min players, 4 teams only where this API has it. Empty otherwise. */
export function tournamentPrefill(state: Record<string, unknown>): Record<string, number> {
  if (Number(state.maxPlayerCount) !== PREFILL_12V12_CAPACITY) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(PREFILL_12V12)) {
    if (k === MIN_PLAYERS_4_KEY && !hasMinPlayers4(state)) continue;
    const cur = state[k];
    if (cur === null || cur === undefined || cur === "") out[k] = v;
  }
  return out;
}

/** The match the editor opens on: every editable key, the field set, the defaults above, the rest
 *  null. Shaped like the detail route's pickMatch output so MatchEditor.ingest takes it unchanged. */
export function newMatchTemplate(field: { id: number; title: string; cityName: string | null }): Data {
  const m: Data = {};
  for (const k of EDITABLE_KEYS) m[k] = null;
  Object.assign(m, NEW_MATCH_DEFAULTS, { name: "", description: "", fieldId: field.id });
  return {
    ...m,
    id: null, startDate: null, endDate: null, isCancelled: false,
    teams: Array.from({ length: NEW_MATCH_TEAMS }, (_, i) => ({ teamNumber: i + 1, name: `Team ${i + 1}` })),
    fieldTitle: field.title, cityName: field.cityName, occupancy: 0,
  };
}

const blank = (v: unknown) => v === null || v === undefined || (typeof v === "string" && v.trim() === "")
  || (typeof v === "number" && !Number.isFinite(v));

/** The labels of every required value still missing. Empty means the body can be built. */
export function missingForNewMatch(state: Data, startAt: string, endAt: string): string[] {
  const out = NEW_MATCH_REQUIRED.filter(([k]) => blank(state[k])).map(([, label]) => label);
  if (!startAt) out.push("Start");
  if (!endAt) out.push("End");
  return out;
}

/** The create body. ONLY VALUES THE FORM HOLDS are sent — a null is left out, never sent as null,
 *  because what the API does with a null on a non-nullable number is not measured. Throws if a
 *  required value is missing, so a caller that skipped missingForNewMatch cannot post a $0 match. */
export function newMatchBody(state: Data, startAt: string, endAt: string): Data {
  const missing = missingForNewMatch(state, startAt, endAt);
  if (missing.length) throw new Error(`missing: ${missing.join(", ")}`);
  const out: Data = {};
  for (const k of EDITABLE_KEYS) if (!blank(state[k])) out[k] = state[k];
  out.registrationPrice = Number(state.registrationPrice);
  out.maxPlayerCount = Number(state.maxPlayerCount);
  out.fieldId = Number(state.fieldId);
  out.name = String(state.name).trim();
  out.description = String(state.description);
  out.type = String(state.type ?? "REGULAR");
  out.isFreeMember = state.isFreeMember === true;
  out.startDate = `${startAt}:00.000Z`;
  out.endDate = `${endAt}:00.000Z`;
  out.teamNumbers = NEW_MATCH_TEAMS;
  /* 1.93, only where the template carried them (the API has them; template route). A new match has
   * 2 teams, so Not a tournament is shown, and sent, only with auto bump on; off is the default and
   * is not sent. A field number is sent when one was typed. */
  if (hasNotTournament(state) && state[NOT_TOURNAMENT_KEY] === true && notTournamentShown(NEW_MATCH_TEAMS, state.isAutoBump)) out[NOT_TOURNAMENT_KEY] = true;
  if (hasFeatured(state) && state[FEATURED_KEY] === true) out[FEATURED_KEY] = true;
  if (hasNewMatch(state) && state[NEW_MATCH_KEY] === true) out[NEW_MATCH_KEY] = true;
  if (hasFieldNumber(state)) {
    const c = cleanFieldNumber(state[FIELD_NUMBER_KEY]);
    if (c.ok && c.value) out[FIELD_NUMBER_KEY] = c.value;
  }
  // Min players, 4 teams: sent when a number was typed; empty is the backend's default and is not sent.
  if (hasMinPlayers4(state)) {
    const c = cleanMinPlayers4(state[MIN_PLAYERS_4_KEY]);
    if (c.ok && c.value !== null) out[MIN_PLAYERS_4_KEY] = c.value;
  }
  return out;
}
