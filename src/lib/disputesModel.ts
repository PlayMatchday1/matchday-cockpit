import { zoneOfCity, tzLabelOfCity } from "@/lib/matchTimezone";
// Disputes page: the pure part. Status buckets, the evidence checklist, the verdict and the plain-text
// evidence packet. No I/O here; disputesServer.ts reads Stripe, the backend and our tables and hands
// this file plain values. (Ryan, 2026-11-18; matching rules in docs/disputes/investigation.md.)
//
// TIME MODELS. Every instant here is TRUE UTC (Stripe epochs, backend ISO strings, mdapi_matches
// start_date_utc), shown in America/Chicago. Match `start_date` (wall clock) is never read by this file.
// Cancel-confirmation endsAt / lastChargeDate are Central CALENDAR DATES (YYYY-MM-DD) as the app showed them.
//
// NEVER FABRICATE. Every line of the checklist and the packet comes from a value passed in; a value
// that is absent is reported as missing, never filled with a default that reads like evidence.

export type DisputeBucket = "needs_response" | "under_review" | "closed";

export function bucketOf(status: string): DisputeBucket {
  // appeal_* are Stripe's statuses when the bank rejects our response and the dispute can be appealed
  // (docs.stripe.com/disputes/arbitration). They are open again, never "lost".
  if (status === "needs_response" || status === "warning_needs_response" || status === "appeal_needs_response") return "needs_response";
  if (status === "under_review" || status === "warning_under_review" || status === "appeal_under_review") return "under_review";
  return "closed"; // won, lost, warning_closed, prevented
}

/** The member a dispute was matched to, or null. `via` says which route found them. */
export type DisputeMember = {
  userId: number;
  name: string | null;
  city: string | null;
  membershipId: number | null;
  via: "invoice" | "customer" | "backend" | "charges";
  /** The MatchDay account was deleted (MatchDay renames it "Deleted Account", email del_…@playmatchday.com). */
  deleted?: boolean;
  /** The cardholder's name on the disputed charge (Stripe billing details), shown when the account was deleted. */
  cardName?: string | null;
  /** Their email on MatchDay (mdapi_users), null for a deleted account's del_ alias. */
  email?: string | null;
};
/** Who the charge belongs to in Stripe's own terms (Ryan, 2026-12-17), so staff can find them in Stripe fast. */
export type StripeWho = { name: string | null; email: string | null; last4: string | null };
/** Our email when it differs from Stripe's (case and spaces ignored); null when they match or ours is unknown. */
export function otherEmail(row: DisputeRow): string | null {
  const ours = row.member?.email?.trim() ?? null;
  const theirs = row.stripe?.email?.trim() ?? null;
  if (!ours) return null;
  return theirs && theirs.toLowerCase() === ours.toLowerCase() ? null : ours;
}
/** "Visa •••• 4242"; null with neither brand nor last 4. */
export function cardLabel(row: DisputeRow): string | null {
  const b = row.cardBrand ? (row.cardBrand === "amex" ? "Amex" : row.cardBrand[0].toUpperCase() + row.cardBrand.slice(1)) : null;
  const l = row.stripe?.last4 ? `•••• ${row.stripe.last4}` : null;
  return [b, l].filter(Boolean).join(" ") || null;
}
/** The Stripe page for this charge: the payment, where the dispute and its Respond button live. */
export function stripePaymentUrl(row: DisputeRow): string {
  return row.paymentIntentId ? `https://dashboard.stripe.com/payments/${row.paymentIntentId}` : `https://dashboard.stripe.com/disputes/${row.id}`;
}

/** The member's name for the list and header: a deleted account shows the cardholder's name from the charge. */
export function memberTitle(m: DisputeMember): string {
  if (m.deleted) return m.cardName ?? "Deleted account";
  return m.name ?? `Player ${m.userId}`;
}

/** The player's name on records and the packet: a deleted account shows the cardholder's name, marked deleted. */
export function recordName(row: DisputeRow, ev: DisputeEvidence | null, mf: MatchFeeEvidence | null): string {
  const t = ev?.account ?? mf?.account ?? null;
  if (row.member?.deleted) {
    const n = t?.deleted?.stripe?.name ?? row.member.cardName ?? t?.deleted?.last?.name ?? null;
    return n ? `${n} (deleted account)` : "Deleted account";
  }
  return ev?.customerName ?? mf?.customerName ?? row.member?.name ?? "Player";
}

/** A deleted MatchDay account behind a dispute: who it was and when it went (Ryan, 2026-12-16). */
export type DeletedTrace = {
  /** deleted_users.created_at, from GET /admin/players/deleted?id=; null when it could not be read. */
  deletedAt: string | null;
  /** What the account held when it was deleted (deleted_users). */
  last: { name: string | null; email: string | null; phone: string | null } | null;
  /** The Stripe customer on the charge: name, email and phone as Stripe holds them. */
  stripe: { name: string | null; email: string | null; phone: string | null } | null;
  /** Reads that failed, in words; empty when everything was read. */
  notes: string[];
};

/** Another MatchDay account the same person holds: the same card, email or phone. */
export type LinkedAccount = {
  userId: number;
  name: string | null;
  createdAt: string | null;
  deleted: boolean;
  via: ("card" | "email" | "phone")[];
  /** Matches held in the disputed charge's period on this account (same rule as the member's own). */
  periodMatches: PeriodMatch[] | null;
  bookingsTotal: number | null;
  lastBookedAt: string | null;
};

/** Everything we found about the person behind a dispute beyond the matched account. */
export type AccountTrace = {
  deleted: DeletedTrace | null;
  linked: LinkedAccount[];
  /** How the card search went: "searched" (n other charges), or why it could not run. */
  cardSearch: string;
};

/** One row of the list. NO IP, NO DEVICE, NO EMAIL: the list never carries them. */
export type DisputeRow = {
  id: string;
  status: string;
  bucket: DisputeBucket;
  amountCents: number;
  currency: string;
  reason: string;
  createdAt: string; // ISO UTC
  dueBy: string | null; // ISO UTC
  pastDue: boolean;
  hasEvidence: boolean;
  chargeId: string | null;
  chargedAt: string | null; // the disputed charge, ISO UTC
  paymentIntentId: string | null;
  customerId: string | null;
  member: DisputeMember | null;
  isMembershipCharge: boolean; // the payment intent is a membership invoice (stripe_member_invoices)
  /** The disputed charge's own metadata (the app sets matchId / userMatchId on match fees). Not PII. */
  chargeMatchId: number | null;
  /** Card brand of the disputed charge (Mastercard has a 19-page evidence limit). */
  cardBrand: string | null;
  /** The cardholder as Stripe shows them: billing name and email (else the Customer's), and the card's last 4. */
  stripe?: StripeWho | null;
  /** Stripe's intended_submission_method (manual, prefer_manual, prefer_smart_disputes, smart_disputes), raw. */
  submissionMethod: string | null;
  submissionCount: number;
  /** Open again after we responded: the bank came back (pre-arbitration or an appeal window). */
  cameBack: boolean;
  /** When the Clubhouse staged the current draft (latest landed stage, not withdrawn), set by the list route. */
  stagedAt?: string | null;
  /** A staff decision that overrides the advice (Ryan, 2026-12-17, yazan): who, when and why. The computed verdict
   *  is still shown beside it. Read fresh from change_log on every request. */
  override?: VerdictOverride | null;
};

/** Due in 3 Central days or less (or past due), still needing a response. */
export const URGENT_DAYS = 3;
export const isUrgent = (r: { bucket: DisputeBucket; dueBy: string | null }, now = new Date()) =>
  r.bucket === "needs_response" && !!r.dueBy && daysUntil(r.dueBy, now) <= URGENT_DAYS;

/** "Cardholder says they cancelled on", from the bank's claim. Kept by us: Stripe deletes bank documents later. */
export type CancelClaim = { date: string; channel: string; note: string | null; setBy: string | null; setAt: string | null };
export const CLAIM_CHANNELS: Record<string, string> = {
  app: "In the app", email: "By email", phone: "By phone", chat: "By text or chat", website: "On the website",
  bank: "Through their bank", unspecified: "Channel not stated", other: "Other",
};
/** A cancel request we hold from the player, on any channel. */
export type CancelRequest = { at: string; channel: "app" | "whatsapp" | "sms" | "chat"; what: string };

export const REASON_LABEL: Record<string, string> = {
  subscription_canceled: "Canceled subscription",
  fraudulent: "Unrecognized",
  product_unacceptable: "Not as described",
  credit_not_processed: "Credit not processed",
  product_not_received: "Not received",
  general: "General",
  debit_not_authorized: "Debit not authorized",
  duplicate: "Duplicate",
  unrecognized: "Unrecognized",
  customer_initiated: "Customer initiated",
  bank_cannot_process: "Bank cannot process",
  incorrect_account_details: "Incorrect account details",
  insufficient_funds: "Insufficient funds",
  noncompliant: "Noncompliant",
};
export const reasonLabel = (r: string) => REASON_LABEL[r] ?? r.replace(/_/g, " ");

export const STATUS_LABEL: Record<string, string> = {
  needs_response: "Needs response", warning_needs_response: "Inquiry · needs response",
  under_review: "Under review", warning_under_review: "Inquiry · under review",
  won: "Won", lost: "Lost", warning_closed: "Inquiry closed", prevented: "Prevented",
  appeal_needs_response: "Came back · needs response", appeal_under_review: "Came back · under review",
};

// ── Central time ──────────────────────────────────────────────────────────────────────────────
const TZ = "America/Chicago";
export const centralYmd = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date(iso));
/** A match start (true UTC, mdapi_matches.start_date_utc) in the match city's own time, labelled:
 *  "Dec 1, 2026, 8:30 PM Eastern". Falls back to Central when the city is not known. */
export function matchTime(iso: string, city: string | null | undefined): string {
  const zone = zoneOfCity(city) ?? TZ;
  const t = new Intl.DateTimeFormat("en-US", { timeZone: zone, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
  return `${t} ${zoneOfCity(city) ? tzLabelOfCity(city) : "Central"}`;
}

/** First day of the charged period as a reader would name it. Stripe's period starts can sit a second before
 *  midnight in another zone (papi Ade: 04:59:59 UTC, still Nov 30 in Central) while the charge lands the next
 *  day; when the charge came within two days after the period start, the charge's day is the start. Callers pass
 *  the invoice's billing time when known, so a renewal collected on a retry days later still starts on its own day. */
export function periodStartDay(periodStart: string, chargedAt: string | null): string {
  const ps = new Date(periodStart).getTime();
  const ch = chargedAt ? new Date(chargedAt).getTime() : NaN;
  return centralDate(Number.isFinite(ch) && ch >= ps && ch - ps < 2 * 86_400_000 ? chargedAt! : periodStart);
}

/** Calendar days between two instants, counted on Central dates (Nov 14 to Dec 1 = 17). */
export function calendarDaysBetween(fromIso: string, toIso: string): number {
  const ymd = (iso: string) => { const [m, d, y] = new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso)).split("/").map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((ymd(toIso) - ymd(fromIso)) / 86_400_000);
}

export const centralDay = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric" }).format(new Date(iso));
export const centralDate = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric", year: "numeric" }).format(new Date(iso));
export const centralDateTime = (iso: string) =>
  new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(iso)) + " Central";
/** A Central calendar date (YYYY-MM-DD) as "Nov 30, 2026", without passing through an instant. */
export function ymdLabel(ymd: string, withYear = true): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return withYear ? `${months[m - 1]} ${d}, ${y}` : `${months[m - 1]} ${d}`;
}
export const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** Whole Central days from today to the due date (0 = due today, negative = past). */
export function daysUntil(dueIso: string, now: Date = new Date()): number {
  const dayNum = (ymd: string) => { const [y, m, d] = ymd.split("-").map(Number); return Date.UTC(y, m - 1, d) / 86_400_000; };
  return Math.round(dayNum(centralYmd(dueIso)) - dayNum(centralYmd(now.toISOString())));
}

// ── Evidence, as disputesServer hands it over ─────────────────────────────────────────────────
export type TermsAcceptance = {
  acceptedAt: string; termsVersion: string | null; chargeText: string | null; appVersion: string | null;
  firstChargeCents: number; monthlyChargeCents: number; firstFullChargeAt: string;
  ipAddress: string | null; userAgent: string | null;
  firstChargeBeforeTaxCents?: number | null; monthlyPriceBeforeTaxCents?: number | null; taxRatePercent?: number | string | null;
};
export type CancelConfirmation = {
  confirmedAt: string; outcome: string; endsAt: string | null; lastChargeDate: string | null;
  lastChargeBeforeTaxCents: number | null; cancelReason: string | null; appVersion: string | null;
  ipAddress: string | null; userAgent: string | null;
};
export type PeriodMatch = { startUtc: string; field: string | null; city: string | null; checkedIn: boolean; status: string | null;
  /** When the spot was booked (mdapi_match_players.created_at, the earliest row on the match). */
  bookedAt?: string | null; /** FREE = a membership spot, PAID = paid for. */ paidStatus?: string | null };

/**
 * Matches booked AFTER the disputed charge, in the charged period, the match not cancelled and the spot not
 * cancelled (Ryan, 2026-12-16): the booking time itself must be after the charge, not just the match.
 */
export function bookedAfterCharge(ev: DisputeEvidence, chargedAt: string | null): PeriodMatch[] {
  if (!chargedAt) return [];
  return (ev.periodMatches ?? []).filter((x) => !!x.bookedAt && x.bookedAt > chargedAt);
}
/** "After the Dec 1 charge they kept booking matches with their membership: Dec 7, Dec 10 and Dec 15, 2026 at Crossbar Rowlett." */
export function bookingLine(ms: PeriodMatch[], chargedAt: string): string {
  const days = dayList(ms.map((x) => matchDay(x.startUtc, x.city)));
  const fields = new Set(ms.map((x) => x.field ?? ""));
  const at = fields.size === 1 && ms[0].field ? ` at ${ms[0].field}` : "";
  const how = ms.every((x) => x.paidStatus === "FREE") ? " with their membership" : "";
  return `After the ${centralDay(chargedAt)} charge they kept booking matches${how}: ${days}${at}.`;
}
export type ChatSummary = { channel: string | null; createdAt: string; lastMessageAt: string | null };

