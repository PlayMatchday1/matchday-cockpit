import "server-only";
// Disputes page: generated record images (Ryan, 2026-12-16). Clean, branded PNG pages drawn on the server
// from OUR DATA ONLY. Nothing is invented: a value we do not hold prints as "not recorded", and a record
// with nothing behind it (no cancel row, no messages in the window) is not drawn at all.
//
// Each page is US Letter portrait at 150 dpi (1275 x 1650), the shape Stripe asks for, body text 27 px
// (13 pt at that size; Stripe asks for 12 pt or larger). Pages are laid out by an estimate of wrapped
// line counts that errs on the generous side, so a long value moves to the next page instead of being cut.
//
// Every page is footed "MatchDay record, generated <date> from production data".
//
// READS (only for the dispute being built, never for a list):
//   - Stripe: the disputed charge with its refunds; for a membership, the subscription's invoices. One read
//     at a time, no retries, cached 3 minutes per dispute.
//   - Our tables: crm_threads / crm_messages for the player's chats, app_users for staff first names.
// The chat text is player PII. It goes into the evidence image and nowhere else: never logged.

import { ImageResponse } from "next/og";
import sharp from "sharp";
import { getStripe } from "@/lib/stripePayments";
import { makeServerClient } from "@/lib/supabaseServer";
import { MATCHDAY_LOGO_PNG_DATA_URL } from "@/lib/disputeLogo";
import {
  centralDate, centralDateTime, money, ymdLabel, CLAIM_CHANNELS, matchTime, matchDay, periodStartDay, type DisputeRow, type DisputeEvidence, type MatchFeeEvidence, firstFullChargeLabel, recordName, monthDays } from "@/lib/disputesModel";
import type { FileField } from "@/lib/disputePacketModel";

export type RecordKind = "timeline" | "signup" | "cancel" | "usage" | "history" | "booking" | "payments" | "chats";
export const RECORD_TITLE: Record<RecordKind, string> = {
  timeline: "Timeline",
  signup: "Signup agreement", cancel: "Cancel confirmation", usage: "Usage in the charged period", history: "Membership matches played",
  booking: "Booking, check-in and roster", payments: "Payment history", chats: "Support messages",
};
/** Which Stripe file field each record goes in. */
export const RECORD_FIELD: Record<RecordKind, FileField> = {
  timeline: "customer_signature", // moved to the front of the first file field by buildPacket
  signup: "customer_signature", cancel: "cancellation_policy", usage: "service_documentation", history: "service_documentation",
  booking: "service_documentation", payments: "receipt", chats: "customer_communication",
};

type Row = [string, string];
type Block =
  | { t: "rows"; rows: Row[] }
  | { t: "table"; head: string[]; widths: number[]; rows: string[][] }
  | { t: "note"; text: string }
  | { t: "msg"; who: string; at: string; text: string; inbound: boolean };
export type RecordDoc = { kind: RecordKind; title: string; subtitle: string; blocks: Block[] };

const NR = "not recorded";

// ── Data the records need beyond the dispute detail ──────────────────────────────────────────
type Payments = {
  charge: { id: string; amountCents: number; createdIso: string; description: string | null; brand: string | null; last4: string | null; refunds: { amountCents: number; createdIso: string; status: string | null }[] } | null;
  invoices: { id: string; number: string | null; createdIso: string; paidIso: string | null; amountCents: number; status: string | null; reason: string | null; disputed: boolean }[] | null;
  error: string | null;
};
type Msg = { at: string; inbound: boolean; who: string; text: string };
export type Extras = { payments: Payments; messages: Msg[] | null; window: { from: string; to: string } | null };

const extrasCache = new Map<string, { at: number; value: Extras }>();
const extrasFlight = new Map<string, Promise<Extras>>();
const EXTRAS_MS = 3 * 60_000;

export async function readExtras(row: DisputeRow, ev: DisputeEvidence | null, mf: MatchFeeEvidence | null, invoiceId: string | null): Promise<Extras> {
  const hit = extrasCache.get(row.id);
  if (hit && Date.now() - hit.at < EXTRAS_MS) return hit.value;
  const f = extrasFlight.get(row.id);
  if (f) return f;
  const p = (async () => {
    try {
      const payments = await readPayments(row, ev, invoiceId);
      const window = chatWindow(row, ev);
      const messages = row.member && (ev || mf) && window ? await readMessages(row.member.userId, window) : null;
      const value = { payments, messages, window };
      extrasCache.set(row.id, { at: Date.now(), value });
      return value;
    } finally { extrasFlight.delete(row.id); }
  })();
  extrasFlight.set(row.id, p);
  return p;
}

