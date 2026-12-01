/* THE PAST-END-DATE GUARD (Ryan, 2026-12-01). One rule for the Members page and Members by City.
 *
 * WHY. On Dec 1 2026 the 85 members who cancelled before Nov 6 ended at Stripe's period end ("Ends Nov 30"),
 * but mdapi_subscriptions still said ACTIVE: every subscriptions run since 06:02 UTC was refused by the safety
 * check, and even a working sync only moves an ended membership at the nightly full walk. So the pages kept
 * them in Cancelling, in "paying this month" and in Members by City's totals.
 *
 * THE RULE. Cancelling = cancelled AND the end date is still ahead. Once a membership's end date has passed it
 * is Past, whatever the mirror says. The end date is Stripe's, from our own table mdapi_subscription_stripe_end:
 * stripe_ended_at, else the scheduled end (cancel_at, or current_period_end when cancel_at_period_end). A
 * renewing membership's current_period_end passing is NOT an end (it renews), so period end only counts when
 * Stripe was told to cancel at it. When the mirror disagrees the row is tagged "ended, sync pending". Without
 * a Stripe row the mirror stands: no end is invented.
 *
 * Pure except loadPastEnds, which reads the one table (service role) and nothing else. */
import type { SupabaseClient } from "@supabase/supabase-js";
import { selectAll } from "./supabasePagination";

export type EndFacts = {
  endedAt?: string | null;
  cancelAt?: string | null;
  cancelAtPeriodEnd?: boolean | null;
  currentPeriodEnd?: string | null;
};

/** The end Stripe gives, if it has passed by nowMs; else null. */
export function pastEndOf(s: EndFacts | undefined | null, nowMs: number): string | null {
  if (!s) return null;
  const end = s.endedAt ?? s.cancelAt ?? (s.cancelAtPeriodEnd ? s.currentPeriodEnd ?? null : null);
  if (!end) return null;
  const t = Date.parse(end);
  return Number.isFinite(t) && t <= nowMs ? end : null;
}

const up = (x: string | null | undefined) => (x ?? "").trim().toUpperCase();
/** The status a page uses once the guard has looked: CANCELED when the end has passed. */
export function endGuardedStatus(status: string, pastEnd: string | null): { status: string; endedPending: boolean } {
  if (!pastEnd) return { status, endedPending: false };
  return { status: "CANCELED", endedPending: up(status) !== "CANCELED" };
}

/** Every membership whose Stripe end has passed, with that end. One read of the whole table (~3k rows). */
export async function loadPastEnds(sb: SupabaseClient, nowMs = Date.now()): Promise<Map<number, string>> {
  type End = { membership_id: number; stripe_ended_at: string | null; stripe_cancel_at: string | null; stripe_cancel_at_period_end: boolean | null; stripe_current_period_end: string | null };
  const rows = await selectAll<End>(() => sb.from("mdapi_subscription_stripe_end")
    .select("membership_id,stripe_ended_at,stripe_cancel_at,stripe_cancel_at_period_end,stripe_current_period_end").order("membership_id"));
  const out = new Map<number, string>();
  for (const e of rows) {
    const end = pastEndOf({ endedAt: e.stripe_ended_at, cancelAt: e.stripe_cancel_at, cancelAtPeriodEnd: e.stripe_cancel_at_period_end, currentPeriodEnd: e.stripe_current_period_end }, nowMs);
    if (end) out.set(Number(e.membership_id), end);
  }
  return out;
}
