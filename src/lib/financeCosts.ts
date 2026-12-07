// Shared, override-aware venue cost helpers. The Field Costs page, Monthly
// Cash Flow, City P&L cards, Field Ranking and hero metrics all derive
// venue-side cost numbers from here so an override flips a single source of
// truth.

import type {
  FinanceData,
  FinVenue,
  FinVenueCostOverride,
  FinMasterSchedule,
} from "./useFinanceData";
import type { Q2Month } from "./financeStats";
import { COMBINE_BY_NAME, SC_TOURNAMENT_THRESHOLD, getLegLabel, groupVenues, type VenueGroup } from "./venueGroups";
import { isCityHidden } from "./types";
import { partnerPaymentOwedForMonth } from "./partnerStats";
import { dayRange, rateForYmd, type DayRate } from "./venuePay";

// A schedule row that is a special EVENT (tournament/combine) carries NO venue
// cost — Ryan's decision. Every cost-count site consults this flag, so cost is
// excluded because the match is an event, never by making the match venue-less
// (the row keeps its venue_id for every non-cost consumer). Feeds both
// masterSchedule and cancelledSchedule, so it is the including-cancelled removal.
export function isEventSchedule(s: { category: string }): boolean {
  return s.category === "event";
}

export type VenueCostKind =
  | "override"
  | "per_match"
  | "per_match_minus_manager"
  | "monthly_flat"
  | "profit_share"
  | "needs_override"
  | "unknown";

// Crossbar Rowlett's model: it's billed as `per_match` with a null rate,
// but its cost is the partner-dashboard "owed" — match revenue minus a
// per-match manager fee, floored at $0 monthly. That owed comes from the
// same computeWeeklyPayments the partner page renders (via
// partnerPaymentOwedForMonth), so Finance Cities / Field Ranking can't
// drift from the dashboard. Returns null when the venue has no
// per_match_minus_manager dashboard (i.e. every other venue), so callers
// fall through to their normal per_match / cost_per_match logic.
export function perMatchMinusManagerOwed(
  data: FinanceData,
  venueId: number,
  month: Q2Month,
): number | null {
  const dash = data.partnerDashboards.find((d) => d.venueId === venueId);
  if (dash?.revenueModel !== "per_match_minus_manager") return null;
  return (
    partnerPaymentOwedForMonth(
      data.partnerDashboards,
      data.partnerPayoutsByVenueMonth,
      venueId,
      month,
    ) ?? 0
  );
}

export type VenueCostInfo = {
  amount: number;
  kind: VenueCostKind;
  matchCount: number;
  totalHours: number;
  formula: string;
  source: string;
  override: FinVenueCostOverride | null;
};

export function findOverride(
  data: FinanceData,
  venueId: number,
  month: Q2Month,
): FinVenueCostOverride | null {
  return (
    data.overrides.find((o) => o.venue_id === venueId && o.month === month) ??
    null
  );
}

function venueMatchCount(
  data: FinanceData,
  venue: FinVenue,
  month: Q2Month,
): number {
  // Cost-driving count: alive matches in masterSchedule plus cancelled
  // matches the venue charges for (only when venue.charge_on_cancel is
  // true). venue_id pre-resolved on both arrays in useFinanceData,
  // split-rate routing included.
  // ONE RESERVATION PER TIME SLOT (fin_venues.bills_per_reservation, migration 0129).
  //
  // Where a venue books the PITCH rather than the fixture, two matches in one slot are one thing
  // we pay for. With the flag on this counts DISTINCT (field, date, time) instead of rows — a
  // distinct count, never a halving: Westlake has slots carrying three and four matches and ÷2
  // would be wrong on every one of them.
  //
  // THE KEY IS ALREADY WALL-CLOCK. match_date and match_time are built in useFinanceData by
  // reading the mdapi timestamp back through UTC accessors, which on a wall-clock-stamped-Z value
  // returns the hour on the pitch. Verified against the veoSchedule.ts:15 local parse over 234
  // Westlake rows: identical on every one. Nothing here re-parses a date string, so no drift can
  // split one slot into two.
  //
  // CHARGE-ON-CANCEL IS UNCHANGED. A cancelled match inside a collapsed slot does not create a
  // second reservation — it joins the same key, which is why the cancelled pass adds to the SAME
  // set rather than a separate counter.
  return chargedUnitCount(data, venue, month);
}

