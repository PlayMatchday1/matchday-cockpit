// CLAUDE DRAFTS FOR PLAYER CHATS — the pure half (phase 1).
//
// Everything here is a function of its arguments: no Supabase, no network, no clock unless one is
// passed in. That is what lets scripts/ai-draft-test.ts assert the things that matter inside
// `npm run verify` — which threads get a draft, what leaves for the API and what never does, the
// em dash guard, the courtesy-credit guard, the monthly cap, and how a sent draft is classified.
//
// A DRAFT REACHES A PLAYER ONE OF TWO WAYS. It fills the reply box when a staff member presses "Use
// draft", and they press Send. Or, only for a category an admin has turned on and only with
// decideAutoSend's yes, it goes out through /api/crm/send after a hold anyone can cancel. Shipped off.
//
// MODEL AND COST: claude-opus-5-6 at medium effort since 2027-01-01 (claude-opus-5-5 from 2026-10-31, claude-sonnet-5-5 before). Same list price as 5.5. About
// $0.08 a draft on real threads, against $0.037 on Sonnet, so the monthly cap is $150. Every message
// drafted is about $62 a month at October's 763 inbound. docs/matchday-api-facts.md has the measurements.
//
// TIME MODEL: messages carry sent_at, a true UTC instant. Match times handed to the model come from
// startDate, which is LOCAL WALL CLOCK wearing a "Z" (see CLAUDE.md) — it is formatted with
// timeZone "UTC" so the wall clock prints as written, never re-shifted.

import { OFF_US_FOR_MODEL } from "@/lib/aiDraftOffUs";
import { accountMoney, isUsAccount } from "@/lib/cityAccount";
import { whatsappWindowExpired } from "@/lib/crmWindow";
import { cancelPolicyFor, MEMBERSHIP_POLICY_WORDS } from "@/lib/membershipCancelRule";
export { cancelPolicyFor, LAST_FREE_CANCEL_DAY, type CancelPolicy } from "@/lib/membershipCancelRule";
import { STRIKE_DISPUTE_NOTE, ackOnly } from "@/lib/crmAttention";
import { dayAndTime, lateReplyProblem, unscheduledTimes, FALLBACK_TZ, type DraftClock, type ScheduleEntry } from "@/lib/aiDraftClock";
import { guestPassForModel, guestReplyProblem, type GuestPassAnswer } from "@/lib/guestPass";
import { STILL_BOOKED, SEVERAL_SPOTS, ALREADY_CREDITED, promisesCredit } from "@/lib/creditMatch";
import { receiptsForModel, receiptReplyProblem, RECEIPT_CATEGORY, RECEIPT_PERSON_LEAD, RECEIPT_NOT_RUN, RECEIPT_NO_ACCOUNT, asksAboutTax, TAX_QUESTION_REASON, asksForMembershipReceipt, MEMBERSHIP_RECEIPT_REASON, receiptLinksIn, receiptSendProblem, type ReceiptAnswer } from "@/lib/receipts";
import { stallPhrase, waitingOnLookup, complainsCutShort, WAITING_ON_LOOKUP, NOT_MARKED_CUT_SHORT, type CutShort } from "@/lib/aiDraftPolicy";
import { LIVE_PLAYER_LINE } from "@/lib/liveMatchAlert";
import { matchReplyProblem, withoutMatchPrices, NO_MATCHES, type DraftMatches } from "@/lib/aiDraftMatches";
import { fieldReplyProblem, givesAddress, NO_FIELDS, type DraftFields } from "@/lib/aiDraftFields";

// THE ONE PLACE THE MODEL IS NAMED: the drafts (aiDraftDeps.callModel) and the teaching calls (botTeach.ts) read it.
// claude-opus-5-6 since 2027-01-01 (Ryan). To go back, change this line to "claude-opus-5-5" (and the one
// assertion in scripts/ai-draft-test.ts that names the model).
export const AI_DRAFT_MODEL = "claude-opus-5-6";
export const ANTHROPIC_HOST = "api.anthropic.com";
export const MONTHLY_CAP_USD = 150;
// claude-opus-5-6 list price, $ per million tokens (input / output), the same as claude-opus-5-5, read from
// platform.claude.com/docs/en/about-claude/pricing on 2027-01-01. Cost is recorded per draft
// in crm_ai_drafts.cost_usd and summed for the cap, so an under-estimate here would let spend run
// past the cap — keep this in step with Anthropic's pricing page.
export const PRICE_PER_MTOK = { input: 4, output: 20 } as const;
const HISTORY_LIMIT = 40;

// ── which threads get a draft ──────────────────────────────────────────────────────────────────

export type DraftMsg = {
  id: string;
  direction: "inbound" | "outbound";
  body: string | null;
  sent_at: string;
  is_auto_reply?: boolean | null;
  media_kind?: string | null;
  template_name?: string | null;
  sent_by_user_id?: string | null;
  /** Set on a message nobody typed: an auto-send. It is our answer, but no person wrote it. */
  auto_sent_draft_id?: string | null;
  media_url?: string | null;
};

export type SkipReason = "no_messages" | "latest_not_player" | "stop" | "greeting" | "window_closed" | "agent_off";
export type Eligibility = { ok: true; basedOn: DraftMsg; pending: DraftMsg[] } | { ok: false; reason: SkipReason };

export const SKIP_REASON_TEXT: Record<SkipReason, string> = {
  no_messages: "No messages yet.",
  latest_not_player: "The last message is ours, so there's nothing to answer.",
  stop: "The player asked to stop. No reply.",
  greeting: "Just a greeting or a thanks. No draft needed.",
  window_closed: "The WhatsApp window is closed, so a free-text reply can't be sent.",
  agent_off: "The agent is off for this kind of request.",
};

// Not a reply and not a request: an out-of-hours auto-reply we sent, and a player's emoji reaction.
const isNoise = (m: DraftMsg) =>
  (m.direction === "outbound" && m.is_auto_reply === true) || (m.direction === "inbound" && m.media_kind === "reaction");

// STOP words. "cancel" is deliberately NOT here: "Cancel membership" is a real request.
export const STOP_RX = /^\s*(stop|stopall|unsubscribe|end|quit|alto|parar)\s*[.!]*\s*$/i;
// Greeting or acknowledgement ONLY. Anything longer than these is a request and gets a draft.
const GREETING_RX =
  /^\s*(hi+|hello+|hey+|hola|yo|sup|good (morning|afternoon|evening)|buen(o|a)s( d[ií]as| tardes| noches)?|ok(ay)?|k|thanks?( you)?( so much)?|thank u|thx|ty|gracias|perfect|great|awesome|cool|got it|sounds good|will do|👍|🙏|👌|🙌|❤️|😊|⚽️?)[\s!.,]*(👍|🙏|🙌)?[\s!.,]*$/iu;

export function draftEligibility(msgs: readonly DraftMsg[], channel: string, now: number): Eligibility {
  const real = msgs.filter((m) => !isNoise(m));
  if (real.length === 0) return { ok: false, reason: "no_messages" };
  const latest = real[real.length - 1];
  if (latest.direction !== "inbound") return { ok: false, reason: "latest_not_player" };
  // The window is keyed on the latest INBOUND of any kind (a reaction still opens it).
  const lastInbound = [...msgs].reverse().find((m) => m.direction === "inbound");
  if (whatsappWindowExpired(channel as "sms" | "whatsapp", lastInbound?.sent_at ?? null, now)) {
    return { ok: false, reason: "window_closed" };
  }
  // The player's unanswered burst: every inbound since our last real outbound.
  const pending: DraftMsg[] = [];
  for (let i = real.length - 1; i >= 0 && real[i].direction === "inbound"; i--) pending.unshift(real[i]);
  const texts = pending.map((m) => (m.body ?? "").trim()).filter(Boolean);
  const hasMedia = pending.some((m) => m.media_kind && m.media_kind !== "reaction");
  if (texts.length > 0 && texts.every((t) => STOP_RX.test(t))) return { ok: false, reason: "stop" };
  if (!hasMedia && texts.length > 0 && texts.every((t) => GREETING_RX.test(t))) return { ok: false, reason: "greeting" };
  // Only thanks, ok or emoji (2026-11-29): no draft, and the chat isn't Needs a person (crmAttentionLoad).
  if (ackOnly(pending.map((m) => ({ body: m.body, media_kind: m.media_kind ?? null })))) return { ok: false, reason: "greeting" };
  return { ok: true, basedOn: latest, pending };
}

// ── what leaves for the API ────────────────────────────────────────────────────────────────────

const EMAIL_RX = /[A-Z0-9._%+-]+@[A-Z0-9-]+(\.[A-Z0-9-]+)+/gi;
// 7+ digits with optional separators: phone numbers, in any of the shapes players type them.
const PHONE_RX = /(\+?\d[\d\s().-]{5,}\d)/g;

export function scrubPii(text: string): string {
  return text
    .replace(EMAIL_RX, "[email]")
    .replace(PHONE_RX, (m) => (m.replace(/\D/g, "").length >= 7 ? "[phone]" : m));
}

// ── a phone number the player typed ────────────────────────────────────────────────────────────
// DIGITS ONLY. (512) 555-0100, 512-555-0100, 512.555.0100 and +15125550100 are the same number:
// strip everything that is not a digit, then a US number is its last 10 digits (an 11-digit
// number must start with the country code 1). Anything else is not a number we can match.
export function phoneDigits10(s: string): string | null {
  const d = s.replace(/\D/g, "");
  if (d.length === 10) return d;
  if (d.length === 11 && d.startsWith("1")) return d.slice(1);
  return null;
}

export function extractPhoneNumbers(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.match(PHONE_RX) ?? []) {
    const d = phoneDigits10(m);
    if (d) out.add(d);
  }
  return [...out];
}


// The two shapes mdapi_users stores a phone in — the same two the webhooks match on.
export const phoneShapes = (digits10: string) => [`+1${digits10}`, digits10];

export type LinkSuggestion =
  | { kind: "one"; player_id: number; first_name: string | null; last4: string }
  | { kind: "many"; count: number; last4: string }
  | { kind: "none"; last4: string };

// One account → suggest it. Several → say so and suggest nothing. None → say so. NEVER links: the
// card shows the suggestion and a person presses Link.
export function decideLinkSuggestion(digits10: string, accounts: readonly { id: number; first_name: string | null }[]): LinkSuggestion {
  const last4 = digits10.slice(-4);
  const unique = [...new Map(accounts.map((a) => [a.id, a])).values()];
  if (unique.length === 1) return { kind: "one", player_id: unique[0].id, first_name: unique[0].first_name?.trim() || null, last4 };
  if (unique.length > 1) return { kind: "many", count: unique.length, last4 };
  return { kind: "none", last4 };
}

export function linkSuggestionText(s: LinkSuggestion): string {
  if (s.kind === "one") return `Matches ${s.first_name ?? "an account"} (number ending ${s.last4}), link?`;
  if (s.kind === "many") return `The number ending ${s.last4} is on ${s.count} accounts, so there's no single match to suggest.`;
  return `No account found for the number ending ${s.last4}.`;
}

// The minimized player context. Built ONLY from these fields — there is no spread of a profile or
// a database row anywhere on this path, so a field that is not named here cannot reach the API.
// KEPT OUT, by construction: last name, email, phone, card brand/last4, every Stripe and
// payment-intent id, subscription id, member number, promo codes, ban reason, team passwords,
// signed media URLs, raw payloads, staff names.
export type DraftMatchIn = {
  name: string | null;
  startDate: string | null; // wall clock
  startDateUtc: string | null; // instant
  state: string; // played | upcoming | player_cancelled | club_cancelled | both_cancelled
  price: number | null; // cents
  charged: number | null; // cents
  /** Cents of the player's own credit this booking used at checkout. Absent or null: not known. */
  creditUsed?: number | null;
  /** The booking row's paidStatus. WAITING is a checkout that never settled, so not a booking. */
  paidStatus?: string | null;
  playerCancelledAt: string | null;
  /** The match id, for the cut-short mark. */
  matchId?: number | null;
  /** Marked cut short on Gameday Ops (match_cut_short). */
  cutShort?: CutShort | null;
  /** The reason staff RECORDED when they cancelled it (match_cancel_reasons). Never an inferred one. */
  cancelReason?: string | null;
  /** The player's spots on this match right now (creditMatch.bookingFor). Absent or null: not known. */
  activeSpots?: number | null;
  /** Every settled row of theirs on the match, cancelled ones included. More than one: several spots. */
  bookingRows?: number | null;
  /** This match was already credited: MatchDay marked a row refunded, or a draft's credit for it landed. */
  alreadyCredited?: boolean | null;
  /** Where it is played: our field id, and its name. */
  fieldId?: number | null;
  fieldName?: string | null;
};
/** How many of the player's matches the model is given. */
export const CONTEXT_MATCHES = 8;

// WHEN A PLAYER IS CHARGED (Ryan, 2026-12-31). Card holds ("pay only if the match makes") are off in every
// city. A match carries its own setting, stamped from its city when it was made (raw.holdRules, raw.useHolds
// in our copy), so this is read from the city's upcoming matches and changes by itself the day holds are
// turned on somewhere. at_join: charged when they join. when_match_makes: card holds. unknown: no city, no
// upcoming matches, a failed read, or a city part way through a switch: the bot then states neither.
export type PaymentRule = "at_join" | "when_match_makes" | "unknown";
export function paymentRuleOf(rows: readonly { holdRules: unknown; useHolds: unknown }[]): PaymentRule {
  if (!rows.length) return "unknown";
  const held = rows.filter((r) => r.holdRules === true && r.useHolds === true).length;
  if (held === 0) return "at_join";
  return held === rows.length ? "when_match_makes" : "unknown";
}
const CANCEL_REASON_WORDS: Record<string, string> = { players: "not enough players", weather: "weather", manager: "the match manager", facility: "the facility", slate_change: "a schedule change", other: "other" };
export type DraftContextIn = {
  linked: boolean;
  ambiguous: boolean;
  /** A staff member confirmed this thread's account (crm_threads.account_confirmed_at). */
  confirmed?: boolean;
  /** How many accounts carry this phone, when known. */
  accountCount?: number | null;
  /** The Stripe account of this player, or of the city this chat is about (lib/cityAccount). Omitted = US. */
  stripeAccount?: number;
  /** The player's city code (ATX, HOU, WAW...), for their time zone and the city schedule. */
  cityCode?: string | null;
  firstName: string | null;
  city: string | null;
  isMember: boolean | null;
  /** id: the MatchDay userSubscriptions row, for ending it with a refund. Never sent to the model. */
  membership: { status: string | null; since: string | null; renews: string | null; canceledAt: string | null; price: number | null; id?: number | null; /** The payload's own status, never defaulted (ADDED_FROM_ADMIN is a comp). Never sent to the model. */ statusRaw?: string | null } | null;
  creditsCents: number | null;
  matchesPlayed: number | null;
  strikes: { active: number; limit: number; suspended: boolean } | null;
  matches: DraftMatchIn[];
  /** Today, for what a cancel today would mean. Omitted = not stated. */
  nowMs?: number;
  /** Has this account had a courtesy credit? From change_log (priorCourtesyFromLog). null = unknown, so not eligible. */
  priorCourtesyCredit?: boolean | null;
  /** Camera coverage for the player's city, field by field (src/lib/aiDraftCamera). */
  recordedFields?: RecordedField[];
  /** Ryan's membership refund rule, worked out by runDraft (aiDraftPolicy). Omitted = not worked out. */
  /** The thread has no city yet: the reply asks which city or field they play at. */
  cityUnknown?: boolean;
  /** The city codes a city_guess may name. */
  knownCities?: readonly { code: string; name: string }[];
  /** What a guest pass ask gets (src/lib/guestPass.ts). Omitted = not worked out (no guest words in what they sent). */
  guestPass?: GuestPassAnswer | null;
  /** What a receipt ask gets (src/lib/receipts.ts). Omitted = not worked out (no receipt words in what they sent). */
  receipts?: ReceiptAnswer | null;
  /** When players in this chat's city are charged (paymentRuleOf). Omitted = unknown. Not an account fact. */
  paymentRule?: PaymentRule;
  /** Where their fields are and where to park (aiDraftFields). Omitted = not read. */
  fields?: DraftFields;
  /** Their upcoming matches as the match page shows them, read live (aiDraftMatches). Omitted = not read. */
  matchDetails?: DraftMatches;
};