export type DisputeEvidence = {
  /** Why the backend evidence could not be read, if it could not (404, 409, unreachable). */
  backendNote: string | null;
  membership: {
    id: number; joinedAt: string | null; canceledAt: string | null; cancelReason: string | null;
  } | null;
  terms: TermsAcceptance | null;
  cancel: CancelConfirmation | null;
  /** The period the disputed charge paid for, ISO UTC; null when it could not be read. */
  period: { start: string; end: string; source: "stripe-invoice" } | null;
  billingReason: string | null; // subscription_create | subscription_cycle | …
  periodMatches: PeriodMatch[] | null; // null = not read
  priorPaidCharges: number | null; // paid membership invoices before this one
  refundsOnCharge: number | null; // cents refunded on the disputed charge (fin_txn), null = not read
  chats: ChatSummary[] | null;
  customerName: string | null;
  customerEmail?: string | null;
  subscriptionId?: string | null;
  invoiceId?: string | null;
  /**
   * The disputed charge's invoice as Stripe holds it (Ryan, 2026-12-17): when it was billed (finalized) and every
   * payment attempt on it, oldest first. A renewal that was declined and collected on Stripe's automatic retry is
   * the same invoice: compare by invoice and period, never by the date the money finally came in. null = not read.
   */
  invoice?: { id: string; number: string | null; billedAt: string; attempts: { at: string; ok: boolean; code: string | null }[] } | null;
  /** Refunds on the disputed charge with their dates (fin_txn), null = not read. */
  refunds?: { at: string; cents: number }[] | null;
  credits?: CreditWrite[] | null;
  claim?: CancelClaim | null;
  /** Every cancel request we hold from them: in-app cancels and chat messages that mention cancelling. */
  cancelRequests?: CancelRequest[] | null;
  /** Bookings (spots held) on matches that started after the claimed cancel date; null = no claim or not read. */
  afterClaim?: { matches: PeriodMatch[]; bookedAfter: number } | null;
  /** Membership charges (no matchId) after the claimed date and before the disputed charge, read from Stripe. */
  renewalsAfterClaim?: { at: string; cents: number; succeeded: boolean; disputed: boolean; refundedCents: number }[] | null;
  /** Membership invoices left open or uncollectible before the disputed charge (null = not read). */
  unpaidBefore?: number | null;
  /** A deleted account, other accounts the same person holds, and how the card search went. */
  account?: AccountTrace | null;
  /** Their memberships before this charge: how many, since when, membership matches played (null = not read). */
  history?: MembershipHistory | null;
  /**
   * What their app asked our server about the membership, from our request log (app_request_log, kept 90 days,
   * from 2026-11-06): every membership request, and whether any was a cancel. `from`/`to` are the first and last
   * request of theirs we hold on any route. null = not read. (Ryan, 2026-12-17, yazan.)
   */
  requestLog?: RequestLogSummary | null;
  /** Membership spots (FREE) they held on matches that went ahead, from joining to the charge; attendance as marked. */
  memberBookings?: MemberBooking[] | null;
  /** The membership's status in our copy now (mdapi_subscriptions), e.g. ACTIVE; null = not read. */
  membershipStatus?: string | null;
  /** Read for fraudulent / unrecognized disputes only. */
  customerHistory?: CustomerHistory | null;
  /** Fraudulent / unrecognized only: membership play up to today (not just before the charge), and their
   *  "join a match" requests with the IP each came from. */
  historyToDate?: MembershipHistory | null;
  joinRequests?: JoinRequests | null;
};
/**
 * Who they are to us, for "I did not authorize this" (fraudulent / unrecognized; Ryan, 2026-12-17, Daniel Contreras):
 * our account's age, the Stripe customer's age, and every successful charge on the customer before the disputed one,
 * each marked same card (Stripe's card fingerprint) or not, disputed or not. null fields = not read.
 */
export type CustomerHistory = {
  accountCreatedAt: string | null;
  stripeCustomerSince: string | null;
  card: { brand: string | null; last4: string | null } | null;
  priorCharges: PriorCharge[] | null;
  /** More than 100 earlier charges: the list is the newest 100. */
  priorChargesTruncated: boolean;
  /** Every attempt on the customer after the disputed charge, declined ones included (newest 100). null = not read. */
  laterCharges?: LaterCharge[] | null;
  laterChargesTruncated?: boolean;
  /** Other Stripe customers charged on the same card (fingerprint search); "not as described" only. */
  otherAccounts?: OtherAccount[] | null;
  /** Stripe's own Visa Compelling Evidence 3.0 eligibility for this dispute, raw: status and required actions. */
  ce3: { status: string | null; requiredActions: string[] } | null;
  readError: string | null;
};
export type OtherAccount = { customerId: string; userId: number | null; paid: number; disputed: { at: string; cents: number }[];
  /** Matches both were marked present at; null = not read. */ sharedPlayed: number | null };
export type LaterCharge = { id: string; at: string; cents: number; ok: boolean; code: string | null; last4: string | null; brand: string | null;
  sameCard: boolean | null; disputed: boolean; refundedCents: number; matchId: number | null; kind: "match" | "membership";
  /** Stripe's outcome.rule when a rule or risk control blocked it, raw id (e.g. the fraudulent dispute risk control). */
  ruleId?: string | null; disputeOpenedAt?: string | null };
/** One roster row on their account (any match, any status). WAITING = a checkout that never settled. */
export type AccountBooking = { rowId: number; matchId: number; startUtc: string | null; field: string | null; city: string | null; matchCancelled: boolean;
  bookedAt: string; paidStatus: string | null; userType: string | null; userStatus: string | null; isCancelled: boolean;
  team: number | null; playerNumber: number | null; paymentIntentId: string | null };
/** "Join a match" requests in our request log, with the IP each came from; logFrom = their first logged request. */
export type JoinRequests = { logFrom: string | null; joins: { at: string; ip: string | null; status: number }[] };
export type PriorCharge = { id: string; at: string; cents: number; refundedCents: number; last4: string | null; sameCard: boolean | null; disputed: boolean; kind: "match" | "membership"; matchId?: number | null; disputeOpenedAt?: string | null };
export type RequestLogSummary = { from: string | null; to: string | null; total: number;
  membership: { at: string; what: string; ok: boolean; status: number }[]; cancels: number };
export type MemberBooking = { startUtc: string; field: string | null; city: string | null; bookedAt: string; userStatus: string | null };

/** Membership spots (FREE) checked in before the disputed charge, over every membership the player has held. */
export type MembershipHistory = { memberships: number; firstJoinedAt: string | null; matchesPlayed: number; lastPlayedAt: string | null;
  lastField?: string | null; lastCity?: string | null;
  /** Every membership before the charge, oldest first, and each membership match played with the membership it was booked under. */
  list?: { id: number; joinedAt: string; canceledAt: string | null }[];
  matches?: { startUtc: string; field: string | null; city: string | null; membershipId: number | null }[] };

// ── Match-fee disputes ────────────────────────────────────────────────────────────────────────
/** One roster row the disputed charge paid for (mdapi_match_players on the charge's payment intent). */
export type FeeBooking = {
  rowId: number; matchId: number; startUtc: string | null; field: string | null; city: string | null;
  matchCancelled: boolean; bookedAt: string | null; paidStatus: string | null; userType: string | null;
  amountCents: number | null; totalCents: number | null; creditCents: number | null;
  /** Spots this booking paid for, its guests included, and the price charged per spot before fees. Null: not known. */
  spots: number | null; pricePerSpotCents: number | null;
  userStatus: string | null; isAbsent: boolean | null; team: number | null; playerNumber: number | null;
  isCancelled: boolean; canceledAt: string | null; promocodeId: number | null;
};
export type CreditWrite = { at: string; cents: number | null; outcome: string };
export type MatchFeeEvidence = {
  account?: AccountTrace | null;
  refunds?: { at: string; cents: number }[] | null;
  claim?: CancelClaim | null;
  /** How the booking was found: the charge's payment intent on the roster, or the charge's matchId. */
  via: "payment_intent" | "charge_metadata" | null;
  bookings: FeeBooking[] | null; // null = could not be read
  refundsOnCharge: number | null;
  credits: CreditWrite[] | null; // Clubhouse credit writes on this player; MatchDay keeps no history we can read
  chats: ChatSummary[] | null;
  customerName: string | null;
  customerEmail: string | null;
  /** Read for fraudulent / unrecognized disputes only. */
  customerHistory?: CustomerHistory | null;
  /** Fraudulent / unrecognized only: every roster row on their account, and their join requests with IPs. */
  accountBookings?: AccountBooking[] | null;
  joinRequests?: JoinRequests | null;
};

const PLAYED = (s: string | null) => s === "ON_TIME" || s === "LATE";
const attendance = (b: FeeBooking) => b.isCancelled ? "left the match" : PLAYED(b.userStatus) ? `checked in (${b.userStatus === "LATE" ? "late" : "on time"})`
  : b.userStatus === "NO_SHOW" || b.isAbsent ? "marked no-show" : b.matchCancelled ? "match cancelled" : "no attendance mark";
const matchLine = (b: FeeBooking) => `${b.startUtc ? matchTime(b.startUtc, b.city) : "date unknown"}${b.field ? ` · ${b.field}` : ""}${b.city ? `, ${b.city}` : ""}`;

/** " · 3 spots on this charge", guests included; nothing for one spot, or when a booking's count is not known. */
function spotsOnCharge(bs: readonly FeeBooking[]): string {
  const paid = bs.filter((b) => b.userType !== "GUEST");
  if (!paid.length || paid.some((b) => b.spots == null)) return "";
  const n = paid.reduce((t, b) => t + (b.spots ?? 0), 0);
  return n > 1 ? ` · ${n} spots on this charge` : "";
}

export function matchFeeChecklist(mf: MatchFeeEvidence): CheckItem[] {
  const items: CheckItem[] = [];
  const bs = mf.bookings;
  if (bs === null) {
    items.push({ key: "booking", found: false, title: "Booking", detail: "Could not read the roster for this charge" });
  } else if (!bs.length) {
    items.push({ key: "booking", found: false, title: "Booking", detail: "No booking found for this charge" });
  } else {
    const b = bs[0];
    items.push({ key: "booking", found: true, partial: true, title: "Booking",
      detail: `${matchLine(b)}${b.bookedAt ? ` · booked ${centralDay(b.bookedAt)}` : ""}${b.totalCents != null ? ` · ${money(b.totalCents)}` : ""}${spotsOnCharge(bs)} · the booking screen's charge text is not saved` });
    const played = bs.filter((x) => PLAYED(x.userStatus) && !x.isCancelled);
    items.push({ key: "checkin", found: played.length > 0, title: "Check-in or no-show",
      detail: bs.map((x) => attendance(x)).join("; ") + " · set by the city manager; no check-in time is recorded" });
    items.push({ key: "roster", found: true, title: "Roster row",
      detail: bs.map((x) => `${x.team != null ? `team ${x.team}` : "no team"}${x.playerNumber != null ? `, spot ${x.playerNumber}` : ""} · ${x.paidStatus ?? "?"}${x.userType && x.userType !== "PLAYER" ? ` (${x.userType.toLowerCase()})` : ""}`).join("; ") });
  }
  const left = (bs ?? []).filter((x) => x.isCancelled);
  const cr = mf.credits;
  items.push({ key: "cancel", found: bs !== null && left.length === 0, title: "Cancel or credit",
    detail: [
      bs === null ? "Roster not read" : left.length ? left.map((x) => `left ${x.canceledAt ? centralDateTime(x.canceledAt) : "(time unknown)"}`).join("; ") : "Did not leave the match",
      mf.refundsOnCharge === null ? "refunds not read" : mf.refundsOnCharge > 0 ? `${money(mf.refundsOnCharge)} refunded on this charge` : "no refund on this charge",
      cr === null ? "credit writes not read" : cr.length ? `${cr.length} Clubhouse credit ${cr.length === 1 ? "change" : "changes"} on this player` : "no Clubhouse credit change (app credits are not visible to us)",
    ].join(" · ") });
  const chats = mf.chats;
  items.push(chats === null ? { key: "chats", found: false, title: "Support chats", detail: "Could not read support chats" }
    : chats.length ? { key: "chats", found: true, title: "Support chats", detail: `${chats.length} ${chats.length === 1 ? "thread" : "threads"}` }
    : { key: "chats", found: false, title: "Support chats", detail: "None on file" });
  return items;
}

/** Did our records say this match fee should not have been kept? A cancelled match with nothing refunded on the charge. */
export function matchFeeInError(mf: MatchFeeEvidence): string | null {
  const bs = mf.bookings ?? [];
  if (!bs.length || mf.refundsOnCharge === null) return null;
  const cancelled = bs.filter((b) => b.matchCancelled && !b.isCancelled);
  if (cancelled.length && cancelled.length === bs.length && mf.refundsOnCharge === 0) {
    return `The match on ${cancelled[0].startUtc ? centralDate(cancelled[0].startUtc) : "that date"} was cancelled and nothing was refunded on this charge (an in-app credit, if one was given, is not visible to us).`;
  }
  return null;
}

export function matchFeeVerdict(row: DisputeRow, mf: MatchFeeEvidence): Verdict {
  const err = matchFeeInError(mf);
  if (err) return { tone: "error", label: "Weak · charged in error", title: "Weak · charged in error: consider accepting", body: `${err} Our own records say this charge should not have been kept.` };
  const bs = mf.bookings;
  if (bs === null) return { tone: "weak", label: "Weak", title: "Weak case", body: "The roster could not be read, so there is nothing to show yet." };
  if (!bs.length) return { tone: "weak", label: "Weak", title: "Weak case", body: "Weak because no booking was found for this charge." };
  const played = bs.filter((b) => PLAYED(b.userStatus) && !b.isCancelled && !b.matchCancelled);
  const left = bs.filter((b) => b.isCancelled);
  if (row.reason === "credit_not_processed" && left.length) {
    return { tone: "weak", label: "Weak", title: "Weak case", body: "They left the match, and we cannot show a credit or refund was given (app credits are not visible to us)." };
  }
  if (played.length) {
    const who = row.reason === "fraudulent" || row.reason === "unrecognized" ? "The spot was booked on their own MatchDay account and they" : "They";
    return { tone: "strong", label: "Strong", title: "Strong case: fight it",
      body: `${who} checked in at ${played.length === 1 ? "the match" : `${played.length} of the matches`} (${matchLine(played[0])}).` };
  }
  const noShow = bs.some((b) => b.userStatus === "NO_SHOW" || b.isAbsent);
  return { tone: "weak", label: "Weak", title: "Weak case",
    body: noShow ? "Weak because they were marked no-show, so we cannot show they used the spot." : "Weak because there is no check-in on the booking." };
}

const CHARGED_IN_ERROR_NOTICE_DAYS = 25;
/** membership_terms_acceptances exists from the backend release of 2026-11-13 12:48 Central
 *  (docs/disputes/investigation.md, Sources). A member who joined before it cannot have a row. */
export const TERMS_RECORDED_FROM = "2026-11-13T18:48:00.000Z";
/** Stripe period ends are exclusive (the next period's first second); the last day served is one second earlier. */
const lastInstant = (endIso: string) => new Date(new Date(endIso).getTime() - 1000).toISOString();
export const CANCELLATION_POLICY =
  "MatchDay memberships renew monthly. To stop the next charge, a member must cancel in the app at least 25 days before it.";

/** Terms 2026-12 (iOS 1.91 (24) and later): the "cancel by the 5th" rule, Ryan's wording (2026-12-16). */
export const FIFTH_RULE_POLICY = "Memberships renew monthly. To stop the next charge, cancel in the app by the 5th of the month before it.";
/** The fixed cancel line on the iOS 1.90 sign-up sheet (terms 2026-11), captured 2026-12-16. */
export const SIGNUP_LINE_2026_11 = "Cancel by the 5th to avoid next month's charge";

/**
 * Which cancel policy this member agreed to, by the terms version of their signup (Ryan, 2026-12-16):
 * - a signup record on terms 2026-12 (or any version newer than 2026-11): the 5th rule, quoting their charge text
 *   and the cancel line the signup sheet showed;
 * - terms 2026-11 (1.90): led by the sign-up sheet's own line, "Cancel by the 5th to avoid next month's charge";
 *   the 2026-11 Terms page (25-day text) is not used (Ryan, 2026-12-16);
 * - a record with no terms version (1.88, 1.89), or no record from before records began (pre-1.90): the 25-day
 *   wording, with no claim about what those builds showed until that is confirmed (Ryan, 2026-12-16);
 * - no record from after records began: treated as 2026-12, the 5th rule. Never "25 days" for a 2026-12 member.
 */
export type MemberPolicy = {
  rule: "25day" | "5th";
  /** "record": quoted from their signup record. "older_build": before 1.90, 25-day wording. "current": no record. */
  source: "record" | "older_build" | "current";
  /** The cancel line the signup sheet showed (2026-12 records only), rebuilt with the server's own rule. */
  cancelLine: string | null;
};
export function policyOf(terms: TermsAcceptance | null, joinedAt: string | null | undefined): MemberPolicy {
  const t = terms;
  if (t && t.termsVersion === "2026-11") return { rule: "5th", source: "record", cancelLine: SIGNUP_LINE_2026_11 };
  if (t && t.termsVersion && t.chargeText) {
    return { rule: "5th", source: "record", cancelLine: signupCancelLine(t.acceptedAt, t.firstFullChargeAt) };
  }
  if (t) return { rule: "25day", source: "older_build", cancelLine: null };
  if (!joinedAt || joinedAt < TERMS_RECORDED_FROM) return { rule: "25day", source: "older_build", cancelLine: null };
  return { rule: "5th", source: "current", cancelLine: null };
}

