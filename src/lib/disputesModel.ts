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
  via: "invoice" | "customer" | "backend";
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
  /** Stripe's intended_submission_method (manual, prefer_manual, prefer_smart_disputes, smart_disputes), raw. */
  submissionMethod: string | null;
  submissionCount: number;
  /** Open again after we responded: the bank came back (pre-arbitration or an appeal window). */
  cameBack: boolean;
  /** When the Clubhouse staged the current draft (latest landed stage, not withdrawn), set by the list route. */
  stagedAt?: string | null;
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
 *  day; when the charge came within two days after the period start, the charge's day is the start. */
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
export type PeriodMatch = { startUtc: string; field: string | null; city: string | null; checkedIn: boolean; status: string | null };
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
};

// ── Match-fee disputes ────────────────────────────────────────────────────────────────────────
/** One roster row the disputed charge paid for (mdapi_match_players on the charge's payment intent). */
export type FeeBooking = {
  rowId: number; matchId: number; startUtc: string | null; field: string | null; city: string | null;
  matchCancelled: boolean; bookedAt: string | null; paidStatus: string | null; userType: string | null;
  amountCents: number | null; totalCents: number | null; creditCents: number | null; matchPriceCents: number | null;
  userStatus: string | null; isAbsent: boolean | null; team: number | null; playerNumber: number | null;
  isCancelled: boolean; canceledAt: string | null; promocodeId: number | null;
};
export type CreditWrite = { at: string; cents: number | null; outcome: string };
export type MatchFeeEvidence = {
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
};

const PLAYED = (s: string | null) => s === "ON_TIME" || s === "LATE";
const attendance = (b: FeeBooking) => b.isCancelled ? "left the match" : PLAYED(b.userStatus) ? `checked in (${b.userStatus === "LATE" ? "late" : "on time"})`
  : b.userStatus === "NO_SHOW" || b.isAbsent ? "marked no-show" : b.matchCancelled ? "match cancelled" : "no attendance mark";
const matchLine = (b: FeeBooking) => `${b.startUtc ? matchTime(b.startUtc, b.city) : "date unknown"}${b.field ? ` · ${b.field}` : ""}${b.city ? `, ${b.city}` : ""}`;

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
      detail: `${matchLine(b)}${b.bookedAt ? ` · booked ${centralDay(b.bookedAt)}` : ""}${b.totalCents != null ? ` · ${money(b.totalCents)}` : ""}${bs.length > 1 ? ` · ${bs.length} spots on this charge` : ""} · the booking screen's charge text is not saved` });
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
const TERMS_RECORDED_FROM = "2026-11-13T18:48:00.000Z";
/** Stripe period ends are exclusive (the next period's first second); the last day served is one second earlier. */
const lastInstant = (endIso: string) => new Date(new Date(endIso).getTime() - 1000).toISOString();
export const CANCELLATION_POLICY =
  "MatchDay memberships renew monthly. To stop the next charge, a member must cancel in the app at least 25 days before it.";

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
export function adviceOf(row: DisputeRow, v: Verdict): Advice {
  const cost = `Fighting and losing costs ${money(row.amountCents)} plus the ${money(COUNTERED_FEE_CENTS)} countered fee (${money(row.amountCents + COUNTERED_FEE_CENTS)}); the fee comes back if we win. Accepting costs ${money(row.amountCents)}.`;
  if (v.tone === "error") return { action: "accept", label: "Accept", cost };
  if (v.tone === "weak") return { action: "accept", label: "Suggest accepting", cost };
  if (v.tone === "strong") return { action: "fight", label: "Fight", cost };
  return { action: "consider", label: "Decide in Stripe", cost };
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
  const c = ev.cancel;
  if (c && new Date(c.confirmedAt).getTime() < charge) {
    if (c.outcome === "NO_MORE_CHARGES") {
      return `The cancel sheet told them "no more charges" on ${centralDate(c.confirmedAt)}, and they were charged on ${centralDate(chargedAt)}.`;
    }
    if (c.outcome === "ONE_LAST_CHARGE" && c.lastChargeDate) {
      const [y, m, d] = c.lastChargeDate.split("-").map(Number);
      if (charge > Date.UTC(y, m - 1, d + 2)) {
        return `The cancel sheet showed one last charge on ${ymdLabel(c.lastChargeDate)}, and this charge came after it, on ${centralDate(chargedAt)}.`;
      }
    }
    return null;
  }
  const canceled = ev.membership.canceledAt ? new Date(ev.membership.canceledAt).getTime() : null;
  if (canceled !== null && canceled < charge && ev.billingReason === "subscription_cycle"
    && charge - canceled >= CHARGED_IN_ERROR_NOTICE_DAYS * 86_400_000) {
    const days = Math.floor((charge - canceled) / 86_400_000);
    return `They cancelled on ${centralDate(ev.membership.canceledAt!)}, ${days} days before this renewal charge, so under the 25-day rule it should not have been taken.`;
  }
  return null;
}

