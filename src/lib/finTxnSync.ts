/* THE fin_txn SYNC — one code path, three callers.
 *
 *   hourly cron            last 3 days      source 'stripe-txn'
 *   daily cron             last 60 days     source 'stripe-txn'   (disputes arrive weeks late)
 *   Sync now button        last 3 days      source 'stripe-txn'
 *   historical back-fill   one month        source 'stripe-txn-backfill'
 *
 * The window is the ONLY difference. A back-fill that drifts from the sync is a back-fill whose
 * result cannot be trusted to match what the sync will write tomorrow, so there is one function.
 *
 * ── IT NEVER DELETES ────────────────────────────────────────────────────────────────────────────
 * fin_revenue's importer clears a date range and rebuilds it. This does not: it UPSERTS on
 * balance_txn_id. That is what makes every caller safe to re-run, makes overlapping windows
 * harmless, and means a manual Venmo row inside the window cannot be destroyed by a sync.
 *
 * ── IT NEVER TOUCHES fin_revenue ────────────────────────────────────────────────────────────────
 * Until the switch, fin_revenue is the live source for every Finance page and its nightly 06:00
 * Central job is unchanged. Nothing in this file reads or writes it.
 */

import { CITY_ACCOUNT_SELECT, isUsRow } from "./cityAccount";
import Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";
import { classifyCharge, cityFromIdentifier, DELETED_ACCOUNT_CITY } from "./financeImport";
import { cityFromAbbr } from "./cityMap";
import { selectAll } from "./supabasePagination";
import { mapBalanceTxn, isTransferCategory, type FinTxnRow } from "./finTxnMap";
import { BUSINESS_TZ, zonedWallClockToUtcMs } from "./businessHours";
import type { VenmoMirrorResult } from "./finTxnVenmo";
import { isAfterFinal } from "./revenueTxn";

/** Midnight Central on a calendar date, as epoch ms — the "final" threshold's clock (revenueTxn). */
export const toCentralMidnight = (y: number, m: number, d: number) => zonedWallClockToUtcMs(y, m, d, 0, 0, BUSINESS_TZ);

export type FinTxnSyncResult = {
  fetched: number;
  upserted: number;
  inserted: number;
  updated: number;
  unmappedFieldIds: number[];
  /** Transfers and top-ups: counted, never stored. Expected and not an advisory. */
  skippedTransfers: number;
  /** A category this build does not recognise. SKIPPED AND REPORTED — never bucketed. */
  unknownCategories: { category: string; count: number; grossCents: number }[];
  /** Rows whose city, type, field or charge link was filled in or corrected. Written, NOT stamped:
   *  only an amount or an exclusion moving sets updated_at ("Adjusted after final"). */
  attributed: number;
  /** Refunds and disputes whose charge is not in fin_txn — they keep no city. */
  reversalsUnlinked: number;
  sinceIso: string;
  untilIso: string;
};

/** mdapi field id → fin_venues.id. Read once per run; 54 rows. */
async function fieldToVenue(sb: SupabaseClient): Promise<Map<number, number>> {
  const { data, error } = await sb.from("fin_venue_fields").select("fin_venue_id,mdapi_field_id");
  if (error) throw new Error(`fin_venue_fields read failed: ${error.message}`);
  return new Map((data ?? []).map((r) => [Number(r.mdapi_field_id), Number(r.fin_venue_id)]));
}

/* ── THE CITY ───────────────────────────────────────────────────────────────────────────────────
 *   Strike          cityIdentifier
 *   Membership      cityIdentifier (labelled since 2026-11-16), else THE MEMBERSHIP IT PAID FOR:
 *                   payment intent → stripe_member_invoices.md_membership_id →
 *                   mdapi_subscriptions.city_identifier; else, only when neither exists, the old email
 *                   guess (email → mdapi_subscriptions, else mdapi_users.preferable_city)
 *   DPP             cityIdentifier, else metadata.matchId → mdapi_matches.city_identifier
 *   everything else cityIdentifier, else the matchId join
 * Anything that resolves to nothing is DELETED_ACCOUNT_CITY, which the Revenue page shows as
 * "Unassigned".
 *
 * WHY THE MEMBERSHIP, NOT THE EMAIL (Ryan, 2026-11-16). Measured over 90 days to 2026-11-16: of 1,161
 * membership charges the email guess put 2 in the wrong city and left 37 Unassigned (3 of them NYC);
 * 1,157 join to their membership by payment intent. An email maps a PERSON to a city, and a person can
 * hold memberships in two; the payment intent names the membership.
 *
 * stripeSync (fin_revenue's nightly job, read only by the ledger editor) keeps the email rule. It shares
 * cityFromIdentifier. NYC and WAW are not MatchDay cities and resolve to Unassigned (Ryan, 2026-11-17). */