/**
 * The backend's signup cancel line ("Cancel by Dec 5 to skip the Jan 1 charge"), rebuilt the way the server
 * builds it at signup (heroku-prod membership-signup-quote.ts signupCancelBy + cancelByTextFor, with
 * membership-dates.ts membershipLastDay and dayAfter). The terms row stores the charge text but not this line.
 */
/**
 * The first full charge day as the backend states it (membership-dates.ts: dayAfter(membershipLastDay(end))):
 * first_full_charge_at is a period END (2026-12-01T05:59:59Z = Nov 30 11:59:59 PM Central), so the charge day is
 * Dec 1. centralDate() of the raw value says Nov 30, which contradicts the charge text ("From Dec 1").
 */
export function firstFullChargeLabel(firstFullChargeAt: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", hourCycle: "h23" })
    .formatToParts(new Date(firstFullChargeAt)).map((x) => [x.type, x.value]));
  const last = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.hour) >= 12 ? Number(p.day) : Number(p.day) - 1);
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }).format(new Date(last + 86_400_000 + 43_200_000));
}

export function signupCancelLine(acceptedAt: string, firstFullChargeAt: string): string {
  const wall = (iso: string) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", hourCycle: "h23" })
      .formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
    return { y: Number(p.year), m: Number(p.month), d: Number(p.day), h: Number(p.hour) };
  };
  const cal = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
  const end = wall(firstFullChargeAt);
  const lastDay = cal(end.y, end.m, end.h >= 12 ? end.d : end.d - 1);
  const charge = new Date(lastDay.getTime() + 86_400_000);
  const cy = charge.getUTCFullYear(), cm = charge.getUTCMonth() + 1;
  const period = cal(cy, cm - 1, 1);
  const today = wall(acceptedAt);
  const inFirstMonthBy5th = today.y === period.getUTCFullYear() && today.m === period.getUTCMonth() + 1 && today.d <= 5;
  const cancelBy = inFirstMonthBy5th ? cal(period.getUTCFullYear(), period.getUTCMonth() + 1, 5) : cal(cy, cm, 5);
  const skipped = inFirstMonthBy5th ? charge : cal(cy, cm + 1, 1);
  const short = (d: Date) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(d);
  return `Cancel by ${short(cancelBy)} to skip the ${short(skipped)} charge`;
}

/** cancellation_policy_disclosure: what this member agreed to, in their terms version's words. */
export function policyDisclosure(t: TermsAcceptance | null, joinedAt: string | null | undefined): string[] {
  const p = policyOf(t, joinedAt);
  const tags = t ? [t.termsVersion && `terms version ${t.termsVersion}`, t.appVersion && `app version ${t.appVersion}`].filter(Boolean) : [];
  const at = t ? ` on ${centralDateTime(t.acceptedAt)}${tags.length ? ` (${tags.join(", ")})` : ""}` : "";
  if (p.rule === "5th" && p.source === "record" && t && t.termsVersion === "2026-11") return [
    `At signup the app showed them: "${p.cancelLine}".`,
    FIFTH_RULE_POLICY,
    t.chargeText && `The member accepted the membership in the MatchDay app${at}. The charge text shown and agreed to: "${t.chargeText.split("\n").join(" / ")}".`,
  ].filter((x): x is string => !!x);
  if (p.rule === "5th" && p.source === "record" && t) return [
    FIFTH_RULE_POLICY,
    `The member accepted the membership terms in the MatchDay app${at}. The signup screen showed, and they agreed to:`,
    ...t.chargeText!.split("\n").map((l) => `"${l}"`),
    `"${p.cancelLine}"`,
  ];
  if (p.rule === "5th") return [FIFTH_RULE_POLICY];
  return [
    CANCELLATION_POLICY,
    t && isOlderAppTerms(t) && `The member agreed to the membership at signup in the MatchDay app on ${centralDateTime(t.acceptedAt)}${t.appVersion ? ` (app version ${t.appVersion})` : ""}. That app version did not save the charge text shown. Amounts agreed: ${money(t.firstChargeCents)} first charge, then ${money(t.monthlyChargeCents)} a month from ${firstFullChargeLabel(t.firstFullChargeAt)}, tax included.`,
  ].filter((x): x is string => !!x);
}

/** The policy sentence that closes the rebuttal, in the member's own terms version. */
export function policyLineFor(t: TermsAcceptance | null, joinedAt: string | null | undefined): string {
  const p = policyOf(t, joinedAt);
  if (p.rule === "25day") return POLICY_LINE_25;
  return `Our policy: ${FIFTH_RULE_POLICY.charAt(0).toLowerCase()}${FIFTH_RULE_POLICY.slice(1)}${p.cancelLine ? ` At signup the app showed them: "${p.cancelLine}".` : ""}`;
}

/**
 * Was this renewal charge taken after the member had cancelled in time, under the rule they agreed to?
 * 25-day terms: at least 25 days before the charge. 5th rule: a cancel on the 1st to the 5th (Central) stops the
 * next 1st's charge; from the 6th, one more charge on the next 1st, and none after it.
 */
export function cancelledInTime(cancelAt: string, chargeAt: string, rule: MemberPolicy["rule"]): boolean {
  const c = new Date(cancelAt).getTime(), ch = new Date(chargeAt).getTime();
  if (!(c < ch)) return false;
  if (rule === "25day") return ch - c >= CHARGED_IN_ERROR_NOTICE_DAYS * 86_400_000;
  const ym = (iso: string) => { const [y, m, d] = centralYmd(iso).split("-").map(Number); return { idx: y * 12 + (m - 1), d }; };
  const cx = ym(cancelAt), hx = ym(chargeAt);
  return hx.idx >= cx.idx + (cx.d <= 5 ? 1 : 2);
}

/** Older app: signed up on 1.89 or earlier, so the terms row holds no charge text. */
export const isOlderAppTerms = (t: TermsAcceptance) => !t.chargeText;

/** Already refunded or credited in full? Returns the sentence that leads the packet, else null. */
export function alreadyRefunded(row: DisputeRow, refunds: { at: string; cents: number }[] | null | undefined, credits: CreditWrite[] | null | undefined): string | null {
  const total = (refunds ?? []).reduce((s, r) => s + r.cents, 0);
  if (total >= row.amountCents && total > 0) {
    const last = (refunds ?? []).map((r) => r.at).sort().reverse()[0];
    return `This charge was refunded in full (${money(total)}${last ? `, on ${centralDate(last)}` : ""}).`;
  }
  const charged = row.chargedAt ? new Date(row.chargedAt).getTime() : null;
  const credited = (credits ?? []).filter((c) => c.outcome === "landed" && c.cents != null && charged != null && new Date(c.at).getTime() >= charged);
  const cTotal = credited.reduce((s, c) => s + (c.cents ?? 0), 0);
  if (charged != null && cTotal >= row.amountCents && cTotal > 0) {
    return `The player was given ${money(cTotal)} in MatchDay credit after this charge (${credited.map((c) => centralDate(c.at)).join(", ")}), covering it in full.`;
  }
  return null;
}

/** Fight or accept, and what each costs. The $15 countered fee is Ryan's figure (2026-12-16); Stripe's docs
 *  say the countered fee is returned if we win (docs.stripe.com/disputes/how-disputes-work). */
export const COUNTERED_FEE_CENTS = 1500;
export type Advice = { action: "fight" | "accept" | "consider"; label: string; cost: string };
export type VerdictOverride = { advice: "fight"; by: string; at: string; reason: string | null };
export function adviceOf(row: DisputeRow, v: Verdict): Advice {
  const cost = `Fighting and losing costs ${money(row.amountCents)} plus the ${money(COUNTERED_FEE_CENTS)} countered fee (${money(row.amountCents + COUNTERED_FEE_CENTS)}); the fee comes back if we win. Accepting costs ${money(row.amountCents)}.`;
  if (row.override?.advice === "fight") return { action: "fight", label: "Fight (staff decision)", cost };
  if (v.tone === "error") return { action: "accept", label: "Accept", cost };
  if (v.tone === "weak") return { action: "accept", label: "Suggest accepting", cost };
  if (v.tone === "strong") return { action: "fight", label: "Fight", cost };
  return { action: "consider", label: "Decide in Stripe", cost };
}

/** When the disputed charge's invoice was billed: Stripe's finalize time, else the charge itself. */
export function billedAtOf(ev: DisputeEvidence, chargedAt: string): string {
  return ev.invoice?.billedAt ?? chargedAt;
}
/** "Dec 1 to Dec 31, 2026": the period's first and last Central day. */
function periodLabel(p: { start: string; end: string }): string {
  return `${centralDay(p.start)} to ${centralDate(new Date(new Date(p.end).getTime() - 1000).toISOString())}`;
}
/**
 * Declined attempts before the payment that collected the invoice: "The Dec 1 renewal payment was declined on Dec 1
 * and Dec 2 and collected on Stripe's automatic retry on Dec 3, 2026. It is the same invoice (ABC-0002), not a
 * second charge." null when the invoice was paid on its first attempt or the attempts were not read.
 */
export function retryLine(ev: DisputeEvidence, chargedAt: string | null, named?: string | null): string | null {
  const inv = ev.invoice;
  if (!inv || !chargedAt) return null;
  const okAt = new Date(chargedAt).getTime();
  const failed = inv.attempts.filter((a) => !a.ok && new Date(a.at).getTime() < okAt);
  if (!failed.length) return null;
  const days = [...new Set(failed.map((a) => centralDay(a.at)))];
  // Three or more declines: "every day from Dec 1 to Dec 6" (Daniel Contreras had six).
  const list = days.length > 2 ? `every day from ${days[0]} to ${days[days.length - 1]}` : days.length > 1 ? `on ${days.join(" and ")}` : `on ${days[0]}`;
  const label = named ?? centralDay(inv.billedAt);
  return `The ${label} renewal payment was declined ${list} and collected on Stripe's automatic retry on ${centralDate(chargedAt)}. It is the same invoice${inv.number ? ` (${inv.number})` : ""}, not a second charge.`;
}

export type CheckItem = { key: string; found: boolean; partial?: boolean; title: string; detail: string };

/**
 * Did our own records say this charge should not have happened?
 *  - a cancel confirmation showing NO_MORE_CHARGES, confirmed before the charge;
 *  - a cancel confirmation showing ONE_LAST_CHARGE on a date, and this charge is later than that
 *    (two days' slack: a renewal invoice is created the evening before the date the app shows);
 *  - no confirmation, but the in-app cancel was 25 or more days before a renewal charge (the policy).
 */
export function chargedInError(ev: DisputeEvidence, chargedAt: string | null): string | null {
  if (!chargedAt || !ev.membership) return null;
  const charge = new Date(chargedAt).getTime();
  // The renewal is the invoice, not the attempt that finally collected it (Ryan, 2026-12-17, mbappë: billed Dec 1,
  // declined Dec 1 and Dec 2, collected on Stripe's retry Dec 3). Deadlines are measured to when it was billed.
  const billedIso = billedAtOf(ev, chargedAt);
  const billed = new Date(billedIso).getTime();
  const c = ev.cancel;
  if (c && new Date(c.confirmedAt).getTime() < charge) {
    if (c.outcome === "NO_MORE_CHARGES") {
      return `The cancel sheet told them "no more charges" on ${centralDate(c.confirmedAt)}, and they were charged on ${centralDate(chargedAt)}.`;
    }
    if (c.outcome === "ONE_LAST_CHARGE" && c.lastChargeDate) {
      // The charge the sheet named is the invoice whose period starts on that date (two days' slack: a renewal
      // invoice is created the evening before the date the app shows). Retries of that invoice are that charge.
      const [y, m, d] = c.lastChargeDate.split("-").map(Number);
      const startsAt = ev.period ? new Date(ev.period.start).getTime() : billed;
      if (startsAt > Date.UTC(y, m - 1, d + 2)) {
        return ev.period
          ? `The cancel sheet showed one last charge on ${ymdLabel(c.lastChargeDate)}. This charge paid for ${periodLabel(ev.period)}, a later period.`
          : `The cancel sheet showed one last charge on ${ymdLabel(c.lastChargeDate)}, and this charge was billed after it, on ${centralDate(billedIso)}.`;
      }
    }
    return null;
  }
  const canceled = ev.membership.canceledAt ? new Date(ev.membership.canceledAt).getTime() : null;
  const rule = policyOf(ev.terms, ev.membership?.joinedAt).rule;
  if (canceled !== null && canceled < billed && ev.billingReason === "subscription_cycle"
    && cancelledInTime(ev.membership.canceledAt!, billedIso, rule)) {
    const days = Math.floor((billed - canceled) / 86_400_000);
    return rule === "25day"
      ? `They cancelled on ${centralDate(ev.membership.canceledAt!)}, ${days} days before this renewal charge, so under the 25-day rule on their signup terms it should not have been taken.`
      : `They cancelled on ${centralDate(ev.membership.canceledAt!)}, by the 5th of the month before this renewal charge, so under the cancel-by-the-5th rule it should not have been taken.`;
  }
  return null;
}

/** A chat message asking to cancel in time for a renewal charge, under the member's own rule: we were told in time. */
function chatCancelInTime(row: DisputeRow, ev: DisputeEvidence): string | null {
  if (!row.chargedAt || ev.billingReason !== "subscription_cycle") return null;
  const billedIso = billedAtOf(ev, row.chargedAt);
  const charge = new Date(billedIso).getTime();
  const rule = policyOf(ev.terms, ev.membership?.joinedAt).rule;
  const hit = (ev.cancelRequests ?? []).find((r) => r.channel !== "app" && charge - new Date(r.at).getTime() > 0 && cancelledInTime(r.at, billedIso, rule));
  if (!hit) return null;
  const days = Math.floor((charge - new Date(hit.at).getTime()) / 86_400_000);
  return `They asked to cancel ${hit.channel === "whatsapp" ? "on WhatsApp" : "by text"} on ${centralDate(hit.at)}, ${days} days before this renewal charge (${hit.what}).`;
}