/**
 * THE ONE PLACE A VENUE'S COST-DRIVING UNIT COUNT IS DERIVED.
 *
 * Two cost paths need it and must never disagree:
 *   · financeCosts.venueMatchCount → canonicalVenueCost → the Field Costs page, OpEx, Cash Flow
 *   · financeStats.venueChargedMatchCountFor → groupPerMatchCostFor → the Cost page, Field Ranking
 * Both call THIS. Implementing the collapse twice is how the two pages would drift by exactly the
 * amount the flag is supposed to remove.
 *
 * FLAG OFF: a count of schedule ROWS, which is what both paths have always done.
 * FLAG ON:  a count of DISTINCT (field, date, time) slots — a set, never a halving, because
 *           Westlake carries slots with three and four matches at one time.
 *
 * THE CANCELLED PASS ADDS TO THE SAME SET. A cancelled match sitting in a collapsed slot is not a
 * second reservation; it is the same booking. That is why this cannot be two counters summed.
 *
 * THE KEY IS ALREADY WALL CLOCK. match_date / match_time are built in useFinanceData by reading a
 * Z-stamped wall-clock timestamp back through UTC accessors, which returns the hour on the pitch —
 * verified identical to the veoSchedule.ts:15 local parse across 234 Westlake rows. Nothing here
 * re-parses a date string, so an hour's drift cannot split one slot into two.
 */
export function chargedUnitCount(
  data: FinanceData,
  venue: FinVenue,
  month: Q2Month,
  /** Optional realized-through filter, mirroring the realized cost lenses. */
  keep?: (s: FinMasterSchedule) => boolean,
): number {
  const perReservation = venue.bills_per_reservation === true;
  const slots = perReservation ? new Set<string>() : null;
  const slotKey = (s: FinMasterSchedule) =>
    `${s.mdapi_field_id ?? "?"}|${s.match_date}|${s.match_time}`;

  let n = 0;
  const take = (s: FinMasterSchedule) => {
    if (slots) slots.add(slotKey(s)); else n += 1;
  };
  for (const s of data.masterSchedule) {
    if (isEventSchedule(s)) continue;
    if (s.venue_id === venue.id && s.month === month && (!keep || keep(s))) take(s);
  }
  if (venue.charge_on_cancel) {
    for (const s of data.cancelledSchedule) {
      if (isEventSchedule(s)) continue;
      if (s.venue_id === venue.id && s.month === month && (!keep || keep(s))) take(s);
    }
  }
  return slots ? slots.size : n;
}

/* ── WHAT A VENUE-MONTH COSTS, MATCH BY MATCH (Field Costs v2, migration 0201) ──────────────────
 * The same rows chargedUnitCount counts — alive matches, plus charged cancellations, slot-collapsed
 * where the venue still carries the reservation flag — but each one priced at the rate for ITS
 * weekday. With no rate_days every match is `single`, so the sum is exactly count × single and
 * nothing that had one rate moves. Used for what is billed (per_match_rate) and for Cities'
 * normalized cost (cost_per_match); the caller names which single rate applies. */
export function chargedAmount(
  data: FinanceData,
  venue: FinVenue,
  month: Q2Month,
  single: number | null,
  keep?: (s: FinMasterSchedule) => boolean,
): number {
  const rates: DayRate[] | null = venue.rate_days ?? null;
  if (!rates) return chargedUnitCount(data, venue, month, keep) * (single ?? 0);
  const perReservation = venue.bills_per_reservation === true;
  const slots = new Map<string, number>();
  let total = 0;
  const take = (s: FinMasterSchedule) => {
    const r = rateForYmd(rates, single, s.match_date);
    if (perReservation) slots.set(`${s.mdapi_field_id ?? "?"}|${s.match_date}|${s.match_time}`, r);
    else total += r;
  };
  for (const s of data.masterSchedule) {
    if (isEventSchedule(s)) continue;
    if (s.venue_id === venue.id && s.month === month && (!keep || keep(s))) take(s);
  }
  if (venue.charge_on_cancel) {
    for (const s of data.cancelledSchedule) {
      if (isEventSchedule(s)) continue;
      if (s.venue_id === venue.id && s.month === month && (!keep || keep(s))) take(s);
    }
  }
  if (perReservation) for (const r of slots.values()) total += r;
  return Math.round(total * 100) / 100;
}

/* ── THE SAME MONTH, SPLIT AT "NOW" (Field Costs: "$540 ran so far · $900 scheduled") ────────────
 * Walks exactly the rows chargedAmount prices, at exactly the same rate, and files each priced unit
 * on one side of the kicked-off cut. ONE walk, not chargedAmount run twice with opposite filters:
 * a reservation slot holding one played and one future match would be counted on both sides by two
 * filtered runs. A slot is "ran" once ANY of its matches has kicked off — the pitch was taken.
 *
 * `kicked` is the caller's fieldEconomics.hasKickedOff (passed in: fieldEconomics imports this
 * file). It must read start_utc_ms, never match_date / match_time — those are wall clock. */