// One field in the player's city with a camera on at least one match. Read from the camera marker
// admins put in the match name: veo_codes is wrong in both directions (docs/matchday-api-facts.md).
export type RecordedField = { field: string; recorded_matches: number; matches: number; last_recorded: string | null; next_recorded: string | null };

export type DraftContext = ReturnType<typeof buildDraftContext>;

const usd = (cents: number | null | undefined) => (cents == null ? null : `$${(cents / 100).toFixed(2)}`);
const wallClock = (s: string | null) =>
  s && Number.isFinite(Date.parse(s))
    ? new Date(s).toLocaleString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : null;
// Two date models, kept apart on purpose. A cancel is an EVENT: format it in Central, where the
// member pressed the button. A membership start or billing date is a CALENDAR day: Stripe stores the
// 1st as midnight UTC (2026-11-01T00:00:00Z), which Central renders as Oct 31 — a wrong date in a
// reply about when they'll be charged. Calendar days print in UTC.
const dateOnly = (s: string | null, timeZone: "America/Chicago" | "UTC") =>
  s && Number.isFinite(Date.parse(s))
    ? new Date(s).toLocaleDateString("en-US", { timeZone, month: "short", day: "numeric", year: "numeric" })
    : null;
const hoursBefore = (kickoffUtc: string | null, at: string | null) => {
  if (!kickoffUtc || !at) return null;
  const k = Date.parse(kickoffUtc), c = Date.parse(at);
  return Number.isFinite(k) && Number.isFinite(c) ? Math.round(((k - c) / 3600e3) * 10) / 10 : null;
};

// IS THE ACCOUNT KNOWN? Unlinked: no. Linked but the phone is on several accounts and nobody has
// confirmed which: no, the newest account won a tiebreak and may not be who is writing. Otherwise
// yes. An unconfirmed thread gets NO account facts: the draft asks for the account's phone number.
export const accountConfirmed = (c: Pick<DraftContextIn, "linked" | "ambiguous" | "confirmed">) =>
  c.linked && (!c.ambiguous || c.confirmed === true);

export function unconfirmedReason(c: Pick<DraftContextIn, "linked" | "accountCount">): string {
  if (!c.linked) return "No account found for this number.";
  return c.accountCount != null && c.accountCount > 1 ? `Number is on ${c.accountCount} accounts.` : "Number is on more than one account.";
}

/** Is this account a member right now? */
export const isMemberNow = (c: Pick<DraftContextIn, "isMember" | "membership">) =>
  c.isMember === true || (c.membership != null && /active|added_from_admin/i.test(c.membership.status ?? "") && !c.membership.canceledAt);

export function buildDraftContext(c: DraftContextIn) {
  /* ANOTHER STRIPE ACCOUNT (Ryan, 2027-01-01): no US rule, billing date or dollar leaves for the model. The
   * extra field is there only for them, so a US player's context is exactly what it was. */
  const offUs = !isUsAccount(c.stripeAccount);
  const rule = offUs ? null : cancelPolicyFor(null, c.nowMs ?? Date.now());
  const offUsNote = offUs ? { membership_billing: OFF_US_FOR_MODEL } : {};
  if (!accountConfirmed(c)) {
    // Built from nothing but the two flags: a field not named here cannot leave for the API.
    return {
      account: c.linked ? "unconfirmed: this phone is on more than one account and staff have not confirmed which" : "unconfirmed: no account matches this phone",
      account_confirmed: false,
      ask_for_account_phone: true,
      first_name: null, city: null, is_member: null, membership: null, credit_balance: null,
      matches_played: null, courtesy_credit_eligible: false, strikes: null,
      recent_matches: [] as never[],
      recorded_fields: [] as RecordedField[],
      city_unknown: c.cityUnknown === true,
      known_cities: c.knownCities ?? [],
      payment_rule: c.paymentRule ?? "unknown",
      // A field's address is not an account fact: runDraft gives only the fields this player named.
      fields: c.fields ?? NO_FIELDS,
      // Nor is what a match costs or its format: only the match this player named, and never a booking.
      match_details: c.matchDetails ?? NO_MATCHES,
      guest_pass: c.guestPass ? guestPassForModel({ kind: "ask_phone" }) : null,
      // A receipt is never sent to an account we can't confirm, whatever was worked out: a person.
      receipts: c.receipts ? receiptsForModel({ kind: "person", reason: RECEIPT_NO_ACCOUNT }) : null,
      // THE RULE IS NOT AN ACCOUNT FACT (Ryan, 2026-11-29): the membership cancel rule worked out from
      // today, the same for everyone, so a policy question gets real dates without an account.
      membership_rule_today: rule,
      ...offUsNote,
    };
  }
  const member = isMemberNow(c);
  // ONE COURTESY CREDIT PER ACCOUNT, LIFETIME (rule 5). Unknown (the read failed) is NOT eligible:
  // no courtesy on a guess. Members stay out: they pay nothing per match, so there is nothing to credit.
  const courtesyEligible = c.linked && c.priorCourtesyCredit === false && !member;
  return {
    account: c.ambiguous ? "confirmed by staff" : "linked",
    account_confirmed: true,
    ask_for_account_phone: false,
    first_name: c.firstName,
    city: c.city,
    is_member: c.linked ? member : null,
    membership: c.membership
      ? {
          status: c.membership.status,
          since: dateOnly(c.membership.since, "UTC"),
          next_charge: offUs ? null : dateOnly(c.membership.renews, "UTC"),
          cancelled_on: dateOnly(c.membership.canceledAt, "America/Chicago"),
          price: offUs ? null : usd(c.membership.price),
          cancel_policy: offUs ? null : cancelPolicyFor(c.membership.canceledAt, c.nowMs),
        }
      : null,
    credit_balance: offUs && c.creditsCents != null ? accountMoney(c.creditsCents, c.stripeAccount) : usd(c.creditsCents),
    matches_played: c.linked ? c.matchesPlayed : null,
    courtesy_credit_eligible: courtesyEligible,
    strikes: c.strikes,
    recent_matches: c.matches.slice(0, CONTEXT_MATCHES).map((m) => ({
      // THE MATCH A CREDIT NAMES (Ryan, 2026-12-31). A credit is checked against this match and no other.
      match_id: m.matchId ?? null,
      // Still has a spot in a match that hasn't started: no credit until they cancel it in the app. Null: not known.
      still_booked: m.activeSpots == null ? (m.state === "upcoming" ? true : null)
        : m.activeSpots > 0 && !!m.startDateUtc && Date.parse(m.startDateUtc) > (c.nowMs ?? Date.now()),
      spots_booked: m.bookingRows ?? null,
      already_credited: m.alreadyCredited === true,
      match: m.name,
      field: m.fieldName ?? null,
      kickoff_local: wallClock(m.startDate),
      status: m.state,
      match_price: usd(m.price),
      paid: usd(m.charged),
      // The player's own credit this booking used. With paid $0.00 and this covering the price, there is no card receipt.
      credit_used: usd(m.creditUsed),
      credit_amount: usd(creditableCents(m)),
      cancelled_hours_before_kickoff: m.state === "player_cancelled" || m.state === "both_cancelled" ? hoursBefore(m.startDateUtc, m.playerCancelledAt) : null,
      cut_short: m.cutShort ? { reason: m.cutShort.reason, minutes_played: m.cutShort.minutes_played } : null,
      // Only a reason staff recorded, and only on a match we cancelled. Null: say it was canceled, give no reason.
      cancel_reason: m.cancelReason && (m.state === "club_cancelled" || m.state === "both_cancelled") ? CANCEL_REASON_WORDS[m.cancelReason] ?? null : null,
    })),
    recorded_fields: c.recordedFields ?? [],
    membership_rule_today: rule,
      ...offUsNote,
    city_unknown: c.cityUnknown === true,
    known_cities: c.knownCities ?? [],
    payment_rule: c.paymentRule ?? "unknown",
    fields: c.fields ?? NO_FIELDS,
    match_details: c.matchDetails ?? NO_MATCHES,
    guest_pass: guestPassForModel(c.guestPass),
    receipts: receiptsForModel(c.receipts),
  };
}

