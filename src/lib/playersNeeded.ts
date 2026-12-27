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
  };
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
