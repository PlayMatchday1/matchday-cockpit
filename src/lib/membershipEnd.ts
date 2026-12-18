/* WHEN A MEMBERSHIP STOPS COVERING A MATCH (Ryan, 2026-12-17). PURE, no I/O.
 *
 * A member who cancels stays a member until the period they paid for ends. MatchDay's canceled_at is
 * the moment they PRESSED cancel, not the end: Gil Flores (membership 43420) pressed it at
 * 2026-11-27 20:09 UTC, 43 seconds after joining, and Stripe keeps him active until 2027-01-01. The
 * old window closed at canceled_at, so every membership reader (Finance, Match P&L, partner payouts,
 * Slate Review) counted his Dec 9 spot as a non-member's.
 *
 * THE END, first that applies:
 *   1. Stripe has ENDED the subscription                  -> stripe_ended_at
 *   2. Stripe has SCHEDULED the end                       -> stripe_cancel_at, or stripe_current_period_end
 *                                                            when stripe_cancel_at_period_end
 *      (the same order as membersPageModel.scheduledEnd, the Members page's "Ends" date)
 *   3. MatchDay still says ACTIVE                          -> no end yet. The API drops a membership at
 *                                                            Stripe's period end (facts doc, 2026-12-01),
 *                                                            so ACTIVE today means the paid period has
 *                                                            not run out.
 *   4. Otherwise                                           -> canceled_at, the only date there is (as before).
 * A Stripe row is trusted only when it was matched by the subscription's own metadata
 * (match_method "stripe_metadata"); an unmatched row carries no dates worth using.
 *
 * SQL HOLDS ONE MIRROR of this rule: membership_window_end() in migration 0287, which
 * fin_member_spots_by_venue_month reads. scripts/membership-floor-test.ts pins the pairing. */

/** The mdapi_subscriptions columns the rule reads. */
export type SubForEnd = { status: string | null; canceled_at: string | null };

/** The mdapi_subscription_stripe_end columns the rule reads (0261, 0272). */
export type StripeEndForEnd = {
  match_method: string | null;
  stripe_ended_at: string | null;
  stripe_cancel_at: string | null;
  stripe_cancel_at_period_end: boolean | null;
  stripe_current_period_end: string | null;
};

/** The columns to select from mdapi_subscription_stripe_end, and nothing else (0287 grants only these). */
export const STRIPE_END_COLUMNS =
  "membership_id, match_method, stripe_ended_at, stripe_cancel_at, stripe_cancel_at_period_end, stripe_current_period_end";

/** The instant the membership stops covering a match (ISO), or null while it still does. */
export function membershipEndIso(sub: SubForEnd, stripe?: StripeEndForEnd | null): string | null {
  if (stripe && stripe.match_method === "stripe_metadata") {
    if (stripe.stripe_ended_at) return stripe.stripe_ended_at;
    if (stripe.stripe_cancel_at) return stripe.stripe_cancel_at;
    if (stripe.stripe_cancel_at_period_end && stripe.stripe_current_period_end) return stripe.stripe_current_period_end;
  }
  if (String(sub.status ?? "").toUpperCase() === "ACTIVE") return null;
  return sub.canceled_at;
}
