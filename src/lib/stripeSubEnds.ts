/* STRIPE END DATES FOR UNDATED CANCELLATIONS — THE PROBES (2026-10-14). READ ONLY, everywhere.
 *
 * 597 paying-plan mdapi_subscriptions rows are CANCELED with no canceled_at. Revenue per Player
 * counts each only in its activation month until a real end date exists (growthAnalytics
 * .paidMemberMonths). Stripe holds that date; the backfill that fetches it is approved but waits on
 * two things this file measures FIRST, on a small sample, before anything is built on them:
 *
 *   probe "matchday"  Does GET /admin/players/{id} → userSubscriptions[].id equal our membership_id,
 *                     and does it return a CANCELED row at all? membershipAdminModel.ts records
 *                     (staging + users.repository.ts) that the include is `status in [ACTIVE] AND
 *                     currentPeriodEnd >= now` — if that holds on production, the 597 are not there
 *                     and their stripeSubscriptionId cannot come from MatchDay.
 *   probe "stripe"    The fallback if they are not: find the subscription in Stripe by the
 *                     customer's email, matched on start date and plan amount.
 *
 * NOTHING HERE WRITES. Not to MatchDay, not to Stripe, not to Supabase, not to fin_sync_log (the
 * new source is not in its allowlist yet). Output carries ids, statuses and dates — never a name or
 * an email. MatchDay calls are sequential with a gap (under three a second); Stripe calls likewise.
 */
import { CITY_ACCOUNT_SELECT, isUsRow, type CityAccountRow } from "./cityAccount";
import type { SupabaseClient } from "@supabase/supabase-js";
import { selectAll } from "./supabasePagination";
import { isPaidMemberSubscription } from "./membershipStats";
import { apiGet } from "./matchdayStageApi";
import { getStripe } from "./stripePayments";

