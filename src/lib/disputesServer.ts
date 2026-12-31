import "server-only";
import { overrideState } from "@/lib/disputeOverride";
// Disputes page: the reads. Read only: nothing here writes to Stripe, the backend or our tables
// (the change-log row for a view or a copy is written by the routes, through logDisputeEvent).
//
// STRIPE. The US account only: STRIPE_SECRET_KEY is MatchDay's US account (docs/matchday-api-facts.md,
// "both are the US Stripe account only (no Warsaw)"); Poland's licensee has its own Stripe and no key
// here. There is no Stripe gate in the Clubhouse (mdapiGate covers the MatchDay API only), so this file
// carries its own: ONE list read at a time per instance (single flight), pages fetched one after another,
// the result cached for CACHE_MS, a failure cached for FAIL_MS so a broken read is not repeated on every
// badge poll, and no retries.
//
// MATCHING (docs/disputes/investigation.md §a): dispute.payment_intent → stripe_member_invoices
// .payment_intent_id → md_user_id, md_membership_id (102 of 102 historic membership disputes resolve).
// Else the charge's customer → stripe_customers.md_user_id. The list makes no per-row network call;
// the backend evidence endpoint is read for the SELECTED dispute only, and may itself match a member
// by the Stripe customer when our tables could not.

import Stripe from "stripe";
import { getStripe } from "@/lib/stripePayments";
import { NORMAL_PRICE_SELECT } from "@/lib/matchDiscount";
import { makeServerClient } from "@/lib/supabaseServer";
import { getMatchdayApiClient, MatchdayApiError } from "@/lib/matchdayApi";
import {
  bucketOf, bookedSpots, pricePerSpotCents, type DisputeRow, type DisputeMember, type DisputeEvidence, type TermsAcceptance,
  type CancelConfirmation, type PeriodMatch, type ChatSummary, type MatchFeeEvidence, type FeeBooking, type CreditWrite, type CancelClaim, type CancelRequest,
  type AccountTrace, type LinkedAccount, type MembershipHistory,
  type RequestLogSummary, type MemberBooking, type CustomerHistory, type PriorCharge, type LaterCharge, type AccountBooking, type JoinRequests, type OtherAccount,
} from "@/lib/disputesModel";

const CACHE_MS = 3 * 60_000;
const FAIL_MS = 60_000;
const LIST_DAYS = 365; // open disputes are far younger than this; the Closed tab shows 90 days
const MAX_PAGES = 10;  // 1,000 disputes; the account sees ~10 a month

type Listed = { rows: DisputeRow[]; readAt: string };
let listCache: { at: number; value?: Listed; error?: string } | null = null;
let listFlight: Promise<Listed> | null = null;

export class DisputesReadError extends Error { constructor(m: string) { super(m); this.name = "DisputesReadError"; } }

/** Every dispute created in the last year, matched to members. Cached; one read in flight at a time. */
export async function listDisputes(opts: { fresh?: boolean } = {}): Promise<Listed> {
  const now = Date.now();
  if (listCache && !opts.fresh) {
    if (listCache.value && now - listCache.at < CACHE_MS) return listCache.value;
    if (listCache.error && now - listCache.at < FAIL_MS) throw new DisputesReadError(listCache.error);
  }
  if (listFlight) return listFlight;
  listFlight = (async () => {
    try {
      const value = await readAll();
      listCache = { at: Date.now(), value };
      return value;
    } catch (e) {
      const msg = e instanceof Stripe.errors.StripeError ? `Stripe said: ${e.message}` : e instanceof Error ? e.message : String(e);
      listCache = { at: Date.now(), error: msg };
      throw new DisputesReadError(msg);
    } finally {
      listFlight = null;
    }
  })();
  return listFlight;
}

async function readAll(): Promise<Listed> {
  const stripe = getStripe();
  const since = Math.floor(Date.now() / 1000) - LIST_DAYS * 86_400;
  const disputes: Stripe.Dispute[] = [];
  let startingAfter: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    // One page at a time, never in parallel; Stripe's client retries are off for this read.
    const res = await stripe.disputes.list(
      { limit: 100, created: { gte: since }, expand: ["data.charge", "data.charge.customer"], ...(startingAfter ? { starting_after: startingAfter } : {}) },
      { maxNetworkRetries: 0 },
    );
    disputes.push(...res.data);
    if (!res.has_more || res.data.length === 0) break;
    startingAfter = res.data[res.data.length - 1].id;
  }

  const idOf = (x: string | { id: string } | null | undefined) => (x == null ? null : typeof x === "string" ? x : x.id);
  const base = disputes.map((d) => {
    const ch = typeof d.charge === "string" ? null : d.charge;
    return {
      d,
      chargeId: idOf(d.charge),
      chargedAt: ch ? new Date(ch.created * 1000).toISOString() : null,
      pi: idOf(d.payment_intent),
      customer: ch ? idOf(ch.customer as string | Stripe.Customer | Stripe.DeletedCustomer | null) : null,
      matchId: ch && /^\d+$/.test(String(ch.metadata?.matchId ?? "")) ? Number(ch.metadata.matchId) : null,
      brand: ch?.payment_method_details?.card?.brand ?? null,
      cardName: ch?.billing_details?.name ?? null,
      // Stripe's own terms for the person (Ryan, 2026-12-17): the billing name and email on the charge, else the
      // receipt email, else the Customer's. A deleted Customer carries neither.
      stripe: ch ? (() => {
        const cu = ch.customer && typeof ch.customer === "object" && !("deleted" in ch.customer && ch.customer.deleted) ? ch.customer as Stripe.Customer : null;
        return { name: ch.billing_details?.name ?? cu?.name ?? null, email: ch.billing_details?.email ?? ch.receipt_email ?? cu?.email ?? null,
          last4: ch.payment_method_details?.card?.last4 ?? null };
      })() : null,
    };
  });

  const sb = makeServerClient();
  const pis = [...new Set(base.map((b) => b.pi).filter((x): x is string => !!x))];
  const invByPi = new Map<string, { md_user_id: number | null; md_membership_id: number | null }>();
  if (pis.length) {
    const { data, error } = await sb.from("stripe_member_invoices").select("payment_intent_id, md_user_id, md_membership_id").in("payment_intent_id", pis);
    if (error) throw new Error(`stripe_member_invoices read failed: ${error.message}`);
    for (const r of data ?? []) invByPi.set(r.payment_intent_id as string, { md_user_id: r.md_user_id as number | null, md_membership_id: r.md_membership_id as number | null });
  }
  const custs = [...new Set(base.filter((b) => !(b.pi && invByPi.get(b.pi)?.md_user_id)).map((b) => b.customer).filter((x): x is string => !!x))];
  const userByCust = new Map<string, number>();
  if (custs.length) {
    const { data, error } = await sb.from("stripe_customers").select("customer_id, md_user_id").in("customer_id", custs);
    if (error) throw new Error(`stripe_customers read failed: ${error.message}`);
    for (const r of data ?? []) if (r.md_user_id != null) userByCust.set(r.customer_id as string, Number(r.md_user_id));
  }

  const userIds = new Set<number>();
  for (const b of base) {
    const inv = b.pi ? invByPi.get(b.pi) : undefined;
    const u = inv?.md_user_id ?? (b.customer ? userByCust.get(b.customer) : undefined);
    if (u != null) userIds.add(Number(u));
  }
  const users = await readUsers([...userIds]);

  const rows: DisputeRow[] = base.map(({ d, chargeId, chargedAt, pi, customer, matchId, brand, cardName, stripe: who }) => {
    const inv = pi ? invByPi.get(pi) : undefined;
    let member: DisputeMember | null = null;
    if (inv?.md_user_id != null) {
      const u = users.get(Number(inv.md_user_id));
      member = { userId: Number(inv.md_user_id), name: u?.name ?? null, city: u?.city ?? null, membershipId: inv.md_membership_id ?? null, via: "invoice", email: u?.email ?? null, ...(u?.deleted ? { deleted: true, cardName } : {}) };
    } else if (customer && userByCust.has(customer)) {
      const id = userByCust.get(customer)!;
      const u = users.get(id);
      member = { userId: id, name: u?.name ?? null, city: u?.city ?? null, membershipId: null, via: "customer", email: u?.email ?? null, ...(u?.deleted ? { deleted: true, cardName } : {}) };
    }
    return {
      id: d.id, status: d.status, bucket: bucketOf(d.status), amountCents: d.amount, currency: d.currency, reason: d.reason,
      createdAt: new Date(d.created * 1000).toISOString(),
      dueBy: d.evidence_details?.due_by ? new Date(d.evidence_details.due_by * 1000).toISOString() : null,
      pastDue: !!d.evidence_details?.past_due, hasEvidence: !!d.evidence_details?.has_evidence,
      chargeId, chargedAt, paymentIntentId: pi, customerId: customer, member,
      isMembershipCharge: !!inv,
      chargeMatchId: matchId, cardBrand: brand, stripe: who,
      // Not in this SDK's types (API 2026-04-22); read raw. docs.stripe.com/api/disputes/object.
      submissionMethod: ((d as unknown as { intended_submission_method?: string | null }).intended_submission_method) ?? null,
      submissionCount: d.evidence_details?.submission_count ?? 0,
      cameBack: (d.status === "needs_response" && (d.evidence_details?.submission_count ?? 0) > 0) || String(d.status).startsWith("appeal_"),
    };
  });
  return { rows, readAt: new Date().toISOString() };
}