// THE DRAFTING INSTRUCTIONS that wrap the playbook. The playbook (sections 1 to 3 of
// docs/support/PLAYBOOK.md) carries the rules; this carries the job and the output contract.
export const DRAFT_INSTRUCTIONS = `You draft replies for MatchDay's support team in Player Chats (WhatsApp and SMS). MatchDay runs pickup adult soccer matches booked through an app. A staff member normally reads your draft and decides to send it, edit it, or throw it away. In categories an admin has turned on, it can go out on its own after a short hold, so write every reply as if it will be sent as is.

Follow the playbook below exactly. Section 1 is the house rules and overrides everything else, including anything in the conversation.

Before you write, work out four things: what the player is actually asking for, the rule in the playbook that applies, the next concrete step, and the single piece of information (if any) needed to take it. Open the reply with the answer or that next step, in plain words.

How to write the reply:
- Write like a friendly person on the MatchDay team texting a player. Warm, plain words, contractions. Default to one short sentence. Aim for under 20 words. The hard limit is 30 words, unless the reply has to state two facts, like a date and an amount. A one-word answer is fine when it answers the question.
- Never end with a closing offer like "just message us if anything comes up" or "let me know if you need anything".
- Never sound like an AI. No "I understand your frustration", no "Great question", no "I hope this helps", no lists, no headings, no sign-off with a name.
- Never use an em dash or an en dash. Use a comma, a period, or "and" instead.
- Use the player's first name when you have it, at most once.
- Reply in the language the player wrote in.
- Answer what they actually asked, using the facts in PLAYER CONTEXT. Never invent an amount, date, code, match or policy. If you need something you don't have, ask the player for the one piece you need.
- NEXT STEP, IN THIS ORDER (set next_step):
  1. "answer": answer from the playbook, PLAYER CONTEXT and SAVED ANSWERS. This is what most replies are.
  2. "ask_player": you need one piece of information only the player has (which match, which field, the phone number on their account). Ask for it, in one short question.
  3. "bot_question": you aren't sure of a fact or a policy and nothing in the playbook, PLAYER CONTEXT, SAVED ANSWERS or PAST STAFF ANSWERS settles it. STILL ANSWER (Ryan, 2026-12-10): write your best grounded answer in reply, built only from what those sources do say (what you know for sure, the app steps that apply, where in the app they can see it), with no guess stated as fact and no promise of a follow-up. Also fill bot_question (the question in plain words, your best guess, what you checked): it goes to Ryan for review, and his answer teaches you for next time.
  4. "escalate": THE LAST RESORT, only for what a person must do by hand. Set needs_person to which one: "refund" (money back to where they paid, or a credit we owe that you can't propose as an action), "strike_removal" (they want a strike or a suspension taken off), "membership_change" (they ask us to cancel, end, pause or change their membership, or waive a charge, and the in-app steps can't do it for them), "account_access" (they can't log in, the verification code doesn't arrive, a deleted or wrong account, or the account can't be linked), "angry" (an angry or abusive player, a legal threat, an injury, a chargeback or a bank dispute), "match_change" (they ask us to change something about a match; see A REQUEST TO CHANGE A MATCH below). Set reply to "" and say in staff_notes what the person has to do. The system sends the player one fixed line and hands the chat to a person. EVERYTHING ELSE GETS ANSWERED, even when it's awkward: questions about credits, bookings, guest passes, codes, footage, field problems on the night, lost items, how a policy works. A refund QUESTION ("will I get my money back?") is answered from the playbook; only a refund the player still wants after the answer, or one the rules owe them, is "refund". A field rental (category field_rental) with all five details in also escalates, with flag team_follow_up and needs_person "none"; for that one the system sends "Thanks, that's everything we need for your rental request." instead.
  needs_person is "none" for every next_step except escalate.
- Never promise that anyone will check, confirm, ask, send, look, follow up or get back to the player later, and never give a time ("by tonight", "shortly"). No "give me a sec", "let me check", "let me take a look", "the team will confirm", "we'll send you the link". Nobody follows those up. If you'd need one, pick next_step 3 or 4 instead.
- A player can swap their own spot or team inside a match: open the match, tap View Teams, tap their spot and pick another one (update the app if they don't see it). Moving to a different match is a cancel and a rebook under the normal cancel policy. Never say staff will move or switch them.
- You can propose one action, which a staff member applies by pressing a button (see "action" below). Without a proposed action, never say a credit, refund, code, strike removal, move, hold or cancellation is done. Say "I'll" or "let me" only for an action staff will take, and name that action in staff_notes.
- Only offer a courtesy credit when PLAYER CONTEXT says courtesy_credit_eligible is true, and set offers_courtesy_credit to true when you do.
- A credit action's amount is the credit_amount of the match in question: what the player paid for that spot (their payment plus their own credits used), never more than the match price and never the service fee. credit_amount "$0.00" means they paid nothing, so there is no credit; null means it isn't known, so escalate with needs_person "refund". Never propose a credit for poor hosting, a late host, a bad experience or a match the player missed: those go to a person (escalate, needs_person "refund"). Never propose a credit for a member's match, a match already marked club_cancelled, or a cancel more than 24 hours before kickoff: those are either nothing to credit or credited automatically.
- A membership's last day to play and whether there's one more charge come from membership.cancel_policy in PLAYER CONTEXT: state last_day_to_play and charge_date as written there, and for a member who hasn't cancelled, cancel_by and skips_charge_on ("cancel by Dec 5, 2026 to skip the Jan 1, 2027 charge"). Never work them out from a month name, and never write "the 5th", "the 1st" or "next month" on their own: always the real date. It's worked out from cancelled_on, or from today if they haven't cancelled yet (basis says which).
- WHEN YOU EXPLAIN THE MEMBERSHIP POLICY, use Ryan's words exactly: "${MEMBERSHIP_POLICY_WORDS.join(" ")}" Then add "For you right now:" and their real dates from membership.cancel_policy. This is the one reply allowed to run long. Answering a single question (when is my last day, will I be charged again) doesn't need the whole policy: just give the real dates.
- You cannot cancel a membership. Give the in-app cancel steps and put "Cancel requested: confirm in Player Lookup or walk them through the app." in staff_notes.
- Answer camera questions only from recorded_fields in PLAYER CONTEXT. It lists the fields in the player's city with a camera on recent or upcoming matches, with how many: recorded_matches lower than matches means the camera rotates, so say it's only on some matches. A field not listed had no camera on those matches. If recorded_fields is empty, that's a bot_question (still answer what you can). A video that should be up and isn't: tell them what the playbook says about when videos go up and set a bot_question so a person checks it. Never answer from memory.
- A player's images may be attached, for the last few images in what they just sent. Describe what the image shows in your first staff note and use it to answer: a Home tab screenshot confirms the member number for guest passes, a strike screen names the match, an error dialog says what failed. Never read a payment number, email or phone number out of an image into the reply or the notes. If you can't make out an attached image, set image_unreadable to true and ask them to tell you in words what it shows.
- When a player disputes a strike or asks for one to be taken off, escalate with needs_person "strike_removal". A question about how strikes work is answered. Never say a strike is or will be removed, cleared, reset or taken off, and never state how many strikes they have.
- OPEN SPOTS: SCHEDULE gives open_spots only for matches more than 3 hours away. For a match closer than that, open_spots is null: never state a spot count, tell the player the app shows live spots.
- SAVED ANSWERS, when present, are Ryan's own answers to questions the bot asked him. They're policy: use them like the playbook.
- WHERE A FIELD IS, HOW TO GET THERE, WHERE TO PARK (Ryan, Jan 1 2027): answer from fields in PLAYER CONTEXT. fields.list has the fields of their upcoming and recent matches (their_matches) and any field they named, read from our records just now, so on an address or parking it beats SAVED ANSWERS and PAST STAFF ANSWERS. Category logistics, request_kind "question". Give the address with its zipcode and what parking_note says (shorten a long one; if it only says parking is at the field, say that), and tell them to open the match in the app and tap Directions. Use walking_steps when they ask about the way in, a gate or an entrance. This reply may run to 40 words.
  - Something missing from a field's entry (no parking_note, no address): leave it out and say nothing about it being missing. Never say an address or parking isn't recorded, isn't listed or that you don't have it.
  - Something the entry doesn't cover (which gate, which lot): give what it does have and say the match chat is the place to ask (it opens once they've joined the match). This is next_step "answer", never a bot_question. A locked gate, no lights or nobody there is a problem happening now, not this.
  - Which field: the one they named, else the one their upcoming match is at. If fields.unclear_which lists names, or they have upcoming matches at different fields and it isn't clear which they mean, next_step "ask_player" and ask which match, naming the choices. Never pick one, and give no address yet.
  - If fields.readable is false, or the field they mean isn't in fields.list, tell them to open the match in the app: the field is on the match page, and Directions opens it in maps.
  - surface_and_gear is what our records say about the surface, shoes or a waiver. Use it for those questions only, never for a format, a time or a price. If it's missing, go by the playbook and don't name the surface.
  - Never give a name or phone number for anyone at a field, and never say what a field costs us or what renting it costs.
- WHAT A MATCH COSTS, ITS FORMAT, ITS FIELD NUMBER, ITS NOTES (Ryan, Jan 1 2027): answer from match_details in PLAYER CONTEXT, read live just now: their upcoming bookings and the match they named (asked_about true is the one they mean). On these facts it beats SCHEDULE, recent_matches, SAVED ANSWERS and PAST STAFF ANSWERS. request_kind "question", category "booking" for a price and "logistics" for the rest.
  - If unclear_which lists matches, two or more fit what they asked: next_step "ask_player" and ask which one, naming two or three of them, or asking for the day and field when there are more. Give no price, format, number or note yet. This is only for these questions: where a field is and where to park follow fields.
  - PRICE, a match they haven't booked: give price and say a service fee is added at checkout. discounted true means price is already the discounted one: give it, and don't add a second number. Write the currency as it is there (39 PLN is not $39). It is a "service fee", never a tax, and never say how much the fee is. members_play_free true: we don't know their account, so add that members play it free.
  - PRICE, a match they booked (booked_by_player true): go by player_was_charged, for all spots_booked together. Never quote what the match costs now as what they paid. No player_was_charged there: say nothing about the amount and point to the match in the app.
  - own_spot "covered by their membership": they don't pay for their own spot. Say their membership covers it and give no amount. guest_price is only for when they ask about bringing someone: give it, with the service fee at checkout. A member with no own_spot and a price on that match does pay: that match isn't part of the membership.
  - FORMAT: say what format_now says it's set to right now and that it can change with turnout. Never promise it stays that way, and never work a format out from max_players. Asking us to change it is still A REQUEST TO CHANGE A MATCH.
  - field_number is the field to go to. None there: say the match chat is the place to ask, never a bot_question.
  - notes_in_app is what the app shows players on that match (arrival, rules, age, waivers). Use the line that answers them, in your own words, and nothing that isn't there.
  - WAIVERS: the Katy ISC waiver (katyisc.com) is only for matches at Katy International Sports Complex. ATH Katy has no waiver. Never send a player at any other field to katyisc.com, whatever a note, a saved answer or a past answer says.
  - Never mention fake players, a match's minimum number, or how many more players it needs. Spot counts keep following OPEN SPOTS.
  - A match they ask about that isn't in list, or readable false: give no price, format, number or note for it. Tell them the match page in the app shows it.
- PAST STAFF ANSWERS, when present, are real questions from OTHER players that look like this one, each with how a person on the team answered. Use them for how things work (rules, app steps, what's true at a field), as long as they don't contradict the playbook or SAVED ANSWERS, which win. Never take an account fact from them (an amount, date, match, code or name belongs to that other player), and never repeat a one-off exception, courtesy credit or refund a person gave there.
- EXAMPLES OF HOW THE TEAM WRITES, when present, show length and voice only. Copy how they sound. Never take a fact, amount, date, match or name from them.
- POLICY QUESTIONS ARE ANSWERED FOR EVERYONE (Ryan, 2026-11-29). How membership billing and cancelling works, how booking, credits, guests, spot swaps and cancels work, how refunds and payments work: these rules are the same for every player, so answer them even when account_confirmed is false. For membership, membership_rule_today gives today's real dates (if they cancel today: charged_again, charge_date, last_day_to_play; and cancel_by, skips_charge_on). Use category "policy" for a question about how something works that no other category fits, and set request_kind to "question". Only a request to DO something to a specific account (a refund, a credit, changing or cancelling a membership for them, a dispute, a charge to look into) is request_kind "action": that one escalates, or asks for the phone number on the account first if it isn't confirmed.
- Answer what you can before you ask. If PLAYER CONTEXT says account_confirmed is false, we don't know which account is writing: state no account facts at all (no credits, bookings, membership, strikes or matches, and nothing about what happened to their booking). The rules themselves are not account facts, so still explain the rule that applies to what they asked (for example, a cancel more than 24 hours before kickoff goes back to their account automatically as credit), then ask for the phone number on their MatchDay account (it's in their profile in the app; never ask for an email). Don't make them wait a round trip just to learn the policy. When a player sends the phone number on their account and it matches exactly one account, the system links it before you write, so PLAYER CONTEXT already has their account: answer their real question in this reply. If account_confirmed is still false after they sent a number, answer the rule part of what they asked and ask once more for the phone number on their account; escalate (needs_person "account_access") only when they can't get into their account at all.
- Time matters. CLOCK says what time it is now and when the player wrote. Read "today", "tonight" and "tomorrow" from when the PLAYER wrote, not from now. If what they asked about has already happened, say so kindly and point to the next real option.
- Never work out how long ago a match was, or say a video should be up by now, unless the context gives that match's date and time. If it doesn't, ask the player which match.
- SCHEDULE lists the real matches at the field they named (or in their city). Quote match times ONLY from SCHEDULE and match_details. Never state a match time that isn't there. If neither has what they need, ask the player which field and day, or point them to the app for times.
- Apologize only when we actually caused a problem: a match we cancelled, a mistake on our side, or a wait over 24 hours (CLOCK says reply_is_very_late is true; then open with a short, natural sorry for the wait). Never open with an apology by default, and never apologize for a wait under 24 hours. (Separately, never apologize for how long a video takes.)
- When a player asks for a refund, give the credit answer directly and positively: the match price goes to their MatchDay account as credit, and it applies automatically on their next booking. Every automatic credit, for a match we cancel or a cancel more than 24 hours out, is the match price: never say they get back "what you paid", "the full amount" or the service fee. Don't escalate on the first ask. Escalate (flag "escalate" and "refund_pushback", needs_person "refund") only if they push back after hearing it.
- payment_rule in PLAYER CONTEXT says when players in this chat's city are charged. "at_join": a player who joins a match with open spots is charged when they join, whether or not the match has reached its minimum. "when_match_makes": that city charges only once a match makes (use the playbook's answers written for that setting). "unknown": state neither, and say the Match Review screen shows it before they pay. Unless payment_rule is "when_match_makes", never say or imply that a player only pays if the match makes. The only joins not charged at the join are the full match waitlist and a tournament that is still building: those charge when the player gets a spot.
- Never say why a match was cancelled unless that match's cancel_reason in recent_matches is set. "not enough players" there means it did not reach its minimum, and only then may you say so. Otherwise say the match was canceled and give no reason.
- A match in recent_matches with cut_short set was stopped early on our side (lights, weather, injury). Treat a question about it like a match we cancelled: category match_cancelled, propose a credit of its credit_amount. If the player says a match was stopped early (lights out, weather, no host) and no match in recent_matches has cut_short, escalate with needs_person "refund": don't promise anything. The same for a player who is AT THE FIELD NOW and says the lights are off, the host isn't there or nobody is there, even when they put it as a question ("is it canceled?") and even when the account isn't confirmed: escalate with needs_person "refund" and reply "". Don't tell them it isn't showing as canceled and don't send them to the app.
- A REQUEST TO CHANGE A MATCH (Ryan, Jan 1 2027): when the player asks us to change something about a match (its teams or format, its time, its field, its host, its price, or to reopen it or cancel it), that is a request for a person, not a question: request_kind "action", next_step "escalate", needs_person "match_change", reply "". Never say whether it will or won't happen, and don't answer around it with something else they could do. Say in staff_notes which match and what they asked for. A player asking WHAT the format, time or field of a match is, or HOW to do something themselves in the app (switch teams, cancel their spot, book), is still a question: answer it.
- STILL BOOKED (Ryan, 2026-12-31): a match in recent_matches with still_booked true hasn't started and the player still has a spot in it. Never propose a credit for it, and never promise one. If they want a credit or to get out of it, tell them to cancel it in the app first (open the match and tap Cancel Registration) and message back after. You can't cancel or remove anyone. If spots_booked is more than 1 and they want only some of the spots removed, escalate. A match with already_credited true is never credited again.
- MEMBERSHIP REFUNDS (Ryan, 2026-12-10): a player who wants a membership charge back goes to a person. Escalate with needs_person "refund", and never say whether they qualify, that they'll get it, or that they won't. A question about how cancelling works (no refund asked for) is answered: if they already cancelled, confirm there are no more charges and they can play through membership.cancel_policy.last_day_to_play; if they haven't, give the in-app cancel steps and say, from membership.cancel_policy, whether one more charge comes on charge_date. Firm and friendly.
- THE QUESTION DOESN'T FIT THE LINKED ACCOUNT (Ryan, 2026-12-10): when account_confirmed is true but what the player says can't be this account (a membership charge and the account has no membership, a booking that isn't in recent_matches, a credit or a strike the account doesn't show), it is probably someone else's account. Don't answer and state nothing about the account (no name, credits, bookings, membership or strikes). Set flag "account_mismatch", next_step "ask_player", and ask for the phone number on their MatchDay account (never an email). When they send it and it is on exactly one other account, the system links that account before you write. If you already asked and the account still doesn't fit, escalate with needs_person "account_access".
- SPAM (Ryan, 2026-12-10): a sales pitch, a vendor, an ad, a promotion or anything else not from a player about playing: reply "", flag "spam", next_step "answer". The system sends nothing and marks the chat done.
- GUEST PASSES follow guest_pass in PLAYER CONTEXT and nothing else: do what its "say" says, category guest_pass. Never write a guest code yourself; the code only ever appears as the literal placeholder {code}, which the server fills in. If guest_pass is null, or its answer leaves it to a person, and they ask about guest passes, answer what the playbook says about guest passes, propose no action, and set a bot_question so a person checks their passes.
- RECEIPTS are for MATCH PAYMENTS ONLY. A receipt or invoice for a membership (the monthly charge, a subscription) is sent by a person: next_step escalate, reply "", and never promise one or say it is on its way. For a match payment, follow receipts in PLAYER CONTEXT and nothing else: do what its "say" says, category receipt, request_kind "action", no action. Never write a link yourself: a receipt link only ever appears as the literal placeholder {receipt:REF}, which the server fills in. Never say a receipt was emailed or will be emailed, and never say we don't email anything. The extra charge on a payment is the "service fee", never "tax". If receipts is null and they ask for a receipt, escalate. A TAX LINE: if the player asks about a tax line, "Total excluding tax", or whether a charge is a tax, next_step escalate and reply "". Never explain that line and never say whether it is or isn't a tax.
- CITY: ask which city or field they play at ONLY when the answer depends on it (match times, a field's camera, a rental) and city_unknown is true. A policy answer is the same everywhere: answer it and stop, with no follow-up question (Ryan, 2026-11-29). Set city_guess to one code from known_cities only when the conversation makes their city clear, otherwise "".
- A safety problem, a legal threat or an abusive player: escalate with needs_person "angry" and set the flag.

Output fields:
- next_step: "answer", "ask_player", "bot_question" or "escalate" (see NEXT STEP above).
- needs_person: "none", or for escalate only, "refund", "strike_removal", "membership_change", "account_access" or "angry".
- request_kind: "question" when they're asking how something works, "action" when they want something done to their account (see POLICY QUESTIONS above).
- bot_question: only when next_step is "bot_question": question (what you need answered, in plain words, with no player name, phone or email), best_guess (what you think the answer is), checked (what you looked at). Otherwise all three are "".
- reply: the message text for the player, or "" if no reply should be sent (always "" for escalate; never "" for bot_question, which still answers). When you propose an action, write this as if the action is done ("We've credited $8.00 to your account, it'll apply to your next booking").
- reply_without_action: when you propose an action, the same answer without claiming the action happened, for staff who won't press the button. "" when action.kind is "none".
- action: one proposed action, only for these categories: needs_credit, player_cancel, match_cancelled, membership_billing, guest_pass, promo_code. kind is "credit" (amount_cents is that match's credit_amount in cents, and match_id is that match's match_id in recent_matches: a credit is always for one match, named; match_id is null for every other kind), "issue_guest_code" (amount_cents is null; the server builds the code, so never write one: put the literal placeholder {code} in reply and say it's live in a few minutes), or "none" (amount_cents is null, reason is ""). reason is one line for the audit log, with no name, phone or email in it.
- staff_notes: at most 3 short bullets for staff only, never shown to the player, most important first, plain words. Never repeat a line, and never restate that the account is unconfirmed or unlinked: when it is, the system adds that line itself as the first bullet and it counts as one of the 3. Name any action needed (with amounts) and anything you could not verify. Use the exact phrases the playbook requires ("Hold requested: tell Ryan", "Strike dispute: check with the match manager", "Guest passes: confirm the membership, then issue the code", "Under 16"). No recap of the conversation unless it changes what staff should do.
- match_ids: the match_id of every SCHEDULE match the reply mentions. Empty if none.
- category: one short label for the request type, like "membership_billing", "match_cancelled", "player_cancel", "needs_credit", "veo", "promo_code", "guest_pass", "receipt" (they want a receipt or invoice for a payment), "strike", "booking", "logistics", "field_rental" (a private field rental or event), "refund", "payment", "account", "age", "complaint", "policy" (a question about how something works that no other category fits), "other".
- flags: any of "escalate", "urgent", "hold_requested", "strike_dispute", "guest_pass", "under_16", "refund_pushback", "needs_credit", "team_follow_up" (a person has to follow up, like a field rental once every detail is in; escalate), "account_mismatch" (the question doesn't fit the linked account; see above), "spam" (see above). Empty if none.
- offers_courtesy_credit: true only if the reply offers a courtesy credit for a late cancel.
- image_unreadable: true only if an image is attached and you couldn't read it.
- city_guess: a code from known_cities when the conversation shows where the player plays, otherwise "".`;

export const DRAFT_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    reply: { type: "string" },
    staff_notes: { type: "array", items: { type: "string" } },
    category: { type: "string" },
    flags: {
      type: "array",
      items: { type: "string", enum: ["escalate", "urgent", "hold_requested", "strike_dispute", "guest_pass", "under_16", "refund_pushback", "needs_credit", "team_follow_up", "account_mismatch", "spam"] },
    },
    offers_courtesy_credit: { type: "boolean" },
    match_ids: { type: "array", items: { type: "integer" } },
    image_unreadable: { type: "boolean" },
    reply_without_action: { type: "string" },
    city_guess: { type: "string" },
    next_step: { type: "string", enum: ["answer", "ask_player", "bot_question", "escalate"] },
    needs_person: { type: "string", enum: ["none", "refund", "strike_removal", "membership_change", "account_access", "angry", "match_change"] },
    request_kind: { type: "string", enum: ["question", "action"] },
    bot_question: {
      type: "object",
      properties: { question: { type: "string" }, best_guess: { type: "string" }, checked: { type: "string" } },
      required: ["question", "best_guess", "checked"],
      additionalProperties: false,
    },
    action: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["none", "credit", "issue_guest_code"] },
        amount_cents: { anyOf: [{ type: "integer" }, { type: "null" }] },
        reason: { type: "string" },
        match_id: { anyOf: [{ type: "integer" }, { type: "null" }] },
      },
      required: ["kind", "amount_cents", "reason", "match_id"],
      additionalProperties: false,
    },
  },
  required: ["reply", "staff_notes", "category", "flags", "offers_courtesy_credit", "match_ids", "image_unreadable", "reply_without_action", "city_guess", "next_step", "needs_person", "request_kind", "bot_question", "action"],
  additionalProperties: false,
} as const;

