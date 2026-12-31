import "server-only";

// The ONE derivation behind the partner dashboard. Both the public
// /partners/<slug> page AND the admin "view as the partner" preview call this, so
// the preview cannot show a different page from the real one. Returns fully
// aggregated render props (no raw rows / emails) — safe to serialise to the admin
// client over the preview API.

import { loadDiscountPrices } from "./matchDiscountServer";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { PartnerRevenueModelNext } from "./partnerStats";
import { computePartnerStats, partnerPaymentFor, fetchPartnerBySlug, fetchPartnerRows, fetchPartnerWeeklyPayments, fetchRentalOverrides, rentalParamsOf } from "./partnerStats";
import { buildRentalDashboard, type RentalDashboardProps } from "./partnerRentalDashboard";
import type { PeriodLedger } from "./partnerPayoutModel";
import { derivePartnerGrains } from "./partnerGrain";
import { dfull, dshort, todayYmd } from "./partnerDashboardView";
import type { PartnerV14Props } from "@/app/partners/[slug]/PartnerDashboardV14";
import type { PartnerMonthlyProps } from "@/app/partners/[slug]/PartnerMonthlyView";
import { buildSimpleDashboard, simpleLayoutApplies, type MatchMeta, type PartnerSimpleProps } from "./partnerSimpleDashboard";

const MONTH_FULL = ["January","February","March","April","May","June","July","August","September","October","November","December"];
/** The month BEFORE a change date, as YYYY-MM-01. STRING MATHS ONLY — the dates in this system are
 *  local wall clock, and a month boundary computed through new Date() lands on the wrong side. */