/** The chats that matter: 30 days before the charged period (or the charge) to 14 days after the dispute opened. */
function chatWindow(row: DisputeRow, ev: DisputeEvidence | null): { from: string; to: string } | null {
  const start = ev?.period?.start ?? row.chargedAt;
  if (!start) return null;
  const from = new Date(new Date(start).getTime() - 30 * 86_400_000).toISOString();
  const to = new Date(Math.min(Date.now(), new Date(row.createdAt).getTime() + 14 * 86_400_000)).toISOString();
  return { from, to };
}

async function readPayments(row: DisputeRow, ev: DisputeEvidence | null, invoiceId: string | null): Promise<Payments> {
  const stripe = getStripe();
  let charge: Payments["charge"] = null;
  let invoices: Payments["invoices"] = null;
  try {
    if (row.chargeId) {
      // One read, then (membership only) one more. Never in parallel, never retried.
      const c = await stripe.charges.retrieve(row.chargeId, { expand: ["refunds"] }, { maxNetworkRetries: 0 });
      charge = {
        id: c.id, amountCents: c.amount, createdIso: new Date(c.created * 1000).toISOString(), description: c.description ?? null,
        brand: c.payment_method_details?.card?.brand ?? null, last4: c.payment_method_details?.card?.last4 ?? null,
        refunds: (c.refunds?.data ?? []).map((r) => ({ amountCents: r.amount, createdIso: new Date(r.created * 1000).toISOString(), status: r.status ?? null })),
      };
    }
    if (ev?.subscriptionId) {
      const list = await stripe.invoices.list({ subscription: ev.subscriptionId, limit: 24 }, { maxNetworkRetries: 0 });
      invoices = list.data.filter((i) => i.status !== "draft").map((i) => ({
        id: i.id ?? "", number: i.number ?? null, createdIso: new Date(i.created * 1000).toISOString(),
        paidIso: i.status_transitions?.paid_at ? new Date(i.status_transitions.paid_at * 1000).toISOString() : null,
        amountCents: i.amount_paid || i.amount_due, status: i.status ?? null, reason: i.billing_reason ?? null, disputed: !!invoiceId && i.id === invoiceId,
      })).sort((a, b) => a.createdIso.localeCompare(b.createdIso));
    }
    return { charge, invoices, error: null };
  } catch (e) {
    return { charge, invoices, error: e instanceof Error ? e.message.slice(0, 200) : "Stripe read failed" };
  }
}

const MSG_CAP = 80;
async function readMessages(userId: number, w: { from: string; to: string }): Promise<Msg[] | null> {
  const sb = makeServerClient();
  const { data: threads, error } = await sb.from("crm_threads").select("id").eq("player_id", userId);
  if (error) return null;
  const ids = (threads ?? []).map((t) => t.id as string);
  if (!ids.length) return [];
  const { data, error: e2 } = await sb.from("crm_messages")
    .select("direction, body, sent_at, sent_by_user_id, is_auto_reply, media_kind, media_filename")
    .in("thread_id", ids).gte("sent_at", w.from).lte("sent_at", w.to).order("sent_at", { ascending: false }).limit(MSG_CAP);
  if (e2) return null;
  const rows = (data ?? []).reverse();
  const staffIds = [...new Set(rows.map((r) => r.sent_by_user_id as string | null).filter((x): x is string => !!x))];
  const first = new Map<string, string>();
  if (staffIds.length) {
    const { data: us } = await sb.from("app_users").select("id, full_name").in("id", staffIds);
    for (const u of us ?? []) first.set(u.id as string, String(u.full_name ?? "").trim().split(/\s+/)[0] || "MatchDay staff");
  }
  return rows.map((r) => {
    const inbound = r.direction === "inbound";
    const media = r.media_kind ? `[${String(r.media_kind)}${r.media_filename ? `: ${r.media_filename}` : ""}]` : "";
    const text = [String(r.body ?? "").trim(), media].filter(Boolean).join(" ") || "(no text)";
    const who = inbound ? "Player" : r.sent_by_user_id ? `${first.get(r.sent_by_user_id as string) ?? "MatchDay staff"} (MatchDay)` : r.is_auto_reply ? "MatchDay (automatic reply)" : "MatchDay";
    return { at: r.sent_at as string, inbound, who, text };
  });
}

