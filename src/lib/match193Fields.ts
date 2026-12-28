/* THE 1.93 MATCH SETTINGS STAFF SET ON CREATE AND EDIT: "Not a tournament" and the field number
 * (Ryan, 2026-12-19), and "Featured on Home" (Ryan, 2026-12-20). No "use client", no "server-only": shared by both editors and both routes.
 *
 * WHAT THE BACKEND HAS (backend-193 feature/1.93-waitlists, NOT on the production API yet):
 *   notTournament  boolean, default false (create-match.dto.ts :125; docs/1.93-tournament-flag.md).
 *                  A match shows as a tournament when its tournament list is open or it is playing as
 *                  4 teams; on, it never does. Since backend 3629e424 (2026-12-24) it ALSO stops the
 *                  automatic bump to a tournament and keeps the tournament list from opening, on a
 *                  match on today's rules too (user-matches.service.ts:342, tournament-rules.ts:122).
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
/* SPOTS TO MAKE: THE FAKE LADDER WHILE A MATCH WAITS FOR ITS MINIMUM (Ryan, 2026-12-26; backend-193
 * docs/1.93-plan.md section 27, e9f14ba5, staging v993; NOT on the production API yet).
 * Five values per match at the spots-left ladder's own hours: fakeNeeded36h / 24h / 12h / 6h / 3h. Each is a
 * whole number of 1 or more, or null: null means no fake players while the match waits. The backend's default
 * is 2 at every step, on a create that leaves them out too. A 0 is stopped before saving (FAKE_NEEDED_ZERO);
 * any other refusal is MatchDay's, shown in its own words. A copy gets the default, not its source's values.
 * While the match waits, the job keeps "N more to play" at the value: fake players = minimum less real players
 * less the value (fakesToMake). Once the match is made this ladder stops and the spots-left ladder runs.
 * PRESENT OR ABSENT like every key here: a match only has the ladder when the API sent all five. */
export const FAKE_NEEDED_MARKS = [36, 24, 12, 6, 3] as const;
export type FakeNeededMark = (typeof FAKE_NEEDED_MARKS)[number];
export const fakeNeededKey = (h: number) => `fakeNeeded${h}h`;
export const FAKE_NEEDED_KEYS = ["fakeNeeded36h", "fakeNeeded24h", "fakeNeeded12h", "fakeNeeded6h", "fakeNeeded3h"] as const;
export const FAKE_NEEDED_DEFAULT = 2;
export const FAKE_NEEDED_LABEL = "Spots to make";
export const MATCH_193_KEYS = [NOT_TOURNAMENT_KEY, FIELD_NUMBER_KEY, FEATURED_KEY, NEW_MATCH_KEY, MIN_PLAYERS_4_KEY, ...FAKE_NEEDED_KEYS] as const;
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

/** The API has the Spots to make ladder for this match: all five keys, each a number or null. */
export function hasFakeNeeded(m: Data): boolean {
  return !!m && FAKE_NEEDED_KEYS.every((k) => k in m && (m[k] === null || typeof m[k] === "number"));
}

/** Whether staff see the Spots to make ladder on this match: only one on the 1.93 rules. Production sends the five
 *  keys on a match on today's rules too (21668 read 2 at every step with holdRules false, 2026-12-28), and a match on today's rules
 *  never waits for its minimum, so there the panel stays as it was. */
export function showsFakeNeeded(m: Data): boolean {
  return hasFakeNeeded(m) && m!.holdRules === true;
}

/** What a 0 in a Spots to make box is told, before anything is sent (Ryan, 2026-12-26). */
export const FAKE_NEEDED_ZERO = "Use 1 or more, or leave it empty for no fake players.";

/** A box holds a 0: stopped before saving, in the panel and again in the routes. */
export function fakeNeededZero(v: unknown): boolean {
  return v !== null && v !== undefined && v !== "" && Number(v) === 0;
}

/** A Spots to make value to send: a whole number of 1 or more, or null for an empty box. A 0 is refused here
 *  with FAKE_NEEDED_ZERO and never sent; any other refusal is MatchDay's, shown in its own words. */
