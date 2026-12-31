/* SPOTS TO MAKE, NOW: the reading the backend gives for one match (GET admin/matches/:id/players-needed;
 * backend-193 docs/1.93-plan.md section 27, e9f14ba5, staging v993). No "use client", no "server-only":
 * the route narrows the answer with it and the screens read the same type.
 *
 * The Clubhouse works NONE of this out. Whether the match is waiting for its minimum, which step is in force,
 * the number in force and the fake players on the match are the server's, read as sent. */
import { FAKE_NEEDED_MARKS, type FakeNeededMark } from "./match193Fields";

export type PlayersNeeded = {
  /** The step in force (36, 24, 12, 6 or 3), or null further out than 36 hours. */
  markInForce: FakeNeededMark | null;
  /** "N more to play" as staff set it for now; null when the step in force is empty (no fake players). */
  neededNow: number | null;
  waitingForMinimum: boolean;
  minPlayers: number | null;
  realPlayers: number | null;
  fakePlayers: number | null;
  /** "N more to play" as players see it now (the server's shown.moreToPlay). Null once the match is made. */
  moreToPlay: number | null;
  /* SHOW NOW (Ryan, 2026-12-29; backend docs/1.93-show-now.md, 4b075a44). All read as sent. */
  /** Staff's setting. NULL: this API does not send it, so there is no Show now here at all. */
  showNow: boolean | null;
  /** The setting acts on the match now: players see it as made. waitingForMinimum is then FALSE. */
  showNowInForce: boolean;
  /** Why it cannot be turned on, in the backend's words; null when it can (read only with showNow not null). */
  showNowRefused: string | null;
  /** Players counted as in, as players see it (the server's shown.counted): real plus fake while shown now. */
  shownCounted: number | null;
  /** Real players still needed, whatever players are shown; null when nothing is waited for. */
  realMoreToPlay: number | null;
};

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The reading, or null when the answer is not one (no waitingForMinimum boolean). */
export function pickPlayersNeeded(raw: unknown): PlayersNeeded | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.waitingForMinimum !== "boolean") return null;
  const mark = num(r.markInForce);
  const shown = r.shown && typeof r.shown === "object" ? (r.shown as Record<string, unknown>) : null;
  return {
    markInForce: mark !== null && (FAKE_NEEDED_MARKS as readonly number[]).includes(mark) ? (mark as FakeNeededMark) : null,
    neededNow: num(r.neededNow),
    waitingForMinimum: r.waitingForMinimum,
    minPlayers: num(r.minPlayers), realPlayers: num(r.realPlayers), fakePlayers: num(r.fakePlayers),
    moreToPlay: num(shown?.moreToPlay),
    showNow: typeof r.showNow === "boolean" ? r.showNow : null,
    showNowInForce: r.showNowInForce === true,
    showNowRefused: typeof r.showNowRefused === "string" && r.showNowRefused.trim() ? r.showNowRefused : null,
    shownCounted: num(shown?.counted),
    realMoreToPlay: num(r.realMoreToPlay),
  };
}

/* ── ONE NUMBER, AND A SWITCH FOR WHAT PLAYERS SEE (Ryan, 2026-12-29; Figma 23745:3966) ────────
 * The Adjust row has ONE number box and a "Players see" switch with two positions, To play and Spots left.
 *   waiting for players, To play     the box is "To play now" and saves the spots to make number
 *   waiting, switched to Spots left  PUT admin/matches/:id/show-now { on: true }: players see GAME ON with spots
 *                                    left, the box is "Spots left now"; To play again sends { on: false }
 *   really made                      Spots left, and To play is locked: no endpoint takes a made match back
 * While the switch is on Spots left for a waiting match the backend answers waitingForMinimum FALSE (the Spots
 * to make ladder is not acting), so every question here is asked of the reading as a whole, never of
 * waitingForMinimum alone. Nothing is worked out that the server has not said. */
type SeeBits = Pick<PlayersNeeded, "waitingForMinimum" | "showNow" | "showNowInForce" | "showNowRefused"> & Partial<Pick<PlayersNeeded, "markInForce">>;
/** "sel": the position players are on. "tap": can be chosen. "locked": drawn greyed, does nothing, `why` says why. */
export type SegState = "sel" | "tap" | "locked";
export type PlayersSee = { toPlay: SegState; spotsLeft: SegState; why: string | null; /** Neither side of the switch can be tapped (noStepInForce). The To play number is not locked. */ frozen?: true };

