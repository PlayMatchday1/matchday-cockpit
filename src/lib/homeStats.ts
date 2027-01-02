// Operating snapshot for the Home hero. Real numbers only — every function
// returns null on error so the cell is omitted rather than guessed. Each metric
// labels its own window (Home has no month picker). Ran against prod before
// shipping; see the ship report for query text + output.

import { CITY_ACCOUNT_SELECT } from "./cityAccount";
import { supabase } from "@/lib/supabase";
import { RATES_FOR_SQL, type RollupRow } from "@/lib/revenueTxn";
import { pagedRpc } from "@/lib/pagedRpc";
import { countActiveMembers } from "@/lib/membershipStats";

const SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Current month + windows in America/Chicago (the app's business tz).
function centralParts(now = new Date()): { y: number; m0: number } {
  const s = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
  }).format(now); // YYYY-MM
  const [y, m] = s.split("-").map(Number);
  return { y, m0: m - 1 };
}
export function currentMonthLabel(now = new Date()): string {
  const { y, m0 } = centralParts(now);
  return `${SHORT[m0]} ${y}`; // "Jul 2026" — matches fin_revenue.month text
}
export type Snapshot = {
  revenueGross: number | null;
  monthlyPlayers: number | null;
  activeMembers: number | null;
  activeFields: number | null;
  /* Fields with matches this month that have no fin_venue_fields row. Reported, never folded into
   * the count and never dropped. */
  activeFieldsUnmapped: number | null;
  monthLabel: string;
};

/* THROWS ON A READ ERROR — it used to drop it. `data ?? []` turns a failed page into an empty
 * one, so a broken query returned a confident 0 and every caller here renders a 0 as a number
 * rather than as "we could not read". Each caller already has a null path for "unknown"; this
 * makes the error reach it. */
async function pageAll<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error?: { message?: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(from, from + 999);
    if (error) throw new Error(`read failed at offset ${from}: ${error.message ?? "unknown"}`);
    const rows = data ?? [];
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

// Revenue — FINANCE > REVENUE'S "GROSS COLLECTED" for the current Central month (Ryan, 2026-11-05):
// the same fin_txn_sums rows the Finance page sums, charges and Venmo, test and internal rows out,
// sales tax in, refunds and fees untouched. It read SUM(fin_revenue.gross) before, which was $561
// short in October 2026 on charges that ledger never imported ($94,369 against $94,930). Basis is
// still the payment date, month-to-date as charges land, in Central time like every Finance page.
async function fetchRevenueGross(now = new Date()): Promise<number | null> {
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(now);
  const from = `${ymd.slice(0, 7)}-01`;
  let data: RollupRow[];
  try { data = await pagedRpc<RollupRow>(supabase, "fin_txn_sums", {
    p_from: from, p_to: ymd, p_grain: "month", p_by_venue: false, p_venue_id: null, ...RATES_FOR_SQL,
  }); }
  catch { return null; }
  let cents = 0;
  for (const r of data) if (!r.excluded && (r.kind === "charge" || r.kind === "manual")) cents += r.gross_cents;
  return cents / 100;
}

// Active members — COUNT(mdapi_subscriptions WHERE status='ACTIVE' AND price>0).
// States counted active: ACTIVE only (paid: price>0). Point-in-time (now).
/* ACTIVE MEMBERS — paying, external, activated. THE SAME PREDICATE THE MEMBERSHIP PAGE USES,
 * imported rather than restated: countActiveMembers -> memberLikeFromSubscription + isActiveAsOf,
 * the same two functions members_monthly_snapshots.active_count is built from.
 *
 * IT USED TO BE `status='ACTIVE' AND price>0`, which read 391 against the Membership tile's 387.
 * The four were @playmatchday.com staff subscriptions at $66 — real rows, correctly excluded
 * there and not here. Two tiles, one label, two answers, and neither said which it meant.
 *
 * WHY THIS PAGES INSTEAD OF COUNTING. The old form was a HEAD count, one round trip and immune to
 * the 1,000-row cap. The predicate cannot be expressed in PostgREST without writing it a second
 * time — the internal-email rule, the cents conversion and the city map are all code — and a
 * second copy that can drift is exactly what produced the 4. So we fetch and fold.
 *
 * THE ONE SERVER-SIDE NARROWING IS PROVABLY FREE: isActiveAsOf returns false unless
 * status === "ACTIVE", so filtering to ACTIVE first cannot change the answer, only the row count
 * (455 instead of 2,680 — one page, not three). membership-parity-test.ts asserts that the
 * narrowed fold equals the unnarrowed one rather than leaving it as a claim.
 *
 * asOf is NOW, matching refreshMembershipSnapshots' own refDates[0]. */
async function fetchActiveMembers(): Promise<number | null> {
  const rows = await pageAll<{
    status: string | null; price: number | null; member_email: string | null;
    activation_date: string | null; canceled_at: string | null; city_identifier: string | null; city_account: string | null;
  }>((from, to) => supabase.from("mdapi_subscriptions")
    .select(`status,price,member_email,activation_date,canceled_at,city_identifier,${CITY_ACCOUNT_SELECT}`)
    .eq("status", "ACTIVE").order("membership_id").range(from, to)).catch(() => null);
  if (!rows) return null;
  return countActiveMembers(rows, new Date());
}

/* NO LOCAL WRAPPER AROUND countActiveMembers, deliberately. There was one for a moment, exported
 * so the parity suite could call "Home's fold" directly — but this module opens with
 * `import { supabase } from "@/lib/supabase"`, which is "use client" and constructs a Supabase
 * client at module scope from NEXT_PUBLIC_* env. A node suite importing it hangs. So the suite
 * asserts Home's side by READING THIS FILE (it must call countActiveMembers, and must not carry
 * the old .gt("price", 0) rule) and compares the shared predicate against the snapshot builder's
 * own fold, which is the pair that can actually drift apart. */

/* Monthly players and active fields are counted on the server (lib/homeUsCounts, US only). */
type UsCounts = { monthlyPlayers: number | null; activeFields: { mapped: number; unmapped: number } | null };
async function fetchUsCounts(): Promise<UsCounts> {
  const none: UsCounts = { monthlyPlayers: null, activeFields: null };
  try {
    const { data } = await supabase.auth.getSession();
    const r = await fetch("/api/home/us-counts", { headers: { Authorization: `Bearer ${data.session?.access_token ?? ""}` }, cache: "no-store" });
    return r.ok ? ((await r.json()) as UsCounts) : none;
  } catch { return none; }
}

export async function fetchSnapshot(): Promise<Snapshot> {
  const [revenueGross, { monthlyPlayers, activeFields }, activeMembers] = await Promise.all([
    fetchRevenueGross(),
    fetchUsCounts(),
    fetchActiveMembers(),
  ]);
  return {
    revenueGross, monthlyPlayers, activeMembers,
    activeFields: activeFields?.mapped ?? null,
    activeFieldsUnmapped: activeFields?.unmapped ?? null,
    monthLabel: currentMonthLabel(),
  };
}
