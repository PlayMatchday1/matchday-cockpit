// CLAUDE DRAFTS — the orchestration, with every outside dependency injected.
//
// The route (src/app/api/crm/threads/[id]/ai-draft/route.ts) supplies Supabase reads/writes, the
// MatchDay profile read and the Anthropic call; scripts/ai-draft-test.ts supplies fakes. So the
// decisions that cost money or reach a third party — skip this thread, reuse a stored draft, stop at
// the cap, refuse a draft that broke a rule — are asserted inside `npm run verify` without a
// network call.
//
// ONE MODEL CALL PER RUN. A draft that fails a guard is stored as `failed` and shown as such; staff
// press Regenerate. The inbound tick alone may run once more for the same message, with repairNote
// saying why the first couldn't go out (Ryan, 2026-12-10: everything that isn't a person's job is answered). Reopening a thread re-uses the draft already made for the
// same player message, unless it has gone STALE (made more than 2 hours ago, or a match it mentions
// has started since): then it is superseded and a fresh one is made. Stale is only ever asked here,
// when a person opens the thread: nothing regenerates on a timer, and the card holds its request while
// the tab is hidden. A failed or discarded draft stays put until someone presses Regenerate.
//
// A DRAFT WHOSE ACTION WAS PRESSED IS NEVER REPLACED. Its reply describes money that moved, and a new
// draft could propose moving it again.

import { offUsHandoff } from "@/lib/aiDraftOffUs";
import { isUsAccount, stripeAccountOf } from "@/lib/cityAccount";
import { savedAnswersForModel } from "@/lib/botQuestions";
import {
  buildDraftContext, buildDraftRequest, CONTEXT_MATCHES, capReached, draftCostUsd, draftEligibility, guardDraft,
  monthStartUtcIso, parseDraftOutput, finalStaffNotes, MONTHLY_CAP_USD, SKIP_REASON_TEXT, AI_DRAFT_MODEL,
  accountConfirmed, isMemberNow, unconfirmedReason, extractPhoneNumbers, decideLinkSuggestion, staffRepliesConfirmAccount, isStaffReply, selectExamples, imagesToAttach,
  pastExchanges, selectPastAnswers, type PastMsg,
  type PaymentRule, type DraftContext, type DraftContextIn, type DraftImage, type DraftMsg, type DraftOutput, type DraftRequest, type SkipReason, type LinkSuggestion,
} from "@/lib/aiDraftModel";
import {
  buildClock, matchKey, scheduleWindow, selectSchedule, staleDraftReason, tzForCity, FALLBACK_TZ, type ScheduleRow,
} from "@/lib/aiDraftClock";
import {
  nextThreadCity, type CitySource,
} from "@/lib/aiDraftPolicy";
import { CITY_SCOPES } from "@/lib/cityScope";
import { guestCodeToFill, type GuestPassAnswer } from "@/lib/guestPass";
import { asksForReceipt, asksForMembershipReceipt, MEMBERSHIP_RECEIPT_REASON, receiptAccess, fillReceiptLinks, receiptRefsIn, receiptNote, RECEIPT_MANY_ACCOUNTS, RECEIPT_NOT_RUN, RECEIPT_UNREADABLE, RECEIPT_OTHER_ACCOUNT, type ReceiptAnswer, type ReceiptItem } from "@/lib/receipts";
import { staffConfirmedMembership } from "@/lib/aiDraftAction";
import { fieldsForDraft, isPlaceQuestion, type FieldRecord } from "@/lib/aiDraftFields";
import { matchesForDraft, matchTimeSources, pickMatches, upcomingBookings, type MatchRecord } from "@/lib/aiDraftMatches";

export const SCHEMA_FAILED_STOP = "schema_enforcement_failed";
export const SCHEMA_FAILED_MESSAGE = "The draft didn't come back in the agreed shape (the model said so itself). Try Regenerate.";
export const RELINKED_NOTE = "Relinked: the question didn't fit the old account, and the player sent this one's details.";

// The draft behind our last auto-sent message before the player's latest run, if that was the bot.
export function lastBotDraftBefore(msgs: readonly DraftMsg[], beforeIso: string): string | null {
  const t = Date.parse(beforeIso);
  const out = [...msgs].reverse().find((m) => m.direction === "outbound" && m.is_auto_reply !== true && Date.parse(m.sent_at) < t);
  return out?.auto_sent_draft_id ?? null;
}

// The one account the phone number the player typed is on; null for none or several. PHONE ONLY (Ryan,
// 2026-12-10): an email never links or relinks a chat.
async function accountFromTyped(deps: DraftDeps, pending: readonly DraftMsg[]): Promise<number | null> {
  const phones = pending.flatMap((m) => extractPhoneNumbers(m.body ?? ""));
  if (phones.length > 0) {
    const s = decideLinkSuggestion(phones[phones.length - 1], await deps.findAccountsByPhone(phones[phones.length - 1]).catch(() => []));
    if (s?.kind === "one") return s.player_id;
  }
  return null;
}

export type MembershipCharge = { at: string; amountCents: number; chargeId: string | null };