export function checklist(ev: DisputeEvidence): CheckItem[] {
  const items: CheckItem[] = [];
  const t = ev.terms;
  items.push(t
    ? isOlderAppTerms(t)
      ? { key: "terms", found: true, partial: true, title: "Agreed to terms at signup",
          detail: `${centralDay(t.acceptedAt)} · Agreed at signup (older app, no charge text saved)${t.appVersion ? ` · app ${t.appVersion}` : ""}${t.ipAddress ? " · IP saved" : ""}` }
      : { key: "terms", found: true, title: "Agreed to terms at signup",
          detail: `${centralDay(t.acceptedAt)} · "${t.chargeText}"${t.appVersion ? ` · app ${t.appVersion}` : ""}${t.ipAddress ? " · IP saved" : ""}` }
    : { key: "terms", found: false, title: "Agreed to terms at signup",
        detail: ev.membership?.joinedAt && ev.membership.joinedAt < TERMS_RECORDED_FROM
          ? `No signup agreement on file (joined ${centralDate(ev.membership.joinedAt)}, before signups were recorded)`
          : "No signup agreement on file" });

  const c = ev.cancel;
  const canceledAt = ev.membership?.canceledAt ?? null;
  if (c) {
    const shown = c.outcome === "NO_MORE_CHARGES"
      ? `shown "No more charges"${c.endsAt ? `, ends ${ymdLabel(c.endsAt, false)}` : ""}`
      : `shown "One last charge${c.lastChargeBeforeTaxCents != null ? ` ${money(c.lastChargeBeforeTaxCents)} + tax` : ""}${c.lastChargeDate ? ` on ${ymdLabel(c.lastChargeDate, false)}` : ""}${c.endsAt ? `, ends ${ymdLabel(c.endsAt, false)}` : ""}"`;
    items.push({ key: "cancel", found: true, title: "Cancel confirmation",
      detail: `${centralDay(c.confirmedAt)} · ${shown}${c.cancelReason ? ` · reason "${c.cancelReason}"` : ""}` });
  } else if (canceledAt) {
    items.push({ key: "cancel", found: false, title: "Cancel confirmation",
      detail: `No cancel confirmation (older app) · cancelled ${centralDay(canceledAt)}${ev.membership?.cancelReason ? ` · reason "${ev.membership.cancelReason}"` : ""}` });
  } else {
    items.push({ key: "cancel", found: false, title: "Cancel confirmation", detail: "No cancel on file for this membership" });
  }

  const pm = ev.periodMatches;
  if (pm === null || !ev.period) {
    items.push({ key: "usage", found: false, title: "Used the membership",
      detail: ev.period ? "Could not read matches for the charged period" : "Charged period unknown, so usage was not counted" });
  } else {
    const checked = pm.filter((m) => m.checkedIn).length;
    items.push({ key: "usage", found: pm.length > 0, title: "Used the membership",
      detail: pm.length > 0
        ? `${pm.length} ${pm.length === 1 ? "match" : "matches"} booked, ${checked} checked in during the charged period`
        : `No matches booked in the charged period (${centralDay(new Date(new Date(ev.period.start).getTime() + 1000).toISOString())} – ${centralDay(lastInstant(ev.period.end))})` });
  }

  const h = ev.history;
  if (h && h.matchesPlayed > 0) items.push({ key: "history", found: true, title: "Membership history",
    detail: `${h.memberships} ${h.memberships === 1 ? "membership" : "memberships"} since ${centralDate(h.firstJoinedAt ?? "")} · ${h.matchesPlayed} membership matches played before this charge${h.lastPlayedAt ? `, last ${centralDay(h.lastPlayedAt)}` : ""}` });

  const policyAtSignup = !!t && !!t.termsVersion;
  items.push({ key: "policy", found: policyAtSignup || !!c, title: "Cancellation policy",
    detail: policyAtSignup || c
      ? `${policyOf(t, ev.membership?.joinedAt).rule === "5th" ? "Cancel by the 5th of the month before the next charge" : "Cancel at least 25 days before the next charge (signed up before 1.90)"}, shown ${[policyAtSignup && "at signup", c && "in the cancel sheet"].filter(Boolean).join(" and ")}`
      : "No record that the policy was shown to this member" });

  const chats = ev.chats;
  items.push(chats === null
    ? { key: "chats", found: false, title: "Support chats", detail: "Could not read support chats" }
    : chats.length > 0
      ? { key: "chats", found: true, title: "Support chats",
          detail: `${chats.length} ${chats.length === 1 ? "thread" : "threads"} · last message ${chats.map((x) => x.lastMessageAt).filter(Boolean).sort().reverse()[0] ? centralDay(chats.map((x) => x.lastMessageAt).filter(Boolean).sort().reverse()[0]!) : "none"}` }
      : { key: "chats", found: false, title: "Support chats", detail: "None on file" });
  return items;
}

export type Verdict = { tone: "strong" | "weak" | "error" | "none"; label: string; title: string; body: string };

export function verdictOf(row: DisputeRow, ev: DisputeEvidence | null, mf: MatchFeeEvidence | null = null): Verdict {
  const refunded = alreadyRefunded(row, ev?.refunds ?? mf?.refunds, ev?.credits ?? mf?.credits);
  if (refunded) return { tone: "strong", label: "Strong · already refunded", title: "Strong · already refunded", body: `${refunded} The packet leads with it.` };
  if (!row.member) return { tone: "none", label: "Not matched", title: "Not matched to a member", body: "No member was found for this charge. Respond from Stripe." };
  if (!row.isMembershipCharge && mf) return matchFeeVerdict(row, mf);
  if (!row.isMembershipCharge || !ev) {
    return { tone: "none", label: "Not a membership charge", title: "Not a membership charge",
      body: "This charge is not a membership invoice, so the membership checklist does not apply. Respond from Stripe." };
  }
  const err = chargedInError(ev, row.chargedAt) ?? chatCancelInTime(row, ev);
  const deletedAt = ev.account?.deleted?.deletedAt ?? null;
  if (deletedAt && row.chargedAt && deletedAt < row.chargedAt) {
    return { tone: "weak", label: "Weak · deleted before the charge", title: "Weak · the account was deleted before this charge",
      body: `The MatchDay account was deleted on ${centralDate(deletedAt)}, before this charge. Whether deleting an account cancels its membership is UNKNOWN: check before fighting.` };
  }
  if (err) return { tone: "error", label: "Weak · charged in error", title: "Weak · charged in error: consider accepting", body: `${err} Our own records say this charge should not have happened.` };
  // "I did not authorize this" is answered by authorization, not by the cancel checklist (Ryan, 2026-12-17).
  if (isFraud(row)) return fraudVerdict(row, ev);
  // A claimed cancel date answered by play: they checked in at a match after the date they say they cancelled,
  // and we hold no cancel request from them on or before that date.
  if (ev.claim && ev.afterClaim && ev.cancelRequests) {
    const played = ev.afterClaim.matches.filter((m) => m.checkedIn);
    const [y, mo, d] = ev.claim.date.split("-").map(Number);
    const claimEnd = Date.UTC(y, mo - 1, d + 1, 6);
    const earlier = ev.cancelRequests.filter((r) => new Date(r.at).getTime() < claimEnd);
    if (played.length && !earlier.length) {
      return { tone: "strong", label: "Strong", title: "Strong case: fight it",
        body: `They say they cancelled on ${ymdLabel(ev.claim.date)}, we hold no cancel request from them by then, and they checked in at ${played.length} ${played.length === 1 ? "match" : "matches"} after it.` };
    }
  }
  if (row.reason === "product_unacceptable") return notDescribedVerdict(ev);
  const terms = !!ev.terms;
  const cancelOutcome = !!ev.cancel;
  const used = (ev.periodMatches?.length ?? 0) > 0;
  if (terms && (cancelOutcome || used)) {
    const parts = [
      ev.terms && !isOlderAppTerms(ev.terms) ? "They agreed to the charge text at signup" : "They agreed to the terms at signup (older app, no charge text saved)",
      cancelOutcome && ev.cancel ? `the app showed "${ev.cancel.outcome === "NO_MORE_CHARGES" ? "no more charges" : "one last charge"}" and they confirmed it` : null,
      used ? `they booked ${ev.periodMatches!.length} ${ev.periodMatches!.length === 1 ? "match" : "matches"} in the charged period` : null,
    ].filter(Boolean);
    return { tone: "strong", label: "Strong", title: "Strong case: fight it", body: parts.join("; ") + "." };
  }
  const why: string[] = [];
  if (!terms) why.push("no signup agreement on file");
  if (!cancelOutcome && !used) why.push(ev.periodMatches === null ? "usage in the charged period could not be read" : "no confirmed cancel outcome and no matches in the charged period");
  return { tone: "weak", label: "Weak", title: "Weak case", body: `Weak because there is ${why.join(", and ")}.` };
}

// ---- Fraudulent / unrecognized (Ryan, 2026-12-17, Daniel Contreras) --------------------------------------------
// Judged on whether the cardholder authorized it: they signed up in the app themselves (signup record with their
// device and IP), the same card was charged before and not disputed, they have history with us, they played, and
// they never cancelled. Not on cancels or usage in the charged period.
export const isFraud = (row: DisputeRow) => row.reason === "fraudulent" || row.reason === "unrecognized";

type Authorization = {
  signup: TermsAcceptance | null;
  sameCardBefore: PriorCharge[];     // earlier successful charges on the same card, not disputed
  otherBefore: PriorCharge[];        // earlier successful charges on another card, not disputed
  disputedBefore: PriorCharge[];     // earlier charges that were disputed
  played: { startUtc: string; field: string | null; city: string | null }[]; // membership matches checked in before the charge
  cancelledBefore: string | null;    // the membership was cancelled before the charge
};
function authorizationOf(row: DisputeRow, ev: DisputeEvidence): Authorization {
  const ch = ev.customerHistory;
  const prior = ch?.priorCharges ?? [];
  const played = (ev.history?.matches ?? []).filter((m) => !row.chargedAt || m.startUtc < row.chargedAt)
    .map((m) => ({ startUtc: m.startUtc, field: m.field ?? null, city: m.city ?? null }));
  const m = ev.membership;
  return {
    signup: ev.terms && ev.terms.ipAddress ? ev.terms : null,
    sameCardBefore: prior.filter((c) => c.sameCard === true && !c.disputed),
    otherBefore: prior.filter((c) => c.sameCard !== true && !c.disputed),
    disputedBefore: prior.filter((c) => c.disputed),
    played,
    cancelledBefore: m?.canceledAt && row.chargedAt && m.canceledAt < row.chargedAt ? m.canceledAt : ev.cancel && row.chargedAt && ev.cancel.confirmedAt < row.chargedAt ? ev.cancel.confirmedAt : null,
  };
}
function fraudVerdict(row: DisputeRow, ev: DisputeEvidence): Verdict {
  const a = authorizationOf(row, ev);
  const ch = ev.customerHistory;
  const has: string[] = [];
  if (a.signup) has.push("they joined in the app themselves (signup record with their device and IP)");
  if (a.sameCardBefore.length) has.push(`the same card was charged ${a.sameCardBefore.length === 1 ? "once" : `${a.sameCardBefore.length} times`} before, not disputed`);
  if (a.played.length) has.push(`they played ${a.played.length} membership ${a.played.length === 1 ? "match" : "matches"}`);
  if (!a.cancelledBefore) has.push("they never cancelled");
  const gaps: string[] = [];
  if (!a.signup) gaps.push(ev.membership?.joinedAt && ev.membership.joinedAt < TERMS_RECORDED_FROM ? "no signup record (they joined before signup records were saved)" : "no signup record with their device and IP");
  if (!a.sameCardBefore.length) gaps.push(ch?.priorCharges == null ? "the earlier charges could not be read" : "no earlier undisputed charge on the same card");
  if (!a.played.length) gaps.push("no match played with the membership");
  if (a.cancelledBefore) gaps.push(`they cancelled on ${centralDate(a.cancelledBefore)}, before this charge`);
  if (a.disputedBefore.length) gaps.push(`${a.disputedBefore.length} earlier ${a.disputedBefore.length === 1 ? "charge was" : "charges were"} disputed too`);
  // Never cancelled, and two of the three: their own signup record, the same card paid before undisputed, play.
  // Members who joined before signup records were saved (2026-11-13) can still reach it (Jeremy: 34 matches, same card).
  // An earlier disputed charge is named as a gap but does not decide it: it is often the same cardholder's other dispute.
  const points = [!!a.signup, a.sameCardBefore.length > 0, a.played.length > 0].filter(Boolean).length;
  const strong = !a.cancelledBefore && points >= 2;
  if (strong) return { tone: "strong", label: "Strong", title: "Strong case: fight it", body: `Authorized: ${has.join("; ")}.${gaps.length ? ` Gap: ${gaps.join("; ")}.` : ""}` };
  return { tone: "weak", label: "Weak", title: "Weak case", body: `Weak because ${gaps.join(", and ")}.${has.length ? ` On file: ${has.join("; ")}.` : ""}` };
}
/** The authorization checklist (fraudulent / unrecognized) in place of the cancel checklist. */
export function fraudChecklist(row: DisputeRow, ev: DisputeEvidence): CheckItem[] {
  const a = authorizationOf(row, ev);
  const ch = ev.customerHistory;
  const t = a.signup;
  return [
    { key: "signup", found: !!t, title: "Signed up in the app themselves", detail: t ? `${centralDateTime(t.acceptedAt)}, app ${t.appVersion ?? "?"}, IP ${t.ipAddress}` : ev.terms ? "Signup record without an IP address" : "No signup record" },
    { key: "samecard", found: a.sameCardBefore.length > 0, title: "Same card charged before, not disputed",
      detail: ch?.priorCharges == null ? (ch?.readError ?? "Not read") : a.sameCardBefore.length ? a.sameCardBefore.map((c) => `${money(c.cents)} ${centralDate(c.at)}`).join(", ") : "None" },
    { key: "history", found: !!ch?.priorCharges?.length || !!ch?.accountCreatedAt, title: "History with us",
      detail: [ch?.accountCreatedAt && `Account since ${centralDate(ch.accountCreatedAt)}`, ch?.priorCharges && `${ch.priorCharges.length} earlier ${ch.priorCharges.length === 1 ? "payment" : "payments"}${a.disputedBefore.length ? `, ${a.disputedBefore.length} disputed` : ", none disputed"}`].filter(Boolean).join(" · ") || "Not read" },
    { key: "played", found: a.played.length > 0, title: "Played with the membership", detail: a.played.length ? a.played.map((m) => `${matchDay(m.startUtc, m.city)}${m.field ? ` · ${m.field}` : ""}`).join(", ") : "No check-in before the charge" },
    { key: "nocancel", found: !a.cancelledBefore, title: "Never cancelled", detail: a.cancelledBefore ? `Cancelled ${centralDate(a.cancelledBefore)}` : ev.membershipStatus ? `Membership ${ev.membershipStatus.toLowerCase()}` : "No cancel on file" },
    { key: "ce3", found: ch?.ce3?.status === "qualified", partial: ch?.ce3?.status === "requires_action", title: "Visa Compelling Evidence 3.0 (Stripe)", detail: ch?.ce3 ? `${ch.ce3.status ?? "unknown"}${ch.ce3.requiredActions.length ? `: ${ch.ce3.requiredActions.join(", ")}` : ""}` : "Not offered for this dispute" },
  ];
}
/** Membership spots (not paid spots) in the charged period, and the period as a reader names it. */
function periodMembershipMatches(ev: DisputeEvidence): { matches: PeriodMatch[]; span: string; ongoing: boolean } | null {
  if (!ev.period || !ev.periodMatches) return null;
  const matches = ev.periodMatches.filter((m) => m.paidStatus !== "PAID");
  if (!matches.length) return null;
  return { matches, ongoing: Date.now() < new Date(ev.period.end).getTime(),
    span: `${periodStartDay(ev.period.start, ev.invoice?.billedAt ?? null)} to ${centralDate(lastInstant(ev.period.end))}` };
}
/** The charged period's membership matches, one line each: played or only booked, and where the booking came from. */
function periodLog(ev: DisputeEvidence): string[] {
  const pm = periodMembershipMatches(ev);
  if (!pm) return [];
  return [`Matches in the period this charge paid for (${pm.span})${pm.ongoing ? ", so far" : ""}:`,
    ...pm.matches.map((m) => {
      const ip = m.bookedAt ? joinIp(ev, m.bookedAt) : null;
      return `${centralDateTime(m.startUtc).replace(" Central", "")} · ${m.field ?? "field"}${m.city ? `, ${m.city}` : ""} · ${m.checkedIn ? "played, marked present" : "booked"}${m.bookedAt ? ` · booked ${centralDateTime(m.bookedAt).replace(" Central", "")}${ip ? ` from IP ${ip}` : ""}` : ""}`;
    })];
}
/** The first in-app cancel we hold (request log, else the cancel record), ISO. */
function firstAppCancel(ev: DisputeEvidence): string | null {
  const ts = [...(ev.requestLog?.membership ?? []).filter((m) => m.what === "Cancelled the membership" && m.ok).map((m) => m.at),
    ...(ev.cancelRequests ?? []).filter((r) => r.channel === "app").map((r) => r.at)].sort();
  return ts[0] ?? null;
}
const gapLabel = (from: string, to: string) => {
  const d = Math.round((new Date(to).getTime() - new Date(from).getTime()) / 86_400_000);
  return d >= 6 && d <= 8 ? "a week" : `${d} ${d === 1 ? "day" : "days"}`;
};
/** "Not as described" with a bank-claimed cancel date (Ryan, 2026-12-17, Omar / AHMAD). Short, in the order the bank
 *  reads it: what it is and that they agreed, no cancel on the claimed date, use, the real cancel, the other account. */
