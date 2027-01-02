// Shared read layer for mdapi_matches + mdapi_match_players. Used by
// useMatchData (the central hook) and 5 secondary readers
// (matchPnL, projectionsStats, partnerStats, PartnerDetailAdmin,
// membershipSnapshots). Replaces the CSV-era `match_registrations`
// table reads — same predicate logic, different data source.
//
// === Two output shapes ===
//
// 1. JoinedMatchPlayerRow: canonical, camelCase, parsed dates.
//    Used by useMatchData via re-exported MatchRow alias.
//
// 2. LegacyMatchRegRow (via toLegacyShape adapter): snake_case,
//    string timestamps, nullable field. Drop-in for secondary
//    readers whose internal logic still expects the CSV-era row
//    shape — minimizes blast radius for the cutover. Each consumer
//    can migrate to JoinedMatchPlayerRow incrementally later.
//
// === Predicates (resolved Phase 5b) ===
//
// - "MEMBER spot"     ← paid_status === "FREE"
// - "PROMOCODE spot"  ← paid_status === "PAID" && promocode_id IS NOT NULL
// - "DAILY PAID spot" ← paid_status === "PAID" && promocode_id IS NULL
// - "WAITING"         ← row dropped (not yet a real spot — payment pending)
//
// Filter parity with the CSV path: WAITING rows excluded, unknown
// cities excluded (cityFromAbbr → null), unparseable match dates
// excluded.

import { CITY_ACCOUNT_SELECT, isUsRow } from "./cityAccount";
import type { SupabaseClient } from "@supabase/supabase-js";
import { selectAll, selectAllParallel } from "./supabasePagination";
import { membershipEndIso, STRIPE_END_COLUMNS, type StripeEndForEnd } from "./membershipEnd";
import { cityFromAbbr } from "./cityMap";
import { canonicalVenueName } from "./venueResolver";
import { isFakePlayerRow } from "./mdapiFakePlayer";
import { isPaidMemberSubscription } from "./membershipStats";

const MATCHES_COLS =
  "api_id, city_identifier, field_id, field_title, start_date, start_date_utc, end_date_utc, is_cancelled, max_player_count";
const PLAYERS_COLS =
  "api_id, match_api_id, user_id, user_email, user_type, paid_status, promocode_id, is_cancelled, canceled_at, refunded, amount, credit_amount, created_at, is_absent, user_is_fake_player";

// chunk size for .in("match_api_id", chunk) — keeps URL length under
// PostgREST's ~2KB practical limit (200 ids × ~7 chars = ~1.4KB).
const IN_CHUNK = 200;

// Max in-flight chunk requests when fan-out is parallel (filtered path
// in fetchJoinedMatchPlayers).
//
// RAISED 4 -> 12 to pay for the Match panel's year-to-date default. Measured
// end-to-end (matches select + every player chunk), same machine, same data:
//
//   window                       conc 4     conc 12
//   4-month span (the old default)  2.75s      1.41s
//   year-to-date (3,549 matches)    4.58s      2.07s
//   rolling 12 months               —          2.69s
//
// So YTD at 12 is FASTER than the four-month window was at 4. Chunk size
// stays 200: widening to 400/500 was slower at every concurrency tried
// (400x12 = 2.72s, 500x16 = 3.18s) because fewer, fatter chunks page
// sequentially inside selectAll and lose more than the round trips save.
// 12 is still far under any plausible PostgREST/PgBouncer budget.
const CHUNK_CONCURRENCY = 12;

// Minimal worker-pool fan-out. Caps concurrency at `limit` and rejects
// on the first failure (matching the sequential loop's behavior — caller
// gets a clean single error, no partial data). In-flight requests after
// the first failure can't be cancelled (no AbortController plumbed
// through supabase-js here), but their resolutions are discarded once
// Promise.all rejects, so callers never observe them.
async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIdx = 0;
  async function worker(): Promise<void> {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx]);
    }
  }
  const n = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: n }, () => worker()));
  return results;
}

// ===== Raw selects from the new tables =====

type MatchSelect = {
  api_id: number;
  city_identifier: string | null;
  field_id: number | null;
  field_title: string | null;
  // WALL-CLOCK, despite the "+00:00" suffix the API stamps on it.
  // Correct for display and for local day-of-week bucketing; WRONG for
  // comparing against any genuine UTC timestamp. See start_date_utc.
  start_date: string | null;
  // The true instant. mdapi_subscriptions.activation_date/canceled_at
  // are genuine UTC, so membership-window checks must compare against
  // this column — start_date runs 4–5h early (each city's DST offset),
  // which silently drops members who activated during that gap.
  start_date_utc: string | null;
  // The match's true END instant — same model as start_date_utc, and the only sound basis for
  // "has this match been played".
  end_date_utc: string | null;
  is_cancelled: boolean | null;
  max_player_count: number | null;
};

