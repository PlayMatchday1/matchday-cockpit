// THE MEMBERSHIP CANCEL RULE, ONE COPY. Pure: no Supabase, no network, safe in a client component. Used by
// the Player Chats bot (aiDraftModel re-exports it) and by the saved replies picker, which fills {dates}
// in a saved reply with today's real dates when staff pick it, so the two can't say different things.
//
// TIME MODEL: a cancel is an EVENT, so its day is the Central day (America/Chicago). The 1st and the 5th
// are CALENDAR days, built with Date.UTC and printed from UTC fields, so they never shift by a zone.

// THE MEMBERSHIP CANCEL RULE (Ryan, 2026-11-29, replacing the "25-day policy" wording and fixing the 5th).
// Members are billed on the 1st for the month ahead. Cancel on the 1st to the 5th: no more charges, plays
// until the end of that month. Cancel on the 6th or later: one last charge on the next 1st, plays until the
// end of that next month. The $1 intro and prorated joiners follow the same rule. A cancel is an event, so
// its day is the Central day the member pressed the button. Replies always name real dates ("cancel by
// Dec 5 to skip the Jan 1 charge"), never "the 5th" or "next month" alone: cancel_by and skips_charge_on
// are those dates for a member who hasn't cancelled.
export type CancelPolicy = {
  basis: "cancelled_on" | "if_cancelled_today"; charged_again: boolean; charge_date: string | null; last_day_to_play: string;
  /** Not cancelled yet: the last day a cancel avoids the charge on skips_charge_on. Null once cancelled. */
  cancel_by: string | null; skips_charge_on: string | null;
};
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const LAST_FREE_CANCEL_DAY = 5;
export function cancelPolicyFor(canceledAt: string | null | undefined, nowMs?: number): CancelPolicy | null {
  const at = canceledAt ? Date.parse(canceledAt) : nowMs;
  if (at == null || !Number.isFinite(at)) return null;
  const [y, m, d] = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(at).split("-").map(Number);
  const chargedAgain = d > LAST_FREE_CANCEL_DAY;
  // Date.UTC(y, month, 0) is the last day of the month before `month`, and month is 1-based here.
  const lastMonth = chargedAgain ? m + 1 : m;
  const last = new Date(Date.UTC(y, lastMonth, 0));
  const first = new Date(Date.UTC(y, m, 1));
  const label = (x: Date) => `${MONTH_NAMES[x.getUTCMonth()]} ${x.getUTCDate()}, ${x.getUTCFullYear()}`;
  // Not cancelled: within the 1st to the 5th, cancelling by this month's 5th skips next month's 1st;
  // from the 6th, next month's 1st is owed either way, so the date that matters is next month's 5th.
  const byMonth = chargedAgain ? m : m - 1; // 0-based month of the cancel_by date
  const cancelBy = canceledAt ? null : new Date(Date.UTC(y, byMonth, LAST_FREE_CANCEL_DAY));
  const skips = canceledAt ? null : new Date(Date.UTC(y, byMonth + 1, 1));
  return {
    basis: canceledAt ? "cancelled_on" : "if_cancelled_today", charged_again: chargedAgain, charge_date: chargedAgain ? label(first) : null, last_day_to_play: label(last),
    cancel_by: cancelBy ? label(cancelBy) : null, skips_charge_on: skips ? label(skips) : null,
  };
}

// RYAN'S WORDING (2026-11-29), for the saved reply and for the bot when it explains the policy. The
// {dates} line after it is always filled with real dates (datesLine).
export const MEMBERSHIP_POLICY_WORDS = [
  "Your membership renews on the 1st of each month.",
  "Cancel by the 5th and you won't be charged again. You can keep playing through the end of the current month.",
  "Cancel on the 6th or later and you'll be charged one last time on the 1st of next month. You can keep playing through the end of that month.",
] as const;

/** "For you right now:" in real dates, for a member who hasn't cancelled, as of `nowMs`. */
export function datesLine(nowMs: number): string {
  const p = cancelPolicyFor(null, nowMs);
  if (!p) return "";
  return p.charged_again
    ? `you'll be charged on ${p.charge_date} either way. Cancel by ${p.cancel_by} and that's your last charge, and you can keep playing through ${p.last_day_to_play}.`
    : `cancel by ${p.cancel_by} and you won't be charged again. You can keep playing through ${p.last_day_to_play}.`;
}

export const DATES_TOKEN = "{dates}";
/** A saved reply with {dates} in it, filled as of `nowMs`. Text without the token is returned as it is. */
export const fillSavedReply = (text: string, nowMs: number) => (text.includes(DATES_TOKEN) ? text.split(DATES_TOKEN).join(datesLine(nowMs)) : text);