/** MatchDay deletes an account by renaming it "Deleted Account" with email del_<hash>@playmatchday.com (klaviyo.service.ts). */
export const isDeletedEmail = (email: string | null | undefined) => !!email && /^del_[0-9a-f]+@playmatchday\.com$/i.test(email);

async function readUsers(ids: number[]): Promise<Map<number, { name: string | null; city: string | null; deleted: boolean; email: string | null }>> {
  const out = new Map<number, { name: string | null; city: string | null; deleted: boolean; email: string | null }>();
  if (!ids.length) return out;
  const { data, error } = await makeServerClient().from("mdapi_users").select("id, first_name, last_name, preferable_city_name, email").in("id", ids);
  if (error) throw new Error(`mdapi_users read failed: ${error.message}`);
  for (const r of data ?? []) {
    const name = [r.first_name, r.last_name].filter(Boolean).join(" ").trim() || null;
    const email = (r.email as string | null) ?? null;
    out.set(Number(r.id), { name, city: (r.preferable_city_name as string | null) ?? null, deleted: isDeletedEmail(email), email: isDeletedEmail(email) ? null : email });
  }
  return out;
}

// ── One dispute's evidence ───────────────────────────────────────────────────────────────────────
type BackendEvidence = {
  user: { id: number; stripeCustomerId: string | null; deleted: boolean };
  memberships: { userSubscriptionId: number; stripeSubscriptionId: string | null; createdAt: string; canceledAt: string | null; cancelReason: string | null }[];
  termsAcceptances: (TermsAcceptance & { userSubscriptionId: number })[];
  cancelConfirmations: (CancelConfirmation & { userSubscriptionId: number })[];
};

export type DisputeDetail = { row: DisputeRow; evidence: DisputeEvidence | null; matchFee: MatchFeeEvidence | null };
const detailCache = new Map<string, { at: number; value: DisputeDetail }>();
const detailFlight = new Map<string, Promise<DisputeDetail>>();

/** Drop one dispute's cached evidence (after its claimed cancel date changes). */
export function forgetDetail(id: string) { detailCache.delete(id); }

export async function disputeDetail(id: string): Promise<DisputeDetail | null> {
  const d = await disputeDetailCached(id);
  if (!d) return null;
  // A staff decision to fight is read fresh every time (another instance may have just saved it).
  const override = (await overrideState([id])).get(id) ?? null;
  return { ...d, row: { ...d.row, override } };
}

async function disputeDetailCached(id: string): Promise<DisputeDetail | null> {
  const { rows } = await listDisputes();
  const listed = rows.find((r) => r.id === id);
  if (!listed) return null;
  const hit = detailCache.get(id);
  // The claimed cancel date is ours and changes by hand: re-read it every time, and rebuild when it moved
  // (another instance may have saved it; this instance's cache would not know).
  if (hit && Date.now() - hit.at < CACHE_MS) {
    const claimNow = await readClaim(id);
    const had = hit.value.evidence?.claim ?? hit.value.matchFee?.claim ?? null;
    if (JSON.stringify(claimNow) === JSON.stringify(had)) return hit.value;
    detailCache.delete(id);
  }
  const inFlight = detailFlight.get(id);
  if (inFlight) return inFlight;
  const p = (async () => {
    try {
      const value = await readDetail({ ...listed });
      detailCache.set(id, { at: Date.now(), value });
      return value;
    } finally { detailFlight.delete(id); }
  })();
  detailFlight.set(id, p);
  return p;
}