export function chargedAmountSplit(
  data: FinanceData,
  venue: FinVenue,
  month: Q2Month,
  single: number | null,
  kicked: (s: FinMasterSchedule) => boolean,
): { ran: number; scheduled: number; ranUnits: number; scheduledUnits: number } {
  const rates: DayRate[] | null = venue.rate_days ?? null;
  const perReservation = venue.bills_per_reservation === true;
  const slots = new Map<string, { r: number; ran: boolean }>();
  let ran = 0, scheduled = 0, ranUnits = 0, scheduledUnits = 0;
  const take = (s: FinMasterSchedule) => {
    const r = rates ? rateForYmd(rates, single, s.match_date) : (single ?? 0);
    const k = kicked(s);
    if (perReservation) {
      const key = `${s.mdapi_field_id ?? "?"}|${s.match_date}|${s.match_time}`;
      const prev = slots.get(key);
      slots.set(key, { r: prev ? prev.r : r, ran: (prev?.ran ?? false) || k });
    } else if (k) { ran += r; ranUnits += 1; }
    else { scheduled += r; scheduledUnits += 1; }
  };
  for (const s of data.masterSchedule) {
    if (isEventSchedule(s)) continue;
    if (s.venue_id === venue.id && s.month === month) take(s);
  }
  if (venue.charge_on_cancel) {
    for (const s of data.cancelledSchedule) {
      if (isEventSchedule(s)) continue;
      if (s.venue_id === venue.id && s.month === month) take(s);
    }
  }
  for (const v of slots.values()) {
    if (v.ran) { ran += v.r; ranUnits += 1; } else { scheduled += v.r; scheduledUnits += 1; }
  }
  return { ran: Math.round(ran * 100) / 100, scheduled: Math.round(scheduled * 100) / 100, ranUnits, scheduledUnits };
}

/** "4 Mon–Thu × $0 + 13 Fri–Sun × $140" — the formula for a multi-rate month, counted on the same
 *  rows chargedAmount prices. Null for a single-rate venue (the caller prints "N × $rate"). */
export function chargedFormulaByRate(data: FinanceData, venue: FinVenue, month: Q2Month): string | null {
  const rates = venue.rate_days ?? null;
  if (!rates || rates.length < 2) return null;
  const counts = rates.map(() => 0);
  const add = (s: FinMasterSchedule) => {
    const wd = (new Date(`${s.match_date}T00:00:00Z`).getUTCDay() + 6) % 7;
    const i = rates.findIndex((r) => r.days.includes(wd));
    if (i >= 0) counts[i] += 1;
  };
  for (const s of data.masterSchedule) {
    if (isEventSchedule(s)) continue;
    if (s.venue_id === venue.id && s.month === month) add(s);
  }
  if (venue.charge_on_cancel) {
    for (const s of data.cancelledSchedule) {
      if (isEventSchedule(s)) continue;
      if (s.venue_id === venue.id && s.month === month) add(s);
    }
  }
  const money = (v: number) => `$${(Math.round(v * 100) / 100).toLocaleString("en-US")}`;
  return rates.map((r, i) => `${counts[i]} ${dayRange(r.days)} × ${money(r.v)}`).join(" + ");
}

/**
 * The RAW match count for a venue-month, ignoring the reservation flag. The page shows both
 * numbers — "12 · 8 reservations" — so the collapse can never quietly produce a figure smaller
 * than the match count implies.
 */
export function venueRawMatchCount(
  data: FinanceData,
  venue: FinVenue,
  month: Q2Month,
): number {
  let n = 0;
  for (const s of data.masterSchedule) {
    if (isEventSchedule(s)) continue;
    if (s.venue_id === venue.id && s.month === month) n += 1;
  }
  if (venue.charge_on_cancel) {
    for (const s of data.cancelledSchedule) {
      if (isEventSchedule(s)) continue;
      if (s.venue_id === venue.id && s.month === month) n += 1;
    }
  }
  return n;
}