// ── Building the documents ────────────────────────────────────────────────────────────────────
export function buildDocs(row: DisputeRow, ev: DisputeEvidence | null, mf: MatchFeeEvidence | null, x: Extras): RecordDoc[] {
  const who = `${recordName(row, ev, mf)}${row.member ? ` · MatchDay player ${row.member.userId}` : ""}`;
  const docs: RecordDoc[] = [];
  const tl = timeline(row, ev, mf, x);
  if (tl.length >= 2) {
    docs.push({ kind: "timeline", title: RECORD_TITLE.timeline, subtitle: who, blocks: [
      // The note goes first: after the table it was pushed onto a page of its own (papi Ade, 2026-12-16).
      { t: "note", text: "Each line comes from a MatchDay or Stripe record; the cardholder's claimed date is what their bank's claim states. All times are Central." },
      { t: "table", head: ["Date (Central)", "What happened"], widths: [0.3, 0.7], rows: tl.map((e) => [e.when, e.what]) },
    ] });
  }
  if (ev && row.isMembershipCharge) {
    const sub = `${who}${ev.membership ? ` · membership ${ev.membership.id}` : ""}`;
    const t = ev.terms;
    if (t) {
      const tax = t.taxRatePercent != null ? `, tax rate ${t.taxRatePercent}%` : "";
      docs.push({ kind: "signup", title: RECORD_TITLE.signup, subtitle: sub, blocks: [{ t: "rows", rows: [
        ["Accepted", centralDateTime(t.acceptedAt)],
        ["Charge text shown", t.chargeText ? `"${t.chargeText}"` : "Not saved by this app version"],
        ["First charge", `${money(t.firstChargeCents)}${t.firstChargeBeforeTaxCents != null ? ` (${money(t.firstChargeBeforeTaxCents)} before tax${tax})` : ""}`],
        ["Monthly charge", `${money(t.monthlyChargeCents)}${t.monthlyPriceBeforeTaxCents != null ? ` (${money(t.monthlyPriceBeforeTaxCents)} before tax)` : ""}, from ${firstFullChargeLabel(t.firstFullChargeAt)}`],
        ["Terms version", t.termsVersion ?? NR],
        ["App version", t.appVersion ?? NR],
        ["IP address", t.ipAddress ?? NR],
        ["Device (user agent)", t.userAgent ?? NR],
      ] }, { t: "note", text: "Written by the MatchDay server when the player agreed, before Stripe was asked to charge." }] });
    }
    const c = ev.cancel;
    if (c) {
      const shown = c.outcome === "NO_MORE_CHARGES" ? "No more charges"
        : `One last charge${c.lastChargeBeforeTaxCents != null ? ` of ${money(c.lastChargeBeforeTaxCents)} plus tax` : ""}${c.lastChargeDate ? ` on ${ymdLabel(c.lastChargeDate)}` : ""}`;
      docs.push({ kind: "cancel", title: RECORD_TITLE.cancel, subtitle: sub, blocks: [{ t: "rows", rows: [
        ["Confirmed", centralDateTime(c.confirmedAt)],
        ["Outcome shown", shown],
        ["Membership ends", c.endsAt ? ymdLabel(c.endsAt) : NR],
        ["Last charge date", c.lastChargeDate ? ymdLabel(c.lastChargeDate) : "None (no more charges)"],
        ["Reason given", c.cancelReason ?? NR],
        ["App version", c.appVersion ?? NR],
        ["IP address", c.ipAddress ?? NR],
        ["Device (user agent)", c.userAgent ?? NR],
      ] }, { t: "note", text: "Written by the MatchDay server when the player confirmed the cancel sheet." }] });
    }
    if (ev.period && ev.periodMatches) {
      const pm = ev.periodMatches;
      const end = new Date(new Date(ev.period.end).getTime() - 1000).toISOString();
      // Plain (Ryan, 2026-12-16): only the matches they played, no booked count, no unmarked rows.
      const played = pm.filter((m) => m.checkedIn);
      const blocks: Block[] = [{ t: "rows", rows: [
        ["Charged period", `${periodStartDay(ev.period.start, ev.invoice?.billedAt ?? row.chargedAt)} to ${centralDate(end)}`],
      ] }];
      if (played.length) blocks.push({ t: "table", head: ["Date", "Field", "City"], widths: [0.3, 0.45, 0.25],
        rows: played.map((m) => [matchDay(m.startUtc, m.city), m.field ?? NR, m.city ?? NR]) });
      blocks.push({ t: "note", text: "Played means the city manager marked them present at the match." });
      docs.push({ kind: "usage", title: `Matches played in the charged period: ${played.length}`, subtitle: sub, blocks });
    }
    // Every membership match played before the charge, grouped by the membership it was booked under, then by field
    // (Ryan, 2026-12-17, Anderson Velasquez): one row per membership and field, the dates packed by month.
    const h = ev.history;
    if (h?.list && h.matches?.length) {
      const rows: string[][] = [];
      const groups: [{ id: number | null; joinedAt: string | null }, typeof h.matches][] = [
        ...h.list.map((m) => [m, h.matches!.filter((x) => x.membershipId === m.id)] as [{ id: number; joinedAt: string }, typeof h.matches]),
        [{ id: null, joinedAt: null }, h.matches.filter((x) => x.membershipId == null)],
      ];
      for (const [m, xs] of groups) {
        if (!xs || !xs.length) continue;
        const byField = new Map<string, typeof xs>();
        for (const x of xs) { const k = `${x.field ?? NR}|${x.city ?? NR}`; if (!byField.has(k)) byField.set(k, []); byField.get(k)!.push(x); }
        let first = true;
        for (const [k, fx] of byField) {
          const [field, city] = k.split("|");
          rows.push([first ? (m.joinedAt ? `Joined ${centralDate(m.joinedAt)}${m.id === ev.membership?.id ? " (this charge)" : ""}` : "Membership not identified") : "",
            field, city, String(fx.length), monthDays(fx.map((x) => x.startUtc), fx[0].city)]);
          first = false;
        }
      }
      docs.push({ kind: "history", title: `${RECORD_TITLE.history}: ${h.matchesPlayed}`, subtitle: who, blocks: [
        { t: "note", text: `Every match they played with a MatchDay membership before the disputed charge on ${row.chargedAt ? centralDate(row.chargedAt) : "the charge date"}, grouped by the membership it was booked under. Played means the city manager marked them present. Dates are the match's local date.` },
        { t: "table", head: ["Membership", "Field", "City", "Played", "Dates played"], widths: [0.2, 0.21, 0.11, 0.12, 0.36], rows },
      ] });
    }
  }
  if (mf && mf.bookings && mf.bookings.length) {
    const blocks: Block[] = [];
    for (const b of mf.bookings) {
      blocks.push({ t: "rows", rows: [
        ["Match", `${b.startUtc ? matchTime(b.startUtc, b.city) : NR} · match ${b.matchId}`],
        ["Field", `${b.field ?? NR}${b.city ? `, ${b.city}` : ""}`],
        ["Match went ahead", b.matchCancelled ? "No, the match was cancelled" : "Yes"],
        ["Booked", b.bookedAt ? centralDateTime(b.bookedAt) : NR],
        ["Payment", `${b.paidStatus ?? NR}${b.totalCents != null ? ` · ${money(b.totalCents)} charged` : ""}${b.matchPriceCents != null ? ` · match price ${money(b.matchPriceCents)}` : ""}${b.creditCents ? ` · ${money(b.creditCents)} credit used` : ""}`],
        ["Attendance", b.isCancelled ? "Left the match" : b.userStatus === "ON_TIME" ? "Checked in, on time" : b.userStatus === "LATE" ? "Checked in, late" : b.userStatus === "NO_SHOW" || b.isAbsent ? "No-show" : "Not marked"],
        ["Roster row", `${b.team != null ? `Team ${b.team}` : "No team"}${b.playerNumber != null ? `, spot ${b.playerNumber}` : ""}${b.userType ? ` · ${b.userType.toLowerCase()}` : ""} · roster row ${b.rowId}`],
        ["Left the match", b.isCancelled ? (b.canceledAt ? centralDateTime(b.canceledAt) : "Yes, time not recorded") : "No"],
      ] });
    }
    blocks.push({ t: "note", text: "The app does not save the booking screen's charge text; the price above is what the roster row and the match hold. Check-in is the attendance mark the city manager sets at the match; MatchDay records no check-in time." });
    docs.push({ kind: "booking", title: RECORD_TITLE.booking, subtitle: who, blocks });
  }
  const p = x.payments;
  if (p.charge || p.invoices?.length) {
    const blocks: Block[] = [];
    if (p.charge) {
      blocks.push({ t: "rows", rows: [
        ["Disputed charge", `${money(p.charge.amountCents)} on ${centralDateTime(p.charge.createdIso)}`],
        ["Stripe charge", p.charge.id],
        ["Card", p.charge.brand ? `${p.charge.brand[0].toUpperCase()}${p.charge.brand.slice(1)}${p.charge.last4 ? ` ending ${p.charge.last4}` : ""}` : NR],
        ["Refunds on this charge", p.charge.refunds.length ? p.charge.refunds.map((r) => `${money(r.amountCents)} on ${centralDate(r.createdIso)}${r.status && r.status !== "succeeded" ? ` (${r.status})` : ""}`).join("; ") : "None"],
      ] });
    }
    if (p.invoices?.length) {
      blocks.push({ t: "table", head: ["Date (Central)", "Invoice", "Kind", "Amount", "Status"], widths: [0.22, 0.24, 0.2, 0.14, 0.2],
        rows: p.invoices.map((i) => [centralDate(i.paidIso ?? i.createdIso), i.number ?? i.id.slice(-10),
          i.reason === "subscription_create" ? "First charge" : i.reason === "subscription_cycle" ? "Renewal" : (i.reason ?? "").replace(/_/g, " "),
          money(i.amountCents), `${i.status ?? ""}${i.disputed ? " (disputed)" : ""}`]) });
    }
    if (p.error) blocks.push({ t: "note", text: `Part of the history could not be read from Stripe, so it is not shown.` });
    blocks.push({ t: "note", text: "Read from Stripe when this record was generated." });
    docs.push({ kind: "payments", title: RECORD_TITLE.payments, subtitle: who, blocks });
  }
  if (x.messages && x.messages.length && x.window) {
    const blocks: Block[] = [{ t: "note", text: `Every message with this player from ${centralDate(x.window.from)} to ${centralDate(x.window.to)}${x.messages.length >= MSG_CAP ? ` (the latest ${MSG_CAP})` : ""}. Staff are shown by first name.` }];
    for (const m of x.messages) blocks.push({ t: "msg", who: m.who, at: centralDateTime(m.at), text: m.text, inbound: m.inbound });
    docs.push({ kind: "chats", title: RECORD_TITLE.chats, subtitle: who, blocks });
  }
  return docs;
}