export type StoredDraft = {
  id: string;
  outcome: string;
  draft_text: string | null;
  staff_notes: string | null;
  category: string | null;
  error: string | null;
  created_at: string;
  context_keys?: string[] | null;
  reply_without_action?: string | null;
  action?: StoredAction | null;
  action_status?: string | null;
  decision?: string | null;
  decision_reason?: string | null;
};

// What the button will do, fixed when the draft is made. balance_cents is the balance the draft saw:
// the credit route aborts if it has moved, which also stops a second press.
export type StoredAction = {
  kind: "credit" | "issue_guest_code" | "refund_membership"; amount_cents: number | null; reason: string; is_courtesy: boolean; player_id: number; balance_cents: number | null;
  /** credit only: the one match the credit is for. Absent on a draft from before 2026-12-31. */
  match_id?: number | null;
  /** refund_membership only: the Stripe charge to refund and the MatchDay membership row to end. */
  charge_id?: string | null; membership_id?: number | null;
};

export const ACTION_LOCKED = new Set(["applying", "landed", "unknown"]);
export const CONFIRMED_BY_STAFF_NOTE = "Account confirmed from earlier staff replies in this thread";
export const AUTO_LINKED_NOTE = "Auto-linked from typed number";
// What "Use draft" fills when nobody presses the refund button: no claim that it happened.
export const REFUND_WITHOUT_ACTION = "Thanks for asking before the 5th. A teammate will refund that charge and end your membership today.";

export type DraftThread = {
  channel: string; player_id: number | null; match_ambiguous: boolean; account_confirmed: boolean;
  /** crm_threads.city_code / city_source (migration 0250). Absent before it. */
  city_code?: string | null; city_source?: CitySource | null;
};

export type NewDraftRow = {
  thread_id: string;
  based_on_message_id: string;
  requested_by_user_id: string | null;
  model: string;
  playbook_version: string;
  category: string | null;
  draft_text: string | null;
  staff_notes: string | null;
  context_keys: string[];
  reply_without_action: string | null;
  action: StoredAction | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number;
  error: string | null;
  outcome: "pending" | "failed";
};

export type ModelReply = {
  text: string | null;
  stopReason: string | null;
  usage: { input_tokens?: number | null; output_tokens?: number | null; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null };
};

export type DraftDeps = {
  threadId: string;
  requestedBy: string | null;
  regenerate: boolean;
  now: () => number;
  hasKey: boolean;
  loadThread: () => Promise<DraftThread | null>;
  /** Link the thread to the one account the player's typed number matched (change_log reason
   *  AUTO_LINKED_NOTE). True only when the link LANDED. Absent = suggest only, as before. */
  autoLink?: (playerId: number) => Promise<boolean>;
  /** Every outbound message to this player, in all their threads. For "already explained". */
  loadPlayerOutbound?: (playerId: number) => Promise<{ body: string | null; sent_at: string; is_auto_reply: boolean | null }[]>;
  /** A landed membership refund on this account: change_log, or a Stripe membership refund on any of
   *  the player's Stripe customers (fin_txn). Throws when it can't be read. */
  priorMembershipRefund?: (playerId: number) => Promise<boolean>;
  /** This month's paid membership renewal in Stripe (stripe_member_invoices), or null. Throws on a read error. */
  membershipCharge?: (playerId: number, monthStartIso: string) => Promise<MembershipCharge | null>;
  /** Store the thread's city (migration 0250). Absent = threads carry no city yet. */
  setThreadCity?: (code: string, source: CitySource) => Promise<void>;
  loadMessages: () => Promise<DraftMsg[]>;
  latestDraftFor: (basedOnMessageId: string) => Promise<StoredDraft | null>;
  supersedePending: () => Promise<void>;
  /** Sum of cost_usd since the given instant. MUST throw on a read error — the cap fails closed. */
  monthSpendUsd: (sinceIso: string) => Promise<number>;
  /** How many accounts carry this thread's phone. Only asked for an unconfirmed linked thread. */
  countAccounts: () => Promise<number | null>;
  /** Accounts whose phone is exactly this 10-digit number, in either stored shape. */
  findAccountsByPhone: (digits10: string) => Promise<{ id: number; first_name: string | null }[]>;
  /** The flags on a stored draft ("[flags: …]" in staff_notes). */
  draftFlags?: (draftId: string) => Promise<string[]>;
  /** Recent messages from OTHER chats, oldest first, for past staff answers to similar questions. Optional. */
  loadPastMessages?: () => Promise<PastMsg[]>;
  /** The Stripe account of a city code, from its own matches (lib/cityAccount). Optional: without it, the code alone decides. */
  cityAccount?: (cityCode: string) => Promise<number>;
  /** The Stripe account of a linked account's home city, for a chat whose account isn't confirmed. Nothing else is read. */
  homeAccount?: (playerId: number) => Promise<number>;
  /** Why the last draft for this message couldn't be sent: the tick's one retry (Ryan, 2026-12-10). */
  repairNote?: string | null;
  /** Called ONLY for a confirmed thread: an unconfirmed one sends no account data at all. */
  loadContext: (thread: { player_id: number | null; match_ambiguous: boolean }) => Promise<{ ctx: DraftContextIn; keys: string[] } | { forbidden: true }>;
  /** Every account whose phone is the number this chat writes from (never a typed one). Throws when unreadable. */
  accountsOnThreadPhone?: () => Promise<{ id: number }[]>;
  /** The player's receipt list, read from Stripe now (src/lib/receiptsStripe). Throws when it can't be read. */
  loadReceipts?: (playerId: number) => Promise<ReceiptItem[]>;
  /** When players in a city are charged, from its upcoming matches in our copy. Optional: without it the rule is unknown. */
  loadPaymentRule?: (cityCode: string) => Promise<PaymentRule>;
  /** Our field records, read now and already cut down (aiDraftFields.toFieldRecord). Throws when unreadable.
   *  Optional: without it, or on a failed read, the bot points to the match page. */
  loadFields?: () => Promise<FieldRecord[]>;
  /** These matches, read live now and already cut down (aiDraftMatches.toMatchRecord). One that can't be read is left out. */
  loadMatchRecords?: (ids: number[]) => Promise<MatchRecord[]>;
  /** Every non-deleted match whose WALL CLOCK start_date is in [fromWall, toWall), all cities. */
  loadScheduleRows: (window: { fromWall: string; toWall: string }) => Promise<ScheduleRow[]>;
  /** The category of this thread's latest categorized draft, if it has one. */
  priorCategory: () => Promise<string | null>;
  /** Recent outbound staff messages, newest first: in that category, or across all when null. */
  loadExampleMessages: (category: string | null) => Promise<DraftMsg[]>;
  /** Ryan's saved answers (crm_bot_answers, 0277), newest first. Optional: a read that fails drafts without them. */
  loadSavedAnswers?: () => Promise<{ question: string; answer: string }[]>;
  /** The player's image, downscaled for the model. Null when it couldn't be read. */
  loadImage?: (messageId: string, storagePath: string) => Promise<DraftImage | null>;
  /** Actions pressed on this thread lately whose write landed or may have. */
  appliedActions: () => Promise<{ kind: string }[]>;
  playbook: () => { text: string; version: string };
  callModel: (req: DraftRequest) => Promise<ModelReply>;
  insertDraft: (row: NewDraftRow) => Promise<{ id: string; created_at: string }>;
  /** The guest pass answer for a confirmed account (src/lib/guestPassLoad). Absent = guest passes go to a person. */
  loadGuestPass?: (a: { playerId: number; membership: DraftContextIn["membership"]; staffConfirmed: boolean }) => Promise<GuestPassAnswer>;
  /** Called with what the decision needs, after a guarded draft is stored. The auto-send tick uses it. */
  afterDraft?: (d: { draftId: string; output: DraftOutput; context: DraftContext; msgs: DraftMsg[]; linkMiss: LinkSuggestion | null; guestPass: GuestPassAnswer | null; receipts?: ReceiptAnswer | null }) => Promise<void>;
};

