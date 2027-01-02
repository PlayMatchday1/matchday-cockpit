/* A SAVED REPLY FOR THE CHAT IT IS PICKED IN (Ryan, 2027-01-02). Pure.
 * A reply that carries the US membership rule or its {dates} is turned off for a player whose city is on another
 * Stripe account: no text comes back, so nothing can fill the box, and the picker shows why. */
import { isUsAccount } from "./cityAccount";
import { DATES_TOKEN, MEMBERSHIP_POLICY_WORDS, fillSavedReply } from "./membershipCancelRule";

export const REPLY_OFF_US = "These are the US membership dates. This player's city is on a different Stripe account, so they don't apply.";
export const REPLY_NOT_READ = "Could not check which city this player is billed in, so the US membership dates are off.";

const flat = (s: string) => s.replace(/\s+/g, " ").toLowerCase();
/** Does this reply state the US membership rule or today's dates from it? */
export const usMembershipReply = (body: string): boolean =>
  body.includes(DATES_TOKEN) || MEMBERSHIP_POLICY_WORDS.some((w) => flat(body).includes(flat(w)));

/** `account`: the chat's Stripe account; null when it could not be read. */
export function savedReplyFor<T extends { body_text: string | null }>(row: T, account: number | null, nowMs: number): T & { off_reason?: string } {
  if (!row.body_text) return row;
  if (usMembershipReply(row.body_text) && (account == null || !isUsAccount(account)))
    return { ...row, body_text: null, off_reason: account == null ? REPLY_NOT_READ : REPLY_OFF_US };
  return { ...row, body_text: fillSavedReply(row.body_text, nowMs) };
}