/** A chat message asking to cancel, 25 or more days before a renewal charge: we were told in time. */
function chatCancelInTime(row: DisputeRow, ev: DisputeEvidence): string | null {
  if (!row.chargedAt || ev.billingReason !== "subscription_cycle") return null;
  const charge = new Date(row.chargedAt).getTime();
  const hit = (ev.cancelRequests ?? []).find((r) => r.channel !== "app" && charge - new Date(r.at).getTime() >= CHARGED_IN_ERROR_NOTICE_DAYS * 86_400_000);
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
        : `No matches booked in the charged period (${centralDay(ev.period.start)} – ${centralDay(lastInstant(ev.period.end))})` });
  }

  const policyAtSignup = !!t && !!t.termsVersion;
  items.push({ key: "policy", found: policyAtSignup || !!c, title: "Cancellation policy",
    detail: policyAtSignup || c
      ? `Cancel at least 25 days before the next charge, shown ${[policyAtSignup && "at signup", c && "in the cancel sheet"].filter(Boolean).join(" and ")}`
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
  if (err) return { tone: "error", label: "Weak · charged in error", title: "Weak · charged in error: consider accepting", body: `${err} Our own records say this charge should not have happened.` };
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

/**
 * Stripe's TEXT evidence fields for this dispute, field name -> text. Dates in Central. Every line comes from
 * a value passed in; a field with nothing to say is left out (never sent, never cleared).
 */
export function evidenceFields(row: DisputeRow, ev: DisputeEvidence | null, mf: MatchFeeEvidence | null = null): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (field: string, lines: (string | null | false | undefined)[]) => {
    const body = lines.filter(Boolean) as string[];
    if (body.length) out[field] = body.join("\n");
  };
  const refunded = alreadyRefunded(row, ev?.refunds ?? mf?.refunds, ev?.credits ?? mf?.credits);
  const name = ev?.customerName ?? mf?.customerName ?? row.member?.name ?? null;
  const email = ev?.customerEmail ?? mf?.customerEmail ?? null;
  put("customer_name", [name]);
  put("customer_email_address", [email]);

  if (ev && row.isMembershipCharge) {
    const t = ev.terms;
    put("product_description", ["A monthly MatchDay membership, billed in the MatchDay app, for pickup soccer matches booked in the app."]);
    put("customer_purchase_ip", [t?.ipAddress]);
    put("cancellation_policy_disclosure", [
      CANCELLATION_POLICY,
      t && !isOlderAppTerms(t) && `The member accepted the membership terms in the MatchDay app on ${centralDateTime(t.acceptedAt)}${t.termsVersion ? ` (terms version ${t.termsVersion})` : ""}${t.appVersion ? `, app version ${t.appVersion}` : ""}. The charge text shown and agreed to: "${t.chargeText}".`,
      t && isOlderAppTerms(t) && `The member agreed to the membership at signup in the MatchDay app on ${centralDateTime(t.acceptedAt)}${t.appVersion ? ` (app version ${t.appVersion})` : ""}. That app version did not save the charge text shown. Amounts agreed: ${money(t.firstChargeCents)} first charge, then ${money(t.monthlyChargeCents)} a month from ${centralDate(t.firstFullChargeAt)}, tax included.`,
      t && t.ipAddress && `Signup IP address: ${t.ipAddress}`,
      t && t.userAgent && `Signup device (user agent): ${t.userAgent}`,
    ]);
    const m = ev.membership;
    // Short and plain (Ryan, 2026-12-16): a bank reviewer spends a minute on it. One intro line, short bullets,
    // a one-paragraph close. No times, no field names except where the charge was used, no hedges.
    put("cancellation_rebuttal", [refunded, plainRebuttal(row, ev)]);
    put("service_date", [ev.period && `${periodStartDay(ev.period.start, row.chargedAt)} to ${centralDate(lastInstant(ev.period.end))}`]);
    const played = (ev.periodMatches ?? []).filter((x) => x.checkedIn);
    put("access_activity_log", ev.periodMatches ? [
      `Matches played in the charged period: ${played.length}`,
      ...played.map((x) => `${matchDay(x.startUtc, x.city)} · ${x.field ?? "field"}${x.city ? `, ${x.city}` : ""}`),
    ] : []);
    const cancelChats = ev.cancelRequests == null ? null : ev.cancelRequests.filter((r) => r.channel !== "app" && (!row.chargedAt || r.at < row.chargedAt));
    out.uncategorized_text = [
      m?.joinedAt && `Member since ${centralDate(m.joinedAt)}.`,
      ev.priorPaidCharges != null && ev.priorPaidCharges > 0 && ev.unpaidBefore === 0 && "Paid every monthly charge before this one.",
      ev.priorPaidCharges != null && ev.priorPaidCharges > 0 && (ev.unpaidBefore ?? 0) > 0 && `Paid ${ev.priorPaidCharges} earlier monthly ${ev.priorPaidCharges === 1 ? "charge" : "charges"}; ${ev.unpaidBefore} went unpaid.`,
      ev.priorPaidCharges === 0 && "This was their first membership charge.",
      cancelChats && (cancelChats.length ? `They wrote to support about cancelling on ${cancelChats.map((r) => centralDate(r.at)).join(", ")}.` : "No support messages asking to cancel."),
    ].filter(Boolean).join(" ") || "";
    if (!out.uncategorized_text) delete out.uncategorized_text;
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
    put("uncategorized_text", [chatLine(mf.chats)]);
  }
  if (refunded && !out.cancellation_rebuttal && !out.refund_refusal_explanation) out.uncategorized_text = [refunded, out.uncategorized_text].filter(Boolean).join("\n");
  return out;
}

const CH_LABEL: Record<CancelRequest["channel"], string> = { app: "in the app", whatsapp: "on WhatsApp", sms: "by text", chat: "in chat" };

/** "Dec 1, 2026" for a match start, in the match city's own day. */
export function matchDay(iso: string, city: string | null | undefined): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: zoneOfCity(city) ?? TZ, month: "short", day: "numeric", year: "numeric" }).format(new Date(iso));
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
const POLICY_LINE = "Our policy: memberships renew monthly and must be cancelled in the app at least 25 days before the next charge.";