type TL = { at: string; when: string; what: string };
/** Midday Central on a calendar date, so a date-only event sorts inside its day. */
const ymdNoon = (ymd: string) => { const [y, m, d] = ymd.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d, 18)).toISOString(); };

function timeline(row: DisputeRow, ev: DisputeEvidence | null, mf: MatchFeeEvidence | null, x: Extras): { when: string; what: string }[] {
  const out: TL[] = [];
  const at = (iso: string, what: string) => out.push({ at: iso, when: centralDateTime(iso).replace(" Central", ""), what });
  const day = (ymd: string, what: string) => out.push({ at: ymdNoon(ymd), when: ymdLabel(ymd), what });
  if (ev) {
    if (ev.terms) at(ev.terms.acceptedAt, ev.terms.chargeText ? `Agreed to the membership terms in the app; charge text shown: "${ev.terms.chargeText}"` : "Agreed to the membership in the app (this app version saved no charge text)");
    else if (ev.membership?.joinedAt) at(ev.membership.joinedAt, "Joined the membership");
    const inv = x.payments.invoices ?? [];
    for (const i of inv) if (i.status === "paid") at(i.paidIso ?? i.createdIso, `Charged ${money(i.amountCents)} (${i.reason === "subscription_create" ? "first charge" : "monthly renewal"})${i.disputed ? ", the disputed charge" : ""}`);
    if (!inv.some((i) => i.disputed) && row.chargedAt) at(row.chargedAt, `Charged ${money(row.amountCents)}, the disputed charge`);
    // A renewal collected on a retry: the invoice, then each declined attempt, so the disputed charge reads as the
    // same invoice and not a later charge (Ryan, 2026-12-17).
    const declined = row.chargedAt ? (ev.invoice?.attempts ?? []).filter((a) => !a.ok && a.at < row.chargedAt!) : [];
    if (ev.invoice && declined.length) {
      at(ev.invoice.billedAt, `Billed the monthly renewal${ev.invoice.number ? ` (invoice ${ev.invoice.number})` : ""}`);
      for (const a of declined) at(a.at, "Payment attempt on that invoice declined by the card issuer; Stripe retries automatically");
    }
    const claimDay = ev.claim?.date ?? null;
    if (ev.claim) day(ev.claim.date, `Cardholder says they cancelled (${(CLAIM_CHANNELS[ev.claim.channel] ?? ev.claim.channel).toLowerCase()})`);
    const first = (ev.cancelRequests ?? [])[0];
    if (first) at(first.at, `First cancel request we hold: ${first.channel === "app" ? "in the app" : first.channel === "whatsapp" ? "on WhatsApp" : "by text"} (${first.what})`);
    else if (ev.cancelRequests) out.push({ at: "9999", when: "None", what: "No cancel request from them on any channel we keep (in-app, WhatsApp, text)" });
    // Membership spots booked on or after the claimed day, before the charge (Ryan, 2026-12-17, yazan).
    const ymdC = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date(iso));
    if (claimDay) for (const b of ev.memberBookings ?? []) if (ymdC(b.bookedAt) >= claimDay && b.bookedAt < (row.chargedAt ?? "9999"))
      at(b.bookedAt, `Booked a membership spot ${ymdC(b.bookedAt) === claimDay ? "on" : "after"} the claimed cancel date${b.field ? `: ${b.field}` : ""}, for the match ${matchTime(b.startUtc, b.city)}`);
    if (claimDay) for (const m of ev.afterClaim?.matches ?? []) if (m.checkedIn) at(m.startUtc, `Played a match after the claimed cancel date${m.field ? `: ${m.field}` : ""}${m.city ? `, ${m.city}` : ""} (checked in)`);
  }
  if (mf) {
    for (const b of mf.bookings ?? []) {
      if (b.bookedAt) at(b.bookedAt, `Booked a spot${b.field ? ` at ${b.field}` : ""}${b.totalCents != null ? ` for ${money(b.totalCents)}` : ""}`);
      if (b.startUtc) at(b.startUtc, b.matchCancelled ? "The match was cancelled" : b.userStatus === "ON_TIME" || b.userStatus === "LATE" ? "Played the match (checked in)" : b.userStatus === "NO_SHOW" || b.isAbsent ? "Match played; marked no-show" : b.isCancelled ? "Match played; they had left it" : "Match played; no attendance mark");
    }
    if (row.chargedAt) at(row.chargedAt, `Charged ${money(row.amountCents)}, the disputed charge`);
    if (mf.claim) day(mf.claim.date, `Cardholder says they cancelled (${(CLAIM_CHANNELS[mf.claim.channel] ?? mf.claim.channel).toLowerCase()})`);
  }
  for (const r of ev?.refunds ?? mf?.refunds ?? []) at(r.at, `Refunded ${money(r.cents)} on this charge`);
  // A deleted account goes on the timeline with its date (Ryan, 2026-12-16): after the charge, after the dispute.
  const del = (ev?.account ?? mf?.account)?.deleted?.deletedAt;
  if (del) at(del, "They deleted their MatchDay account");
  at(row.createdAt, "The dispute was opened");
  return out.sort((a, b) => a.at.localeCompare(b.at)).map(({ when, what }) => ({ when, what }));
}