function prevMonthOf(ymd: string): string {
  const y = Number(ymd.slice(0, 4)), m = Number(ymd.slice(5, 7));
  return m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, "0")}-01`;
}

// Per-partner data-quality baseline (see the public page's history for why).
export const PARTNER_DATA_BASELINE: Record<string, string> = {
  "hattrick-yx4sur4t": "2026-03-31",
};

export type PartnerDashboardData =
  | { kind: "weekly"; weekly: PartnerV14Props }
  | { kind: "monthly"; monthly: PartnerMonthlyProps }
  | { kind: "rental"; rental: RentalDashboardProps }
  | { kind: "simple"; simple: PartnerSimpleProps };

export async function buildPartnerDashboardData(
  supabase: SupabaseClient,
  slug: string,
  now: Date = new Date(),
): Promise<PartnerDashboardData | null> {
  const partner = await fetchPartnerBySlug(supabase, slug);
  if (!partner) return null;

  const { rows, extra, venueName, matches: matchList, memberSpotRateCents } = await fetchPartnerRows(supabase, partner.venueId);

  // ── RENTAL_PLUS_PROFIT_SHARE branches out FIRST, before any of the flat-model derivation runs.
  // Not a flag threaded through computePartnerStats/periodOwed: this model shares no arithmetic
  // with them, and running their pipeline just to discard it is how a "special case" quietly
  // acquires the other model's rounding. The three existing partners never reach this branch.
  const rentalParams = rentalParamsOf(partner);
  if (rentalParams) {
    // THE PAYMENT LEDGER — partner_weekly_payments, the same table PAC Global's Paid chips read.
    // Monthly cadence stores the FIRST DAY of the calendar month in week_start_date, so the map is
    // keyed by YYYY-MM. Without this the status could only ever be derived from dates, which is
    // what shipped in eae5a6a and why Parmer could never show Paid.
    const paymentRows = await fetchPartnerWeeklyPayments(supabase, partner.id);
    const ledger = new Map<string, PeriodLedger>(
      paymentRows.map((r) => [
        String(r.week_start_date).slice(0, 7),
        {
          status: (r.status as "pending" | "paid" | "disputed") ?? "pending",
          paidAt: (r.paid_at as string | null) ?? null,
          /* CENTS, from a numeric(10,2) of dollars. Rounded once, here, at the boundary — the rest
           * of this model is integer cents and a float dollar has no business past this line. */
          paidAmountCents: r.paid_amount == null ? null : Math.round(Number(r.paid_amount) * 100),
        },
      ]),
    );
    /* THE CANCELLATION DECISIONS, READ FROM THE DATABASE ON EVERY RENDER. Whether a cancelled date
     * owes the rental is money, so it is a stored row with a reason and an actor on it, not
     * component state that a reload forgets. A missing table (the code deploys before 0162
     * applies) reads as no overrides, which charges nothing — the safe direction. */
    const rentalOverrides = await fetchRentalOverrides(supabase, partner.id);
    return {
      kind: "rental",
      rental: buildRentalDashboard(rows, rentalParams, {
        partnerName: partner.partnerName, venue: venueName, spotPriceCents: partner.spotPriceCents, ledger,
        payoutModel: partner.payoutModel, rentalOverrides,
      }),
    };
  }

  const records = await fetchPartnerWeeklyPayments(supabase, partner.id);
  const { data: venueRow } = await supabase.from("fin_venues").select("city, launch_date").eq("id", partner.venueId).maybeSingle();

  const baseline = PARTNER_DATA_BASELINE[slug] ?? null;
  const statsRows = baseline ? rows.filter((r) => r.match_start.slice(0, 10) >= baseline) : rows;
  const statsExtra = baseline ? extra.filter((e) => e.date >= baseline) : extra;

  let stats = computePartnerStats(statsRows, statsExtra);
  if (baseline && !baseline.endsWith("-01")) {
    const partialYm = baseline.slice(0, 7);
    stats = { ...stats, byMonth: stats.byMonth.filter((m) => m.ym !== partialYm) };
  }
  // Payment stays on the UNFILTERED rows (pre-system records + identical math).
  const payment = partnerPaymentFor(partner, { rows, extra, matches: matchList, memberSpotRateCents }, records, now);

  const grains = derivePartnerGrains(statsRows, statsExtra, payment, now);

  /* THE SIMPLE LAYOUT — chosen by partner_dashboards.layout (migration 0217), never by slug. Read on
   * its own so the shared partner loader is untouched; any error (a schema without the column)
   * reads as the standard page. Flat-percentage partners only: the simple page's deal sentence and
   * share column are a percentage. Every other partner falls through to the code below, unchanged. */
  {
    const { data: lay, error: layErr } = await supabase.from("partner_dashboards").select("layout").eq("id", partner.id).maybeSingle();
    if (!layErr && lay?.layout === "simple" && simpleLayoutApplies(partner)) {
      const { data: v } = await supabase.from("fin_venues").select("city").eq("id", partner.venueId).maybeSingle();
      // Each match's drop-in price and its LOCAL wall-clock start (start_date, sliced, never parsed),
      // for the match-by-match table. Supabase only; the ids are the rows' own matches.
      const ids = [...new Set(rows.map((r) => r.match_api_id).filter((x): x is number => x != null))];
      const { data: mm } = ids.length
        ? await supabase.from("mdapi_matches").select("api_id, start_date, start_date_utc, registration_price, is_cancelled").in("api_id", ids)
        : { data: [] as Record<string, unknown>[] };
      /* The discounted prices these matches have had, from change_log (matchDiscountServer.ts): a player who
       * paid one is Daily paid, not Promo, also after the discount is cleared. A failed read is logged and the
       * page is built on today's prices alone, as before discounts. */
      const past = await loadDiscountPrices(ids);
      if (past.error) console.warn(`[partner simple page] past discounted prices not read: ${past.error}`);
      const metas: MatchMeta[] = (mm ?? []).map((m) => ({
        apiId: Number(m.api_id), startWall: String(m.start_date ?? ""), startUtc: (m.start_date_utc as string | null) ?? null,
        priceCents: m.registration_price == null ? null : Number(m.registration_price), cancelled: m.is_cancelled === true,
        ...(past.byMatch.has(Number(m.api_id)) ? { pastPrices: past.byMatch.get(Number(m.api_id)) } : {}),
      }));
      return { kind: "simple", simple: buildSimpleDashboard(partner, (v?.city as string | null) ?? null, rows, payment, grains, now, metas) };
    }
  }
  const totalMatches = stats.weeks.reduce((s, w) => s + (w.voided ? 0 : w.matches), 0);
  const paid = payment.weeklyPayments.filter((w) => w.status === "paid").reduce((s, w) => s + Math.round(w.calculatedAmount ?? w.owedAmount), 0);
  const city = (venueRow?.city as string | null) ?? null;
  const launch = (venueRow?.launch_date as string | null) ?? stats.earliestMatchDate;
  const today = todayYmd(now);
  const baseSub =
    `${partner.partnerName}${city ? ` · ${city}` : ""}${launch ? ` · ${dfull(launch)} through ${dfull(today)}` : ""}` +
    ` · MatchDay staff spots excluded · revenue is the match price players actually paid`;

  if (partner.paymentCadence === "monthly") {
    const since = { spots: stats.totals.spots, registered: stats.totals.md, guests: stats.totals.guests, cancels: stats.totals.cancels, people: stats.totals.uniquePlayers, matches: totalMatches };
    const last8 = stats.weeks
      .filter((w): w is Extract<typeof w, { voided: false }> => !w.voided && w.matches > 0)
      .slice(-8)
      .map((w) => {
        const sun = new Date(`${w.wkMonday}T00:00:00Z`); sun.setUTCDate(sun.getUTCDate() + 6);
        return { label: `${dshort(w.wkMonday)} – ${dshort(sun.toISOString().slice(0, 10))}`, spots: w.totalPlayers, matches: w.matches, revenue: w.totalRev };
      });
    const running = grains.monthRows.find((m) => m.isOpen);
    const footnote =
      `Everything here covers ${venueName} only${launch ? `, from ${dfull(launch)} — the first match MatchDay ran at this venue —` : ""} through ${dfull(today)}, and counts ${totalMatches} matches. ` +
      `Spots filled is every seat paid for and held; MatchDay does not record check-in, so it is not attendance. Daily players and Guests are shown; the remainder of Spots filled is made up of other seat types. ` +
      `A private rental is a booking with no MatchDay match behind it — no players and no spots — so it adds to qualifying revenue but not to the match or spot counts. ` +
      `The opening period is a single settled payment with no match-level detail behind it, so it adds to the payment total but not to the counts.` +
      /* THE MEMBER-SPOT SENTENCE WAS HERE AND IS GONE. Ryan: "dont need the footnote". The
       * terms line above already says "with member spots counted", which is the durable statement
       * of what changed; a paragraph restating it was padding on a page that is already long. */
      (running ? ` ${running.label} is still running and is not paid until the month closes, so it adds to the counts but not to the payment total.` : "");
    /* THE TERMS LINE, DERIVED FROM THE MODEL — never from revenue_share_pct.
     *
     * This used to interpolate `partner.revenueSharePct`, which for Crossbar Rowlett reads 50 and
     * always has. Migration 0057 moved them to per_match_minus_manager and left that column alone
     * with the note "it is unused under the per-match model" — true of the arithmetic, false of
     * this line. The result: a page the partner can open described their deal as a 50% share since
     * May, while the payments were computed correctly as revenue minus manager pay. The Field Costs
     * page has said the right thing all along.
     *
     * BOTH ERAS, NEITHER IMPLIED TO BE THE OTHER. A dated change means the sentence has to describe
     * what governed the settled months AND what governs the next one, without the new terms reading
     * back over history. */
    const termsFor = (m: PartnerRevenueModelNext): string =>
      m === "per_match_fee"
        ? `$${((partner.perMatchFeeCents ?? 0) / 100).toFixed(0)} per match that goes ahead`
        : m === "per_match_minus_manager"
          ? "match revenue less match manager pay"
          /* THE SUCCESSOR HAS TO READ DIFFERENTLY FROM WHAT IT SUCCEEDS. Without this case it fell
           * through to the same sentence as flat_percentage and the terms line rendered "50% of
           * qualifying revenue through August 2026, then 50% of qualifying revenue from September
           * 2026" — a dated change described as no change at all. */
          : m === "flat_percentage_with_members"
            ? `${partner.revenueSharePct}% of qualifying revenue, with member spots counted`
            : `${partner.revenueSharePct}% of qualifying revenue`;
    const monthName = (ymd: string) =>
      `${MONTH_FULL[Number(ymd.slice(5, 7)) - 1]} ${ymd.slice(0, 4)}`;
    const terms = partner.revenueModelNext && partner.revenueModelFrom
      ? `${termsFor(partner.revenueModel)} through ${monthName(prevMonthOf(partner.revenueModelFrom))}, then ${termsFor(partner.revenueModelNext)} from ${monthName(partner.revenueModelFrom)}`
      : termsFor(partner.revenueModel);
    return { kind: "monthly", monthly: { partnerName: partner.partnerName, sub: `${baseSub} · paid monthly — ${terms}`, terms, since, months: grains.monthRows, last8, footnote } };
  }

  return {
    kind: "weekly",
    weekly: { partnerName: partner.partnerName, venue: venueName, city, sub: baseSub, grains, sinceLaunch: { matches: totalMatches, spots: stats.totals.spots, people: stats.totals.uniquePlayers, paid } },
  };
}