/**
 * The cancellation rebuttal, short and plain (Ryan, 2026-12-16). With a claimed cancel date it answers that date:
 * no cancel request by then (and their first one), renewals they paid after it, matches they played after it, and
 * matches they played after the disputed charge. Without one it says what the cancel record shows. Then the close.
 */
export function plainRebuttal(row: DisputeRow, ev: DisputeEvidence): string {
  const charged = row.chargedAt ? new Date(row.chargedAt).getTime() : null;
  const chargeShort = row.chargedAt ? centralDay(row.chargedAt) : null;
  const bullets: string[] = [];
  const reqs = ev.cancelRequests ?? null;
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
      if (!byClaim.length) bullets.push(`No cancel request on or before ${claimShort}.${first ? ` Their first cancel request ${CH_LABEL[first.channel]} was ${centralDate(first.at)}.` : " They have sent no cancel request at all."}`);
      else {
        intro = `The cardholder says they cancelled${how ? ` ${how}` : ""} on ${ymdLabel(cl.date)}. Our records show:`;
        bullets.push(`They asked to cancel ${CH_LABEL[byClaim[0].channel]} on ${centralDate(byClaim[0].at)}.`);
      }
    }
    for (const c of ev.renewalsAfterClaim ?? []) if (c.succeeded && !c.disputed && c.refundedCents === 0)
      bullets.push(`On ${centralDate(c.at)} they were charged the ${money(c.cents)} renewal. They paid it and did not dispute it.`);
    const played = (ev.afterClaim?.matches ?? []).filter((x) => x.checkedIn);
    const before = charged == null ? played : played.filter((x) => new Date(x.startUtc).getTime() < charged);
    after = charged == null ? [] : played.filter((x) => new Date(x.startUtc).getTime() >= charged);
    if (before.length) bullets.push(`They kept playing after ${claimShort}: matches on ${fmtDays(before)}.`);
  } else {
    intro = `The member was charged the ${money(row.amountCents)} ${ev.billingReason === "subscription_create" ? "first membership charge" : "monthly renewal"}${row.chargedAt ? ` on ${centralDate(row.chargedAt)}` : ""}. Our records show:`;
    const c = ev.cancel, m = ev.membership;
    if (c) bullets.push(`They cancelled in the app on ${centralDate(c.confirmedAt)}. Before they confirmed, the app told them ${c.outcome === "NO_MORE_CHARGES" ? "no more charges would be made" : `there would be one last charge${c.lastChargeBeforeTaxCents != null ? ` of ${money(c.lastChargeBeforeTaxCents)} plus tax` : ""}${c.lastChargeDate ? ` on ${ymdLabel(c.lastChargeDate)}` : ""}`}.`);
    else if (m?.canceledAt) bullets.push(`They cancelled in the app on ${centralDate(m.canceledAt)}${row.chargedAt && m.canceledAt < row.chargedAt ? `, ${calendarDaysBetween(m.canceledAt, row.chargedAt)} days before the charge` : ""}.`);
    else bullets.push("They did not cancel before the charge.");
    for (const r of (reqs ?? []).filter((r) => r.channel !== "app" && (!row.chargedAt || r.at < row.chargedAt)))
      bullets.push(`They asked to cancel ${CH_LABEL[r.channel]} on ${centralDate(r.at)}.`);
    after = (ev.periodMatches ?? []).filter((x) => x.checkedIn);
  }
  if (after.length) bullets.push(`They kept playing after the disputed ${chargeShort ? `${chargeShort} ` : ""}charge: matches on ${fmtDays(after)}${placeOf(after)}.`);
  const close = [after.length ? "The cardholder used the membership during the period they are disputing." : null, POLICY_LINE].filter(Boolean).join(" ");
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