export function cleanFakeNeeded(v: unknown): { ok: true; value: number | null } | { ok: false; error: string } {
  if (v === null || v === undefined || v === "") return { ok: true, value: null };
  if (fakeNeededZero(v)) return { ok: false, error: FAKE_NEEDED_ZERO };
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) return { ok: false, error: `${FAKE_NEEDED_LABEL} must be a whole number, or empty.` };
  return { ok: true, value: v };
}

/** Fake players a step would put on a waiting match: minimum less real players less the value, never below
 *  0. An empty value means none. */
export function fakesToMake(minPlayers: unknown, realPlayers: unknown, needed: unknown): number {
  if (needed === null || needed === undefined || needed === "") return 0;
  const n = Number(needed), min = Number(minPlayers) || 0, real = Number(realPlayers) || 0;
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, min - real - n);
}

/** Every step is on the backend's default (2). */
export function fakeNeededOnDefault(m: Data): boolean {
  return !!m && FAKE_NEEDED_KEYS.every((k) => m[k] === FAKE_NEEDED_DEFAULT);
}

/** The Spots to make values a COPY gets: the default, 2 at every step, NEVER the source's (Ryan, 2026-12-26).
 *  A hand change to "Spots to make now" also writes the later steps, so a source's values can be a last-minute
 *  change and a copy must not inherit it. Sent explicitly, as a copy's spots-left ladder is (copyMatch.ts).
 *  Nothing when the API has no such ladder. */
export function copiedFakeNeeded(src: Data): Record<string, number> {
  if (!hasFakeNeeded(src)) return {};
  return Object.fromEntries(FAKE_NEEDED_KEYS.map((k) => [k, FAKE_NEEDED_DEFAULT]));
}

/** The value to send: a whole number 1 to 200, or null for an empty box. */
export function cleanMinPlayers4(v: unknown): { ok: true; value: number | null } | { ok: false; error: string } {
  if (v === null || v === undefined || v === "") return { ok: true, value: null };
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MIN_PLAYERS_4_MAX) {
    return { ok: false, error: `${MIN_PLAYERS_4_LABEL} must be a whole number from 1 to ${MIN_PLAYERS_4_MAX}, or empty.` };
  }
  return { ok: true, value: v };
}

/** The line under the box: what the number means, or what empty means. A number makes a tournament only
 *  with auto bump on (tournament-rules.ts tournamentCapable), so with it off the line says so. */
export function minPlayers4Help(v: unknown, isAutoBump?: unknown): string {
  const c = cleanMinPlayers4(v);
  if (!c.ok) return c.error;
  if (c.value === null) return "Empty: this match can't become a tournament";
  return isAutoBump === false ? `Tournament at ${c.value} players, only with auto bump on: it is off` : `Becomes a tournament at ${c.value} players`;
}

/* AUTO BUMP, IN WORDS THAT HOLD ON BOTH RULE SETS (Ryan, 2026-12-26). On the 1.93 rules a match becomes a
 * tournament only with auto bump on AND Min players, 4 teams set (tournament-rules.ts tournamentCapable).
 * A match on today's rules still grows when it fills (backend user-matches.service.ts :351 to :354). */
export const AUTO_BUMP_HINT_193 = "On the 1.93 rules the match becomes a tournament only with this on and Min players, 4 teams set. On today's rules it grows when it fills.";
export const AUTO_BUMP_HINT_TODAY = "Grow the match to a tournament if it fills";

/** "Not a tournament" is offered only where a match could be one: 4 teams, or auto bump on. */
export function notTournamentShown(teamCount: number, isAutoBump: unknown): boolean {
  return teamCount >= 4 || isAutoBump === true;
}

export const NOT_TOURNAMENT_LABEL = "Not a tournament";
export const NOT_TOURNAMENT_HINT =
  "This match shows as a tournament when its tournament list is open or it is playing as 4 teams. On: always show it as a normal match. It also stops the automatic bump to a tournament and the tournament list, on today's matches too.";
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
  for (const k of FAKE_NEEDED_KEYS) {
    if (!(k in body)) continue;
    const c = cleanFakeNeeded(body[k]);
    if (!c.ok) return { status: 400, error: c.error, field: k };
    if (!hasFakeNeeded(apiMatch)) return { status: 409, error: `This MatchDay API has no "${FAKE_NEEDED_LABEL}" ladder yet. Nothing was sent.`, field: k };
    body[k] = c.value;
  }
  if (FIELD_NUMBER_KEY in body) {
    const c = cleanFieldNumber(body[FIELD_NUMBER_KEY]);
    if (!c.ok) return { status: 400, error: c.error, field: FIELD_NUMBER_KEY };
    if (!hasFieldNumber(apiMatch)) return { status: 409, error: `This MatchDay API has no field number on a match yet. Nothing was sent.`, field: FIELD_NUMBER_KEY };
    body[FIELD_NUMBER_KEY] = c.value;
  }
  return null;
}