type CityMaps = { emailToCity: Map<string, string>; matchToCity: Map<string, string>; piToMemberCity: Map<string, string> };

type CityAsk = Parameters<typeof allocateCity>[1];
/** PURE. What these charges need looked up (allocateCity's own order): the matches whose city decides one, and whether any
 *  membership is left to the email guess. */
export function cityNeeds(asks: readonly CityAsk[], piToMemberCity: ReadonlyMap<string, string>): { matchIds: string[]; emails: boolean } {
  const matchIds = new Set<string>(); let emails = false;
  for (const a of asks) {
    if (cityFromIdentifier(a.cityIdentifier) !== DELETED_ACCOUNT_CITY || a.type === "Strike") continue;
    if (a.type !== "Membership") { if (a.matchId) matchIds.add(a.matchId); }
    else if (a.email && !(a.paymentIntentId && piToMemberCity.get(a.paymentIntentId))) emails = true;
  }
  return { matchIds: [...matchIds], emails };
}

/* ONLY WHAT THE RUN NEEDS (Ryan, 2027-01-02). This read every membership, every player and every match on each run, 96 runs
 * a day, to place a handful of charges that nearly all carry their own city. */
async function cityMaps(sb: SupabaseClient, asks: readonly CityAsk[], piToMemberCity: Map<string, string>): Promise<CityMaps> {
  const need = cityNeeds(asks, piToMemberCity);
  const emailToCity = new Map<string, string>();
  if (need.emails) {
    // US memberships only (lib/cityAccount): these charges are the US account's, and a later membership on
    // another account must not move a person's US charges to Unassigned.
    const subs = await selectAll<{ member_email: string | null; city_identifier: string | null; city_account: string | null }>(() =>
      sb.from("mdapi_subscriptions").select(`member_email, city_identifier, ${CITY_ACCOUNT_SELECT}`).order("membership_id"));
    for (const m of subs) if (m.member_email && isUsRow(m)) emailToCity.set(m.member_email.toLowerCase().trim(), cityFromAbbr(m.city_identifier) ?? DELETED_ACCOUNT_CITY);
    const users = await selectAll<{ email: string | null; preferable_city_normalized: string | null }>(() =>
      sb.from("mdapi_users").select("email, preferable_city_normalized").not("email", "is", null).not("preferable_city_normalized", "is", null).order("id"));
    for (const u of users) {
      if (!u.email) continue;
      const e = u.email.toLowerCase().trim();
      if (!emailToCity.has(e)) emailToCity.set(e, cityFromAbbr(u.preferable_city_normalized) ?? DELETED_ACCOUNT_CITY);
    }
  }
  const matchToCity = new Map<string, string>();
  const ids = need.matchIds.filter((x) => /^\d{1,9}$/.test(x));
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await sb.from("mdapi_matches").select("api_id, city_identifier").in("api_id", ids.slice(i, i + 200));
    if (error) throw new Error(`mdapi_matches read failed: ${error.message}`);
    for (const m of data ?? []) { const c = cityFromAbbr(m.city_identifier); if (m.api_id != null && c) matchToCity.set(String(m.api_id), c); }
  }
  return { emailToCity, matchToCity, piToMemberCity };
}

/** Payment intent → the city of the membership it paid for, for this run's candidate charges. Two reads
 *  of our own copies, in batches of 200; nothing goes to Stripe or MatchDay. */
