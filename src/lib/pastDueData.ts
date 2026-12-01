import "server-only";
/* THE PAST-DUE READ. Server only: stripe_member_unpaid_invoices is service-role only (0262). The rule is
 * lib/pastDue.ts. Reads the rows the rule can use (open or uncollectible, created inside the window), a
 * few hundred at most, and keeps them 30 seconds like the Members list. Names `subscription_status`, which
 * 0278 added: the migration was applied before this shipped. */
import type { SupabaseClient } from "@supabase/supabase-js";
import { selectAll } from "./supabasePagination";
import { PAST_DUE_WINDOW_DAYS, pastDueByMembership, type PastDue, type UnpaidInvoice } from "./pastDue";

const COLS = "invoice_id,md_membership_id,status,billing_reason,attempt_count,next_payment_attempt_utc,last_failure_code,subscription_status,created_at_utc,amount_due_cents,synced_at" as const;
const CACHE_MS = 30_000;
let cached: { at: number; map: Map<number, PastDue>; syncedAt: string | null } | null = null;

export async function loadPastDue(sb: SupabaseClient, fresh = false): Promise<{ map: Map<number, PastDue>; syncedAt: string | null }> {
  if (!fresh && cached && Date.now() - cached.at < CACHE_MS) return cached;
  const now = Date.now();
  const since = new Date(now - PAST_DUE_WINDOW_DAYS * 86_400_000).toISOString();
  const rows = await selectAll<UnpaidInvoice & { invoice_id: string; synced_at?: string | null }>(() =>
    sb.from("stripe_member_unpaid_invoices").select(COLS)
      .in("status", ["open", "uncollectible"]).gte("created_at_utc", since).order("invoice_id"));
  let syncedAt: string | null = null;
  for (const r of rows) if (r.synced_at && (!syncedAt || r.synced_at > syncedAt)) syncedAt = r.synced_at;
  cached = { at: Date.now(), map: pastDueByMembership(rows, now), syncedAt };
  return cached;
}
