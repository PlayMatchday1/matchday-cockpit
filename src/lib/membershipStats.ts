import { isUsRow } from "./cityAccount";
import type { FinMember } from "./useFinanceData";
import { cityFromAbbr } from "./cityMap";

/* THE ONE DEFINITION OF "INTERNAL". Exported since 2026-08-31 so lapsedSpots can apply the same
 * staff filter to the removal list — it had none, and a staff row would have been listed as
 * removable. A second copy of this regex is how the four @playmatchday.com accounts read as
 * members for a month. */
export const INTERNAL_EMAIL_RX = /@matchday\.|@playmatchday\./i;

/* FAKE ACCOUNTS ARE NOT MEMBERS (Ryan, 2026-11-16). @matchday.com accounts are fake players; they
 * hold $0 memberships only so they show gold in the app, and must never appear as members anywhere:
 * not listed, not counted, not in membership revenue. The memberships stay active in MatchDay and
 * Stripe on purpose. Staff (@playmatchday.com) are real people and are NOT matched here; they stay
 * listed and out of the paying count through INTERNAL_EMAIL_RX. The "@" before "matchday" is what
 * keeps playmatchday.com out of this test. */
export const FAKE_ACCOUNT_EMAIL_RX = /@matchday\./i;
export const isFakeAccountEmail = (email: string | null | undefined): boolean => !!email && FAKE_ACCOUNT_EMAIL_RX.test(email);

// Structural subset that all membership predicates need. FinMember
// (read path) and MemberRow (import path before insert, no id yet)
// both satisfy this — lets us compute snapshots from either side.
export type MemberLike = Pick<
  FinMember,
  "status" | "price_cents" | "email" | "activation_date" | "canceled_at" | "city"
>;

/* THE ONE MAPPING FROM A RAW mdapi_subscriptions ROW TO MemberLike.
 *
 * It lives here, beside the predicates that consume it, because the mapping IS part of the
 * predicate: `price` is DOLLARS in the table and `price_cents` is what isPaidExternalMember tests,
 * so a caller that forgets the ×100 does not get a type error — it gets a plausible number. The
 * snapshot builder and the Home tile both call this; a second copy is how per_match_rate and
 * cost_per_match ended up $36 apart.
 *
 * RETURNS NULL for a city_identifier outside the cockpit map, which is a SKIP, not a zero. The
 * snapshot builder has always dropped those rows; Home must drop the same ones or the two tiles
 * disagree the moment a new market appears in the API before it appears in cityMap. (Today: zero
 * ACTIVE rows are affected, so this costs nothing and prevents the next Warsaw.) */
export function memberLikeFromSubscription(r: {
  status?: string | null; price?: number | null; member_email?: string | null;
  activation_date?: string | null; canceled_at?: string | null; city_identifier?: string | null;
  city_account?: string | number | null;
}): MemberLike | null {
  // A CITY ON ITS OWN STRIPE ACCOUNT IS NOT A US MEMBER, mapped city or not (lib/cityAccount).
  if (!isUsRow(r)) return null;
  const city = cityFromAbbr(r.city_identifier ?? null);
  if (!city) return null;
  return {
    status: r.status ?? "",
    price_cents: Math.round((r.price ?? 0) * 100),
    email: r.member_email ?? null,
    activation_date: r.activation_date ?? null,
    canceled_at: r.canceled_at ?? null,
    city,
  };
}

/** ACTIVE MEMBERS, THE ONE DEFINITION: paying, external, activated, status ACTIVE. Both the Home
 *  tile and the Membership tile resolve to this — see membership-parity-test.ts. */
export function countActiveMembers(
  rows: readonly Parameters<typeof memberLikeFromSubscription>[0][], asOf: Date,
): number {
  let n = 0;
  for (const r of rows) { const m = memberLikeFromSubscription(r); if (m && isActiveAsOf(m, asOf)) n++; }
  return n;
}