async function memberCitiesByPaymentIntent(sb: SupabaseClient, pis: string[]): Promise<Map<string, string>> {
  const piMid = new Map<string, number>();
  for (let i = 0; i < pis.length; i += 200) {
    const { data, error } = await sb.from("stripe_member_invoices").select("payment_intent_id,md_membership_id").in("payment_intent_id", pis.slice(i, i + 200));
    if (error) throw new Error(`stripe_member_invoices read failed: ${error.message}`);
    for (const d of data ?? []) if (d.md_membership_id != null) piMid.set(String(d.payment_intent_id), Number(d.md_membership_id));
  }
  const mids = [...new Set(piMid.values())];
  const midCity = new Map<number, string>();
  for (let i = 0; i < mids.length; i += 200) {
    const { data, error } = await sb.from("mdapi_subscriptions").select("membership_id,city_identifier").in("membership_id", mids.slice(i, i + 200));
    if (error) throw new Error(`mdapi_subscriptions read failed: ${error.message}`);
    for (const d of data ?? []) midCity.set(Number(d.membership_id), cityFromIdentifier(d.city_identifier));
  }
  const out = new Map<string, string>();
  for (const [pi, mid] of piMid) { const c = midCity.get(mid); if (c && c !== DELETED_ACCOUNT_CITY) out.set(pi, c); }
  return out;
}

export function allocateCity(maps: CityMaps, a: { type: string; cityIdentifier: string | null; matchId: string | null; email: string | null; paymentIntentId?: string | null }): string {
  if (a.type === "Membership") {
    const labelled = cityFromIdentifier(a.cityIdentifier);
    if (labelled !== DELETED_ACCOUNT_CITY) return labelled;
    const member = a.paymentIntentId ? maps.piToMemberCity.get(a.paymentIntentId) : undefined;
    if (member) return member;
    const hit = a.email ? maps.emailToCity.get(a.email) : undefined;
    return hit && hit !== DELETED_ACCOUNT_CITY ? hit : DELETED_ACCOUNT_CITY;
  }
  const byCode = cityFromIdentifier(a.cityIdentifier);
  if (a.type === "Strike" || byCode !== DELETED_ACCOUNT_CITY) return byCode;
  return (a.matchId ? maps.matchToCity.get(a.matchId) : undefined) ?? DELETED_ACCOUNT_CITY;
}

/* MEMBERSHIP CHARGES ARE INVOICE CHARGES: Stripe puts the member's email on the CUSTOMER, not the
 * charge. stripeSync gets it by expanding data.customer on charges.list; balance_transactions.list
 * cannot expand a field of its polymorphic source safely, so the customers are fetched here — once
 * each per run, THREE at a time. Eight tripped Stripe's rate limiter on the first history re-run
 * (2023-07, "Request rate limit exceeded"); the client also retries a 429 with backoff, which is safe
 * because every call here is a GET. A deleted customer has no email and lands Unassigned, as in
 * fin_revenue. Emails are held in memory for the run and never stored. */
/* ── STRIPE'S RATE LIMIT, WAITED OUT ───────────────────────────────────────────────────────────
 * The SDK does not retry a 429 unless Stripe sends `stripe-should-retry: true`, and its rate-limit
 * answers do not — so `maxNetworkRetries` alone did nothing for them (2023-12 and 2024-01 still
 * failed on the re-run). Every call wrapped here is a GET, so trying again cannot duplicate
 * anything: back off 1, 2, 4, 8, 16 s (plus jitter) and give up after the sixth attempt. */
export async function readWithBackoff<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await call(); }
    catch (e) {
      const rateLimited = (e as { statusCode?: number; type?: string }).statusCode === 429
        || (e as { type?: string }).type === "StripeRateLimitError";
      if (!rateLimited || attempt >= 6) throw e;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1) + Math.random() * 500));
    }
  }
}

async function customerEmails(stripe: Stripe, ids: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const queue = [...new Set(ids)];
  await Promise.all(Array.from({ length: 3 }, async () => {
    for (let id = queue.pop(); id; id = queue.pop()) {
      const c = await readWithBackoff(() => stripe.customers.retrieve(id));
      out.set(id, "deleted" in c && c.deleted ? null : ((c as Stripe.Customer).email ?? null));
    }
  }));
  return out;
}

/**
 * Pull every balance transaction in [since, until) and upsert it.
 *
 * `expand: ["data.source"]` is what carries the charge's metadata — cityIdentifier, type, matchId
 * and fieldId all live on the charge, not on the balance transaction. Without it every row would
 * land with a null city and no field, which is the state fin_revenue is in today.
 */
