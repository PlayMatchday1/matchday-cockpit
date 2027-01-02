// Partner dashboard stats. Server-side fetch (anon key) + pure compute.
// Mirrors the legacy CSV-driven static HTML's bucket logic exactly so
// numbers reconcile between the old export-to-HTML flow and the live
// partner page.

import { NORMAL_PRICE_SELECT, usualPriceCents } from "./matchDiscount";
import { includedLinks } from "./venueLinkFilter";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { isRentalModel, type PayoutModel, type RentalProfitShareParams } from "./partnerPayoutModel";
import {
  fetchLegacyMatchRegistrations,
  loadMembershipWindowsByUserId,
} from "./mdapiMatchesRead";
import { isFakePlayerEmail } from "./mdapiFakePlayer";
/* THE DASHBOARD'S OWN RENTAL COMPUTATION, imported rather than reimplemented. Two implementations
 * of a payout is what made Field Costs and the partner page disagree by $191 on PARMER; a third
 * would produce the next disagreement. */
import { buildRentalDashboard } from "./partnerRentalDashboard";

export type PartnerRegRow = {
  user_id: string;
  email: string | null;
  field: string;
  match_start: string;
  match_canceled: boolean;
  player_canceled_at: string | null;
  payment_type: string | null;
  promocode: string | null;
  match_price_paid: number | null;
  user_type: string | null;
  // Stable per-match identity + capacity, sourced from mdapi_matches.
  // Used only by the per-match-minus-manager revenue model (to group
  // rows into distinct matches and decide the $20/$30 manager rate via
  // the ≥25 tournament threshold). Optional so the legacy/finance call
  // sites that build PartnerRegRow by hand don't all need to populate
  // them; the per-match calc treats a missing capacity as base-rate.
  match_api_id?: number;
  max_player_count?: number | null;
  // Roster-row state, so the count can go through rosterRowCounts() rather than being re-derived.
  paid_status?: string | null;
  refunded?: boolean;
  // The match's TRUE end instant, for deciding whether it has been played.
  match_end_utc?: string | null;
};

// Manual revenue rows from fin_revenue (Venmo / Stripe / Manual entries
// — anything that isn't a PROJECTION bootstrap estimate). Used to add
// non-match revenue (private rentals, etc.) to weekly + monthly totals.
export type PartnerExtraRevRow = {
  date: string; // YYYY-MM-DD
  type: string;
  gross: number;
  source: string;
  notes: string | null;
};

export type PartnerWeekStat =
  | {
      wkMonday: string;
      label: string;
      voided: true;
      noData?: boolean;
    }
  | {
      wkMonday: string;
      label: string;
      voided: false;
      totalPlayers: number;
      mdPlayers: number;
      guests: number;
      newP: number;
      retP: number;
      dp: number;
      mem: number;
      promo: number;
      promoCodes: string[];
      matches: number;
      totalRev: number;
      cancelRev: number;
      cancelCount: number;
      // DPP-only revenue + spot count, used for the avg-price-per-DPP
      // line. Excludes members, promo, and the non-match revenue
      // contributed by `extraRev`.
      dpRev: number;
      dpSpots: number;
      // Non-match revenue (fin_revenue rows) bucketed into this week,
      // broken out per type so the UI can render one line item each
      // (e.g., "Private Rental $100"). Sorted by amount desc. Empty
      // when the week has no extras. Sum equals `extraRev`.
      extras: Array<{ type: string; amount: number }>;
      // Sum of `extras`. Counted in totalRev but NOT in dpRev.
      extraRev: number;
      isLatest: boolean;
    };

export type PartnerMonthStat = {
  ym: string; // YYYY-MM
  label: string; // e.g. "April 2026"
  matches: number;
  revenue: number;
};

export type PartnerStats = {
  totals: {
    spots: number;
    md: number;
    guests: number;
    cancels: number;
    rev: number;
    // Distinct user_ids across non-staff, non-match-canceled,
    // non-player-canceled rows. Counts people, not registrations
    // (so always ≤ md). Guests don't have user_ids in mdapi rows,
    // so they're not counted here.
    uniquePlayers: number;
  };
  weeks: PartnerWeekStat[];
  byMonth: PartnerMonthStat[];
  lastMatchDate: string | null;
  earliestMatchDate: string | null;
};

// Display-only label translation for partner-facing UI. The canonical
// type column stays "Private Rental" everywhere — in the database,
// fin_revenue importer, admin pages, and internal stats. Partners
// just see the renamed copy ("Morning Match" reads better than
// "Private Rental" for the Saturday-morning Hattrick rentals).
//
// New mappings should live here so every partner-facing surface picks
// them up uniformly. Internal admin pages do NOT call this helper.
export function partnerLabelForType(type: string): string {
  if (type === "Private Rental") return "Morning Match";
  return type;
}