/* THE PAYING-MEMBER RULE: a subscription counts as a member when its plan's monthly price is ABOVE
 * $5 (Ryan, 2026-10-27, to match the investor deck). The $1 a month plans, $0 comps (and
 * ADDED_FROM_ADMIN, which the mirror never carries), staff and test addresses and unfinished
 * checkouts stay out; see isPaidExternalMember. mdapi_subscriptions.price is whole dollars, so
 * "above $5" means a plan of $6 or more.
 *
 * HISTORY. 2026-10-14 to 2026-10-21: $15 floor (Jaimee's "Paid signup" definition). 2026-10-21 to
 * 2026-10-27: above $0, which let the legacy $1 a month plans back in. Before 2026-10-14: price > 0.
 * Frozen snapshot months keep the rule they were taken under.
 *
 * THIS IS THE PLAN PRICE, NOT WHAT WAS CHARGED. A member on the $1 first-month offer carries the full
 * city plan price ($66 in most cities), so they count from signup. The deck counts a member only
 * after a membership charge above $5; tying Stripe charges to members is the next step (2026-10-27),
 * and until then pages say so (PAID_MEMBER_PROMO_NOTE).
 *
 * SQL HOLDS ONE MIRROR of this value (paid_member_subscription, migration 0235), because the
 * database cannot import it. scripts/membership-floor-test.ts fails if the two differ. */
export const PAID_MEMBER_MIN_PRICE_CENTS = 501;
/** The rule as page copy says it, so copy cannot drift from the rule. */
export const PAID_MEMBER_RULE_LABEL = "plan above $5";
/** Where the Clubhouse count and the investor deck differ, said once for every page. */
export const PAID_MEMBER_PROMO_NOTE = "Members on the $1 first-month offer count from signup; the investor deck counts them after their first charge above $5.";
export const PAID_MEMBER_EXCLUDES = `Excludes $1 a month plans, $0 plans (comps) and internal accounts. ${PAID_MEMBER_PROMO_NOTE}`;

/** A raw mdapi_subscriptions row (price in DOLLARS) against the paying-member rule, with no city
 *  mapping — for readers that must not drop an unmapped city, such as the membership windows. */
export function isPaidMemberSubscription(r: {
  status?: string | null; price?: number | string | null; member_email?: string | null;
}): boolean {
  return isPaidExternalMember({
    status: r.status ?? "",
    price_cents: Math.round(Number(r.price ?? 0) * 100),
    email: r.member_email ?? null,
    activation_date: null, canceled_at: null, city: "",
  });
}

export function isPaidExternalMember(m: MemberLike): boolean {
  if (!(m.price_cents >= PAID_MEMBER_MIN_PRICE_CENTS)) return false;
  if (m.email && INTERNAL_EMAIL_RX.test(m.email)) return false;
  // Stripe INCOMPLETE / INCOMPLETE_EXPIRED never completed checkout —
  // they were never charged. ACTIVE / PAST_DUE / CANCELED / UNPAID all
  // mean "paid at some point" and stay in scope.
  if (m.status?.toUpperCase().startsWith("INCOMPLETE")) return false;
  return true;
}