function autoCost(
  data: FinanceData,
  venue: FinVenue,
  month: Q2Month,
): VenueCostInfo {
  // per_match_minus_manager (Crossbar Rowlett): cost is the partner
  // dashboard's owed, not matchCount × rate. Checked before billing_type
  // because the venue is stored as `per_match` (with a null rate) — the
  // model lives on its partner dashboard, not on billing_type.
  const pmm = perMatchMinusManagerOwed(data, venue.id, month);
  if (pmm != null) {
    return {
      amount: pmm,
      kind: "per_match_minus_manager",
      matchCount: venueMatchCount(data, venue, month),
      totalHours: 0,
      formula:
        pmm === 0
          ? "Match revenue below manager cost this month"
          : "Match revenue minus manager pay",
      source: "Partner dashboard payout",
      override: null,
    };
  }
  if (venue.billing_type === "per_match") {
    const matchCount = venueMatchCount(data, venue, month);
    // per_match_rate ONLY — not cost_per_match. The two columns are two different models, not one
    // fact entered twice: per_match_rate is what the venue INVOICES per match, cost_per_match is
    // the operator's normalized per-match unit cost (see legPerMatchUnitCost in financeStats).
    // A venue with per_match_rate = null does not invoice per match — it lump-sums, and those
    // lumps arrive as fin_venue_cost_overrides. So $0 here in a month with no override is the
    // as-billed truth: no invoice landed. Reading cost_per_match in as-billed mode would
    // manufacture an invoice that was never sent.
    const rate = venue.per_match_rate ?? 0;
    // BY WEEKDAY when the venue has day-of-week rates (0201); otherwise exactly count × rate.
    const amount = venue.rate_days ? chargedAmount(data, venue, month, venue.per_match_rate) : matchCount * rate;
    const byRate = chargedFormulaByRate(data, venue, month);
    return {
      amount,
      kind: "per_match",
      matchCount,
      totalHours: 0,
      formula:
        matchCount > 0
          ? byRate ?? (venue.bills_per_reservation === true
              // BOTH NUMBERS, ALWAYS. The collapse must never render a figure smaller than the
              // match count implies without saying where the difference went.
              ? `${matchCount} ${matchCount === 1 ? "reservation" : "reservations"} × $${rate} = $${(matchCount * rate).toLocaleString()} · ${venueRawMatchCount(data, venue, month)} matches`
              : `${matchCount} ${matchCount === 1 ? "match" : "matches"} × $${rate}`)
          : "No matches scheduled",
      source: "Auto from schedule",
      override: null,
    };
  }
  // profit_share — cost is the partner-dashboard "Payment Owed" for
  // this venue/month (qualifyingRevenue × revenueSharePct), computed
  // by the same computeWeeklyPayments call the partner page renders.
  // canonicalVenueCost still checks override first, so an override
  // (when present) wins as a manual correction lever; otherwise the
  // dashboard payout drives cost. No dashboard → null lookup →
  // surfaces as "needs override" with a clear "No partner dashboard"
  // hint rather than silently returning $0.
  if (venue.billing_type === "profit_share") {
    const owed = partnerPaymentOwedForMonth(
      data.partnerDashboards,
      data.partnerPayoutsByVenueMonth,
      venue.id,
      month,
    );
    if (owed == null) {
      return {
        amount: 0,
        kind: "needs_override",
        matchCount: venueMatchCount(data, venue, month),
        totalHours: 0,
        formula: "No partner dashboard configured",
        source: "—",
        override: null,
      };
    }
    const dash = data.partnerDashboards.find((d) => d.venueId === venue.id);
    const pct = dash?.revenueSharePct ?? 50;
    // owed = qualifyingRevenue × pct/100, so qualifyingRevenue = owed × (100/pct).
    const qualifyingRev = pct > 0 ? Math.round((owed * 100) / pct) : 0;
    return {
      amount: owed,
      kind: "profit_share",
      matchCount: venueMatchCount(data, venue, month),
      totalHours: 0,
      formula:
        owed === 0
          ? "No qualifying revenue this month"
          : `${pct}% of $${qualifyingRev.toLocaleString()} qualifying`,
      source: "Partner dashboard payout",
      override: null,
    };
  }
  // monthly_flat — cost lives entirely in fin_venue_cost_overrides per
  // (venue, month). canonicalVenueCost reads the override before
  // falling back to autoCost, so this branch only fires when an
  // override is missing for the month — surface that as a visible
  // "needs override" hint rather than silently returning $0.
  if (venue.billing_type === "monthly_flat") {
    return {
      amount: 0,
      kind: "needs_override",
      matchCount: venueMatchCount(data, venue, month),
      totalHours: 0,
      formula: `Set ${month} override below (monthly flat)`,
      source: "Override required",
      override: null,
    };
  }
  // Defensive fallback. The narrowed billing_type union makes this
  // unreachable in normal flow; a stale DB row carrying a retired
  // billing_type would land here and surface as $0 with a clear
  // "No billing model on file" instead of crashing.
  return {
    amount: 0,
    kind: "unknown",
    matchCount: venueMatchCount(data, venue, month),
    totalHours: 0,
    formula: "No billing model on file",
    source: "—",
    override: null,
  };
}

/** The legs of each venue's group, cached per venue list (groupVenues is not free, and
 *  canonicalVenueCost runs per venue per month on every page). */
const legsCache = new WeakMap<FinVenue[], Map<number, FinVenue[]>>();
function groupLegsOf(data: FinanceData, venueId: number): FinVenue[] {
  let m = legsCache.get(data.venues);
  if (!m) {
    m = new Map();
    for (const g of groupVenues(data.venues)) for (const l of g.legs) m.set(l.id, g.legs);
    legsCache.set(data.venues, m);
  }
  return m.get(venueId) ?? [];
}

/** Another leg of `venue`'s combined group that carries an amount for `month`, if any. */
function coveringLegOverride(data: FinanceData, venue: FinVenue, month: Q2Month): FinVenueCostOverride | null {
  for (const leg of groupLegsOf(data, venue.id)) {
    if (leg.id === venue.id) continue;
    const o = findOverride(data, leg.id, month);
    if (o) return o;
  }
  return null;
}