async function readDetail(row: DisputeRow): Promise<DisputeDetail> {
  const sb = makeServerClient();
  // The disputed charge's invoice row: subscription, billing reason, invoice id (for the period).
  type InvRow = { invoice_id: string; subscription_id: string | null; md_membership_id: number | null; billing_reason: string | null; paid_at_utc: string | null };
  let inv: InvRow | null = null;
  if (row.paymentIntentId) {
    const { data } = await sb.from("stripe_member_invoices")
      .select("invoice_id, subscription_id, md_membership_id, billing_reason, paid_at_utc")
      .eq("payment_intent_id", row.paymentIntentId).limit(1);
    inv = (data?.[0] as InvRow | undefined) ?? null;
  }

  // Backend evidence: by player when matched, else by the charge's Stripe customer. One request, no retries.
  let backend: BackendEvidence | null = null;
  let backendNote: string | null = null;
  const query: Record<string, string | number> | null = row.member ? { userId: row.member.userId }
    : row.customerId ? { stripeCustomerId: row.customerId } : null;
  if (query) {
    try {
      backend = await getMatchdayApiClient().get<BackendEvidence>("/admin/membership-evidence", query, { maxRetries: 0 });
    } catch (e) {
      const status = e instanceof MatchdayApiError ? e.status : null;
      backendNote = status === 404 ? "The backend found no player for this charge."
        : status === 409 ? "More than one player shares this Stripe customer, so the backend would not pick one."
        : `The backend evidence could not be read${status ? ` (HTTP ${status})` : ""}.`;
    }
  }
  if (!row.member && backend) {
    const users = await readUsers([backend.user.id]);
    const u = users.get(backend.user.id);
    row.member = { userId: backend.user.id, name: u?.name ?? null, city: u?.city ?? null, membershipId: null, via: "backend", email: u?.email ?? null, ...(u?.deleted || backend.user.deleted ? { deleted: true } : {}) };
  }
  // Still nobody: the customer's other charges. Match charges carry metadata.userMatchId (a roster row), which
  // names the player even after the account is deleted (Ryan, 2026-12-16).
  if (!row.member && row.customerId) {
    const id = await memberFromCharges(row.customerId);
    if (id != null) {
      const u = (await readUsers([id])).get(id);
      row.member = { userId: id, name: u?.name ?? null, city: u?.city ?? null, membershipId: null, via: "charges", email: u?.email ?? null, ...(u?.deleted ? { deleted: true } : {}) };
    }
  }
  if (!row.member) return { row, evidence: null, matchFee: null };
  if (backend?.user.deleted && !row.member.deleted) row.member.deleted = true;
  if (!row.isMembershipCharge) {
    const mf = await readMatchFee(row);
    if (isFraudReason(row.reason)) {
      mf.customerHistory = await readCustomerHistory(row, row.member.userId);
      const [all, joins] = await Promise.all([readAccountBookings(row.member.userId), readJoinRequests(row.member.userId)]);
      mf.accountBookings = all; mf.joinRequests = joins;
    }
    if (row.member.deleted) mf.account = await readAccountTrace(row, row.member.userId, null);
    return { row, evidence: null, matchFee: mf };
  }

  const membershipId = inv?.md_membership_id ?? row.member.membershipId
    ?? backend?.memberships.find((m) => inv?.subscription_id && m.stripeSubscriptionId === inv.subscription_id)?.userSubscriptionId ?? null;
  const bm = backend?.memberships.find((m) => m.userSubscriptionId === membershipId) ?? null;
  let membership: DisputeEvidence["membership"] = bm
    ? { id: bm.userSubscriptionId, joinedAt: bm.createdAt, canceledAt: bm.canceledAt, cancelReason: bm.cancelReason }
    : null;
  if (!membership && membershipId != null) {
    const { data } = await sb.from("mdapi_subscriptions").select("membership_id, activation_date, canceled_at, cancel_reason").eq("membership_id", membershipId).limit(1);
    const r = data?.[0];
    if (r) membership = { id: Number(r.membership_id), joinedAt: (r.activation_date as string | null) ?? null, canceledAt: (r.canceled_at as string | null) ?? null, cancelReason: (r.cancel_reason as string | null) ?? null };
  }
  const terms = backend?.termsAcceptances.find((t) => t.userSubscriptionId === membershipId) ?? null;
  // The newest confirmation for this membership made before the charge, else the newest at all.
  const ccs = (backend?.cancelConfirmations ?? []).filter((c) => c.userSubscriptionId === membershipId);
  const cancel = ccs.find((c) => row.chargedAt && c.confirmedAt < row.chargedAt) ?? ccs[0] ?? null;

  // The period the charge paid for: the invoice's subscription line (one Stripe read, this dispute only).
  let period: DisputeEvidence["period"] = null;
  let invoiceInfo: DisputeEvidence["invoice"] = null;
  if (inv?.invoice_id) {
    try {
      const invoice = await getStripe().invoices.retrieve(inv.invoice_id, {}, { maxNetworkRetries: 0 });
      const line = invoice.lines?.data?.find((l) => l.period?.start && l.period?.end) ?? null;
      if (line) period = { start: new Date(line.period.start * 1000).toISOString(), end: new Date(line.period.end * 1000).toISOString(), source: "stripe-invoice" };
      // Every payment attempt on the invoice (Ryan, 2026-12-17): Stripe's retries reuse the invoice's payment intent,
      // so its charges are the attempts. A failed read leaves the invoice unread, never "paid first time".
      if (row.paymentIntentId) {
        const chs = await getStripe().charges.list({ payment_intent: row.paymentIntentId, limit: 50 }, { maxNetworkRetries: 0 });
        const billed = invoice.status_transitions?.finalized_at ?? invoice.created;
        invoiceInfo = {
          id: invoice.id ?? inv.invoice_id, number: invoice.number ?? null, billedAt: new Date(billed * 1000).toISOString(),
          attempts: chs.data.map((c) => ({ at: new Date(c.created * 1000).toISOString(), ok: c.status === "succeeded", code: c.outcome?.reason ?? c.failure_code ?? null }))
            .sort((a, b) => a.at.localeCompare(b.at)),
        };
      }
    } catch { /* period and attempts stay unknown and the checklist says so */ }
  }

  // Membership invoices left open or uncollectible before this charge: "paid every monthly charge before this one".
  const unpaidBefore = inv?.subscription_id ? await (async () => {
    const { count, error } = await sb.from("stripe_member_unpaid_invoices").select("invoice_id", { count: "exact", head: true })
      .eq("subscription_id", inv!.subscription_id!).in("status", ["open", "uncollectible"]).lt("created_at_utc", row.chargedAt ?? new Date().toISOString());
    return error ? null : count ?? 0;
  })() : null;
  const [periodMatches, priorPaidCharges, refundsOnCharge, chats] = await Promise.all([
    period ? readPeriodMatches(row.member.userId, period) : Promise.resolve(null),
    inv?.subscription_id ? (async () => {
      const { count, error } = await sb.from("stripe_member_invoices").select("invoice_id", { count: "exact", head: true })
        .eq("subscription_id", inv!.subscription_id!).eq("status", "paid").lt("paid_at_utc", inv!.paid_at_utc ?? row.chargedAt ?? new Date().toISOString());
      return error ? null : count ?? 0;
    })() : Promise.resolve(null),
    row.chargeId ? (async () => {
      const { data, error } = await sb.from("fin_txn").select("gross_cents").eq("kind", "refund").eq("charge_id", row.chargeId!);
      return error ? null : (data ?? []).reduce((s, r) => s + Math.abs(Number(r.gross_cents) || 0), 0);
    })() : Promise.resolve(null),
    readChats(row.member.userId),
  ]);

  const who = await nameAndEmail(row.member.userId);
  const [refunds, credits, claim] = await Promise.all([readRefunds(row.chargeId), readCredits(row.member.userId), readClaim(row.id)]);
  // Cancel requests on any channel we keep: the in-app cancels (confirmation rows, the membership's canceled_at)
  // and chat messages from the player that mention cancelling. Email is not kept here.
  const msgs = await readCancelMessages(row.member.userId);
  const cancelRequests: CancelRequest[] | null = msgs === null ? null : [
    ...(backend?.cancelConfirmations ?? []).filter((c) => c.userSubscriptionId === membershipId).map((c) => ({ at: c.confirmedAt, channel: "app" as const, what: "cancel confirmed" })),
    ...(membership?.canceledAt && !(backend?.cancelConfirmations ?? []).some((c) => c.userSubscriptionId === membershipId && Math.abs(new Date(c.confirmedAt).getTime() - new Date(membership!.canceledAt!).getTime()) < 120_000)
      ? [{ at: membership.canceledAt, channel: "app" as const, what: "pressed cancel" }] : []),
    ...msgs,
  ].sort((a, b) => a.at.localeCompare(b.at));
  const afterClaim = claim ? await readAfterClaim(row.member.userId, claim.date) : null;
  const renewalsAfterClaim = claim ? await readRenewalsAfter(row, claim.date) : null;
  // A deleted account: who it was, when it went, and any other account the same person holds (card, email, phone).
  const account = row.member.deleted ? await readAccountTrace(row, row.member.userId, period) : null;
  const history = row.chargedAt ? await readHistory(row.member.userId, row.chargedAt) : null;
  const requestLog = await readRequestLog(row.member.userId);
  // "Not as described" too (Ryan, 2026-12-17, Omar / AHMAD): the signup charge, and other accounts on the same card.
  const wantsHistory = isFraudReason(row.reason) || row.reason === "product_unacceptable";
  const customerHistory = wantsHistory ? await readCustomerHistory(row, row.member.userId, row.reason === "product_unacceptable") : null;
  if (customerHistory?.otherAccounts?.length) await readSharedPlay(row.member.userId, customerHistory.otherAccounts);
  // Unauthorized (Ryan, 2026-12-17, Jeremy): membership play to today, and the IP of each booking request.
  const historyToDate = wantsHistory ? await readHistory(row.member.userId, new Date().toISOString()) : null;
  const joinRequests = isFraudReason(row.reason) ? await readJoinRequests(row.member.userId) : null;
  const memberBookings = membership?.joinedAt && row.chargedAt ? await readMemberBookings(row.member.userId, membership.joinedAt, row.chargedAt) : null;
  const membershipStatus = membership ? await (async () => {
    const { data, error } = await sb.from("mdapi_subscriptions").select("status").eq("membership_id", membership!.id).limit(1);
    return error ? null : ((data?.[0]?.status as string | undefined) ?? null);
  })() : null;
  return {
    row,
    evidence: {
      backendNote, membership, terms, cancel, period, billingReason: inv?.billing_reason ?? null,
      periodMatches, priorPaidCharges, refundsOnCharge, chats,
      customerName: who.name, customerEmail: who.email, subscriptionId: inv?.subscription_id ?? null, invoiceId: inv?.invoice_id ?? null, invoice: invoiceInfo,
      refunds, credits, claim, cancelRequests, afterClaim, renewalsAfterClaim, unpaidBefore, account, history, requestLog, memberBookings, membershipStatus, customerHistory, historyToDate, joinRequests,
    },
    matchFee: null,
  };
}

