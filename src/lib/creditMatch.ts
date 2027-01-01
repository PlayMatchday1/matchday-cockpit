// A BOT CREDIT IS FOR ONE MATCH (Ryan, 2026-12-31). Pure: no database, no API, no clock of its own.
//
// THE GAP THIS CLOSES. A credit used to be matched to a match BY PRICE. Two matches at the same price are one
// price, so a credit could pass because a different match was cancelled, and a credit filed as needs_credit
// could pass on a match the player was still booked in. A player could be credited for an upcoming match and
// keep the spot.
//
// THE RULE. Every credit names a match id. The checks read that match and no other:
//   - not started, and the player still has a spot in it: no credit. They cancel in the app first.
//   - a booking with more than one spot (the player plus guests or extra spots): a person.
//   - already credited for that match, by the app, staff or the bot: no second credit.
//   - the booking is re-read LIVE right before the write. Booked again, or a read that fails: no credit, a person.
// The bot never cancels or removes anyone. There is no such action.

/** One row on a match's roster, as GET /admin/matches/{id}/players gives it. A guest or an extra spot is a
 *  row of its own under the host's userId (docs/matchday-api-facts.md). */
export type RosterRow = { userId?: number | null; isCancelled?: boolean | null; paidStatus?: string | null; refunded?: boolean | null };

export type Booking = {
  /** Rows of this player's that hold a spot now: not cancelled, and not an unfinished checkout. */
  spots: number;
  /** Every settled row of theirs on the match, cancelled ones included. More than one: several spots. */
  rows: number;
  /** MatchDay marks a row refunded when it gave the money back itself. */
  refunded: boolean;
};

/** This player's booking on one match, from that match's roster rows. WAITING rows are checkouts that never
 *  settled (rosterRowCounts in gamedayModel.ts): they hold no spot and are not counted. */
export function bookingFor(rows: readonly RosterRow[], playerId: number): Booking {
  const mine = rows.filter((r) => Number(r.userId) === Number(playerId) && String(r.paidStatus ?? "").toUpperCase() !== "WAITING");
  return { spots: mine.filter((r) => r.isCancelled !== true).length, rows: mine.length, refunded: mine.some((r) => r.refunded === true) };
}

export const STILL_BOOKED = "The player still has a spot in that match, which hasn't started. No credit: they cancel their spot in the app first, then message back.";
export const SEVERAL_SPOTS = "That booking has more than one spot. A person handles it.";
export const ALREADY_CREDITED = "That match was already credited. One credit per match.";
export const BOOKING_UNREADABLE = "The player's booking couldn't be re-read just now, so no credit was given. A person checks it.";
export const CREDIT_NEEDS_MATCH = "This credit doesn't name a match. Regenerate the draft.";
export const NOT_ON_ROSTER = "The player has no booking on that match. A person checks it.";
export const PLAYED_NOT_CUT_SHORT = "The player kept their spot and the match isn't marked cut short. A person decides.";
export const CREDIT_SINCE = "A credit was added to this account by hand after that cancel or kickoff. A person checks it isn't for the same match.";

export type CreditWriteFacts = {
  matchId: number | null;
  /** The live roster read for that match. Null = the read failed. */
  booking: Booking | null;
  /** The match's true start instant. Null = unknown. */
  startUtc: string | null;
  /** Marked cut short on Gameday Ops. */
  cutShort: boolean;
  /** A landed (or possibly landed) credit for this match and player already exists. Null = couldn't be read. */
  creditedBefore: boolean | null;
  /** A credit was added to the account by hand after the player's cancel (or kickoff, for a match they played). Null = couldn't be read. */
  creditSinceCancel: boolean | null;
  now: number;
};

/** Why this credit must not be written right now, or null. Asked immediately before the write, by the bot's
 *  own send and by the staff button alike. */
export function creditWriteRefusal(f: CreditWriteFacts): string | null {
  if (f.matchId == null) return CREDIT_NEEDS_MATCH;
  if (!f.booking) return BOOKING_UNREADABLE;
  const start = f.startUtc ? Date.parse(f.startUtc) : NaN;
  if (!Number.isFinite(start)) return BOOKING_UNREADABLE;
  if (f.creditedBefore == null || f.creditSinceCancel == null) return BOOKING_UNREADABLE;
  if (f.creditedBefore || f.booking.refunded) return ALREADY_CREDITED;
  if (f.booking.rows === 0) return NOT_ON_ROSTER;
  if (f.booking.rows > 1) return SEVERAL_SPOTS;
  if (f.booking.spots > 0) {
    if (f.now < start) return STILL_BOOKED;
    if (!f.cutShort) return PLAYED_NOT_CUT_SHORT;
  }
  if (f.creditSinceCancel) return CREDIT_SINCE;
  return null;
}

/** A reply that promises a credit. Checked when the match is still booked: the bot tells them to cancel in the
 *  app and message back, and promises nothing. */
const CREDIT_PROMISE_RX = /\b(?:we|i)(?:'ll| will| can| could)\s+(?:then\s+)?(?:add|give|issue|apply|send|get you|put)\b[^.!?\n]{0,40}\bcredit|\byou(?:'ll| will)\s+(?:get|receive|have|see)\b[^.!?\n]{0,30}\bcredit|\bcredit (?:will|is going to) (?:be|go|show|appear)\b|\bwe(?:'ve| have) (?:added|credited|issued)\b/i;
export const promisesCredit = (reply: string) => CREDIT_PROMISE_RX.test(reply.replace(/[’‘]/g, "'"));