export function canonicalVenueCost(
  data: FinanceData,
  venueId: number,
  month: Q2Month,
): VenueCostInfo {
  const venue = data.venues.find((v) => v.id === venueId);
  if (!venue) {
    return {
      amount: 0,
      kind: "unknown",
      matchCount: 0,
      totalHours: 0,
      formula: "Venue not found",
      source: "—",
      override: null,
    };
  }
  const override = findOverride(data, venueId, month);
  /* A LOADED OR HAND-SET MONTH COVERS THE WHOLE VENUE (Ryan, 2026-10-03). In a combined group
   * (Soccer Central + its Tournament row), an amount on ANY leg is the month's figure for every leg:
   * a leg with no amount of its own then contributes $0 rather than its per-match auto cost, so
   * tournament matches are never added on top of an invoice that already covers them. The rates
   * only apply in a month where no leg carries an amount. Replaces the "no auto-mirror" rule. */
  if (!override) {
    const covering = coveringLegOverride(data, venue, month);
    if (covering) {
      const by = data.venues.find((v) => v.id === covering.venue_id);
      return {
        amount: 0,
        kind: "override",
        matchCount: venueMatchCount(data, venue, month),
        totalHours: 0,
        formula: `Covered by ${by?.raw_venue_name || by?.venue_name || "the venue"}'s amount for the month`,
        source: "Covered by the venue's loaded or hand-set amount",
        override: null,
      };
    }
  }
  if (override) {
    return {
      amount: override.override_amount,
      kind: "override",
      matchCount: venueMatchCount(data, venue, month),
      // Inert field on the result type — no current consumer reads it.
      // Returning 0 instead of computing keeps the VenueCostInfo shape
      // stable for callers that destructure it (e.g. compactCostBreakdown).
      totalHours: 0,
      formula: override.reason ?? "Override (no reason given)",
      source: `Override · set by ${override.created_by} on ${override.created_at.slice(0, 10)}`,
      override,
    };
  }
  return autoCost(data, venue, month);
}

// Sums per-billing-type, override-aware. Used by Cash Flow + hero metrics +
// reconciliation.

export function perMatchTotalFor(
  data: FinanceData,
  month: Q2Month,
): number {
  let total = 0;
  for (const v of data.venues) {
    if (v.billing_type !== "per_match") continue;
    total += canonicalVenueCost(data, v.id, month).amount;
  }
  return total;
}

export function monthlyFlatTotalFor(
  data: FinanceData,
  month: Q2Month,
): number {
  let total = 0;
  for (const v of data.venues) {
    if (v.billing_type !== "monthly_flat") continue;
    total += canonicalVenueCost(data, v.id, month).amount;
  }
  return total;
}

// Single Field Costs total for the month — sum of override-aware
// canonical cost across every venue. Replaces the prior
// venueRentalLineFor + perMatchVenueCostFor split now that both flow
// through fin_venue_cost_overrides as the only source of truth.
export function fieldCostsFor(data: FinanceData, month: Q2Month): number {
  let total = 0;
  for (const v of data.venues) {
    total += canonicalVenueCost(data, v.id, month).amount;
  }
  return total;
}

// Sum of override rows for the month. Used in the Field Costs
// reconciliation footer to show how much of fieldCostsFor came from
// manual overrides vs auto-computed per_match.
export function overrideOnlyTotalFor(
  data: FinanceData,
  month: Q2Month,
): number {
  return data.overrides
    .filter((o) => o.month === month)
    .reduce((s, o) => s + Number(o.override_amount || 0), 0);
}

export function totalOverrideAmountFor(
  data: FinanceData,
  month: Q2Month,
): { amount: number; venueCount: number } {
  let amount = 0;
  const venueIds = new Set<number>();
  for (const o of data.overrides) {
    if (o.month !== month) continue;
    amount += o.override_amount;
    venueIds.add(o.venue_id);
  }
  return { amount, venueCount: venueIds.size };
}

// Field Costs row builder — one row per VenueGroup (ATH Katy + ATH Katy
// Sunday merge into a single "ATH Katy" row via groupVenues). Per-leg
// breakdown is preserved on the row for the formula text and the click-
// expand schedule view.

export type FieldCostRow = {
  key: string;
  displayName: string;
  city: string;
  billingType: FinVenue["billing_type"] | null;
  primaryVenueId: number;
  secondaryVenueIds: number[];
  amount: number;
  matchCount: number;
  /** The uncollapsed match count. Equals matchCount unless the venue bills per reservation. */
  rawMatchCount: number;
  /** True when this venue's cost counts reservations rather than matches. */
  perReservation: boolean;
  totalHours: number;
  formula: string;
  source: string;
  override: FinVenueCostOverride | null;
  autoAmount: number;
  autoFormula: string;
  /* WHICH BRANCH autoCost TOOK, carried so the rate cell can key off behaviour rather than off a
   * venue list. Crossbar Rowlett is the only per_match_minus_manager row today; the next one added
   * must inherit the correct display automatically rather than waiting to be noticed. */
  dashboardPriced: boolean;
  legs: Array<{
    venueId: number;
    venueName: string;       // canonical (post-alias)
    rawVenueName: string;    // pre-alias — keys schedule rows back to the
                             // correct leg when aliases collapse the names.
    matchCount: number;
    rate: number;
    autoAmount: number;
  }>;
};