export function makeAnonServerClient(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim();
  if (!url || !key) {
    throw new Error("Supabase env vars missing");
  }
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

// Full partner_dashboards configuration, returned by fetchPartnerBySlug.
// All payment fields are optional — only revenueSharePct has a default
// (50%). paymentStartDate=null means the payment-tracking feature is
// off for this partner; UI hides the Weekly Payments section entirely.
export type PartnerPaymentCadence = "weekly" | "monthly";

// How a partner's payment owed is derived from match data:
//   flat_percentage         → owed = qualifyingRevenue × revenueSharePct/100.
//                             The original (and default) model. Hattrick,
//                             PAC Global.
//   per_match_minus_manager → for each match in the period, partner gets
//                             max(0, matchRevenue − managerPay); summed across
//                             the period. managerPay = managerPayBase, or
//                             managerPayHigh when the match's player count
//                             exceeds managerPayThreshold. Crossbar Rowlett.
export type PartnerRevenueModel = "flat_percentage" | "per_match_minus_manager";

/* THE SUCCESSOR MODEL. A partner's terms can change on a date, and only forward: `revenue_model`
 * still governs every period before `revenueModelFrom`, so a settled month recomputes exactly as it
 * was paid and never sprouts a divergence marker on the partner's own page. */
export type PartnerRevenueModelNext =
  | PartnerRevenueModel
  | "per_match_fee"
  /* flat_percentage, plus MEMBER spots valued at the field's DPP list price. Hattrick only, from
   * 2026-09-01 (migration 0189). A member spot is a free booking against an active subscription,
   * so its own match_price_paid is $0 and the flat model has always skipped it; this counts it at
   * the same price a daily player pays at that field.
   *
   * IT IS A MODEL AND NOT A DATE IN THE CALCULATION because two things have to be expressed, WHICH
   * PARTNER and FROM WHEN. A date gate expresses only the second, and PAC Global and Parmer are on
   * plain flat_percentage with $0 of member spots today — which is exactly why the scoping has to
   * be explicit now rather than discovered the day one of them takes a member. */
  | "flat_percentage_with_members";

/* ONE ROW PER MATCH — NOT PER REGISTRATION.
 *
 * The fee model bills matches, so it must count them from the MATCH list. Every other model here
 * is driven off registration rows, and under those a match with no bookings simply produces no
 * rows: invisible, and worth $0 either way. Under a per-match fee that same match RAN and owes the
 * full fee, so a registration-driven count would silently underpay. Measured today: 0 of 25 played
 * Crossbar matches have no rows, so this is not yet wrong — it is wrong the first time it happens,
 * which is the point of closing it now.
 *
 * `played` IS DECIDED FROM end_date_utc, never from start_date/end_date — those are LOCAL WALL
 * CLOCK wearing a Z and land hours off through new Date(). Same rule payoutForMatch already
 * follows, and it is passed in as a boolean so this pure calculation never reads a clock. */
export type PartnerMatchRow = {
  matchApiId: number;
  startYmd: string;      // YYYY-MM-DD local wall-clock date
  cancelled: boolean;
  played: boolean;
};

export type PartnerConfig = {
  id: string; // uuid
  venueId: number;
  partnerName: string;
  revenueSharePct: number;
  paymentStartDate: string | null; // YYYY-MM-DD
  paymentDayOfWeek: number; // 0=Sun..6=Sat (legacy; weekly partners only)
  paymentCadence: PartnerPaymentCadence;
  // Revenue model + its per-match-minus-manager parameters. The manager
  // params are only read when revenueModel === 'per_match_minus_manager';
  // null otherwise. Defaults keep every existing partner on the flat model.
  revenueModel: PartnerRevenueModel;
  managerPayBase: number | null;
  managerPayHigh: number | null;
  managerPayThreshold: number | null;
  /* THE DATED SUCCESSOR (migration 0150). `revenueModel` above still governs every period before
   * `revenueModelFrom`, which is what keeps a settled month recomputing exactly as it was paid.
   * BOTH OR NEITHER: half of this pair is a rate change that looks configured and applies nothing,
   * so modelForPeriod treats a lone half as absent and the database refuses to store one. */
  revenueModelNext: PartnerRevenueModelNext | null;
  revenueModelFrom: string | null;      // YYYY-MM-DD
  perMatchFeeCents: number | null;      // CENTS — the name carries the unit deliberately
  // Phase 28 — the EXPLICIT payout selector and the rental-model parameters, in CENTS. `payoutModel`
  // is derived from revenueModel for every pre-existing row by migration 0123, so the two flat
  // partners and Crossbar keep the exact behaviour their live payments were computed with; only a
  // row that opts into RENTAL_PLUS_PROFIT_SHARE takes the new path.
  payoutModel: PayoutModel;
  payoutSharePct: number | null;
  fieldRentalCents: number | null;
  matchManagerCents: number | null;
  partnerSharePct: number | null;
  spotPriceCents: number | null;
  // 0162 — whether a short-notice cancellation owes the field rental, and the notice threshold.
  cancellationFeeEnabled: boolean;
  cancellationNoticeHours: number;
};

// Fetch the partner_dashboards row by slug. Returns null on miss or
// when disabled — caller renders 404 either way (don't leak which).
//
// `enabled = true` is enforced both in SQL and again in JS below.
// Belt-and-suspenders: callers that pass a service-role client (the
// public /partners/[slug] page) bypass RLS, so the SQL filter is the
// only DB-level gate; the JS check covers the (legacy) anon-client
// path where RLS already filters but doesn't hurt to double-check.
//
// Resilient to the Phase C schema not yet being applied: if the new
// payment_* columns don't exist, fall back to the legacy shape with
// defaults. This keeps the partner-facing URL working through the
// gap between deploying the code and applying migration 0003.
// Same shape as fetchPartnerBySlug returns, but for ALL enabled
// partner_dashboards rows. Used by useFinanceData to pre-compute
// the per-(venue, month) partner-payout map that drives the
// finance cost calc for profit_share venues. Service-role client
// expected.
// Column lists for the partner_dashboards select cascade. FULL includes
// the migration-0057 revenue-model columns; NO_MODEL drops them (post-
// 0005, pre-0057); the older tiers live inline in fetchPartnerBySlug.
// Phase 28 columns are appended to their OWN tier: code deploys before migrations apply, and a
// named column that does not exist yet fails the whole select. The cascade below falls back.
/* 0150's dated-model columns get their OWN tier at the top of the cascade, for exactly the reason
 * the comment above gives: this deploys before the migration applies, and naming a column that does
 * not exist yet fails the whole select — which for this table means every partner dashboard 500s.
 * Pre-migration the read falls through to PAYOUT and the dated model reads as absent, which is the
 * correct behaviour until 0150 lands. */
// 0162 added the two cancellation-fee decisions. Newest tier first — code deploys before
// migrations apply, and a named column that does not exist yet fails the whole select.
const PARTNER_COLS_CANCEL =
  "id, venue_id, partner_name, enabled, revenue_share_pct, payment_start_date, payment_day_of_week, payment_cadence, revenue_model, manager_pay_base, manager_pay_high, manager_pay_threshold, payout_model, payout_share_pct, field_rental_cents, match_manager_cents, partner_share_pct, spot_price_cents, revenue_model_next, revenue_model_from, per_match_fee_cents, cancellation_fee_enabled, cancellation_notice_hours";
const PARTNER_COLS_DATED =
  "id, venue_id, partner_name, enabled, revenue_share_pct, payment_start_date, payment_day_of_week, payment_cadence, revenue_model, manager_pay_base, manager_pay_high, manager_pay_threshold, payout_model, payout_share_pct, field_rental_cents, match_manager_cents, partner_share_pct, spot_price_cents, revenue_model_next, revenue_model_from, per_match_fee_cents";
const PARTNER_COLS_PAYOUT =
  "id, venue_id, partner_name, enabled, revenue_share_pct, payment_start_date, payment_day_of_week, payment_cadence, revenue_model, manager_pay_base, manager_pay_high, manager_pay_threshold, payout_model, payout_share_pct, field_rental_cents, match_manager_cents, partner_share_pct, spot_price_cents";
const PARTNER_COLS_FULL =
  "id, venue_id, partner_name, enabled, revenue_share_pct, payment_start_date, payment_day_of_week, payment_cadence, revenue_model, manager_pay_base, manager_pay_high, manager_pay_threshold";
const PARTNER_COLS_NO_MODEL =
  "id, venue_id, partner_name, enabled, revenue_share_pct, payment_start_date, payment_day_of_week, payment_cadence";

// Map a raw partner_dashboards row to PartnerConfig. Tolerates missing
// columns (older schema tiers) by falling back to the flat-model
// defaults — revenueModel='flat_percentage', null manager params.
function rowToPartnerConfig(row: Record<string, unknown>): PartnerConfig {
  const rawCadence = (row.payment_cadence ?? "weekly") as string;
  const cadence: PartnerPaymentCadence =
    rawCadence === "monthly" ? "monthly" : "weekly";
  const rawModel = (row.revenue_model ?? "flat_percentage") as string;
  const revenueModel: PartnerRevenueModel =
    rawModel === "per_match_minus_manager"
      ? "per_match_minus_manager"
      : "flat_percentage";
  const numOrNull = (v: unknown): number | null =>
    v == null ? null : Number(v);
  /* Read as a PAIR. A successor with no date never applies; a date with no successor applies
   * nothing. Either alone is treated as absent here rather than half-configured — the same rule
   * the DB constraint enforces, restated because a column can be added by hand. */
  const rawNext = (row.revenue_model_next ?? null) as string | null;
  const rawFrom = (row.revenue_model_from ?? null) as string | null;
  const pairOk = rawNext != null && rawFrom != null;
  const revenueModelNext: PartnerRevenueModelNext | null = !pairOk
    ? null
    : rawNext === "per_match_fee" || rawNext === "per_match_minus_manager"
      || rawNext === "flat_percentage" || rawNext === "flat_percentage_with_members"
      ? (rawNext as PartnerRevenueModelNext)
      : null;
  return {
    id: row.id as string,
    venueId: row.venue_id as number,
    partnerName: row.partner_name as string,
    revenueSharePct: Number(row.revenue_share_pct ?? 50),
    paymentStartDate: (row.payment_start_date ?? null) as string | null,
    paymentDayOfWeek: Number(row.payment_day_of_week ?? 0),
    revenueModelNext,
    revenueModelFrom: revenueModelNext == null ? null : String(rawFrom).slice(0, 10),
    perMatchFeeCents: numOrNull(row.per_match_fee_cents),
    paymentCadence: cadence,
    revenueModel,
    managerPayBase: numOrNull(row.manager_pay_base),
    managerPayHigh: numOrNull(row.manager_pay_high),
    managerPayThreshold: numOrNull(row.manager_pay_threshold),
    // DEFAULTS THAT PRESERVE TODAY. A row read from a pre-0123 schema has no payout_model, so it
    // falls back to the model revenueModel already implies — the same behaviour, by a new name.
    payoutModel: normalisePayoutModel(row.payout_model, revenueModel),
    payoutSharePct: numOrNull(row.payout_share_pct) ?? Number(row.revenue_share_pct ?? 50),
    fieldRentalCents: numOrNull(row.field_rental_cents),
    matchManagerCents: numOrNull(row.match_manager_cents),
    partnerSharePct: numOrNull(row.partner_share_pct),
    spotPriceCents: numOrNull(row.spot_price_cents),
    /* THE CONTRACT SAYS "MAY", SO THESE ARE DECISIONS ON THE ROW. Absent (an older column tier, or
     * a partner nobody has set them on) means the fee is off, which is the behaviour that shipped:
     * a cancelled date owes nothing until somebody says otherwise. */
    cancellationFeeEnabled: row.cancellation_fee_enabled === true,
    cancellationNoticeHours: numOrNull(row.cancellation_notice_hours) ?? 12,
  };
}

// A partner can only be on the rental model by SAYING SO. An unrecognised or missing value falls
// back to whatever revenue_model already meant, so the failure mode of a bad row is "unchanged",
// never "silently on a different payout formula".
function normalisePayoutModel(raw: unknown, revenueModel: PartnerRevenueModel): PayoutModel {
  if (raw === "RENTAL_PLUS_PROFIT_SHARE") return "RENTAL_PLUS_PROFIT_SHARE";
  /* THE FOURTH KIND. Parsed by name like the others — a partner is on it only by saying so, and an
   * unrecognised value still falls back to the legacy revenue_model rather than to a formula
   * nobody chose. This is the switch: one UPDATE moves Parmer between the two rental kinds. */
  if (raw === "RENTAL_FLOOR_PROFIT_SHARE") return "RENTAL_FLOOR_PROFIT_SHARE";
  if (raw === "PER_MATCH_MINUS_MANAGER") return "PER_MATCH_MINUS_MANAGER";
  if (raw === "REVENUE_SHARE") return "REVENUE_SHARE";
  return revenueModel === "per_match_minus_manager" ? "PER_MATCH_MINUS_MANAGER" : "REVENUE_SHARE";
}

// The parameters, or null if this partner is not on the rental model / is missing any of them.
// Returning null rather than defaulting is deliberate: a partner with a half-filled parameter set
// must render as unconfigured, not be paid on a guessed figure.
/* ONE ROW PER MATCH, derived from the registration rows this function already has.
 *
 * `played` COMES FROM match_end_utc — the true instant. match_start is LOCAL WALL CLOCK wearing a
 * Z, and reading it as an instant is what bills tonight's fixture all afternoon. A match with no
 * end instant is NOT played: the safe direction, since the alternative bills for something we
 * cannot show has happened. */
export function matchListFromRegs(rows: PartnerRegRow[], now: Date): PartnerMatchRow[] {
  const byId = new Map<number, PartnerMatchRow>();
  const nowMs = now.getTime();
  for (const r of rows) {
    if (r.match_api_id == null) continue;
    if (byId.has(r.match_api_id)) continue;
    byId.set(r.match_api_id, {
      matchApiId: r.match_api_id,
      startYmd: r.match_start.slice(0, 10),
      cancelled: !!r.match_canceled,
      played: r.match_end_utc != null && Date.parse(r.match_end_utc) < nowMs,
    });
  }
  return [...byId.values()];
}

export function rentalParamsOf(p: PartnerConfig): RentalProfitShareParams | null {
  /* THROUGH THE PREDICATE, NOT THE LITERAL. This is the single gate that decides whether a partner
   * gets the rental dashboard at all — every other site asks `if (rentalParams)` rather than
   * testing a model name, so a new rental kind cannot leave one of them behind on a flat model. */
  if (!isRentalModel(p.payoutModel)) return null;
  if (p.fieldRentalCents == null || p.matchManagerCents == null || p.partnerSharePct == null) return null;
  return {
    fieldRentalCents: p.fieldRentalCents, matchManagerCents: p.matchManagerCents, partnerSharePct: p.partnerSharePct,
    cancellationFeeEnabled: p.cancellationFeeEnabled, cancellationNoticeHours: p.cancellationNoticeHours,
  };
}

/* THE OPERATOR'S CANCELLATION DECISIONS FOR ONE PARTNER, keyed by match_api_id.
 * ONE READER, TWO CALLERS: the page that renders the figure and the route that snapshots it as
 * paid. If only the page knew about a charged cancellation, the partner would be shown $822 and
 * recorded as paid $662, which is the worst kind of disagreement this system can produce.
 * A missing table reads as no overrides — code deploys before 0162 applies, and charging nothing
 * is the safe direction. */
export async function fetchRentalOverrides(
  supabase: SupabaseClient,
  partnerDashboardId: string,
): Promise<Map<number, boolean>> {
  const out = new Map<number, boolean>();
  const { data, error } = await supabase
    .from("partner_match_rental_overrides")
    .select("match_api_id, rental_charged")
    .eq("partner_dashboard_id", partnerDashboardId);
  if (error || !data) return out;
  for (const r of data as { match_api_id: number; rental_charged: boolean }[]) {
    out.set(Number(r.match_api_id), r.rental_charged === true);
  }
  return out;
}

export async function fetchAllEnabledPartnerDashboards(
  supabase: SupabaseClient,
): Promise<PartnerConfig[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let data: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let error: any = null;
  // Same newest-first cascade as fetchPartnerBySlug: 0123 cols, then 0057, then pre-0057. Code
  // deploys before migrations apply, and a named column that does not exist yet fails the select.
  for (const cols of [PARTNER_COLS_CANCEL, PARTNER_COLS_DATED, PARTNER_COLS_PAYOUT, PARTNER_COLS_FULL, PARTNER_COLS_NO_MODEL]) {
    const res = await supabase.from("partner_dashboards").select(cols).eq("enabled", true);
    data = res.data; error = res.error;
    if (!error) break;
    if (error.code !== "42703") break;   // a real error, not a missing column
  }
  if (error || !data) return [];
  return (data as Record<string, unknown>[]).map((row) =>
    rowToPartnerConfig(row),
  );
}

export async function fetchPartnerBySlug(
  supabase: SupabaseClient,
  slug: string,
): Promise<PartnerConfig | null> {
  // Column-set cascade, newest schema first. Each tier drops the
  // columns added by one migration so the public URL keeps working
  // through the gap between deploying code and applying the migration:
  //   PAYOUT      — incl. 0123 payout-model cols
  //   FULL        — incl. 0057 revenue-model cols
  //   NO_MODEL    — incl. 0005 payment_cadence, no revenue-model cols
  //   no-cadence  — incl. 0003 payment_* cols, no cadence
  //   legacy      — pre-0003 (id, venue_id, partner_name, enabled)
  const tiers = [
    PARTNER_COLS_CANCEL,   // incl. 0162 cancellation-fee cols
    PARTNER_COLS_DATED,    // incl. 0150 dated-model cols
    PARTNER_COLS_PAYOUT,   // incl. 0123 payout-model cols
    PARTNER_COLS_FULL,
    PARTNER_COLS_NO_MODEL,
    "id, venue_id, partner_name, enabled, revenue_share_pct, payment_start_date, payment_day_of_week",
    "id, venue_id, partner_name, enabled",
  ];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let data: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let error: any = null;
  for (const cols of tiers) {
    const res = await supabase
      .from("partner_dashboards")
      .select(cols)
      .eq("slug", slug)
      .eq("enabled", true)
      .maybeSingle();
    data = res.data;
    error = res.error;
    // Only fall through to an older tier on undefined_column; any other
    // error (or success) is terminal.
    if (!error || error.code !== "42703") break;
  }
  if (error || !data) return null;
  if (!data.enabled) return null;
  return rowToPartnerConfig(data as Record<string, unknown>);
}

// Persisted partner_weekly_payments row (verbatim from the table).
// computeWeeklyPayments LEFT JOINs computed amounts against these to
// produce the merged display rows.
//
// is_pre_system_settlement = true marks lump-sum historical payments
// that predate the weekly payment system. These rows are emitted
// directly into the dashboard table (not generated from match data)
// with a "Through <date>" label instead of a Sunday-anchored week.
export type PartnerWeeklyPaymentRecord = {
  id: string;
  partner_dashboard_id: string;
  week_start_date: string; // YYYY-MM-DD (Sunday for normal rows, through-date for pre-system)
  /** What the FORMULA produced when this was marked, snapshotted server-side. Never overwritten. */
  calculated_amount: number;
  /** What was actually PAID, when it differed. Null means it matched calculated_amount. (0163) */
  paid_amount: number | null;
  /* ── THE FROZEN MEMBER RATE (0189) ──────────────────────────────────────────────────────────
   * The DPP list price in CENTS this period's member spots were valued at, and the count, written
   * when the period was generated. fin_venues.dpp_price is a single live config value with an
   * editor in Field Costs and no history, so reading it at render time would re-value every period
   * that recomputes — including months already paid.
   *
   * NULL MEANS "not computed under a member-spot model", which is every existing row and every
   * row for every other partner. It never means the rate was zero. */
  member_spot_rate_cents?: number | null;
  member_spots?: number | null;
  status: "pending" | "paid" | "disputed";
  paid_at: string | null;
  paid_notes: string | null;
  dispute_note: string | null;
  disputed_at: string | null;
  is_pre_system_settlement: boolean;
};

// Fetch all persisted weekly payment records for one partner_dashboard.
// Returns [] when the table doesn't exist yet (pre-migration), so the
// partner page still renders. Resilient to migration 0004 not yet
// applied: if is_pre_system_settlement column is missing, falls back
// to the legacy column set with the flag defaulted to false.
/* DOLLARS TO CENTS, ONCE. fin_venues.dpp_price is numeric DOLLARS; mdapi_match_players.amount is
 * CENTS. This codebase has already eaten an 80x error from that divide being missed, and 0150's
 * per_match_fee_cents carries its unit in its name for the same reason.
 *
 * NULL FOR ANYTHING THAT IS NOT A POSITIVE NUMBER, including 0. A venue with no list price cannot
 * value a member spot, and returning 0 would quietly pay the partner nothing for spots that were
 * really played. The caller reports "could not be valued" instead. */
export function dppPriceToCents(v: unknown): number | null {
  const n = typeof v === "number" ? v : v == null ? NaN : Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100);
}