// What makes a guest pass check worth reading: our database only, so a wide net costs nothing at MatchDay.
export const GUEST_WORDS_RX = /\bguests?\b|\bpass(?:es)?\b|\bfp\b|\bfriends?\b|referr|invit|\bamig[oa]s?\b|c[oó]digo|\bcode\b/i;

export type DraftView = {
  id: string; text: string; staff_notes: string[]; category: string | null; flags: string[]; created_at: string;
  text_without_action: string | null; action: StoredAction | null; action_status: string | null;
  decision: string | null; decision_reason: string | null;
};

// A suggestion rides on every result after eligibility, so the card can offer "Link" even when the
// draft itself is reused, failed or paused by the cap.
type WithLink = { link_suggestion?: LinkSuggestion | null };
export type DraftResult =
  | { status: "skipped"; reason: SkipReason; message: string }
  | ({ status: "not_configured"; message: string } & WithLink)
  | ({ status: "cap_reached"; spent_usd: number; message: string } & WithLink)
  | { status: "forbidden"; message: string }
  | { status: "not_found"; message: string }
  | ({ status: "discarded"; draft_id: string; message: string } & WithLink)
  | ({ status: "failed"; draft_id: string | null; message: string } & WithLink)
  | ({ status: "ok"; reused: boolean; draft: DraftView } & WithLink);

const flagsFromNotes = (notes: string | null) => {
  const m = notes?.match(/^\[flags: ([^\]]*)\]/);
  return m ? m[1].split(",").map((s) => s.trim()).filter(Boolean) : [];
};
// Stored as "[flags: a, b]\n- note\n- note". A row written before notes became bullets is one line.
const viewOf = (d: StoredDraft): DraftView => ({
  id: d.id, text: d.draft_text ?? "",
  staff_notes: (d.staff_notes ?? "").replace(/^\[flags: [^\]]*\]\s*/, "").split(/\n+/).map((l) => l.replace(/^- /, "").trim()).filter(Boolean),
  category: d.category, flags: flagsFromNotes(d.staff_notes), created_at: d.created_at,
  text_without_action: d.reply_without_action ?? null, action: d.action ?? null, action_status: d.action_status ?? null,
  decision: d.decision ?? null, decision_reason: d.decision_reason ?? null,
});