type PlayerSelect = {
  api_id: number;
  match_api_id: number;
  user_id: number;
  user_email: string | null;
  user_type: string | null;
  paid_status: string | null;
  refunded?: boolean | null;
  promocode_id: number | null;
  is_cancelled: boolean | null;
  canceled_at: string | null;
  amount: number | null;
  credit_amount: number | null;
  created_at: string | null;
  is_absent: boolean | null;
  user_is_fake_player: boolean | null;
};

// ===== Public output shapes =====

// Canonical post-mapping shape. Camel-cased, dates parsed.
// Superset of MatchRow — re-exported as MatchRow for backward-compat.
export type JoinedMatchPlayerRow = {
  // === MatchRow fields (preserve shape so 13 useMatchData consumers
  //     don't need to change) ===
  city: string;
  field: string;
  matchStart: Date;
  matchCanceled: boolean;
  playerCanceledAt: Date | null;
  paymentType: string | null;
  promocode: string | null;
  email: string | null;
  // === Extras for matchPnL / projections / partner / snapshots ===
  // The match's true instant (mdapi_matches.start_date_utc). Distinct
  // from matchStart, which is wall-clock. Use this — and only this —
  // when comparing against genuine UTC timestamps such as subscription
  // activation/cancellation dates.
  matchStartUtcIso: string;
  // THE MATCH'S TRUE END INSTANT (mdapi_matches.end_date_utc). This is what "has it been played"
  // must be decided from: start_date/end_date are LOCAL WALL CLOCK wearing a Z, so parsing them
  // lands hours off, while *_utc are genuine instants. Null when upstream has not populated it.
  matchEndUtcIso: string | null;
  // The roster row's own state, carried so consumers can use rosterRowCounts() rather than
  // re-deriving "does this row occupy a spot". paid_status/canceled_at were already here in
  // spirit (via paymentType); `refunded` was simply dropped, which is why a refunded row still
  // counted as a sold spot on the partner payout page.
  paidStatus: string | null;
  refunded: boolean;
  matchApiId: number;
  // mdapi field_id — the canonical numeric venue id, populated since
  // migration 0016. Threaded through here so PR-E's Finance read paths
  // can join via fin_venue_fields instead of normalizing field_title
  // through alias tables.
  fieldId: number | null;
  // Match capacity (mdapi_matches.max_player_count). The "tournament"
  // signal: ≥ TOURNAMENT_THRESHOLD (25) matches are paid at the higher
  // manager rate. Carried through so the partner per-match-minus-manager
  // revenue model can reconcile its manager-pay subtraction with the
  // actual manager payout (managerPayCompute.ts uses the same column).
  maxPlayerCount: number | null;
  playerApiId: number;
  userId: number;
  matchPricePaid: number; // amount in dollars
  // Portion of matchPricePaid funded by the player's MatchDay credit
  // balance (cents in the API; converted to dollars at read time).
  // Always <= matchPricePaid. Cash paid = matchPricePaid - creditPaid.
  creditPaid: number;
  registrationAt: Date | null;
  // Raw API user_type. "PLAYER" = registered platform user, "GUEST"
  // = guest brought by a player, occasionally null/other for legacy
  // rows. Carried through so partner stats can count guests/MD
  // registrations directly from this field instead of inferring
  // them from (user_id, match_start) duplicate grouping.
  userType: string | null;
};

// MatchRow is the legacy hook output type. Identical to a Pick of
// JoinedMatchPlayerRow over its first 8 fields. Re-exported from
// useMatchData so existing imports don't change.
export type MatchRow = Pick<
  JoinedMatchPlayerRow,
  | "city"
  | "field"
  | "matchStart"
  | "matchCanceled"
  | "playerCanceledAt"
  | "paymentType"
  | "promocode"
  | "email"
>;

// Per-match shape — one row per distinct scheduled match (not per
// player). Includes matches with zero player bookings so any
// run-rate / cancellation / scheduled-count aggregator can derive
// the *real* denominator instead of "matches with at least one
// player," which is what falls out of the player-join.
//
// `field` is normField'd and `city` is cityFromAbbr'd to match
// JoinedMatchPlayerRow's normalization — that way the dedup key
// `(matchStart.getTime(), field)` reconciles across the two arrays.
export type ScheduledMatch = {
  city: string;
  field: string;
  matchStart: Date;
  matchCanceled: boolean;
};