function combinedAutoFormula(
  group: VenueGroup,
  legAutos: ReturnType<typeof autoCost>[],
): string {
  const parts: string[] = [];
  let total = 0;
  for (let i = 0; i < group.legs.length; i++) {
    const leg = group.legs[i];
    const auto = legAutos[i];
    const rate = leg.per_match_rate ?? 0;
    total += auto.amount;
    if (auto.matchCount > 0) {
      parts.push(
        `${auto.matchCount} ${getLegLabel(group, i)} × $${rate}`,
      );
    }
  }
  if (parts.length === 0) return "No matches scheduled";
  return `${parts.join(" + ")} = $${total.toLocaleString("en-US")}`;
}

// Override-aware formula for a combined group: each leg shows its own basis
// — an overridden leg as its override amount, an auto leg as matches × rate.
function combinedFormula(
  group: VenueGroup,
  legInfos: VenueCostInfo[],
): string {
  const parts: string[] = [];
  for (let i = 0; i < group.legs.length; i++) {
    const info = legInfos[i];
    const label = getLegLabel(group, i);
    if (info.override) {
      parts.push(`${label}: override $${info.amount.toLocaleString("en-US")}`);
    } else if (info.matchCount > 0) {
      parts.push(`${info.matchCount} ${label} × $${group.legs[i].per_match_rate ?? 0}`);
    }
  }
  if (parts.length === 0) return "No matches scheduled";
  return parts.join(" + ");
}

export function buildFieldCostRows(
  data: FinanceData,
  month: Q2Month,
): FieldCostRow[] {
  const groups = groupVenues(data.venues);
  const rows: FieldCostRow[] = [];

  for (const g of groups) {
    // Drop hidden-city venue groups (paused markets) from the forward-
    // facing Field Costs config table. Historical data is untouched.
    if (isCityHidden(g.city)) continue;
    const primary = g.legs[0];

    if (g.isCombined) {
      const legAutos = g.legs.map((l) => autoCost(data, l, month));
      // Cost per LEG, override-aware. A primary override covers the PRIMARY
      // leg only; each secondary leg still bills its own canonical cost (its
      // own override if set, else auto). Summing per leg makes the combined
      // row equal fieldCostsFor's per-venue sum by construction, so Cash Flow
      // and the Field Costs tab agree. Example — Soccer Central: #11 flat
      // override ($5,600) + #53 tournament per-match ($120 × count) both
      // count. ATH Katy's one-invoice model still nets out only if its Sunday
      // leg carries an explicit $0 override; that is now an explicit per-venue
      // data choice, not an assumption baked into this rollup.
      const legInfos = g.legs.map((l) => canonicalVenueCost(data, l.id, month));
      const amount = legInfos.reduce((s, a) => s + a.amount, 0);
      const autoAmount = legAutos.reduce((s, a) => s + a.amount, 0);
      const matchCount = legAutos.reduce((s, a) => s + a.matchCount, 0);
      const totalHours = legAutos.reduce((s, a) => s + a.totalHours, 0);
      const autoFormula = combinedAutoFormula(g, legAutos);
      // Override affordance still targets the primary leg (Pin + Set/Remove).
      const override = findOverride(data, primary.id, month);
      const anyLegOverride = legInfos.some((i) => i.override);
      rows.push({
        key: `combined-${primary.id}`,
        displayName: g.displayName,
        city: g.city,
        billingType: primary.billing_type,
        primaryVenueId: primary.id,
        secondaryVenueIds: g.legs.slice(1).map((l) => l.id),
        amount,
        matchCount,
        // Combined venues sum their legs; the raw count is the same sum, uncollapsed.
        rawMatchCount: g.legs.reduce((n, l) => n + venueRawMatchCount(data, l, month), 0),
        perReservation: g.legs.some((l) => l.bills_per_reservation === true),
        totalHours,
        formula: anyLegOverride ? combinedFormula(g, legInfos) : autoFormula,
        source: anyLegOverride
          ? "Per leg · override + auto from schedule"
          : "Auto from schedule",
        override,
        autoAmount,
        autoFormula,
        dashboardPriced: legAutos.some((a) => a.kind === "per_match_minus_manager"),
        legs: g.legs.map((leg, i) => ({
          venueId: leg.id,
          venueName: leg.venue_name,
          rawVenueName: leg.raw_venue_name,
          matchCount: legAutos[i].matchCount,
          rate: leg.per_match_rate ?? 0,
          autoAmount: legAutos[i].amount,
        })),
      });
      continue;
    }

    const info = canonicalVenueCost(data, primary.id, month);
    const autoOnly = autoCost(data, primary, month);
    rows.push({
      key: `single-${primary.id}`,
      displayName: primary.venue_name,
      city: primary.city,
      billingType: primary.billing_type,
      primaryVenueId: primary.id,
      secondaryVenueIds: [],
      amount: info.amount,
      matchCount: info.matchCount,
      rawMatchCount: venueRawMatchCount(data, primary, month),
      perReservation: primary.bills_per_reservation === true,
      totalHours: info.totalHours,
      formula: info.formula,
      source: info.source,
      override: info.override,
      autoAmount: autoOnly.amount,
      autoFormula: autoOnly.formula,
      dashboardPriced: autoOnly.kind === "per_match_minus_manager",
      legs:
        primary.billing_type === "per_match"
          ? [
              {
                venueId: primary.id,
                venueName: primary.venue_name,
                rawVenueName: primary.raw_venue_name,
                matchCount: autoOnly.matchCount,
                rate: primary.per_match_rate ?? 0,
                autoAmount: autoOnly.amount,
              },
            ]
          : [],
    });
  }

  return rows;
}