export async function syncFinTxn(
  sb: SupabaseClient,
  opts: { since: Date; until: Date; apiKey: string; onProgress?: (n: number) => void },
): Promise<FinTxnSyncResult> {
  // READ-ONLY CLIENT: every call below is a GET, so retrying a 429 or a dropped connection cannot
  // duplicate anything. The SDK backs off between attempts.
  const stripe = new Stripe(opts.apiKey, { maxNetworkRetries: 4 });
  const venueOf = await fieldToVenue(sb);
  const unmapped = new Set<number>();

  // PAGED BY HAND so each page can wait out a rate limit (readWithBackoff); auto-pagination gives
  // no place to put the retry.
  const all: Stripe.BalanceTransaction[] = [];
  for (let after: string | undefined; ;) {
    const page = await readWithBackoff(() => stripe.balanceTransactions.list({
      created: { gte: Math.floor(opts.since.getTime() / 1000), lt: Math.floor(opts.until.getTime() / 1000) },
      limit: 100,
      expand: ["data.source"],
      ...(after ? { starting_after: after } : {}),
    }));
    all.push(...page.data);
    if (opts.onProgress) opts.onProgress(all.length);
    if (!page.has_more || page.data.length === 0) break;
    after = page.data[page.data.length - 1].id;
  }
  const fetched = all.length;

  // The customers whose email a membership city needs: charges with no email of their own.
  const needEmail = all.flatMap((bt) => {
    const c = bt.source as Stripe.Charge | null;
    if (!c || typeof c !== "object" || c.object !== "charge" || typeof c.customer !== "string") return [];
    if (c.billing_details?.email || c.receipt_email || (typeof c.metadata?.email === "string" && c.metadata.email.trim())) return [];
    return [c.customer];
  });
  const emails = await customerEmails(stripe, needEmail);

  // The membership each candidate charge paid for. Candidates: charges with no match id (a booking
  // never needs this), by payment intent.
  const memberPis = [...new Set(all.flatMap((bt) => {
    const c = bt.source as Stripe.Charge | null;
    if (!c || typeof c !== "object" || c.object !== "charge" || c.metadata?.matchId || c.metadata?.userMatchId) return [];
    const pi = typeof c.payment_intent === "string" ? c.payment_intent : c.payment_intent?.id;
    return pi ? [pi] : [];
  }))];
  // Mapped once first only to hear which cities are asked for, then the lookups those need.
  const asks: CityAsk[] = [];
  for (const bt of all) mapBalanceTxn(bt, { classify: classifyCharge, cityOf: (a) => { asks.push(a); return DELETED_ACCOUNT_CITY; }, customerEmail: (id) => emails.get(id) ?? null, venueOfField: () => null });
  const maps = await cityMaps(sb, asks, await memberCitiesByPaymentIntent(sb, memberPis));

  const rows: (FinTxnRow & { fin_venue_id: number | null })[] = [];
  const unknown = new Map<string, { count: number; grossCents: number }>();
  let skippedTransfers = 0;
  for (const bt of all) {
    const cat = String(bt.reporting_category ?? "");
    const row = mapBalanceTxn(bt, {
      classify: classifyCharge,
      cityOf: (a) => allocateCity(maps, a),
      customerEmail: (id) => emails.get(id) ?? null,
      venueOfField: (id) => {
        const v = venueOf.get(id);
        if (v == null) unmapped.add(id);
        return v ?? null;
      },
    });
    if (row == null) {
      // A TRANSFER IS EXPECTED AND SILENT. ANYTHING ELSE IS AN ADVISORY: a category nobody has
      // classified must be visible, not absorbed into whichever bucket happens to be the default.
      if (isTransferCategory(cat)) { skippedTransfers++; continue; }
      const e = unknown.get(cat) ?? { count: 0, grossCents: 0 };
      e.count++; e.grossCents += bt.amount;
      unknown.set(cat, e);
      continue;
    }
    rows.push(row);
  }

  /* ── NO fieldId IN STRIPE'S METADATA → THE FIELD OF THE MATCH THE PAYMENT WAS FOR ──────────────
   * Stripe has carried payment_metadata[fieldId] only since August 2026: May–July DPP charges have
   * none, and August's first days neither. The payment intent joins to mdapi_match_players, the
   * match carries its MatchDay field id — the same id space as fieldId — and fin_venue_fields maps
   * it to the venue exactly as fieldId is mapped above. Still by field ID, never by match name.
   * Measured 2026-10-08: of 80,167 DPP charges with no fieldId, 80,164 join to exactly one match.
   * Without this, a re-run over those months would write the field back to null. */
  const noField = rows.filter((r) => (r.kind === "charge" || r.kind === "failed") && r.field_id == null && r.payment_intent_id);
  let fieldFromMatch = 0;
  if (noField.length) {
    const pis = [...new Set(noField.map((r) => r.payment_intent_id!))];
    const piMatch = new Map<string, number>();
    for (let i = 0; i < pis.length; i += 200) {
      const { data, error } = await sb.from("mdapi_match_players").select("payment_intent_id,match_api_id").in("payment_intent_id", pis.slice(i, i + 200));
      if (error) throw new Error(`mdapi_match_players read failed: ${error.message}`);
      for (const d of data ?? []) if (!piMatch.has(String(d.payment_intent_id))) piMatch.set(String(d.payment_intent_id), Number(d.match_api_id));
    }
    const mids = [...new Set(piMatch.values())];
    const matchField = new Map<number, number>();
    for (let i = 0; i < mids.length; i += 200) {
      const { data, error } = await sb.from("mdapi_matches").select("api_id,field_id").in("api_id", mids.slice(i, i + 200));
      if (error) throw new Error(`mdapi_matches read failed: ${error.message}`);
      for (const d of data ?? []) if (d.field_id != null) matchField.set(Number(d.api_id), Number(d.field_id));
    }
    for (const r of noField) {
      const mid = piMatch.get(r.payment_intent_id!);
      const fid = mid == null ? undefined : matchField.get(mid);
      const vid = fid == null ? undefined : venueOf.get(fid);
      if (fid == null || vid == null) continue;
      r.field_id = fid; r.fin_venue_id = vid; fieldFromMatch++;
    }
  }

  /* ── A REFUND, DISPUTE OR FAILED PAYMENT TAKES ITS CHARGE'S CITY, TYPE AND FIELD ───────────────
   * FAILED ADDED 2026-10-07: a failed payment's own description ("Funds reversed due to payment …
   * failed") classified as Unclassified, so a failed membership charge landed in Other at −$71.99
   * and Unassigned, while its charge was Membership. It now inherits like the other two.
   * Its own source carries no metadata. The charge is found in this run's rows first, then in
   * fin_txn (a refund usually lands days or weeks after its charge). Not found → it keeps what it
   * has, Unassigned, and is counted. The exclusion flags come with it: a refund of an internal
   * account's charge is internal too. */
  const chargeRow = new Map<string, Pick<FinTxnRow, "city" | "type" | "field_id" | "is_test" | "is_internal" | "exclude_reason" | "customer_id"> & { fin_venue_id: number | null }>();
  for (const r of rows) if (r.kind === "charge" && r.charge_id) chargeRow.set(r.charge_id, r);
  const isReversal = (k: string) => k === "refund" || k === "dispute" || k === "failed";
  const reversals = rows.filter((r) => isReversal(r.kind) && r.charge_id);
  const missing = [...new Set(reversals.map((r) => r.charge_id!).filter((id) => !chargeRow.has(id)))];
  for (let i = 0; i < missing.length; i += 200) {
    const { data, error } = await sb.from("fin_txn")
      .select("charge_id,city,type,field_id,fin_venue_id,is_test,is_internal,exclude_reason,customer_id")
      .eq("kind", "charge").in("charge_id", missing.slice(i, i + 200));
    if (error) throw new Error(`fin_txn charge lookup failed: ${error.message}`);
    for (const c of data ?? []) chargeRow.set(String(c.charge_id), c as never);
  }
  let reversalsUnlinked = 0;
  for (const r of rows) {
    if (!isReversal(r.kind)) continue;
    const c = r.charge_id ? chargeRow.get(r.charge_id) : undefined;
    if (!c) { reversalsUnlinked++; continue; }
    Object.assign(r, { city: c.city, type: c.type, field_id: c.field_id, fin_venue_id: c.fin_venue_id,
      is_test: c.is_test, is_internal: c.is_internal, exclude_reason: c.exclude_reason,
      // The customer too (0236): a refund or dispute is the same person's money coming back.
      customer_id: r.customer_id ?? c.customer_id ?? null });
  }

  /* ── THE UPSERT, AND WHAT SETS updated_at ───────────────────────────────────────────────────
   * updated_at is what "Adjusted after final" reads, so it is set ONLY when an AMOUNT or an
   * EXCLUSION moves (Ryan, 2026-10-07). A city, type, field or charge link being filled in or
   * corrected is written but not stamped — it moves a row between cities, never the month's total.
   *
   * THE EXISTING updated_at IS CARRIED FORWARD on every other row. A bulk upsert sends one column
   * list for the whole batch, and a row without the key gets NULL — so once any row in a batch is
   * stamped, every unstamped row beside it would have its history wiped. */
  const ids = rows.map((r) => r.balance_txn_id);
  const existing = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < ids.length; i += 500) {
    const { data, error } = await sb.from("fin_txn")
      .select("balance_txn_id,gross_cents,fee_cents,net_cents,city,type,field_id,fin_venue_id,is_test,is_internal,dispute_reason,charge_id,customer_id,updated_at")
      .in("balance_txn_id", ids.slice(i, i + 500));
    if (error) throw new Error(`fin_txn read-before failed: ${error.message}`);
    for (const r of data ?? []) existing.set(String(r.balance_txn_id), r);
  }

  const AMOUNTS = ["gross_cents","fee_cents","net_cents","is_test","is_internal"] as const;
  const ATTRIBUTION = ["city","type","field_id","fin_venue_id","dispute_reason","charge_id","customer_id"] as const;
  const differs = (was: Record<string, unknown>, r: Record<string, unknown>, keys: readonly string[]) =>
    keys.some((k) => (was[k] ?? null) !== (r[k] ?? null));
  let inserted = 0, updated = 0, attributed = 0;
  const stamp = new Date().toISOString();
  const nowMs = Date.parse(stamp);
  const payload = rows.map((r) => {
    const was = existing.get(r.balance_txn_id);
    // A customer already stored is never blanked by a run that could not find one (an unlinked reversal).
    if (r.customer_id == null && was?.customer_id) r.customer_id = String(was.customer_id);
    // A NEW ROW IN A MONTH ALREADY FINAL changes that month's total, so it is stamped like an
    // amount change. A new row in a month still updating is ordinary and is not.
    if (!was) { inserted++; return { ...r, updated_at: isAfterFinal(r.created_at_utc, nowMs, toCentralMidnight) ? stamp : null }; }
    const moved = differs(was, r as Record<string, unknown>, AMOUNTS);
    if (moved) updated++;
    else if (differs(was, r as Record<string, unknown>, ATTRIBUTION)) attributed++;
    return { ...r, updated_at: moved ? stamp : ((was.updated_at as string | null) ?? null) };
  });

  for (let i = 0; i < payload.length; i += 500) {
    const { error } = await sb.from("fin_txn")
      .upsert(payload.slice(i, i + 500), { onConflict: "balance_txn_id" });
    if (error) throw new Error(`fin_txn upsert failed: ${error.message}`);
  }

  return {
    fetched, upserted: payload.length, inserted, updated, attributed, reversalsUnlinked,
    unmappedFieldIds: [...unmapped].sort((a, b) => a - b),
    skippedTransfers,
    unknownCategories: [...unknown].map(([category, e]) => ({ category, ...e }))
      .sort((a, b) => b.count - a.count),
    sinceIso: opts.since.toISOString(), untilIso: opts.until.toISOString(),
  };
}