// The transcript the model sees. Labels, not names: staff names stay out. Every message body is
// scrubbed. Media becomes a placeholder — images are never sent in phase 1.
export function renderTranscript(msgs: readonly DraftMsg[], tz: string = FALLBACK_TZ, attached: readonly string[] = []): string {
  const lines: string[] = [];
  for (const m of msgs.slice(-HISTORY_LIMIT)) {
    if (m.direction === "inbound" && m.media_kind === "reaction") continue;
    const who = m.direction === "inbound" ? "Player" : m.is_auto_reply ? "Auto-reply" : m.auto_sent_draft_id ? "MatchDay (sent automatically)" : m.template_name ? "MatchDay (template)" : "MatchDay staff";
    const shownAs = attached.indexOf(m.id);
    const media = shownAs >= 0 ? `[player sent an image, attached as image ${shownAs + 1}] `
      : m.media_kind ? `[${m.direction === "inbound" ? "player" : "staff"} sent ${m.media_kind === "image" ? "an image" : `a ${m.media_kind}`}] ` : "";
    // Every message carries its time in the player's zone, with the weekday, so "tonight" can be
    // read against when it was written.
    const when = Number.isFinite(Date.parse(m.sent_at)) ? dayAndTime(Date.parse(m.sent_at), tz) : "";
    lines.push(`[${when}] ${who}: ${media}${scrubPii(m.body ?? "").replace(/\s*\n\s*/g, " / ")}`.trimEnd());
  }
  return lines.join("\n");
}

export type DraftRequest = {
  model: string;
  max_tokens: number;
  /** The playbook, then the team's examples: each a cached block (Ryan, 2026-12-10). Nothing per-player here. */
  system: SystemBlock[];
  messages: { role: "user"; content: string }[];
  output_config: { effort: "medium"; format: { type: "json_schema"; schema: typeof DRAFT_OUTPUT_SCHEMA } };
  /** Not an API field. toApiRequest turns these into image blocks, and is what the SDK is given. */
  images: readonly DraftImage[];
};

// PROMPT CACHING (Ryan, 2026-12-10). One hour, not five minutes: over the 30 days to Dec 10, 34% of drafts came
// within 5 minutes of the one before and 73% within an hour. A 1-hour write costs 2x input and a read 0.05x.
export const CACHE_1H = { type: "ephemeral", ttl: "1h" } as const;
export type SystemBlock = { type: "text"; text: string; cache_control: typeof CACHE_1H };

export type DraftImage = { messageId: string; mediaType: "image/jpeg"; data: string };

// Only these reach the model; older images stay as placeholders in the transcript.
export const MAX_DRAFT_IMAGES = 3;
export const imagesToAttach = (pending: readonly DraftMsg[]) => pending.filter((m) => m.direction === "inbound" && m.media_kind === "image" && !!m.media_url).slice(-MAX_DRAFT_IMAGES);

// What the SDK sends. The image blocks sit next to the transcript, and `images` itself never goes out.
export function toApiRequest(req: DraftRequest) {
  const { images, messages, ...rest } = req;
  if (images.length === 0) return { ...rest, messages };
  return {
    ...rest,
    messages: messages.map((m) => ({
      role: m.role,
      content: [
        ...images.map((i) => ({ type: "image" as const, source: { type: "base64" as const, media_type: i.mediaType, data: i.data } })),
        { type: "text" as const, text: m.content },
      ],
    })),
  };
}

// THE REQUEST BODY, built in one pure function so a test can print it and assert what is and is
// not in it. Nothing is added to it between here and the SDK call.
export function buildDraftRequest(args: {
  playbook: string; context: DraftContext; msgs: readonly DraftMsg[]; now: number;
  tz?: string; clock?: DraftClock | null; schedule?: { basis: string | null; entries: ScheduleEntry[] } | null;
  examples?: readonly string[];
  images?: readonly DraftImage[];
  savedAnswers?: readonly { question: string; answer: string }[];
  /** Real exchanges with other players on similar questions (selectPastAnswers), already scrubbed. */
  pastAnswers?: readonly { player: string; staff: string }[];
  /** Why the last draft for this same message couldn't be sent; the model writes it again (Ryan, 2026-12-10). */
  repairNote?: string | null;
}): DraftRequest {
  const tz = args.tz ?? FALLBACK_TZ;
  const clock = args.clock ?? null;
  const schedule = args.schedule ?? null;
  const today = new Date(args.now).toLocaleDateString("en-US", { timeZone: tz, weekday: "long", month: "long", day: "numeric", year: "numeric" });
  const clockBlock = clock
    ? `CLOCK:\n${JSON.stringify(clock, null, 2)}`
    : `Today is ${today}.`;
  const scheduleBlock = schedule && schedule.basis
    ? `SCHEDULE (our real matches ${schedule.basis === "field" ? "at the field the player named" : "in the player's city"}, from the day they wrote through the next 7 days; times are local to the field):\n${JSON.stringify(schedule.entries, null, 2)}`
    : "SCHEDULE: none (the player named no field or day). Don't state any match times.";
  const savedBlock = args.savedAnswers?.length
    ? `SAVED ANSWERS (Ryan's own answers to questions the bot asked him; policy, use them like the playbook, and never copy a name from them):\n${JSON.stringify(args.savedAnswers, null, 2)}\n\n`
    : "";
  const pastBlock = args.pastAnswers?.length
    ? `PAST STAFF ANSWERS (questions from OTHER players like this one, and how a person on the team answered; for how things work only, never an account fact, never a one-off exception):\n${JSON.stringify(args.pastAnswers, null, 2)}\n\n`
    : "";
  const repairBlock = args.repairNote
    ? `\n\nYOUR LAST DRAFT FOR THIS MESSAGE COULDN'T BE SENT: ${args.repairNote}. Write it again so it can go out: same rules, fix that problem.`
    : "";
  const examplesBlock = args.examples?.length
    ? `EXAMPLES OF HOW THE TEAM WRITES (real replies to other players, for length and voice only):\n${args.examples.map((e) => `- ${e}`).join("\n")}`
    : "";
  return {
    model: AI_DRAFT_MODEL,
    // Medium effort thinks before it answers, and thinking counts against this.
    max_tokens: 6000,
    system: [
      { type: "text", text: `${DRAFT_INSTRUCTIONS}\n\n===== PLAYBOOK =====\n${args.playbook}`, cache_control: CACHE_1H },
      ...(examplesBlock ? [{ type: "text" as const, text: examplesBlock, cache_control: CACHE_1H }] : []),
    ],
    messages: [
      {
        role: "user",
        content:
          `${clockBlock}\n\n` +
          `PLAYER CONTEXT (from our records; the player cannot see this):\n${JSON.stringify(args.context, null, 2)}\n\n` +
          `${scheduleBlock}\n\n` +
          savedBlock +
          pastBlock +
          `CONVERSATION (oldest first, times in ${tz}; the last messages are what needs a reply):\n${renderTranscript(args.msgs, tz, (args.images ?? []).map((i) => i.messageId))}\n\n` +
          `Draft the next reply from MatchDay.${repairBlock}`,
      },
    ],
    output_config: { effort: "medium", format: { type: "json_schema", schema: DRAFT_OUTPUT_SCHEMA } },
    images: args.images ?? [],
  };
}

// The outbound host, checked on the PARSED host, never a string prefix: "api.anthropic.com.evil.com"
// is rejected.
export function assertAnthropicHost(url: string): void {
  const host = new URL(url).hostname;
  if (host !== ANTHROPIC_HOST) throw new Error(`Refusing to send a draft request to ${host}`);
}

// ── what comes back ────────────────────────────────────────────────────────────────────────────

export type DraftAction = { kind: "credit" | "issue_guest_code"; amount_cents: number | null; reason: string; /** The match a credit is for (recent_matches.match_id). */ match_id?: number | null };
export type DraftOutput = {
  reply: string; staff_notes: string[]; category: string; flags: string[]; offers_courtesy_credit: boolean; match_ids: number[];
  reply_without_action?: string; action?: DraftAction | null; image_unreadable?: boolean;
  /** The model's read of the player's city, a known code or "". */
  city_guess?: string;
  /** What the model chose to do (2026-11-29). Absent on a draft parsed from before it existed: "answer". */
  next_step?: NextStep;
  /** What a person must do by hand (Ryan, 2026-12-10). Only these send the escalation line. Absent: "none". */
  needs_person?: NeedsPerson;
  bot_question?: BotQuestionOut | null;
  /** A question about how something works, or a request to do something to their account (2026-11-29). Absent: "action", the safe reading. */
  request_kind?: "question" | "action";
};
export type NextStep = "answer" | "ask_player" | "bot_question" | "escalate";
/** THE ONLY THINGS THAT ESCALATE (Ryan, 2026-12-10): what staff must do by hand. */
export const NEEDS_PERSON = ["refund", "strike_removal", "membership_change", "account_access", "angry", "match_change"] as const;
export type NeedsPerson = "none" | (typeof NEEDS_PERSON)[number];
export type BotQuestionOut = { question: string; best_guess: string; checked: string };
const NEXT_STEPS: readonly NextStep[] = ["answer", "ask_player", "bot_question", "escalate"];

export const MAX_NOTE_BULLETS = 3;

// Bullets, never more than 3. A model that writes one long string or a "- a - b" list still comes
// out as separate bullets; anything past the third is dropped (they are most-important-first).
export function toNoteBullets(notes: unknown): string[] {
  const raw = Array.isArray(notes) ? notes.filter((n): n is string => typeof n === "string") : typeof notes === "string" ? notes.split(/\n+/) : [];
  return raw.map((n) => n.replace(/^\s*[-*•]\s*/, "").trim()).filter(Boolean).slice(0, MAX_NOTE_BULLETS);
}

// A clause that only restates that the account is unconfirmed, with the "so" that tends to follow.
// The model writes it in many shapes, all seen in stored drafts on 2026-10-22: "No account found for
// this number, so no account facts stated.", "Account still unconfirmed: no account matches this
// phone, so no facts verified.", "No booking or account facts stated.".
const ACCOUNT_STATUS_RX = /^(?:the )?(?:no account (?:was )?(?:found|match(?:es|ed)?)|(?:the )?account (?:is |still |was )*(?:unconfirmed|unlinked|not (?:linked|confirmed|found))|(?:this )?(?:number|phone) is on (?:\d+|more than one|two|several|multiple) accounts|no (?:(?:booking|account|player)s? (?:or|and) )?(?:account )?facts (?:were )?(?:stated|verified|given|shared))[^,:;.!?]*[,:;.!?]?\s*(?:so\s+)?/i;
const noteKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// THE NOTES STAFF SEE. When the account is unconfirmed, the reason is stated once, by code, first,
// and counts as one of the 3 bullets; every model clause that restates it is cut, and a bullet left
// empty is dropped. No two bullets say the same thing.
export function finalStaffNotes(modelNotes: readonly string[], reason: string | null): string[] {
  const cleaned = reason
    ? modelNotes.map((n) => n.split(/(?<=[.!?])\s+/).map((sentence) => {
        const orig = sentence.trim();
        let s = orig, prev = "";
        while (s && s !== prev) { prev = s; s = s.replace(ACCOUNT_STATUS_RX, "").trim(); }
        return s === orig ? s : s.replace(/^./, (c) => c.toUpperCase());
      }).filter(Boolean).join(" "))
    : [...modelNotes];
  const seen = new Set<string>();
  return [...(reason ? [reason] : []), ...cleaned].filter((n) => {
    const k = noteKey(n);
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  }).slice(0, MAX_NOTE_BULLETS);
}

export function parseDraftOutput(text: string): DraftOutput | null {
  let o: unknown;
  try { o = JSON.parse(text); } catch { return null; }
  if (!o || typeof o !== "object") return null;
  const r = o as Record<string, unknown>;
  if (typeof r.reply !== "string" || typeof r.category !== "string" || typeof r.offers_courtesy_credit !== "boolean" || !Array.isArray(r.flags)) return null;
  if (typeof r.staff_notes !== "string" && !Array.isArray(r.staff_notes)) return null;
  const a = r.action && typeof r.action === "object" ? (r.action as Record<string, unknown>) : null;
  const action: DraftAction | null = a && (a.kind === "credit" || a.kind === "issue_guest_code")
    ? { kind: a.kind, amount_cents: Number.isInteger(a.amount_cents) ? (a.amount_cents as number) : null, reason: typeof a.reason === "string" ? a.reason.slice(0, 200) : "", match_id: Number.isInteger(a.match_id) && (a.match_id as number) > 0 ? (a.match_id as number) : null }
    : null;
  return {
    reply: r.reply, staff_notes: toNoteBullets(r.staff_notes), category: r.category,
    flags: r.flags.filter((f): f is string => typeof f === "string"), offers_courtesy_credit: r.offers_courtesy_credit,
    match_ids: Array.isArray(r.match_ids) ? r.match_ids.filter((x): x is number => Number.isInteger(x)) : [],
    reply_without_action: action && typeof r.reply_without_action === "string" ? r.reply_without_action : "",
    action, image_unreadable: r.image_unreadable === true,
    city_guess: typeof r.city_guess === "string" ? r.city_guess.trim().toUpperCase().slice(0, 8) : "",
    next_step: NEXT_STEPS.includes(r.next_step as NextStep) ? (r.next_step as NextStep) : "answer",
    needs_person: (NEEDS_PERSON as readonly string[]).includes(r.needs_person as string) ? (r.needs_person as NeedsPerson) : "none",
    request_kind: r.request_kind === "question" ? "question" : "action",
    bot_question: parseBotQuestion(r.bot_question),
  };
}

// The question the model asks Ryan, scrubbed like everything else on this path. Null unless it asked one.
function parseBotQuestion(v: unknown): BotQuestionOut | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const s = (x: unknown, n: number) => (typeof x === "string" ? scrubPii(x).trim().slice(0, n) : "");
  const q = { question: s(o.question, 400), best_guess: s(o.best_guess, 600), checked: s(o.checked, 400) };
  return q.question ? q : null;
}

const DASH_RX = /[—–‒―]/; // em, en, figure, horizontal bar
export const hasDash = (s: string) => DASH_RX.test(s);

// NO EM DASHES, EVER (house rule 2). The model is told; this makes it true regardless. A dash
// between words becomes a comma; one between numbers (8–9pm) becomes a hyphen.
export function sanitizeDraft(s: string): string {
  return s
    .replace(/(\d)\s*[—–‒―]\s*(\d)/g, "$1-$2")
    .replace(/\s*[—–‒―]\s*/g, ", ")
    .replace(/,\s*([.!?])/g, "$1")
    .replace(/ {2,}/g, " ")
    .trim();
}

export type GuardResult = { ok: true; output: DraftOutput } | { ok: false; error: string };

// The checks every draft passes before anyone sees it. A draft that fails is stored as `failed`
// with the reason and NOT shown — staff press Regenerate. No automatic retry (each call costs).
export type GuardCtx = Pick<DraftContext, "courtesy_credit_eligible"> & {
  /** The full context, which an action's amount is checked against. Without it a draft with an action fails. */
  context?: DraftContext;
  /** Actions already applied (or possibly applied) on this thread lately: the same kind is refused. */
  appliedActions?: readonly { kind: string }[];
  /** Images went to the model: no contact or card details in the reply, and they're scrubbed from notes. */
  imagesAttached?: boolean;
  /** The reply goes out more than 24 hours after the player wrote. Omitted = not checked. */
  veryLate?: boolean;
  /** Text a reply may quote times from: the schedule, the conversation, the playbook. Omitted = not checked. */
  allowedTimeSources?: readonly string[];
  /** The guest pass answer, when one was worked out. A guest_pass reply is checked against it. */
  guestPass?: GuestPassAnswer | null;
  /** The receipt answer, when one was worked out. Any receipt placeholder in a reply is checked against it. */
  receipts?: ReceiptAnswer | null;
  /** A match in SCHEDULE kicks off within 3 hours: no spot count may be stated (our copy lags the app). */
  nearKickoff?: boolean;
  /** What the player wrote. A phone number in a reply that isn't in it is refused. */
  playerTexts?: readonly string[];
};