export async function fetchPartnerWeeklyPayments(
  supabase: SupabaseClient,
  partnerDashboardId: string,
): Promise<PartnerWeeklyPaymentRecord[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let data: any[] | null = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let error: any = null;
  /* NEWEST COLUMN TIER FIRST — 0163's paid_amount, then without it. Code deploys before a
   * migration applies, and a named column that does not exist yet fails the whole select. */
  /* 0189's frozen member pair is the newest tier. Same ladder as 0163's paid_amount and for the
   * same reason: code deploys before a migration applies, and a named column that does not exist
   * yet fails the whole select rather than one field. */
  const withMember = await supabase
    .from("partner_weekly_payments")
    .select(
      "id, partner_dashboard_id, week_start_date, calculated_amount, paid_amount, status, paid_at, paid_notes, dispute_note, disputed_at, is_pre_system_settlement, member_spot_rate_cents, member_spots",
    )
    .eq("partner_dashboard_id", partnerDashboardId)
    .order("week_start_date", { ascending: true });
  if (!withMember.error) {
    return (withMember.data ?? []) as PartnerWeeklyPaymentRecord[];
  }
  const withPaid = await supabase
    .from("partner_weekly_payments")
    .select(
      "id, partner_dashboard_id, week_start_date, calculated_amount, paid_amount, status, paid_at, paid_notes, dispute_note, disputed_at, is_pre_system_settlement",
    )
    .eq("partner_dashboard_id", partnerDashboardId)
    .order("week_start_date", { ascending: true });
  const primary = withPaid.error?.code === "42703"
    ? await supabase
      .from("partner_weekly_payments")
      .select(
        "id, partner_dashboard_id, week_start_date, calculated_amount, status, paid_at, paid_notes, dispute_note, disputed_at, is_pre_system_settlement",
      )
      .eq("partner_dashboard_id", partnerDashboardId)
      .order("week_start_date", { ascending: true })
    : withPaid;
  data = primary.data;
  error = primary.error;
  if (error && error.code === "42703") {
    // is_pre_system_settlement column missing — pre-0004 schema.
    const fallback = await supabase
      .from("partner_weekly_payments")
      .select(
        "id, partner_dashboard_id, week_start_date, calculated_amount, status, paid_at, paid_notes, dispute_note, disputed_at",
      )
      .eq("partner_dashboard_id", partnerDashboardId)
      .order("week_start_date", { ascending: true });
    data = fallback.data;
    error = fallback.error;
  }
  if (error) {
    // 42P01 = undefined_table, PGRST205 = table not in schema cache
    // (PostgREST equivalent). Both mean the table itself is missing.
    if (error.code === "42P01" || error.code === "PGRST205") return [];
    throw new Error(`Weekly payments fetch failed: ${error.message}`);
  }
  return (data ?? []).map((r) => ({
    id: r.id,
    partner_dashboard_id: r.partner_dashboard_id,
    week_start_date: String(r.week_start_date).slice(0, 10),
    // Undefined pre-0163 and null on a period paid exactly what it was owed; both mean "no
    // difference to record", and every reader falls back to calculated_amount.
    paid_amount: r.paid_amount == null ? null : Number(r.paid_amount),
    calculated_amount: Number(r.calculated_amount ?? 0),
    status: r.status as "pending" | "paid" | "disputed",
    paid_at: r.paid_at ?? null,
    paid_notes: r.paid_notes ?? null,
    dispute_note: r.dispute_note ?? null,
    disputed_at: r.disputed_at ?? null,
    is_pre_system_settlement: Boolean(r.is_pre_system_settlement ?? false),
  }));
}

// Fetch venue + match registrations + non-match revenue rows. All
// scoped to one venue. Substring-match on `field` mirrors the static
// HTML's `r['Field'].toLowerCase().includes(<venue_name>)` exactly.
//
// Returned `extra` are fin_revenue rows (Venmo / Stripe / Manual —
// excluding PROJECTION bootstrap estimates) attributable to the venue;
// callers add them to weekly + monthly totals.
/* THE VENUE'S CURRENT MATCH PRICE, from mdapi — the fallback member rate when a period has no
 * drop-ins. The next upcoming, non-cancelled match on any of the venue's mapped mdapi fields
 * (fin_venue_fields, an ID join), priced above $0: registration_price is CENTS and 0 is a real
 * value meaning a free match, which is not a drop-in price (docs/matchday-api-facts.md).
 * start_date is LOCAL WALL CLOCK with a Z it does not mean, so "upcoming" compares it as a string
 * against Chicago's wall clock now — never new Date(start_date). Null when nothing qualifies. */
export async function currentMatchPriceCents(supabase: SupabaseClient, venueId: number, now: Date = new Date()): Promise<number | null> {
  const { data: links } = await supabase.from("fin_venue_fields").select("mdapi_field_id").eq("fin_venue_id", venueId);
  const ids = (links ?? []).map((l) => Number(l.mdapi_field_id)).filter(Number.isFinite);
  if (!ids.length) return null;
  const wallNow = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).format(now).replace(" ", "T");
  /* THE NORMAL PRICE, NEVER A DISCOUNTED ONE (Ryan, 2026-12-31). While that match has a discount its
   * registration_price is the discounted price and the normal price is in raw.normalPrice
   * (matchDiscount.ts); a discount must never change what a partner is owed through this rate. The
   * match picked is the same one as before (the filter and the order are untouched), and with no
   * normal price on the row the value is registration_price, to the cent, as before. */
  const { data, error } = await supabase.from("mdapi_matches")
    .select(`start_date, registration_price, ${NORMAL_PRICE_SELECT}`)
    .in("field_id", ids).gte("start_date", wallNow).gt("registration_price", 0)
    .eq("is_cancelled", false).is("deleted_at", null)
    .order("start_date", { ascending: true }).limit(1);
  if (error || !data?.length) return null;
  return fallbackRateCents(data[0] as { registration_price?: unknown; normal_price?: unknown });
}

/** The fallback member rate from the next match's row: its usual price in whole cents, or null. */
export function fallbackRateCents(row: { registration_price?: unknown; normal_price?: unknown }): number | null {
  const c = Math.round(Number(usualPriceCents(row.registration_price, row.normal_price)));
  return Number.isFinite(c) && c > 0 ? c : null;
}

export async function fetchPartnerRows(
  supabase: SupabaseClient,
  venueId: number,
  /** The same for every partner: a caller working out several reads them once and passes them. */
  windows?: ReturnType<typeof loadMembershipWindowsByUserId>,
): Promise<{
  rows: PartnerRegRow[];
  extra: PartnerExtraRevRow[];
  venueName: string;
  /** The FALLBACK member rate, in cents: the venue's current match price in mdapi (the next
   *  upcoming match priced above $0), or null when there is none. A period with drop-ins does not
   *  use it — periodOwed values member spots at that period's average drop-in charge. */
  memberSpotRateCents: number | null;
  matches: PartnerMatchRow[];
}> {
  const { data: venue, error: venueErr } = await supabase
    .from("fin_venues")
    /* fin_venues.dpp_price IS NO LONGER READ for payouts (Ryan, 2026-10-02): a typed price must not
     * decide what a partner is paid. Only the venue's name comes from here. */
    .select("venue_name")
    .eq("id", venueId)
    .maybeSingle();
  if (venueErr || !venue) {
    throw new Error("Venue lookup failed");
  }
  const memberSpotRateCents = await currentMatchPriceCents(supabase, venueId);

  /* ── THE VENUE'S OWN LINKED FIELDS, NOT ITS NAME (Ryan, 2026-10-05) ─────────────────────────
   * Matches used to be found by ILIKE '%<venue_name>%' on field_title. Venue 3 "Hattrick" matched
   * Tomball's "The Hattrick T." too, so the Lakeline dashboard counted Tomball's matches from Aug 14;
   * and venue 52 "Hattrick T. - Tomball" matched no field title at all. A venue's matches are now its
   * fin_venue_fields links — field 1024 for Lakeline, 1288 for Tomball — the mapping Finance already
   * uses (buildPartnerPayoutsByVenueMonth), minus links excluded from the venue (0155). */
  const { data: linkRows, error: linkErr } = await supabase.from("fin_venue_fields").select("*").eq("fin_venue_id", venueId);
  if (linkErr) throw new Error(`Venue field lookup failed: ${linkErr.message}`);
  const fieldIds = includedLinks(linkRows as never[]).map((l: { mdapi_field_id: unknown }) => Number(l.mdapi_field_id)).filter(Number.isFinite);

  // Read this venue's matches+players from mdapi_matches /
  // mdapi_match_players via the shared lib, scoped to its linked fields.
  //
  // Subs map is passed so paid_status=FREE rows split into real
  // MEMBER vs FREE_NON_MEMBER (first-match-free, guest passes,
  // manager-added fills). Without it, partner MEMBER counts would
  // diverge from /admin/finance Match P&L numbers post-2026-05-20.
  //
  // PAYING MEMBERS ONLY (2026-10-14, approved by Ryan): the windows apply the shared rule, so a $0
  // comp's or a legacy $1 plan's FREE spot is not a member spot and is not valued in a payout.
  // Measured before approval: no partner's Sep or Oct 2026 payout moved.
  const membershipWindows = await (windows ?? loadMembershipWindowsByUserId(supabase));
  const out: PartnerRegRow[] = await fetchLegacyMatchRegistrations(
    supabase,
    { fieldIds },
    membershipWindows,
  );

  /* THE MATCH LIST — one row per match, for the per-match fee model.
   *
   * Same linked-field filter as the registrations above, so the two describe the same venue by
   * construction rather than by a second mapping that could drift.
   *
   * `played` COMES FROM end_date_utc, the true instant. start_date/end_date are LOCAL WALL CLOCK
   * wearing a Z: new Date() re-shifts them and lands hours off, which under a per-match fee would
   * bill a match on the day it was scheduled rather than the day it ran. A match with no
   * end_date_utc is NOT played — the safe direction, since the alternative bills for something we
   * cannot show has happened. */
  const { data: mrows, error: mErr } = await supabase
    .from("mdapi_matches")
    .select("api_id, start_date, end_date_utc, is_cancelled, deleted_at")
    .in("field_id", fieldIds.length ? fieldIds : [-1]);
  if (mErr) throw new Error(`Match list fetch failed: ${mErr.message}`);
  const nowMs = Date.now();
  const matches: PartnerMatchRow[] = (mrows ?? [])
    .filter((r) => !r.deleted_at)
    .map((r) => ({
      matchApiId: Number(r.api_id),
      startYmd: String(r.start_date ?? "").slice(0, 10),
      cancelled: r.is_cancelled === true,
      played: r.end_date_utc != null && Date.parse(String(r.end_date_utc)) < nowMs,
    }))
    .filter((m) => m.startYmd.length === 10);

  // fin_revenue rows for this venue.
  //
  // Excluded by design:
  //   - source = 'PROJECTION'  → bootstrap forecast estimates, not
  //     actual partner-facing revenue.
  //   - type IN ('DPP','Membership')  → these rows in fin_revenue are
  //     aggregated bookkeeping of Stripe transactions that already
  //     exist row-by-row in match_registrations (which is the partner
  //     dashboard's primary revenue source). Including them here would
  //     double-count every match payment. Only non-match revenue types
  //     (Private Rental, Strike, etc.) should be added.
  /* NON-MATCH ROWS FROM fin_txn_daily (0255), BY VENUE ID (Ryan, 2026-11-05) — the same rows
   * Finance > Revenue sums, instead of a name-substring match on fin_revenue. A Venmo private rental
   * is entered in the Revenue admin, mirrored into fin_txn, and lands here the next sync; checked
   * before this switch: Hattrick Mar–Sep 2026 and PAC Global Apr 2026 read the same month by month
   * in both tables, and no other live venue has any. gross is tax-in, as fin_revenue's was. */
  const { data: rev, error: revErr } = await supabase
    .from("fin_txn_daily")
    .select("day, type, gross_cents, source")
    .eq("fin_venue_id", venueId)
    // Event bookings are in the roster's match revenue already, like DPP (Ryan, 2026-11-16).
    .not("type", "in", '("DPP","Membership","Event")')
    .order("day");
  if (revErr) throw new Error(`Revenue fetch failed: ${revErr.message}`);
  const extra: PartnerExtraRevRow[] = (rev ?? []).filter((r) => Number(r.gross_cents ?? 0) !== 0).map((r) => ({
    date: String(r.day ?? "").slice(0, 10),
    type: String(r.type ?? ""),
    gross: Number(r.gross_cents ?? 0) / 100,
    source: String(r.source ?? ""),
    notes: null,
  }));

  return {
    rows: out, extra, venueName: venue.venue_name, matches,
    memberSpotRateCents,
  };
}