type SubRow = {
  membership_id: number; user_id: number; status: string | null; price: number | string | null;
  member_email: string | null; activation_date: string | null; canceled_at: string | null;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MD_GAP_MS = 1000;    // MatchDay: at most one call a second, and the first failure stops the probe (2026-10-21)
const STRIPE_GAP_MS = 250; // Stripe: ~4 a second, far under its read limit

/** The 597: paying plan, CANCELED, no canceled_at. */
export const isUndatedPaidCancel = (r: SubRow) =>
  r.status === "CANCELED" && !r.canceled_at && isPaidMemberSubscription(r);

/** A deterministic spread: n rows evenly across the list ordered by membership_id. */
export function spreadSample<T>(rows: T[], n: number): T[] {
  if (rows.length <= n) return rows;
  const step = rows.length / n;
  return Array.from({ length: n }, (_, i) => rows[Math.floor(i * step)]);
}

export async function loadSubs(sb: SupabaseClient): Promise<SubRow[]> {
  // US MEMBERSHIPS ONLY (lib/cityAccount), here and in every read below: these are looked up in US Stripe,
  // and one on another account would come back as "no such subscription", which is not true.
  const rows = await selectAll<SubRow & CityAccountRow>(() => sb.from("mdapi_subscriptions")
    .select(`membership_id,user_id,status,price,member_email,activation_date,canceled_at,city_identifier,${CITY_ACCOUNT_SELECT}`).order("membership_id"));
  return rows.filter(isUsRow);
}

/* ── PROBE 1: MatchDay ids ────────────────────────────────────────────────────────────────── */
export type MatchdayProbeRow = {
  group: "undated_cancel" | "control_active";
  membershipId: number; userId: number;
  userSubscriptionIds: number[];      // what /admin/players/{id} returned
  statusesReturned: string[];
  idMatches: boolean;                 // our membership_id is among userSubscriptions[].id
  stripeIdOnMatch: boolean | null;    // the matched entry carries a stripeSubscriptionId
  error: string | null;
};

export async function probeMatchday(sb: SupabaseClient, n: number) {
  const subs = await loadSubs(sb);
  const undated = subs.filter(isUndatedPaidCancel);
  /* THE POSITIVE CONTROL. ACTIVE paying rows ARE returned by the endpoint per the repository note,
   * so a "no match" on the undated sample means something only if the controls DO match. */
  const control = spreadSample(subs.filter((r) => r.status === "ACTIVE" && isPaidMemberSubscription(r)), 3);
  const sample = [
    ...spreadSample(undated, n).map((r) => ({ r, group: "undated_cancel" as const })),
    ...control.map((r) => ({ r, group: "control_active" as const })),
  ];
  const rows: MatchdayProbeRow[] = [];
  for (const { r, group } of sample) {
    const out: MatchdayProbeRow = { group, membershipId: r.membership_id, userId: r.user_id, userSubscriptionIds: [],
      statusesReturned: [], idMatches: false, stripeIdOnMatch: null, error: null };
    try {
      const p = await apiGet<Record<string, unknown>>("production", `/admin/players/${r.user_id}`);
      const us = Array.isArray(p.userSubscriptions) ? (p.userSubscriptions as Record<string, unknown>[]) : [];
      out.userSubscriptionIds = us.map((u) => Number(u.id)).filter(Number.isFinite);
      out.statusesReturned = [...new Set(us.map((u) => String(u.status ?? "")))];
      const hit = us.find((u) => Number(u.id) === r.membership_id);
      out.idMatches = !!hit;
      out.stripeIdOnMatch = hit ? typeof hit.stripeSubscriptionId === "string" && hit.stripeSubscriptionId.length > 0 : null;
    } catch (e) {
      out.error = e instanceof Error ? e.message.slice(0, 160) : "read failed";
      rows.push(out);
      break; // the first MatchDay failure ends the probe: no second request to a struggling server
    }
    rows.push(out);
    await sleep(MD_GAP_MS);
  }
  const by = (g: MatchdayProbeRow["group"]) => rows.filter((x) => x.group === g);
  return {
    probe: "matchday", undatedTotal: undated.length,
    summary: {
      undated: { sampled: by("undated_cancel").length, idMatches: by("undated_cancel").filter((x) => x.idMatches).length,
        returnedAnySubscription: by("undated_cancel").filter((x) => x.userSubscriptionIds.length > 0).length,
        errors: by("undated_cancel").filter((x) => x.error).length },
      control: { sampled: by("control_active").length, idMatches: by("control_active").filter((x) => x.idMatches).length,
        withStripeId: by("control_active").filter((x) => x.stripeIdOnMatch).length,
        errors: by("control_active").filter((x) => x.error).length },
    },
    rows,
  };
}

/* ── PROBE 2: Stripe by customer email (the fallback) ─────────────────────────────────────── */
export type StripeProbeRow = {
  membershipId: number; activation: string | null; planCents: number;
  customers: number;                  // Stripe customers holding that exact email
  subscriptions: number;              // every subscription across them, any status
  candidates: number;                 // start within 2 days of activation AND same plan amount
  candidateStatus: string | null; candidateCanceledAt: string | null; candidateEndedAt: string | null;
  error: string | null;
};

const iso = (s: number | null | undefined) => (typeof s === "number" ? new Date(s * 1000).toISOString() : null);

export async function probeStripe(sb: SupabaseClient, n: number) {
  const subs = await loadSubs(sb);
  const undated = subs.filter(isUndatedPaidCancel);
  const stripe = getStripe();
  const rows: StripeProbeRow[] = [];
  for (const r of spreadSample(undated, n)) {
    const planCents = Math.round(Number(r.price ?? 0) * 100);
    const out: StripeProbeRow = { membershipId: r.membership_id, activation: r.activation_date, planCents, customers: 0,
      subscriptions: 0, candidates: 0, candidateStatus: null, candidateCanceledAt: null, candidateEndedAt: null, error: null };
    try {
      const email = (r.member_email ?? "").trim();
      const cust = email ? await stripe.customers.list({ email, limit: 10 }) : { data: [] };
      out.customers = cust.data.length;
      const act = Date.parse(r.activation_date ?? "");
      const cands: { status: string; canceled_at: number | null; ended_at: number | null }[] = [];
      for (const c of cust.data) {
        await sleep(STRIPE_GAP_MS);
        const list = await stripe.subscriptions.list({ customer: c.id, status: "all", limit: 100 });
        out.subscriptions += list.data.length;
        for (const s of list.data) {
          const amt = s.items?.data?.[0]?.price?.unit_amount ?? null;
          const near = Number.isFinite(act) && Math.abs(s.start_date * 1000 - act) <= 2 * 86_400_000;
          if (near && amt === planCents) cands.push({ status: s.status, canceled_at: s.canceled_at ?? null, ended_at: s.ended_at ?? null });
        }
      }
      out.candidates = cands.length;
      if (cands.length === 1) {
        out.candidateStatus = cands[0].status;
        out.candidateCanceledAt = iso(cands[0].canceled_at);
        out.candidateEndedAt = iso(cands[0].ended_at);
      }
    } catch (e) {
      out.error = e instanceof Error ? e.message.slice(0, 160) : "read failed";
    }
    rows.push(out);
    await sleep(STRIPE_GAP_MS);
  }
  return {
    probe: "stripe", undatedTotal: undated.length,
    summary: {
      sampled: rows.length,
      noCustomer: rows.filter((x) => !x.error && x.customers === 0).length,
      uniqueCandidate: rows.filter((x) => x.candidates === 1).length,
      ambiguous: rows.filter((x) => x.candidates > 1).length,
      noCandidate: rows.filter((x) => !x.error && x.customers > 0 && x.candidates === 0).length,
      withEndedAt: rows.filter((x) => x.candidateEndedAt).length,
      withCanceledAt: rows.filter((x) => x.candidateCanceledAt).length,
      errors: rows.filter((x) => x.error).length,
    },
    rows,
  };
}

/* ── PROBE 3: the ACTIVE plans priced above $0 and under $15 (Ryan, 2026-10-21) ─────────────────
 * Before the paying-member floor drops to "above $0", Ryan asked whether each of these is actually
 * invoiced and paid every month. For each: the Stripe subscription (via MatchDay's
 * stripeSubscriptionId) and its last 24 invoices. Ids, statuses, dates and amounts only. */
export type LowPlanRow = {
  membershipId: number; city: string | null; activation: string | null; planCents: number;
  stripeStatus: string | null; unitAmount: number | null; interval: string | null; discount: string | null;
  invoices: { created: string | null; status: string | null; paid: number; due: number }[];
  lastPaid: string | null; lastPaidCents: number | null; error: string | null;
};

export async function probeLowPricePlans(sb: SupabaseClient) {
  const subs = await selectAll<SubRow & { city_identifier: string | null; city_account: string | null }>(() => sb.from("mdapi_subscriptions")
    .select(`membership_id,user_id,status,price,member_email,activation_date,canceled_at,city_identifier,${CITY_ACCOUNT_SELECT}`)
    .eq("status", "ACTIVE").gt("price", 0).lt("price", 15).order("membership_id"));
  const external = subs.filter((r) => isUsRow(r) && !/@matchday\.|@playmatchday\./i.test(r.member_email ?? ""));
  const stripe = getStripe();
  const rows: LowPlanRow[] = [];
  for (const r of external) {
    const out: LowPlanRow = { membershipId: r.membership_id, city: r.city_identifier, activation: r.activation_date?.slice(0, 10) ?? null,
      planCents: Math.round(Number(r.price) * 100), stripeStatus: null, unitAmount: null, interval: null, discount: null,
      invoices: [], lastPaid: null, lastPaidCents: null, error: null };
    let inMatchday = true;
    try {
      const p = await apiGet<Record<string, unknown>>("production", `/admin/players/${r.user_id}`);
      inMatchday = false;
      const us = Array.isArray(p.userSubscriptions) ? (p.userSubscriptions as Record<string, unknown>[]) : [];
      const hit = us.find((u) => Number(u.id) === r.membership_id) ?? us.find((u) => String(u.status) === "ACTIVE");
      const subId = typeof hit?.stripeSubscriptionId === "string" ? hit.stripeSubscriptionId : null;
      if (!subId) { out.error = "no stripeSubscriptionId on the MatchDay record"; rows.push(out); continue; }
      const s = await stripe.subscriptions.retrieve(subId);
      const item = s.items?.data?.[0];
      out.stripeStatus = s.status;
      out.unitAmount = item?.price?.unit_amount ?? null;
      out.interval = item?.price?.recurring?.interval ?? null;
      const d = (s as unknown as { discount?: { coupon?: { percent_off?: number | null; amount_off?: number | null } } | null }).discount;
      out.discount = d?.coupon ? (d.coupon.percent_off != null ? `${d.coupon.percent_off}% off` : `${d.coupon.amount_off} off`) : (s.discounts?.length ? "discount" : null);
      await sleep(STRIPE_GAP_MS);
      const inv = await stripe.invoices.list({ subscription: subId, limit: 24 });
      out.invoices = inv.data.map((x) => ({ created: iso(x.created)?.slice(0, 10) ?? null, status: x.status ?? null, paid: x.amount_paid, due: x.amount_due }));
      const paid = inv.data.find((x) => x.status === "paid" && x.amount_paid > 0);
      out.lastPaid = paid ? iso(paid.created)?.slice(0, 10) ?? null : null;
      out.lastPaidCents = paid ? paid.amount_paid : null;
    } catch (e) {
      out.error = e instanceof Error ? e.message.slice(0, 160) : "read failed";
      if (inMatchday) { rows.push(out); break; } // a MatchDay failure ends the probe; a Stripe one does not
    }
    rows.push(out);
    await sleep(MD_GAP_MS);
  }
  return { probe: "low_plans", total: rows.length, rows };
}

/* ═══ THE BACKFILL AND THE NIGHTLY ADDITION (0261, 2026-11-07) ═══════════════════════════════════
 *
 * WRITES mdapi_subscription_stripe_end, one row per CANCELED membership and (0272) per ACTIVE one
 * with a canceled_at: Stripe's status, canceled_at, ended_at, and its cancel schedule. Every Stripe call is a GET (subscriptions.retrieve).
 *
 * WHERE THE STRIPE ID COMES FROM. Not MatchDay (GET /admin/players/{id} returns no CANCELED row, probe
 * of 2026-10-14) and not an email match: our own stripe_member_invoices carries `subscription_id` on
 * every paid invoice, keyed by md_membership_id, which the invoice sync read from the subscription's
 * metadata.userSubscriptionId. Measured 2026-11-07: 2,604 of 2,619 CANCELED memberships have one, all
 * 621 undated paying cancellations among them; 3 have two subscription ids (the latest invoice's wins,
 * candidate_count says so). So match_method is "stripe_metadata".
 *
 * PACED, NO RETRIES, FIRST ERROR STOPS. One retrieve every STRIPE_GAP_MS on a client with
 * maxNetworkRetries 0. An answer that the subscription does not exist is a row (unmatched, said why);
 * any other failure ends the run with nothing written for that membership, and the next run resumes,
 * because a row that is not written is still a candidate.
 *
 * A membership with no invoice at all was never billed (Ryan, 2026-10-14): stored "unmatched",
 * lookup_error "no stripe subscription", with no Stripe call. */
import type Stripe from "stripe";

export type EndRow = {
  membership_id: number; user_id: number; stripe_subscription_id: string | null;
  match_method: "stripe_metadata" | "unmatched"; candidate_count: number;
  stripe_status: string | null; stripe_canceled_at: string | null; stripe_ended_at: string | null;
  stripe_start_date: string | null; stripe_trial_end: string | null; lookup_error: string | null;
  // 0272 (2026-11-13): Stripe's schedule for a CANCELLING membership — ACTIVE at MatchDay with a
  // canceled_at. Null on a row read before 0272, and on any subscription Stripe has not scheduled.
  stripe_cancel_at: string | null; stripe_cancel_at_period_end: boolean | null; stripe_current_period_end: string | null;
  fetched_at: string;
};
export type EndCandidate = { membership_id: number; user_id: number; subIds: string[] };
type ExistingEnd = { membership_id: number; stripe_status: string | null; fetched_at: string | null };
type SubIdInvoice = { md_membership_id: number; subscription_id: string | null; created_at_utc: string };

/** Stripe statuses after which nothing changes again. Anything else is re-read, at most daily. */
export const FINAL_STRIPE_STATUSES = new Set(["canceled", "incomplete_expired"]);
export const NO_SUBSCRIPTION = "no stripe subscription";
export const STRIPE_MISSING = "stripe: no such subscription";

/** PURE. Which memberships to ask Stripe about, oldest membership first:
 *  never asked; or asked, but Stripe's status was not final and the answer is a day old.
 *  A final answer, and a row with no subscription to ask about, are never asked again.
 *
 *  TWO KINDS (0272, Ryan 2026-11-13): every CANCELED membership, as since 0261; and every ACTIVE one
 *  that carries a canceled_at — a player who cancelled in the app, whose real end date only Stripe
 *  knows. Stripe's status for those is `active`, which is not final, so they are re-read daily until
 *  Stripe ends them. */
export const isEndCandidate = (s: { status: string | null; canceled_at?: string | null }): boolean =>
  s.status === "CANCELED" || (s.status === "ACTIVE" && !!s.canceled_at);
export function planSubEnds(
  subs: { membership_id: number; user_id: number; status: string | null; canceled_at?: string | null }[],
  invoices: SubIdInvoice[],
  existing: ExistingEnd[],
  now: Date,
): EndCandidate[] {
  const have = new Map(existing.map((e) => [Number(e.membership_id), e]));
  const byMembership = new Map<number, SubIdInvoice[]>();
  for (const v of invoices) {
    if (!v.subscription_id) continue;
    const k = Number(v.md_membership_id);
    (byMembership.get(k) ?? byMembership.set(k, []).get(k)!).push(v);
  }
  const out: EndCandidate[] = [];
  for (const s of [...subs].sort((a, b) => Number(a.membership_id) - Number(b.membership_id))) {
    if (!isEndCandidate(s)) continue;
    const e = have.get(Number(s.membership_id));
    if (e) {
      if (e.stripe_status == null || FINAL_STRIPE_STATUSES.has(e.stripe_status)) continue;
      const age = now.getTime() - (Date.parse(e.fetched_at ?? "") || 0);
      if (age < 86_400_000) continue;
    }
    const invs = [...(byMembership.get(Number(s.membership_id)) ?? [])].sort((a, b) => b.created_at_utc.localeCompare(a.created_at_utc));
    const subIds = [...new Set(invs.map((v) => v.subscription_id as string))];
    out.push({ membership_id: Number(s.membership_id), user_id: Number(s.user_id), subIds });
  }
  return out;
}

const isoOf = (s: number | null | undefined) => (typeof s === "number" ? new Date(s * 1000).toISOString() : null);

/** PURE. The row for one candidate from Stripe's answer (or the lack of one). */
export function endRowFrom(c: EndCandidate, sub: Stripe.Subscription | null, error: string | null, now: Date): EndRow {
  const base = {
    membership_id: c.membership_id, user_id: c.user_id, stripe_subscription_id: c.subIds[0] ?? null,
    candidate_count: c.subIds.length, fetched_at: now.toISOString(),
    stripe_status: null, stripe_canceled_at: null, stripe_ended_at: null, stripe_start_date: null, stripe_trial_end: null,
    stripe_cancel_at: null, stripe_cancel_at_period_end: null, stripe_current_period_end: null,
  };
  if (!c.subIds.length) return { ...base, match_method: "unmatched", lookup_error: NO_SUBSCRIPTION };
  if (!sub) return { ...base, match_method: "unmatched", lookup_error: error ?? STRIPE_MISSING };
  const meta = Number(String((sub.metadata ?? {}).userSubscriptionId ?? "").trim());
  const mismatch = Number.isSafeInteger(meta) && meta > 0 && meta !== c.membership_id;
  return {
    ...base,
    match_method: mismatch ? "unmatched" : "stripe_metadata",
    stripe_status: sub.status ?? null,
    stripe_canceled_at: isoOf(sub.canceled_at),
    stripe_ended_at: isoOf(sub.ended_at),
    stripe_start_date: isoOf(sub.start_date),
    stripe_trial_end: isoOf(sub.trial_end),
    stripe_cancel_at: isoOf(sub.cancel_at),
    stripe_cancel_at_period_end: typeof sub.cancel_at_period_end === "boolean" ? sub.cancel_at_period_end : null,
    // In this Stripe API version the period lives on the item (stripe v22 SubscriptionItems.d.ts:50).
    stripe_current_period_end: isoOf((sub.items?.data?.[0] as { current_period_end?: number } | undefined)?.current_period_end),
    lookup_error: mismatch ? `stripe metadata names membership ${meta}` : null,
  };
}

export type SubEndsResult = {
  job: "sub-ends"; candidates: number; asked: number; written: number; noSubscription: number;
  missingInStripe: number; remaining: number; stoppedOn: string | null; sinceIso: string; untilIso: string;
};

export async function syncSubEnds(sb: SupabaseClient, stripe: Stripe, opts: { limit: number; gapMs?: number; now?: Date }): Promise<SubEndsResult> {
  const started = opts.now ?? new Date();
  const gap = opts.gapMs ?? STRIPE_GAP_MS;
  const [subs, invoices, existing] = await Promise.all([
    selectAll<{ membership_id: number; user_id: number; status: string | null; canceled_at: string | null } & CityAccountRow>(() =>
      sb.from("mdapi_subscriptions").select(`membership_id,user_id,status,canceled_at,city_identifier,${CITY_ACCOUNT_SELECT}`).order("membership_id")),
    selectAll<SubIdInvoice>(() =>
      sb.from("stripe_member_invoices").select("md_membership_id,subscription_id,created_at_utc").order("invoice_id")),
    selectAll<ExistingEnd>(() =>
      sb.from("mdapi_subscription_stripe_end").select("membership_id,stripe_status,fetched_at").order("membership_id")),
  ]);
  const plan = planSubEnds(subs.filter(isUsRow), invoices, existing, started);
  const batch = plan.slice(0, Math.max(0, opts.limit));
  const rows: EndRow[] = [];
  let asked = 0, noSub = 0, missing = 0, written = 0;
  let stoppedOn: string | null = null;
  const flush = async () => {
    if (!rows.length) return;
    const { error } = await sb.from("mdapi_subscription_stripe_end").upsert(rows.splice(0), { onConflict: "membership_id" });
    if (error) throw new Error(`mdapi_subscription_stripe_end upsert: ${error.message}`);
  };
  for (const c of batch) {
    if (!c.subIds.length) { rows.push(endRowFrom(c, null, null, new Date())); noSub++; written++; }
    else {
      if (asked > 0) await sleep(gap);
      asked++;
      try {
        const sub = await stripe.subscriptions.retrieve(c.subIds[0]);
        rows.push(endRowFrom(c, sub, null, new Date())); written++;
      } catch (e) {
        const code = (e as { code?: string })?.code;
        if (code === "resource_missing") { rows.push(endRowFrom(c, null, STRIPE_MISSING, new Date())); missing++; written++; }
        else { stoppedOn = `membership ${c.membership_id}: ${e instanceof Error ? e.message.slice(0, 160) : "Stripe request failed"}`; break; }
      }
    }
    if (rows.length >= 25) await flush();
  }
  await flush();
  return {
    job: "sub-ends", candidates: plan.length, asked, written, noSubscription: noSub, missingInStripe: missing,
    remaining: plan.length - written, stoppedOn, sinceIso: started.toISOString(), untilIso: new Date().toISOString(),
  };
}

export const subEndsLogPatch = (r: SubEndsResult) => ({
  rows_imported: r.written,
  charges_fetched: r.asked,
  ...(r.stoppedOn ? { error_message: `stopped at first error, ${r.remaining} left: ${r.stoppedOn}` } : {}),
});
