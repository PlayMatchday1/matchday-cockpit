/* THE 1.93 MATCH SETTINGS STAFF SET ON CREATE AND EDIT: "Not a tournament" and the field number
 * (Ryan, 2026-12-19), and "Featured on Home" (Ryan, 2026-12-20). No "use client", no "server-only": shared by both editors and both routes.
 *
 * WHAT THE BACKEND HAS (backend-193 feature/1.93-waitlists, NOT on the production API yet):
 *   notTournament  boolean, default false (create-match.dto.ts :125; docs/1.93-tournament-flag.md).
 *                  A match shows as a tournament when its tournament list is open or it is playing as
 *                  4 teams; on, it never does. It changes only the label and the Find Match filter:
 *                  auto bump itself keeps working as set.
 *   fieldNumber    text up to 20 characters ("11", "3A"), trimmed, "" or null clears it
 *                  (create-match.dto.ts :141). The match page says "FIELD 11".
 *   featured       boolean, default false (create-match.dto.ts :209, UpdateMatchDto is its PartialType;
 *                  backend fb231854). On: the match shows in its city's FEATURED carousel on the app's
 *                  Home (GET matches/featured) until it starts, unless cancelled. The backend never
 *                  carries it onto a copy, so neither does the Clubhouse (copied193).
 * All three arrive on GET admin/matches/:id and the admin match list (read on local 3093, 2026-12-19;
 * featured on staging's API description, 2026-12-20).
 *
 * NOT IN EDITABLE_KEYS, ON PURPOSE, for the same reason as the free first match switch
 * (matchEditModel.ts): the production API has neither column yet. EDITABLE_KEYS seeds a missing
 * toggle as false and a copy carries every key, so either would put the key on the wire against a
 * backend that refuses it (forbidNonWhitelisted). Here a match only HAS the setting when the API
 * returned it, and an absent key means no control and nothing sent. */

export const NOT_TOURNAMENT_KEY = "notTournament" as const;
export const FIELD_NUMBER_KEY = "fieldNumber" as const;
export const FEATURED_KEY = "featured" as const;
/* isNewMatch (Ryan, 2026-12-20; staging v946): the NEW MATCH tag on the app's Home cards. Boolean, default false,
 * display only, on POST and PUT admin/matches; a copy starts with it off (backend, and copied193 here). */
export const NEW_MATCH_KEY = "isNewMatch" as const;
/* minPlayers4Team (Ryan, 2026-12-24): "Min players, 4 teams", how many players the match needs to become a
 * tournament. A whole-match TOTAL (28), an integer 1 to 200 or null; null means the match can't become one
 * (backend-193 create-match.dto.ts :301, on POST and PUT admin/matches; on staging's /api-docs-json 2026-12-24).
 * The backend refuses it with 400 TOURNAMENT_MIN_NOT_ABOVE_2_TEAM_MAX when it is not above maxTeamSize2Team and
 * 400 TOURNAMENT_MAX_BELOW_MIN when maxTeamSize4Team is below it (tournament-rules.ts :41); the Clubhouse does
 * not repeat that rule, it shows the backend's message. A copy keeps the value (copied193, copyMatch.ts). */
export const MIN_PLAYERS_4_KEY = "minPlayers4Team" as const;
export const MIN_PLAYERS_4_MAX = 200;
export const MATCH_193_KEYS = [NOT_TOURNAMENT_KEY, FIELD_NUMBER_KEY, FEATURED_KEY, NEW_MATCH_KEY, MIN_PLAYERS_4_KEY] as const;
export const FIELD_NUMBER_MAX = 20;

type Data = Record<string, unknown> | null | undefined;

/** The API has "Not a tournament" for this match: a real boolean (always one on the 1.93 backend). */
export function hasNotTournament(m: Data): boolean {
  return !!m && typeof m[NOT_TOURNAMENT_KEY] === "boolean";
}

/** The API has a field number for this match. Present as null when none is set, so presence is the key. */
export function hasFieldNumber(m: Data): boolean {
  if (!m || !(FIELD_NUMBER_KEY in m)) return false;
  const v = m[FIELD_NUMBER_KEY];
  return v === null || typeof v === "string";
}

/** The API has Featured for this match: a real boolean (always one on the 1.93 backend). */
export function hasFeatured(m: Data): boolean {
  return !!m && typeof m[FEATURED_KEY] === "boolean";
}

/** The API has New match for this match: a real boolean (always one on the 1.93 backend from v946). */
export function hasNewMatch(m: Data): boolean {
  return !!m && typeof m[NEW_MATCH_KEY] === "boolean";
}

/** The API has "Min players, 4 teams" for this match. Present as null when not set, so presence is the key. */
export function hasMinPlayers4(m: Data): boolean {
  if (!m || !(MIN_PLAYERS_4_KEY in m)) return false;
  const v = m[MIN_PLAYERS_4_KEY];
  return v === null || typeof v === "number";
}

/** The value to send: a whole number 1 to 200, or null for an empty box. */
export function cleanMinPlayers4(v: unknown): { ok: true; value: number | null } | { ok: false; error: string } {
  if (v === null || v === undefined || v === "") return { ok: true, value: null };
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MIN_PLAYERS_4_MAX) {
    return { ok: false, error: `${MIN_PLAYERS_4_LABEL} must be a whole number from 1 to ${MIN_PLAYERS_4_MAX}, or empty.` };
  }
  return { ok: true, value: v };
}

