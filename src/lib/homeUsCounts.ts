/* HOME'S FIGURES. Players and fields are US only (lib/usScope; Ryan, 2027-01-02). Read on the server by
 * /api/home/us-counts: the US rule needs each player's own city, and since 2027-01-02 a Home viewer has no right to read
 * the transactions or subscriptions behind revenue and members. Moved whole from homeStats.ts. */
import type { SupabaseClient } from "@supabase/supabase-js";
import { CITY_ACCOUNT_SELECT, isUsRow, MATCH_ACCOUNT_SELECT, type CityAccountRow } from "./cityAccount";
import { countActiveMembers } from "./membershipStats";
import { pagedRpc } from "./pagedRpc";
import { RATES_FOR_SQL, type RollupRow } from "./revenueTxn";
import { offUsPlayers } from "./usScope";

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
function monthStartISO(now = new Date()): string {
  const { y, m0 } = centralParts(now);
  return `${y}-${String(m0 + 1).padStart(2, "0")}-01T00:00:00`;
}
/* THE OTHER END OF THE MONTH, EXPLICIT. start_date is a TIMESTAMP; bounding it with a bare
 * "2026-08-28" drops every match after midnight on the final day — that is the exact off-by-one
 * mdapiMatchesRead carried, where the label named a day the arithmetic excluded. */
function todayEndISO(now = new Date()): string {
  const { y, m0 } = centralParts(now);
  const d = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", day: "2-digit" }).format(now);
  return `${y}-${String(m0 + 1).padStart(2, "0")}-${d}T23:59:59.999`;
}

/* THROWS ON A READ ERROR — it used to drop it. `data ?? []` turns a failed page into an empty
 * one, so a broken query returned a confident 0 and every caller here renders a 0 as a number
 * rather than as "we could not read". Each caller already has a null path for "unknown"; this
 * makes the error reach it. */