// ── Layout and drawing ────────────────────────────────────────────────────────────────────────
const W = 1275, H = 1650, PAD = 84, CW = W - PAD * 2;
const FS = 27, LH = 38, LABEL_W = 330;
const BODY_H = H - 120 - 40 - 140 - 120; // header bar, gap, title block, footer and margin
const C = { ink: "#0f2a22", muted: "#5b6b63", line: "#d9e2dc", dark: "#003326", soft: "#f2f5f3", green: "#2cdb87" };

/** Lines a string takes at a given width, counting characters generously (0.62 em each) so nothing is cut. */
function linesFor(text: string, widthPx: number, fs = FS): number {
  const cpl = Math.max(8, Math.floor(widthPx / (fs * 0.62)));
  return text.split("\n").reduce((s, part) => s + Math.max(1, Math.ceil(part.length / cpl)), 0);
}
function heightOf(b: Block): number {
  if (b.t === "rows") return b.rows.reduce((s, [l, v]) => s + Math.max(linesFor(l, LABEL_W - 20, 24), linesFor(v, CW - LABEL_W - 20)) * LH + 22, 0) + 16;
  if (b.t === "table") return 48 + b.rows.reduce((s, r) => s + Math.max(...r.map((c, i) => linesFor(c, CW * b.widths[i] - 16, 24))) * 34 + 16, 0) + 16;
  if (b.t === "note") return linesFor(b.text, CW, 23) * 32 + 24;
  return 34 + linesFor(b.text, CW - 160 - 40, 26) * 36 + 44;
}