// activation_date is YYYY-MM-DD plain date — parse as local midnight so
// the 1st of the month doesn't UTC-shift into the prior month. canceled_at
// is a full ISO timestamp; default Date parser handles it (TZ embedded).
export function parseMemberDate(s: string | null): Date | null {
  if (!s) return null;
  const ymd = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (ymd) return new Date(+ymd[1], +ymd[2] - 1, +ymd[3]);
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function inMonth(d: Date | null, ref: Date): boolean {
  if (!d) return false;
  return (
    d.getFullYear() === ref.getFullYear() && d.getMonth() === ref.getMonth()
  );
}

export function monthLabel(ref: Date): string {
  return ref.toLocaleDateString("en-US", { month: "short", year: "numeric" });
}

export function monthShort(ref: Date): string {
  return ref.toLocaleDateString("en-US", { month: "short" });
}

export function lastNMonths(n: number, now: Date): Date[] {
  const out: Date[] = [];
  for (let i = n - 1; i >= 0; i--) {
    out.push(new Date(now.getFullYear(), now.getMonth() - i, 1));
  }
  return out;
}

// The cancel-policy window: cancellations from the 6th of one month through the 6th of the next
// roll off at the end of that next month. So "currently churning" = members who cancelled in the
// rolling window aligned to the cycle ending on the 6th of THIS month: [6th of prior month, 6th of
// this month] INCLUSIVE OF BOTH ENDS, still flagged ACTIVE. Cancellations from the 7th of THIS
// month onward belong to the next cycle and aren't churning yet.
//
// ── BOUNDARY CHANGED 2026-08-31: THE 6th IS NOW IN-WINDOW ────────────────────────────────────
// This was [6th of M-1, 6th of M) — exclusive at the far end, so a cancellation stamped ON the
// 6th fell through into the next cycle. Members by City states the same window as "Jul 6 – Aug 6"
// and reads it inclusive; two coexisting definitions of one window is exactly the class of
// ambiguity that produced the 395-vs-406 confusion, so the estate now holds ONE. Measured effect
// on production 2026-08-31: the live Churning KPI on the Membership page moves 81 -> 82. One
// person cancelled on 2026-08-06 and had been silently excluded.
export function isChurning(m: MemberLike, now: Date): boolean {
  if (!isPaidExternalMember(m)) return false;
  if (m.status !== "ACTIVE") return false;
  const canceled = parseMemberDate(m.canceled_at);
  if (!canceled) return false;
  const windowStart = new Date(now.getFullYear(), now.getMonth() - 1, 6);
  const windowEnd = new Date(now.getFullYear(), now.getMonth(), 7); // exclusive — covers all of the 6th
  return canceled >= windowStart && canceled < windowEnd;
}

export function isActiveMember(m: MemberLike): boolean {
  return m.status === "ACTIVE" && isPaidExternalMember(m);
}

// PAST_DUE members: card declined and is being retried in dunning, but
// they're still real ongoing members and recovery candidates, not churn.
// Surfaced as their own bucket next to active — deliberately NOT merged
// into the active count (active stays strict ACTIVE-only).
export function isPastDueMember(m: MemberLike): boolean {
  return m.status === "PAST_DUE" && isPaidExternalMember(m);
}

// First moment a cancellation no longer counts as active. Mirrors the grace cycle in isChurning:
// a cancellation on day [7, 31] of month M rolls off at start of day 7 of M+1. A cancellation on
// day [1, 6] of month M rolls off at start of day 7 of M (caught by the same cycle ending on the
// 6th of M).
//
// CURRENTLY UNCALLED. Nothing in src or scripts references it; it is kept in step with isChurning
// on the 2026-08-31 inclusive-boundary change so that a future caller does not inherit the old
// exclusive rule and reintroduce the two-definitions problem.
function rollOffDate(canceled: Date): Date {
  const day = canceled.getDate();
  const monthOffset = day >= 7 ? 1 : 0;
  return new Date(
    canceled.getFullYear(),
    canceled.getMonth() + monthOffset,
    7,
  );
}

// Point-in-time variant of isActiveMember. At asOf=today, equivalent
// to isActiveMember (strict status=ACTIVE + paid). At asOf=past, used
// by historical charts and snapshots — answers "who was an active
// paying member on this date." Anyone in their cancellation cycle is
// counted as churning by isChurning, not as active here.
//
// Legacy data note: CANCELED rows with canceled_at=NULL are excluded from historical buckets
// entirely. This said "~439" and was 47% understated: measured on production 2026-08-31 it is
// 644 of 2,200 non-$0 cancellations, or 29.3%, and every one of them also has cancel_reason NULL
// — no cancellation event was ever recorded for them. Earlier months in the All-Time chart
// undercount as a result, and by more than this note used to imply.
export function isActiveAsOf(m: MemberLike, asOf: Date): boolean {
  if (!isPaidExternalMember(m)) return false;
  const activated = parseMemberDate(m.activation_date);
  if (!activated || activated > asOf) return false;
  if (m.status !== "ACTIVE") return false;
  return true;
}

// Point-in-time PAST_DUE, mirroring isActiveAsOf (activation <= asOf,
// paid, status currently PAST_DUE). Used by the snapshot so prior
// months can render their Past Due bucket.
export function isPastDueAsOf(m: MemberLike, asOf: Date): boolean {
  if (!isPaidExternalMember(m)) return false;
  const activated = parseMemberDate(m.activation_date);
  if (!activated || activated > asOf) return false;
  return m.status === "PAST_DUE";
}

// Point-in-time variant of isChurning. Same rolling [6th of M-1, 6th of M] INCLUSIVE window as
// isChurning — changed in step with it on 2026-08-31 — but anchored on asOf's calendar month
// rather than now's. "Active at asOf" replaces the m.status check for the same reason as
// isActiveAsOf. This one feeds members_monthly_snapshots.churning_count, so already-written
// snapshot rows keep their old value until the nightly cron rewrites the current month.
export function isChurningAsOf(m: MemberLike, asOf: Date): boolean {
  if (!isPaidExternalMember(m)) return false;
  if (!isActiveAsOf(m, asOf)) return false;
  const canceled = parseMemberDate(m.canceled_at);
  if (!canceled) return false;
  const windowStart = new Date(asOf.getFullYear(), asOf.getMonth() - 1, 6);
  const windowEnd = new Date(asOf.getFullYear(), asOf.getMonth(), 7); // exclusive — covers all of the 6th
  return canceled >= windowStart && canceled < windowEnd;
}

export function isNewInMonth(m: MemberLike, ref: Date): boolean {
  if (!isPaidExternalMember(m)) return false;
  // Exclude members with status=CANCELED but no canceled_at — these are
  // legacy/imported rows where we lost the full lifecycle. Counting them
  // as "new" without a corresponding cancellation event creates phantom
  // growth that doesn't show up in the active members chart. See audit
  // diagnosis from May 4 2026 session.
  const status = m.status?.toUpperCase() ?? "";
  if (status === "CANCELED" && !parseMemberDate(m.canceled_at)) return false;
  return inMonth(parseMemberDate(m.activation_date), ref);
}

// Cancellations book-keeping: every canceled_at falling in the
// reference month, regardless of past/future or status. Overlaps
// intentionally with isChurning on the 1st-5th of the current month.
export function isCancelledInMonth(m: MemberLike, ref: Date): boolean {
  if (!isPaidExternalMember(m)) return false;
  return inMonth(parseMemberDate(m.canceled_at), ref);
}

export type CityMembershipRow = {
  city: string;
  active: number;
  pastDue: number;
  newThisMonth: number;
  cancelled: number;
  net: number;
};

export function buildCityMembershipRows(
  members: MemberLike[],
  cities: readonly string[],
  now: Date,
): CityMembershipRow[] {
  return cities
    .map((city) => {
      const cityMembers = members.filter((m) => m.city === city);
      const active = cityMembers.filter(isActiveMember).length;
      const pastDue = cityMembers.filter(isPastDueMember).length;
      const newThisMonth = cityMembers.filter((m) => isNewInMonth(m, now))
        .length;
      const cancelled = cityMembers.filter((m) => isCancelledInMonth(m, now))
        .length;
      return {
        city,
        active,
        pastDue,
        newThisMonth,
        cancelled,
        net: newThisMonth - cancelled,
      };
    })
    .sort((a, b) => b.active - a.active);
}

export type MonthBucket = {
  month: Date;
  label: string;
  newCount: number;
  cancelledCount: number;
  isCurrent: boolean;
};

export function buildMonthlyBuckets(
  members: MemberLike[],
  monthsBack: number,
  now: Date,
): MonthBucket[] {
  const months = lastNMonths(monthsBack, now);
  return months.map((m, i) => ({
    month: m,
    label: monthShort(m),
    newCount: members.filter((mb) => isNewInMonth(mb, m)).length,
    cancelledCount: members.filter((mb) => isCancelledInMonth(mb, m)).length,
    isCurrent: i === months.length - 1,
  }));
}

// Subset of a match_registrations row needed to compute member
// attendance. Both the in-app MatchRow (post-parsing) and the raw
// DB row shape can satisfy this — pass match_start as either a Date
// or a parseable string.
export type AttendanceRow = {
  match_start: string | Date;
  payment_type: string | null;
  email: string | null;
};

export type AvgMatchesResult = {
  avg: number;
  membersTracked: number;
};

// Average member attendance for the reference month.
// - Filter attendance to type_of_payment === MEMBER and match_start in ref month.
// - Lowercase-match attendance email to fin_members email (members
//   already filtered through isPaidExternalMember, which excludes
//   INCOMPLETE / internal / price=0 rows).
// - Group by member email, count matches per member.
// - avg = total_matches / members_with_at_least_one_match
//   (denominator is "members tracked" — not the entire active base).
// - Returns { avg: 0, membersTracked: 0 } when nothing matches.
export function computeAvgMatchesPerMember(
  members: MemberLike[],
  attendance: AttendanceRow[],
  ref: Date,
): AvgMatchesResult {
  const eligibleEmails = new Set<string>();
  for (const m of members) {
    if (!isPaidExternalMember(m)) continue;
    if (!m.email) continue;
    eligibleEmails.add(m.email.toLowerCase());
  }
  if (eligibleEmails.size === 0) return { avg: 0, membersTracked: 0 };

  const matchesByMember = new Map<string, number>();
  for (const a of attendance) {
    if (!a.email) continue;
    if ((a.payment_type ?? "").toUpperCase() !== "MEMBER") continue;
    const matchDate =
      a.match_start instanceof Date ? a.match_start : parseAttendanceDate(a.match_start);
    if (!matchDate) continue;
    if (!inMonth(matchDate, ref)) continue;
    const key = a.email.toLowerCase();
    if (!eligibleEmails.has(key)) continue;
    matchesByMember.set(key, (matchesByMember.get(key) ?? 0) + 1);
  }

  const membersTracked = matchesByMember.size;
  if (membersTracked === 0) return { avg: 0, membersTracked: 0 };
  const total = [...matchesByMember.values()].reduce((s, n) => s + n, 0);
  return { avg: total / membersTracked, membersTracked };
}

// Wall-clock parse for "YYYY-MM-DD HH:MM:SS"-style strings — same
// idea as useMatchData's parseLocal, kept inline so this module
// doesn't depend on UI code.
function parseAttendanceDate(s: string): Date | null {
  const parts = s.slice(0, 16).split(/[- T:]/);
  if (parts.length < 3) return null;
  const [yr, mo, dy, hr = "0", mn = "0"] = parts;
  const [y, m, d, h, n] = [yr, mo, dy, hr, mn].map(Number);
  if ([y, m, d, h, n].some((x) => Number.isNaN(x))) return null;
  return new Date(y, m - 1, d, h, n);
}

export type MembershipSnapshotPayload = {
  month: string; // YYYY-MM-01
  active_count: number;
  past_due_count: number;
  new_count: number;
  cancelled_count: number;
  churning_count: number;
  avg_matches_per_member: number | null;
  members_tracked: number | null;
  by_city: Record<
    string,
    { active: number; pastDue: number; new: number; cancelled: number }
  >;
  source_file_name?: string;
};

// `asOf` (formerly `now`) is the moment the snapshot represents — what
// "active" and "churning" meant on that date. The month bucket is
// derived from asOf's calendar month. New/cancelled stay month-based
// (count activations/cancellations that fell within the bucket month)
// and don't depend on asOf's day, so they read correctly for any
// reasonable asOf in the target month.
export function computeMonthlySnapshot(
  members: MemberLike[],
  attendance: AttendanceRow[],
  cities: readonly string[],
  asOf: Date,
  sourceFileName?: string,
): MembershipSnapshotPayload {
  const monthIso = `${asOf.getFullYear()}-${String(asOf.getMonth() + 1).padStart(2, "0")}-01`;

  const byCity: MembershipSnapshotPayload["by_city"] = {};
  for (const city of cities) {
    const cm = members.filter((m) => m.city === city);
    byCity[city] = {
      active: cm.filter((m) => isActiveAsOf(m, asOf)).length,
      pastDue: cm.filter((m) => isPastDueAsOf(m, asOf)).length,
      new: cm.filter((m) => isNewInMonth(m, asOf)).length,
      cancelled: cm.filter((m) => isCancelledInMonth(m, asOf)).length,
    };
  }

  const { avg, membersTracked } = computeAvgMatchesPerMember(
    members,
    attendance,
    asOf,
  );

  return {
    month: monthIso,
    active_count: members.filter((m) => isActiveAsOf(m, asOf)).length,
    past_due_count: members.filter((m) => isPastDueAsOf(m, asOf)).length,
    new_count: members.filter((m) => isNewInMonth(m, asOf)).length,
    cancelled_count: members.filter((m) => isCancelledInMonth(m, asOf)).length,
    churning_count: members.filter((m) => isChurningAsOf(m, asOf)).length,
    avg_matches_per_member: membersTracked > 0 ? avg : null,
    members_tracked: membersTracked > 0 ? membersTracked : null,
    by_city: byCity,
    source_file_name: sourceFileName,
  };
}