/** What runWithLog writes onto the fin_sync_log row. */
export const finTxnLogPatch = (r: FinTxnSyncResult & { venmo?: VenmoMirrorResult }) => {
  /* BOTH ADVISORIES ON ONE LINE. error_message on a COMPLETED row is the house's advisory channel —
   * the run succeeded, and something about it needs a human. An unknown category is the louder of
   * the two: it means money moved in a shape this build has never seen and did not store. */
  const notes: string[] = [];
  if (r.unknownCategories.length) {
    notes.push(
      `UNKNOWN reporting_category, SKIPPED and NOT stored: ` +
      r.unknownCategories.map((u) => `${u.category} ×${u.count} ($${(u.grossCents / 100).toFixed(2)})`).join(", "),
    );
  }
  if (r.unmappedFieldIds.length) {
    notes.push(`${r.unmappedFieldIds.length} fieldId(s) map to no fin_venue_fields row: ${r.unmappedFieldIds.join(", ")}`);
  }
  if (r.reversalsUnlinked) {
    notes.push(`${r.reversalsUnlinked} refund(s)/dispute(s) whose charge is not in fin_txn — left Unassigned`);
  }
  if (r.venmo?.orphaned.length) {
    notes.push(`${r.venmo.orphaned.length} Venmo row(s) in fin_txn no longer in fin_revenue, NOT deleted: ${r.venmo.orphaned.join(", ")}`);
  }
  return {
    charges_fetched: r.fetched,
    rows_imported: r.inserted + (r.venmo?.inserted ?? 0),
    rows_replaced: r.updated + (r.venmo?.updated ?? 0),
    ...(notes.length ? { error_message: `ADVISORY (sync OK) — ${notes.join(" · ")}` } : {}),
  };
};

