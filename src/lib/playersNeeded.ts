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
};

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The reading, or null when the answer is not one (no waitingForMinimum boolean). */
export function pickPlayersNeeded(raw: unknown): PlayersNeeded | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.waitingForMinimum !== "boolean") return null;
  const mark = num(r.markInForce);
  return {
    markInForce: mark !== null && (FAKE_NEEDED_MARKS as readonly number[]).includes(mark) ? (mark as FakeNeededMark) : null,
    neededNow: num(r.neededNow),
    waitingForMinimum: r.waitingForMinimum,
    minPlayers: num(r.minPlayers), realPlayers: num(r.realPlayers), fakePlayers: num(r.fakePlayers),
  };
}

/** The lowest value the "Spots to make now" stepper offers. The backend refuses 0. */
export const NEEDED_NOW_MIN = 1;
/** The highest: one short of nothing to make is the minimum itself less the real players already in. */
export function neededNowMax(p: Pick<PlayersNeeded, "minPlayers" | "realPlayers">): number {
  return Math.max(NEEDED_NOW_MIN, (p.minPlayers ?? 0) - (p.realPlayers ?? 0));
}