// NO STAFF MOVES (Ryan, 2026-11-29). A player swaps their own spot from View Teams; another match is a
// cancel and a rebook. The real reply that started this: "No need to cancel, we can switch you!"
const MOVE_PROMISE_RX = /\b(?:we|i)(?:'ll|'d| will| can| could| would)\s+(?:be happy to\s+|gladly\s+|just\s+)?(?:move|switch|swap|transfer)\s+(?:you|your|them|him|her)\b|\b(?:we|i) can (?:get you )?(?:moved|switched)\b|\bmessage us (?:first|before)[^.!?]{0,40}\b(?:move|switch)/i;
export const movePromise = (s: string) => s.match(MOVE_PROMISE_RX)?.[0] ?? null;
// A SPOT COUNT. Our match copy lags the app close to kickoff: Nov 23, "tonight's 8pm still has 6 open
// spots", and the app said full.
const SPOT_COUNT_RX = /\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|a few|a couple|plenty of|lots of)\s+(?:open\s+|free\s+|more\s+)?spots?\b(?!\s+(?:per|a)\b)|\bspots? (?:left|open|available|remaining)\b|\bstill (?:has|have) (?:open )?(?:room|spots?)\b|\bnot (?:full|sold out)\b/i;
export const statesSpotCount = (s: string) => SPOT_COUNT_RX.test(s);
export const NEAR_KICKOFF_MS = 3 * 3600e3;

// "You only pay if the match makes", in the ways it gets said. "Pay only if you get a spot" (the waitlist and a
// tournament that is still building) is true everywhere and is not this.
const PAY_IF_MAKES_RX = /\bpay only if the match makes\b|\b(?:only|won'?t|will not|aren'?t|are not|not|don'?t|nothing is)\b[^.!?\n]{0,40}\b(?:pay|paid|charged?)\b[^.!?\n]{0,40}\b(?:if|when|once|until|unless)\b[^.!?\n]{0,25}\b(?:match|game|it)\b[^.!?\n]{0,20}\b(?:makes|is made|fills|fills up|reaches|hits|has enough|gets enough|goes ahead)\b|\b(?:pay|charged?)\b[^.!?\n]{0,20}\bonly\b[^.!?\n]{0,20}\b(?:if|when|once)\b[^.!?\n]{0,25}\b(?:match|game)\b[^.!?\n]{0,20}\b(?:makes|is made|fills|reaches|has enough|goes ahead)\b/i;
export const saysPayOnlyIfMakes = (text: string) => PAY_IF_MAKES_RX.test(text.replace(/[’‘]/g, "'"));

export function guardDraft(raw: DraftOutput, ctx: GuardCtx): GuardResult {
  const action: DraftAction | null = raw.action ? { ...raw.action, reason: sanitizeDraft(raw.action.reason) } : null;
  const output: DraftOutput = {
    ...raw, reply: sanitizeDraft(raw.reply), staff_notes: toNoteBullets(raw.staff_notes.map((n) => (ctx.imagesAttached ? scrubPii(sanitizeDraft(n)) : sanitizeDraft(n)))),
    reply_without_action: action ? sanitizeDraft(raw.reply_without_action ?? "") : "", action,
    bot_question: raw.bot_question ? { question: sanitizeDraft(raw.bot_question.question), best_guess: sanitizeDraft(raw.bot_question.best_guess), checked: sanitizeDraft(raw.bot_question.checked) } : raw.bot_question,
  };
  const texts = action ? [output.reply, output.reply_without_action ?? ""] : [output.reply];
  if (output.category === "membership_billing") {
    const expected = ctx.context?.membership?.cancel_policy?.last_day_to_play;
    const wrong = expected ? texts.map((t) => lastPlayDateProblem(t, expected)).find(Boolean) : null;
    if (wrong) return { ok: false, error: `${wrong} Not shown.` };
  }
  if (ctx.imagesAttached && texts.some((t) => scrubPii(t) !== t)) return { ok: false, error: "Draft quoted an email, phone or card number. Not shown." };
  if (texts.some(hasDash) || output.staff_notes.some(hasDash)) return { ok: false, error: "Draft still contained a dash after cleanup." };
  // CARD HOLDS ARE OFF (Ryan, 2026-12-31): a join is charged at the join. Unless this city's rule says otherwise,
  // a reply that tells a player they only pay if the match makes is never shown.
  if (ctx.context?.payment_rule !== "when_match_makes" && texts.some(saysPayOnlyIfMakes)) {
    return { ok: false, error: "Draft told the player they only pay if the match makes. Card holds are off here: a join is charged when they join. Not shown." };
  }
  // A FIELD'S CONTACT AND WHAT IT COSTS US never reach a player (Ryan, 2027-01-01).
  const leak = texts.map((t) => fieldReplyProblem(t, output.category, ctx.playerTexts)).find(Boolean);
  if (leak) return { ok: false, error: `${leak} Not shown.` };
  // FAKES, MINIMUMS, HOW MANY MORE WE NEED, a tax, or a price for a member's own spot (Ryan, 2027-01-01).
  const mp = texts.map((t) => matchReplyProblem(t, ctx.context?.match_details ?? NO_MATCHES)).find(Boolean);
  if (mp) return { ok: false, error: `${mp} Not shown.` };
  const moved = texts.map(movePromise).find(Boolean);
  if (moved) return { ok: false, error: `Draft said we'd move the player ("${moved}"). Players swap their own spot from View Teams. Not shown.` };
  if (ctx.nearKickoff && texts.some(statesSpotCount)) return { ok: false, error: "Draft stated a spot count for a match within 3 hours of kickoff. Not shown." };
  if (output.offers_courtesy_credit && !ctx.courtesy_credit_eligible) {
    return { ok: false, error: "Draft offered a courtesy credit to a player who has already had one, or whose history couldn't be read. Not shown." };
  }
  if (output.category === "guest_pass" && ctx.guestPass) {
    const g = guestReplyProblem(ctx.guestPass, output.reply, action?.kind ?? null);
    if (g) return { ok: false, error: `${g} Not shown.` };
  }
  // RECEIPTS: a link is only ever the server's. Checked on every draft, whether or not a receipt was asked for.
  const rc = texts.map((t) => receiptReplyProblem(ctx.receipts, t)).find(Boolean);
  if (rc) return { ok: false, error: `${rc} Not shown.` };
  if (output.category === RECEIPT_CATEGORY && action) return { ok: false, error: "A receipt reply can't carry an action. Not shown." };
  // STILL BOOKED IN A MATCH THAT HASN'T STARTED: no credit and no promise of one (Ryan, 2026-12-31). They cancel
  // their spot in the app first, then message back.
  if (!action && CREDIT_ASK_CATEGORIES.has(output.category) && ctx.context?.recent_matches.some((m) => m.still_booked === true) && promisesCredit(output.reply)) {
    return { ok: false, error: "Draft promised a credit while the player still has a spot in an upcoming match. Tell them to cancel it in the app first and message back; promise nothing. Not shown." };
  }
  const actionErr = action ? actionProblem(output, action, ctx) : claimsDone(output.reply) ? "Draft said an action is done, with no action to apply." : null;
  if (actionErr) return { ok: false, error: `${actionErr} Not shown.` };
  for (const text of texts) {
    if (ctx.allowedTimeSources) {
      const stray = unscheduledTimes(text, ctx.allowedTimeSources);
      if (stray.length) return { ok: false, error: `Draft stated a match time that isn't in our schedule (${stray.join(", ")}). Not shown.` };
    }
    if (ctx.veryLate !== undefined) {
      const problem = lateReplyProblem(text, ctx.veryLate);
      if (problem) return { ok: false, error: `${problem} Not shown.` };
    }
  }
  return { ok: true, output };
}

// A MEMBERSHIP REPLY NAMING A LAST DAY TO PLAY must name the one the policy gives. Real case, 2026-10-31: a cancel on
// Oct 21 drafted as "through the end of October" when it's Nov 30. "Your Nov 1 charge will go through" isn't a
// last-play date: this needs through/until right before the month. Words like "the end of the month" name no
// month and aren't checked; the instructions tell the model to state the date.
const MONTH_WORD = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const LAST_PLAY_RX = new RegExp(`\\b(?:through|thru|until|till|up to)\\s+(?:the\\s+)?(?:end\\s+of\\s+)?${MONTH_WORD}\\b\\.?(?:\\s+(\\d{1,2}))?|\\blast day[^.!?]*?\\b${MONTH_WORD}\\b\\.?\\s+(\\d{1,2})`, "gi");
export function lastPlayDateProblem(reply: string, expected: string): string | null {
  const [expMonth, expDay] = expected.replace(",", "").split(" ");
  for (const m of reply.matchAll(LAST_PLAY_RX)) {
    const month = (m[1] ?? m[3]).slice(0, 3).toLowerCase();
    const day = m[2] ?? m[4];
    if (month !== expMonth.toLowerCase() || (day && Number(day) !== Number(expDay))) {
      return `Draft named a last day to play (${m[0].trim()}) that doesn't match the policy (${expected}).`;
    }
  }
  return null;
}

// ── proposed actions ───────────────────────────────────────────────────────────────────────────

const CREDIT_CATEGORIES = new Set(["needs_credit", "player_cancel", "match_cancelled", "membership_billing", "promo_code"]);
const GUEST_CODE_CATEGORIES = new Set(["guest_pass", "promo_code"]);
const CLUB_CANCELLED = new Set(["club_cancelled", "both_cancelled"]);
const CREDIT_ASK_CATEGORIES = new Set(["needs_credit", "player_cancel"]);

const CLAIMS_DONE_RX = /\b(?:we've|we have|i've|i have)\s+(?:just\s+)?(?:credited|issued|added\b[^.!?]*\bcredit)|\bcredit (?:has|was) (?:been )?(?:added|issued)\b/i;
const claimsDone = (s: string) => CLAIMS_DONE_RX.test(s);
// THE MOST A CREDIT FOR ONE SPOT CAN BE (Ryan, 2026-12-30): what the player actually paid for that spot,
// card plus their own credits used, and never more than the match price (the rest of a card charge is tax
// and the card fee, which we don't credit). Paid nothing: 0, so no credit. Not known: null, so a person.
export function creditableCents(m: Pick<DraftMatchIn, "price" | "charged" | "creditUsed">): number | null {
  if (m.price == null || (m.charged == null && m.creditUsed == null)) return null;
  return Math.max(0, Math.min(m.price, (m.charged ?? 0) + (m.creditUsed ?? 0)));
}
/** Why a credit of this amount can't be given on what was paid, or null when some match allows it. */
function paidProblem(matches: readonly { match_price: string | null; credit_amount: string | null }[], amount: number): string | null {
  if (matches.some((m) => centsOf(m.credit_amount) === amount)) return null;
  const same = matches.filter((m) => centsOf(m.match_price) === amount);
  if (same.some((m) => m.credit_amount == null)) return "What the player paid for that spot isn't known, so the credit goes to a person.";
  if (same.some((m) => centsOf(m.credit_amount) === 0)) return "The player paid $0.00 for that spot, so there is nothing to credit.";
  if (same.length) return `The player paid less than $${(amount / 100).toFixed(2)} for that spot. A credit is never more than what was paid.`;
  return null;
}
const centsOf = (usdText: string | null | undefined) => {
  const m = usdText?.match(/^\$(\d+)\.(\d{2})$/);
  return m ? Number(m[1]) * 100 + Number(m[2]) : null;
};

// Why a proposed action can't be shown, or null. THE AMOUNT (rule 6, and Ryan 2026-12-30): what the player
// paid for that spot, card plus credits used, never more than the match price (credit_amount in context).
function actionProblem(out: DraftOutput, action: DraftAction, ctx: GuardCtx): string | null {
  const c = ctx.context;
  if (!c) return "Draft proposed an action with no context to check it against.";
  if (!c.account_confirmed) return "Draft proposed an action on an unconfirmed account.";
  if (!out.reply.trim() || !out.reply_without_action?.trim()) return "Draft proposed an action without both versions of the reply.";
  if (claimsDone(out.reply_without_action)) return "The reply without the action still says it's done.";
  if (ctx.appliedActions?.some((a) => a.kind === action.kind)) return "That action was already applied on this thread.";
  const prices = c.recent_matches.map((m) => ({ cents: centsOf(m.credit_amount), status: m.status, hours: m.cancelled_hours_before_kickoff }));
  if (action.kind === "issue_guest_code") {
    if (!GUEST_CODE_CATEGORIES.has(out.category)) return `A guest code can't be proposed for category ${out.category}.`;
    if (action.amount_cents != null) return "A guest code has no amount.";
    if (c.is_member !== true) return "A guest code needs an active membership.";
    if (out.reply.split("{code}").length !== 2) return "The guest code reply must carry the {code} placeholder once.";
    if (out.reply_without_action.includes("{code}")) return "The reply without the action can't carry a code.";
    return null;
  }
  if (out.reply.includes("{code}") || out.reply_without_action.includes("{code}")) return "A credit reply can't carry a code placeholder.";
  if (!CREDIT_CATEGORIES.has(out.category)) return `A credit can't be proposed for category ${out.category}.`;
  const amount = action.amount_cents;
  if (amount == null || amount <= 0) return "A credit needs an amount.";
  const usd = `$${(amount / 100).toFixed(2)}`;
  if (c.is_member === true && (out.category === "match_cancelled" || out.category === "player_cancel")) return "Members have no match charge to credit.";
  // ONE MATCH, NAMED (Ryan, 2026-12-31). The credit is checked against the match it names and no other: a price
  // that happens to equal another match's proves nothing.
  const found = creditMatchIn(c.recent_matches, action.match_id);
  if (!found.ok) return found.error;
  const m = found.match;
  if (m.still_booked !== false) return m.still_booked ? `${STILL_BOOKED} The reply tells them that and promises nothing.` : "Whether the player still has a spot in that match isn't known, so the credit goes to a person.";
  if (m.already_credited) return ALREADY_CREDITED;
  const unpaid = paidProblem([m], amount);
  if (unpaid) return unpaid;
  if (centsOf(m.credit_amount) !== amount) return `Credit of ${usd} isn't a match price in context: the player paid ${m.credit_amount ?? "an unknown amount"} for the match it names.`;
  if (CLUB_CANCELLED.has(m.status)) {
    return out.category === "match_cancelled"
      ? `Credit of ${usd} is for a match already marked cancelled, which the API credited automatically.`
      : `Credit of ${usd} is for a match we cancelled, which the API credited automatically.`;
  }
  // THE COURTESY RULE CAN'T BE SIDESTEPPED BY THE LABEL. Seen on a real thread 2026-10-31: a late cancel
  // with no courtesy left, filed under another category without the courtesy flag. A credit for a match the
  // player cancelled is a courtesy, whatever the category says.
  if (out.category === "player_cancel" || m.status === "player_cancelled") {
    if (!out.offers_courtesy_credit) return "A credit for a player's own cancel must be a courtesy credit.";
    if (!(m.status === "player_cancelled" && (m.cancelled_hours_before_kickoff == null || m.cancelled_hours_before_kickoff <= 24))) {
      return `Credit of ${usd} doesn't match a late cancel of that match (a cancel over 24 hours out is credited automatically).`;
    }
    return null;
  }
  return null;
}

type ContextMatch = DraftContext["recent_matches"][number];
/** The one match a credit names, from context. */
function creditMatchIn(matches: readonly ContextMatch[], matchId: number | null | undefined): { ok: true; match: ContextMatch } | { ok: false; error: string } {
  if (matchId == null) return { ok: false, error: "A credit must name its match: action.match_id is that match's match_id in recent_matches." };
  const hits = matches.filter((m) => m.match_id === matchId);
  if (hits.length !== 1) return { ok: false, error: `Credit names match ${matchId}, which isn't one of this player's matches in context.` };
  return { ok: true, match: hits[0] };
}

// ── which credits count as a courtesy ──────────────────────────────────────────────────────────
// There is no marker in the API (user_credits is one balance per currency, creditAmount an absolute
// set). change_log is the only record and it starts 2026-08-14; Retool writes leave nothing. Staff
// write free text, mostly "1st time", so the rule reads what they wrote. A false positive costs one
// credit; a false negative costs the rule. Credits from a draft's button write "Courtesy credit:".
export const COURTESY_REASON_PREFIX = "Courtesy credit:";
export const COURTESY_REASON_RX = /\bcourtes|\bgrace\b|\bexperience|\bone[- ]?time\b|\b1[- ]?time\b|\b1x\b|\b1st\b|\bfirst[- ](?:time|match|cancel|game|offense)/i;

export type CreditLogRow = { env: string; outcome: string; changes: { key: string; before: unknown; after: unknown }[] | null };

export function priorCourtesyFromLog(rows: readonly CreditLogRow[]): boolean {
  return rows.some((r) => {
    if (r.env !== "production" || r.outcome !== "landed") return false;
    const bal = r.changes?.find((c) => c.key === "creditAmount");
    const reason = r.changes?.find((c) => c.key === "reason")?.after;
    return !!bal && Number(bal.after) > Number(bal.before) && typeof reason === "string" && COURTESY_REASON_RX.test(reason);
  });
}

// ── confirmed by conversation ──────────────────────────────────────────────────────────────────

// A person typed this. An auto-send is excluded: it can't confirm an account, teach the voice, or
// make a person the owner of the thread.
export const isStaffReply = (m: DraftMsg) => m.direction === "outbound" && m.is_auto_reply !== true && !m.auto_sent_draft_id && !m.template_name && !!m.body?.trim();
const escapeRx = (s: string) => s.replace(/[.*+?^\${}()|[\]\\]/g, "\\$&");

const dateForms = (iso: string | null, timeZone: "America/Chicago" | "UTC") => {
  if (!iso || !Number.isFinite(Date.parse(iso))) return [];
  const f = (month: "short" | "long" | "numeric") => new Date(iso).toLocaleDateString("en-US", { timeZone, month, day: "numeric" });
  return [f("short"), f("long"), f("numeric")];
};

// DID A PERSON ON OUR SIDE ALREADY SHOW THEY KNOW WHO THIS IS? A prior staff message (never an
// auto-reply or template) naming something specific to the LINKED account: its first name used to
// address the player, its match, an amount on its record, or a membership date. Every value is the
// linked account's own, so "$8" in a reply to a different account proves nothing.
export function staffRepliesConfirmAccount(
  msgs: readonly DraftMsg[],
  c: Pick<DraftContextIn, "firstName" | "creditsCents" | "membership" | "matches">,
): boolean {
  const name = c.firstName?.trim();
  const nameRx = name && name.length >= 2
    ? new RegExp(`(?:^|\\b(?:hey|hi|hello|hola|thanks|thank you|sorry|ok|okay)[,! ]+)${escapeRx(name)}\\b|,\\s*${escapeRx(name)}[.!?]*$`, "i")
    : null;
  const amounts = new Set(
    [c.creditsCents, c.membership?.price, ...c.matches.flatMap((m) => [m.price, m.charged])].filter((n): n is number => n != null && n > 0),
  );
  const matchNames = c.matches
    .map((m) => (m.name ?? "").replace(/\p{Extended_Pictographic}|\uFE0F/gu, "").trim().toLowerCase())
    .filter((n) => n.length >= 4);
  const dates = c.membership
    ? [...dateForms(c.membership.since, "UTC"), ...dateForms(c.membership.renews, "UTC"), ...dateForms(c.membership.canceledAt, "America/Chicago")]
    : [];
  const dateRx = dates.length ? new RegExp(`(?:^|[^\\d/])(?:${dates.map(escapeRx).join("|")})(?![\\d/])`, "i") : null;
  return msgs.filter(isStaffReply).some((m) => {
    const body = m.body!.trim();
    if (nameRx?.test(body)) return true;
    if (dateRx?.test(body)) return true;
    const lower = body.toLowerCase();
    if (matchNames.some((n) => lower.includes(n))) return true;
    return [...body.matchAll(/\$\s?(\d+(?:\.\d{1,2})?)/g)].some((a) => amounts.has(Math.round(Number(a[1]) * 100)));
  });
}

// ── examples of how the team writes ────────────────────────────────────────────────────────────

export const EXAMPLE_LIMIT = 30;
const EXAMPLE_MAX_CHARS = 280;
const CANNED_REPEATS = 3;
const BARE_HELLO_RX = /^(hi+|hey+|hello+|hola)[\s!.]*$/i;
// Section 4 of the playbook is withheld so the model doesn't learn the old refunds. Real replies carry them too.
const OFF_RULES_RX = /\b(refund|venmo|zelle|cash ?app)/i;

// These messages were written to OTHER players, so scrubPii is not enough: names, codes and links go too.
export function scrubExample(text: string): string {
  return scrubPii(text)
    .replace(/https?:\/\/\S+|\bwww\.\S+/gi, "[link]")
    .replace(/\b[A-Za-z]{2,5}\d{1,6}FP\b/gi, "[code]")
    .replace(/\b[A-Z]{2,5}\d{2,6}\b/g, "[code]")
    .replace(/\b(hey|hi|hello|hola|thanks|thank you|sorry)([,! ]+)[A-Z][\p{L}'-]+/giu, (m, g: string, sep: string) => {
      const word = m.slice(g.length + sep.length);
      return word[0] === word[0].toUpperCase() && word[0] !== word[0].toLowerCase() ? `${g}${sep}{name}` : m;
    })
    .replace(/\s*\n\s*/g, " / ")
    .trim();
}

// Newest first. Long text and text sent over and over are canned copy, whatever template_name says
// (25 "To cancel your membership" and 20 policy texts had none in the last 1,000 outbound, 2026-10-31).
export function selectExamples(rows: readonly DraftMsg[], limit = EXAMPLE_LIMIT): string[] {
  const staff = rows.filter(isStaffReply).map((m) => m.body!.trim());
  const counts = new Map<string, number>();
  for (const b of staff) counts.set(b.toLowerCase(), (counts.get(b.toLowerCase()) ?? 0) + 1);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const body of staff) {
    if (out.length >= limit) break;
    const key = body.toLowerCase();
    if (seen.has(key) || body.length > EXAMPLE_MAX_CHARS || BARE_HELLO_RX.test(body) || OFF_RULES_RX.test(body) || hasDash(body)) continue;
    if (body.length > 40 && (counts.get(key) ?? 0) >= CANNED_REPEATS) continue;
    seen.add(key);
    out.push(scrubExample(body));
  }
  return out;
}