function claimedCancelRebuttal(row: DisputeRow, ev: DisputeEvidence): string {
  const cl = ev.claim!;
  const t = ev.terms;
  const ch = ev.customerHistory;
  const joined = ev.membership?.joinedAt ?? null;
  const cancelAt = firstAppCancel(ev);
  const charged = row.chargedAt;
  const b: string[] = [];
  const signup = joined ? (ch?.priorCharges ?? []).find((c) => c.sameCard && !c.disputed && Math.abs(new Date(c.at).getTime() - new Date(joined).getTime()) < 30 * 60_000) : null;
  b.push(`This is a monthly MatchDay membership: unlimited pickup soccer matches, booked in the MatchDay app.${joined ? ` They joined it in the app on their own account on ${centralDate(joined)}${t?.ipAddress ? ` (${t.appVersion && !isOlderAppTerms(t) ? `app ${t.appVersion}, ` : ""}IP ${t.ipAddress})` : ""}${t?.chargeText && !isOlderAppTerms(t) ? ` and agreed to: "${t.chargeText.replace(/\n/g, " / ")}"` : ""}.` : ""}${signup ? ` The ${money(signup.cents)} signup charge on the same card was not disputed.` : ""}`);
  const rl = ev.requestLog;
  const fromCreation = rl?.from && ch?.accountCreatedAt && Math.abs(new Date(rl.from).getTime() - new Date(ch.accountCreatedAt).getTime()) < 10 * 60_000;
  const noChats = ev.chats != null && ev.chats.length === 0;
  if (rl?.from) b.push(`There was no cancel on ${ymdLabel(cl.date)}. Our server's log of ${fromCreation ? `every app request on their account since it was created (${centralDay(rl.from)})` : `their app requests (from ${centralDay(rl.from)})`} has no cancel request${cancelAt ? ` before ${centralDay(cancelAt)}` : ""}${noChats ? ", and they sent us no support messages" : ""}.`);
  const htd = ev.historyToDate;
  const pp = (ev.periodMatches ?? []).filter((m) => m.checkedIn && m.paidStatus !== "PAID");
  if (htd && htd.matchesPlayed > 0) b.push(`They played ${htd.matchesPlayed} ${htd.matchesPlayed === 1 ? "match" : "matches"} with the membership, each marked present by the match manager${pp.length ? `, ${pp.length} of them in the period this charge paid for: ${countedDays(pp)}${placesOf(pp) ? ` at ${placesOf(pp)}` : ""}` : ""}.`);
  const m = ev.membership;
  if (cancelAt) b.push(`They cancelled in the app on ${centralDate(cancelAt)}${charged && cancelAt > charged ? `, ${gapLabel(charged, cancelAt)} after this ${centralDay(ev.invoice?.billedAt ?? charged)} charge` : ""}.${m?.cancelReason && NEUTRAL_CANCEL_REASONS.has(m.cancelReason) ? ` The reason they chose was "${m.cancelReason}", not a problem with the membership.` : ""}`);
  for (const o of ch?.otherAccounts ?? []) {
    const d = o.disputed[0];
    b.push(`The same card pays for a second MatchDay account${o.sharedPlayed ? ", a different player who played the same matches on the same nights" : ""}.${d ? ` Its ${centralDay(d.at)} ${d.cents === row.amountCents ? "renewal" : "charge"} is disputed the same way.` : ""}`);
  }
  return [`The cardholder says they cancelled on ${ymdLabel(cl.date)} and were still charged. Our records show they did not cancel until ${cancelAt && charged ? `${gapLabel(charged, cancelAt)} after this charge` : "later"}, and kept using the membership:`, ...b.map((x) => `- ${x}`)].join("\n");
}
/** The activity log for it, Central: signup, signup charge, each match played, the cancel, and the log's span. */
function claimedCancelLog(ev: DisputeEvidence): string[] {
  const tl = (iso: string) => centralDateTime(iso).replace(" Central", "");
  const t = ev.terms, ch = ev.customerHistory, joined = ev.membership?.joinedAt ?? null;
  const ev2: { at: string; line: string }[] = [];
  if (ch?.accountCreatedAt) ev2.push({ at: ch.accountCreatedAt, line: "MatchDay account created" });
  if (joined) ev2.push({ at: joined, line: `Joined the membership in the MatchDay app${t?.ipAddress ? ` (${t.appVersion ? `app ${t.appVersion}, ` : ""}IP ${t.ipAddress})` : ""}` });
  for (const c of (ch?.priorCharges ?? []).filter((c) => c.sameCard)) ev2.push({ at: c.at, line: `Paid ${money(c.cents)} (${c.kind === "match" ? "match spot" : "membership"}) with the same card${c.disputed ? ", disputed" : ", not disputed"}` });
  for (const x of ev.historyToDate?.matches ?? []) ev2.push({ at: x.startUtc, line: `Played a membership match${x.field ? ` at ${x.field}${x.city ? `, ${x.city}` : ""}` : ""} (marked present by the match manager)` });
  const c = firstAppCancel(ev);
  if (c) ev2.push({ at: c, line: `Cancelled the membership in the app${ev.membership?.cancelReason ? ` (reason: "${ev.membership.cancelReason}")` : ""}` });
  ev2.sort((a, b) => a.at.localeCompare(b.at));
  const rl = ev.requestLog;
  return ["Times are Central.", ...ev2.map((e) => `${tl(e.at)} · ${e.line}`),
    rl?.from ? `No request to cancel ${c ? `before ${centralDay(c)} ` : ""}in our server's log of their app requests (${centralDay(rl.from)} to ${centralDate(rl.to ?? rl.from)}).` : null].filter((x): x is string => !!x);
}
/** The short rebuttal for an unauthorized-charge claim. */
export function fraudRebuttal(row: DisputeRow, ev: DisputeEvidence): string {
  const a = authorizationOf(row, ev);
  const ch = ev.customerHistory;
  const card = ch?.card?.last4 ? `${cardBrand(ch.card.brand)} •••• ${ch.card.last4}` : "card";
  const b: string[] = [];
  const t = a.signup;
  const signupCharge = t ? a.sameCardBefore.find((c) => Math.abs(new Date(c.at).getTime() - new Date(t.acceptedAt).getTime()) < 15 * 60_000) : null;
  if (t) b.push(`On ${centralDate(t.acceptedAt)} they joined the membership in the MatchDay app on their own account (app ${t.appVersion ?? "?"}, on their device, IP ${t.ipAddress})${t.chargeText && !isOlderAppTerms(t) ? ` and agreed to: "${t.chargeText.replace(/\n/g, " / ")}"` : ""}.${signupCharge ? ` The same ${card} was saved and charged ${money(signupCharge.cents)} at that signup. That charge was not disputed.` : ""}`);
  const joined = ev.membership?.joinedAt ?? null;
  const htd = ev.historyToDate ?? null;
  // No signup record (joined before 2026-11-13): the charge taken when they joined, on the same card (Ryan, 2026-12-17, Jeremy).
  const joinCharge = !t && joined ? a.sameCardBefore.find((c) => c.kind === "membership" && Math.abs(new Date(c.at).getTime() - new Date(joined).getTime()) < 30 * 60_000) ?? null : null;
  if (!t && joined) b.push(`On ${centralDate(joined)} they joined ${htd && htd.memberships > 1 ? "this" : "the"} membership in the MatchDay app on their own account${htd && htd.memberships > 1 && htd.firstJoinedAt ? ` (their first MatchDay membership was on ${centralDate(htd.firstJoinedAt)})` : ""}.${joinCharge ? ` The same ${card} paid ${money(joinCharge.cents)} that day, the first charge of this membership. That charge was not disputed.` : ""}`);
  const others = a.sameCardBefore.filter((c) => c !== signupCharge && c !== joinCharge);
  if (others.length) b.push(`The same ${card} paid ${others.length} earlier MatchDay ${others.length === 1 ? "charge" : "charges"} (${others.map((c) => centralDay(c.at)).join(", ")}), none disputed.`);
  if (htd && htd.matchesPlayed > 5) {
    b.push(`They have played ${htd.matchesPlayed} matches with a MatchDay membership since joining on ${centralDate(htd.firstJoinedAt ?? joined ?? "")}, each marked present by the match manager.`);
  } else if (a.played.length) {
    const p = a.played;
    const sameDay = t && p.length === 1 && matchDay(p[0].startUtc, p[0].city) === matchDay(t.acceptedAt, p[0].city);
    b.push(p.length === 1
      ? `They played a match with the membership ${sameDay ? "that evening" : `on ${matchDay(p[0].startUtc, p[0].city)}`}${p[0].field ? ` at ${p[0].field}${p[0].city ? `, ${p[0].city}` : ""}` : ""}, marked present by the match manager.`
      : p.length <= 5 ? `They played ${p.length} matches with the membership (${dayList(p.map((m) => matchDay(m.startUtc, m.city)))}), marked present by the match manager.`
      : `They played ${p.length} matches with the membership from ${matchDay(p[0].startUtc, p[0].city)} to ${matchDay(p[p.length - 1].startUtc, p[p.length - 1].city)}, the last at ${p[p.length - 1].field ?? "a MatchDay field"}, each marked present by the match manager.`);
  }
  // The charged period itself: played = marked present; anything else is only "booked" (Ryan, 2026-12-17).
  const pm = periodMembershipMatches(ev);
  if (pm && ev.period) {
    const pp = pm.matches.filter((m) => m.checkedIn), bk = pm.matches.filter((m) => !m.checkedIn);
    const where = (ms: PeriodMatch[]) => placesOf(ms) ? ` at ${placesOf(ms)}` : "";
    if (pp.length) b.push(`${pm.ongoing ? "So far in" : "In"} the period this charge paid for (${pm.span}) they played ${pp.length} ${pp.length === 1 ? "match" : "matches"} with it, each marked present: ${countedDays(pp)}${where(pp)}.${bk.length ? ` They booked ${bk.length} more: ${countedDays(bk)}.` : ""}`);
    else if (bk.length) b.push(`${pm.ongoing ? "So far in" : "In"} the period this charge paid for (${pm.span}) they booked ${bk.length} ${bk.length === 1 ? "match" : "matches"} with it: ${countedDays(bk)}${where(bk)}.`);
    // One line (Ryan, 2026-12-17, Jeremy); the per-booking IPs stay in access_activity_log. "Most came from" only when
    // one IP holds more than half of the period's bookings (December: 2 of 7, so no IP clause).
    const ips = pm.matches.map((m) => m.bookedAt ? joinIp(ev, m.bookedAt) : null).filter((x): x is string => !!x);
    if (ips.length) {
      const n = new Map<string, number>(); for (const ip of ips) n.set(ip, (n.get(ip) ?? 0) + 1);
      const [topIp, topN] = [...n.entries()].sort((x, y) => y[1] - x[1])[0];
      b.push(`They booked every one of these matches in the MatchDay app while signed in to their own account${topN * 2 > pm.matches.length ? `; most came from the same IP (${topIp})` : ""}.`);
    }
  }
  if (ch?.accountCreatedAt) b.push(`Their MatchDay account dates from ${centralDate(ch.accountCreatedAt)}.`);
  const tail = retryLine(ev, row.chargedAt, null);
  const rl = ev.requestLog;
  const cardChange = (rl?.membership ?? []).find((m) => m.what === "Changed the membership card" && m.ok);
  if (!a.cancelledBefore) b.push(`They never cancelled${htd && htd.memberships > 1 ? " this membership" : ""}; ${htd && htd.memberships > 1 ? "it" : "the membership"} is ${(ev.membershipStatus ?? "").toUpperCase() === "ACTIVE" ? "still active" : "on file"}.${rl?.from && rl.cancels === 0 ? ` Our server's log of their app requests (${centralDay(rl.from)} to ${centralDate(rl.to ?? rl.from)}) has no request to cancel it${ev.chats && ev.chats.length === 0 ? ", and they sent us no support messages" : ""}.` : ""}${cardChange ? ` On ${centralDate(cardChange.at)} they changed the membership's card in the app.` : ""} The disputed ${money(row.amountCents)} is the ${ev.billingReason === "subscription_create" ? "first membership charge" : `${ev.invoice?.billedAt ? centralDay(ev.invoice.billedAt) : "monthly"} renewal`}.${tail ? ` ${tail.replace(/^The .*? renewal payment was declined/, "It was declined by their bank")}` : ""}`);
  // Their other disputes on the same card (Ryan, 2026-12-17, Jeremy).
  const otherDisputes = [...(ch?.priorCharges ?? []), ...(ch?.laterCharges ?? [])].filter((c) => c.sameCard && c.disputed && c.id !== row.chargeId);
  for (const c of otherDisputes) {
    const sameDay = c.disputeOpenedAt && centralDate(c.disputeOpenedAt) === centralDate(row.createdAt);
    b.push(`They also disputed the ${centralDay(c.at)} ${c.kind === "membership" ? "membership renewal" : "match charge"} (${money(c.cents)}) on the same card${sameDay ? `, filed the same day (${centralDate(row.createdAt)})` : c.disputeOpenedAt ? `, opened ${centralDate(c.disputeOpenedAt)}` : ""}.`);
  }
  return ["The cardholder says they did not authorize this charge. Our records show they did:", ...b.map((x) => `- ${x}`)].join("\n");
}
const cardBrand = (b: string | null) => !b ? "card" : b === "amex" ? "American Express" : b.charAt(0).toUpperCase() + b.slice(1);

/** Matches played (checked in) in the charged period, on this account and on any other account of theirs. */
function playedInPeriod(ev: DisputeEvidence): { own: PeriodMatch[]; linked: { userId: number; via: string[]; ms: PeriodMatch[] }[] } {
  return {
    own: (ev.periodMatches ?? []).filter((m) => m.checkedIn),
    linked: (ev.account?.linked ?? []).map((l) => ({ userId: l.userId, via: l.via, ms: (l.periodMatches ?? []).filter((m) => m.checkedIn) })).filter((l) => l.ms.length),
  };
}
/** Cancel reasons that say nothing against the membership itself: quoted in a "not as described" rebuttal. */
const NEUTRAL_CANCEL_REASONS = new Set(["Not enough time", "Budget Concerns", "Moving"]);

/** "Not as described" (product_unacceptable): answered by what they used, not by the cancel policy (Ryan, 2026-12-16). */
function notDescribedVerdict(ev: DisputeEvidence): Verdict {
  const p = playedInPeriod(ev);
  const n = p.own.length + p.linked.reduce((s, l) => s + l.ms.length, 0);
  const h = ev.history;
  const complaints = ev.chats === null ? null : ev.chats.length;
  if (n > 0) return { tone: "strong", label: "Strong", title: "Strong case: fight it",
    body: `They played ${n} ${n === 1 ? "match" : "matches"} with the membership in the charged period${p.linked.length ? " (counting their other account)" : ""}${complaints === 0 ? ", and sent no complaint" : ""}.` };
  if (h && h.matchesPlayed >= 5 && complaints === 0) return { tone: "strong", label: "Strong", title: "Strong case: fight it",
    body: `"Not as described" is answered by their own use: ${h.memberships} ${h.memberships === 1 ? "membership" : "memberships"} since ${centralDate(h.firstJoinedAt ?? "")} and ${h.matchesPlayed} matches played with it, and no complaint on file. The gap: nothing played in the charged period.` };
  return { tone: "weak", label: "Weak", title: "Weak case",
    body: `Weak because nothing was played in the charged period${h ? ` and they played ${h.matchesPlayed} membership ${h.matchesPlayed === 1 ? "match" : "matches"} before it` : ""}${complaints ? `, and there ${complaints === 1 ? "is a support thread" : `are ${complaints} support threads`} on file to read first` : ""}.` };
}

/**
 * The membership in one line, with the charge itself. Not the mirror's price: mdapi_subscriptions.price said 66 for
 * a $71.99 charge, which 8.25% tax does not reproduce (it implies $66.50), so the price before tax is UNKNOWN here.
 */