/* NO STEP IN FORCE YET (Ryan, 2026-12-31). Further out than 36 hours a waiting match has no "spots to make" step
 * acting on it, and its roster is empty of fake players. Turning Spots left on and off again then leaves the roster
 * filled to the step's number (production 22359, 2026-12-31: 0 fake and 10 more to play before, 8 fake and 2 more
 * to play after, and nothing takes it back). So THE SWITCH is locked until a step is in force, and until the
 * backend's fix for turning it off is live (Ryan will say when; then this lock comes off).
 * "To play now" is NOT locked there (Ryan, 2026-12-31): saving it with no step in force takes effect at once, by
 * design. Neither is "Cancels below". */
export const noStepInForce = (p: SeeBits | null | undefined): boolean =>
  !!p && (p.waitingForMinimum || p.showNowInForce) && p.markInForce === null;

export const NO_SHOW_NOW_HERE = "This MatchDay API cannot show spots left before a match is made yet.";
export const MADE_IS_MADE = "This match is made. Taking a made match back to waiting is not available yet.";

/* TAKING A MADE MATCH BACK TO WAITING (Figma state 4). No backend endpoint does it yet, so this is false for every
 * match and To play is locked on a made one. When the endpoint is live: return what the reading says about THIS
 * match (it has to say so itself, see docs/matchday-api-facts.md "One number and a switch"), and playersSee,
 * the board's switch handler and the route need nothing else changed but the write behind the tap. */
export const canGoBackToWaiting = (_p: SeeBits): boolean => false;

/** The switch on this match, or null where there is none: no reading (a match on today's rules, or an API
 *  without 1.93). */
export function playersSee(p: SeeBits | null | undefined): PlayersSee | null {
  if (!p) return null;
  // Locked both ways, the position players are on still shown, and no reason given (Ryan: no explanatory text).
  if (noStepInForce(p)) return { toPlay: p.showNowInForce ? "locked" : "sel", spotsLeft: p.showNowInForce ? "sel" : "locked", why: null, frozen: true };
  if (p.showNowInForce) return { toPlay: "tap", spotsLeft: "sel", why: null };
  if (p.waitingForMinimum) {
    return p.showNow === null ? { toPlay: "sel", spotsLeft: "locked", why: NO_SHOW_NOW_HERE } : { toPlay: "sel", spotsLeft: "tap", why: null };
  }
  return canGoBackToWaiting(p) ? { toPlay: "tap", spotsLeft: "sel", why: null } : { toPlay: "locked", spotsLeft: "sel", why: MADE_IS_MADE };
}

/** Which number the one box holds: "toPlay" only while the match waits and players see "more to play". */
export const adjustNumber = (p: SeeBits | null | undefined): "toPlay" | "spotsLeft" =>
  p && p.waitingForMinimum && !p.showNowInForce ? "toPlay" : "spotsLeft";

/** The match is still really waiting for its minimum, whichever number players are shown. */
export const reallyWaiting = (p: SeeBits | null | undefined): boolean => !!p && (p.waitingForMinimum || p.showNowInForce);

/** The line under the row while a waiting match shows spots left. `at`: the auto-cancel clock ("3:45 PM"). */
export const gameOnLine = (at: string, min: number): string =>
  `Players see GAME ON. It still cancels at ${at || "its deadline"} if under ${min} real players.`;

/* A LOWER "CANCELS BELOW" THAT THE REAL PLAYERS ALREADY MEET makes a waiting match at once, and "Game on" goes
 * to its players. Asked before the save, from a reading taken for the save. Null: nothing to confirm. */
export function makesMatchNow(p: (SeeBits & Pick<PlayersNeeded, "realPlayers">) | null | undefined, newMin: number): { players: number; question: string } | null {
  if (!reallyWaiting(p) || p!.realPlayers == null || p!.realPlayers < newMin) return null;
  const n = p!.realPlayers;
  return { players: n, question: `This makes the match now and sends Game on to ${n} player${n === 1 ? "" : "s"}. It cannot be undone by raising the minimum again.` };
}

/* THE BACKEND'S REFUSALS, IN THIS SCREEN'S WORDS. Its own sentences say "Show now", a name no control here has.
 * By errorCode (a 403), or by the sentence the reading carried (showNowRefused: the message of the same three,
 * backend hold-rules.ts at 4b075a44). Anything else is shown as the backend worded it. */
