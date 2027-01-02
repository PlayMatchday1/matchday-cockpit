/* THE SUBSCRIPTIONS SAFETY CHECK (Ryan, 2026-12-01). Runs before mdapi_subscriptions is written.
 *
 * WHY IT EXISTS. On 2026-06-01 the CANCELED dump returned ~142 real members tagged CANCELED and the
 * sync wrote them; a fifth of the base vanished. Since then a run that would drop the member base by
 * more than 20% is refused.
 *
 * WHY IT CHANGED. On 2026-12-01 the 93 members who cancelled before Nov 6 ended at Stripe's period end,
 * all at once (04:59:59 and 05:59:59 UTC). That is a real 21% drop, and the old check refused every run
 * from 06:02 UTC on, comparing each new read with a table it never allowed to change, so a re-run could
 * never clear it. The 15-minute pass was worse: it reads ACTIVE only and compared that with ACTIVE plus
 * PAST_DUE, so every renewal failure on the 1st counted as a loss.
 *
 * THE RULE NOW.
 *   Like with like. The full walk compares its member base (ACTIVE + PAST_DUE) with the table's; the
 *   15-minute pass, which reads ACTIVE only, compares ACTIVE with the table's ACTIVE.
 *   Expected ends come off first. A row the table holds in the base whose Stripe subscription has
 *   ended (mdapi_subscription_stripe_end: ended_at in the past) is expected to leave. For the
 *   15-minute pass, an ACTIVE row Stripe shows as past due or unpaid, or with an open or uncollectible
 *   membership invoice in the last 45 days, is expected to leave ACTIVE too.
 *   Only the unexplained drop is checked: the run is refused when the new count is under 80% of
 *   (previous minus expected). A drop nothing explains still blocks, exactly as before.
 *
 * A refused run's message starts with SYNC_BLOCKED_PREFIX, which is how the Members by City banner and
 * the push (lib/subsBlockedAlert.ts) recognise it. */
import type { SupabaseClient } from "@supabase/supabase-js";
import { CITY_ACCOUNT_SELECT, isUsRow, type CityAccountRow } from "./cityAccount";

export const SYNC_BLOCKED_PREFIX = "Blocked by safety check: ";
/** The old wording, still in the log for the 2026-12-01 runs. */
export const isBlockedMessage = (m: string | null | undefined): boolean =>
  !!m && (m.includes(SYNC_BLOCKED_PREFIX) || m.includes("ABORTED upsert"));

export const BREAKER_FLOOR = 0.8;
const PAST_DUE_STRIPE = new Set(["past_due", "unpaid"]);
const OPEN_INVOICE_DAYS = 45;

export type BreakerInput = {
  mode: "full" | "current";
  prev: number;          // the table's count, on the same basis as `next`
  next: number;          // this run's count
  endedExpected: number; // in the table's basis, Stripe has ended them
  pastDueExpected: number; // current pass only: ACTIVE rows Stripe shows as failing
};
export type BreakerVerdict = { blocked: boolean; expected: number; unexplained: number; message: string | null };

/** Pure. */
export function breakerVerdict(i: BreakerInput): BreakerVerdict {
  const explained = i.endedExpected + (i.mode === "current" ? i.pastDueExpected : 0);
  const expected = Math.max(0, i.prev - explained);
  const unexplained = Math.max(0, expected - i.next);
  const blocked = expected > 0 && i.next < expected * BREAKER_FLOOR;
  if (!blocked) return { blocked, expected, unexplained, message: null };
  const basis = i.mode === "current" ? "active members" : "members (active and past due)";
  const why = i.mode === "current"
    ? `Stripe explains ${explained} (${i.endedExpected} ended, ${i.pastDueExpected} past due)`
    : `Stripe explains ${explained} (${i.endedExpected} ended)`;
  const pct = Math.round((unexplained / expected) * 100);
  return {
    blocked, expected, unexplained,
    message: `${SYNC_BLOCKED_PREFIX}${basis} would drop ${i.prev} to ${i.next}; ${why}, leaving ${unexplained} unexplained ` +
      `(${pct}% of the ${expected} expected, over the 20% limit). Nothing was written.`,
  };
}

const chunks = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, k) => a.slice(k * n, k * n + n));

/** Reads what the check needs from the table and the two Stripe mirrors. Throws on any read error:
 *  a check that cannot see is not a check, and the run is refused rather than written blind. */
export async function loadBreakerInput(sb: SupabaseClient, mode: "full" | "current", next: number, nowMs = Date.now()): Promise<BreakerInput> {
  const basis = mode === "current" ? ["ACTIVE"] : ["ACTIVE", "PAST_DUE"];
  const held: { membership_id: number }[] = [];
  for (let off = 0; ; off += 1000) {
    const { data, error } = await sb.from("mdapi_subscriptions").select(`membership_id, city_identifier, ${CITY_ACCOUNT_SELECT}`).in("status", basis).order("membership_id").range(off, off + 999);
    if (error) throw new Error(`mdapi_subscriptions: safety check could not read the table, refusing to write blind: ${error.message}`);
    // US rows only, like the count it is compared with (lib/cityAccount).
    held.push(...((data ?? []) as unknown as ({ membership_id: number } & CityAccountRow)[]).filter(isUsRow));
    if ((data ?? []).length < 1000) break;
  }
  const ids = held.map((r) => Number(r.membership_id));
  const nowIso = new Date(nowMs).toISOString();
  const ended = new Set<number>(), failing = new Set<number>();
  for (const part of chunks(ids, 300)) {
    const { data, error } = await sb.from("mdapi_subscription_stripe_end").select("membership_id, stripe_status, stripe_ended_at").in("membership_id", part);
    if (error) throw new Error(`mdapi_subscriptions: safety check could not read Stripe end dates, refusing to write blind: ${error.message}`);
    for (const e of data ?? []) {
      const id = Number(e.membership_id);
      if (e.stripe_ended_at && String(e.stripe_ended_at) <= nowIso) ended.add(id);
      else if (PAST_DUE_STRIPE.has(String(e.stripe_status ?? ""))) failing.add(id);
    }
  }
  if (mode === "current") {
    const since = new Date(nowMs - OPEN_INVOICE_DAYS * 86_400_000).toISOString();
    const { data, error } = await sb.from("stripe_member_unpaid_invoices").select("md_membership_id")
      .in("status", ["open", "uncollectible"]).gte("created_at_utc", since).limit(5000);
    if (error) throw new Error(`mdapi_subscriptions: safety check could not read unpaid invoices, refusing to write blind: ${error.message}`);
    const heldSet = new Set(ids);
    for (const u of data ?? []) { const id = Number(u.md_membership_id); if (heldSet.has(id) && !ended.has(id)) failing.add(id); }
  }
  return { mode, prev: ids.length, next, endedExpected: ended.size, pastDueExpected: mode === "current" ? failing.size : 0 };
}