/* ── THE WINDOW, IN CENTRAL, DST AND ALL ───────────────────────────────────────────────────────
 * "the last 3 days" means three Central CALENDAR days ending now, not 72 hours: a sync at 00:30
 * Central must still cover all of the day before.
 *
 * THE OFFSET IS NOT HARDCODED. Chicago is UTC-6 in winter and UTC-5 in summer, so "Central midnight
 * is 06:00Z" is right for five months of the year and an hour wrong for seven. zonedWallClockToUtcMs
 * resolves the real offset for that specific date — the same helper the business-hours code uses, so
 * there is one implementation of this conversion in the estate and not two that drift at the
 * March and November boundaries. */
export function windowDaysBack(days: number, now = new Date()): { since: Date; until: Date } {
  const [y, m, d] = new Intl.DateTimeFormat("en-CA", { timeZone: BUSINESS_TZ })
    .format(now).split("-").map(Number);
  // Midnight Central on the first day of the window. Date.UTC normalises a negative day-of-month
  // into the previous month, so `d - (days - 1)` crosses month and year boundaries on its own.
  const since = new Date(zonedWallClockToUtcMs(y, m, d - (days - 1), 0, 0, BUSINESS_TZ));
  // A MINUTE PAST NOW, so a transaction created during this very run is not missed by a `lt` bound.
  // Re-running is free — the upsert makes an overlap a no-op — so the window errs wide.
  const until = new Date(now.getTime() + 60_000);
  return { since, until };
}