export const SEE_REFUSALS: Record<string, string> = {
  SHOW_NOW_NOT_WITH_CARD_HOLDS: "This match's city uses card holds, so players cannot be shown spots left before it is made. That only works where players pay when they join.",
  SHOW_NOW_NOT_WAITING: "This match is not waiting for players any more, so it shows spots left already.",
  SHOW_NOW_NEEDS_193: "This match is not on the 1.93 rules, so players always see spots left.",
};
const SENTENCE_CODE: [RegExp, string][] = [
  [/uses card holds/i, "SHOW_NOW_NOT_WITH_CARD_HOLDS"],
  [/while a match waits for its minimum/i, "SHOW_NOW_NOT_WAITING"],
  [/on the 1\.93 rules/i, "SHOW_NOW_NEEDS_193"],
];
export function seeRefusal(code: string | null | undefined, message: string | null | undefined): string | null {
  const c = code && SEE_REFUSALS[code] ? code : SENTENCE_CODE.find(([re]) => re.test(message ?? ""))?.[1];
  return c ? SEE_REFUSALS[c] : (message ?? "").trim() || null;
}

export type ShowNowVerdict = { s: "landed" | "failed"; msg: string };
const spots = (n: number) => `${n} spot${n === 1 ? "" : "s"} left`;

/** The line after the switch is tapped, from the match read back. `capacity`: the match's total spots, for what
 *  players see. LANDED only when the read-back says what was asked for; anything else is NOT APPLIED with why. */
export function showNowVerdict(on: boolean, after: PlayersNeeded | null, capacity: number | null): ShowNowVerdict {
  if (!after || after.showNow === null) {
    return { s: "failed", msg: "NOT APPLIED: MatchDay answered, but the match could not be read back with what players see on it. Reload and check." };
  }
  const fk = after.fakePlayers == null ? "" : ` \u00b7 ${after.fakePlayers} fake`;
  const why = seeRefusal(null, after.showNowRefused);
  if (on) {
    if (!after.showNow) return { s: "failed", msg: `NOT APPLIED: ${why ?? "MatchDay answered, but players still see more to play."}` };
    if (!after.showNowInForce) return { s: "failed", msg: `NOT APPLIED: it is saved, but it is not acting on this match. ${why ?? SEE_REFUSALS.SHOW_NOW_NOT_WAITING}` };
    const left = capacity != null && after.shownCounted != null ? Math.max(0, capacity - after.shownCounted) : null;
    return { s: "landed", msg: `LANDED: players now see GAME ON, ${left == null ? "spots left" : spots(left)}${fk}` };
  }
  if (after.showNow || after.showNowInForce) return { s: "failed", msg: "NOT APPLIED: MatchDay answered, but players still see spots left." };
  if (!after.waitingForMinimum) return { s: "landed", msg: `LANDED: this match is not waiting for players any more, so players see spots left${fk}` };
  return { s: "landed", msg: `LANDED: players now see ${after.moreToPlay ?? "\u2013"} more to play${fk}` };
}

/* WHAT MATCHDAY STORED after a To play write (Ryan, 2026-12-31). The write sets the step in force and every later
 * one. Its answer's `neededNow` is the step in force, which is NOTHING when no step is in force yet, though the
 * steps were written; judged on `neededNow` alone such a write read as not applied when it had landed. So the
 * stored steps are read too (`ladder`, the five fakeNeeded values as sent). */
export type NeededStored = { neededNow: number | null; steps: (number | null)[] | null };
export function neededStored(raw: unknown): NeededStored {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const l = r.ladder && typeof r.ladder === "object" ? (r.ladder as Record<string, unknown>) : null;
  return { neededNow: num(r.neededNow), steps: l ? FAKE_NEEDED_MARKS.map((h) => num(l[`fakeNeeded${h}h`])) : null };
}
/** The write landed: the step in force is the number sent, or with none in force every step holds it. */
export function neededLanded(raw: unknown, needed: number): boolean {
  const s = neededStored(raw);
  if (s.neededNow != null) return s.neededNow === needed;
  return pickPlayersNeeded(raw)?.markInForce == null && !!s.steps && s.steps.length > 0 && s.steps.every((x) => x === needed);
}
/** What it stored, in words for the row's line: "3", or with no step in force "steps 3, 3, 3, 3, 3", or "nothing". */
export function storedWords(s: NeededStored | null | undefined): string {
  if (s?.neededNow != null) return String(s.neededNow);
  return s?.steps && s.steps.some((x) => x != null) ? `steps ${s.steps.map((x) => x ?? "none").join(", ")}` : "nothing";
}

