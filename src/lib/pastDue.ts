/* PAST DUE, FROM STRIPE (Ryan, 2026-12-01). Pure: nothing here fetches (the read is pastDueData.ts).
 *
 * WHY THIS EXISTS. On Dec 1 2026 Stripe had 102 memberships past_due (Dec 1 renewals that failed) while
 * the Members page said Past due 0 and Members by City counted them as billing. `mdapi_subscriptions.status`
 * is a copy of MatchDay's status, read from MatchDay's list (lib/mdapiSubscriptionsSync), and it was frozen:
 * every run since 06:02 UTC aborted on the collapse breaker. Even unfrozen, the 15-minute pass reads ACTIVE
 * only, so a failed card would wait for the 10:40 UTC full walk. This rule reads Stripe instead, through our
 * own table stripe_member_unpaid_invoices (lib/stripePeopleSync syncUnpaidInvoices, every 15 minutes since
 * this change), so a failed renewal shows within about 15 minutes. It never writes mdapi_subscriptions.
 *
 * THE RULE, per membership, from its NEWEST unpaid RENEWAL invoice:
 *   - unpaid      the invoice is open or uncollectible (void owes nothing), it is not the signup invoice
 *                 (a failed first payment is an incomplete checkout, never a member), Stripe has attempted
 *                 it at least once, and it was created in the last PAST_DUE_WINDOW_DAYS (the sync's own open
 *                 window: an older open row is not refreshed, and 1,006 of them sit on long-ended memberships).
 *   - RETRYING        Stripe's subscription is past_due and a next attempt is scheduled.
 *   - RETRIES ENDED   Stripe's subscription is unpaid or canceled, or past_due with no attempt scheduled:
 *                     Stripe has stopped trying. November's failed renewals went this way (9 attempts, then
 *                     Stripe stopped) and showed nowhere. Shown, never dropped.
 *   - nothing         Stripe's subscription is active, trialing, incomplete or paused: Stripe is not
 *                     calling it unpaid, whatever invoice is still open.
 *   A row synced before 0278 has no subscription_status: an open invoice with a next attempt is RETRYING
 *   (that is what Stripe's dunning does on a past_due subscription), and nothing else is claimed.
 *
 * THE STATUS A PAGE USES (effectiveStatus): RETRYING is PAST_DUE. RETRIES ENDED is PAST_DUE while Stripe
 * still holds the subscription (unpaid, past_due), CANCELED once Stripe has cancelled it. Without Stripe
 * facts the mirror's status stands. A paid retry leaves the unpaid table (the sync moves it to
 * stripe_member_invoices), so the membership goes back to the mirror's status by itself. */

export const PAST_DUE_WINDOW_DAYS = 45;

/** The columns of stripe_member_unpaid_invoices this rule reads. */
export type UnpaidInvoice = {
  md_membership_id: number | null;
  status: string | null;                    // open | uncollectible | void
  billing_reason: string | null;
  attempt_count: number | null;
  next_payment_attempt_utc: string | null;
  last_failure_code: string | null;
  subscription_status: string | null;       // 0278; null on a row the sync has not re-read since
  created_at_utc: string;
  amount_due_cents: number | null;
};

export type PastDueState = "retrying" | "retries_ended";
export type PastDue = {
  state: PastDueState;
  stripeStatus: string | null;              // Stripe's subscription.status, when synced
  attempts: number | null;                  // Stripe's attempt_count on the invoice
  nextRetryAt: string | null;
  failedAt: string;                         // the invoice's created time (the renewal date)
  amountCents: number | null;               // amount due, tax included
  failureCode: string | null;               // Stripe's decline code, e.g. insufficient_funds
};

const DAY_MS = 86_400_000;