/** The Central calendar month [first, next first) as UTC instants. The back-fill's unit of work. */
/* ── A WINDOW IN PIECES ─────────────────────────────────────────────────────────────────────────
 * One invocation has 300 s. July 2026 took 296 s as a single month (the membership email lookups
 * added since f3434d9 are the slow part), and the daily 60-day catch-up took 236-252 s BEFORE them.
 * So both are run in pieces: piece `part` of `parts`, cut at Central midnights, contiguous, and
 * together exactly the original window. The last piece keeps the original `until`. Ryan, 2026-10-07. */
export function windowPart(w: { since: Date; until: Date }, part: number, parts: number): { since: Date; until: Date } {
  if (parts <= 1) return w;
  if (!Number.isInteger(part) || part < 1 || part > parts) throw new Error(`part must be 1..${parts}`);
  const total = w.until.getTime() - w.since.getTime();
  const cut = (i: number): Date => {
    if (i === 0) return w.since;
    if (i === parts) return w.until;
    const [y, m, d] = new Intl.DateTimeFormat("en-CA", { timeZone: BUSINESS_TZ })
      .format(new Date(w.since.getTime() + (total * i) / parts)).split("-").map(Number);
    return new Date(zonedWallClockToUtcMs(y, m, d, 0, 0, BUSINESS_TZ));
  };
  return { since: cut(part - 1), until: cut(part) };
}

export function windowForMonth(year: number, month1to12: number): { since: Date; until: Date } {
  return {
    since: new Date(zonedWallClockToUtcMs(year, month1to12, 1, 0, 0, BUSINESS_TZ)),
    until: new Date(zonedWallClockToUtcMs(year, month1to12 + 1, 1, 0, 0, BUSINESS_TZ)),
  };
}