// ----- pure compute (mirrors pac_global_dashboard.html buildDashboard) -----

// Renamed from isStaff: prior code used .includes("matchday.com")
// which over-matched and treated real @playmatchday.com staff as
// fakes/staff. Now narrowly excludes only synthetic @matchday.com
// fills (anchored regex via isFakePlayerEmail).
function isFake(r: PartnerRegRow): boolean {
  return isFakePlayerEmail(r.email);
}
function isCanceled(r: PartnerRegRow): boolean {
  return !!r.player_canceled_at && r.player_canceled_at.trim() !== "";
}
function revenue(r: PartnerRegRow): number {
  return Number(r.match_price_paid ?? 0) || 0;
}

// Monday-anchored week (1=Mon..0=Sun). Returns YYYY-MM-DD.
function getWeekMonday(matchStartIso: string): string {
  const d = new Date(matchStartIso);
  const day = d.getUTCDay();
  const diff = day === 0 ? -6 : 1 - day;
  const monday = new Date(d);
  monday.setUTCDate(d.getUTCDate() + diff);
  return monday.toISOString().slice(0, 10);
}

function fmtWeekLabel(firstYmd: string, lastYmd: string): string {
  const d1 = new Date(firstYmd + "T12:00:00Z");
  const d2 = new Date(lastYmd + "T12:00:00Z");
  const m1 = d1.toLocaleDateString("en-US", { month: "short", timeZone: "UTC" });
  const m2 = d2.toLocaleDateString("en-US", { month: "short", timeZone: "UTC" });
  const day1 = d1.getUTCDate();
  const day2 = d2.getUTCDate();
  if (firstYmd === lastYmd) return `${m1} ${day1}`;
  return `${m1} ${day1}–${m1 === m2 ? day2 : `${m2} ${day2}`}`;
}

// Bucket extra (non-match) revenue. Per-week is keyed (week → type →
// amount) so the UI can render one line item per revenue type. Per-
// month stays scalar (the monthly summary table only shows a single
// total column).
function bucketExtraRevenue(extra: PartnerExtraRevRow[]): {
  byWeek: Map<string, Map<string, number>>;
  byMonth: Map<string, number>;
} {
  const byWeek = new Map<string, Map<string, number>>();
  const byMonth = new Map<string, number>();
  for (const e of extra) {
    if (!e.date) continue;
    const wk = getWeekMonday(e.date);
    const typeMap = byWeek.get(wk) ?? new Map<string, number>();
    typeMap.set(e.type, (typeMap.get(e.type) ?? 0) + e.gross);
    byWeek.set(wk, typeMap);
    const ym = e.date.slice(0, 7); // YYYY-MM
    byMonth.set(ym, (byMonth.get(ym) ?? 0) + e.gross);
  }
  return { byWeek, byMonth };
}

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

// Convert a (type → amount) map into the sorted extras array shape
// the UI expects. Empty types and zero-amount entries are dropped.
function sortedExtrasFor(
  typeMap: Map<string, number> | undefined,
): Array<{ type: string; amount: number }> {
  if (!typeMap || typeMap.size === 0) return [];
  const out: Array<{ type: string; amount: number }> = [];
  for (const [type, amount] of typeMap) {
    if (!type || Math.abs(amount) < 0.005) continue;
    out.push({ type, amount });
  }
  out.sort((a, b) => b.amount - a.amount);
  return out;
}

function ymLabel(ym: string): string {
  // ym is "YYYY-MM"
  const [y, m] = ym.split("-").map((s) => parseInt(s, 10));
  if (!y || !m || m < 1 || m > 12) return ym;
  return `${MONTH_NAMES[m - 1]} ${y}`;
}

export function computePartnerStats(
  rows: PartnerRegRow[],
  extra: PartnerExtraRevRow[] = [],
): PartnerStats {
  const pacAll = rows.filter((r) => !isFake(r));
  const pac = pacAll.filter((r) => !r.match_canceled);

  const { byWeek: extraByWeek, byMonth: extraByMonth } = bucketExtraRevenue(extra);

  if (pacAll.length === 0 && extra.length === 0) {
    return {
      totals: {
        spots: 0,
        md: 0,
        guests: 0,
        cancels: 0,
        rev: 0,
        uniquePlayers: 0,
      },
      weeks: [],
      byMonth: [],
      lastMatchDate: null,
      earliestMatchDate: null,
    };
  }

  // Bucket active rows by week-Monday.
  const weekMap = new Map<string, PartnerRegRow[]>();
  for (const r of pac) {
    const wk = getWeekMonday(r.match_start);
    const arr = weekMap.get(wk) ?? [];
    arr.push(r);
    weekMap.set(wk, arr);
  }

  // Detect every week that ever existed (using ALL rows, including
  // match_canceled) so voided weeks render as a tile.
  const weekMapAll = new Set<string>();
  for (const r of pacAll) weekMapAll.add(getWeekMonday(r.match_start));
  const sortedWeeksAll = [...weekMapAll].sort();

  // Fill gaps between first and last week so missing weeks still render.
  const allWeeks: string[] = [];
  const msPerWeek = 7 * 24 * 60 * 60 * 1000;
  let cursor = new Date(`${sortedWeeksAll[0]}T12:00:00Z`).getTime();
  const lastWeek = new Date(
    `${sortedWeeksAll[sortedWeeksAll.length - 1]}T12:00:00Z`,
  ).getTime();
  while (cursor <= lastWeek) {
    allWeeks.push(new Date(cursor).toISOString().slice(0, 10));
    cursor += msPerWeek;
  }

  const lastWeekIso = sortedWeeksAll[sortedWeeksAll.length - 1];

  // Track seen player IDs across weeks for new-vs-returning.
  const seenPlayers = new Set<string>();
  const weeks: PartnerWeekStat[] = [];

  for (const wkMonday of allWeeks) {
    const wrows = weekMap.get(wkMonday);
    if (!wrows) {
      // No active rows in this week — either skipped entirely or
      // all-match-cancelled. Use pacAll to derive a label.
      const voidRows = pacAll.filter((r) => getWeekMonday(r.match_start) === wkMonday);
      const voidDates = voidRows
        .map((r) => r.match_start.slice(0, 10))
        .sort();
      const label =
        voidDates.length > 0
          ? fmtWeekLabel(voidDates[0], voidDates[voidDates.length - 1])
          : fmtWeekLabel(wkMonday, wkMonday);
      weeks.push({ wkMonday, label, voided: true, noData: true });
      continue;
    }

    const showed = wrows.filter((r) => !isCanceled(r));
    const canceled = wrows.filter((r) => isCanceled(r));

    if (showed.length === 0) {
      // All user-cancelled this week.
      const dates = wrows.map((r) => r.match_start.slice(0, 10)).sort();
      const label = fmtWeekLabel(dates[0], dates[dates.length - 1]);
      weeks.push({ wkMonday, label, voided: true });
      continue;
    }

    // Group by user+match_start. Used below for payment-type host
    // detection (dp/mem/promo per host bucket). NOT used for guest
    // counting anymore — that switched to direct user_type tags from
    // mdapi_match_players, the source-of-truth field. The old
    // group-size heuristic over-counted guests when a player had
    // multiple registrations on the same match (e.g. data anomalies)
    // and under-counted when guest rows didn't share the host's
    // user_id.
    const userMatch = new Map<string, PartnerRegRow[]>();
    for (const r of showed) {
      const key = `${r.user_id}|${r.match_start}`;
      const arr = userMatch.get(key) ?? [];
      arr.push(r);
      userMatch.set(key, arr);
    }

    const mdPlayers = showed.filter((r) => r.user_type === "PLAYER").length;
    const guests = showed.filter((r) => r.user_type === "GUEST").length;
    const totalPlayers = mdPlayers + guests;

    // New-vs-returning by user_id.
    const weekPlayerIds = new Set(showed.map((r) => r.user_id));
    let newP = 0;
    let retP = 0;
    for (const id of weekPlayerIds) {
      if (seenPlayers.has(id)) retP += 1;
      else newP += 1;
    }
    for (const id of weekPlayerIds) seenPlayers.add(id);

    // Payment-type counts use the FIRST row of each user+match group
    // (mirrors the static HTML's `v[0]['Type Of Payment']`).
    const groupVals = [...userMatch.values()];
    const dp = groupVals.filter((v) => v[0].payment_type === "DAILY PAID").length;
    const mem = groupVals.filter((v) => v[0].payment_type === "MEMBER").length;
    const promo = groupVals.filter((v) => v[0].payment_type === "PROMOCODE").length;

    const promoCodes = [
      ...new Set(
        wrows.map((r) => r.promocode).filter((c): c is string => !!c && c.trim() !== ""),
      ),
    ];

    const matches = new Set(wrows.map((r) => r.match_start)).size;
    const matchRev = wrows.reduce((s, r) => s + revenue(r), 0);
    const cancelRev = canceled.reduce((s, r) => s + revenue(r), 0);
    const extras = sortedExtrasFor(extraByWeek.get(wkMonday));
    const extraRev = extras.reduce((s, x) => s + x.amount, 0);
    const totalRev = matchRev + extraRev;

    // DPP-only slice (excludes Members, Promo, and any non-match
    // revenue from extraRev). Drives the "Avg price/match" line.
    const dpRows = wrows.filter((r) => r.payment_type === "DAILY PAID");
    const dpRev = dpRows.reduce((s, r) => s + revenue(r), 0);
    const dpSpots = dpRows.length;

    const showedDates = showed.map((r) => r.match_start.slice(0, 10)).sort();

    weeks.push({
      wkMonday,
      label: fmtWeekLabel(showedDates[0], showedDates[showedDates.length - 1]),
      voided: false,
      totalPlayers,
      mdPlayers,
      guests,
      newP,
      retP,
      dp,
      mem,
      promo,
      promoCodes,
      matches,
      totalRev,
      cancelRev,
      cancelCount: canceled.length,
      dpRev,
      dpSpots,
      extras,
      extraRev,
      isLatest: wkMonday === lastWeekIso,
    });
  }

  // All-time totals: sum the active (non-voided) week stats. Note that
  // each week's totalRev already includes its share of extraRev, so we
  // don't add extras again here.
  const totals = weeks.reduce(
    (acc, w) => {
      if (w.voided) return acc;
      acc.spots += w.totalPlayers;
      acc.md += w.mdPlayers;
      acc.guests += w.guests;
      acc.cancels += w.cancelCount;
      acc.rev += w.totalRev;
      return acc;
    },
    { spots: 0, md: 0, guests: 0, cancels: 0, rev: 0, uniquePlayers: 0 },
  );

  // Cross-week distinct user_id count. Computed separately because the
  // per-week aggregates can't dedup someone who showed up across
  // multiple weeks. Excludes player-cancelled rows (those didn't show)
  // and match_canceled (already excluded from `pac`).
  const uniqueIds = new Set<string>();
  for (const r of pac) {
    if (isCanceled(r)) continue;
    uniqueIds.add(r.user_id);
  }
  totals.uniquePlayers = uniqueIds.size;

  // Catch any extraRev that lands in a week with no match data (no
  // weekMap[wk] entry → no week stat created → its extraRev was never
  // pulled in). Add those to the all-time total so nothing is dropped.
  const accountedWeeks = new Set(weeks.map((w) => w.wkMonday));
  for (const [wk, typeMap] of extraByWeek) {
    if (accountedWeeks.has(wk)) continue;
    for (const amt of typeMap.values()) totals.rev += amt;
  }

  // Monthly summary: distinct match_start per month + sum match revenue
  // + extra (fin_revenue) revenue. Skip months with zero data.
  const matchByMonth = new Map<string, { matches: Set<string>; rev: number }>();
  for (const r of pac) {
    const ym = r.match_start.slice(0, 7);
    let bucket = matchByMonth.get(ym);
    if (!bucket) {
      bucket = { matches: new Set(), rev: 0 };
      matchByMonth.set(ym, bucket);
    }
    bucket.matches.add(r.match_start);
    bucket.rev += revenue(r);
  }
  const monthsSeen = new Set<string>([
    ...matchByMonth.keys(),
    ...extraByMonth.keys(),
  ]);
  const byMonth: PartnerMonthStat[] = [];
  for (const ym of [...monthsSeen].sort()) {
    const m = matchByMonth.get(ym);
    const matchRev = m?.rev ?? 0;
    const matches = m?.matches.size ?? 0;
    const extraRev = extraByMonth.get(ym) ?? 0;
    const revenueTotal = matchRev + extraRev;
    if (matches === 0 && revenueTotal === 0) continue;
    byMonth.push({
      ym,
      label: ymLabel(ym),
      matches,
      revenue: revenueTotal,
    });
  }

  // Earliest / latest match dates across active rows for the subtitle.
  const allStarts = pac.map((r) => r.match_start).sort();
  const earliestMatchDate = allStarts[0]?.slice(0, 10) ?? null;
  const lastMatchDate =
    allStarts[allStarts.length - 1]?.slice(0, 10) ?? null;

  return { totals, weeks, byMonth, lastMatchDate, earliestMatchDate };
}