function pastDueOf(inv: UnpaidInvoice): PastDue | null {
  const sub = (inv.subscription_status ?? "").toLowerCase() || null;
  const retry = inv.next_payment_attempt_utc;
  let state: PastDueState | null;
  if (sub === null) state = inv.status === "open" && retry ? "retrying" : null;
  else if (sub === "past_due") state = retry ? "retrying" : "retries_ended";
  else if (sub === "unpaid" || sub === "canceled") state = "retries_ended";
  else state = null;
  if (!state) return null;
  return {
    state, stripeStatus: sub, attempts: inv.attempt_count, nextRetryAt: state === "retrying" ? retry : null,
    failedAt: inv.created_at_utc, amountCents: inv.amount_due_cents, failureCode: inv.last_failure_code,
  };
}

/** membership id → its past-due facts, from every unpaid invoice row (any order). */
export function pastDueByMembership(invoices: readonly UnpaidInvoice[], now: number): Map<number, PastDue> {
  const newest = new Map<number, UnpaidInvoice>();
  const since = now - PAST_DUE_WINDOW_DAYS * DAY_MS;
  for (const inv of invoices) {
    if (inv.md_membership_id == null) continue;
    if (inv.status !== "open" && inv.status !== "uncollectible") continue;
    if (inv.billing_reason === "subscription_create") continue;
    if (!((inv.attempt_count ?? 0) >= 1)) continue;
    const t = Date.parse(inv.created_at_utc);
    if (!(t >= since)) continue;
    const k = Number(inv.md_membership_id), cur = newest.get(k);
    if (!cur || inv.created_at_utc > cur.created_at_utc) newest.set(k, inv);
  }
  const out = new Map<number, PastDue>();
  for (const [k, inv] of newest) { const pd = pastDueOf(inv); if (pd) out.set(k, pd); }
  return out;
}

/** The status a page counts and filters by. `mirror` is mdapi_subscriptions.status. */
export function effectiveStatus(mirror: string | null | undefined, pd: PastDue | null | undefined): string {
  const m = (mirror ?? "").trim().toUpperCase();
  if (!pd) return m;
  if (pd.state === "retrying") return "PAST_DUE";
  return pd.stripeStatus === "canceled" ? "CANCELED" : "PAST_DUE";
}

/* STRIPE'S DECLINE CODES IN PLAIN WORDS, for a team phoning the member. The code stays beside it. An
 * unknown code is shown as itself rather than guessed at. */
const REASONS: Record<string, string> = {
  insufficient_funds: "Insufficient funds",
  transaction_not_allowed: "Card doesn't allow this charge",
  do_not_honor: "Bank declined",
  generic_decline: "Card declined",
  invalid_account: "Card account closed or invalid",
  try_again_later: "Bank asked to try later",
  revocation_of_authorization: "Member revoked the authorisation",
  incorrect_number: "Card number incorrect",
  restricted_card: "Card restricted",
  card_velocity_exceeded: "Card limit reached",
  expired_card: "Card expired",
  lost_card: "Card reported lost",
  stolen_card: "Card reported stolen",
  card_declined: "Card declined",
  authentication_required: "Bank wants the member to confirm",
  processing_error: "Processing error",
  incorrect_cvc: "CVC incorrect",
  pickup_card: "Bank declined",
  withdrawal_count_limit_exceeded: "Card limit reached",
};
export function failureReason(code: string | null | undefined): string {
  if (!code) return "No reason recorded";
  return REASONS[code] ?? code;
}

/** "Attempt 1 failed" / "3 attempts failed". */
export function attemptsLabel(n: number | null | undefined): string {
  if (n == null) return "Failed";
  return n === 1 ? "Attempt 1 failed" : `${n} attempts failed`;
}

/** What Stripe is doing about it, in words: shown on the Past due rows and in the panel. */
export function stripeLine(pd: PastDue): string {
  if (pd.state === "retrying") return "Stripe is retrying";
  if (pd.stripeStatus === "canceled") return "Retries ended · Stripe cancelled the membership";
  if (pd.stripeStatus === "unpaid") return "Retries ended · Stripe marked it unpaid";
  return "Retries ended · no retry scheduled";
}