export async function runDraft(deps: DraftDeps): Promise<DraftResult> {
  let thread = await deps.loadThread();
  if (!thread) return { status: "not_found", message: "Thread not found." };

  const msgs = await deps.loadMessages();
  const elig = draftEligibility(msgs, thread.channel, deps.now());
  if (!elig.ok) return { status: "skipped", reason: elig.reason, message: SKIP_REASON_TEXT[elig.reason] };

  // UNCONFIRMED ACCOUNT. No account data is loaded, and if the player has just typed a phone
  // number, look it up (digits only) and SUGGEST the match. Nothing here links anything.
  let flags = { linked: thread.player_id != null, ambiguous: thread.match_ambiguous, confirmed: thread.account_confirmed };
  let confirmed = accountConfirmed(flags);
  let link_suggestion: LinkSuggestion | null = null;
  let autoLinked = false;
  let relinked = false;
  if (!confirmed) {
    const typed = elig.pending.flatMap((m) => extractPhoneNumbers(m.body ?? ""));
    if (typed.length > 0) link_suggestion = decideLinkSuggestion(typed[typed.length - 1], await deps.findAccountsByPhone(typed[typed.length - 1]));
    // ONE ACCOUNT ON THE NUMBER THEY TYPED: link it now and answer with the account in hand, in this
    // same reply. No "give me a sec to find your account" (2026-11-02). Several or none: a person.
    if (link_suggestion?.kind === "one" && deps.autoLink) {
      const landed = await deps.autoLink(link_suggestion.player_id).catch(() => false);
      const reread = landed ? await deps.loadThread() : null;
      if (reread && reread.player_id === link_suggestion.player_id) {
        thread = reread;
        flags = { linked: true, ambiguous: thread.match_ambiguous, confirmed: thread.account_confirmed };
        confirmed = accountConfirmed(flags);
        autoLinked = confirmed;
        if (autoLinked) link_suggestion = null;
      }
    }
  }
  // THE WRONG ACCOUNT, ANSWERED (Ryan, 2026-12-10). Our last message asked which account is theirs because the
  // question didn't fit the linked one (flag account_mismatch). A phone number they send now that is on exactly
  // one OTHER account relinks the chat, through the same linkThread as the Link button, before the model writes.
  if (confirmed && thread.player_id != null && deps.autoLink && deps.draftFlags) {
    const askedId = lastBotDraftBefore(msgs, elig.pending[0]?.sent_at ?? elig.basedOn.sent_at);
    if (askedId && (await deps.draftFlags(askedId).catch(() => [] as string[])).includes("account_mismatch")) {
      const found = await accountFromTyped(deps, elig.pending);
      if (found != null && found !== thread.player_id) {
        const landed = await deps.autoLink(found).catch(() => false);
        const reread = landed ? await deps.loadThread() : null;
        if (reread && reread.player_id === found) {
          thread = reread;
          flags = { linked: true, ambiguous: thread.match_ambiguous, confirmed: thread.account_confirmed };
          confirmed = accountConfirmed(flags);
          autoLinked = confirmed;
          relinked = true;
        }
      }
    }
  }
  const linkMiss = link_suggestion && link_suggestion.kind !== "one" ? link_suggestion : null;
  const withLink = <T extends DraftResult>(x: T): T => (link_suggestion ? { ...x, link_suggestion } : x);

  // A draft already exists for this exact player message: show it, don't pay for another. A
  // discarded or failed one stays put until someone presses Regenerate.
  let supersede = deps.regenerate;
  const prior = await deps.latestDraftFor(elig.basedOn.id);
  if (prior?.outcome === "pending" && ACTION_LOCKED.has(prior.action_status ?? "")) {
    return withLink({ status: "ok", reused: true, draft: viewOf(prior) });
  }
  if (!deps.regenerate) {
    if (prior?.outcome === "pending") {
      if (!staleDraftReason(prior, deps.now())) return withLink({ status: "ok", reused: true, draft: viewOf(prior) });
      supersede = true; // stale: replaced below, once the cap allows a new one
    }
    if (prior?.outcome === "discarded") return withLink({ status: "discarded", draft_id: prior.id, message: "Draft discarded." });
    if (prior?.outcome === "failed") return withLink({ status: "failed", draft_id: prior.id, message: prior.error ?? "The last draft failed." });
  }

  if (!deps.hasKey) return withLink({ status: "not_configured", message: "Drafts are off: ANTHROPIC_API_KEY isn't set on the server." });

  // THE $20 CAP, checked before any model call. A failed spend read stops drafting too.
  let spent: number;
  try {
    spent = await deps.monthSpendUsd(monthStartUtcIso(deps.now()));
  } catch {
    return withLink({ status: "cap_reached", spent_usd: NaN, message: "Drafting is paused: this month's draft spend couldn't be checked." });
  }
  if (capReached(spent)) {
    return withLink({ status: "cap_reached", spent_usd: spent, message: `Drafting is paused for the rest of the month: the $${MONTHLY_CAP_USD} draft budget is used up ($${spent.toFixed(2)} spent).` });
  }

  let ctxIn: DraftContextIn;
  let keys: string[];
  let reason: string | null = null;
  // LINKED BUT UNCONFIRMED, AND A PERSON ALREADY KNEW WHO THIS IS. The account's data is read only to
  // make this check, and only when there is a staff message to check. If nothing in those messages
  // matches the account, what was read goes no further than this block.
  let confirmedByStaff: { ctx: DraftContextIn; keys: string[] } | null = null;
  if (!confirmed && flags.linked && msgs.some(isStaffReply)) {
    const loaded = await deps.loadContext(thread);
    if (!("forbidden" in loaded) && staffRepliesConfirmAccount(msgs, loaded.ctx)) confirmedByStaff = loaded;
  }
  if (confirmedByStaff) {
    ctxIn = { ...confirmedByStaff.ctx, confirmed: true, nowMs: deps.now() };
    keys = confirmedByStaff.keys;
    reason = CONFIRMED_BY_STAFF_NOTE;
  } else if (confirmed) {
    const loaded = await deps.loadContext(thread);
    if ("forbidden" in loaded) return { status: "forbidden", message: "This player is outside your city." };
    ctxIn = { ...loaded.ctx, confirmed: thread.account_confirmed, nowMs: deps.now() };
    keys = loaded.keys;
    if (autoLinked) reason = relinked ? RELINKED_NOTE : AUTO_LINKED_NOTE;
  } else {
    const accountCount = flags.linked ? await deps.countAccounts() : 0;
    ctxIn = { ...flags, accountCount, firstName: null, city: null, isMember: null, membership: null, creditsCents: null, matchesPlayed: null, strikes: null, matches: [], nowMs: deps.now() };
    keys = ["account"];
    reason = unconfirmedReason(ctxIn);
  }
  /* WHICH STRIPE ACCOUNT (Ryan, 2027-01-01). A confirmed account answers for itself (the membership it holds,
   * else its home city). Otherwise the account the phone is linked to, then the chat's own city. */
  const accountOfCity = async (code: string) => (deps.cityAccount ? await deps.cityAccount(code).catch(() => stripeAccountOf(null, code)) : stripeAccountOf(null, code));
  if (ctxIn.stripeAccount == null) {
    const home = thread.player_id != null && deps.homeAccount ? await deps.homeAccount(thread.player_id).catch(() => null) : null;
    const code = ctxIn.cityCode ?? thread.city_code ?? null;
    if (home != null && !isUsAccount(home)) ctxIn.stripeAccount = home;
    else if (code) ctxIn.stripeAccount = await accountOfCity(code);
    else if (home != null) ctxIn.stripeAccount = home;
  }
  // THE MEMBERSHIP REFUND RULE IS GONE (Ryan, 2026-12-10): no eligibility is worked out and none reaches the
  // model. A player who wants a membership charge back is escalated as a refund, and a person decides.

  // GUEST PASSES (Ryan 2026-11-08): worked out here, from our copy, so the model only reads the answer.
  if (GUEST_WORDS_RX.test(elig.pending.map((m) => m.body ?? "").join("\n"))) {
    if (!accountConfirmed({ ...flags, confirmed: ctxIn.confirmed })) ctxIn.guestPass = { kind: "ask_phone" };
    else if (deps.loadGuestPass && thread.player_id != null) {
      ctxIn.guestPass = await deps.loadGuestPass({
        playerId: thread.player_id, membership: ctxIn.membership,
        staffConfirmed: staffConfirmedMembership(msgs.filter(isStaffReply).map((m) => m.body ?? "")),
      }).catch((): GuestPassAnswer => ({ kind: "person", reason: "Guest passes: the check failed." }));
    } else ctxIn.guestPass = { kind: "person", reason: "Guest passes: the check isn't wired here." };
    keys = [...keys, `guest_pass:${ctxIn.guestPass.kind}`];
  }

  // RECEIPTS (Ryan, 2026-12-31): worked out here so the model only reads the answer, and never a link. Stripe
  // is read only when a player asks AND the number they write from is the phone on the linked account.
  if (asksForReceipt(elig.pending.map((m) => m.body ?? "").join("\n"))) {
    const accounts = deps.accountsOnThreadPhone ? await deps.accountsOnThreadPhone().catch(() => null) : null;
    const access = receiptAccess({ linkedPlayerId: thread.player_id, accountsOnThreadPhone: accounts });
    // A MEMBERSHIP RECEIPT is a person's to send: Stripe is not read, and the phone check doesn't matter.
    // Another Stripe account: US Stripe is never asked about this player (lib/cityAccount).
    if (!isUsAccount(ctxIn.stripeAccount)) ctxIn.receipts = { kind: "person", reason: RECEIPT_OTHER_ACCOUNT };
    else if (asksForMembershipReceipt(elig.pending.map((m) => m.body ?? "").join("\n"))) ctxIn.receipts = { kind: "person", reason: MEMBERSHIP_RECEIPT_REASON };
    else if (!access.ok) ctxIn.receipts = { kind: "person", reason: access.reason };
    else if (!accountConfirmed({ ...flags, confirmed: ctxIn.confirmed })) ctxIn.receipts = { kind: "person", reason: RECEIPT_MANY_ACCOUNTS };
    else if (!deps.loadReceipts) ctxIn.receipts = { kind: "person", reason: RECEIPT_NOT_RUN };
    else {
      ctxIn.receipts = await deps.loadReceipts(access.playerId)
        .then((items): ReceiptAnswer => ({ kind: "ready", items }))
        .catch((e: unknown): ReceiptAnswer => {
          // The error's class only: a Stripe message can carry an id, and nothing about the key is ever logged.
          console.error("[ai-draft] receipts unreadable", e instanceof Error ? e.name : "unknown");
          return { kind: "person", reason: RECEIPT_UNREADABLE };
        });
    }
    keys = [...keys, `receipts:${ctxIn.receipts.kind === "ready" ? ctxIn.receipts.items.length : "person"}`];
  }

  // THE CLOCK AND THE SCHEDULE. The player's city sets the zone (Central when unknown). The
  // schedule window starts on the day the player wrote; a field named in what they wrote picks the
  // field, otherwise a day word ("tonight", "Saturday") picks their city.
  const now = deps.now();
  const playerTz = tzForCity(ctxIn.cityCode ?? null);
  const texts = msgs.filter((m) => m.direction === "inbound").slice(-6).map((m) => m.body ?? "");
  const rows = await deps.loadScheduleRows(scheduleWindow(elig.basedOn.sent_at, playerTz ?? FALLBACK_TZ)).catch(() => [] as ScheduleRow[]);
  const schedule = selectSchedule({ rows, texts, cityCode: ctxIn.cityCode ?? null, now });

  // Nobody known yet, and the field they named is in a city on another account.
  if (ctxIn.stripeAccount == null && schedule.fieldCity) ctxIn.stripeAccount = await accountOfCity(schedule.fieldCity);

  // THE THREAD'S CITY: the linked account, else a field they named, else the model's read of the text.
  const known = (c: string) => CITY_SCOPES.some((x) => x.identifier === c);
  const accountCity = accountConfirmed({ ...flags, confirmed: ctxIn.confirmed }) ? ctxIn.cityCode ?? null : null;
  if (deps.setThreadCity) {
    ctxIn.cityUnknown = !thread.city_code && !accountCity && !schedule.fieldCity;
    ctxIn.knownCities = CITY_SCOPES.map((c) => ({ code: c.identifier, name: c.name }));
  }
  // WHEN THEY ARE CHARGED, for the city this chat is about: the account's, else the thread's, else a field they
  // named. A failed read is unknown, and unknown never says "pay only if the match makes".
  const payCity = accountCity ?? thread.city_code ?? schedule.fieldCity ?? null;
  ctxIn.paymentRule = payCity && deps.loadPaymentRule ? await deps.loadPaymentRule(payCity).catch(() => "unknown" as const) : "unknown";

  // THE FIELDS (Ryan, 2027-01-01): where it is and where to park, from our field records, read on every draft.
  // An unconfirmed account gets only the fields the player names: its bookings are account facts.
  const records = deps.loadFields ? await deps.loadFields().catch((e: unknown) => {
    console.error("[ai-draft] fields unreadable", e instanceof Error ? e.message.slice(0, 160) : e);
    return null;
  }) : null;
  const knownAccount = accountConfirmed({ ...flags, confirmed: ctxIn.confirmed });
  const fieldArgs = { records, now, matches: knownAccount ? ctxIn.matches.slice(0, CONTEXT_MATCHES) : [], cityCodes: [accountCity, thread.city_code] };
  const pendingTexts = elig.pending.map((m) => m.body ?? "");
  const fields = fieldsForDraft({ ...fieldArgs, texts: [pendingTexts, texts] });
  ctxIn.fields = fields;
  keys = [...keys, `fields:${fields.readable ? fields.list.length : "unreadable"}`];

  // THE MATCHES (Ryan, 2027-01-01): format, price, field number and notes, live from the match record, for their
  // upcoming bookings and the one upcoming match in their city they clearly named.
  const booked = knownAccount ? upcomingBookings(ctxIn.matches, now) : [];
  const wroteAt = Date.parse(elig.basedOn.sent_at), firstAt = Date.parse(elig.pending[0]?.sent_at ?? elig.basedOn.sent_at);
  const pick = pickMatches({
    rows, booked, now, tz: playerTz ?? tzForCity(schedule.fieldCity) ?? FALLBACK_TZ, wroteAtMs: wroteAt, cityCodes: fieldArgs.cityCodes,
    pending: pendingTexts.join("\n"),
    earlier: msgs.filter((m) => m.direction === "inbound" && Date.parse(m.sent_at) < firstAt && Date.parse(m.sent_at) > firstAt - 86400e3).map((m) => m.body ?? "").join("\n"),
    fieldsIn: (said) => {
      const f = fieldsForDraft({ ...fieldArgs, texts: [[said]] });
      return f.readable ? [...new Set([...f.list.filter((x) => x.named_by_player).map((x) => x.field), ...f.unclear_which])] : null;
    },
  });
  const matchRecords = pick.ids.length && deps.loadMatchRecords ? await deps.loadMatchRecords(pick.ids).catch(() => [] as MatchRecord[]) : [];
  ctxIn.matchDetails = matchesForDraft({ records: matchRecords, pick, booked, member: knownAccount && isMemberNow(ctxIn), accountConfirmed: knownAccount, now });
  keys = [...keys, `match_details:${matchRecords.length}/${pick.ids.length}`];

  const context = buildDraftContext(ctxIn);
  const playbook = deps.playbook();

  const tz = playerTz ?? tzForCity(schedule.fieldCity) ?? FALLBACK_TZ;
  const clock = buildClock({ now, tz, latestPlayerMsgIso: elig.basedOn.sent_at });
  // One model call per request, so the examples can't wait for this draft's own category: they use
  // the thread's last drafted category, or the latest across all categories on a first draft.
  const exampleCategory = await deps.priorCategory().catch(() => null);
  const examples = selectExamples(await deps.loadExampleMessages(exampleCategory).catch(() => [] as DraftMsg[]));
  // SAVED ANSWERS (Ryan, 2026-11-29): what he taught the bot. A read that fails, or a table not there yet, drafts without them.
  const savedAnswers = savedAnswersForModel(deps.loadSavedAnswers ? await deps.loadSavedAnswers().catch(() => []) : []);
  // THE LAST 3 IMAGES in what the player just sent, read fresh. One that won't load stays a placeholder
  // and the draft goes to a person: it would otherwise answer without having seen what they sent.
  const wanted = deps.loadImage ? imagesToAttach(elig.pending) : [];
  const loadedImages = await Promise.all(wanted.map((m) => deps.loadImage!(m.id, m.media_url!)));
  const images = loadedImages.filter((i): i is DraftImage => i != null);
  const imageMissing = images.length < wanted.length;
  // PAST STAFF ANSWERS (Ryan, 2026-12-10): how a person answered other players who asked something like this.
  const asked = elig.pending.map((m) => m.body ?? "").join(" ");
  const pastAnswers = deps.loadPastMessages ? selectPastAnswers(asked, pastExchanges(await deps.loadPastMessages().catch(() => [] as PastMsg[]))) : [];
  const req = buildDraftRequest({ playbook: playbook.text, context, msgs, now, tz, clock, schedule, examples, images, savedAnswers, pastAnswers, repairNote: deps.repairNote ?? null });
  if (images.length) keys = [...keys, `images:${images.length}`];
  if (schedule.basis) keys = [...keys, `schedule:${schedule.basis}`];
  keys = [...keys, `examples:${examples.length}`, `saved_answers:${savedAnswers.length}`, `past_answers:${pastAnswers.length}`, ...(deps.repairNote ? ["retry"] : [])];

  if (supersede) await deps.supersedePending();

  const base = {
    thread_id: deps.threadId, based_on_message_id: elig.basedOn.id, requested_by_user_id: deps.requestedBy,
    model: AI_DRAFT_MODEL, playbook_version: playbook.version, context_keys: keys,
  };
  const fail = async (error: string, reply: ModelReply | null): Promise<DraftResult> => {
    const row = await deps.insertDraft({
      ...base, category: null, draft_text: null, staff_notes: null, reply_without_action: null, action: null,
      input_tokens: reply?.usage.input_tokens ?? null, output_tokens: reply?.usage.output_tokens ?? null,
      cost_usd: reply ? draftCostUsd(reply.usage) : 0, error, outcome: "failed",
    });
    return withLink({ status: "failed", draft_id: row.id, message: error });
  };

  let reply: ModelReply;
  try {
    reply = await deps.callModel(req);
  } catch (e) {
    return fail(`Claude couldn't be reached: ${e instanceof Error ? e.message.slice(0, 200) : "unknown error"}`, null);
  }
  if (reply.stopReason === "refusal") return fail("Claude declined to draft this one.", reply);
  if (reply.stopReason === "max_tokens") return fail("The draft was cut off. Try Regenerate.", reply);
  // OPUS 5.6 CAN SAY ITS OWN OUTPUT DOESN'T MATCH THE SCHEMA (stop reason schema_enforcement_failed: HTTP 200, the
  // JSON cut short or absent, still billed). Never parsed, never shown, never sent: a failed draft. The tick
  // writes it once more and then hands the chat to a person, like any other failed draft.
  if (reply.stopReason === SCHEMA_FAILED_STOP) return fail(SCHEMA_FAILED_MESSAGE, reply);
  const parsed = reply.text ? parseDraftOutput(reply.text) : null;
  if (!parsed) return fail("The draft came back in an unexpected shape. Try Regenerate.", reply);
  // Times may come from the schedule, the conversation, or the playbook (support hours) and nowhere
  // else. Late is decided here, from the clock, not by the model.
  const guarded = guardDraft(parsed, {
    courtesy_credit_eligible: context.courtesy_credit_eligible,
    context,
    imagesAttached: images.length > 0,
    appliedActions: await deps.appliedActions().catch(() => [{ kind: "credit" }, { kind: "issue_guest_code" }]),
    veryLate: clock.reply_is_very_late,
    allowedTimeSources: [...schedule.entries.map((e) => e.when_local), ...msgs.map((m) => m.body ?? ""), playbook.text, ...matchTimeSources(context.match_details), ...(context.receipts?.payments ?? []).map((p) => ("kickoff_local" in p ? p.kickoff_local ?? "" : ""))],
    guestPass: ctxIn.guestPass ?? null,
    receipts: ctxIn.receipts ?? null,
    nearKickoff: schedule.nearKickoff,
    playerTexts: msgs.filter((m) => m.direction === "inbound").map((m) => m.body ?? ""),
  });
  if (!guarded.ok) return fail(guarded.error, reply);
  /* MEMBERSHIP BILLING ON ANOTHER STRIPE ACCOUNT (Ryan, 2027-01-01): whatever was drafted, no US date or rule
   * is kept, shown or sent; a person answers. The model's own read of the city counts when nothing else knew it. */
  const guessed = ctxIn.stripeAccount == null && guarded.output.city_guess ? await accountOfCity(guarded.output.city_guess) : ctxIn.stripeAccount;
  if (!isUsAccount(guessed)) guarded.output = offUsHandoff(guarded.output, pendingTexts.join("\n")).output;
  // WHICH GATE, WHICH LOT: the match chat answers that, so no question is raised for Ryan (2027-01-01). Only when
  // the field's record was in front of the model and it did answer.
  if (guarded.output.next_step === "bot_question" && guarded.output.reply.trim() && fields.list.length > 0 && isPlaceQuestion(guarded.output.bot_question?.question ?? "")) {
    guarded.output.next_step = "answer";
    guarded.output.bot_question = null;
  }

  // A code the member already holds is filled in now: there is nothing to write. A new one waits for its
  // write to land (applyDraftAction fills {code} then).
  const fill = guarded.output.category === "guest_pass" ? guestCodeToFill(ctxIn.guestPass) : null;
  const coded = fill ? { ...guarded.output, reply: guarded.output.reply.split("{code}").join(fill) } : guarded.output;
  // THE RECEIPT LINKS GO IN NOW, after every check, from this run's list and nowhere else. The staff note names
  // the payments, never the links.
  const usedRefs = receiptRefsIn(coded.reply);
  let filled = coded;
  try {
    filled = { ...coded, reply: fillReceiptLinks(coded.reply, ctxIn.receipts) };
  } catch {
    return fail("A receipt link couldn't be filled in. Not shown.", reply);
  }
  const rNote = receiptNote(ctxIn.receipts, usedRefs);
  if (rNote) filled = { ...filled, staff_notes: [rNote, ...filled.staff_notes] };
  if (ctxIn.receipts?.kind === "person") filled = { ...filled, staff_notes: [ctxIn.receipts.reason, ...filled.staff_notes] };
  const out = imageMissing ? { ...filled, image_unreadable: true } : filled;
  // AT MOST 3 BULLETS. The reason an account is unconfirmed is stated in code, first, not left to
  // the model; a model clause that restates it is cut (finalStaffNotes).
  const staffNotes = finalStaffNotes(out.staff_notes, reason);
  // Flags ride at the front of staff_notes so the table needs no extra column for them.
  const notes = [out.flags.length ? `[flags: ${out.flags.join(", ")}]` : "", ...staffNotes.map((n) => `- ${n}`)].filter(Boolean).join("\n");
  // Which schedule matches the reply mentions, with their start: the draft goes stale at kickoff.
  // No draft carries a membership refund any more (2026-12-10), so the refund button has nothing to show.
  const action: StoredAction | null = out.action && thread.player_id != null ? {
    kind: out.action.kind, amount_cents: out.action.amount_cents, reason: out.action.reason,
    ...(out.action.kind === "credit" ? { match_id: out.action.match_id ?? null } : {}),
    is_courtesy: out.offers_courtesy_credit, player_id: thread.player_id, balance_cents: ctxIn.creditsCents,
  } : null;
  const mentioned = out.match_ids.filter((id) => schedule.startsById.get(id)).map((id) => matchKey(id, schedule.startsById.get(id)!));
  const row = await deps.insertDraft({
    ...base, context_keys: [...base.context_keys, ...mentioned], category: out.category, draft_text: out.reply, staff_notes: notes || null,
    reply_without_action: action ? out.reply_without_action ?? null : null, action,
    input_tokens: reply.usage.input_tokens ?? null, output_tokens: reply.usage.output_tokens ?? null,
    cost_usd: draftCostUsd(reply.usage), error: null, outcome: "pending",
  });
  if (deps.setThreadCity) {
    const next = nextThreadCity({ code: thread.city_code ?? null, source: thread.city_source ?? null }, { account: accountCity, field: schedule.fieldCity, inferred: out.city_guess || null }, known);
    if (next) await deps.setThreadCity(next.code, next.source).catch((e: unknown) => console.error("[ai-draft] city not saved", e instanceof Error ? e.message.slice(0, 160) : e));
  }
  await deps.afterDraft?.({ draftId: row.id, output: out, context, msgs, linkMiss, guestPass: ctxIn.guestPass ?? null, receipts: ctxIn.receipts ?? null });
  return withLink({
    status: "ok", reused: false,
    draft: {
      id: row.id, text: out.reply, staff_notes: staffNotes, category: out.category, flags: out.flags, created_at: row.created_at,
      text_without_action: action ? out.reply_without_action ?? null : null, action, action_status: null, decision: null, decision_reason: null,
    },
  });
}