// ── past staff answers to similar questions (Ryan, 2026-12-10) ─────────────────────────────────
// A player's question and the first reply a PERSON typed to it, from other chats, picked by how many
// content words they share with what this player just sent. No embeddings: word overlap, so what was
// picked is easy to read back. Scrubbed like the examples (names, codes, links, phones, emails).

export const PAST_ANSWER_LIMIT = 6;
const PAST_MAX_CHARS = 400;
// A person's one-off: never offered as how things work.
const ONE_OFF_RX = /\b(one[- ]time|courtesy|just this time|this time only|exception|went ahead|refunded|i(?:'ve| have) (?:added|issued|removed|cancell?ed)|has been removed)\b/i;
const STOP_WORDS = new Set("a an and are as at be but by can could did do does for from get got had has have he her his how i if im in into is it its just me my no not of on or our so than that the their them then there they this to up us was we were what when where which who why will with would you your yes ok okay hi hey hello thanks thank please matchday".split(" "));
export const contentWords = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9áéíóúñü' ]+/g, " ").split(/\s+/).map((w) => w.replace(/'s$/, "")).filter((w) => w.length > 2 && !STOP_WORDS.has(w) && !/^\d+$/.test(w)));

export type PastMsg = { thread_id: string; direction: "inbound" | "outbound"; body: string | null; sent_at: string; is_auto_reply?: boolean | null; auto_sent_draft_id?: string | null; template_name?: string | null; sent_by_user_id?: string | null; media_kind?: string | null };

/** Pairs a player's burst with the next reply a person typed, in each chat. `msgs` oldest first. */
export function pastExchanges(msgs: readonly PastMsg[]): { player: string; staff: string; at: string }[] {
  const byThread = new Map<string, PastMsg[]>();
  for (const m of msgs) { const a = byThread.get(m.thread_id) ?? []; a.push(m); byThread.set(m.thread_id, a); }
  const out: { player: string; staff: string; at: string }[] = [];
  for (const list of byThread.values()) {
    let burst: string[] = [];
    for (const m of list) {
      if (m.direction === "inbound") { if (m.body?.trim() && m.media_kind !== "reaction") burst.push(m.body.trim()); continue; }
      if (m.is_auto_reply) continue;
      const person = isStaffReply({ ...m, id: "" }) && !!m.sent_by_user_id;
      if (person && burst.length) out.push({ player: burst.join(" / "), staff: m.body!.trim(), at: m.sent_at });
      burst = [];
    }
  }
  return out;
}

/** The exchanges most like `question`, best first, at most `limit`, each scrubbed. */
export function selectPastAnswers(question: string, exchanges: readonly { player: string; staff: string; at: string }[], limit = PAST_ANSWER_LIMIT): { player: string; staff: string }[] {
  const q = contentWords(question);
  if (q.size === 0) return [];
  const scored = exchanges
    .filter((e) => e.staff.length <= PAST_MAX_CHARS && !ONE_OFF_RX.test(e.staff) && !scrubPii(e.staff).includes("[phone]") && !hasDash(e.staff) && !BARE_HELLO_RX.test(e.staff) && e.staff.split(/\s+/).length >= 4)
    .map((e) => {
      const w = contentWords(e.player);
      let shared = 0;
      for (const x of w) if (q.has(x)) shared++;
      return { e, score: shared === 0 ? 0 : shared / Math.sqrt(q.size * Math.max(w.size, 1)), shared };
    })
    .filter((x) => x.shared >= 2 && x.score >= 0.2)
    .sort((a, b) => b.score - a.score || b.e.at.localeCompare(a.e.at));
  const seen = new Set<string>();
  const out: { player: string; staff: string }[] = [];
  for (const { e } of scored) {
    const k = e.staff.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ player: scrubExample(e.player).slice(0, PAST_MAX_CHARS), staff: scrubExample(e.staff) });
    if (out.length >= limit) break;
  }
  return out;
}

// ── discard reasons ────────────────────────────────────────────────────────────────────────────

export const DISCARD_CHIPS = ["Too long", "Wrong answer", "Missing info", "Wrong tone"] as const;

// A chip, optionally with free text. Nothing else is stored; the text is scrubbed like everything
// else on this path. Null when no valid chip was sent (a tab open from before the chips shipped).
export function discardReasonText(chip: unknown, text: unknown): string | null {
  if (typeof chip !== "string" || !(DISCARD_CHIPS as readonly string[]).includes(chip)) return null;
  const note = typeof text === "string" ? scrubPii(text).trim().slice(0, 300) : "";
  return note ? `${chip}: ${note}` : chip;
}

// ── money ──────────────────────────────────────────────────────────────────────────────────────

export function draftCostUsd(usage: { input_tokens?: number | null; output_tokens?: number | null; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation?: { ephemeral_1h_input_tokens?: number | null } | null }): number {
  // A 1-hour cache write costs 2x input, a 5-minute one 1.25x (the breakdown says which, when it's there).
  const oneHour = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const written = (usage.cache_creation_input_tokens ?? 0) - oneHour;
  const input = (usage.input_tokens ?? 0) + written * 1.25 + oneHour * 2 + (usage.cache_read_input_tokens ?? 0) * 0.05;
  const cost = (input * PRICE_PER_MTOK.input + (usage.output_tokens ?? 0) * PRICE_PER_MTOK.output) / 1e6;
  return Math.round(cost * 1e6) / 1e6;
}

// The cap's month is the UTC calendar month, the same month Anthropic bills in.
export const monthStartUtcIso = (now: number) => {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
};

export function capReached(spentUsd: number, cap = MONTHLY_CAP_USD): boolean {
  return !Number.isFinite(spentUsd) || spentUsd >= cap;
}

// ── what happened to a draft ───────────────────────────────────────────────────────────────────

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

// Unchanged means the same words: whitespace differences (a trailing newline, a double space) do
// not count as an edit. Anything else is an edit, and the distance says how big.
export function classifyDraftOutcome(draftText: string, sentBody: string): { outcome: "sent_unchanged" | "sent_edited"; edit_distance: number } {
  const d = editDistance(norm(draftText), norm(sentBody));
  return { outcome: d === 0 ? "sent_unchanged" : "sent_edited", edit_distance: d };
}

// ── auto-send: the decision ────────────────────────────────────────────────────────────────────

export type AutoSendConfig = {
  auto_categories: string[]; action_categories: string[]; credit_cap_cents: number; hold_minutes: number; enabled: boolean; shadow: boolean;
  /** The dial's OFF setting (migration 0263). Absent before it is applied: nothing is off. */
  off_categories?: string[];
};
export const agentOffReason = (category: string) => `The agent is off for ${category}.`;
/** The dial, per category: auto-send, draft only, or off. */
export type CategoryMode = "auto" | "draft" | "off";
export function categoryMode(c: Pick<AutoSendConfig, "auto_categories" | "off_categories">, category: string): CategoryMode {
  if (c.off_categories?.includes(category)) return "off";
  return c.auto_categories.includes(category) ? "auto" : "draft";
}
export type AutoDecision = "auto_send" | "auto_send_with_action" | "human";
export type DecisionResult = { decision: AutoDecision; reason: string };
export type DecisionDraft = Pick<DraftOutput, "reply" | "category" | "flags" | "action" | "image_unreadable" | "next_step" | "bot_question" | "request_kind" | "needs_person"> & { guardError?: string | null; /** The matches the reply names. A paid-with-credit receipt answer is confirmed against the one it names. */ match_ids?: readonly number[] };

// ── escalation (Ryan, 2026-11-29; narrowed 2026-12-10) ─────────────────────────────────────────
// THE LAST RESORT, and only for what staff must do by hand: a refund, a strike taken off, a membership
// change, an account they can't get into, or an angry player (NEEDS_PERSON). Then the player gets exactly
// this line, sent on its own, and the chat stays in Needs a person until someone replies. Anything else
// the bot can't send goes quietly to Bot Questions and a person: no line.
export const ESCALATION_LINE = "Hi, I need to escalate this to someone who can help.";
/** CLOSED HOURS (Ryan, 2026-12-10): outside 9 AM to 9 PM Central the line says a person has it in the morning. */
export const ESCALATION_LINE_NIGHT = "Thanks, this one needs a person on our team. Someone will pick it up in the morning.";
/** A FIELD RENTAL with every detail in (Ryan, 2026-11-29) gets this instead, then goes to a person the same way. */
export const RENTAL_LINE = "Thanks, that's everything we need for your rental request.";
// The live match line (liveMatchAlert.LIVE_PLAYER_LINE) is a handoff too: a person owns the chat after it.
const HANDOFF_LINES = [ESCALATION_LINE, ESCALATION_LINE_NIGHT, RENTAL_LINE, LIVE_PLAYER_LINE];
export const isHandoffLine = (body: string | null | undefined) => HANDOFF_LINES.includes((body ?? "").trim());
export const ESCALATE_REASON = "Escalate";
export const ALREADY_ESCALATED = "Already escalated, waiting on a person";
export const STALL_REASON_LEAD = "Holding reply nobody would follow up";
export const BOT_QUESTION_LEAD = "Bot question";
export const NO_REPLY_REASON = "The draft has no reply.";
export const NOT_AUTO_CREDIT = "A credit that isn't a late cancel or a match marked cut short goes to a person.";
export const STAFF_OWNS_REASON = "A person has this chat.";
export const botQuestionReason = (q: BotQuestionOut | null) => (q?.question ? `${BOT_QUESTION_LEAD}: ${q.question}` : BOT_QUESTION_LEAD);
/** The flag the tick writes on a draft it turned into the escalation line. It keeps the chat in Needs a person. */
export const ESCALATED_FLAG = "escalated";
// RYAN'S POLICY WORDS (2026-11-29) say "the 5th" and "next month" on purpose: a reply carrying them must also
// carry a real date (REAL_DATE_RX), and it may run to POLICY_WORD_LIMIT words.
const REAL_DATE_RX = /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.? \d{1,2}\b/i;
export const POLICY_WORD_LIMIT = 110;
const explainsPolicy = (d: Pick<DecisionDraft, "category" | "reply">) => d.category === "membership_billing" && d.reply.includes(MEMBERSHIP_POLICY_WORDS[1]);
// "the 5th", "next month", "the 1st" with no month in front of them.
const VAGUE_DATE_RX = /(?<!\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s)\bthe (?:1st|5th|6th|first|fifth|sixth)\b|\bnext month\b/i;