/** Splits a document's blocks over pages. Rows and table rows fill the space left on a page before breaking. */
export function paginate(doc: RecordDoc): Block[][] {
  const pages: Block[][] = [[]];
  let used = 0;
  const newPage = () => { pages.push([]); used = 0; };
  const place = (b: Block) => {
    const h = heightOf(b);
    if (used + h > BODY_H && pages[pages.length - 1].length) newPage();
    pages[pages.length - 1].push(b);
    used += h;
  };
  for (const b of doc.blocks) {
    if (b.t === "rows" || b.t === "table") {
      if (used + heightOf(b) <= BODY_H) { place(b); continue; }
      let cur: typeof b.rows = [];
      const make = (rows: typeof b.rows): Block => (b.t === "rows" ? { t: "rows", rows: rows as Row[] } : { ...b, rows: rows as string[][] });
      for (const r of b.rows) {
        const next = [...cur, r] as typeof b.rows;
        if (cur.length && used + heightOf(make(next)) > BODY_H) { place(make(cur)); newPage(); cur = []; }
        else if (!cur.length && used + heightOf(make([r] as typeof b.rows)) > BODY_H && pages[pages.length - 1].length) newPage();
        cur = [...cur, r] as typeof b.rows;
      }
      if (cur.length) place(make(cur));
    } else place(b);
  }
  return pages;
}