/**
 * A Field Costs row's COMPUTED figure (autoAmount — never the hand-set one) split at now.
 *
 * `priced` is true only when every leg is a plain per-match venue: there each part is matches ×
 * that match's rate, and ran + scheduled === autoAmount to the cent (scripts/field-cost-split-test).
 * A profit-share venue or a dashboard-priced one (Crossbar) is a payout on revenue, not a price per
 * match, so it has no dollar split to show — only the unit counts, which are still exact.
 */
export type FieldCostSplit = {
  priced: boolean;
  ran: number;
  scheduled: number;
  ranUnits: number;
  scheduledUnits: number;
};

export function fieldCostSplit(
  data: FinanceData,
  row: FieldCostRow,
  month: Q2Month,
  kicked: (s: FinMasterSchedule) => boolean,
): FieldCostSplit {
  const ids = [row.primaryVenueId, ...row.secondaryVenueIds];
  const venues = ids.map((id) => data.venues.find((v) => v.id === id)).filter((v): v is FinVenue => !!v);
  const priced = !row.dashboardPriced && venues.length === ids.length && venues.every((v) => v.billing_type === "per_match");
  const out: FieldCostSplit = { priced, ran: 0, scheduled: 0, ranUnits: 0, scheduledUnits: 0 };
  for (const v of venues) {
    const s = chargedAmountSplit(data, v, month, priced ? v.per_match_rate : 0, kicked);
    out.ran += s.ran;
    out.scheduled += s.scheduled;
    out.ranUnits += s.ranUnits;
    out.scheduledUnits += s.scheduledUnits;
  }
  out.ran = Math.round(out.ran * 100) / 100;
  out.scheduled = Math.round(out.scheduled * 100) / 100;
  return out;
}

/** "$540 ran so far · $900 scheduled", in whole dollars that ADD UP to the computed figure as the
 *  page shows it (rounded to the dollar): the scheduled part is the displayed total less the
 *  displayed ran part, so rounding can never leave the line a dollar off. A payout venue has no
 *  price per match to split, so it reads in matches. */
export function fieldCostSplitText(split: FieldCostSplit, computed: number): string {
  if (!split.priced) return `${split.ranUnits} ran so far · ${split.scheduledUnits} scheduled`;
  const usd = (v: number) => `$${v.toLocaleString("en-US")}`;
  const ran = Math.round(split.ran);
  return `${usd(ran)} ran so far · ${usd(Math.round(computed) - ran)} scheduled`;
}

/* ── THE UNDERLYING MATCHES, EACH AT THE RATE IT IS CHARGED ─────────────────────────────────────
 * One line per row chargedAmount prices, in the same order of passes, with the rate for THAT match's
 * weekday (rate_days) — so a Sunday at ATH Katy reads $160, not the base $140. In a slot-billed
 * venue (bills_per_reservation) the first match in a slot carries the slot's charge and the others
 * read $0 "same slot". So Σ cost over the lines === autoAmount for every per-match row
 * (scripts/field-cost-split-test.ts). Not built for payout venues: they have no price per match. */
export type FieldCostMatchLine = {
  /** The match's id (mdapi api_id as a string). */
  id: string;
  /** Wall-clock kickoff, "8:00 PM". */
  time: string;
  /** A cancelled match the field does not charge for (cancelCharge.ts): listed, never in the cost. */
  uncharged?: boolean;
  date: string;
  /** Pre-alias leg name, for a combined row's Leg column. */
  venue: string;
  rate: number;
  cost: number;
  cancelled: boolean;
  /** True on the second and later match in one reserved slot: charged once, on the first. */
  sameSlot: boolean;
  /** The true instant (start_date_utc), for the ran / scheduled label. Never match_date: wall clock. */
  startUtcMs: number | null;
};

