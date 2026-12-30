/* WHAT PLAYERS SEE IN THE APP'S LISTS, for one match (Ryan, 2026-12-29; Figma 23746:3966). No "use client", no
 * "server-only": the list routes narrow the backend's row with it and the board draws the pill from it.
 *
 * THE SOURCE IS THE ROW THE APP ITSELF IS SENT: `GET /matches` (the player list: Home tiles, Find Match, THIS WEEK),
 * whose rows carry `holdSummary` on a 1.93 match (backend hold-summary.ts: state, moreToPlay, spotsLeft, full,
 * tournament, waitlist) and `maxPlayerCount` with `_count.players` on every match. The ADMIN list the board pages
 * does not carry holdSummary. Nothing here is worked out from the board's own counts.
 *
 * THE WORDS FOLLOW THE APP'S OWN RULE, in its order (frontend-193 src/v193/home/slate.ts rowStatus and tilePill):
 * building to a tournament, then full, then "N more to play", then spots left. On a match with no holdSummary
 * (today's rules) the app has no state from the backend and subtracts `_count.players` from `maxPlayerCount`
 * itself (useHomeMatch.ts spotsLeftFrom); the same two numbers, from the same row, are subtracted here. */

export type AppHold = {
  state: "WAITING" | "MADE" | "FULL" | "TOURNAMENT_BUILDING" | "TOURNAMENT_ON";
  moreToPlay: number | null;
  spotsLeft: number | null;
  full: boolean;
  /** tournament.left: tournament spots still to take; null on a match that cannot become one. */
  tournamentLeft: number | null;
  waitlistOpen: boolean;
};
/** One row of the player list, cut to what the pill reads. `hold` null: no holdSummary on the row. */
export type AppRow = { hold: AppHold | null; maxPlayerCount: number | null; players: number | null };

const STATES = ["WAITING", "MADE", "FULL", "TOURNAMENT_BUILDING", "TOURNAMENT_ON"] as const;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" ? (v as Record<string, unknown>) : null);

/** holdSummary as sent, or null when the row has none (or a state this file does not know). */
export function pickAppHold(raw: unknown): AppHold | null {
  const h = obj(raw);
  if (!h || !(STATES as readonly unknown[]).includes(h.state)) return null;
  return {
    state: h.state as AppHold["state"], moreToPlay: num(h.moreToPlay), spotsLeft: num(h.spotsLeft), full: h.full === true,
    tournamentLeft: num(obj(h.tournament)?.left), waitlistOpen: obj(h.waitlist)?.open === true,
  };
}
/** A row of GET /matches: its id and what the pill reads. Null when it has no numeric id. */
export function pickAppRow(raw: unknown): { id: number; row: AppRow } | null {
  const r = obj(raw); const id = num(r?.id);
  if (!r || id == null) return null;
  return { id, row: { hold: pickAppHold(r.holdSummary), maxPlayerCount: num(r.maxPlayerCount), players: num(obj(r._count)?.players) } };
}

/** The pill: `hot` in the app's bright green, `rest` in ivory, the gold trophy between them when set. */
export type AppPill = { hot: string; rest: string; trophy: boolean };
const pill = (hot: string, rest = "", trophy = false): AppPill => ({ hot, rest, trophy });

/** What the pill says, or null: no row from the player list (a cancelled, started or unlisted match), or a row
 *  with nothing to say. */
export function appPill(row: AppRow | null | undefined): AppPill | null {
  if (!row) return null;
  const h = row.hold;
  if (!h) {
    // TODAY'S RULES: the app's own subtraction of the two numbers this row carries.
    if (row.maxPlayerCount == null || row.players == null) return null;
    const left = row.maxPlayerCount - row.players;
    return left <= 0 ? pill("FULL") : pill(String(left), left === 1 ? " SPOT LEFT" : " SPOTS LEFT");
  }
  if (h.state === "TOURNAMENT_BUILDING" && h.tournamentLeft != null) return pill("GAME ON", ` ${h.tournamentLeft} MORE`, true);
  if (h.state === "FULL") return h.full && h.waitlistOpen ? pill("FULL", " \u00b7 JOIN WAITLIST") : pill("FULL");
  if (h.state === "WAITING" && (h.moreToPlay ?? 0) > 0) return pill(String(h.moreToPlay), " MORE TO PLAY");
  const made = h.state === "MADE" || h.state === "TOURNAMENT_ON";
  if (h.spotsLeft == null) return made ? pill("GAME ON") : null;
  return made ? pill("GAME ON", ` \u00b7 ${h.spotsLeft} LEFT`) : pill(String(h.spotsLeft), h.spotsLeft === 1 ? " SPOT LEFT" : " SPOTS LEFT");
}

/* AFTER A SAVE ON A ROW, the players-needed reading that came back is newer than the list. It carries what
 * players see while the match WAITS (shown.moreToPlay) and nothing about spots left, so only that one number is
 * taken from it; every other state waits for the list the save reloads. Null: nothing to take. */
export function appRowAfterReading(row: AppRow | null | undefined, r: { waitingForMinimum: boolean; moreToPlay: number | null } | null | undefined): AppRow | null {
  if (!row?.hold || !r || !r.waitingForMinimum || r.moreToPlay == null || row.hold.state !== "WAITING") return null;
  return { ...row, hold: { ...row.hold, moreToPlay: r.moreToPlay } };
}