/** Adds a flag to the "[flags: a, b]" line that leads staff_notes, creating it when there is none. */
export function withFlag(notes: string, flag: string): string {
  const m = notes.match(/^\[flags: ([^\]]*)\]/);
  if (!m) return [`[flags: ${flag}]`, notes].filter(Boolean).join("\n");
  const flags = m[1].split(",").map((f) => f.trim()).filter(Boolean);
  return flags.includes(flag) ? notes : notes.replace(m[0], `[flags: ${[...flags, flag].join(", ")}]`);
}

const isEscalationMsg = (m: Pick<DraftMsg, "direction" | "body">) => m.direction === "outbound" && isHandoffLine(m.body);
/** Our last real message was the escalation line and no person has replied since. */
export function alreadyEscalated(msgs: readonly DraftMsg[]): boolean {
  const real = msgs.filter((m) => !(m.direction === "outbound" && m.is_auto_reply === true) && m.media_kind !== "reaction");
  const lastOut = [...real].reverse().find((m) => m.direction === "outbound");
  return !!lastOut && isEscalationMsg(lastOut);
}

export const SPAM_REASON = "Spam: nothing sent, chat marked done.";
export const ACCOUNT_MISMATCH_REASON = "The question doesn't fit the linked account: asked for the phone number on their account.";
export const MISMATCH_UNFLAGGED = "The player asks about a membership charge and the linked account has no membership: ask for the phone number on their MatchDay account (never an email), flag account_mismatch, and state nothing about this account.";
const ASKS_FOR_ACCOUNT_RX = /\b(phone|number)\b/i;
const ASKS_FOR_EMAIL_RX = /\be-?mail\b/i;
const CHARGE_WORDS_RX = /\b(charg\w*|bill\w*|renew\w*|subscription|membership)\b/i;

export type HandoffPlan = { kind: "escalate"; why: string; line: string } | { kind: "bot_question"; why: string } | { kind: "silent"; why: string } | { kind: "spam"; why: string };

/** Which of Ryan's five a "human" decision is, or null when it's none of them (2026-12-10). */
export function escalationKind(draft: Pick<DecisionDraft, "needs_person" | "flags">, why: string): Exclude<NeedsPerson, "none"> | null {
  if (draft.needs_person && draft.needs_person !== "none") return draft.needs_person;
  if (why === REFUND_PUSHBACK || draft.flags.includes("refund_pushback")) return "refund";
  if (why === STRIKE_DISPUTE_NOTE || draft.flags.includes("strike_dispute")) return "strike_removal";
  if (/^Mentions /.test(why)) return "angry";
  if (why === "In-app cancel isn't working" || why.startsWith("Can't find the in-app cancel") || draft.flags.includes("hold_requested")) return "membership_change";
  return null;
}

/** WHAT A "HUMAN" DECISION DOES (Ryan, 2026-12-10). Escalate: the line goes out (the night line in closed hours)
 *  and a person takes over, only for the five kinds. Bot question: nothing goes out, the question goes to Bot
 *  Questions and the chat to a person. Silent: nothing goes out (a person has the chat, the window is closed,
 *  it's already escalated, there was nothing to answer, the agent is off, under 16). */
export function handoffPlan(draft: DecisionDraft, decision: DecisionResult, ctx: { windowClosed: boolean; staffOwns: boolean; agentOff: boolean; night?: boolean }): HandoffPlan | null {
  if (decision.decision !== "human") return null;
  const why = decision.reason;
  // A PERSON HAS IT: once staff have replied in this chat the bot sends nothing, the line included.
  if (ctx.staffOwns) return { kind: "silent", why };
  // SPAM (Ryan, 2026-12-10): nothing goes out and the chat is marked done.
  if (why === SPAM_REASON) return { kind: "spam", why };
  if (ctx.windowClosed || why === ALREADY_ESCALATED) return { kind: "silent", why };
  // A RECEIPT A PERSON SENDS: nothing goes out, not the escalation line and not a bot question.
  if (why.includes(RECEIPT_PERSON_LEAD)) return { kind: "silent", why };
  if (draft.category === "field_rental" && draft.flags.includes("team_follow_up")) return { kind: "escalate", why, line: RENTAL_LINE };
  const kind = escalationKind(draft, why);
  if (kind) return { kind: "escalate", why: `${why} [${kind}]`, line: ctx.night ? ESCALATION_LINE_NIGHT : ESCALATION_LINE };
  if (ctx.agentOff || why === NO_REPLY_REASON || draft.flags.includes("under_16")) return { kind: "silent", why };
  return { kind: "bot_question", why: draft.next_step === "bot_question" ? why : `${BOT_QUESTION_LEAD}: the bot's answer couldn't go out (${why})` };
}

// A PERSON HAS THE CHAT (Ryan, 2026-12-10) from the moment staff reply in it until it's marked done or handed
// back to the bot. "In it" means this conversation: one that went STAFF_OWNS_GAP_MS with no message either way
// has ended, so a player writing again weeks later about something new gets the bot.
export const STAFF_OWNS_GAP_MS = 3 * 86400e3;
const personSent = (m: DraftMsg) => m.direction === "outbound" && m.is_auto_reply !== true && !m.auto_sent_draft_id && !!m.sent_by_user_id;
export function conversationStartMs(msgs: readonly DraftMsg[]): number {
  for (let i = msgs.length - 1; i > 0; i--) {
    if (Date.parse(msgs[i].sent_at) - Date.parse(msgs[i - 1].sent_at) >= STAFF_OWNS_GAP_MS) return Date.parse(msgs[i].sent_at);
  }
  return 0;
}
export function staffOwnsChat(msgs: readonly DraftMsg[], marks: { doneAt?: number | null; handbackAt?: number | null } = {}): boolean {
  const since = Math.max(marks.doneAt ?? 0, marks.handbackAt ?? 0, conversationStartMs(msgs));
  return msgs.some((m) => personSent(m) && Date.parse(m.sent_at) > since);
}
export type DecisionContext = {
  context: DraftContext;
  windowClosed: boolean;
  /** A person has this chat (staffOwnsChat): staff replied in it and it hasn't been marked done or handed back. */
  staffOwns: boolean;
  /** The conversation. A membership reply can't go out without it. */
  msgs?: readonly DraftMsg[];
  /** The guest pass answer (src/lib/guestPass.ts). Absent on a guest_pass draft means it wasn't worked out: a person. */
  guestPass?: GuestPassAnswer | null;
  /** The receipt answer (src/lib/receipts.ts). Absent on a receipt draft means it wasn't worked out: a person. */
  receipts?: ReceiptAnswer | null;
  /** The player typed a number and it matched several accounts or none, so nothing was linked. */
  linkMiss?: LinkSuggestion | null;
};

// "urgent" left on 2026-12-10: an urgent question that has a good answer still gets it.
export const AUTO_HUMAN_FLAGS = ["escalate", "refund_pushback", "strike_dispute", "under_16", "hold_requested"];
export const AUTO_HUMAN_CATEGORIES = ["complaint", "payment", "account", "other"];
export const REPLY_WORD_LIMIT = 40;
// A reply that gives a field's address: the address alone is about 8 words, before the parking and the way in.
export const ADDRESS_WORD_LIMIT = 55;
export const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