// =====================================================================
// Phase C — weekly payment tracking
// =====================================================================
//
// First-week rule (single source of truth — the admin "Start date"
// tooltip and the partner-facing empty-state copy both reference this):
//
//   The first qualifying week is the first Sunday on or after the
//   partner's payment_start_date. Weeks whose Sunday falls before
//   payment_start_date are excluded entirely. This avoids partial-week
//   math — every counted week is a complete Sun→Sat window.
//
// Past + current weeks only:
//
//   For each Sunday `S` from firstQualifyingSunday forward, include S
//   only if S ≤ today (UTC date). The current week's row appears even
//   if its Saturday is in the future — qualifying revenue accrues in
//   real time. Future weeks not yet started don't appear.
//
// Qualifying revenue:
//
//   - DPP: sum of match_price_paid from match_registrations rows where
//     payment_type='DAILY PAID' AND match_start ∈ [Sun, Sat] AND not
//     staff AND not match_canceled. Mirrors the existing `dpRev` calc
//     in computePartnerStats — same source rows, same filter.
//   - Private Rental: sum of fin_revenue.gross where type='Private
//     Rental' AND date ∈ [Sun, Sat]. Note: fin_revenue extras already
//     exclude DPP/Membership at the fetch layer; here we tighten
//     further to *just* Private Rental (Strike etc. don't count toward
//     payment, only toward total revenue display).
//
// Owed = qualifyingRevenue × revenue_share_pct / 100. Persisted rows
// (partner_weekly_payments) override the displayed status/paid_at —
// computeWeeklyPayments does the LEFT-OUTER merge here.

export type PartnerWeeklyPayment = {
  weekStartDate: string; // YYYY-MM-DD (Sunday for normal rows, through-date for pre-system)
  weekEndDate: string; // YYYY-MM-DD (Saturday for normal rows, same as weekStartDate for pre-system)
  // Cancelled matches in the period. Shown BESIDE the billable count, never folded into it:
  // "6 played, 9 cancelled" is a conversation worth having with a partner, not a figure to bury.
  matchesCancelled?: number;
  qualifyingRevenue: number; // 0 for pre-system rows (UI renders "—")
  owedAmount: number; // qualifyingRevenue × pct/100 for normal rows; calculated_amount for pre-system
  // Additive presentation breakdown (see periodOwed). matches = distinct matches
  // in the period; managerPay = the manager-pay deducted (per_match model only;
  // 0 for flat_percentage and pre-system rows). Do NOT use these to recompute
  // owedAmount — that is already correct; they are for the table's columns.
  matches: number;
  managerPay: number;
  /* ── THE MEMBER TERM, FOR THE ITEMISED REVENUE CELL ─────────────────────────────────────────
   * Null on every model that does not value member spots. memberRateCents is the rate ACTUALLY
   * USED for this period: the frozen one when the row carries it, the live one when it does not.
   * memberFrozen says which, so the dashboard can tell a partner what they were paid at rather
   * than what the config happens to say today. */
  memberSpots?: number | null;
  memberRevenue?: number | null;
  memberRateCents?: number | null;
  memberFrozen?: boolean;
  /** Why the member component is absent when it should have been present. */
  memberUnvalued?: string | null;
  /** Where memberRateCents came from: the period's drop-in average, the current match price, or the paid row. */
  memberRateSource?: MemberRateSource | null;
  status: "pending" | "paid" | "disputed";
  // When a partner_weekly_payments row exists for this week, these
  // mirror the persisted row. When no row exists, status='pending'
  // and the rest are null.
  recordId: string | null;
  calculatedAmount: number | null; // snapshot at time of marking paid
  paidAt: string | null;
  paidNotes: string | null;
  disputeNote: string | null;
  disputedAt: string | null;
  // True for lump-sum historical settlements that predate the
  // weekly payment system. UI renders "Through <date>" instead of
  // "Week of <date>" and shows the qualifying-revenue cell as "—".
  isPreSystem: boolean;
};

export type PartnerPaymentInfo = {
  enabled: boolean; // payment_start_date is not null OR pre-system rows exist
  cadence: PartnerPaymentCadence;
  // Drives the payments-section subtitle copy. 'flat_percentage' →
  // "{pct}% of qualifying revenue"; 'per_match_minus_manager' →
  // "Match revenue minus manager pay".
  revenueModel: PartnerRevenueModel;
  // The dated successor, carried so the VIEW can label each period by the model that governed it
  // rather than by the partner's current terms. Null when no dated change is configured.
  revenueModelNext: PartnerRevenueModelNext | null;
  revenueModelFrom: string | null;
  perMatchFeeCents: number | null;
  revenueSharePct: number;
  paymentStartDate: string | null;
  paymentDayOfWeek: number;
  // First period boundary on or after payment_start_date. For weekly
  // cadence: YYYY-MM-DD of the first Sunday. For monthly cadence:
  // YYYY-MM-DD of the first day of the first qualifying calendar
  // month. Null when paymentStartDate is null.
  firstQualifyingPeriod: string | null;
  // Legacy alias kept so existing callers don't break — same value as
  // firstQualifyingPeriod for weekly partners.
  firstQualifyingSunday: string | null;
  weeklyPayments: PartnerWeeklyPayment[];
};