function membershipLine(row: DisputeRow, ev: DisputeEvidence): string {
  return `A monthly MatchDay membership: unlimited pickup soccer matches, booked in the MatchDay app. It renews monthly until it is cancelled in the app. This charge was the ${money(row.amountCents)} ${ev.billingReason === "subscription_create" ? "first membership charge" : "monthly renewal"}, tax included.`;
}

/** The short rebuttal for "not as described": what it is, that they used it, and complaints on file or none. */
export function notDescribedRebuttal(row: DisputeRow, ev: DisputeEvidence, chatsAttached = true): string {
  const bullets: string[] = [];
  const h = ev.history;
  const p = playedInPeriod(ev);
  const where = (ms: PeriodMatch[]) => {
    const f = new Set(ms.map((x) => `${x.field ?? ""}|${x.city ?? ""}`));
    return f.size === 1 && ms[0].field ? ` at ${ms[0].field}` : "";
  };
  if (h && h.matchesPlayed > 0) bullets.push(`They knew the membership well: they joined it ${h.memberships === 1 ? "once" : `${h.memberships} times`} since ${centralDate(h.firstJoinedAt ?? "")} and played ${h.matchesPlayed} matches with it${h.lastPlayedAt ? `, the last on ${centralDate(h.lastPlayedAt)}${h.lastField ? ` at ${h.lastField}` : ""}` : ""}.`);
  const charge = row.chargedAt ? centralDay(row.chargedAt) : null;
  if (p.own.length) bullets.push(`After the ${charge ? `${charge} ` : ""}charge they kept playing: ${dayList(p.own.map((x) => matchDay(x.startUtc, x.city)))}${where(p.own)}.`);
  for (const l of p.linked) bullets.push(`On a second MatchDay account (same ${l.via.includes("card") ? "card" : l.via.join(" and ")}) they played in the same period: ${dayList(l.ms.map((x) => matchDay(x.startUtc, x.city)))}${where(l.ms)}.`);
  const m = ev.membership;
  if (m?.canceledAt) bullets.push(`They cancelled in the app on ${centralDate(m.canceledAt)}.${m.cancelReason && NEUTRAL_CANCEL_REASONS.has(m.cancelReason) ? ` The reason they chose was "${m.cancelReason}", not a problem with the membership.` : ""}`);
  if (chatsAttached && ev.chats !== null) bullets.push(ev.chats.length === 0
    ? "No complaint on file: they sent us no support messages (chat, WhatsApp or text)."
    : `They wrote to support ${ev.chats.length} ${ev.chats.length === 1 ? "time" : "times"} (${ev.chats.map((c) => centralDate(c.createdAt)).join(", ")}).`);
  const close = h && h.matchesPlayed > 0 ? `The membership was as described: the same membership they had used ${h.matchesPlayed} times before this charge.` : null;
  return ["The cardholder says the membership was not as described. Our records show:", ...bullets.map((b) => `- ${b}`), ...(close ? ["", close] : [])].join("\n");
}

/**
 * Stripe's TEXT evidence fields for this dispute, field name -> text. Dates in Central. Every line comes from
 * a value passed in; a field with nothing to say is left out (never sent, never cleared).
 */
export function evidenceFields(row: DisputeRow, ev: DisputeEvidence | null, mf: MatchFeeEvidence | null = null,
  /** May the text mention support messages? false only when the member sent some and the support messages record
   *  is left out (Ryan, 2026-12-17). A member with none keeps "No complaint on file". */
  chatsAttached = true): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (field: string, lines: (string | null | false | undefined)[]) => {
    const body = lines.filter(Boolean) as string[];
    if (body.length) out[field] = body.join("\n");
  };
  const refunded = alreadyRefunded(row, ev?.refunds ?? mf?.refunds, ev?.credits ?? mf?.credits);
  // A deleted account: the cardholder's name and email from Stripe, never "Deleted Account" / del_….
  const trace = ev?.account ?? mf?.account ?? null;
  const name = row.member?.deleted ? (trace?.deleted?.stripe?.name ?? row.member.cardName ?? trace?.deleted?.last?.name ?? null)
    : ev?.customerName ?? mf?.customerName ?? row.member?.name ?? null;
  const email = row.member?.deleted ? (trace?.deleted?.stripe?.email ?? trace?.deleted?.last?.email ?? null)
    : ev?.customerEmail ?? mf?.customerEmail ?? null;
  put("customer_name", [name]);
  put("customer_email_address", [email]);

  if (ev && row.isMembershipCharge && row.reason === "product_unacceptable" && ev.claim) {
    // "Not as described" on Stripe, but the bank's form says they cancelled (Ryan, 2026-12-17, Omar / AHMAD): answer
    // the cancel date first, then the use. The policy line only where the app saved what they saw (terms 2026-11).
    const t = ev.terms;
    put("product_description", [membershipLine(row, ev)]);
    put("customer_purchase_ip", [t?.ipAddress]);
    put("service_date", [ev.period && `${periodStartDay(ev.period.start, ev.invoice?.billedAt ?? row.chargedAt)} to ${centralDate(lastInstant(ev.period.end))}`]);
    if (t && t.termsVersion === "2026-11" && t.chargeText) put("cancellation_policy_disclosure", policyDisclosure(t, ev.membership?.joinedAt));
    put("access_activity_log", claimedCancelLog(ev));
    put("uncategorized_text", [refunded, claimedCancelRebuttal(row, ev)]);
  } else if (ev && row.isMembershipCharge && row.reason === "product_unacceptable") {
    // Not as described (Ryan, 2026-12-16): what the membership is, that they used it, complaints on file or none.
    // Stripe's fields for this reason: product_description, access_activity_log, uncategorized_text (the rebuttal);
    // no cancellation_rebuttal and no cancellation disclosure, which answer a different claim.
    put("product_description", [membershipLine(row, ev)]);
    put("customer_purchase_ip", [ev.terms?.ipAddress]);
    put("service_date", [ev.period && `${periodStartDay(ev.period.start, ev.invoice?.billedAt ?? row.chargedAt)} to ${centralDate(lastInstant(ev.period.end))}`]);
    const p = playedInPeriod(ev);
    const h = ev.history;
    put("access_activity_log", [
      p.own.length > 0 && `Matches played in the charged period: ${p.own.length}`,
      ...p.own.map((x) => `${matchDay(x.startUtc, x.city)} · ${x.field ?? "field"}${x.city ? `, ${x.city}` : ""}`),
      ...p.linked.flatMap((l) => [`On their second account (same ${l.via.includes("card") ? "card" : l.via.join(" and ")}), matches played in the charged period: ${l.ms.length}`,
        ...l.ms.map((x) => `${matchDay(x.startUtc, x.city)} · ${x.field ?? "field"}${x.city ? `, ${x.city}` : ""}`)]),
      h && h.matchesPlayed > 0 && `Membership matches played before this charge: ${h.matchesPlayed}, over ${h.memberships} ${h.memberships === 1 ? "membership" : "memberships"} since ${centralDate(h.firstJoinedAt ?? "")}${h.lastPlayedAt ? `. Last: ${centralDate(h.lastPlayedAt)}${h.lastField ? ` at ${h.lastField}` : ""}` : ""}.`,
    ]);
    put("uncategorized_text", [refunded, notDescribedRebuttal(row, ev, chatsAttached)]);
  } else if (ev && row.isMembershipCharge && isFraud(row)) {
    // Unauthorized (Ryan, 2026-12-17): Stripe's fraud fields. The rebuttal goes in uncategorized_text (Stripe has
    // no cancellation_rebuttal for this reason); the activity log carries the signup, the requests and the play.
    const t = ev.terms;
    const a = authorizationOf(row, ev);
    const ch = ev.customerHistory;
    put("product_description", [membershipLine(row, ev)]);
    put("customer_purchase_ip", [t?.ipAddress]);
    put("service_date", [ev.period && `${periodStartDay(ev.period.start, ev.invoice?.billedAt ?? row.chargedAt)} to ${centralDate(lastInstant(ev.period.end))}`]);
    const log = [
      "Times are Central.",
      t && `${centralDateTime(t.acceptedAt).replace(" Central", "")} · Joined the membership in the MatchDay app (app ${t.appVersion ?? "?"}, IP ${t.ipAddress ?? "not saved"}${t.userAgent ? `, device ${t.userAgent}` : ""})`,
      ...(ch?.priorCharges ?? []).map((c) => `${centralDateTime(c.at).replace(" Central", "")} · Paid ${money(c.cents)} (${c.kind === "match" ? "match spot" : "membership"}) with ${c.last4 ? `card •••• ${c.last4}` : "a card"}${c.sameCard ? " (the same card)" : ""}${c.disputed ? ", disputed" : ", not disputed"}${c.refundedCents ? `, ${money(c.refundedCents)} refunded` : ""}`),
      // A long history is one line (the match history record lists every match); a short one is listed.
      ...(a.played.length > 5
        ? [`${a.played.length} membership matches played before this charge, ${matchDay(a.played[0].startUtc, a.played[0].city)} to ${matchDay(a.played[a.played.length - 1].startUtc, a.played[a.played.length - 1].city)}, each marked present by the match manager`]
        : a.played.map((m) => `${centralDateTime(m.startUtc).replace(" Central", "")} · Played a membership match${m.field ? ` at ${m.field}${m.city ? `, ${m.city}` : ""}` : ""} (marked present by the match manager)`)),
      ...periodLog(ev),
      ...(ev.requestLog?.membership ?? []).filter((m) => m.what === "Changed the membership card" && m.ok).slice(0, 1)
        .map((m) => `${centralDateTime(m.at).replace(" Central", "")} · Changed the membership's card in the app`),
      ev.requestLog?.from && ev.requestLog.cancels === 0 && `No request to cancel the membership in our server's log of their app requests (${centralDay(ev.requestLog.from)} to ${centralDate(ev.requestLog.to ?? ev.requestLog.from)}).`,
    ];
    put("access_activity_log", log);
    put("uncategorized_text", [refunded, fraudRebuttal(row, ev)]);
  } else if (ev && row.isMembershipCharge) {
    const t = ev.terms;
    put("product_description", ["A monthly MatchDay membership, billed in the MatchDay app, for pickup soccer matches booked in the app."]);
    put("customer_purchase_ip", [t?.ipAddress]);
    put("cancellation_policy_disclosure", [
      ...policyDisclosure(t ?? null, ev.membership?.joinedAt),
      t && t.ipAddress && `Signup IP address: ${t.ipAddress}`,
      t && t.userAgent && `Signup device (user agent): ${t.userAgent}`,
    ]);
    const m = ev.membership;
    // Short and plain (Ryan, 2026-12-16): a bank reviewer spends a minute on it. One intro line, short bullets,
    // a one-paragraph close. No times, no field names except where the charge was used, no hedges.
    put("cancellation_rebuttal", [refunded, plainRebuttal(row, ev, chatsAttached)]);
    put("service_date", [ev.period && `${periodStartDay(ev.period.start, ev.invoice?.billedAt ?? row.chargedAt)} to ${centralDate(lastInstant(ev.period.end))}`]);
    const played = (ev.periodMatches ?? []).filter((x) => x.checkedIn);
    // None played: no "played: 0" list (Ryan, 2026-12-16); the bookings made after the charge, if any.
    const booked = played.length ? [] : bookedAfterCharge(ev, row.chargedAt);
    const periodLines = !ev.periodMatches ? []
      : played.length ? [`Matches played in the charged period: ${played.length}`, ...played.map((x) => `${matchDay(x.startUtc, x.city)} · ${x.field ?? "field"}${x.city ? `, ${x.city}` : ""}`)]
      : booked.length && row.chargedAt ? [bookingLine(booked, row.chargedAt)] : [];
    // With a claimed cancel date: their membership requests (no cancel among them) and the membership matches they
    // booked (Ryan, 2026-12-17, yazan).
    const act = ev.claim ? activityLines(ev) : [];
    { const log = [periodLines.join("\n"), act.join("\n")].filter(Boolean).join("\n\n"); if (log) out.access_activity_log = log; }
    const cancelChats = ev.cancelRequests == null ? null : ev.cancelRequests.filter((r) => r.channel !== "app" && (!row.chargedAt || r.at < row.chargedAt));
    out.uncategorized_text = [
      m?.joinedAt && `Member since ${centralDate(m.joinedAt)}.`,
      // One earlier charge is the signup charge, not a monthly one (dang, 2026-12-16: only the $1 intro before this).
      ev.priorPaidCharges === 1 && ev.unpaidBefore === 0 && "Paid the signup charge. This was their first monthly charge.",
      ev.priorPaidCharges != null && ev.priorPaidCharges > 1 && ev.unpaidBefore === 0 && "Paid every monthly charge before this one.",
      ev.priorPaidCharges != null && ev.priorPaidCharges > 0 && (ev.unpaidBefore ?? 0) > 0 && `Paid ${ev.priorPaidCharges} earlier monthly ${ev.priorPaidCharges === 1 ? "charge" : "charges"}; ${ev.unpaidBefore} went unpaid.`,
      ev.priorPaidCharges === 0 && "This was their first membership charge.",
      chatsAttached && cancelChats && (cancelChats.length ? `They wrote to support about cancelling on ${cancelChats.map((r) => centralDate(r.at)).join(", ")}.` : "No support messages asking to cancel."),
    ].filter(Boolean).join(" ") || "";
    if (!out.uncategorized_text) delete out.uncategorized_text;
  } else if (mf && isFraud(row) && mf.accountBookings && mf.customerHistory?.laterCharges) {
    // Unauthorized match fee (Ryan, 2026-12-17, Nelson Reyes): Stripe's fraud fields. The booking on their own
    // account, the play, the other charges on the same card, and what they did with the card after the dispute.
    const bs = mf.bookings ?? [];
    const b = bs[0];
    put("product_description", [b && `${bs.length === 1 ? "One spot" : `${bs.length} spots`} in a MatchDay pickup soccer match (${matchLine(b)}), booked in the MatchDay app.`]);
    put("customer_purchase_ip", [b?.bookedAt ? joinIp(mf, b.bookedAt) : null]);
    put("service_date", [b?.startUtc && centralDate(b.startUtc)]);
    put("access_activity_log", feeFraudLog(row, mf));
    put("uncategorized_text", [refunded, feeFraudRebuttal(row, mf)]);
  } else if (mf) {
    const bs = mf.bookings ?? [];
    const b = bs[0];
    put("product_description", [b && `${bs.length === 1 ? "One spot" : `${bs.length} spots`} in a MatchDay pickup soccer match (${matchLine(b)}), booked in the MatchDay app.`]);
    put("service_date", [b?.startUtc && centralDate(b.startUtc)]);
    put("access_activity_log", bs.map((x) => `${matchLine(x)} · booked ${x.bookedAt ? centralDateTime(x.bookedAt) : "(time unknown)"} · ${x.paidStatus ?? "?"}${x.totalCents != null ? ` ${money(x.totalCents)}` : ""} · ${attendance(x)}${x.team != null ? ` · team ${x.team}${x.playerNumber != null ? `, spot ${x.playerNumber}` : ""}` : ""}`));
    const left = bs.filter((x) => x.isCancelled);
    put("refund_refusal_explanation", [
      refunded,
      mf.refundsOnCharge !== null && (mf.refundsOnCharge > 0 ? `${money(mf.refundsOnCharge)} of this charge has been refunded.` : "No refund has been made on this charge."),
      bs.length > 0 && left.length === 0 && "The player did not leave the match before it started.",
      ...left.map((x) => `The player left the match on ${x.canceledAt ? centralDateTime(x.canceledAt) : "(time unknown)"}.`),
    ]);
    put("uncategorized_text", [chatsAttached ? chatLine(mf.chats) : null]);
  }
  if (refunded && !out.cancellation_rebuttal && !out.refund_refusal_explanation) out.uncategorized_text = [refunded, out.uncategorized_text].filter(Boolean).join("\n");
  return out;
}