/** The line under the box: what the number means, or what empty means. */
export function minPlayers4Help(v: unknown): string {
  const c = cleanMinPlayers4(v);
  if (!c.ok) return c.error;
  return c.value === null ? "Empty: this match can't become a tournament" : `Becomes a tournament at ${c.value} players`;
}

/** "Not a tournament" is offered only where a match could be one: 4 teams, or auto bump on. */
export function notTournamentShown(teamCount: number, isAutoBump: unknown): boolean {
  return teamCount >= 4 || isAutoBump === true;
}

export const NOT_TOURNAMENT_LABEL = "Not a tournament";
export const NOT_TOURNAMENT_HINT =
  "This match shows as a tournament when its tournament list is open or it is playing as 4 teams. On: always show it as a normal match.";
// Just the label, no help text under the switch (Ryan, 2026-12-20).
export const FEATURED_LABEL = "Featured";
export const NEW_MATCH_LABEL = "New match";
export const FIELD_NUMBER_LABEL = "Field number";
export const MIN_PLAYERS_4_LABEL = "Min players, 4 teams";
export const FIELD_NUMBER_HINT = `Which pitch, as players see it ("FIELD 11"). Up to ${FIELD_NUMBER_MAX} characters, e.g. 11 or 3A. Empty clears it.`;

/** The value to send: trimmed text, or null for an empty box. Refused over the backend's limit. */
export function cleanFieldNumber(v: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (v === null || v === undefined) return { ok: true, value: null };
  if (typeof v !== "string") return { ok: false, error: `${FIELD_NUMBER_LABEL} must be text` };
  const t = v.trim();
  if (t.length > FIELD_NUMBER_MAX) return { ok: false, error: `${FIELD_NUMBER_LABEL} is ${t.length} characters; the most is ${FIELD_NUMBER_MAX}.` };
  return { ok: true, value: t === "" ? null : t };
}

/** Checks and normalises the 1.93 keys in a write body, in place. `apiMatch` is a match as this API
 *  returns it (the match being edited, or any match for a create); a key it does not carry is refused,
 *  so nothing is sent to a backend without the column. Returns the refusal, or null. */
export function check193Writes(body: Record<string, unknown>, apiMatch: Data): { status: number; error: string; field: string } | null {
  if (NOT_TOURNAMENT_KEY in body) {
    if (typeof body[NOT_TOURNAMENT_KEY] !== "boolean") return { status: 400, error: `${NOT_TOURNAMENT_LABEL} must be on or off`, field: NOT_TOURNAMENT_KEY };
    if (!hasNotTournament(apiMatch)) return { status: 409, error: `This MatchDay API has no "${NOT_TOURNAMENT_LABEL}" setting yet. Nothing was sent.`, field: NOT_TOURNAMENT_KEY };
  }
  if (FEATURED_KEY in body) {
    if (typeof body[FEATURED_KEY] !== "boolean") return { status: 400, error: `${FEATURED_LABEL} must be on or off`, field: FEATURED_KEY };
    if (!hasFeatured(apiMatch)) return { status: 409, error: `This MatchDay API has no "${FEATURED_LABEL}" setting yet. Nothing was sent.`, field: FEATURED_KEY };
  }
  if (NEW_MATCH_KEY in body) {
    if (typeof body[NEW_MATCH_KEY] !== "boolean") return { status: 400, error: `${NEW_MATCH_LABEL} must be on or off`, field: NEW_MATCH_KEY };
    if (!hasNewMatch(apiMatch)) return { status: 409, error: `This MatchDay API has no "${NEW_MATCH_LABEL}" setting yet. Nothing was sent.`, field: NEW_MATCH_KEY };
  }
  if (MIN_PLAYERS_4_KEY in body) {
    const c = cleanMinPlayers4(body[MIN_PLAYERS_4_KEY]);
    if (!c.ok) return { status: 400, error: c.error, field: MIN_PLAYERS_4_KEY };
    if (!hasMinPlayers4(apiMatch)) return { status: 409, error: `This MatchDay API has no "${MIN_PLAYERS_4_LABEL}" setting yet. Nothing was sent.`, field: MIN_PLAYERS_4_KEY };
    body[MIN_PLAYERS_4_KEY] = c.value;
  }
  if (FIELD_NUMBER_KEY in body) {
    const c = cleanFieldNumber(body[FIELD_NUMBER_KEY]);
    if (!c.ok) return { status: 400, error: c.error, field: FIELD_NUMBER_KEY };
    if (!hasFieldNumber(apiMatch)) return { status: 409, error: `This MatchDay API has no field number on a match yet. Nothing was sent.`, field: FIELD_NUMBER_KEY };
    body[FIELD_NUMBER_KEY] = c.value;
  }
  return null;
}

/** The 1.93 keys a match carries: only the ones the API returned. */
export function present193(m: Data): string[] {
  const out: string[] = [];
  if (hasNotTournament(m)) out.push(NOT_TOURNAMENT_KEY);
  if (hasFieldNumber(m)) out.push(FIELD_NUMBER_KEY);
  if (hasFeatured(m)) out.push(FEATURED_KEY);
  if (hasNewMatch(m)) out.push(NEW_MATCH_KEY);
  if (hasMinPlayers4(m)) out.push(MIN_PLAYERS_4_KEY);
  return out;
}

/** The 1.93 keys a copy takes from its source. Not Featured and not New match: staff pick each one, and the
 *  backend drops both from a copy too, so a copy starts with them off. */
export function copied193(m: Data): string[] {
  return present193(m).filter((k) => k !== FEATURED_KEY && k !== NEW_MATCH_KEY);
}