/* MATCH NOTES (ownNotes; backend-193 create-match.dto.ts :195, common/notes/short-notes.ts): the match's own
 * short notes, at most 10 of at most 140 characters, blank ones dropped by the backend. The app shows the
 * field's notes first, then these. The Clubhouse has no control for them yet; a COPY carries the source's
 * (Ryan, 2026-12-24), on a create only, and only when the source has at least one. */
export const OWN_NOTES_KEY = "ownNotes" as const;
export const OWN_NOTES_LABEL = "Match notes";
export const NOTES_MAX = 10;
export const NOTE_MAX_LENGTH = 140;

/** The API has match notes for this match: a list (empty when there are none). */
export function hasOwnNotes(m: Data): boolean {
  return !!m && Array.isArray(m[OWN_NOTES_KEY]);
}

/** Notes as the backend stores them: each trimmed, blank ones dropped. Refused over its limits. */
export function cleanNotes(v: unknown, label: string = OWN_NOTES_LABEL): { ok: true; value: string[] } | { ok: false; error: string } {
  if (!Array.isArray(v) || v.some((n) => typeof n !== "string")) return { ok: false, error: `${label} must be a list of short notes` };
  const out = (v as string[]).map((n) => n.trim()).filter((n) => n !== "");
  if (out.length > NOTES_MAX) return { ok: false, error: `${label}: ${out.length} notes; the most is ${NOTES_MAX}.` };
  const long = out.find((n) => n.length > NOTE_MAX_LENGTH);
  if (long) return { ok: false, error: `${label}: a note is ${long.length} characters; the most is ${NOTE_MAX_LENGTH}.` };
  return { ok: true, value: out };
}

/** The source's match notes for a copy, or null when it has none (or the API has no notes). */
export function copiedOwnNotes(src: Data): string[] | null {
  if (!hasOwnNotes(src)) return null;
  const notes = (src![OWN_NOTES_KEY] as unknown[]).filter((n): n is string => typeof n === "string" && n.trim() !== "");
  return notes.length ? notes : null;
}

/* THE FULL EDITOR'S COPY, in two halves so the guard suite can run the whole path (Ryan, 2026-12-25).
 * The editor keeps the source read in two places: the editable values in `state`, and the read-only ones in
 * `meta`. Match notes are read-only there, so they must be IN meta or the copy has nothing to carry: meta was
 * once built from a list without ownNotes and the copy sent no notes. */
export const EDITOR_META_193_KEYS = ["holdRules", "holdState", "holds", "holdNames", "tournamentCheck", "cityTz", OWN_NOTES_KEY] as const;

/** The read-only 1.93 values the full editor keeps from a match read. PRESENT OR ABSENT: absent = not on this backend yet. */
export function editorMeta193(m: Data): Record<string, unknown> {
  if (!m) return {};
  return Object.fromEntries(EDITOR_META_193_KEYS.filter((k) => k in m).map((k) => [k, m[k]]));
}

/** What the full editor's copy adds to the create: every 1.93 value as the form shows it (Featured and New
 *  match included), plus the source's own match notes from meta. */
export function editorCopy193(state: Data, meta: Data): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of present193(state)) out[k] = state![k];
  // The Spots to make ladder is never the source's on a copy: the default at every step (copiedFakeNeeded).
  Object.assign(out, copiedFakeNeeded(state));
  const notes = copiedOwnNotes(meta);
  if (notes) out[OWN_NOTES_KEY] = notes;
  return out;
}