// Today as a UTC YYYY-MM-DD string. Uses UTC to match the Sunday-
// anchor logic, which also operates in UTC to avoid timezone drift
// across date boundaries.
function todayUtcYmd(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

// Ceil a YYYY-MM-DD date to the next Sunday (or itself if already
// Sunday). Returns YYYY-MM-DD.
function ceilToSunday(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  const dow = d.getUTCDay(); // 0=Sun..6=Sat
  if (dow === 0) return ymd;
  const daysToAdd = 7 - dow;
  d.setUTCDate(d.getUTCDate() + daysToAdd);
  return d.toISOString().slice(0, 10);
}

// Add N days to a YYYY-MM-DD date (UTC). Returns YYYY-MM-DD.
function addDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Ceil a YYYY-MM-DD to the next first-of-month (or itself if already
// the 1st). Used by the monthly-cadence first-period rule.
function ceilToMonthStart(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  const day = d.getUTCDate();
  if (day === 1) return ymd;
  d.setUTCMonth(d.getUTCMonth() + 1);
  d.setUTCDate(1);
  return d.toISOString().slice(0, 10);
}

// Last day of the month for a given first-of-month YYYY-MM-DD.
function lastDayOfMonth(monthStart: string): string {
  const d = new Date(`${monthStart}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  d.setUTCDate(0); // day 0 of next month = last day of current month
  return d.toISOString().slice(0, 10);
}

// First-of-next-month for monthly iteration.
function nextMonthStart(monthStart: string): string {
  const d = new Date(`${monthStart}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  d.setUTCDate(1);
  return d.toISOString().slice(0, 10);
}

// Manager-pay parameters for the per-match-minus-manager model. Passed
// through from PartnerConfig; only read when revenueModel is that model.
type PeriodCalcConfig = {
  revenueModel: PartnerRevenueModel;
  revenueSharePct: number;
  managerPayBase: number | null;
  managerPayHigh: number | null;
  managerPayThreshold: number | null;
  // The dated successor. Both or neither — the DB enforces it (migration 0150) and so does
  // modelForPeriod: half a rate change reads as configured and pays out the old terms forever.
  revenueModelNext?: PartnerRevenueModelNext | null;
  revenueModelFrom?: string | null;   // YYYY-MM-DD
  perMatchFeeCents?: number | null;
  /* ── THE DPP LIST PRICE, IN CENTS, RESOLVED BY THE CALLER ────────────────────────────────────
   * fin_venues.dpp_price for the partner's OWN venue, reached through partner_dashboards.venue_id.
   * partnerStats holds no FinanceData and must not acquire one, so the caller resolves it.
   *
   * NOT fin_pricing.dpp_price. MEASURED 2026-09-21: fin_pricing says $5 for Hattrick while 242 of
   * 283 priced September daily rows are $8 and the rest are exact multiples of $8. Every
   * fin_pricing row carries the same updated_at of 2026-04-25 and the table has no editor in the
   * app; fin_venues.dpp_price has one in Field Costs and agrees with the charges.
   *
   * THE TWO TABLES HAVE DIFFERENT ID SPACES. fin_pricing id 10 is ATH Pearland, fin_venues id 10
   * is PAC Global, and they coincide for Hattrick at id 3 only by luck. Resolve through venue_id
   * into fin_venues, never a bare id against whichever table is to hand.
   *
   * NULL IS NOT ZERO. A null here means the member component cannot be valued, and periodOwed
   * says so rather than adding $0 of member revenue to a partner's payment. */
  memberSpotRateCents?: number | null;
  matchList?: PartnerMatchRow[];
};

/* WHICH MODEL GOVERNS THIS PERIOD.
 *
 * YMD STRING COMPARISON, no Date parsing — this file's dates are local wall clock and a boundary
 * computed through new Date() is the same class of bug as billing an unplayed match.
 *
 * BOTH-OR-NEITHER, enforced here as well as in the database. A successor with no date, or a date
 * with no successor, is not "partially configured" — it is a rate change that does nothing while
 * looking done, so it is treated as absent rather than half-applied. */
/** Cancelled matches falling in the period. 0 when no match list was supplied — the figure is
 *  simply unavailable to that caller, never a fabricated zero shown beside a real count. */
function cancelledInPeriod(cfg: PeriodCalcConfig, periodStart: string, periodEnd: string): number {
  return (cfg.matchList ?? []).filter(
    (m) => m.cancelled && m.startYmd >= periodStart && m.startYmd <= periodEnd,
  ).length;
}

export function modelForPeriod(cfg: PeriodCalcConfig, periodStart: string): PartnerRevenueModelNext {
  const next = cfg.revenueModelNext ?? null;
  const from = cfg.revenueModelFrom ?? null;
  if (next == null || from == null) return cfg.revenueModel;
  return periodStart >= from ? next : cfg.revenueModel;
}

// Compute { qualifyingRevenue, owedAmount } for one [periodStart,
// periodEnd] window (YYYY-MM-DD inclusive). Shared by the weekly and
// monthly loops so both cadences support both revenue models.
//
// flat_percentage:
//   qualifying = DPP (DAILY PAID match_price_paid) + Private Rental gross
//   owed       = round(qualifying × revenueSharePct) / 100
//
// per_match_minus_manager (Crossbar Rowlett):
//   Group the period's active match rows by match_api_id (the stable
//   per-match key — two matches can share a start timestamp at one
//   field). For each match:
//     matchRevenue = sum of DAILY PAID match_price_paid  (DPP only;
//                    member/promo excluded, mirroring the flat model's
//                    qualifying-revenue definition)
//     managerPay   = managerPayHigh when capacity (max_player_count) ≥
//                    managerPayThreshold, else managerPayBase. Capacity-
//                    based so it reconciles with managerPayCompute.ts —
//                    the manager is paid on capacity (the tournament
//                    threshold, 25), not on who showed up.
//   qualifying = Σ matchRevenue;  owed = max(0, qualifying − Σ managerPay).
//   The $0 floor is applied ONCE at the monthly total, not per match: a
//   match whose own revenue is below its manager rate still contributes
//   its full manager-pay deduction to the month. The floor only keeps a
//   whole underwater month (like a low-turnout May) from going negative.
//   Private Rental does NOT participate (it has no match/capacity, so
//   the manager-pay subtraction is undefined for it). Crossbar has none.
// Additive breakdown the one-table partner dashboard renders. matches and
// managerPay are computed inside the owed calc anyway; surfacing them (without
// changing owedAmount/qualifyingRevenue) lets the table show the per-period
// match count and the manager-pay deduction — which is NOT recoverable as
// qualifying − owed once the $0 floor fires. managerPay is 0 for flat_percentage
// partners (that model has no manager-pay subtraction).
/* ── A PAID PERIOD IS PAID AT THE RATE IT WAS PAID AT ───────────────────────────────────────────
 *
 * fin_venues.dpp_price is one live config value, editable in Field Costs, with no history. If the
 * period's member term were recomputed from it on every render, an edit would silently re-value
 * every month that recomputes — including months already paid, on a page the partner reads.
 *
 * SO A ROW THAT CARRIES A FROZEN RATE IS AUTHORITATIVE and config is not consulted for it. The
 * count is frozen with it (migration 0189 constrains them both-or-neither) so the arithmetic on a
 * paid period can be re-derived from the row alone rather than trusted.
 *
 * A ROW WITHOUT ONE RECOMPUTES, which is every period before the freeze existed and every open
 * period. That is the intended direction: an open month should move as spots accrue.
 *
 * qualifyingRevenue AND owedAmount ARE REBUILT FROM THE FROZEN PAIR, not adjusted by a delta. The
 * non-member half is whatever periodOwed just computed; only the member term is replaced.
 */
function applyFrozenMemberRate(
  base: ReturnType<typeof periodOwed>,
  rec: PartnerWeeklyPaymentRecord | undefined,
  cfg: PeriodCalcConfig,
): ReturnType<typeof periodOwed> & { memberFrozen: boolean } {
  const frozenCents = rec?.member_spot_rate_cents ?? null;
  const frozenSpots = rec?.member_spots ?? null;
  if (frozenCents == null || frozenSpots == null) return { ...base, memberFrozen: false };
  const memberRevenue = (frozenSpots * frozenCents) / 100;
  const nonMember = base.qualifyingRevenue - (base.memberRevenue ?? 0);
  const qualifyingRevenue = nonMember + memberRevenue;
  return {
    ...base,
    qualifyingRevenue,
    owedAmount: Math.round(qualifyingRevenue * cfg.revenueSharePct) / 100,
    memberSpots: frozenSpots,
    memberRevenue,
    memberRateCents: frozenCents,
    // A frozen period is valued by definition; any live-config complaint is not its problem.
    memberUnvalued: null,
    memberRateSource: { kind: "frozen" },
    memberFrozen: true,
  };
}

/* ── WHERE A PERIOD'S MEMBER RATE CAME FROM (Ryan, 2026-10-02) ────────────────────────────────
 * Partner payouts no longer depend on a typed price. A member spot is valued at the AVERAGE ACTUAL
 * DROP-IN CHARGE per spot at the venue in the payout period — the played DAILY PAID rows of
 * mdapi_match_players, the very rows the partner's drop-in revenue is summed from, so the member
 * term and the drop-in term are priced from one source, pre-tax and per spot (a host's $16 row and
 * its guest's $0 row average to $8). With no drop-ins in the period it falls back to the venue's
 * CURRENT match price in mdapi (the next upcoming match with a price above $0). With neither, the
 * term is not valued and the period says so. A paid period keeps the rate frozen on its row.
 * NOT fin_txn: its charges carry 8.25% sales tax and are one row per checkout, not per spot. */
export type MemberRateSource =
  | { kind: "avg"; dropIns: number }
  | { kind: "current" }
  | { kind: "frozen" };

export function periodOwed(
  matchActive: PartnerRegRow[],
  finRevRows: PartnerExtraRevRow[],
  periodStart: string,
  periodEnd: string,
  cfg: PeriodCalcConfig,
): {
  qualifyingRevenue: number; owedAmount: number; matches: number; managerPay: number;
  matchesCancelled: number;
  /* THE MEMBER TERM, SURFACED SO IT CAN BE FROZEN AND ITEMISED. Null on every model that does not
   * value member spots, which is every model but one. */
  memberSpots: number | null;
  memberRevenue: number | null;
  memberRateCents: number | null;
  /* WHY THE MEMBER COMPONENT IS ABSENT, when it should have been present. A partner underpaid by
   * a silent $0 is worse than one who reads "not yet calculated", so this carries the reason to
   * the surface instead of letting a missing price look like a month with no members. */
  memberUnvalued: string | null;
  memberRateSource?: MemberRateSource | null;
} {
  const model = modelForPeriod(cfg, periodStart);

  /* ── PER-MATCH FEE ──────────────────────────────────────────────────────────────────────────
   * A flat fee for each match that ACTUALLY GOES AHEAD. Cancelled pays nothing; so does a match
   * that has not happened yet, which is the distinction payoutForMatch already draws and the one
   * that stops an open month reading as a bill.
   *
   * COUNTED OFF THE MATCH LIST, not off registrations — see PartnerMatchRow. Revenue is not part
   * of this model at all: qualifyingRevenue is still reported (the column exists and the partner
   * can see what the matches took) but it does not enter the payment.
   *
   * NO manager-pay deduction and no $0 floor: a fee cannot go negative. */
  if (model === "per_match_fee") {
    const feeCents = cfg.perMatchFeeCents ?? 0;
    const inPeriod = (cfg.matchList ?? []).filter(
      (m) => m.startYmd >= periodStart && m.startYmd <= periodEnd,
    );
    const billable = inPeriod.filter((m) => !m.cancelled && m.played);
    const cancelled = inPeriod.filter((m) => m.cancelled);
    // Revenue is still summed so the page can show what the played matches took, using the same
    // DAILY-PAID definition as every other model here.
    let qualifyingRevenue = 0;
    for (const r of matchActive) {
      const ymd = r.match_start.slice(0, 10);
      if (ymd < periodStart || ymd > periodEnd) continue;
      if (r.payment_type === "DAILY PAID") qualifyingRevenue += Number(r.match_price_paid ?? 0) || 0;
    }
    for (const x of finRevRows) {
      // Event bookings are in the roster above already, like DPP (Ryan, 2026-11-16).
      if (x.date >= periodStart && x.date <= periodEnd && x.type !== "DPP" && x.type !== "Event" && x.type !== "Membership") {
        qualifyingRevenue += Number(x.gross ?? 0) || 0;
      }
    }
    return {
      // The member term belongs to one model. Null is "this model does not value member spots",
      // never "it valued them at zero".
      memberSpots: null, memberRevenue: null, memberRateCents: null, memberUnvalued: null,
      qualifyingRevenue,
      owedAmount: Math.round(billable.length * feeCents) / 100,
      matches: billable.length,
      managerPay: 0,
      matchesCancelled: cancelled.length,
    };
  }

  if (model === "per_match_minus_manager") {
    const base = cfg.managerPayBase ?? 0;
    const high = cfg.managerPayHigh ?? base;
    // Missing threshold → no match ever clears it → always base rate.
    const threshold = cfg.managerPayThreshold ?? Number.POSITIVE_INFINITY;
    const byMatch = new Map<
      string,
      { dpRev: number; capacity: number | null }
    >();
    for (const r of matchActive) {
      const matchYmd = r.match_start.slice(0, 10);
      if (matchYmd < periodStart || matchYmd > periodEnd) continue;
      // Fall back to match_start if api id is absent (finance-built rows
      // that don't carry it); collisions there are acceptable since that
      // path isn't used by per-match partners today.
      const key =
        r.match_api_id != null ? `id:${r.match_api_id}` : `ts:${r.match_start}`;
      const g = byMatch.get(key) ?? { dpRev: 0, capacity: null };
      if (r.payment_type === "DAILY PAID") {
        g.dpRev += Number(r.match_price_paid ?? 0) || 0;
      }
      if (g.capacity == null && r.max_player_count != null) {
        g.capacity = r.max_player_count;
      }
      byMatch.set(key, g);
    }
    let qualifyingRevenue = 0;
    let totalManagerPay = 0;
    for (const g of byMatch.values()) {
      qualifyingRevenue += g.dpRev;
      const managerPay =
        g.capacity != null && g.capacity >= threshold ? high : base;
      totalManagerPay += managerPay;
    }
    // Floor once at the monthly total, not per match. A match whose own
    // DPP revenue is below its manager rate still contributes its full
    // manager-pay deduction to the month; the $0 floor exists only to stop
    // the whole period from going negative (e.g. an all-underwater month).
    const owed = Math.max(0, qualifyingRevenue - totalManagerPay);
    // Round to cents once at the end.
    return {
      // The member term belongs to one model. Null is "this model does not value member spots",
      // never "it valued them at zero".
      memberSpots: null, memberRevenue: null, memberRateCents: null, memberUnvalued: null,
      qualifyingRevenue,
      owedAmount: Math.round(owed * 100) / 100,
      matches: byMatch.size,
      managerPay: totalManagerPay,
      // Reported under every model once a match list is supplied — "6 played, 9 cancelled" is a
      // conversation worth having with a partner, not a figure to bury.
      matchesCancelled: cancelledInPeriod(cfg, periodStart, periodEnd),
    };
  }

  // flat_percentage (default), and flat_percentage_with_members
  /* dpRev IS DELIBERATELY UNCHANGED. It sums match_price_paid out of matchActive, which filters
   * only fake emails and MATCH-cancelled rows, so a PLAYER-cancelled daily booking is still in it
   * and still carries its price.
   *
   * THAT IS MOSTLY CORRECT AND PARTLY NOT, MEASURED 2026-09-21. A late cancel (inside 24 hours)
   * gets no credit, MatchDay keeps the money, and a 50% share of money actually collected is
   * right: $751.00 across the three flat-percentage partners, April to September. But a REFUNDED
   * cancellation also keeps its price here, because match_price_paid is amount/100 and never
   * subtracts a refund — $295.00 across the same three, $147.50 paid out at 50%, and April
   * through August are affected. PartnerDashboardView already tells the partner qualifying
   * revenue is "what players were charged, less any refunds", which is not true today.
   *
   * IT IS NOT FIXED HERE ON PURPOSE. Reducing a partner's future payments and reopening closed
   * months is its own decision, not a side effect of adding member spots. */
  let dpRev = 0;
  const flatMatches = new Set<string>();
  for (const r of matchActive) {
    if (r.payment_type !== "DAILY PAID") continue;
    const matchYmd = r.match_start.slice(0, 10);
    if (matchYmd < periodStart || matchYmd > periodEnd) continue;
    dpRev += Number(r.match_price_paid ?? 0) || 0;
    flatMatches.add(r.match_api_id != null ? `id:${r.match_api_id}` : `ts:${r.match_start}`);
  }
  let prRev = 0;
  for (const e of finRevRows) {
    if (e.type !== "Private Rental") continue;
    if (!e.date || e.date < periodStart || e.date > periodEnd) continue;
    prRev += Number(e.gross ?? 0) || 0;
  }

  /* ── THE THIRD TERM ──────────────────────────────────────────────────────────────────────────
   * PLAYED, NOT BOOKED. matchActive does NOT filter player-cancelled rows — isCanceled() exists in
   * this file and is used for the weekly display counts, never in here — so the filter is applied
   * explicitly. A member who booked and cancelled gave the pitch nothing, which is the same ruling
   * that landed for the Membership card in 842dac9, and the two must agree.
   *
   * GUEST ROWS ARE EXCLUDED TOO. A host buying a second seat produces a second row under their own
   * user_id at amount 0; it is one booking, not two members.
   *
   * payment_type IS READ, NEVER RE-DERIVED. derivePaymentType decides MEMBER against
   * FREE_NON_MEMBER using the membership windows, and a second implementation here would be the
   * one place those two could disagree. */
  const valuesMembers = model === "flat_percentage_with_members";
  let memberSpots: number | null = null;
  let memberRevenue: number | null = null;
  let memberRateCents: number | null = null;
  let memberUnvalued: string | null = null;
  let memberRateSource: MemberRateSource | null = null;
  if (valuesMembers) {
    memberSpots = 0;
    for (const r of matchActive) {
      if (r.payment_type !== "MEMBER") continue;
      const matchYmd = r.match_start.slice(0, 10);
      if (matchYmd < periodStart || matchYmd > periodEnd) continue;
      if (isCanceled(r)) continue;          // booked and cancelled: the pitch got nothing
      if (r.user_type === "GUEST") continue; // a host's second seat, not a second member
      memberSpots += 1;
    }
    /* THE RATE: the period's average actual drop-in charge per PLAYED spot, from the same rows and
     * the same DAILY PAID test as dpRev above, guests included (their $0 rows are what make a $16
     * host row average to $8 a spot). Whole cents, so a paid period's frozen rate re-derives. */
    let dropIns = 0, dropInSum = 0;
    for (const r of matchActive) {
      if (r.payment_type !== "DAILY PAID") continue;
      const matchYmd = r.match_start.slice(0, 10);
      if (matchYmd < periodStart || matchYmd > periodEnd) continue;
      if (isCanceled(r)) continue;          // a cancelled drop-in is not an actual charge
      dropIns += 1;
      dropInSum += Number(r.match_price_paid ?? 0) || 0;
    }
    const avgCents = dropIns > 0 ? Math.round((dropInSum / dropIns) * 100) : 0;
    const fallback = cfg.memberSpotRateCents;      // the venue's current match price, in cents
    let cents: number | null = null;
    if (avgCents > 0) { cents = avgCents; memberRateSource = { kind: "avg", dropIns }; }
    else if (fallback != null && Number.isFinite(fallback) && fallback > 0) { cents = fallback; memberRateSource = { kind: "current" }; }
    if (cents == null) {
      /* NOT $0 OF MEMBER REVENUE. The spots are counted and reported; the money is withheld with a
       * reason, so the surface can say "not yet calculated" instead of quietly paying nothing. */
      memberUnvalued = "No drop-ins this period and no current match price for this venue, so member spots could not be valued.";
    } else {
      memberRateCents = cents;
      memberRevenue = (memberSpots * cents) / 100;
    }
  }

  const qualifyingRevenue = dpRev + prRev + (memberRevenue ?? 0);
  return {
    qualifyingRevenue,
    owedAmount: Math.round(qualifyingRevenue * cfg.revenueSharePct) / 100,
    matches: flatMatches.size,
    managerPay: 0, // flat_percentage has no manager-pay subtraction
    matchesCancelled: cancelledInPeriod(cfg, periodStart, periodEnd),
    memberSpots, memberRevenue, memberRateCents, memberUnvalued, memberRateSource,
  };
}

// Generates partner payment rows for both weekly and monthly cadences.
// (Function name kept as-is to avoid touching every caller — name was
// already a misnomer once pre-system rows were added.)
//
// MONTHLY CADENCE
// ───────────────
// For monthly partners, partner_weekly_payments.week_start_date stores
// the FIRST DAY of the calendar month (e.g. 2026-04-01 for April
// 2026). Period = the full calendar month (1st → last day inclusive).
// Payments are sent on the 5th of the following month — so April's
// payment goes out May 5.
//
// First qualifying month = the first calendar month that *starts* on
// or after payment_start_date. payment_start_date='2026-05-05' means
// May 2026 doesn't qualify (May 1 < May 5); first qualifying = June.
// payment_start_date='2026-05-01' means May qualifies (May 1 = May 1).
//
// Past + current month only: rows for months whose first day is ≤
// today. Future months don't appear.
/* ── ONE PAYMENT BUILDER FOR EVERY SURFACE (Ryan, 2026-10-05) ───────────────────────────────────
 * The partner's own page (partnerDashboardData) and the admin Partner Dashboards route (the index
 * AND the mark-paid snapshot) each spelled out computeWeeklyPayments' arguments by hand, and the
 * route stopped at `records` — no `now`, no `matchList`. A per-match-fee period counts its billable
 * matches from the match list, so on the admin route Crossbar's August and September (per_match_fee
 * from August) computed $0, read "nothing owed", and vanished from the list. Every caller now goes
 * through THIS, with what fetchPartnerRows returned, so the arguments cannot drift apart again. */
export function partnerPaymentFor(
  partner: Pick<PartnerConfig, "revenueSharePct" | "paymentStartDate" | "paymentDayOfWeek" | "paymentCadence" | "revenueModel"
    | "managerPayBase" | "managerPayHigh" | "managerPayThreshold" | "revenueModelNext" | "revenueModelFrom" | "perMatchFeeCents">,
  fetched: { rows: PartnerRegRow[]; extra: PartnerExtraRevRow[]; matches: PartnerMatchRow[]; memberSpotRateCents?: number | null },
  records: PartnerWeeklyPaymentRecord[],
  now: Date,
): PartnerPaymentInfo {
  return computeWeeklyPayments(fetched.rows, fetched.extra, {
    revenueSharePct: partner.revenueSharePct,
    paymentStartDate: partner.paymentStartDate,
    paymentDayOfWeek: partner.paymentDayOfWeek,
    paymentCadence: partner.paymentCadence,
    revenueModel: partner.revenueModel,
    managerPayBase: partner.managerPayBase,
    managerPayHigh: partner.managerPayHigh,
    managerPayThreshold: partner.managerPayThreshold,
    revenueModelNext: partner.revenueModelNext,
    revenueModelFrom: partner.revenueModelFrom,
    perMatchFeeCents: partner.perMatchFeeCents,
    // fin_venues.dpp_price for this partner's own venue, resolved by fetchPartnerRows.
    memberSpotRateCents: fetched.memberSpotRateCents ?? null,
  }, records, now, fetched.matches);
}

export function computeWeeklyPayments(
  matchRows: PartnerRegRow[],
  finRevRows: PartnerExtraRevRow[],
  config: {
    revenueSharePct: number;
    paymentStartDate: string | null;
    paymentDayOfWeek: number;
    paymentCadence?: PartnerPaymentCadence;
    // Optional so existing callers default to the flat model unchanged.
    revenueModel?: PartnerRevenueModel;
    managerPayBase?: number | null;
    managerPayHigh?: number | null;
    managerPayThreshold?: number | null;
    // The dated successor model (migration 0150). Optional for the same reason: a caller that
    // does not supply it gets today's behaviour exactly.
    revenueModelNext?: PartnerRevenueModelNext | null;
    revenueModelFrom?: string | null;
    perMatchFeeCents?: number | null;
    /* fin_venues.dpp_price for THIS partner's venue, in cents, resolved by the caller through
     * partner_dashboards.venue_id. Optional so every existing caller is untouched; a caller that
     * omits it on a member-spot partner gets "could not be valued", never $0. */
    memberSpotRateCents?: number | null;
  },
  records: PartnerWeeklyPaymentRecord[] = [],
  now: Date = new Date(),
  /* THE MATCH LIST, separate from the registration rows. Last and optional so every existing
   * caller is untouched; the fee model is the only one that requires it, and without it a fee
   * period bills nothing rather than guessing from registrations. */
  matchList: PartnerMatchRow[] = [],
): PartnerPaymentInfo {
  const cadence: PartnerPaymentCadence = config.paymentCadence ?? "weekly";
  const revenueModel: PartnerRevenueModel =
    config.revenueModel ?? "flat_percentage";
  const calcConfig: PeriodCalcConfig = {
    revenueModel,
    revenueSharePct: config.revenueSharePct,
    managerPayBase: config.managerPayBase ?? null,
    managerPayHigh: config.managerPayHigh ?? null,
    managerPayThreshold: config.managerPayThreshold ?? null,
    revenueModelNext: config.revenueModelNext ?? null,
    revenueModelFrom: config.revenueModelFrom ?? null,
    perMatchFeeCents: config.perMatchFeeCents ?? null,
    memberSpotRateCents: config.memberSpotRateCents ?? null,
    matchList,
  };

  // Pre-system rows are cadence-agnostic — they represent historical
  // lump sums regardless of how the partner is currently paid.
  const preSystemRecords = records.filter((r) => r.is_pre_system_settlement);
  const preSystemRows: PartnerWeeklyPayment[] = preSystemRecords
    .slice()
    .sort((a, b) => a.week_start_date.localeCompare(b.week_start_date))
    .map((r) => ({
      weekStartDate: r.week_start_date,
      weekEndDate: r.week_start_date,
      qualifyingRevenue: 0,
      owedAmount: r.calculated_amount,
      matches: 0,
      managerPay: 0,
      status: r.status,
      recordId: r.id,
      calculatedAmount: r.calculated_amount,
      paidAt: r.paid_at,
      paidNotes: r.paid_notes,
      disputeNote: r.dispute_note,
      disputedAt: r.disputed_at,
      isPreSystem: true,
    }));

  if (!config.paymentStartDate) {
    return {
      enabled: preSystemRows.length > 0,
      cadence,
      revenueModel,
      revenueModelNext: config.revenueModelNext ?? null,
      revenueModelFrom: config.revenueModelFrom ?? null,
      perMatchFeeCents: config.perMatchFeeCents ?? null,
      revenueSharePct: config.revenueSharePct,
      paymentStartDate: null,
      paymentDayOfWeek: config.paymentDayOfWeek,
      firstQualifyingPeriod: null,
      firstQualifyingSunday: null,
      weeklyPayments: preSystemRows,
    };
  }

  const today = todayUtcYmd(now);
  const matchActive = matchRows.filter(
    (r) => !isFakePlayerEmail(r.email) && !r.match_canceled,
  );
  const generatedRecords = records.filter((r) => !r.is_pre_system_settlement);
  const recordByPeriod = new Map<string, PartnerWeeklyPaymentRecord>();
  for (const rec of generatedRecords) recordByPeriod.set(rec.week_start_date, rec);

  const generatedRows: PartnerWeeklyPayment[] = [];
  let firstQualifyingPeriod: string;

  if (cadence === "monthly") {
    firstQualifyingPeriod = ceilToMonthStart(config.paymentStartDate);
    let cursor = firstQualifyingPeriod;
    while (cursor <= today) {
      const monthEnd = lastDayOfMonth(cursor);
      const base = periodOwed(
        matchActive,
        finRevRows,
        cursor,
        monthEnd,
        calcConfig,
      );
      const rec = recordByPeriod.get(cursor);
      const { qualifyingRevenue, owedAmount, matches, managerPay, matchesCancelled, ...mem } =
        applyFrozenMemberRate(base, rec, calcConfig);
      generatedRows.push({
        weekStartDate: cursor,
        weekEndDate: monthEnd,
        qualifyingRevenue,
        owedAmount,
        matches,
        managerPay,
        matchesCancelled,
        ...mem,
        status: rec?.status ?? "pending",
        recordId: rec?.id ?? null,
        calculatedAmount: rec?.calculated_amount ?? null,
        paidAt: rec?.paid_at ?? null,
        paidNotes: rec?.paid_notes ?? null,
        disputeNote: rec?.dispute_note ?? null,
        disputedAt: rec?.disputed_at ?? null,
        isPreSystem: false,
      });
      cursor = nextMonthStart(cursor);
    }
  } else {
    firstQualifyingPeriod = ceilToSunday(config.paymentStartDate);
    let cursor = firstQualifyingPeriod;
    while (cursor <= today) {
      const weekEnd = addDays(cursor, 6);
      const base = periodOwed(
        matchActive,
        finRevRows,
        cursor,
        weekEnd,
        calcConfig,
      );
      const rec = recordByPeriod.get(cursor);
      const { qualifyingRevenue, owedAmount, matches, managerPay, matchesCancelled, ...mem } =
        applyFrozenMemberRate(base, rec, calcConfig);
      generatedRows.push({
        weekStartDate: cursor,
        weekEndDate: weekEnd,
        qualifyingRevenue,
        owedAmount,
        matches,
        managerPay,
        matchesCancelled,
        ...mem,
        status: rec?.status ?? "pending",
        recordId: rec?.id ?? null,
        calculatedAmount: rec?.calculated_amount ?? null,
        paidAt: rec?.paid_at ?? null,
        paidNotes: rec?.paid_notes ?? null,
        disputeNote: rec?.dispute_note ?? null,
        disputedAt: rec?.disputed_at ?? null,
        isPreSystem: false,
      });
      cursor = addDays(cursor, 7);
    }
  }

  return {
    enabled: true,
    cadence,
    revenueModel,
    revenueModelNext: config.revenueModelNext ?? null,
    revenueModelFrom: config.revenueModelFrom ?? null,
    perMatchFeeCents: config.perMatchFeeCents ?? null,
    revenueSharePct: config.revenueSharePct,
    paymentStartDate: config.paymentStartDate,
    paymentDayOfWeek: config.paymentDayOfWeek,
    firstQualifyingPeriod,
    firstQualifyingSunday: firstQualifyingPeriod, // legacy alias
    weeklyPayments: [...preSystemRows, ...generatedRows],
  };
}

// Forward-looking alias. New callers should prefer this name; existing
// callers continue to use computeWeeklyPayments for now.
export const computePartnerPayments = computeWeeklyPayments;

// Look up the partner-payout cost for a given profit_share venue and
// month. Reads from the pre-computed map on FinanceData (built once at
// data-load in useFinanceData.ts; see buildPartnerPayoutsByVenueMonth).
//
// Returns null when no enabled partner_dashboards row exists for the
// venue — caller (autoCost / venueRealizedCostFor) uses that signal
// to surface a "No partner dashboard configured" hint rather than
// silently returning $0. Returns 0 when the dashboard exists but the
// month has no qualifying revenue yet (correct semantics for a
// future month or a month that hasn't filled in).
//
// IMPORTANT: this helper assumes the venue's billing_type === 'profit_share'.
// Callers must gate on that first; otherwise the lookup may misattribute
// payout to venues using other billing models.
export function partnerPaymentOwedForMonth(
  partnerDashboards: PartnerConfig[],
  partnerPayoutsByVenueMonth: Map<string, number>,
  venueId: number,
  month: string,
): number | null {
  const hasDashboard = partnerDashboards.some((d) => d.venueId === venueId);
  if (!hasDashboard) return null;
  return partnerPayoutsByVenueMonth.get(`${venueId}|${month}`) ?? 0;
}

// Build the per-(venue, month) payout map for use in finance cost
// calc. Loops every profit_share venue (plus per_match venues on the
// per_match_minus_manager model, e.g. Crossbar) that has an enabled dashboard,
// runs the same computeWeeklyPayments calc the partner dashboard page
// renders, and aggregates the per-row owedAmount into a month bucket
// keyed `${venueId}|${monthLabel}` (e.g. "10|Apr 2026").
//
// Weekly cadence: a week's payout lands in the bucket for its
// weekStartDate's calendar month (matches how the dashboard table
// displays each week). Cross-month weeks (e.g. Mar 29 → Apr 4 with
// weekStartDate Mar 29) bucket into March — consistent with the
// dashboard's column-by-week-start convention.
//
// Monthly cadence: weekStartDate is YYYY-MM-01, so it lands cleanly
// in the corresponding month bucket.
//
// matchRegs + finRevRows are the already-loaded quarter window from
// useFinanceData. We filter per-venue in-memory rather than re-
// querying the DB.
export function buildPartnerPayoutsByVenueMonth(
  dashboards: PartnerConfig[],
  venues: { id: number; venue_name: string; billing_type: string }[],
  venueFields: Map<number, number>,
  matchRegs: Array<{
    field_id: number | null;
    match_start: string;
    match_canceled: boolean;
    player_canceled_at: string | null;
    payment_type: string | null;
    promocode: string | null;
    match_price_paid: number;
    user_id: string;
    email: string | null;
    field: string;
    user_type: string | null;
    // Required for per_match_minus_manager: periodOwed groups revenue by
    // match_api_id and picks the manager rate from max_player_count vs
    // the capacity threshold. flat_percentage partners ignore both.
    match_api_id?: number;
    max_player_count?: number | null;
    /* THESE THREE ARE LOAD-BEARING and were not in this list, which is what made the first cut of
     * the dispatch return $0.00 for both non-standard partners. Without match_end_utc no match ever
     * reads as PLAYED, so payoutForMatch zeroes every one of them and the per-match fee bills
     * nothing. paid_status and refunded drive rosterRowCounts / earnedRevenue — the difference
     * between a seat and a payment. */
    match_end_utc?: string | null;
    paid_status?: string | null;
    refunded?: boolean;
  }>,
  finRevRows: Array<{
    date: string;
    type: string;
    gross: number;
    source: string;
    venue: string | null;
    notes: string | null;
  }>,
  now: Date = new Date(),
): Map<string, number> {
  const map = new Map<string, number>();
  for (const dash of dashboards) {
    const venue = venues.find((v) => v.id === dash.venueId);
    if (!venue) continue;
    // profit_share venues, plus per_match venues whose dashboard uses the
    // per_match_minus_manager model (Crossbar Rowlett — billed per_match
    // but paid match-revenue-minus-manager). Both need their owed in the
    // payout map so Finance Cities / Field Ranking read the same number
    // the partner dashboard shows.
    const isPerMatchMinusManager =
      dash.revenueModel === "per_match_minus_manager";
    if (venue.billing_type !== "profit_share" && !isPerMatchMinusManager) {
      continue;
    }

    // Filter match registrations to this venue via the mdapi field_id
    // → fin_venues.id mapping (PR-E semantics). More reliable than the
    // ILIKE-on-field_title pattern fetchPartnerRows uses.
    const venueRegs: PartnerRegRow[] = matchRegs
      .filter((r) => r.field_id != null && venueFields.get(r.field_id) === venue.id)
      .map((r) => ({
        user_id: r.user_id,
        email: r.email,
        field: r.field,
        match_start: r.match_start,
        match_canceled: r.match_canceled,
        player_canceled_at: r.player_canceled_at,
        payment_type: r.payment_type,
        promocode: r.promocode,
        match_price_paid: r.match_price_paid,
        user_type: r.user_type,
        match_api_id: r.match_api_id,
        max_player_count: r.max_player_count,
        match_end_utc: r.match_end_utc ?? null,
        paid_status: r.paid_status ?? null,
        refunded: r.refunded,
      }));

    // Filter fin_revenue rows: venue name match (case-insensitive
    // includes, matching the dashboard's ILIKE), exclude PROJECTION
    // bootstrap rows, exclude DPP/Membership types (already double-
    // counted via match registrations).
    const venueNameLower = venue.venue_name.toLowerCase();
    const venueExtra: PartnerExtraRevRow[] = finRevRows
      .filter((r) => {
        if (!r.venue) return false;
        if (!r.venue.toLowerCase().includes(venueNameLower)) return false;
        if (r.source === "PROJECTION") return false;
        if (r.type === "DPP" || r.type === "Event" || r.type === "Membership") return false; // Event: counted like DPP (2026-11-16)
        return true;
      })
      .map((r) => ({
        date: r.date,
        type: r.type,
        gross: r.gross,
        source: r.source,
        notes: r.notes,
      }));

    /* ── DISPATCH ON payout_model, THE SAME WAY buildPartnerDashboardData DOES ──────────────────
     *
     * THIS ARGUMENT LIST USED TO BE FIXED, and that was the whole defect. It could express exactly
     * one deal — flat_percentage at revenue_share_pct — so any partner on a different model was
     * computed on terms that were not theirs, silently, on every internal surface.
     *
     * PARMER IS WHAT IT COST. Its payout_model is RENTAL_PLUS_PROFIT_SHARE ($160 rental + 40% of
     * the pool) but its row still carries the seed values revenue_model='flat_percentage' and
     * revenue_share_pct=50. The dashboard branched on payout_model and showed $2,006.00; THIS
     * function read the stale columns and produced 50% x $3,630 = $1,815.00 — and Field Costs,
     * Cities, Cost, Revenue and Cash Flow all read THIS one. Austin's August field cost was
     * understated by $191 everywhere except the page the partner sees.
     *
     * CROSSBAR WAS THE SAME SHAPE for a different reason: 0150's dated model lives in
     * revenueModelNext / revenueModelFrom / perMatchFeeCents, none of which were passed, so August
     * computed on the OLD revenue-minus-manager terms — $722 here against $600 on the dashboard.
     *
     * SO IT CALLS THE DASHBOARD'S OWN FUNCTIONS. buildRentalDashboard for the rental model, not a
     * reimplementation of payoutForMatch — two implementations is exactly what produced this, and a
     * third would produce the next one. partner-payout-parity-test.ts then requires every partner
     * to agree across both paths, so a new non-standard deal fails the gate instead of quietly
     * misstating a city. */
    const rentalParams = rentalParamsOf(dash);
    if (rentalParams) {
      const rental = buildRentalDashboard(venueRegs, rentalParams, {
        partnerName: dash.partnerName, venue: venue.venue_name,
        spotPriceCents: dash.spotPriceCents, nowMs: now.getTime(),
        // The city cost figure must follow the same formula the partner is actually paid on.
        payoutModel: dash.payoutModel,
      });
      /* payoutForMatch already zeroes a match that is CANCELLED or NOT YET PLAYED, deciding
       * `played` from the match's true end instant — so the "a scheduled match cannot generate a
       * cost" rule is satisfied here by construction rather than by a second filter. */
      for (const mo of rental.months) {
        const label = monthLabelFromYmd(`${mo.ym}-01`);
        if (!label) continue;
        const key = `${venue.id}|${label}`;
        map.set(key, (map.get(key) ?? 0) + mo.totals.partnerTotalCents / 100);
      }
      continue;
    }

    // per_match_minus_manager (Crossbar Rowlett) now flows through here
    // too — venueRegs carry match_api_id + max_player_count (threaded via
    // the matchRegs param above), so periodOwed groups revenue by match
    // and picks the capacity-based manager rate, matching the partner
    // dashboard's computeWeeklyPayments exactly.
    const payout = computeWeeklyPayments(
      venueRegs,
      venueExtra,
      {
        revenueSharePct: dash.revenueSharePct,
        paymentStartDate: dash.paymentStartDate,
        paymentDayOfWeek: dash.paymentDayOfWeek,
        paymentCadence: dash.paymentCadence,
        revenueModel: dash.revenueModel,
        managerPayBase: dash.managerPayBase,
        managerPayHigh: dash.managerPayHigh,
        managerPayThreshold: dash.managerPayThreshold,
        // 0150's DATED MODEL. Omitted before, which is why Crossbar's August read $722 here and
        // $600 on the dashboard — the shared path computed it on the superseded terms.
        revenueModelNext: dash.revenueModelNext,
        revenueModelFrom: dash.revenueModelFrom,
        perMatchFeeCents: dash.perMatchFeeCents,
      },
      [], // no persisted records needed for cost calc
      now,
      // The per-match FEE bills matches, not registrations, so it needs the match list. Derived
      // from the same venueRegs rather than a second fetch: one row per distinct match, with
      // `played` from the true end instant, never match_start (wall clock wearing a Z).
      matchListFromRegs(venueRegs, now),
    );

    // Bucket each row's owedAmount by the calendar month of its
    // weekStartDate. Skip pre-system lump-sum rows — those represent
    // historical settlements that pre-date the system, not ongoing
    // cost. Pre-cutover months keep their existing override-driven
    // cost; the recompute only owns post-cutover months.
    for (const row of payout.weeklyPayments) {
      if (row.isPreSystem) continue;
      const monthLabel = monthLabelFromYmd(row.weekStartDate);
      if (!monthLabel) continue;
      const key = `${venue.id}|${monthLabel}`;
      map.set(key, (map.get(key) ?? 0) + row.owedAmount);
    }
  }
  return map;
}

const PAYOUT_MONTH_LABELS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

// "2026-04-01" → "Apr 2026". UTC parse to match the rest of the
// partner-payment date math.
function monthLabelFromYmd(ymd: string): string {
  if (!ymd || ymd.length < 7) return "";
  const d = new Date(`${ymd}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return "";
  return `${PAYOUT_MONTH_LABELS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