function BlockView({ b }: { b: Block }) {
  if (b.t === "rows") {
    return (
      <div style={{ display: "flex", flexDirection: "column", border: `2px solid ${C.line}`, borderRadius: 14, marginBottom: 16 }}>
        {b.rows.map(([l, v], i) => (
          <div key={i} style={{ display: "flex", padding: "11px 18px", borderTop: i ? `2px solid ${C.line}` : "none", background: i % 2 ? "#ffffff" : C.soft }}>
            <div style={{ display: "flex", width: LABEL_W - 20, fontSize: 24, color: C.muted, lineHeight: `${LH}px` }}>{l}</div>
            <div style={{ display: "flex", width: CW - LABEL_W - 20, fontSize: FS, color: C.ink, lineHeight: `${LH}px`, wordBreak: "break-word" }}>{v}</div>
          </div>
        ))}
      </div>
    );
  }
  if (b.t === "table") {
    return (
      <div style={{ display: "flex", flexDirection: "column", border: `2px solid ${C.line}`, borderRadius: 14, marginBottom: 16 }}>
        <div style={{ display: "flex", padding: "10px 8px", background: C.dark, borderTopLeftRadius: 12, borderTopRightRadius: 12 }}>
          {b.head.map((h, i) => <div key={i} style={{ display: "flex", width: CW * b.widths[i] - 8, paddingLeft: 8, fontSize: 21, color: "#ffffff", letterSpacing: 1 }}>{h.toUpperCase()}</div>)}
        </div>
        {b.rows.map((r, i) => (
          <div key={i} style={{ display: "flex", padding: "8px 8px", borderTop: i ? `2px solid ${C.line}` : "none", background: i % 2 ? C.soft : "#ffffff" }}>
            {r.map((c, j) => <div key={j} style={{ display: "flex", width: CW * b.widths[j] - 8, paddingLeft: 8, fontSize: 24, lineHeight: "34px", color: C.ink, wordBreak: "break-word" }}>{c}</div>)}
          </div>
        ))}
      </div>
    );
  }
  if (b.t === "note") return <div style={{ display: "flex", fontSize: 23, lineHeight: "32px", color: C.muted, marginBottom: 24 }}>{b.text}</div>;
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: b.inbound ? "flex-start" : "flex-end", marginBottom: 14 }}>
      <div style={{ display: "flex", fontSize: 21, color: C.muted, marginBottom: 4 }}>{`${b.who} · ${b.at}`}</div>
      <div style={{ display: "flex", maxWidth: CW - 160, padding: "12px 20px", borderRadius: 18, fontSize: 26, lineHeight: "36px",
        background: b.inbound ? C.soft : "#e3f6ec", border: `2px solid ${b.inbound ? C.line : "#bfe8d2"}`, color: C.ink, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{b.text}</div>
    </div>
  );
}