/** The lowest value the "Spots to make now" stepper offers. The backend refuses 0. */
export const NEEDED_NOW_MIN = 1;
/** The highest: one short of nothing to make is the minimum itself less the real players already in. */
export function neededNowMax(p: Pick<PlayersNeeded, "minPlayers" | "realPlayers">): number {
  return Math.max(NEEDED_NOW_MIN, (p.minPlayers ?? 0) - (p.realPlayers ?? 0));
}

/* ── ONE CONTROL FOR THE STAFF APP (Ryan, 2026-12-26) ─────────────────────────────────────────
 * While a match waits for its minimum players see "N more to play", not "N spots left". The server says which one
 * applies (waitingForMinimum); nothing here works it out. */

/** What asking the backend came to. "none": not a hold-rules match, or an API without the route: spots left, as
 *  always. "unreadable": it should have answered and did not, which is never read as "not waiting". */
export type NeededRead =
  | { state: "none" }
  | { state: "reading"; reading: PlayersNeeded }
  | { state: "unreadable"; error: string };

export const STILL_FILLING = "This match is still filling. Update the staff app to change this number.";
export const NEEDED_UNREADABLE = "Could not check whether this match is still filling. Nothing was changed. Try again.";
export const NOT_FILLING = "This match is not waiting for its minimum, so it shows spots left. Nothing was changed.";

export type Refusal = { status: number; error: string };
export const isWaiting = (n: NeededRead): boolean => n.state === "reading" && n.reading.waitingForMinimum;

/** A "spots left" change: refused while the match waits, and when that cannot be read. */
export function spotsLeftRefusal(n: NeededRead): Refusal | null {
  if (n.state === "unreadable") return { status: 502, error: NEEDED_UNREADABLE };
  return isWaiting(n) ? { status: 409, error: STILL_FILLING } : null;
}

/** A "more to play" change. `newMin`: the "Cancels below" saved with it, which the limit then follows. */
export function moreToPlayRefusal(n: NeededRead, want: number, newMin: number | null = null): Refusal | null {
  if (n.state === "unreadable") return { status: 502, error: NEEDED_UNREADABLE };
  if (n.state === "none" || !n.reading.waitingForMinimum) return { status: 409, error: NOT_FILLING };
  const min = newMin ?? n.reading.minPlayers, real = n.reading.realPlayers;
  if (min == null || real == null) return { status: 502, error: NEEDED_UNREADABLE };
  if (min - real < NEEDED_NOW_MIN) {
    return { status: 400, error: `With Cancels below at ${min} and ${real} real players in, this match has its minimum. There is no more to play to set. Nothing was changed.` };
  }
  if (want < NEEDED_NOW_MIN || want > min - real) return { status: 400, error: `More to play must be between ${NEEDED_NOW_MIN} and ${min - real}.` };
  return null;
}

/** What the staff app is sent. Null: nothing to send, the screen is today's. */
export function appNeeded(n: NeededRead) {
  if (n.state === "none") return null;
  if (n.state === "unreadable") return { waitingForMinimum: null, error: "Could not read whether this match is still filling." };
  const r = n.reading, on = r.waitingForMinimum;
  return {
    waitingForMinimum: on,
    moreToPlay: on ? r.moreToPlay : null,
    lowest: on ? NEEDED_NOW_MIN : null, highest: on ? neededNowMax(r) : null,
    minPlayers: r.minPlayers, realPlayers: r.realPlayers, fakePlayers: r.fakePlayers,
    markInForce: r.markInForce, neededNow: r.neededNow,
  };
}

/* THE MATCH SHEET'S "PLAYERS SEE" SWITCH (Ryan, 2026-12-31; Figma 23793:62), decided here by the board's own
 * functions so the phone holds no copy of the rule: each segment's state with why one is locked, which number the
 * one stepper holds, and the "Cancels below" at or under which the match is made at once, with the question to
 * ask first. Sent beside the reading above, under its own key, so that reading stays exactly what the live app
 * was built on. Null: no reading, so no switch (a match on today's rules, or one that could not be read). */
export function appSee(n: NeededRead) {
  if (n.state !== "reading") return null;
  const r = n.reading;
  return { see: playersSee(r), number: adjustNumber(r), showNowInForce: r.showNowInForce, makes: appMakes(r) };
}
/** A "Cancels below" of `atOrBelow` or less makes this waiting match now. Null: nothing would (not waiting). */
export function appMakes(r: PlayersNeeded): { atOrBelow: number; question: string } | null {
  const ask = r.realPlayers == null ? null : makesMatchNow(r, r.realPlayers);
  return ask ? { atOrBelow: ask.players, question: ask.question } : null;
}