export async function pageAll<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error?: { message?: string } | null }>): Promise<T[]> {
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

/* ACTIVE FIELDS — distinct MAPPED field ids with a match this calendar month.
 *
 * IT USED TO BE A ROLLING 30 DAYS while sitting under a header reading "Aug 2026 · month to date",
 * beside three tiles that are all month-to-date. One tile answering a different question than its
 * own header is the kind of thing nobody notices and everybody half-remembers wrong.
 *
 * FOUR DECISIONS, all deliberate:
 *   · CALENDAR MONTH, 1st to today — the same window as its neighbours.
 *   · ANY non-cancelled match, SCHEDULED OR RAN. This is "fields we are using", not "fields we
 *     billed", so tonight's fixture counts.
 *   · DISTINCT MAPPED FIELD IDS, not venues. Soccer Central's 102 / 199 / 1354 are three pitches
 *     under one venue and count as three — the presentation merge on Slate Review is a display
 *     rule for that page and has no business in a network count.
 *   · EXPLICIT T00:00:00 / T23:59:59.999 BOUNDS. See todayEndISO.
 *
 * UNMAPPED FIELDS ARE COUNTED SEPARATELY, NEVER SILENTLY DROPPED. A field with matches and no
 * fin_venue_fields row is a data gap, and quietly excluding one is how 40 Soccer Central matches
 * stayed invisible for months. The tile shows the mapped count and its tooltip names the gap.
 *
 * PAGED. The old query read one un-paged page: 992 rows this month, eight short of the 1000-row cap
 * silently truncating it. It has not bitten yet; it is one busy month from doing so. */
export async function fetchActiveFields(supabase: SupabaseClient): Promise<{ mapped: number; unmapped: number } | null> {
  try {
    const [rows, links] = await Promise.all([
      pageAll<CityAccountRow & { field_id: number | null }>((from, to) =>
        supabase
          .from("mdapi_matches")
          .select(`field_id, city_identifier, ${MATCH_ACCOUNT_SELECT}`)
          .eq("is_cancelled", false)
          .is("deleted_at", null)
          .gte("start_date", monthStartISO())
          .lte("start_date", todayEndISO())
          .order("api_id")   // paged: a unique sort, or a page break can skip one row and repeat another
          .range(from, to),
      ),
      pageAll<{ mdapi_field_id: number | null }>((from, to) =>
        supabase.from("fin_venue_fields").select("mdapi_field_id").order("mdapi_field_id").range(from, to),
      ),
    ]);
    const linked = new Set<number>();
    for (const r of links) if (r.mdapi_field_id != null) linked.add(Number(r.mdapi_field_id));
    const mapped = new Set<number>();
    const unmapped = new Set<number>();
    for (const r of rows) {
      if (r.field_id == null || !isUsRow(r)) continue;
      const f = Number(r.field_id);
      (linked.has(f) ? mapped : unmapped).add(f);
    }
    return { mapped: mapped.size, unmapped: unmapped.size };
  } catch {
    return null;
  }
}

// Monthly players — COUNT(DISTINCT real player) who participated in a
// non-cancelled match this month. user_is_fake_player=false is NON-NEGOTIABLE
// (fake users carry total_amount and would inflate the count ~1/7). Month-to-
// date. Two-step (this-month match ids → their player rows) because PostgREST
// can't distinct-count across the embed.
// MONTH TO DATE MEANS UP TO TODAY (Ryan, 2026-11-16): matches later this month were counted too,
// so the tile included players who had only booked. @matchday.com accounts are fake players and
// are left out by email as well as by flag. The match ids are paged (a busy month passes 1,000).
export async function fetchMonthlyPlayers(supabase: SupabaseClient): Promise<number | null> {
  const start = monthStartISO();
  let ids: number[], elsewhere: string[];
  try {
    const month = await pageAll<CityAccountRow & { api_id: number }>((from, to) =>
      supabase
        .from("mdapi_matches")
        .select(`api_id, city_identifier, ${MATCH_ACCOUNT_SELECT}`)
        .eq("is_cancelled", false)
        .gte("start_date", start)
        .lte("start_date", todayEndISO())
        .order("api_id")
        .range(from, to),
    );
    ids = month.filter(isUsRow).map((r) => r.api_id);
    elsewhere = month.filter((r) => !isUsRow(r)).map((r) => r.city_identifier ?? "WAW");
  } catch {
    return null;
  }
  if (ids.length === 0) return 0;
  try {
    const offUs = await offUsPlayers(supabase, elsewhere);
    const rows = await pageAll<{ user_id: number | null }>((from, to) =>
      supabase
        .from("mdapi_match_players")
        .select("user_id")
        .eq("user_is_fake_player", false)
        .eq("is_cancelled", false)
        .or("user_email.is.null,user_email.not.ilike.*@matchday.com")
        .in("match_api_id", ids)
        .order("api_id")
        .range(from, to),
    );
    const s = new Set<number>();
    for (const r of rows) if (r.user_id != null && !offUs.has(r.user_id)) s.add(r.user_id);
    return s.size;
  } catch {
    return null;
  }
}

// Revenue — FINANCE > REVENUE'S "GROSS COLLECTED" for the current Central month (Ryan, 2026-11-05):
// the same fin_txn_sums rows the Finance page sums, charges and Venmo, test and internal rows out,
// sales tax in, refunds and fees untouched. It read SUM(fin_revenue.gross) before, which was $561
// short in October 2026 on charges that ledger never imported ($94,369 against $94,930). Basis is
// still the payment date, month-to-date as charges land, in Central time like every Finance page.
export async function fetchRevenueGross(supabase: SupabaseClient, now = new Date()): Promise<number | null> {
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
export async function fetchActiveMembers(supabase: SupabaseClient): Promise<number | null> {
  const rows = await pageAll<{
    status: string | null; price: number | null; member_email: string | null;
    activation_date: string | null; canceled_at: string | null; city_identifier: string | null; city_account: string | null;
  }>((from, to) => supabase.from("mdapi_subscriptions")
    .select(`status,price,member_email,activation_date,canceled_at,city_identifier,${CITY_ACCOUNT_SELECT}`)
    .eq("status", "ACTIVE").order("membership_id").range(from, to)).catch(() => null);
  if (!rows) return null;
  return countActiveMembers(rows, new Date());
}