function Page({ doc, blocks, n, of, generated }: { doc: RecordDoc; blocks: Block[]; n: number; of: number; generated: string }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", width: W, height: H, background: "#ffffff", fontFamily: "Geist" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", height: 120, padding: `0 ${PAD}px`, background: C.dark }}>
        <img src={MATCHDAY_LOGO_PNG_DATA_URL} width={300} height={61} alt="" />
        <div style={{ display: "flex", fontSize: 24, color: C.green, letterSpacing: 2 }}>MATCHDAY RECORD</div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", padding: `40px ${PAD}px 0`, height: 180 }}>
        <div style={{ display: "flex", fontSize: 46, color: C.dark }}>{`${doc.title}${of > 1 ? ` (${n} of ${of})` : ""}`}</div>
        <div style={{ display: "flex", fontSize: 25, color: C.muted, marginTop: 10 }}>{doc.subtitle}</div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", padding: `0 ${PAD}px`, flexGrow: 1, overflow: "hidden" }}>
        {blocks.map((b, i) => <BlockView key={i} b={b} />)}
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", height: 90, margin: `0 ${PAD}px`, borderTop: `2px solid ${C.line}`, fontSize: 22, color: C.muted }}>
        <div style={{ display: "flex" }}>{`MatchDay record, generated ${generated} from production data`}</div>
        <div style={{ display: "flex" }}>{`Page ${n} of ${of}`}</div>
      </div>
    </div>
  );
}

/** Emoji and other characters the bundled font cannot draw are shown as a marker, never dropped. */
function drawable(s: string): string {
  return s.replace(/\p{Extended_Pictographic}(‍\p{Extended_Pictographic}|️|[\u{1f3fb}-\u{1f3ff}])*/gu, "[emoji]")
    .replace(/[^\n\t\x20-\x7e\xa0-ɏ‐-‧€]/g, "?");
}
function clean(doc: RecordDoc): RecordDoc {
  return { ...doc, title: drawable(doc.title), subtitle: drawable(doc.subtitle), blocks: doc.blocks.map((b) =>
    b.t === "rows" ? { t: "rows", rows: b.rows.map(([l, v]) => [drawable(l), drawable(v)] as Row) }
    : b.t === "table" ? { ...b, rows: b.rows.map((r) => r.map(drawable)) }
    : b.t === "note" ? { t: "note", text: drawable(b.text) }
    : { ...b, who: drawable(b.who), text: drawable(b.text) }) };
}

/** Every page of one record as a PNG (palette-quantised, ~100 KB a page). */
export async function renderDoc(doc: RecordDoc, generatedAt = new Date()): Promise<Buffer[]> {
  const d = clean(doc);
  const pages = paginate(d);
  const generated = centralDate(generatedAt.toISOString());
  const out: Buffer[] = [];
  for (let i = 0; i < pages.length; i++) {
    const img = new ImageResponse(<Page doc={d} blocks={pages[i]} n={i + 1} of={pages.length} generated={generated} />, { width: W, height: H, emoji: undefined });
    const raw = Buffer.from(await img.arrayBuffer());
    out.push(await sharp(raw).png({ palette: true, quality: 90, compressionLevel: 9 }).toBuffer());
  }
  return out;
}