// ── Unauthorized match fees ───────────────────────────────────────────────────────────────────
/** The IP of the app's "join a match" request that made this booking (our request log, from 2026-11-06), or null. */
function joinIp(src: { joinRequests?: JoinRequests | null }, bookedAt: string): string | null {
  const t = new Date(bookedAt).getTime();
  const j = (src.joinRequests?.joins ?? []).filter((x) => x.status < 400 && x.ip && Math.abs(new Date(x.at).getTime() - t) < 2 * 60_000);
  return j[0]?.ip ?? null;
}
const cardOf = (c: { brand: string | null; last4: string | null } | null | undefined) => c?.last4 ? `${cardBrand(c.brand)} •••• ${c.last4}` : "the card";
const shortDay = (iso: string, city: string | null) => matchDay(iso, city).replace(/, \d{4}$/, "");
/** A charge's roster rows on the account: the match it paid for (charge metadata matchId). */
const rowsOf = (mf: MatchFeeEvidence, matchId: number | null | undefined) => (mf.accountBookings ?? []).filter((r) => matchId != null && r.matchId === matchId);
const playedRow = (r: AccountBooking) => PLAYED(r.userStatus) && !r.isCancelled && !r.matchCancelled;
const BLOCKED = (code: string | null) => code === "rule" || code === "highest_risk_level" || code === "elevated_risk_level";
/** What happened with each attempt after the dispute opened, grouped by match, oldest first. */
function afterDispute(row: DisputeRow, mf: MatchFeeEvidence) {
  const later = (mf.customerHistory?.laterCharges ?? []).filter((c) => c.at > row.createdAt && c.kind === "match");
  const byMatch = new Map<number, LaterCharge[]>();
  for (const c of later) if (c.matchId != null) byMatch.set(c.matchId, [...(byMatch.get(c.matchId) ?? []), c]);
  return [...byMatch.entries()].map(([matchId, cs]) => ({ matchId, cs, rows: rowsOf(mf, matchId) }));
}
function feeFraudRebuttal(row: DisputeRow, mf: MatchFeeEvidence): string {
  const ch = mf.customerHistory!;
  const card = cardOf(ch.card);
  const bs = mf.bookings ?? [];
  const b = bs[0];
  const out: string[] = [];
  const pid = row.member?.userId;
  if (b) {
    const ip = b.bookedAt ? joinIp(mf, b.bookedAt) : null;
    out.push(`The charge paid for a spot they booked in the MatchDay app on their own account (player ${pid}${ch.accountCreatedAt ? `, account since ${centralDate(ch.accountCreatedAt)}` : ""})${ip ? ` from IP ${ip}` : ""}, for the ${b.startUtc ? matchTime(b.startUtc, b.city) : ""} match at ${b.field ?? "a MatchDay field"}${b.city ? `, ${b.city}` : ""}. It was paid with ${card}.`);
    const p = bs.filter((x) => PLAYED(x.userStatus) && !x.isCancelled);
    if (p.length) out.push(`They played it: on the roster (${p.map((x) => `team ${x.team}, spot ${x.playerNumber}`).join("; ")}) and marked present by the match manager.`);
  }
  // The other charges on the same card, before and after this one.
  const others = [...(ch.priorCharges ?? []).filter((c) => c.sameCard && c.kind === "match"), ...(ch.laterCharges ?? []).filter((c) => c.ok && c.sameCard && c.kind === "match")];
  for (const c of others) {
    const r = rowsOf(mf, c.matchId).find((x) => x.paidStatus === "PAID" && x.userType === "PLAYER");
    const ip = r ? joinIp(mf, r.bookedAt) : null;
    out.push(`The same ${card} paid ${money(c.cents)} for their ${r?.startUtc ? shortDay(r.startUtc, r.city) : centralDay(c.at)} match${r?.field ? ` at ${r.field}` : ""}${ip ? ` (booked in the app from IP ${ip})` : ""}${r && playedRow(r) ? ", which they also played, marked present" : ""}.${c.disputed ? " That charge is disputed too." : ""}`);
  }
  // After the dispute opened: attempts on the same card, and what they paid with instead.
  const after = afterDispute(row, mf);
  const tries = after.flatMap((a) => a.cs.filter((c) => c.sameCard && !c.ok));
  if (tries.length) {
    const blocked = tries.every((c) => BLOCKED(c.code));
    const otherOpened = [...(ch.priorCharges ?? []), ...(ch.laterCharges ?? [])]
      .filter((c) => c.sameCard && c.disputed && c.id !== row.chargeId && c.disputeOpenedAt).map((c) => c.disputeOpenedAt!).sort();
    // Blocked by Stripe (Ryan, 2026-12-17, Nelson Reyes): say only that we did not take the payment. The rule was a
    // risk score (block_if_high_fraud_dispute_score), so the reason is not ours to state.
    if (blocked) out.push(`After this dispute was opened on ${centralDate(row.createdAt)}${otherOpened.length ? ` (${dayList(otherOpened.map((x) => centralDate(x))).replace(/, \d{4}$/, "")} for the ${otherOpened.length === 1 ? "other" : "others"})` : ""}, they tried to pay us again with the same ${card} in the app on ${dayList(tries.map((c) => centralDate(c.at)))}. We did not take ${tries.length === 1 ? "that payment" : "those payments"}.`);
    else out.push(`After this dispute was opened on ${centralDate(row.createdAt)}, they kept trying to pay us with the same ${card} in the app, booking matches on ${dayList(tries.map((c) => centralDate(c.at)))}. ${tries.length === 2 ? "Both attempts were" : tries.length === 1 ? "The attempt was" : "Each attempt was"} declined.`);
    for (const a of after) {
      const paid = a.cs.find((c) => c.ok && c.sameCard === false);
      if (!paid) continue;
      const rs = a.rows.filter((r) => r.paidStatus === "PAID");
      const r = rs.find((x) => x.userType === "PLAYER") ?? rs[0];
      const guests = rs.filter((x) => x.userType === "GUEST").length;
      out.push(`On ${centralDate(paid.at)} they then paid ${money(paid.cents)} with another card (${cardOf(paid)})${guests ? ` for ${rs.length} spots, theirs and ${guests === 1 ? "a guest's" : `${guests} guests'`},` : ""}${r && playedRow(r) ? ` and played that ${r.startUtc && shortDay(r.startUtc, r.city) === shortDay(paid.at, r.city) ? "evening's" : `${r.startUtc ? shortDay(r.startUtc, r.city) : ""}`} match${r.field ? ` at ${r.field}` : ""}, marked present` : ""}.`);
    }
  }
  return ["The cardholder says they did not authorize this charge. Our records show they did:", ...out.map((x) => `- ${x}`)].join("\n");
}
/** The account's whole story in Central time: account, every booking and payment attempt, play. */
function feeFraudLog(row: DisputeRow, mf: MatchFeeEvidence): string[] {
  const ch = mf.customerHistory!;
  const t = (iso: string) => centralDateTime(iso).replace(" Central", "");
  const ev: { at: string; line: string }[] = [];
  if (ch.accountCreatedAt) ev.push({ at: ch.accountCreatedAt, line: `MatchDay account created (player ${row.member?.userId})` });
  const charges = [...(ch.priorCharges ?? []).map((c) => ({ ...c, ok: true, code: null as string | null, brand: ch.card?.brand ?? null })),
    ...(row.chargedAt ? [{ id: row.chargeId ?? "", at: row.chargedAt, cents: row.amountCents, ok: true, code: null, last4: ch.card?.last4 ?? null, brand: ch.card?.brand ?? null, sameCard: true, disputed: true, matchId: row.chargeMatchId, kind: "match" as const, refundedCents: 0 }] : []),
    ...(ch.laterCharges ?? [])];
  const byMatch = new Map<number, AccountBooking[]>();
  for (const r of mf.accountBookings ?? []) byMatch.set(r.matchId, [...(byMatch.get(r.matchId) ?? []), r]);
  for (const [, rs] of byMatch) {
    const r = rs.find((x) => x.userType === "PLAYER") ?? rs[0];
    const ip = joinIp(mf, r.bookedAt);
    const n = rs.length;
    const waiting = rs.every((x) => x.paidStatus === "WAITING");
    ev.push({ at: r.bookedAt, line: `${waiting ? "Tried to book" : "Booked"} ${n === 1 ? "a spot" : `${n} spots (theirs and ${n - 1 === 1 ? "a guest's" : `${n - 1} guests'`})`} in the ${r.startUtc ? `${shortDay(r.startUtc, r.city)}, ${clock(r.startUtc, r.city)}` : ""} match at ${r.field ?? "a MatchDay field"}${r.city ? `, ${r.city}` : ""} in the app${ip ? ` from IP ${ip}` : ""}${waiting ? " (checkout not completed, no spot held)" : ""}` });
    if (r.startUtc && playedRow(r)) ev.push({ at: r.startUtc, line: `Played${r.field ? ` at ${r.field}` : ""}, marked present by the match manager${n > 1 ? `, with their ${n - 1 === 1 ? "guest" : "guests"}` : ""} (team ${r.team}, spot ${r.playerNumber})` });
  }
  for (const c of charges) {
    const isThis = c.id === row.chargeId;
    ev.push({ at: c.at, line: c.ok
      ? `Paid ${money(c.cents)} with ${cardOf({ brand: c.brand, last4: c.last4 })}${isThis ? " (this disputed charge)" : c.disputed ? " (disputed)" : ""}`
      : `${money(c.cents)} with ${cardOf({ brand: c.brand, last4: c.last4 })}: ${BLOCKED(c.code) ? "payment not taken" : `declined${c.code ? ` (${c.code})` : ""}`}` });
  }
  ev.push({ at: row.createdAt, line: "This dispute opened" });
  ev.sort((a, b) => a.at.localeCompare(b.at));
  return ["Times are Central.", ...ev.map((e) => `${t(e.at)} · ${e.line}`)];
}

const CH_LABEL: Record<CancelRequest["channel"], string> = { app: "in the app", whatsapp: "on WhatsApp", sms: "by text", chat: "in chat" };

/** "9:15 PM" in the match city's zone. */
const clock = (iso: string, city: string | null | undefined) =>
  new Intl.DateTimeFormat("en-US", { timeZone: zoneOfCity(city) ?? TZ, hour: "numeric", minute: "2-digit" }).format(new Date(iso));
/** "Nov 17, 18, 20, 21, 23 (2 matches) and 24, 2026": match days, counted, in the match city's day. */
function countedDays(bs: { startUtc: string; city: string | null }[]): string {
  const days: { d: string; n: number }[] = [];
  for (const b of bs) { const d = matchDay(b.startUtc, b.city); const last = days[days.length - 1]; if (last && last.d === d) last.n++; else days.push({ d, n: 1 }); }
  const parts = days.map(({ d, n }) => ({ md: d.replace(/, \d{4}$/, ""), y: d.slice(-4), n }));
  const oneYear = parts.every((p) => p.y === parts[0].y);
  const items = parts.map((p, i) => {
    const sameMonth = i > 0 && p.md.split(" ")[0] === parts[i - 1].md.split(" ")[0];
    const label = sameMonth ? p.md.split(" ")[1] : p.md;
    return `${oneYear ? label : `${label}, ${p.y}`}${p.n > 1 ? ` (${p.n} matches)` : ""}`;
  });
  const joined = items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}` : items[0] ?? "";
  return oneYear && parts.length ? `${joined}, ${parts[0].y}` : joined;
}
/** "ATH Katy and Katy International Sports Complex, Houston": the fields, then the city when there is one. */
function placesOf(bs: { field: string | null; city: string | null }[]): string {
  const fields = [...new Set(bs.map((b) => b.field).filter((f): f is string => !!f))];
  const cities = [...new Set(bs.map((b) => b.city).filter((c): c is string => !!c))];
  const f = fields.length > 1 ? `${fields.slice(0, -1).join(", ")} and ${fields[fields.length - 1]}` : fields[0] ?? "";
  return f ? `${f}${cities.length === 1 ? `, ${cities[0]}` : ""}` : "";
}
/**
 * The membership bookings up to the end of the claimed cancel day, as one bullet (Ryan, 2026-12-17, yazan): how many,
 * which days, and the last one when it was booked on the claimed day itself. Bookings, not plays: attendance is
 * often not marked, so this never says "played".
 */
function bookingsBullet(ev: DisputeEvidence, claimEnd: number, claimShort: string): string | null {
  const bs = (ev.memberBookings ?? []).filter((b) => new Date(b.startUtc).getTime() < claimEnd);
  if (!bs.length) return null;
  const first = bs[0], last = bs[bs.length - 1];
  const span = matchDay(first.startUtc, first.city) === matchDay(last.startUtc, last.city) ? `on ${matchDay(first.startUtc, first.city)}`
    : `from ${matchDay(first.startUtc, first.city).replace(/, \d{4}$/, "")} to ${matchDay(last.startUtc, last.city)}`;
  const onClaimDay = matchDay(last.bookedAt, last.city) === matchDay(last.startUtc, last.city) && matchDay(last.startUtc, last.city).startsWith(claimShort);
  const lastLine = onClaimDay
    ? ` The last was the ${clock(last.startUtc, last.city)} match on ${claimShort}${last.field ? ` at ${last.field}` : ""}, which they booked at ${clock(last.bookedAt, last.city)} that day, the day they say they cancelled.`
    : "";
  // The span already carries the year; the day list does not repeat it.
  const days = countedDays(bs).replace(/, \d{4}$/, "");
  return `They booked ${bs.length} ${bs.length === 1 ? "match" : "matches"} with the membership ${span}: ${days}, at ${placesOf(bs)}.${lastLine}`;
}
/** "No cancel request, then or since: ..." when we hold none on any channel and our request log covers the claim. */
function noCancelEverLine(ev: DisputeEvidence, claimEnd: number, claimShort: string, chatsAttached: boolean): string | null {
  const log = ev.requestLog;
  if (!log || log.cancels > 0 || !log.from || new Date(log.from).getTime() >= claimEnd) return null;
  const span = `${centralDay(log.from)} to ${centralDate(log.to ?? log.from)}`;
  const chats = chatsAttached && ev.chats && ev.chats.length === 0 ? ", and they sent us no support messages" : "";
  const active = ev.membership && !ev.membership.canceledAt && (ev.membershipStatus ?? "").toUpperCase() === "ACTIVE" ? " Their membership is still active today." : "";
  return `No cancel request on or before ${claimShort}, or since. Our server's log of their app requests (${span}) has no request to cancel the membership${chats}.${active}`;
}
/** access_activity_log: their membership requests from our request log, and the membership matches they booked. */
function activityLines(ev: DisputeEvidence): string[] {
  const out: string[] = [];
  const log = ev.requestLog;
  if (log && log.from) {
    out.push(`Membership activity in our server's request log (their app requests, ${centralDay(log.from)} to ${centralDate(log.to ?? log.from)}; times Central):`);
    const groups: { at: string; what: string; ok: boolean; n: number }[] = [];
    for (const m of log.membership) {
      const g = groups[groups.length - 1];
      if (g && g.what === m.what && g.ok === m.ok && centralDateTime(g.at) === centralDateTime(m.at)) g.n++; else groups.push({ ...m, n: 1 });
    }
    for (const g of groups) out.push(`${centralDateTime(g.at).replace(" Central", "")} · ${g.what}${g.ok ? "" : " (failed)"}${g.n > 1 ? ` (${g.n} requests)` : ""}`);
    if (!log.cancels) out.push("No request to cancel the membership.");
  }
  const bs = ev.memberBookings ?? [];
  if (bs.length) {
    if (out.length) out.push("");
    out.push(`Matches booked with the membership before this charge: ${bs.length}`);
    for (const b of bs) out.push(`${matchDay(b.startUtc, b.city)}, ${clock(b.startUtc, b.city)} · ${b.field ?? "field"}${b.city ? `, ${b.city}` : ""} · booked ${centralDateTime(b.bookedAt).replace(" Central", "").replace(/, \d{4},/, ",")}`);
  }
  return out;
}