export function fieldCostMatchLines(data: FinanceData, row: FieldCostRow, month: Q2Month): FieldCostMatchLine[] {
  const out: FieldCostMatchLine[] = [];
  for (const leg of row.legs) {
    const venue = data.venues.find((v) => v.id === leg.venueId);
    // A leg billed some other way (a flat or share leg in a combined row) has no per-match price.
    if (!venue || venue.billing_type !== "per_match") continue;
    const label = leg.rawVenueName || leg.venueName;
    const rates = venue.rate_days ?? null;
    const slots = venue.bills_per_reservation === true ? new Set<string>() : null;
    const take = (s: FinMasterSchedule, cancelled: boolean) => {
      const rate = rates ? rateForYmd(rates, venue.per_match_rate, s.match_date) : (venue.per_match_rate ?? 0);
      let sameSlot = false;
      if (slots) {
        const key = `${s.mdapi_field_id ?? "?"}|${s.match_date}|${s.match_time}`;
        sameSlot = slots.has(key);
        slots.add(key);
      }
      out.push({ id: s.id, time: s.match_time.split(" - ")[0] ?? "", date: s.match_date, venue: label, rate, cost: sameSlot ? 0 : rate, cancelled, sameSlot, startUtcMs: s.start_utc_ms });
    };
    for (const s of data.masterSchedule) {
      if (isEventSchedule(s)) continue;
      if (s.venue_id === venue.id && s.month === month) take(s, false);
    }
    if (venue.charge_on_cancel) {
      for (const s of data.cancelledSchedule) {
        if (isEventSchedule(s)) continue;
        if (s.venue_id === venue.id && s.month === month) take(s, true);
      }
    }
  }
  return out;
}

/** The cancelled matches at this row's per-match legs that the field does NOT charge for: a cancel
 *  reason other than Not enough players, or a one-off (cancelCharge.ts). For the list only, so the
 *  one-off toggle has a row to sit on; cost is always 0 and nothing sums these. Only at legs that
 *  bill cancelled matches: elsewhere no cancelled match is listed, as before. */
export function fieldCostUnchargedLines(data: FinanceData, row: FieldCostRow, month: Q2Month): FieldCostMatchLine[] {
  const out: FieldCostMatchLine[] = [];
  for (const leg of row.legs) {
    const venue = data.venues.find((v) => v.id === leg.venueId);
    if (!venue || venue.billing_type !== "per_match" || !venue.charge_on_cancel) continue;
    const label = leg.rawVenueName || leg.venueName;
    for (const s of data.cancelledUncharged ?? []) {
      if (isEventSchedule(s)) continue;
      if (s.venue_id !== venue.id || s.month !== month) continue;
      const rate = venue.rate_days ? rateForYmd(venue.rate_days, venue.per_match_rate, s.match_date) : (venue.per_match_rate ?? 0);
      out.push({ id: s.id, time: s.match_time.split(" - ")[0] ?? "", date: s.match_date, venue: label, rate, cost: 0, cancelled: true, uncharged: true, sameSlot: false, startUtcMs: s.start_utc_ms });
    }
  }
  return out;
}

/* ── SOCCER CENTRAL: ONE VENUE, TWO RATES, CHOSEN BY THE SIZE OF THE MATCH ──────────────────────
 * Its matches route by capacity (venueGroups.resolveSplitRateVenueId): more than
 * SC_TOURNAMENT_THRESHOLD (22) players → the Tournament row (venue 53), otherwise the normal row
 * (venue 11); a missing or zero capacity drops out as a special event. Each part is that row's own
 * charged count × its own invoice rate — exactly the per-leg auto cost the row sums — so the two
 * parts add up to the computed figure (scripts/field-cost-split-test.ts). Null for any other row. */
export type CapacityPart = {
  venueId: number;
  label: "Normal" | "Tournament";
  rule: string;
  rate: number | null;
  count: number;
  amount: number;
};
export function capacitySplitOf(data: FinanceData, row: FieldCostRow): CapacityPart[] | null {
  if (row.secondaryVenueIds.length !== 1) return null;
  const p = data.venues.find((v) => v.id === row.primaryVenueId);
  const t = data.venues.find((v) => v.id === row.secondaryVenueIds[0]);
  if (!p || !t) return null;
  const cfg = COMBINE_BY_NAME.find((c) => c.primary === "Soccer Central");
  if (!cfg || (p.raw_venue_name || p.venue_name) !== cfg.primary || (t.raw_venue_name || t.venue_name) !== cfg.secondary) return null;
  const part = (v: FinVenue, label: CapacityPart["label"], rule: string): CapacityPart => {
    const leg = row.legs.find((l) => l.venueId === v.id);
    return { venueId: v.id, label, rule, rate: v.per_match_rate, count: leg?.matchCount ?? 0, amount: leg?.autoAmount ?? 0 };
  };
  return [
    part(p, "Normal", `${SC_TOURNAMENT_THRESHOLD} players or fewer`),
    part(t, "Tournament", `more than ${SC_TOURNAMENT_THRESHOLD} players`),
  ];
}
