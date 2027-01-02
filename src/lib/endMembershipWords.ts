/* WHAT STAFF READ WHEN THEY END A MEMBERSHIP (Ryan, 2027-01-02). Pure, no imports.
 * Since MatchDay v466 the backend ends nothing when Stripe refuses: 409 MEMBERSHIP_NOT_ENDED, the member stays active
 * (docs/poland/CLUBHOUSE.md in the backend). Ending also cancels the unpaid invoice of a past-due member. */

/** The refusal inside a rejected write's body, read from its error code. The body may be cut short, so no JSON.parse. */
export const isStripeRefusal = (status: number, body: string): boolean => status === 409 && /"errorCode"\s*:\s*"MEMBERSHIP_NOT_ENDED"/.test(body);

export const STRIPE_REFUSED_END =
  "Not ended: Stripe refused, so nothing was changed. This player is still a member and can still be charged. Try again in a few minutes. If it refuses again, tell Ryan.";

export const PAST_DUE_END = "This member is past due. Ending now cancels their unpaid invoice, so collect it first if you want the money.";
/** Where the screen does not know whether they are past due. */
export const IF_PAST_DUE_END = "If they are past due, ending cancels their unpaid invoice, so collect it first if you want the money.";