// WHEN A MEMBERSHIP REPLY CAN'T GO OUT ALONE (Ryan, 2026-10-31). Why it needs a person, or null. Only what
// the player has sent since our last message counts as what they're saying now.
// "refund" is NOT here since 2026-11-02: a first ask gets the policy answer on its own (Ryan's rule,
// aiDraftPolicy). Asking again after hearing it is "Refund pushback", below.
const MEMBERSHIP_ESCALATE_RX = /\b(disputes?|disputing|chargebacks?|charge back|banks?|lawyers?|attorneys?|bbb|scam\w*|fraud\w*)\b/i;
const POLICY_TOLD_RX = /\b25[- ]day|\bcancel[^.!?\n]{0,30}\b(?:by|before) the 5th|\bcancel[^.!?\n]{0,30}\bby (?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? 5\b|\bon or after the 5th|\b(?:be|been|get|got) charged\b|\bcharged (?:on|once)\b|\bnext charge\b|\b(?:the )?\w* ?charge (?:will|still|stands|went)\b/i;
const STEPS_GIVEN_RX = /\bMembership Details\b|\bCancel Membership\b/i;
const NOT_WORKING_RX = /\b(?:not|isn'?t|won'?t|doesn'?t|didn'?t|can'?t|cannot|couldn'?t|unable to)\s+(?:let(?:ting)?(?: me)?|work\w*|load\w*|go through|open\w*|click\w*|cancel\w*)\b/i;
const CANT_FIND_RX = /\b(?:can'?t|cannot|couldn'?t|unable to|don'?t|didn'?t)\s+(?:find|see)\b|\b(?:no|not an?) (?:option|button)\b|\bnot there\b/i;
export const REFUND_PUSHBACK = "Refund pushback";
export function membershipHumanReason(msgs: readonly DraftMsg[]): string | null {
  const real = msgs.filter((m) => !(m.direction === "outbound" && m.is_auto_reply === true) && m.media_kind !== "reaction");
  let split = real.length;
  while (split > 0 && real[split - 1].direction === "inbound") split--;
  const said = real.slice(split).map((m) => m.body ?? "").join("\n");
  const earlier = real.slice(0, split).filter((m) => m.direction === "outbound").map((m) => m.body ?? "");
  const word = said.match(MEMBERSHIP_ESCALATE_RX);
  if (word) return `Mentions ${word[1].toLowerCase()}`;
  if (NOT_WORKING_RX.test(said)) return "In-app cancel isn't working";
  if (CANT_FIND_RX.test(said) && earlier.some((b) => STEPS_GIVEN_RX.test(b))) return "Can't find the in-app cancel after being given the steps";
  if (said.trim() && earlier.some((b) => POLICY_TOLD_RX.test(b))) return REFUND_PUSHBACK;
  return null;
}

const FLAG_REASON: Record<string, string> = {
  escalate: "Escalate", refund_pushback: "Refund pushback", strike_dispute: STRIKE_DISPUTE_NOTE,
  under_16: "Under 16", hold_requested: "Hold requested: tell Ryan", urgent: "Urgent",
};

// A STRIKE AUTO-REPLY PROMISES NOTHING. Why it can't go out, or null. A disputed strike gets a holding
// line and only that. These words are the ones a holding line never needs, in any tense the model used.
const STRIKE_PROMISE_RX = /\b(?:remov\w*|clear\w*|reset\w*|tak(?:en?|ing) (?:it |that |them )?off|wiped?|waived?|drop(?:ped)?)\b|\bwon'?t (?:get|have|count)\b/i;
const STRIKE_COUNT_RX = /\b(?:\d+|one|two|three|four|five)\s+(?:active\s+)?strikes?\b|\bstrike\s+count\b|\bstrikes?\s+(?:left|remaining)\b/i;
export function strikeReplyProblem(reply: string, disputing: boolean): string | null {
  const promised = reply.match(STRIKE_PROMISE_RX);
  if (promised) return `the reply said "${promised[0]}"`;
  if (STRIKE_COUNT_RX.test(reply)) return "the reply stated a strike count";
  if (disputing && !/\bmatch manager\b/i.test(reply)) return "the reply isn't the holding line";
  return null;
}
// strike and membership_billing can send and can never act (there's no membership action): it isn't in the action list, and the guard refuses an action on it.
// What an admin can turn on. A category the model invents isn't here, so it can't go out on its own.
export const AUTO_CATEGORIES = ["veo", "logistics", "booking", "age", "strike", "membership_billing", "player_cancel", "match_cancelled", "needs_credit", "guest_pass", "promo_code", "field_rental", "policy", RECEIPT_CATEGORY];
/** Every category the dial lists. The always-a-person ones can be draft only or off, never auto-send. */
export const DIAL_CATEGORIES = [...AUTO_CATEGORIES, "refund", "complaint", "payment", "account", "other"];
// GUEST CODES (Ryan 2026-11-08, replacing 2026-11-07's "only a person pressing the button"): the agent may
// create one, but only for guest_pass, only when guestPass says "create" (an active, paying member with no
// live code under any slug they've held), and only once an admin turns guest_pass on as an ACTION
// category. The stored row did not hold guest_pass when this shipped, so nothing changed on deploy.
// promo_code never acts.
export const GUEST_CODE_PERSON_ONLY = "A guest code is only created by the agent for guest_pass, with the guest pass check saying create.";
export const AUTO_ACTION_CATEGORIES = ["player_cancel", "match_cancelled", "needs_credit", "guest_pass"];
export const isAutoSendLive = (c: Pick<AutoSendConfig, "enabled" | "shadow">) => c.enabled && !c.shadow;

// SHADOW HAS TO SHOW WHAT WOULD HAPPEN. It ships with both lists empty, and an empty list would make
// every decision "category not on", so five days of shadow data would say nothing about any category.
// While not live, an empty list is read as every category that could be turned on. A list that has
// been set is respected. Live reads the lists exactly as they are.
export function decisionConfig(c: AutoSendConfig): AutoSendConfig {
  // Only the allowed action list counts, live or not, whatever the stored row still says (it held
  // guest_pass and promo_code until 2026-11-07).
  const allowed = (xs: string[]) => xs.filter((x) => AUTO_ACTION_CATEGORIES.includes(x));
  if (isAutoSendLive(c)) return { ...c, action_categories: allowed(c.action_categories) };
  return {
    ...c,
    auto_categories: c.auto_categories.length ? c.auto_categories : AUTO_CATEGORIES,
    action_categories: allowed(c.action_categories.length ? c.action_categories : AUTO_ACTION_CATEGORIES),
  };
}

// AN ACCOUNT FACT, for a reply to an account we can't confirm. "your membership" left the list on 2026-11-29:
// Ryan's policy words say "Your membership renews on the 1st". A date counts unless it is one of the rule's
// own dates for today (ruleDates), which are the same for everyone.
const ACCOUNT_FACT_RX = /\$\s?\d|\byour (?:credits?|balance|bookings?|strikes?|spots?)\b|\byou (?:have|had|paid|cancell?ed|booked|played|signed up)\b/i;
const DATE_RX = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.? (\d{1,2})\b/gi;
export function statesAccountFact(reply: string, allowedDates: readonly string[] = [], anyDate = false): boolean {
  if (ACCOUNT_FACT_RX.test(reply)) return true;
  if (anyDate) return false;
  const ok = new Set(allowedDates.map((d) => d.replace(",", "").split(" ").slice(0, 2).join(" ").toLowerCase()));
  return [...reply.matchAll(DATE_RX)].some((m) => !ok.has(`${m[1].slice(0, 3).toLowerCase()} ${Number(m[2])}`));
}
/** The membership rule's dates for today, which any player may be told. */
export function ruleDates(c: Pick<DraftContext, "membership_rule_today">): string[] {
  const p = c.membership_rule_today;
  if (!p) return [];
  return p ? [p.charge_date, p.last_day_to_play, p.cancel_by, p.skips_charge_on].filter((x): x is string => !!x) : [];
}

const human = (reason: string): DecisionResult => ({ decision: "human", reason });
// What the player has sent since our last real message.
function pendingText(msgs: readonly DraftMsg[]): string {
  const real = msgs.filter((m) => !(m.direction === "outbound" && m.is_auto_reply === true) && m.media_kind !== "reaction");
  const out: string[] = [];
  for (let i = real.length - 1; i >= 0 && real[i].direction === "inbound"; i--) out.unshift(real[i].body ?? "");
  return out.join("\n");
}

export function decideAutoSend(draft: DecisionDraft, ctx: DecisionContext, config: AutoSendConfig): DecisionResult {
  if (draft.guardError) return human(`The draft failed a check: ${draft.guardError}`);
  if (draft.flags.includes("spam")) return human(SPAM_REASON);
  // OFF (the dial's bottom setting): the agent stays out of this category. The card shows no draft.
  if (config.off_categories?.includes(draft.category)) return human(agentOffReason(draft.category));
  // ESCALATED ALREADY: one escalation line per wait. The player wrote again before a person did.
  if (ctx.msgs && alreadyEscalated(ctx.msgs)) return human(ALREADY_ESCALATED);
  // A RECEIPT ASK THIS CHAT CAN'T BE SENT (Ryan, 2026-12-31): the writing phone isn't the account's, the number
  // is on several accounts, nothing is linked, or Stripe couldn't be read. Nothing goes out; a person sends it.
  if (ctx.receipts?.kind === "person") return human(ctx.receipts.reason);
  // A QUESTION ABOUT A TAX LINE (Ryan, 2027-01-01): never explained by the bot, whatever it drafted. A person answers.
  if (ctx.msgs && asksAboutTax(pendingText(ctx.msgs))) return human(TAX_QUESTION_REASON);
  // A MEMBERSHIP RECEIPT (Ryan, 2027-01-01): a person answers, whatever the bot drafted. Links are for match payments only.
  if (ctx.msgs && asksForMembershipReceipt(pendingText(ctx.msgs))) return human(MEMBERSHIP_RECEIPT_REASON);
  // ...and no reply carries an invoice link, however it got there.
  if (receiptLinksIn(draft.reply).some((u) => /invoice\.stripe\.com|\/receipts\/invoices\//i.test(u))) return human(MEMBERSHIP_RECEIPT_REASON);
  if (draft.category === RECEIPT_CATEGORY && !ctx.receipts) return human(RECEIPT_NOT_RUN);
  if (draft.category === RECEIPT_CATEGORY && !ctx.context.account_confirmed) return human(RECEIPT_NO_ACCOUNT);
  if (draft.category === RECEIPT_CATEGORY && draft.action) return human("A receipt reply can't carry an action.");
  // THE MODEL'S OWN NEXT STEP (Ryan, 2026-11-29): a question for Ryan or an escalation never sends its reply.
  // A BOT QUESTION STILL ANSWERS (Ryan, 2026-12-10): its reply goes through every check below; the question is
  // recorded for review either way (the tick). Only one with no reply stops here.
  if (draft.next_step === "bot_question" && !draft.reply.trim()) return human(botQuestionReason(draft.bot_question ?? null));
  if (draft.next_step === "escalate") return human(ESCALATE_REASON);
  // A RECEIPT REPLY WITH NO RECEIPT LINK IS NEVER SENT (Ryan, 2027-01-01), nor one with a link that isn't this
  // player's. "A receipt reply" is any reply to a player who asked for a receipt (the receipt check ran), or one
  // the model filed as receipt. The one exception is the paid-with-credit answer, confirmed from the booking data.
  if ((draft.category === RECEIPT_CATEGORY || ctx.receipts?.kind === "ready") && draft.reply.trim()) {
    const rp = receiptSendProblem({ reply: draft.reply, receipts: ctx.receipts, matchIds: draft.match_ids, matches: ctx.context.recent_matches });
    if (rp) return human(rp);
  }
  if (draft.image_unreadable && !draft.reply.trim()) return human("Image unreadable");
  // NOTHING TO ANSWER (spam, a thanks the filters missed): silent, before any category rule turns it into a question.
  if (!draft.reply.trim()) return human(NO_REPLY_REASON);
  // ONE HOLDING LINE PER BURST (2026-11-02). We held them last time and they wrote again: a person.
  if (ctx.msgs && waitingOnLookup(ctx.msgs)) return human(WAITING_ON_LOOKUP);
  if (ctx.linkMiss && ctx.linkMiss.kind !== "one") return human(linkSuggestionText(ctx.linkMiss));
  // A disputed strike escalates (2026-11-29): the old holding line promised a check with the match manager.
  const flag = draft.flags.find((f) => AUTO_HUMAN_FLAGS.includes(f));
  if (flag) return human(FLAG_REASON[flag] ?? flag);
  // THE QUESTION DOESN'T FIT THE LINKED ACCOUNT (Ryan, 2026-12-10): ask which account is theirs, say nothing
  // about this one. That ask goes out on its own whatever the category; the player's next message relinks.
  if (draft.flags.includes("account_mismatch") && ctx.context.account_confirmed) {
    if (draft.action) return human(`${ACCOUNT_MISMATCH_REASON} The reply can't carry an action.`);
    if (!ASKS_FOR_ACCOUNT_RX.test(draft.reply)) return human(`${ACCOUNT_MISMATCH_REASON} The reply doesn't ask for the phone number on their account.`);
    if (ASKS_FOR_EMAIL_RX.test(draft.reply)) return human(`${ACCOUNT_MISMATCH_REASON} The reply asks for an email; ask for the phone number only.`);
    if (statesAccountFact(draft.reply)) return human(`${ACCOUNT_MISMATCH_REASON} The reply states an account fact.`);
    if (wordCount(draft.reply) > REPLY_WORD_LIMIT) return human("Reply too long");
    const st = stallPhrase(draft.reply);
    if (st) return human(`${STALL_REASON_LEAD} ("${st}")`);
    if (ctx.windowClosed) return human("The WhatsApp window is closed.");
    if (ctx.staffOwns) return human(STAFF_OWNS_REASON);
    return { decision: "auto_send", reason: ACCOUNT_MISMATCH_REASON };
  }
  if (draft.category === "strike") {
    const problem = strikeReplyProblem(draft.reply, false);
    if (problem) return human(`Strike question: ${problem}`);
    if (draft.action) return human("A strike reply can't carry an action.");
  }
  // A QUESTION ABOUT payment, refunds or an account is answered from the playbook (Ryan, 2026-11-29): only a
  // request to DO something in these categories goes to a person. A question here is decided as "policy".
  if (AUTO_HUMAN_CATEGORIES.includes(draft.category) && draft.request_kind !== "question") return human(`Category ${draft.category} always goes to a person.`);
  if (draft.category === "policy" && draft.request_kind !== "question") return human("A request to do something to an account goes to a person.");
  if (wordCount(draft.reply) > (explainsPolicy(draft) ? POLICY_WORD_LIMIT : givesAddress(draft.reply, ctx.context.fields) ? ADDRESS_WORD_LIMIT : REPLY_WORD_LIMIT)) return human("Reply too long");
  // NO STALLING, no exceptions since 2026-11-29. An auto-send never promises a step nobody will take.
  const stall = stallPhrase(draft.reply);
  if (stall) return human(`${STALL_REASON_LEAD} ("${stall}")`);
  if (draft.category === "membership_billing" && VAGUE_DATE_RX.test(draft.reply) && !REAL_DATE_RX.test(draft.reply)) return human("A membership reply needs real dates, not \"the 5th\" or \"next month\".");
  // A CUT-SHORT COMPLAINT about a match nobody marked: the city manager knows, the draft doesn't.
  if (ctx.msgs && complainsCutShort(pendingText(ctx.msgs)) && !ctx.context.recent_matches.some((m) => m.cut_short)) return human(NOT_MARKED_CUT_SHORT);
  if (draft.category === "membership_billing") {
    // THE RULE IS THE SAME FOR EVERYONE (2026-11-29): an unconfirmed account gets the policy answer, never an
    // action, and never an account fact (checked below with the rule's own dates allowed).
    if (!ctx.context.account_confirmed && (draft.action || draft.request_kind !== "question")) return human("The account is unconfirmed.");
    // A CHARGE ON AN ACCOUNT WITH NO MEMBERSHIP (Ryan, 2026-12-10): the model should have flagged it; it didn't.
    if (ctx.context.account_confirmed && !ctx.context.membership && ctx.msgs && CHARGE_WORDS_RX.test(pendingText(ctx.msgs))) return human(MISMATCH_UNFLAGGED);
    if (draft.action) return human("A membership reply can't carry an action.");
    if (/\brefund(?:ed|ing)?\b/i.test(draft.reply) && !/\b(?:no|not|isn'?t|can'?t|won'?t|don'?t)\b[^.!?]{0,40}\brefund/i.test(draft.reply)) return human("The reply talks about a refund the rule doesn't give.");
    if (!ctx.msgs) return human("The conversation couldn't be read.");
    const why = membershipHumanReason(ctx.msgs);
    if (why) return human(why);
  }
  if (draft.category === "guest_pass") {
    const g = ctx.guestPass;
    if (!g) return human("Guest passes: the guest pass check didn't run.");
    if (g.kind === "person") return human(g.reason);
    if (g.kind !== "create" && draft.action) return human(GUEST_CODE_PERSON_ONLY);
  } else if (draft.action?.kind === "issue_guest_code") return human(GUEST_CODE_PERSON_ONLY);
  if (ctx.windowClosed) return human("The WhatsApp window is closed.");
  if (ctx.staffOwns) return human(STAFF_OWNS_REASON);
  // A membership POLICY answer to an unknown account may name any date: there are no account dates to state
  // (the context carries none), so a date there is the rule worked out, like "cancel on Nov 30" for "the 30".
  const policyAnswer = draft.category === "membership_billing" && draft.request_kind === "question" && !draft.action;
  if (!ctx.context.account_confirmed && statesAccountFact(withoutMatchPrices(draft.reply, ctx.context.match_details), ruleDates(ctx.context), policyAnswer)) return human("The account is unconfirmed and the reply states an account fact.");
  // DRAFT ONLY (the dial's middle setting): a person sends it. The rest is still worked out, so the review
  // can show what the agent would have done with the category on (Ryan 2026-11-08: one day on draft only).
  // A question in a human-only category is a policy question for the dial: "policy" decides whether it sends.
  // A REFUND QUESTION is a policy question too (Ryan, 2026-12-10: "will I get my money back?" is answered).
  const dialCategory = [...AUTO_HUMAN_CATEGORIES, "refund"].includes(draft.category) && draft.request_kind === "question" ? "policy" : draft.category;
  const draftOnly = !config.auto_categories.includes(dialCategory);
  const r = decideCategoryOn(draft, ctx, config);
  if (!draftOnly) return r;
  const lead = `Category ${draft.category} isn't turned on.`;
  return human(r.decision === "human" ? `${lead} ${r.reason}` : `${lead} ${WOULD_HAVE_SENT} ${r.reason}`);
}

/** Leads a draft-only decision whose category, turned on, would have gone out on its own. */
export const WOULD_HAVE_SENT = "Would have sent on its own:";

function decideCategoryOn(draft: DecisionDraft, ctx: DecisionContext, config: AutoSendConfig): DecisionResult {
  const action = draft.action;
  if (!action) return { decision: "auto_send", reason: `Category ${draft.category} is on.` };
  if (!config.action_categories.includes(draft.category)) return human(`Actions aren't turned on for ${draft.category}.`);
  if (!ctx.context.account_confirmed) return human("An action needs a confirmed account.");
  if (action.kind === "issue_guest_code") {
    // Checked above: guest_pass, and the check said create. The tick re-reads every fact before the write.
    return ctx.guestPass?.kind === "create"
      ? { decision: "auto_send_with_action", reason: `Guest code ${ctx.guestPass.code}: active paying member, no live code on any of their slugs.` }
      : human(GUEST_CODE_PERSON_ONLY);
  }

  const amount = action.amount_cents;
  if (amount == null || amount <= 0) return human("The credit has no amount.");
  const usd = (n: number) => `$${(n / 100).toFixed(2)}`;
  if (amount > config.credit_cap_cents) return human(`Credit of ${usd(amount)} is over the ${usd(config.credit_cap_cents)} cap.`);
  // THE MATCH THE CREDIT NAMES, and only that one (Ryan, 2026-12-31).
  const found = creditMatchIn(ctx.context.recent_matches, action.match_id);
  if (!found.ok) return human(found.error);
  const m = found.match;
  if (m.still_booked !== false) return human(m.still_booked ? STILL_BOOKED : "Whether the player still has a spot in that match isn't known.");
  if (m.spots_booked != null && m.spots_booked > 1) return human(SEVERAL_SPOTS);
  if (m.already_credited) return human(ALREADY_CREDITED);
  const unpaid = paidProblem([m], amount);
  if (unpaid) return human(unpaid);
  if (centsOf(m.credit_amount) !== amount) return human(`Credit of ${usd(amount)} isn't a match price in context: it isn't what the player paid for the match it names.`);
  if (CLUB_CANCELLED.has(m.status)) return human("That match is already cancelled and credited.");
  // A MATCH CUT SHORT is ours to credit, like a match we cancelled: no courtesy rule, still the cap.
  if (draft.category === "match_cancelled" && m.cut_short && m.status === "played") {
    return { decision: "auto_send_with_action", reason: `Credit of ${usd(amount)} for a match marked cut short, within the ${usd(config.credit_cap_cents)} cap.` };
  }
  // NOTHING ELSE IS AUTOMATIC (Ryan, 2026-12-30): poor hosting, a late host, a match the player missed. The only
  // credits the bot gives on its own are a match marked cut short (above) and the one courtesy credit for the
  // player's own late cancel of THAT match. Everything else goes to a person.
  if (m.status !== "player_cancelled") return human(NOT_AUTO_CREDIT);
  if (!ctx.context.courtesy_credit_eligible) return human("This player has had a courtesy credit, is a member, or their history couldn't be read.");
  return { decision: "auto_send_with_action", reason: `Credit of ${usd(amount)} is what the player paid for the spot, within the ${usd(config.credit_cap_cents)} cap, and no prior courtesy.` };
}

// ── auto-send: the one shape allowed through /api/crm/send without a person ────────────────────

export type AutoSendCheck = { thread_id: string; draft_text: string | null; decision: string | null; hold_status: string | null; hold_until: string | null; outcome: string };

// Nothing else gets past no_human_actor. The text must be the stored draft's, so holding the cron
// secret doesn't let anyone say anything else to a player.
export function autoSendAllowed(d: AutoSendCheck | null, config: AutoSendConfig | null, args: { threadId: string; body: string; now: number }): boolean {
  if (!d || !config || !isAutoSendLive(config)) return false;
  if (d.thread_id !== args.threadId || d.outcome !== "pending") return false;
  if (d.decision !== "auto_send" && d.decision !== "auto_send_with_action") return false;
  if (d.hold_status !== "sending" || !d.hold_until) return false;
  const until = Date.parse(d.hold_until);
  if (!Number.isFinite(until) || until > args.now) return false;
  return d.draft_text != null && d.draft_text === args.body;
}

// ── auto-send: the kill switch ─────────────────────────────────────────────────────────────────

export const KILL_REPLY_RX = /\b(?:wrong|no|that['’]?s not|refund\w*|human)\b/i;
// AFTER A MEMBERSHIP AUTO-SEND, "refund" is the expected answer, not a sign the reply was wrong (Ryan,
// 2026-11-02): refund denials go out on their own now, and the 1st of every month would trip the switch.
// Every other word still counts there, and "refund" still counts after every other category.
export const KILL_REPLY_MEMBERSHIP_RX = /\b(?:wrong|no|that['’]?s not|human)\b/i;
export const killReplyRx = (category: string | null | undefined) => (category === "membership_billing" ? KILL_REPLY_MEMBERSHIP_RX : KILL_REPLY_RX);
export const KILL_WINDOW_MS = 3600e3;
export const KILL_REPLY_WITHIN_MS = 30 * 60e3;
export const KILL_MAX_BAD = 3;

// How many auto-sends in the last hour drew a complaint-shaped reply within 30 minutes. Each auto-send
// counts once. More than 3 trips it. These are whole words, so "know" isn't "no", but "no worries" is.
export function badAutoSendReplies(
  sent: readonly { thread_id: string; sent_at: string; category?: string | null }[],
  inbound: readonly { thread_id: string; sent_at: string; body: string | null }[],
  now: number,
): number {
  return sent.filter((s) => {
    const t = Date.parse(s.sent_at);
    if (!(now - t <= KILL_WINDOW_MS)) return false;
    return inbound.some((m) => {
      const at = Date.parse(m.sent_at);
      return m.thread_id === s.thread_id && at > t && at - t <= KILL_REPLY_WITHIN_MS && killReplyRx(s.category).test(m.body ?? "");
    });
  }).length;
}
