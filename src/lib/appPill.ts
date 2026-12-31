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
  /** waitlist.count: players in the line of the FULL match waitlist (backend hold-summary.service.ts: entries of
   *  kind FULL, status WAITING, confirmed). Tournament spots are never in it. Null: the row did not send one. */
  waitlistCount: number | null;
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
    waitlistCount: num(obj(h.waitlist)?.count),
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

/* THE WAITLIST TAG under the pill (Ryan, 2026-12-30; Figma 23774:3969): "3 ON WAITLIST".
 *
 * THE NUMBER IS THE BACKEND'S OWN: holdSummary.waitlist.count on the same row of the player list the pill is drawn
 * from, so it costs no request. It is the regular waitlist only; the tournament list is a different kind of entry
 * and is what the pill's "N MORE" already says. Nothing is counted here.
 *
 * `open` (amber): people are in the line AND a plain join can take a spot (`full` false with spots left). That is a
 * waitlist that has not been moved in. A free spot kept for a waitlist turn leaves `full` true on the backend, so
 * a line that IS being moved in stays the plain tag.
 *
 * Null: nobody waiting, a match on today's rules (no holdSummary, so no count), or a count that was not sent. A
 * count that was not sent is never drawn as a zero: `waitlistCountMissing` is how the header says so. */
export type WaitlistTag = { count: number; words: string; open: boolean };
export function waitlistTag(row: AppRow | null | undefined): WaitlistTag | null {
  const h = row?.hold;
  if (!h || h.waitlistCount == null || h.waitlistCount <= 0) return null;
  return { count: h.waitlistCount, words: `${h.waitlistCount} ON WAITLIST`, open: !h.full && (h.spotsLeft ?? 0) > 0 };
}
/** How many of these rows carry a holdSummary with no waitlist count in it (a backend that does not send one). */
export function waitlistCountMissing(rows: (AppRow | null | undefined)[]): number {
  return rows.filter((r) => r?.hold != null && r.hold.waitlistCount == null).length;
}

/* THE STAFF APP'S GAMEDAY CARD (Ryan, 2026-12-30; Figma 23784:62). The phone draws the same pill and tag, and it
 * is sent the WORDS, worked out here by the functions above, so the app holds no copy of this rule that could
 * drift from the board. The tag is only where a pill is drawn, as on the board's row. */
export type AppCard = { pill: AppPill | null; waitlist: WaitlistTag | null };
export function appCard(row: AppRow | null | undefined): AppCard {
  const p = appPill(row);
  return { pill: p, waitlist: p ? waitlistTag(row) : null };
}