// New return shape for fetchJoinedMatchPlayers. `rows` is the legacy
// per-player output, unchanged. `scheduledMatches` is the per-match
// view, complete (incl. empty matches) within the query window.
export type MatchDataset = {
  rows: JoinedMatchPlayerRow[];
  scheduledMatches: ScheduledMatch[];
};

// Drop-in shape for secondary readers that previously did
// `from("match_registrations").select("user_id, email, field, ...")`.
// All fields snake_case; timestamps as strings. Internal consumer
// logic (matchPnL's bucket builder, partnerStats' isStaff/isCanceled
// filters, etc.) operates on this shape unchanged.
export type LegacyMatchRegRow = {
  user_id: string;
  email: string | null;
  field: string;
  field_id: number | null;
  // Stable per-match identity (mdapi_matches.api_id). Carried so
  // consumers can group player rows into distinct matches without
  // colliding on (match_start, field) — two matches can share an
  // identical start timestamp at the same field.
  match_api_id: number;
  // Match capacity. See JoinedMatchPlayerRow.maxPlayerCount.
  max_player_count: number | null;
  // Wall-clock. Round-trips through parseLocalTimestamp for display
  // and local day-of-week bucketing.
  match_start: string;
  // True instant. See JoinedMatchPlayerRow.matchStartUtcIso — required
  // for any comparison against genuine UTC timestamps.
  match_start_utc: string;
  match_canceled: boolean;
  player_canceled_at: string | null;
  // Carried so consumers can call rosterRowCounts() instead of re-deriving "is this a sold spot".
  paid_status: string | null;
  refunded: boolean;
  match_end_utc: string | null;
  payment_type: string | null;
  promocode: string | null;
  match_price_paid: number;
  // Dollars; portion of match_price_paid funded via player credit
  // balance. See JoinedMatchPlayerRow.creditPaid for the source.
  credit_paid: number;
  user_type: string | null;
};

// ===== Helpers =====

// Wall-clock parse: same approach as the legacy useMatchData hook.
// Slices the first 16 chars (YYYY-MM-DDTHH:MM) and treats them as
// LOCAL time, ignoring any timezone offset. Matches the cockpit's
// platform-storage convention.
function parseLocal(s: string | null | undefined): Date | null {
  if (!s) return null;
  const parts = s.slice(0, 16).split(/[- T:]/);
  if (parts.length < 5) return null;
  const [yr, mo, dy, hr, mn] = parts.map(Number);
  if ([yr, mo, dy, hr, mn].some((n) => Number.isNaN(n))) return null;
  return new Date(yr, mo - 1, dy, hr, mn);
}