/** "Dec 1, 2026" for a match start, in the match city's own day. */
export function matchDay(iso: string, city: string | null | undefined): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: zoneOfCity(city) ?? TZ, month: "short", day: "numeric", year: "numeric" }).format(new Date(iso));
}

/**
 * Match dates packed by month for a one-page record: "Oct: 21, 23, 24 · Nov: 4, 5". The month carries its year
 * ("Dec 2025: 30 · Jan 2026: 2") only when the dates cross a year. Local match dates (matchDay), oldest first.
 */
export function monthDays(isos: string[], city: string | null | undefined): string {
  const ds = [...isos].sort().map((iso) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zoneOfCity(city) ?? TZ, month: "short", day: "numeric", year: "numeric" })
      .formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
    return { m: p.month as string, d: p.day as string, y: p.year as string };
  });
  const years = new Set(ds.map((x) => x.y)).size > 1;
  const groups: { label: string; days: string[] }[] = [];
  for (const x of ds) {
    const label = years ? `${x.m} ${x.y}` : x.m;
    const g = groups[groups.length - 1];
    if (g && g.label === label) g.days.push(x.d); else groups.push({ label, days: [x.d] });
  }
  return groups.map((g) => `${g.label}: ${g.days.join(", ")}`).join(" · ");
}

/** "Nov 10 and Nov 17, 2026" / "Dec 1, Dec 3 and Dec 8, 2026"; the year on each day when they differ. */
export function dayList(days: string[]): string {
  const parts = days.map((d) => { const m = d.match(/^(\w+ \d+), (\d{4})$/); return m ? { md: m[1], y: m[2] } : { md: d, y: "" }; });
  const oneYear = parts.every((p) => p.y && p.y === parts[0].y);
  const items = oneYear ? parts.map((p) => p.md) : days;
  const joined = items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}` : items[0] ?? "";
  return oneYear ? `${joined}, ${parts[0].y}` : joined;
}

const CLAIM_HOW: Record<string, string> = {
  app: "in the MatchDay app", email: "by email", phone: "by phone", chat: "by text or chat", website: "on the website",
  bank: "through their bank", unspecified: "", other: "",
};
/** The 25-day close, for members on terms 2026-11 or older (what those builds showed). */
const POLICY_LINE_25 = "Our policy: memberships renew monthly and must be cancelled in the app at least 25 days before the next charge.";

const ymdShort = (ymd: string) => { const [y, m, d] = ymd.split("-").map(Number); return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(new Date(Date.UTC(y, m - 1, d, 12))); };
/** What the cancel sheet told them and that they confirmed it, from their cancel confirmation record. */
function confirmLine(c: CancelConfirmation): string {
  const told = c.outcome === "NO_MORE_CHARGES"
    ? "there would be no more charges"
    : `there would be one last charge${c.lastChargeBeforeTaxCents != null ? ` of ${money(c.lastChargeBeforeTaxCents)} plus tax` : ""}${c.lastChargeDate ? ` on ${ymdShort(c.lastChargeDate)}` : ""}${c.endsAt ? ` and the membership would end ${ymdShort(c.endsAt)}` : ""}`;
  return `On ${centralDate(c.confirmedAt)} they cancelled in the app. The app told them ${told}, and they confirmed.`;
}
/** "Dec 1" when the cancel sheet named this charge's date, so the retry line says the same day the sheet did. */
function namedChargeDay(ev: DisputeEvidence): string | null {
  const d = ev.cancel?.outcome === "ONE_LAST_CHARGE" ? ev.cancel.lastChargeDate : null;
  return d ? ymdShort(d) : null;
}
/** The signup agreement, quoting the charge text they agreed to. */
function signupLine(t: TermsAcceptance | null): string | null {
  if (!t?.chargeText) return null;
  return `On ${centralDate(t.acceptedAt)} they joined in the app and agreed to: "${t.chargeText.split("\n").join(" / ")}".`;
}

/**
 * The cancellation rebuttal, short and plain (Ryan, 2026-12-16). With a claimed cancel date it answers that date:
 * no cancel request by then (and their first one), renewals they paid after it, matches they played after it, and
 * matches they played after the disputed charge. Without one it says what the cancel record shows. Then the close.
 */
export function plainRebuttal(row: DisputeRow, ev: DisputeEvidence, chatsAttached = true): string {
  const charged = row.chargedAt ? new Date(row.chargedAt).getTime() : null;
  const chargeShort = row.chargedAt ? centralDay(row.chargedAt) : null;
  const bullets: string[] = [];
  const reqs = ev.cancelRequests ?? null;
  // A chat channel is named only when the support messages record is attached; the request itself still counts.
  const chan = (c: CancelRequest["channel"]) => (c === "app" || chatsAttached ? ` ${CH_LABEL[c]}` : "");
  const fmtDays = (ms: PeriodMatch[]) => dayList(ms.map((x) => matchDay(x.startUtc, x.city)));
  const placeOf = (ms: PeriodMatch[]) => {
    const f = new Set(ms.map((x) => `${x.field ?? ""}|${x.city ?? ""}`));
    if (f.size !== 1 || !ms[0].field) return "";
    return `, at ${ms[0].field}${ms[0].city ? `, ${ms[0].city}` : ""}`;
  };
  let intro: string;
  let after: PeriodMatch[] = [];
  const cl = ev.claim;
  if (cl) {
    const [cy, cm, cd] = cl.date.split("-").map(Number);
    const claimEnd = Date.UTC(cy, cm - 1, cd + 1, 6);
    const claimShort = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(new Date(Date.UTC(cy, cm - 1, cd, 12)));
    const how = CLAIM_HOW[cl.channel] ?? "";
    intro = `The cardholder says they cancelled${how ? ` ${how}` : ""} on ${ymdLabel(cl.date)}. Our records show otherwise:`;
    if (reqs) {
      const byClaim = reqs.filter((r) => new Date(r.at).getTime() < claimEnd);
      const first = reqs[0];
      const never = !first ? noCancelEverLine(ev, claimEnd, claimShort, chatsAttached) : null;
      if (!byClaim.length) bullets.push(never ?? `No cancel request on or before ${claimShort}.${first ? ` Their first cancel request${chan(first.channel)} was ${centralDate(first.at)}.` : " They have sent no cancel request at all."}`);
      else {
        intro = `The cardholder says they cancelled${how ? ` ${how}` : ""} on ${ymdLabel(cl.date)}. Our records show:`;
        // Their cancel confirmation leads when it is the request (Ryan, 2026-12-16, dang): what the app told them.
        const conf = ev.cancel && byClaim[0].channel === "app" && Math.abs(new Date(ev.cancel.confirmedAt).getTime() - new Date(byClaim[0].at).getTime()) < 120_000 ? ev.cancel : null;
        bullets.push(conf ? confirmLine(conf) : `They asked to cancel${chan(byClaim[0].channel)} on ${centralDate(byClaim[0].at)}.`);
        const rt = retryLine(ev, row.chargedAt, namedChargeDay(ev));
        if (rt) bullets.push(rt);
      }
    }
    // Membership bookings up to the claimed day, when no check-in shows play (Ryan, 2026-12-17, yazan).
    if (!(ev.afterClaim?.matches ?? []).some((x) => x.checkedIn)) { const bk = bookingsBullet(ev, claimEnd, claimShort); if (bk) bullets.push(bk); }
    const su = signupLine(ev.terms ?? null);
    if (su) bullets.push(su);
    // The retry line, when the cancel confirmation did not already bring it.
    if (!bullets.some((b) => b.includes("automatic retry"))) { const rt = retryLine(ev, row.chargedAt, null); if (rt) bullets.push(rt); }
    for (const c of ev.renewalsAfterClaim ?? []) if (c.succeeded && !c.disputed && c.refundedCents === 0)
      bullets.push(`On ${centralDate(c.at)} they were charged the ${money(c.cents)} renewal. They paid it and did not dispute it.`);
    const played = (ev.afterClaim?.matches ?? []).filter((x) => x.checkedIn);
    const before = charged == null ? played : played.filter((x) => new Date(x.startUtc).getTime() < charged);
    after = charged == null ? [] : played.filter((x) => new Date(x.startUtc).getTime() >= charged);
    if (before.length) bullets.push(`They kept playing after ${claimShort}: matches on ${fmtDays(before)}.`);
  } else {
    intro = `The member was charged the ${money(row.amountCents)} ${ev.billingReason === "subscription_create" ? "first membership charge" : "monthly renewal"}${row.chargedAt ? ` on ${centralDate(row.chargedAt)}` : ""}. Our records show:`;
    const c = ev.cancel, m = ev.membership;
    if (c) {
      bullets.push(confirmLine(c));
      const rt = retryLine(ev, row.chargedAt, namedChargeDay(ev));
      if (rt) bullets.push(rt);
    } else if (m?.canceledAt) bullets.push(`They cancelled in the app on ${centralDate(m.canceledAt)}${row.chargedAt && m.canceledAt < row.chargedAt ? `, ${calendarDaysBetween(m.canceledAt, row.chargedAt)} days before the charge` : ""}.`);
    else bullets.push("They did not cancel before the charge.");
    for (const r of (chatsAttached ? reqs ?? [] : []).filter((r) => r.channel !== "app" && (!row.chargedAt || r.at < row.chargedAt)))
      bullets.push(`They asked to cancel ${CH_LABEL[r.channel]} on ${centralDate(r.at)}.`);
    const su = signupLine(ev.terms ?? null);
    if (su) bullets.push(su);
    after = (ev.periodMatches ?? []).filter((x) => x.checkedIn);
  }
  if (after.length) bullets.push(`They kept playing after the disputed ${chargeShort ? `${chargeShort} ` : ""}charge: matches on ${fmtDays(after)}${placeOf(after)}.`);
  else if (row.chargedAt) { const bk = bookedAfterCharge(ev, row.chargedAt); if (bk.length) bullets.push(bookingLine(bk, row.chargedAt)); }
  const close = [after.length ? "The cardholder used the membership during the period they are disputing." : null, policyLineFor(ev.terms ?? null, ev.membership?.joinedAt)].filter(Boolean).join(" ");
  return [intro, ...bullets.map((b) => `- ${b}`), "", close].join("\n");
}

function chatLine(chats: ChatSummary[] | null): string | null {
  if (chats === null) return null;
  if (!chats.length) return "No support messages from this player on file.";
  return `${chats.length} support ${chats.length === 1 ? "thread" : "threads"} with this player on file (${chats.map((x) => `${x.channel ?? "message"} thread opened ${centralDate(x.createdAt)}${x.lastMessageAt ? `, last message ${centralDate(x.lastMessageAt)}` : ""}`).join("; ")}).`;
}

/** The packet as plain text for Copy evidence: each text field under its Stripe name, in packet order. */
export function evidenceText(row: DisputeRow, ev: DisputeEvidence | null, mf: MatchFeeEvidence | null = null): string {
  const f = evidenceFields(row, ev, mf);
  const order = ["product_description", "customer_name", "customer_email_address", "customer_purchase_ip", "cancellation_policy_disclosure",
    "cancellation_rebuttal", "refund_refusal_explanation", "service_date", "access_activity_log", "uncategorized_text"];
  return order.filter((k) => f[k]).map((k) => `== ${k} ==\n${f[k]}`).join("\n\n");
}

/* WHAT A BOOKING'S MONEY SAYS IN THE EVIDENCE (Ryan, 2026-12-31). Only what the booking itself records, never
 * called the match price: that changes after a booking, and codes, offers and rewards lower what was charged.
 *   amount        charged for every spot in the booking, before fees, any part paid with credit included
 *   total_amount  charged to the card, fees and tax included;  credit_amount  paid with MatchDay credit
 * so: amount + fees and tax - credit = the card charge (docs/matchday-api-facts.md).
 * GUESTS have their own rows, $0 and with no payment intent, so they are found by match and player and belong to
 * the booking made in the same checkout (within a minute; read on our copy: 599 of 627 within 2 seconds, and
 * guests from another attempt were never in the amount). A guest who fits no booking makes the count unknown. */
type SpotRow = { user_type?: unknown; match_api_id?: unknown; user_id?: unknown; paid_status?: unknown; created_at?: unknown };
const SAME_CHECKOUT_MS = 60_000;
export function bookedSpots(r: SpotRow, playerRows: readonly SpotRow[] | null): number | null {
  if (r.user_type === "ADDITIONAL_SPOT") return 1;
  if (r.user_type !== "PLAYER" || playerRows === null) return null;
  const mine = playerRows.filter((x) => Number(x.match_api_id) === Number(r.match_api_id) && Number(x.user_id) === Number(r.user_id));
  const at = (x: SpotRow) => Date.parse(String(x.created_at));
  const same = (a: SpotRow, b: SpotRow) => Math.abs(at(a) - at(b)) <= SAME_CHECKOUT_MS;
  const guests = mine.filter((x) => x.user_type === "GUEST" && (x.paid_status !== "WAITING" || r.paid_status === "WAITING"));
  const bookings = [r, ...mine.filter((x) => x.user_type === "PLAYER")];
  if (guests.some((g) => !bookings.some((b) => same(g, b)))) return null;
  return 1 + guests.filter((g) => same(g, r)).length;
}
/** The price charged per spot, before fees, or null when the booking does not settle it. One spot: its amount.
 *  Several: only when the amount is exactly one of the match's prices for every spot, and not also that price for
 *  the guests alone (a host whose own spot was free). Otherwise a division would invent a price nobody was charged. */
export function pricePerSpotCents(amountCents: number | null, spots: number | null, prices: readonly (number | null)[]): number | null {
  if (amountCents == null || !Number.isFinite(amountCents) || amountCents <= 0 || spots == null || spots < 1) return null;
  if (spots === 1) return amountCents;
  const known = [...new Set(prices)].filter((x): x is number => typeof x === "number" && x > 0);
  const each = known.filter((x) => x * spots === amountCents);
  return each.length === 1 && !known.some((x) => x * (spots - 1) === amountCents) ? each[0] : null;
}
type BookingMoney = Pick<FeeBooking, "userType" | "paidStatus" | "amountCents" | "totalCents" | "creditCents" | "spots" | "pricePerSpotCents" | "promocodeId">;
/** The money rows of one booking. A part that is not known is left out, and the sum is given only when it adds up. */
export function bookingMoneyRows(b: BookingMoney): [string, string][] {
  const status = b.paidStatus ?? "Not recorded";
  if (b.userType === "GUEST" && !b.totalCents && !b.amountCents) return [["Payment", "A guest spot, paid for in the host's booking"]];
  const spots = b.spots != null ? ` · ${b.spots} spot${b.spots === 1 ? "" : "s"}` : "";
  const out: [string, string][] = [["Payment", `${status}${b.totalCents != null ? ` · ${money(b.totalCents)} charged` : ""}${spots}`]];
  const amount = b.amountCents, total = b.totalCents, credit = b.creditCents ?? 0;
  if (amount == null || amount <= 0) {
    if (b.promocodeId != null) out.push(["Discount", "A promo code was applied"]);
    return out;
  }
  if (b.pricePerSpotCents != null) out.push(["Price charged per spot, before fees", money(b.pricePerSpotCents)]);
  if (b.promocodeId != null) out.push(["Discount", "A promo code was applied; the amounts here are after it"]);
  const fees = total == null ? null : total + credit - amount;
  if (total != null && fees != null && fees >= 0) out.push(["How it adds up",
    `${money(amount)} before fees${fees > 0 ? ` + ${money(fees)} fees and tax` : ""}${credit > 0 ? ` - ${money(credit)} MatchDay credit used` : ""} = ${money(total)} charged`]);
  else {
    out.push(["Before fees", money(amount)]);
    if (credit > 0) out.push(["MatchDay credit used", money(credit)]);
  }
  return out;
}