async function readRefunds(chargeId: string | null): Promise<{ at: string; cents: number }[] | null> {
  if (!chargeId) return null;
  const { data, error } = await makeServerClient().from("fin_txn").select("gross_cents, created_at_utc").eq("kind", "refund").eq("charge_id", chargeId);
  return error ? null : (data ?? []).map((r) => ({ at: r.created_at_utc as string, cents: Math.abs(Number(r.gross_cents) || 0) }));
}

async function readCredits(userId: number): Promise<CreditWrite[] | null> {
  // Clubhouse credit writes: PUT /admin/players/{id}/profile carrying creditAmount (docs/matchday-api-facts.md).
  const { data, error } = await makeServerClient().from("change_log").select("created_at, request_body, outcome, endpoint")
    .like("endpoint", `%/players/${userId}/profile%`).order("created_at", { ascending: false }).limit(50);
  if (error) return null;
  return (data ?? []).filter((r) => r.request_body && typeof r.request_body === "object" && "creditAmount" in (r.request_body as object))
    .map((r) => ({ at: r.created_at as string, cents: Number((r.request_body as { creditAmount?: unknown }).creditAmount) || null, outcome: r.outcome as string }));
}

/** The claimed cancel date staff saved (dispute_claims, migration 0285). Null when none, or before 0285. */
export async function readClaim(disputeId: string): Promise<CancelClaim | null> {
  const { data, error } = await makeServerClient().from("dispute_claims").select("claimed_cancel_date, channel, note, set_by, set_at").eq("dispute_id", disputeId).maybeSingle();
  if (error || !data) return null;
  let setBy: string | null = null;
  if (data.set_by) { const u = await makeServerClient().from("app_users").select("full_name, email").eq("id", data.set_by).maybeSingle(); setBy = (u.data?.full_name as string) || (u.data?.email as string) || null; }
  return { date: data.claimed_cancel_date as string, channel: data.channel as string, note: (data.note as string | null) ?? null, setBy, setAt: (data.set_at as string | null) ?? null };
}

const CANCEL_WORDS = /\b(cancel+(ed|ing|ation)?|unsubscribe|stop (my )?(membership|subscription)|end (my )?(membership|subscription))\b/i;
/** The player's own chat messages that mention cancelling (inbound only; WhatsApp and SMS). Never logged. */
async function readCancelMessages(userId: number): Promise<CancelRequest[] | null> {
  const sb = makeServerClient();
  const { data: th, error } = await sb.from("crm_threads").select("id, channel").eq("player_id", userId);
  if (error) return null;
  if (!th?.length) return [];
  const chan = new Map(th.map((t) => [t.id as string, String(t.channel ?? "")]));
  const { data, error: e2 } = await sb.from("crm_messages").select("thread_id, body, sent_at").in("thread_id", [...chan.keys()]).eq("direction", "inbound").order("sent_at").limit(2000);
  if (e2) return null;
  return (data ?? []).filter((m) => CANCEL_WORDS.test(String(m.body ?? ""))).map((m) => {
    const c = chan.get(m.thread_id as string);
    const body = String(m.body ?? "").replace(/\s+/g, " ").trim();
    return { at: m.sent_at as string, channel: (c === "whatsapp" ? "whatsapp" : c === "sms" ? "sms" : "chat") as CancelRequest["channel"], what: `wrote "${body.length > 140 ? body.slice(0, 137) + "..." : body}"` };
  });
}

/** Membership charges (no metadata.matchId) after the claimed day and before the disputed charge: ONE Stripe read,
 *  charges.list by customer and creation window. Null when it could not be read. */
async function readRenewalsAfter(row: DisputeRow, ymd: string): Promise<{ at: string; cents: number; succeeded: boolean; disputed: boolean; refundedCents: number }[] | null> {
  if (!row.customerId || !row.chargedAt) return null;
  const [y, m, d] = ymd.split("-").map(Number);
  const gt = Math.floor(Date.UTC(y, m - 1, d + 1, 6) / 1000); // end of the claimed day, Central
  const lt = Math.floor(new Date(row.chargedAt).getTime() / 1000);
  if (gt >= lt) return [];
  try {
    const list = await getStripe().charges.list({ customer: row.customerId, created: { gt, lt }, limit: 50 }, { maxNetworkRetries: 0 });
    return list.data.filter((c) => !c.metadata?.matchId && c.id !== row.chargeId).map((c) => ({
      at: new Date(c.created * 1000).toISOString(), cents: c.amount, succeeded: c.status === "succeeded" && c.paid,
      disputed: !!c.disputed, refundedCents: c.amount_refunded ?? 0,
    })).sort((a, b) => a.at.localeCompare(b.at));
  } catch { return null; }
}

/** Spots held on matches that started after the claimed date (Central midnight), and bookings made after it. */
async function readAfterClaim(userId: number, ymd: string): Promise<{ matches: PeriodMatch[]; bookedAfter: number } | null> {
  const [y, m, d] = ymd.split("-").map(Number);
  // The day after the claimed date, at Central midnight: 06:00 UTC covers CST; CDT dates are an hour early, which only widens the window by an hour.
  const from = new Date(Date.UTC(y, m - 1, d + 1, 6)).toISOString();
  const matches = await readPeriodMatches(userId, { start: from, end: new Date(Date.now() + 86_400_000).toISOString() });
  const { count, error } = await makeServerClient().from("mdapi_match_players").select("api_id", { count: "exact", head: true })
    .eq("user_id", userId).gte("created_at", from).is("deleted_at", null);
  if (matches === null) return null;
  return { matches: matches.filter((x) => new Date(x.startUtc).getTime() <= Date.now()), bookedAfter: error ? 0 : count ?? 0 };
}

async function nameAndEmail(userId: number): Promise<{ name: string | null; email: string | null }> {
  const { data } = await makeServerClient().from("mdapi_users").select("first_name, last_name, email").eq("id", userId).limit(1);
  const n = data?.[0];
  return { name: n ? [n.first_name, n.last_name].filter(Boolean).join(" ") || null : null, email: (n?.email as string | null) ?? null };
}

async function readChats(userId: number): Promise<ChatSummary[] | null> {
  const { data, error } = await makeServerClient().from("crm_threads").select("channel, created_at, last_message_at").eq("player_id", userId);
  return error ? null : (data ?? []).map((t) => ({ channel: (t.channel as string | null) ?? null, createdAt: t.created_at as string, lastMessageAt: (t.last_message_at as string | null) ?? null }));
}

/**
 * A match fee: the roster rows the disputed charge paid for. First by the charge's payment intent on the
 * roster mirror (mdapi_match_players.payment_intent_id), else the player's row on the charge's metadata
 * matchId. WAITING rows are kept here (unlike the usage count) only when nothing settled exists, because a
 * disputed charge did settle; they are labelled with their status, never relabelled.
 */