// Wall-clock ISO. Round-trip-safe with parseLocal (slice first 16
// gives back the same components). Used by toLegacyShape so consumer
// code that calls parseLocalTimestamp on these strings still works.
function dateToLocalIso(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:00`;
}

// Active-subscription record used to decide whether a paid_status=FREE
// row is a real member vs a non-member free spot (first-match-free
// signup, guest pass, manager-added fill). Strings are raw ISO from
// mdapi_subscriptions — compared lexicographically against the
// match's ISO start_date, which is correct for any consistent ISO
// format (date-only or full timestamp).
export type MembershipWindow = {
  activation_date: string;
  /** When the membership STOPS COVERING a match, null while it still does: membershipEnd.membershipEndIso
   *  (Stripe's end or scheduled end, else MatchDay's canceled_at). Named for the column it used to copy. */
  canceled_at: string | null;
};

export type MembershipWindowsByUserId = Map<string, MembershipWindow[]>;

// Load EVERY subscription — all statuses — keyed by user_id.
//
// Two deliberate choices, both load-bearing for the Match P&L
// member-spot benchmark:
//
//  1. No status filter. `status` describes the subscription TODAY, not
//     at match time. Filtering to status='ACTIVE' discards ~84% of the
//     table (2056 CANCELED vs 391 ACTIVE as of Jul 2026) and silently
//     erases anyone who played in the benchmark month and cancelled
//     afterwards — deflating the member-spot denominator and inflating
//     the $/spot rate. Membership is decided purely by the activation
//     → cancel window straddling the match; see hasMembershipAtMatchTime.
//
//  2. Keyed by user_id, not email. user_id is the platform's stable
//     identity and joins directly to mdapi_match_players.user_id;
//     email is display data that can be edited, re-cased, or differ
//     between the subscription and registration records.
//
// Reads mdapi_subscriptions unfiltered by city — Phase 3b's
// city-filtered FinMember mapping silently drops subs in unmapped
// cities (e.g., Phoenix), which would misclassify those members'
// FREE spots as FREE_NON_MEMBER.
//
// Returns a multimap: one user can hold several historical
// subscriptions (cancel + resubscribe).
//
// ONLY A PAYING MEMBERSHIP OPENS A WINDOW (2026-10-14). A subscription that fails the shared rule
// — membershipStats.isPaidMemberSubscription: a $0 plan, a staff email, an INCOMPLETE checkout —
// creates no window, so a $0 comp's FREE spot reads FREE_NON_MEMBER, not MEMBER. Since 2026-10-27 the
// rule is a plan above $5 (PAID_MEMBER_MIN_PRICE_CENTS = 501), so a $1 a month plan opens NO window
// either. Status is still NOT filtered, for reason 1 above: the rule tests price, email and
// INCOMPLETE, never ACTIVE vs CANCELED.
//
// THE WINDOW ENDS WHEN THE PAID PERIOD ENDS, not when the member pressed cancel (Ryan, 2026-12-17):
// membershipEnd.membershipEndIso over Stripe's dates (mdapi_subscription_stripe_end, readable by
// signed-in staff from 0287). If that table cannot be read (0287 not yet applied, on a browser
// client), the rule runs on MatchDay's own status alone, which still keeps an ACTIVE cancelling
// member a member, and says so in the console.
// Partner payouts read these windows too (approved 2026-10-14), so there is no unfiltered variant.
//
// opts.anyPlan (Slate Review's Free column, 2026-12-17): every plan opens a window, $0 staff memberships
// and $1 a month plans included; only an INCOMPLETE checkout does not. For "is this spot a member's",
// never for valuing members, which stays on the paying rule.
export async function loadMembershipWindowsByUserId(
  supabase: SupabaseClient,
  opts?: { anyPlan?: boolean },
): Promise<MembershipWindowsByUserId> {
  const rows = await selectAll<{
    membership_id: number;
    user_id: number | null;
    activation_date: string | null;
    canceled_at: string | null;
    status: string | null;
    price: number | string | null;
    member_email: string | null;
    city_identifier: string | null;
    city_account: string | null;
  }>(() =>
    supabase
      .from("mdapi_subscriptions")
      .select(`membership_id, user_id, activation_date, canceled_at, status, price, member_email, city_identifier, ${CITY_ACCOUNT_SELECT}`)
      .order("membership_id"),
  );
  const stripeEnds = await loadStripeEnds(supabase);
  const map: MembershipWindowsByUserId = new Map();
  for (const r of rows) {
    if (r.user_id == null || !r.activation_date) continue;
    // US memberships only (lib/cityAccount): these windows value US member spots and partner payouts, and a
    // one-month pass on another account carries no cancel date, so its window would never close.
    if (!isUsRow(r)) continue;
    if (opts?.anyPlan ? String(r.status ?? "").toUpperCase().startsWith("INCOMPLETE") : !isPaidMemberSubscription(r)) continue;
    const key = String(r.user_id);
    const list = map.get(key) ?? [];
    list.push({
      activation_date: r.activation_date,
      canceled_at: membershipEndIso(r, stripeEnds.get(Number(r.membership_id))),
    });
    map.set(key, list);
  }
  return map;
}

/** Stripe's end dates by membership_id. An unreadable table (0287 not applied, browser client) is an
 *  empty map, so the rule falls back to MatchDay's status; the error is printed, never swallowed silent. */
export async function loadStripeEnds(supabase: SupabaseClient): Promise<Map<number, StripeEndForEnd>> {
  const out = new Map<number, StripeEndForEnd>();
  try {
    const rows = await selectAll<StripeEndForEnd & { membership_id: number }>(() =>
      supabase.from("mdapi_subscription_stripe_end").select(STRIPE_END_COLUMNS).order("membership_id"),
    );
    for (const r of rows) out.set(Number(r.membership_id), r);
  } catch (e) {
    console.warn(`membership windows: Stripe end dates not readable, MatchDay status only (${e instanceof Error ? e.message : String(e)})`);
  }
  return out;
}

// True if at least one subscription for this user was activated at or
// before the match AND had not yet ENDED when it kicked off. The window's
// end is the paid period's end (membershipEndIso), not the day the member
// pressed cancel: an end strictly after the match means the member was
// still covered at match time.
//
// `matchStartUtcIso` MUST be the true instant (mdapi_matches
// .start_date_utc), NOT start_date — the latter is wall-clock wearing
// a "+00:00" suffix, so comparing it against genuine-UTC subscription
// timestamps runs 4–5h early and drops anyone who activated between
// the match's local time and its real instant.
//
// Compared numerically rather than lexicographically: the two sides
// come from different columns and are not guaranteed to share a
// format, and string ordering silently misreads a mixed pair.
//
// Exported so consumers (matchPnL.ts) can independently mark
// paid_status='PAID' rows whose user holds a membership as member
// spots — those rows are correctly classified DAILY PAID by
// derivePaymentType (since paid_status is PAID, not FREE) but still
// represent a member's attendance for the per-row Member Spots column.
export function hasMembershipAtMatchTime(
  userId: string | number | null,
  matchStartUtcIso: string,
  subs: MembershipWindowsByUserId,
): boolean {
  if (userId == null || userId === "") return false;
  const list = subs.get(String(userId));
  if (!list) return false;
  const matchMs = Date.parse(matchStartUtcIso);
  if (!Number.isFinite(matchMs)) return false;
  for (const s of list) {
    const activatedMs = Date.parse(s.activation_date);
    if (!Number.isFinite(activatedMs) || activatedMs > matchMs) continue;
    if (s.canceled_at) {
      const canceledMs = Date.parse(s.canceled_at);
      if (Number.isFinite(canceledMs) && canceledMs <= matchMs) continue;
    }
    return true;
  }
  return false;
}

// Derive the cockpit's payment-type string from paid_status +
// promocode_id, with FREE further split by subscription join:
//   paid_status='FREE' + active sub at match time   → MEMBER
//   paid_status='FREE' + no active sub              → FREE_NON_MEMBER
//   paid_status='PAID' + promocode_id               → PROMOCODE
//   paid_status='PAID' (no promo)                   → DAILY PAID
//   paid_status='WAITING' / other                   → null
//
// When `membershipWindows` is undefined, falls back to the legacy
// `FREE → MEMBER` behavior so consumers that haven't migrated to the
// join-based classifier (e.g., useMatchData, PartnerDetailAdmin)
// retain prior semantics. Pass the map from
// `loadMembershipWindowsByUserId` to opt into the new, accurate
// classification.
function derivePaymentType(
  p: PlayerSelect,
  matchStartUtcIso: string,
  membershipWindows?: MembershipWindowsByUserId,
): string | null {
  if (p.paid_status === "FREE") {
    if (!membershipWindows) return "MEMBER";
    return hasMembershipAtMatchTime(p.user_id, matchStartUtcIso, membershipWindows)
      ? "MEMBER"
      : "FREE_NON_MEMBER";
  }
  if (p.paid_status === "PAID") {
    return p.promocode_id != null ? "PROMOCODE" : "DAILY PAID";
  }
  return null;
}

// Map a (match, player) pair to a JoinedMatchPlayerRow. Returns null
// if the row should be dropped:
//   - paid_status === "WAITING" (incomplete payment, not yet a spot)
//   - city_identifier doesn't map to a cockpit city
//   - start_date doesn't parse
//
// promocodeMap resolves promocode_id → code text (sourced from
// mdapi_promocodes). Falls back to String(id) if the id isn't in the
// map — preserves the "did this player use a promo?" boolean signal
// downstream consumers rely on (e.g., the High Promo Usage insight),
// even if the specific promocode hasn't synced yet or was hard-deleted.
function mapJoinedRow(
  match: MatchSelect,
  player: PlayerSelect,
  promocodeMap: Map<number, string>,
  membershipWindows?: MembershipWindowsByUserId,
): JoinedMatchPlayerRow | null {
  if (player.paid_status === "WAITING") return null;
  // Fake player: synthetic fill placeholder (dummy roster slot
  // used when a host needs a body for headcount but no real person
  // showed up). is_absent: registered + paid but didn't physically
  // show up. Both inflate spot-count metrics; drop at the mapper so
  // every downstream consumer (Match P&L, partner stats, projections,
  // partner detail) gets honest counts.
  //
  // Detection via isFakePlayerRow combines the platform's boolean
  // flag with an anchored @matchday.com email check — defense-in-
  // depth against the API's sparse use of the boolean. Safe against
  // @playmatchday.com staff emails (which are real, not fakes).
  if (isFakePlayerRow(player)) return null;
  if (player.is_absent === true) return null;
  const city = cityFromAbbr(match.city_identifier);
  if (!city) return null;
  const matchStart = parseLocal(match.start_date);
  if (!matchStart) return null;

  let promocode: string | null = null;
  if (player.promocode_id != null) {
    promocode =
      promocodeMap.get(player.promocode_id) ?? String(player.promocode_id);
  }

  // True instant for membership-window math. Falls back to start_date
  // only if the API hasn't populated start_date_utc — in that case the
  // comparison is as good as it was before, never worse.
  const matchStartUtcIso = match.start_date_utc ?? match.start_date ?? "";

  return {
    city,
    field: canonicalVenueName(match.field_title ?? ""),
    matchStart,
    matchStartUtcIso,
    matchCanceled: !!match.is_cancelled,
    matchEndUtcIso: match.end_date_utc ?? null,
    paidStatus: player.paid_status ?? null,
    refunded: player.refunded === true,
    playerCanceledAt: parseLocal(player.canceled_at),
    paymentType: derivePaymentType(player, matchStartUtcIso, membershipWindows),
    promocode,
    email: player.user_email?.toLowerCase() ?? null,
    matchApiId: match.api_id,
    fieldId: match.field_id,
    maxPlayerCount: match.max_player_count,
    playerApiId: player.api_id,
    userId: player.user_id,
    // API stores `amount` in cents (Stripe convention). Single
    // conversion site — fixes Match P&L, partner stats, projections,
    // and partner detail in one shot. Any consumer of matchPricePaid
    // (or the snake_case match_price_paid via toLegacyShape) gets
    // dollars by default. Matches the Phase 3b convention: read-time
    // conversion, don't transform on ingest.
    matchPricePaid: (player.amount ?? 0) / 100,
    creditPaid: (player.credit_amount ?? 0) / 100,
    registrationAt: parseLocal(player.created_at),
    userType: player.user_type,
  };
}

// Look up promocode codes for a set of ids. Chunked to keep URL
// length under PostgREST's ~2KB practical limit (200 ids × ~7 chars
// = ~1.4KB). Returns Map<api_id, code>; missing entries fall back to
// String(id) at the call site.
async function fetchPromocodeCodes(
  supabase: SupabaseClient,
  ids: Set<number>,
): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (ids.size === 0) return out;
  const list = [...ids];
  const CHUNK = 200;
  for (let from = 0; from < list.length; from += CHUNK) {
    const chunk = list.slice(from, from + CHUNK);
    const { data, error } = await supabase
      .from("mdapi_promocodes")
      .select("api_id, code")
      .in("api_id", chunk);
    if (error) {
      throw new Error(`mdapi_promocodes lookup failed: ${error.message}`);
    }
    for (const r of (data ?? []) as { api_id: number; code: string }[]) {
      out.set(r.api_id, r.code);
    }
  }
  return out;
}

// Adapter: JoinedMatchPlayerRow → LegacyMatchRegRow. For consumers
// whose internal logic operates on the snake_case CSV-era shape.
export function toLegacyShape(r: JoinedMatchPlayerRow): LegacyMatchRegRow {
  return {
    user_id: String(r.userId),
    email: r.email,
    field: r.field,
    field_id: r.fieldId,
    match_api_id: r.matchApiId,
    max_player_count: r.maxPlayerCount,
    match_start: dateToLocalIso(r.matchStart),
    match_start_utc: r.matchStartUtcIso,
    match_canceled: r.matchCanceled,
    player_canceled_at: r.playerCanceledAt
      ? dateToLocalIso(r.playerCanceledAt)
      : null,
    paid_status: r.paidStatus,
    refunded: r.refunded,
    match_end_utc: r.matchEndUtcIso,
    payment_type: r.paymentType,
    promocode: r.promocode,
    match_price_paid: r.matchPricePaid,
    credit_paid: r.creditPaid,
    user_type: r.userType,
  };
}

// ===== Public fetch =====

export type FetchJoinedOpts = {
  // YYYY-MM-DD bound on mdapi_matches.start_date (inclusive). Both
  // optional. Pass at least one for windowed reads (matchPnL,
  // projectionsStats); omit both for full-population reads
  // (useMatchData, membershipSnapshots).
  fromDate?: string;
  toDate?: string;
  // ILIKE pattern on mdapi_matches.field_title. e.g. "%PRUMC%"
  // for partner views.
  fieldLike?: string;
  /* EXACT mdapi field ids (Ryan, 2026-10-05). Partner dashboards are scoped by the venue's LINKED
   * fields (fin_venue_fields), not by name: the name "Hattrick" also matched Tomball's "The
   * Hattrick T.". An empty list matches nothing — a venue with no linked field has no matches. */
  fieldIds?: number[];
  // Exact match on mdapi_matches.city_identifier (e.g. "ATX").
  // Drives the per-city detail-page payload reduction — Austin
  // alone is ~40% of network volume; STL/ATL are ~5% each. With
  // a city filter, the player IN-list shrinks proportionally
  // (typically 1-5 chunks instead of 11), and the upstream byte
  // count drops by 50-96% depending on the city.
  cityIdentifier?: string;
};

// Fetch matches in scope, then their players, joined and mapped.
//
// Performance:
// - Full population (no filter): ~2k matches + ~38k players paginated
//   1k/page → ~40 round trips, ~5–15s on a healthy connection.
// - Single-week window: ~50 matches + ~1k players → 1–2 round trips,
//   sub-second.
// - Single-venue partner view: ~50 matches × ~15 players → ~750
//   players in 1 round trip.
//
// Why two paths (with-filter vs without):
// - Without filter, we fetch all matches AND all players, in-memory
//   join. Avoids the chunked .in() complexity. Players whose
//   match_api_id doesn't appear in the matches map get dropped.
// - With filter, we collect match ids first, then chunk-fetch
//   players via .in("match_api_id", chunk). The 200-id chunk size
//   keeps URLs under PostgREST's practical limit.
//
// Output is sorted by matchStart asc to preserve the order
// downstream consumers may rely on (the legacy useMatchData ordered
// by match_start).
export async function fetchJoinedMatchPlayers(
  supabase: SupabaseClient,
  opts: FetchJoinedOpts = {},
  // Optional subscription map for the join-based payment-type
  // classifier. When provided, paid_status='FREE' rows split into
  // MEMBER (active sub at match time) vs FREE_NON_MEMBER. Omit to
  // keep the legacy "FREE → MEMBER" behavior — current callers that
  // rely on the old shape (useMatchData, PartnerDetailAdmin) don't
  // need to change. See loadMembershipWindowsByUserId.
  membershipWindows?: MembershipWindowsByUserId,
): Promise<MatchDataset> {
  // 1. Fetch matches in scope
  const matches = await selectAll<MatchSelect>(() => {
    // Exclude soft-deleted phantoms (deleted upstream in MatchDay). The
    // player-join path drops zero-player phantoms already, but the
    // scheduledMatches view (run-rate / cancel-rate denominators) reads
    // these rows directly, so filter at the source. Defense-in-depth.
    let q = supabase
      .from("mdapi_matches")
      .select(MATCHES_COLS)
      .is("deleted_at", null);
    if (opts.fromDate) q = q.gte("start_date", opts.fromDate);
    /* A BARE DATE AGAINST A TIMESTAMP DROPS THE WHOLE LAST DAY.
     *
     * `start_date` is a timestamp; `toDate` is "2026-08-23". `lte` compares them as instants, so
     * 2026-08-23T18:00 <= 2026-08-23T00:00 is FALSE and every match after midnight on the final day
     * vanished — while the label above the figure still named that day. matchPnL.ts:324 already
     * bounded its own match-meta query with `T23:59:59Z`, so the TWO QUERIES INSIDE ONE FUNCTION
     * disagreed about which matches were in the window.
     *
     * NORMALISED HERE RATHER THAN AT THE CALL SITES because every caller passes a bare date —
     * Slate Review, the Membership route, DPP Price History, useFinanceData's quarter and benchmark
     * bounds, and matchPnL itself. Fixing six call sites leaves the seventh to be written wrong.
     * A caller that already passes a full timestamp is untouched. */
    if (opts.toDate) {
      const to = /^\d{4}-\d{2}-\d{2}$/.test(opts.toDate) ? `${opts.toDate}T23:59:59.999Z` : opts.toDate;
      q = q.lte("start_date", to);
    }
    if (opts.fieldLike) q = q.ilike("field_title", opts.fieldLike);
    if (opts.fieldIds) q = q.in("field_id", opts.fieldIds.length ? opts.fieldIds : [-1]);
    if (opts.cityIdentifier) q = q.eq("city_identifier", opts.cityIdentifier);
    return q.order("api_id");
  });
  if (matches.length === 0) return { rows: [], scheduledMatches: [] };

  const matchById = new Map<number, MatchSelect>();
  for (const m of matches) matchById.set(m.api_id, m);

  // 2. Fetch players. Two paths (see comment above).
  const hasFilter = !!(
    opts.fromDate ||
    opts.toDate ||
    opts.fieldLike ||
    opts.fieldIds ||
    opts.cityIdentifier
  );
  const players: PlayerSelect[] = [];
  if (!hasFilter) {
    // WHOLE-TABLE PULL — the Match panel's load-all-history action is the
    // only caller that reaches here with no bounds. Sequential paging costs
    // 63.7s over 232 pages; count-then-fan-out at 8 costs 15.0s for the same
    // 231,748 rows. See selectAllParallel's header for what a concurrent
    // soft-delete does to a fixed offset list, and why a browse table can
    // wear that risk when a write path could not.
    const all = await selectAllParallel<PlayerSelect>(
      () =>
        supabase
          .from("mdapi_match_players")
          .select(PLAYERS_COLS)
          // Drop phantom registrations soft-deleted by the player tombstone
          // pass (dropped from a match's roster upstream).
          .is("deleted_at", null)
          .order("api_id"),
      () =>
        supabase
          .from("mdapi_match_players")
          .select("api_id", { count: "exact", head: true })
          .is("deleted_at", null),
      8,
    );
    /* NOT players.push(...all). SPREADING AN ARRAY IS PASSING IT AS ARGUMENTS, and the whole-table
     * pull is ~232k of them — well past the engine's argument limit, so this line threw
     * "Maximum call stack size exceeded" the first time the unbounded path was ever taken. The
     * chunked branch below survives only because each chunk is ≤200 matches' worth. Measured in
     * the browser: the fetch completed, the count was right, and the panel then rendered an empty
     * table — the failure looked exactly like "no matches". */
    for (const row of all) players.push(row);
  } else {
    const matchIds = [...matchById.keys()];
    const chunks: number[][] = [];
    for (let from = 0; from < matchIds.length; from += IN_CHUNK) {
      chunks.push(matchIds.slice(from, from + IN_CHUNK));
    }
    // Fan out chunks with a hard concurrency cap (see mapWithLimit
    // header). Was a sequential for-await loop; the parallel form is
    // ~3-4× faster on multi-chunk windows like the /cities 12-week
    // pull (9 chunks → 4 concurrent waves vs 9 serial round-trip
    // bundles). Order doesn't matter — players are joined back to
    // matches by match_api_id at step 4.
    const chunkResults = await mapWithLimit(
      chunks,
      CHUNK_CONCURRENCY,
      (chunk) =>
        selectAll<PlayerSelect>(() =>
          supabase
            .from("mdapi_match_players")
            .select(PLAYERS_COLS)
            .is("deleted_at", null)
            .in("match_api_id", chunk)
            .order("api_id"),
        ),
    );
    for (const chunkPlayers of chunkResults) {
      players.push(...chunkPlayers);
    }
  }

  // 3. Resolve promocode_id → code text. Targeted lookup: only the
  // distinct ids referenced by the players we just fetched, not the
  // whole 6k-row mdapi_promocodes table. For typical loads this is
  // 0–200 distinct ids, fits in one round trip.
  const promoIds = new Set<number>();
  for (const p of players) {
    if (p.promocode_id != null) promoIds.add(p.promocode_id);
  }
  const promocodeMap = await fetchPromocodeCodes(supabase, promoIds);

  // 4. Join + map + filter
  const out: JoinedMatchPlayerRow[] = [];
  for (const p of players) {
    const m = matchById.get(p.match_api_id);
    if (!m) continue;
    const row = mapJoinedRow(m, p, promocodeMap, membershipWindows);
    if (row) out.push(row);
  }

  // 5. Sort by matchStart asc (legacy useMatchData order).
  out.sort((a, b) => a.matchStart.getTime() - b.matchStart.getTime());

  // 6. Build the per-match view directly from `matches` (not from
  //    `out`) — empty matches with zero player rows must survive
  //    into scheduledMatches so denominators like run-rate /
  //    cancel-rate / "matches scheduled this week" can include them.
  //    Dedup by (matchStart, normField'd field): same key the
  //    cancel-rate aggregator uses across rows[], so the two arrays
  //    reconcile. Cancellation propagates: if any record of a key
  //    is matchCanceled=true, the deduped entry is too.
  const scheduledByKey = new Map<string, ScheduledMatch>();
  for (const m of matches) {
    const city = cityFromAbbr(m.city_identifier);
    if (!city) continue;
    const matchStart = parseLocal(m.start_date);
    if (!matchStart) continue;
    const field = canonicalVenueName(m.field_title ?? "");
    if (!field) continue;
    const key = `${matchStart.getTime()}|${field}`;
    const prior = scheduledByKey.get(key);
    if (prior) {
      // Multiple mdapi_matches rows can share a (start, field) key
      // when the same match is represented twice (rare; defensive).
      if (m.is_cancelled) prior.matchCanceled = true;
    } else {
      scheduledByKey.set(key, {
        city,
        field,
        matchStart,
        matchCanceled: !!m.is_cancelled,
      });
    }
  }
  const scheduledMatches = [...scheduledByKey.values()].sort(
    (a, b) => a.matchStart.getTime() - b.matchStart.getTime(),
  );

  return { rows: out, scheduledMatches };
}

// Convenience wrapper for secondary readers that want the CSV-era
// row shape directly. Each consumer's internal logic stays unchanged.
export async function fetchLegacyMatchRegistrations(
  supabase: SupabaseClient,
  opts: FetchJoinedOpts = {},
  membershipWindows?: MembershipWindowsByUserId,
): Promise<LegacyMatchRegRow[]> {
  const { rows } = await fetchJoinedMatchPlayers(
    supabase,
    opts,
    membershipWindows,
  );
  return rows.map(toLegacyShape);
}