/** Checks and normalises ownNotes in a create body, in place; the same rules as check193Writes. */
export function checkOwnNotesWrite(body: Record<string, unknown>, apiMatch: Data): { status: number; error: string; field: string } | null {
  if (!(OWN_NOTES_KEY in body)) return null;
  const c = cleanNotes(body[OWN_NOTES_KEY]);
  if (!c.ok) return { status: 400, error: c.error, field: OWN_NOTES_KEY };
  if (!hasOwnNotes(apiMatch)) return { status: 409, error: `This MatchDay API has no match notes yet. Nothing was sent.`, field: OWN_NOTES_KEY };
  body[OWN_NOTES_KEY] = c.value;
  return null;
}

/* THE CREATE READ-BACK (Ryan, 2026-12-24). A created match existing does not prove these landed: each one
 * the create SENT is compared with what the new match reads back, and the ones that differ are named.
 * `sent` is the body after check193Writes and checkOwnNotesWrite, so a field number is already trimmed. */
const CREATE_193_LABELS: Record<string, string> = {
  [FEATURED_KEY]: FEATURED_LABEL, [NEW_MATCH_KEY]: NEW_MATCH_LABEL, [NOT_TOURNAMENT_KEY]: NOT_TOURNAMENT_LABEL,
  [FIELD_NUMBER_KEY]: FIELD_NUMBER_LABEL, [MIN_PLAYERS_4_KEY]: MIN_PLAYERS_4_LABEL, [OWN_NOTES_KEY]: OWN_NOTES_LABEL,
  ...Object.fromEntries(FAKE_NEEDED_MARKS.map((h) => [fakeNeededKey(h), `${FAKE_NEEDED_LABEL} ${h} H`])),
};
const same193 = (k: string, sent: unknown, read: unknown): boolean => {
  if (k === OWN_NOTES_KEY) return JSON.stringify(sent ?? []) === JSON.stringify(Array.isArray(read) ? read : []);
  if (k === FIELD_NUMBER_KEY) return sameFieldNumber(sent, read);
  return (sent ?? null) === (read ?? null);
};
/** A field number as stored: trimmed, and an empty box, null and a missing value are the same nothing. */
export function sameFieldNumber(a: unknown, b: unknown): boolean {
  const n = (v: unknown) => (typeof v === "string" ? v.trim() : v === null || v === undefined ? "" : String(v));
  return n(a) === n(b);
}
export function notLanded193(sent: Record<string, unknown>, created: Data): { key: string; label: string; sent: unknown; read: unknown }[] {
  const out: { key: string; label: string; sent: unknown; read: unknown }[] = [];
  for (const k of Object.keys(CREATE_193_LABELS)) {
    if (!(k in sent)) continue;
    const read = created ? created[k] : undefined;
    if (!same193(k, sent[k], read)) out.push({ key: k, label: CREATE_193_LABELS[k], sent: sent[k], read: read ?? null });
  }
  return out;
}
/** One sentence for a create that landed with some of these not as sent, or "" when all are. */
export function notLanded193Text(rows: { label: string }[] | null | undefined): string {
  if (!rows || !rows.length) return "";
  return ` NOT APPLIED on the new match: ${rows.map((r) => r.label).join(", ")}. Open it and set ${rows.length === 1 ? "it" : "them"} there.`;
}

/** The 1.93 keys a match carries: only the ones the API returned. */
export function present193(m: Data): string[] {
  const out: string[] = [];
  if (hasNotTournament(m)) out.push(NOT_TOURNAMENT_KEY);
  if (hasFieldNumber(m)) out.push(FIELD_NUMBER_KEY);
  if (hasFeatured(m)) out.push(FEATURED_KEY);
  if (hasNewMatch(m)) out.push(NEW_MATCH_KEY);
  if (hasMinPlayers4(m)) out.push(MIN_PLAYERS_4_KEY);
  if (hasFakeNeeded(m)) out.push(...FAKE_NEEDED_KEYS);
  return out;
}

/** The 1.93 keys a copy takes from its source WITHOUT anyone looking: Master Schedule's copy, and step two of
 *  the full editor's. Not Featured and not New match: staff pick each one. The full editor's copy form shows
 *  both switches and sends them as shown (present193, MatchEditor createMatch). */
export function copied193(m: Data): string[] {
  return present193(m).filter((k) => k !== FEATURED_KEY && k !== NEW_MATCH_KEY && !(FAKE_NEEDED_KEYS as readonly string[]).includes(k));
}