async function readMatchFee(row: DisputeRow): Promise<MatchFeeEvidence> {
  const sb = makeServerClient();
  const userId = row.member!.userId;
  const cols = "api_id, match_api_id, user_id, paid_status, user_type, user_status, is_absent, team, player_number, amount, total_amount, credit_amount, is_cancelled, canceled_at, created_at, promocode_id, deleted_at";
  let via: MatchFeeEvidence["via"] = null;
  let mp: Record<string, unknown>[] | null = [];
  if (row.paymentIntentId) {
    const { data, error } = await sb.from("mdapi_match_players").select(cols).eq("payment_intent_id", row.paymentIntentId).eq("user_id", userId).is("deleted_at", null).limit(20);
    if (error) mp = null; else if (data?.length) { mp = data; via = "payment_intent"; }
  }
  if (mp && !mp.length && row.chargeMatchId) {
    const { data, error } = await sb.from("mdapi_match_players").select(cols).eq("match_api_id", row.chargeMatchId).eq("user_id", userId).is("deleted_at", null).limit(20);
    if (error) mp = null; else if (data?.length) { mp = data; via = "charge_metadata"; }
  }
  let bookings: FeeBooking[] | null = null;
  if (mp) {
    const settled = mp.filter((r) => r.paid_status !== "WAITING");
    const use = settled.length ? settled : mp;
    const ids = [...new Set(use.map((r) => Number(r.match_api_id)))];
    const matches = new Map<number, Record<string, unknown>>();
    if (ids.length) {
      const { data } = await sb.from("mdapi_matches").select(`api_id, start_date_utc, field_title, city_name, is_cancelled, registration_price, ${NORMAL_PRICE_SELECT}`).in("api_id", ids);
      for (const m of data ?? []) matches.set(Number(m.api_id), m);
    }
    const num = (v: unknown) => (v == null ? null : Number(v));
    /* THE GUESTS, by match and player: their rows carry no payment intent, so the rows found above never include
     * them (disputesModel.ts bookedSpots). A failed read leaves the spot count out of the evidence. */
    const gr = ids.length ? await sb.from("mdapi_match_players").select("api_id, match_api_id, user_id, user_type, paid_status, created_at")
      .in("match_api_id", ids).eq("user_id", userId).is("deleted_at", null).limit(200) : null;
    if (gr?.error) console.warn(`[disputes] guests not read, spot count left out: ${gr.error.message}`);
    const playerRows = gr && !gr.error ? (gr.data ?? []) : null;
    bookings = use.map((r) => {
      const m = matches.get(Number(r.match_api_id));
      const spots = bookedSpots(r, playerRows);
      return {
        rowId: Number(r.api_id), matchId: Number(r.match_api_id), startUtc: (m?.start_date_utc as string | null) ?? null,
        field: (m?.field_title as string | null) ?? null, city: (m?.city_name as string | null) ?? null, matchCancelled: m?.is_cancelled === true,
        bookedAt: (r.created_at as string | null) ?? null, paidStatus: (r.paid_status as string | null) ?? null, userType: (r.user_type as string | null) ?? null,
        amountCents: num(r.amount), totalCents: num(r.total_amount), creditCents: num(r.credit_amount), 
        spots, pricePerSpotCents: pricePerSpotCents(num(r.amount), spots, [num(m?.registration_price), num(m?.normal_price)]),
        userStatus: (r.user_status as string | null) ?? null, isAbsent: (r.is_absent as boolean | null) ?? null,
        team: num(r.team), playerNumber: num(r.player_number), isCancelled: r.is_cancelled === true,
        canceledAt: (r.canceled_at as string | null) ?? null, promocodeId: num(r.promocode_id),
      };
    }).sort((a, b) => (a.startUtc ?? "").localeCompare(b.startUtc ?? ""));
  }
  const [refundsOnCharge, credits, chats, who] = await Promise.all([
    row.chargeId ? (async () => {
      const { data, error } = await sb.from("fin_txn").select("gross_cents").eq("kind", "refund").eq("charge_id", row.chargeId!);
      return error ? null : (data ?? []).reduce((s, r) => s + Math.abs(Number(r.gross_cents) || 0), 0);
    })() : Promise.resolve(null),
    (async (): Promise<CreditWrite[] | null> => {
      // Clubhouse credit writes: PUT /admin/players/{id}/profile carrying creditAmount (docs/matchday-api-facts.md).
      const { data, error } = await sb.from("change_log").select("created_at, request_body, outcome, endpoint")
        .like("endpoint", `%/players/${userId}/profile%`).order("created_at", { ascending: false }).limit(50);
      if (error) return null;
      return (data ?? []).filter((r) => r.request_body && typeof r.request_body === "object" && "creditAmount" in (r.request_body as object))
        .map((r) => ({ at: r.created_at as string, cents: Number((r.request_body as { creditAmount?: unknown }).creditAmount) || null, outcome: r.outcome as string }));
    })(),
    readChats(userId),
    nameAndEmail(userId),
  ]);
  const [refunds, claim] = await Promise.all([readRefunds(row.chargeId), readClaim(row.id)]);
  return { via, bookings, refundsOnCharge, credits, chats, customerName: who.name, customerEmail: who.email, refunds, claim };
}

/** Bookings that held a spot (not cancelled, not an unsettled WAITING checkout) in the charged period. */
async function readPeriodMatches(userId: number, period: { start: string; end: string }): Promise<PeriodMatch[] | null> {
  const sb = makeServerClient();
  const { data: mp, error } = await sb.from("mdapi_match_players")
    .select("match_api_id, paid_status, user_status, is_cancelled, is_absent, deleted_at, created_at")
    .eq("user_id", userId).eq("is_cancelled", false).is("deleted_at", null).neq("paid_status", "WAITING").limit(2000);
  if (error) return null;
  const byMatch = new Map<number, { user_status: string | null; is_absent: boolean | null; bookedAt: string | null; paid: string | null }>();
  // A player can hold two rows on one match (a second spot); keep the check-in if any row has it.
  const rank = (st: string | null) => (st === "ON_TIME" || st === "LATE" ? 2 : st === "NO_SHOW" ? 1 : 0);
  for (const r of mp ?? []) {
    const k = Number(r.match_api_id), cur = byMatch.get(k), st = (r.user_status as string | null) ?? null;
    // bookedAt: the earliest booking on the match (a second spot booked later does not move it).
    const at = (r.created_at as string | null) ?? null;
    const bookedAt = cur?.bookedAt && (!at || cur.bookedAt < at) ? cur.bookedAt : at;
    if (!cur || rank(st) > rank(cur.user_status)) byMatch.set(k, { user_status: st, is_absent: (r.is_absent as boolean | null) ?? null, bookedAt, paid: (r.paid_status as string | null) ?? null });
    else cur.bookedAt = bookedAt;
  }
  if (!byMatch.size) return [];
  const { data: ms, error: e2 } = await sb.from("mdapi_matches")
    .select("api_id, start_date_utc, field_title, city_name, is_cancelled")
    // Only matches that have started: a match later tonight is not use of the membership yet (Ryan, 2026-12-16).
    .in("api_id", [...byMatch.keys()]).gte("start_date_utc", period.start).lt("start_date_utc", period.end).lte("start_date_utc", new Date().toISOString()).eq("is_cancelled", false);
  if (e2) return null;
  return (ms ?? [])
    .map((m) => {
      const p = byMatch.get(Number(m.api_id))!;
      const status = p.user_status;
      return { startUtc: m.start_date_utc as string, field: (m.field_title as string | null) ?? null, city: (m.city_name as string | null) ?? null,
        checkedIn: status === "ON_TIME" || status === "LATE", status, bookedAt: p.bookedAt, paidStatus: p.paid };
    })
    .sort((a, b) => a.startUtc.localeCompare(b.startUtc));
}

/** The player behind a customer's match charges: metadata.userMatchId → the roster row's user. One Stripe list. */
async function memberFromCharges(customerId: string): Promise<number | null> {
  try {
    const res = await getStripe().charges.list({ customer: customerId, limit: 100 }, { maxNetworkRetries: 0 });
    const ids = [...new Set(res.data.map((c) => Number(c.metadata?.userMatchId)).filter((n) => Number.isInteger(n) && n > 0))];
    if (!ids.length) return null;
    const { data, error } = await makeServerClient().from("mdapi_match_players").select("user_id").in("api_id", ids.slice(0, 200));
    if (error) return null;
    const users = [...new Set((data ?? []).map((r) => Number(r.user_id)).filter((n) => Number.isFinite(n)))];
    return users.length === 1 ? users[0] : null; // two players on one customer: do not pick one
  } catch { return null; }
}

const phoneSpellings = (p: string | null | undefined): string[] => {
  const d = (p ?? "").replace(/\D/g, "");
  if (d.length < 10) return [];
  const national = d.length === 11 && d.startsWith("1") ? d.slice(1) : d.length === 10 ? d : null;
  return [...new Set([`+${d}`, d, ...(national ? [national, `+1${national}`, `1${national}`] : [])])];
};

/**
 * A deleted account behind a dispute (Ryan, 2026-12-16): the deleted_users record (one backend read, this dispute
 * only), the Stripe customer, and any other account the same person holds: the disputed card's fingerprint across
 * every Stripe charge (one search), and the original email and phone against our player mirror. Read only.
 */
async function readAccountTrace(row: DisputeRow, userId: number, period: { start: string; end: string } | null): Promise<AccountTrace> {
  const sb = makeServerClient();
  const stripe = getStripe();
  const notes: string[] = [];
  let deletedAt: string | null = null;
  let last: { name: string | null; email: string | null; phone: string | null } | null = null;
  try {
    type Del = { userId: number; email: string | null; phone: string | null; firstName: string | null; lastName: string | null; createdAt: string };
    const res = await getMatchdayApiClient().get<{ data?: Del[] }>("/admin/players/deleted", { id: userId, limit: 5 }, { maxRetries: 0 });
    const d = (res.data ?? []).filter((x) => Number(x.userId) === userId).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
    if (d) {
      deletedAt = new Date(d.createdAt).toISOString();
      last = { name: [d.firstName, d.lastName].filter(Boolean).join(" ").trim() || null, email: d.email ?? null, phone: d.phone ?? null };
    } else notes.push("MatchDay holds no deleted-account record for this player.");
  } catch (e) {
    const status = e instanceof MatchdayApiError ? e.status : null;
    notes.push(`The deleted-account record could not be read${status ? ` (HTTP ${status})` : ""}.`);
  }
  let who: { name: string | null; email: string | null; phone: string | null } | null = null;
  if (row.customerId) {
    try {
      const c = await stripe.customers.retrieve(row.customerId, {}, { maxNetworkRetries: 0 });
      if (!("deleted" in c && c.deleted)) who = { name: c.name ?? null, email: c.email ?? null, phone: c.phone ?? null };
    } catch { notes.push("The Stripe customer could not be read."); }
  }

  const found = new Map<number, Set<"card" | "email" | "phone">>();
  const add = (id: unknown, via: "card" | "email" | "phone") => {
    const n = Number(id);
    if (!Number.isFinite(n) || n === userId) return;
    if (!found.has(n)) found.set(n, new Set());
    found.get(n)!.add(via);
  };
  let cardSearch = "not run";
  if (row.chargeId) {
    try {
      const ch = await stripe.charges.retrieve(row.chargeId, {}, { maxNetworkRetries: 0 });
      const fp = ch.payment_method_details?.card?.fingerprint ?? null;
      if (!fp || !/^[A-Za-z0-9]+$/.test(fp)) cardSearch = "the disputed charge carries no card fingerprint";
      else {
        const res = await stripe.charges.search({ query: `payment_method_details.card.fingerprint:"${fp}"`, limit: 100 }, { maxNetworkRetries: 0 });
        const idOf = (x: string | { id: string } | null) => (x == null ? null : typeof x === "string" ? x : x.id);
        const others = res.data.filter((x) => idOf(x.customer as string | null) !== row.customerId);
        cardSearch = `${res.data.length}${res.has_more ? "+" : ""} charges on this card, ${others.length} of them on another Stripe customer`;
        const custs = [...new Set(others.map((x) => idOf(x.customer as string | null)).filter((x): x is string => !!x))];
        if (custs.length) {
          const { data } = await sb.from("stripe_customers").select("md_user_id").in("customer_id", custs);
          for (const r of data ?? []) add(r.md_user_id, "card");
        }
        const ums = [...new Set(others.map((x) => Number(x.metadata?.userMatchId)).filter((n) => Number.isInteger(n) && n > 0))];
        if (ums.length) {
          const { data } = await sb.from("mdapi_match_players").select("user_id").in("api_id", ums.slice(0, 200));
          for (const r of data ?? []) add(r.user_id, "card");
        }
      }
    } catch { cardSearch = "the card search could not be run"; }
  }
  const emails = [...new Set([last?.email, who?.email].filter((x): x is string => !!x && !isDeletedEmail(x)).map((x) => x.trim().toLowerCase()))];
  for (const e of emails) {
    const [{ data: u }, { data: c }] = await Promise.all([
      sb.from("mdapi_users").select("id").ilike("email", e).limit(10),
      sb.from("stripe_customers").select("md_user_id").ilike("email", e).limit(10),
    ]);
    for (const r of u ?? []) add(r.id, "email");
    for (const r of c ?? []) add(r.md_user_id, "email");
  }
  const phones = [...new Set([last?.phone, who?.phone].flatMap(phoneSpellings))];
  if (phones.length) {
    const { data } = await sb.from("mdapi_users").select("id").in("phone_number", phones).limit(10);
    for (const r of data ?? []) add(r.id, "phone");
  }

  const ids = [...found.keys()].slice(0, 6);
  const linked: LinkedAccount[] = [];
  if (ids.length) {
    const { data: us } = await sb.from("mdapi_users").select("id, first_name, last_name, created_at, email").in("id", ids);
    const U = new Map((us ?? []).map((r) => [Number(r.id), r]));
    for (const id of ids) {
      const u = U.get(id);
      const [periodMatches, bk] = await Promise.all([
        period ? readPeriodMatches(id, period) : Promise.resolve(null),
        sb.from("mdapi_match_players").select("created_at", { count: "exact" }).eq("user_id", id).eq("is_cancelled", false)
          .is("deleted_at", null).neq("paid_status", "WAITING").order("created_at", { ascending: false }).limit(1),
      ]);
      linked.push({
        userId: id, name: u ? [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || null : null,
        createdAt: (u?.created_at as string | null) ?? null, deleted: isDeletedEmail(u?.email as string | null),
        via: [...found.get(id)!], periodMatches,
        bookingsTotal: bk.error ? null : bk.count ?? 0, lastBookedAt: (bk.data?.[0]?.created_at as string | null) ?? null,
      });
    }
  }
  return { deleted: last || deletedAt || who ? { deletedAt, last, stripe: who, notes } : null, linked, cardSearch };
}

/** Every membership the player held before the charge, and the membership spots (FREE) they checked in at. */
/**
 * For "I did not authorize this" (Ryan, 2026-12-17): our account's age, the Stripe customer's age, the charges on the
 * customer before the disputed one (same card by fingerprint), and Stripe's CE 3.0 eligibility. Four Stripe reads,
 * this dispute only, no retries; a failed read leaves the rest null and says so.
 */
async function readCustomerHistory(row: DisputeRow, userId: number, otherAccounts = false): Promise<CustomerHistory> {
  const sb = makeServerClient();
  const { data: u } = await sb.from("mdapi_users").select("created_at").eq("id", userId).limit(1);
  const out: CustomerHistory = { accountCreatedAt: (u?.[0]?.created_at as string | undefined) ?? null, stripeCustomerSince: null, card: null,
    priorCharges: null, priorChargesTruncated: false, laterCharges: null, laterChargesTruncated: false, ce3: null, readError: null };
  const stripe = getStripe();
  const opt = { maxNetworkRetries: 0 };
  try {
    const d = await stripe.disputes.retrieve(row.id, {}, opt);
    const ce = (d.evidence_details as unknown as { enhanced_eligibility?: { visa_compelling_evidence_3?: { status?: string; required_actions?: string[] } } })?.enhanced_eligibility?.visa_compelling_evidence_3;
    out.ce3 = ce ? { status: ce.status ?? null, requiredActions: ce.required_actions ?? [] } : null;
    let fp: string | null = null;
    if (row.chargeId) {
      const ch = await stripe.charges.retrieve(row.chargeId, {}, opt);
      const c = ch.payment_method_details?.card;
      fp = c?.fingerprint ?? null;
      out.card = c ? { brand: c.brand ?? null, last4: c.last4 ?? null } : null;
    }
    if (row.customerId) {
      const cu = await stripe.customers.retrieve(row.customerId, {}, opt);
      if (!("deleted" in cu && cu.deleted)) out.stripeCustomerSince = new Date(cu.created * 1000).toISOString();
      const before = row.chargedAt ? Math.floor(new Date(row.chargedAt).getTime() / 1000) : undefined;
      const list = await stripe.charges.list({ customer: row.customerId, limit: 100, ...(before ? { created: { lt: before } } : {}) }, opt);
      out.priorChargesTruncated = list.has_more;
      out.priorCharges = list.data.filter((c) => c.id !== row.chargeId && c.status === "succeeded" && c.paid).map((c): PriorCharge => {
        const card = c.payment_method_details?.card;
        return { id: c.id, at: new Date(c.created * 1000).toISOString(), cents: c.amount, refundedCents: c.amount_refunded ?? 0, last4: card?.last4 ?? null,
          sameCard: fp && card?.fingerprint ? card.fingerprint === fp : null, disputed: !!c.disputed,
          matchId: c.metadata?.matchId ? Number(c.metadata.matchId) || null : null,
          kind: c.metadata?.matchId || c.metadata?.userMatchId ? "match" : "membership" };
      }).sort((a, b) => a.at.localeCompare(b.at));
      // Every attempt on the customer after the disputed charge, declined ones included (Ryan, 2026-12-17, Nelson
      // Reyes): did they keep paying us with the same card after calling it unauthorized?
      if (before) {
        const later = await stripe.charges.list({ customer: row.customerId, limit: 100, created: { gt: before } }, opt);
        out.laterChargesTruncated = later.has_more;
        out.laterCharges = later.data.filter((c) => c.id !== row.chargeId).map((c): LaterCharge => {
          const card = c.payment_method_details?.card;
          const ok = c.status === "succeeded" && c.paid;
          return { id: c.id, at: new Date(c.created * 1000).toISOString(), cents: c.amount, ok, code: ok ? null : (c.outcome?.reason ?? c.failure_code ?? null),
            last4: card?.last4 ?? null, brand: card?.brand ?? null, sameCard: fp && card?.fingerprint ? card.fingerprint === fp : null, disputed: !!c.disputed,
            refundedCents: c.amount_refunded ?? 0, matchId: c.metadata?.matchId ? Number(c.metadata.matchId) || null : null,
            ruleId: c.outcome?.rule ? (typeof c.outcome.rule === "string" ? c.outcome.rule : c.outcome.rule.id) : null,
            kind: c.metadata?.matchId || c.metadata?.userMatchId ? "match" : "membership" };
        }).sort((a, b) => a.at.localeCompare(b.at));
      }
      // Other Stripe customers paying with the same card (one search by fingerprint, no retries): who, and which of
      // their charges are disputed.
      if (otherAccounts && fp && /^[A-Za-z0-9]+$/.test(fp)) {
        const res = await stripe.charges.search({ query: `payment_method_details.card.fingerprint:"${fp}"`, limit: 100 }, opt);
        const by = new Map<string, OtherAccount>();
        for (const c of res.data) {
          const cus = typeof c.customer === "string" ? c.customer : c.customer?.id ?? null;
          if (!cus || cus === row.customerId) continue;
          const o = by.get(cus) ?? { customerId: cus, userId: null, paid: 0, disputed: [], sharedPlayed: null };
          if (!o.userId && c.metadata?.userId) o.userId = Number(c.metadata.userId) || null;
          if (c.status === "succeeded" && c.paid) o.paid++;
          if (c.disputed) o.disputed.push({ at: new Date(c.created * 1000).toISOString(), cents: c.amount });
          by.set(cus, o);
        }
        out.otherAccounts = [...by.values()];
      }
      // When each other disputed charge's dispute was opened: one read per disputed charge, no retries.
      for (const c of [...(out.priorCharges ?? []), ...(out.laterCharges ?? [])].filter((x) => x.disputed)) {
        const ds = await stripe.disputes.list({ charge: c.id, limit: 1 }, opt);
        c.disputeOpenedAt = ds.data[0] ? new Date(ds.data[0].created * 1000).toISOString() : null;
      }
    }
  } catch (e) {
    out.readError = `Stripe could not be read for the customer's history${e instanceof Error && "statusCode" in e ? ` (HTTP ${(e as { statusCode?: number }).statusCode})` : ""}.`;
  }
  return out;
}
const isFraudReason = (r: string) => r === "fraudulent" || r === "unrecognized";

/** Matches both players were marked present at (same match), for each other account on the same card. */
async function readSharedPlay(userId: number, others: OtherAccount[]): Promise<void> {
  const sb = makeServerClient();
  const present = async (u: number) => {
    const { data, error } = await sb.from("mdapi_match_players").select("match_api_id").eq("user_id", u).is("deleted_at", null)
      .eq("is_cancelled", false).in("user_status", ["ON_TIME", "LATE"]).limit(2000);
    return error ? null : new Set((data ?? []).map((r) => Number(r.match_api_id)));
  };
  const mine = await present(userId);
  for (const o of others) {
    if (!o.userId || !mine) continue;
    const theirs = await present(o.userId);
    o.sharedPlayed = theirs ? [...theirs].filter((m) => mine.has(m)).length : null;
  }
}

/** Every roster row on their account (not deleted), with its match, oldest booking first. WAITING = a checkout that
 *  never settled (a declined card leaves one). For "I did not authorize this" on a match fee. */
async function readAccountBookings(userId: number): Promise<AccountBooking[] | null> {
  const sb = makeServerClient();
  const { data, error } = await sb.from("mdapi_match_players")
    .select("api_id, match_api_id, created_at, paid_status, user_type, user_status, is_cancelled, team, player_number, payment_intent_id")
    .eq("user_id", userId).is("deleted_at", null).order("created_at").limit(500);
  if (error) return null;
  const ids = [...new Set((data ?? []).map((r) => Number(r.match_api_id)))];
  const ms = new Map<number, Record<string, unknown>>();
  if (ids.length) {
    const { data: m, error: e2 } = await sb.from("mdapi_matches").select("api_id, start_date_utc, field_title, city_name, is_cancelled").in("api_id", ids);
    if (e2) return null;
    for (const x of m ?? []) ms.set(Number(x.api_id), x);
  }
  return (data ?? []).map((r) => {
    const m = ms.get(Number(r.match_api_id));
    return { rowId: Number(r.api_id), matchId: Number(r.match_api_id), startUtc: (m?.start_date_utc as string | null) ?? null,
      field: (m?.field_title as string | null) ?? null, city: (m?.city_name as string | null) ?? null, matchCancelled: m?.is_cancelled === true,
      bookedAt: r.created_at as string, paidStatus: (r.paid_status as string | null) ?? null, userType: (r.user_type as string | null) ?? null,
      userStatus: (r.user_status as string | null) ?? null, isCancelled: r.is_cancelled === true,
      team: r.team == null ? null : Number(r.team), playerNumber: r.player_number == null ? null : Number(r.player_number),
      paymentIntentId: (r.payment_intent_id as string | null) ?? null };
  });
}

/** Their "join a match" requests in our request log (from 2026-11-06, kept 90 days), with the IP each came from. */
async function readJoinRequests(userId: number): Promise<JoinRequests | null> {
  const sb = makeServerClient();
  const [j, first] = await Promise.all([
    sb.from("app_request_log").select("ts, route, status, ip").eq("env", "production").eq("user_id", userId).eq("method", "POST")
      .like("route", "%/matches/join").order("ts").limit(500),
    sb.from("app_request_log").select("ts").eq("env", "production").eq("user_id", userId).order("ts").limit(1),
  ]);
  if (j.error || first.error) return null;
  return { logFrom: (first.data?.[0]?.ts as string | undefined) ?? null,
    joins: (j.data ?? []).map((r) => ({ at: r.ts as string, ip: (r.ip as string | null) ?? null, status: Number(r.status) })) };
}

/** Membership requests in our request log (Ryan, 2026-12-17): what the app asked about the membership, and any cancel. */
const MEMBERSHIP_ROUTES: Record<string, string> = {
  "POST /subscriptions": "Started a membership",
  "DELETE /subscriptions/:userSubscriptionId": "Cancelled the membership",
  "PATCH /subscriptions/:userSubscriptionId/payment-methods": "Changed the membership card",
};
async function readRequestLog(userId: number): Promise<RequestLogSummary | null> {
  const sb = makeServerClient();
  const [all, first, last] = await Promise.all([
    sb.from("app_request_log").select("ts, method, route, status").eq("env", "production").eq("user_id", userId).ilike("route", "%subscriptions%").order("ts").limit(500),
    sb.from("app_request_log").select("ts").eq("env", "production").eq("user_id", userId).order("ts").limit(1),
    sb.from("app_request_log").select("ts", { count: "exact" }).eq("env", "production").eq("user_id", userId).order("ts", { ascending: false }).limit(1),
  ]);
  if (all.error || first.error || last.error) return null;
  const membership = (all.data ?? []).map((r) => ({ key: `${r.method} ${r.route}`, at: r.ts as string, status: Number(r.status) }))
    .filter((r) => MEMBERSHIP_ROUTES[r.key]).map((r) => ({ at: r.at, what: MEMBERSHIP_ROUTES[r.key], ok: r.status < 400, status: r.status, key: r.key }));
  return {
    from: (first.data?.[0]?.ts as string | undefined) ?? null, to: (last.data?.[0]?.ts as string | undefined) ?? null, total: last.count ?? 0,
    membership: membership.map(({ at, what, ok, status }) => ({ at, what, ok, status })),
    cancels: membership.filter((m) => m.key.startsWith("DELETE /subscriptions")).length,
  };
}

/** Membership spots held from joining to the charge: FREE rows not left, not deleted, on matches that went ahead. */
async function readMemberBookings(userId: number, joinedAt: string, chargedAt: string): Promise<MemberBooking[] | null> {
  const sb = makeServerClient();
  const { data, error } = await sb.from("mdapi_match_players").select("match_api_id, created_at, user_status")
    .eq("user_id", userId).eq("paid_status", "FREE").eq("is_cancelled", false).is("deleted_at", null).gte("created_at", joinedAt).limit(500);
  if (error) return null;
  const ids = [...new Set((data ?? []).map((r) => Number(r.match_api_id)))];
  if (!ids.length) return [];
  const { data: ms, error: e2 } = await sb.from("mdapi_matches").select("api_id, start_date_utc, field_title, city_name").in("api_id", ids)
    .eq("is_cancelled", false).lt("start_date_utc", chargedAt);
  if (e2) return null;
  const byId = new Map((ms ?? []).map((m) => [Number(m.api_id), m]));
  return (data ?? []).filter((r) => byId.has(Number(r.match_api_id))).map((r) => {
    const m = byId.get(Number(r.match_api_id))!;
    return { startUtc: m.start_date_utc as string, field: (m.field_title as string | null) ?? null, city: (m.city_name as string | null) ?? null,
      bookedAt: r.created_at as string, userStatus: (r.user_status as string | null) ?? null };
  }).sort((a, b) => a.startUtc.localeCompare(b.startUtc));
}

async function readHistory(userId: number, chargedAt: string): Promise<MembershipHistory | null> {
  const sb = makeServerClient();
  const [{ data: subs, error: e1 }, { data: mp, error: e2 }] = await Promise.all([
    sb.from("mdapi_subscriptions").select("membership_id, activation_date, canceled_at").eq("user_id", userId).lt("activation_date", chargedAt),
    sb.from("mdapi_match_players").select("match_api_id, user_status, created_at").eq("user_id", userId).eq("paid_status", "FREE")
      .eq("is_cancelled", false).is("deleted_at", null).in("user_status", ["ON_TIME", "LATE"]).limit(2000),
  ]);
  if (e1 || e2) return null;
  const ids = [...new Set((mp ?? []).map((r) => Number(r.match_api_id)))];
  let starts: string[] = [];
  let lastM: { start_date_utc: unknown; field_title: unknown; city_name: unknown } | null = null;
  let rows: { api_id: unknown; start_date_utc: unknown; field_title: unknown; city_name: unknown }[] = [];
  if (ids.length) {
    const { data, error } = await sb.from("mdapi_matches").select("api_id, start_date_utc, field_title, city_name").in("api_id", ids).eq("is_cancelled", false).lt("start_date_utc", chargedAt);
    if (error) return null;
    rows = data ?? [];
    lastM = [...rows].sort((a, b) => String(b.start_date_utc).localeCompare(String(a.start_date_utc)))[0] ?? null;
    starts = rows.map((m) => m.start_date_utc as string).sort();
  }
  const ms = (subs ?? []).filter((s) => s.activation_date)
    .map((s) => ({ id: Number(s.membership_id), joinedAt: s.activation_date as string, canceledAt: (s.canceled_at as string | null) ?? null }))
    .sort((a, b) => a.joinedAt.localeCompare(b.joinedAt));
  // Each match belongs to the membership that was the latest one joined when the spot was booked.
  const bookedAt = new Map<number, string>();
  for (const r of mp ?? []) { const k = Number(r.match_api_id), at = String(r.created_at ?? ""); if (!bookedAt.has(k) || at < bookedAt.get(k)!) bookedAt.set(k, at); }
  const matches = rows.map((m) => {
    const b = bookedAt.get(Number(m.api_id)) ?? String(m.start_date_utc);
    const owner = [...ms].reverse().find((x) => x.joinedAt <= b) ?? null;
    return { startUtc: m.start_date_utc as string, field: (m.field_title as string | null) ?? null, city: (m.city_name as string | null) ?? null, membershipId: owner?.id ?? null };
  }).sort((a, b) => a.startUtc.localeCompare(b.startUtc));
  return { memberships: ms.length, firstJoinedAt: ms[0]?.joinedAt ?? null, matchesPlayed: starts.length, lastPlayedAt: starts[starts.length - 1] ?? null,
    lastField: (lastM?.field_title as string | null) ?? null, lastCity: (lastM?.city_name as string | null) ?? null, list: ms, matches };
}

/** A change_log row for a view or a copy: who and which dispute. Never the evidence, never an IP. */
export async function logDisputeEvent(kind: "VIEW" | "COPY" | "DOWNLOAD", disputeId: string, email: string): Promise<boolean> {
  const { error } = await makeServerClient().from("change_log").insert({
    save_id: crypto.randomUUID(), actor_name: email, actor_email: email, source: "Disputes", env: "production",
    match_id: null, match_name: null, method: kind, endpoint: `stripe:disputes/${disputeId}`,
    request_body: { disputeId, action: kind === "VIEW" ? "viewed dispute" : kind === "COPY" ? "copied evidence" : "downloaded packet" }, outcome: "landed",
    server_said: null, changes: [],
  });
  return !error;
}
