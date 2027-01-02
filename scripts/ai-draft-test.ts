// CLAUDE DRAFTS IN PLAYER CHATS — the guards on what a draft can say, what leaves for the API, and
// what it costs. Also the change-log record for every outbound send path.
//
//   NODE_OPTIONS="--conditions=react-server" npx tsx scripts/ai-draft-test.ts
//
// WHY THIS IS A SUITE. Drafts are player-facing text written by a model, built from player data
// sent to a third party, on a budget. Every one of those can go wrong silently: an email in the
// request body, a courtesy credit promised to the wrong player, an em dash, a cap that never trips.
// None is visible by looking at one draft on a page. Runtime assertions over the pure model
// (src/lib/aiDraftModel) and the orchestration with fakes (src/lib/aiDraftRun) — no network, no DB.
//
// The few SOURCE assertions at the bottom are where a browser click or an HTTP route makes the
// behaviour unobservable here (Use draft never sends; each send route calls the logger). They pin
// the PAIRING and assert the negative too, per CLAUDE.md "Source-text assertions".

import { readFileSync } from "node:fs";
import {
  draftEligibility, buildDraftContext, buildDraftRequest, scrubPii, sanitizeDraft, hasDash, guardDraft,
  classifyDraftOutcome, capReached, draftCostUsd, assertAnthropicHost, monthStartUtcIso, DRAFT_INSTRUCTIONS, DRAFT_OUTPUT_SCHEMA,
  AUTO_ACTION_CATEGORIES, AUTO_CATEGORIES, DIAL_CATEGORIES, WOULD_HAVE_SENT, categoryMode, GUEST_CODE_PERSON_ONLY, imagesToAttach, toApiRequest, type DraftOutput,
  cancelPolicyFor, wordCount,
  decideAutoSend, decisionConfig, isAutoSendLive, autoSendAllowed, badAutoSendReplies, KILL_MAX_BAD, type AutoSendConfig, type DecisionContext, type DraftContext,
  parseDraftOutput, priorCourtesyFromLog, staffRepliesConfirmAccount, selectExamples, discardReasonText, DISCARD_CHIPS,
  type DraftMsg, type DraftContextIn, type DraftRequest,
} from "../src/lib/aiDraftModel";
import { runDraft, lastBotDraftBefore, RELINKED_NOTE, CONFIRMED_BY_STAFF_NOTE, AUTO_LINKED_NOTE, REFUND_WITHOUT_ACTION, type MembershipCharge, type DraftDeps, type NewDraftRow, type StoredDraft } from "../src/lib/aiDraftRun";
import {
  stallPhrase, isHoldingReply, waitingOnLookup, WAITING_ON_LOOKUP, membershipRefundEligibility, membershipChargeFor, matchesPlayedSince, policyExplainedBefore,
  priorMembershipRefundFromLog, MEMBERSHIP_REFUND_REASON_PREFIX, complainsCutShort, cutShortProblem, NOT_MARKED_CUT_SHORT, nextThreadCity, cityPushRecipients, ESCALATE_AFTER_MS,
  liveRefundRefusal, tickSeesDrafts, STAFF_DRAFT_IDLE_MS, type LiveCharge, type RefundFacts, type RefundEligibility,
} from "../src/lib/aiDraftPolicy";
import { decideGuestPass, guestPassForModel, guestReplyProblem, guestCodeToFill, type GuestPassFacts } from "../src/lib/guestPass";
import { agentScoreboard, type ScoreMsg } from "../src/lib/agentScoreboard";
import { isOverdue } from "../src/lib/awaitingReply";
import { bucket, botHoldText } from "../src/lib/inbox2Model";
import { applyDraftAction, creditReason, guestCodeBody, guestCodeFor, guestCodeRefusal, staffConfirmedMembership, writeStatusFrom, type ActionIO } from "../src/lib/aiDraftAction";
import { buildRecordedFields, type CameraRow } from "../src/lib/aiDraftCamera";
import { attentionFor, rowAttention, humanPushDue, humanPushPath, STRIKE_DISPUTE_NOTE, TEAM_FOLLOW_UP_NOTE, type AttentionDraft } from "../src/lib/crmAttention";
import { downscaleForModel } from "../src/lib/aiDraftImage";
import { processHold, holdStopReason, type HoldIO, type HoldRow } from "../src/lib/aiDraftAuto";
import { draftOutcomePatch, discardPatch } from "../src/lib/aiDraftOutcome";
import { playbookForModel } from "../src/lib/aiDraftPlaybook";
import { crmSendLogBody, logCrmSend } from "../src/lib/crmSendLog";
import { linkThread, type LinkIO } from "../src/lib/crmThreadLink";
import { statesAccountFact, ruleDates } from "../src/lib/aiDraftModel";
import { SPAM_REASON, ACCOUNT_MISMATCH_REASON, MISMATCH_UNFLAGGED, type DecisionDraft, handoffPlan, alreadyEscalated, withFlag, movePromise, statesSpotCount, ESCALATION_LINE, ESCALATION_LINE_NIGHT, isHandoffLine, escalationKind, staffOwnsChat, STAFF_OWNS_REASON, pastExchanges, selectPastAnswers, RENTAL_LINE, ALREADY_ESCALATED, ESCALATE_REASON, BOT_QUESTION_LEAD, STALL_REASON_LEAD } from "../src/lib/aiDraftModel";
import { GUEST_WORDS_RX, SCHEMA_FAILED_STOP, SCHEMA_FAILED_MESSAGE } from "../src/lib/aiDraftRun";
import { lastText } from "../src/lib/aiDraftDeps";
import { jsonFromReply } from "../src/lib/botTeach";
import { withholdSpots } from "../src/lib/aiDraftClock";
import { datesLine, fillSavedReply, MEMBERSHIP_POLICY_WORDS } from "../src/lib/membershipCancelRule";
import { savedReplyFor } from "../src/lib/savedReplies";
import { US_STRIPE_ACCOUNT_ID } from "../src/lib/cityAccount";
import { statesCancelPolicy } from "../src/lib/aiDraftPolicy";
import { isAckText, ackOnly, staffOnlyLine, overdueBanner, markDoneWarning } from "../src/lib/crmAttention";
import { overdueAtMs } from "../src/lib/awaitingReply";
import { creditableCents, NOT_AUTO_CREDIT } from "../src/lib/aiDraftModel";
import { saysPayOnlyIfMakes, paymentRuleOf, type PaymentRule } from "../src/lib/aiDraftModel";
import { resolveRequest, sendOption, askedByText, applySameAs, canExpire, REMEMBER_LABEL, SEND_LABEL } from "../src/lib/botQuestions";
import { questionBanner, SAVE_TICK_LABEL, escalateAtMs, escalatesText, answeredLabel, answerToSave, savedAnswersForModel, SAVED_LIMIT, weekStrip, escalationTrend } from "../src/lib/botQuestions";
import { withRyan, overdueStep, overduePath, overduePushText, waitedText, overdueRecipients } from "../src/lib/appPushHumanRules";
import { DRAFT_AFTER_MS } from "../src/lib/aiDraftAutoRun";
import { phoneDigits10, extractPhoneNumbers, decideLinkSuggestion, linkSuggestionText, phoneShapes, renderTranscript, toNoteBullets, finalStaffNotes, type LinkSuggestion } from "../src/lib/aiDraftModel";
import { sinceText, buildClock, scheduleWindow, fieldTokens, mentionedFields, selectSchedule, timesIn, unscheduledTimes, lateReplyProblem, staleDraftReason, matchKey, type ScheduleRow } from "../src/lib/aiDraftClock";
import type { LogStore } from "../src/lib/changeLog";

let pass = 0, fail = 0;
const ok = (n: string, c: boolean, d = "") => c ? (pass++, console.log(`  ✓ ${n}`)) : (fail++, console.log(`  ✗ ${n} ${d}`));
const eq = (n: string, got: unknown, want: unknown) => ok(n, JSON.stringify(got) === JSON.stringify(want), `\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`);

const NOW = Date.parse("2026-10-20T18:00:00Z");
const H = 3600e3;
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
let seq = 0;
const msg = (direction: "inbound" | "outbound", body: string, agoMs: number, extra: Partial<DraftMsg> = {}): DraftMsg =>
  ({ id: `m${++seq}`, direction, body, sent_at: iso(agoMs), ...extra });

// ── 1. a draft only when the latest message is from the player ───────────────────────────────
console.log("\nWHICH THREADS GET A DRAFT:");
{
  const q = [msg("outbound", "Hey, how can we help?", 3 * H), msg("inbound", "My match got cancelled, where's my credit?", 1 * H)];
  const e = draftEligibility(q, "whatsapp", NOW);
  ok("POSITIVE CONTROL: latest message from the player, window open → eligible", e.ok);
  ok("  and the draft is based on that latest player message", e.ok && e.basedOn.id === q[1].id);
  eq("latest message is ours → no draft", draftEligibility([q[1], msg("outbound", "Credit added!", 0.5 * H)], "whatsapp", NOW), { ok: false, reason: "latest_not_player" });
  ok("an out-of-hours AUTO-REPLY after the player does not count as our answer",
    draftEligibility([q[1], msg("outbound", "Thanks for reaching out!", 0.9 * H, { is_auto_reply: true })], "whatsapp", NOW).ok);
  eq("a player's emoji REACTION to our reply does not reopen the thread",
    draftEligibility([q[1], msg("outbound", "Done!", 0.5 * H), msg("inbound", "👍", 0.4 * H, { media_kind: "reaction" })], "whatsapp", NOW), { ok: false, reason: "latest_not_player" });
  eq("STOP → no draft", draftEligibility([msg("outbound", "Match tonight!", 5 * H), msg("inbound", "STOP", 1 * H)], "sms", NOW), { ok: false, reason: "stop" });
  eq("\"Stop.\" → no draft", draftEligibility([msg("inbound", "Stop.", 1 * H)], "sms", NOW), { ok: false, reason: "stop" });
  eq("a bare greeting → no draft", draftEligibility([msg("outbound", "Done!", 5 * H), msg("inbound", "Hey!", 1 * H)], "whatsapp", NOW), { ok: false, reason: "greeting" });
  eq("thanks only, in two messages → no draft", draftEligibility([msg("outbound", "Credit added", 5 * H), msg("inbound", "ok", 2 * H), msg("inbound", "thank you!! 🙏", 1 * H)], "whatsapp", NOW), { ok: false, reason: "greeting" });
  ok("\"Cancel membership\" is a REQUEST, not a stop word", draftEligibility([msg("inbound", "Cancel Membership", 1 * H)], "whatsapp", NOW).ok);
  ok("a greeting followed by a question → draft", draftEligibility([msg("inbound", "Hi", 1.1 * H), msg("inbound", "when is the video posted?", 1 * H)], "whatsapp", NOW).ok);
  ok("a greeting with a photo attached → draft (the photo is the request)", draftEligibility([msg("inbound", "hi", 1 * H, { media_kind: "image" })], "whatsapp", NOW).ok);
  eq("WhatsApp window closed (last player message 25h ago) → no draft", draftEligibility([msg("inbound", "where is my credit", 25 * H)], "whatsapp", NOW), { ok: false, reason: "window_closed" });
  ok("the same message on SMS (no window) → draft", draftEligibility([msg("inbound", "where is my credit", 25 * H)], "sms", NOW).ok);
  eq("no messages → no draft", draftEligibility([], "whatsapp", NOW), { ok: false, reason: "no_messages" });
}

// ── context fixtures ─────────────────────────────────────────────────────────────────────────
const EMAIL = "jordan.realname@example.com";
const PHONE = "+15125550123";
const kickoff = "2026-10-20T20:00:00.000Z"; // instant
const lateCancel = (playedBefore: number, member = false, priorCourtesyCredit: boolean | null = false): DraftContextIn => ({
  priorCourtesyCredit,
  linked: true, ambiguous: false, firstName: "Jordan", city: "Austin", isMember: member, membership: null,
  creditsCents: 0, matchesPlayed: playedBefore, strikes: { active: 0, limit: 4, suspended: false },
  matches: [{ name: "Westlake 8v8", startDate: "2026-10-20T15:00:00.000Z", startDateUtc: kickoff, state: "player_cancelled", price: 1200, charged: 1299, playerCancelledAt: new Date(Date.parse(kickoff) - 3 * H).toISOString(), matchId: 9001, activeSpots: 0, bookingRows: 1 }],
});

// ── 4. what leaves for the API ───────────────────────────────────────────────────────────────
console.log("\nTHE REQUEST BODY SENT TO THE API:");
{
  const msgs = [
    msg("inbound", `Hi it's Jordan Realname, my email is ${EMAIL} and my number is ${PHONE}, also try (512) 555-0199`, 2 * H),
    msg("outbound", "Hey Jordan! Let me check.", 1.5 * H, { sent_by_user_id: "staff-1" } as Partial<DraftMsg>),
    msg("inbound", "I cancelled 3 hours before, can I get a credit?", 1 * H),
  ];
  const ctx = buildDraftContext(lateCancel(0));
  const req = buildDraftRequest({ playbook: "## 1. House rules\nBe kind.", context: ctx, msgs, now: NOW });
  const body = JSON.stringify(req);
  console.log("\n  ----- logged request body (messages[0].content) -----");
  console.log(req.messages[0].content.split("\n").map((l) => `  | ${l}`).join("\n"));
  console.log("  -----------------------------------------------------\n");
  // Positive controls: the inputs DID carry the PII, and the patterns DO find it where it exists.
  ok("POSITIVE CONTROL: the raw player message contains the email and phone", msgs[0].body!.includes(EMAIL) && msgs[0].body!.includes(PHONE));
  ok("POSITIVE CONTROL: the email/phone patterns match the raw text", /@example\.com/.test(msgs[0].body!) && /5125550123|555-0123|5550123/.test(msgs[0].body!.replace(/\D/g, "")));
  ok("no email address anywhere in the request body", !/[A-Z0-9._%+-]+@[A-Z0-9-]+\.[A-Z]/i.test(body) && !body.includes("example.com"));
  ok("no full phone number anywhere in the request body", !/\d{7,}/.test(body.replace(/[\s().-]/g, "").replace(/2026\d*/g, "")) && !body.includes("555-0199") && !body.includes("5550123"));
  ok("the scrub left placeholders where they were", body.includes("[email]") && body.includes("[phone]"));
  ok("the first name IS present", body.includes("\\\"first_name\\\": \\\"Jordan\\\"") || body.includes('"first_name": "Jordan"') || req.messages[0].content.includes('"first_name": "Jordan"'));
  ok("the last name from the profile is NOT in the context (only first_name is built)", !JSON.stringify(ctx).includes("Realname"));
  ok("staff are labelled, never named", req.messages[0].content.includes("MatchDay staff:") && !body.includes("staff-1"));
  ok("no card, Stripe, member-number or password field names in the body", !/card|last4|stripe|payment_intent|subscription_id|member_number|password/i.test(body));
  // CHANGED 2027-01-01 (Ryan): the bot moved from claude-opus-5-5 to claude-opus-5-6. To go back, change AI_DRAFT_MODEL and this line.
  eq("model is claude-opus-5-6 at medium effort", [req.model, req.output_config.effort], ["claude-opus-5-6", "medium"]);
  eq("  max_tokens leaves room for thinking plus the reply, and the system blocks are still cached for an hour", [req.max_tokens, req.system.every((b) => b.cache_control?.ttl === "1h")], [6000, true]);
  eq("scrubPii keeps short numbers (a $12 price, a 9pm time)", scrubPii("It was $12 at 9pm, team 4"), "It was $12 at 9pm, team 4");
}

// ── 5. one courtesy credit per account, lifetime ─────────────────────────────────────────────
console.log("\nTHE LATE-CANCEL COURTESY (rule 5):");
{
  const first = buildDraftContext(lateCancel(0));
  const veteranNever = buildDraftContext(lateCancel(40));
  const returning = buildDraftContext(lateCancel(0, false, true));
  const memberFirst = buildDraftContext(lateCancel(0, true));
  const unknown = buildDraftContext(lateCancel(0, false, null));
  const unlinked = buildDraftContext({ ...lateCancel(0), linked: false, matchesPlayed: null });
  eq("never had one, never played → eligible", first.courtesy_credit_eligible, true);
  eq("never had one, 40 matches played → still eligible (playing no longer matters)", veteranNever.courtesy_credit_eligible, true);
  eq("already had one → NOT eligible, even with 0 played", returning.courtesy_credit_eligible, false);
  eq("a member is not eligible (members have no charge to credit)", memberFirst.courtesy_credit_eligible, false);
  eq("the history read failed → NOT eligible (no courtesy on a guess)", unknown.courtesy_credit_eligible, false);
  eq("an unlinked thread is never eligible", unlinked.courtesy_credit_eligible, false);
  ok("the old first-time flag is gone from what the model sees", !("first_time_player" in first));

  const row = (reason: string, before = 0, after = 1200, env = "production", outcome = "landed") =>
    ({ env, outcome, changes: [{ key: "creditAmount", before, after }, { key: "reason", before: "—", after: reason }] });
  for (const r of ["1st time", "1st cancel", "First match", "1st", "1st game", "1st offense", "1x courtesy credit. 16 hrs before the match.", "Courtesy credit: late cancel", "cancel grace", "Poor experience", "Experience", "one time", "one-time thing", "Player support - 1 time agreement"]) {
    eq(`prior courtesy: "${r}"`, priorCourtesyFromLog([row(r)]), true);
  }
  for (const r of ["no host", "lights", "Rain", "Double payed", "Wrong match", "Clicked the wrong match.", "credit", "Cancel", "Host", "Credit instead of refund"]) {
    eq(`not a courtesy: "${r}"`, priorCourtesyFromLog([row(r)]), false);
  }
  eq("a courtesy that didn't land doesn't count", priorCourtesyFromLog([row("1st time", 0, 1200, "production", "notapplied")]), false);
  eq("a staging test doesn't count", priorCourtesyFromLog([row("1st time", 0, 1200, "staging")]), false);
  eq("taking money away doesn't count", priorCourtesyFromLog([row("Experience adjust", 1200, 0)]), false);
  eq("no credit history at all → no prior courtesy", priorCourtesyFromLog([]), false);

  eq("the late cancel is visible to the model in hours", first.recent_matches[0].cancelled_hours_before_kickoff, 3);
  eq("the match price, not the amount with tax, is what the model sees as the price", first.recent_matches[0].match_price, "$12.00");
  const mem = buildDraftContext({ ...lateCancel(20, true), membership: { status: "ACTIVE", since: "2026-06-12T00:00:00Z", renews: "2026-11-01T00:00:00Z", canceledAt: "2026-10-06T03:30:00Z", price: 6650 } });
  eq("a billing date stored as midnight UTC on the 1st reads as the 1st, not Oct 31", mem.membership?.next_charge, "Nov 1, 2026");
  eq("a cancel at 03:30 UTC on the 6th is the 5th in Central (the day they pressed it)", mem.membership?.cancelled_on, "Oct 5, 2026");
  const offer = { reply: "Normally we need 24 hours, but I'll add a one-time credit.", staff_notes: ["Courtesy credit: issue $12.00"], category: "player_cancel", flags: ["needs_credit"], offers_courtesy_credit: true, match_ids: [] };
  ok("guard ACCEPTS a courtesy offer to a player who hasn't had one", guardDraft(offer, first).ok);
  ok("guard REJECTS the same offer to a player who has", !guardDraft(offer, returning).ok);
  ok("guard accepts a no-courtesy reply to that player", guardDraft({ ...offer, reply: "Our window is 24 hours, so this one isn't eligible.", offers_courtesy_credit: false }, returning).ok);
}

// ── 6. no em dash in any draft ───────────────────────────────────────────────────────────────
console.log("\nNO EM DASHES (rule 2):");
{
  const dirty = "Hey Jordan — sorry about that – the video is up 8–9pm, check it out — enjoy!";
  ok("POSITIVE CONTROL: the dash detector finds dashes in a dirty string", hasDash(dirty));
  const clean = sanitizeDraft(dirty);
  ok("sanitizeDraft leaves no em or en dash", !hasDash(clean), clean);
  eq("a time range keeps a hyphen", clean.includes("8-9pm"), true);
  const g = guardDraft({ reply: dirty, staff_notes: ["Check — the host"], category: "veo", flags: [], offers_courtesy_credit: false, match_ids: [] }, { courtesy_credit_eligible: false });
  ok("every draft that passes the guard is dash-free (reply and notes)", g.ok && !hasDash(g.output.reply) && !g.output.staff_notes.some(hasDash));
  ok("the drafting instructions contain no dash", !hasDash(DRAFT_INSTRUCTIONS));
  const pb = playbookForModel(readFileSync("docs/support/PLAYBOOK.md", "utf8"));
  ok("POSITIVE CONTROL: the playbook sent to the model has the house rules", /^## 1\./m.test(pb) && pb.includes("No em dashes"));
  ok("the playbook sent to the model stops before section 4 (history, never sent)", !/^## 4\./m.test(pb) && !pb.includes("Zelle"));
  ok("the playbook sent to the model contains no dash (its example answers are what the model copies)", !hasDash(pb));
}

// ── orchestration fakes ──────────────────────────────────────────────────────────────────────
type Fake = { deps: DraftDeps; calls: { model: DraftRequest[]; inserts: NewDraftRow[]; superseded: number } };
function fake(over: Partial<DraftDeps> & { msgs?: DraftMsg[]; ctx?: DraftContextIn; spend?: number; prior?: StoredDraft | null; modelText?: string } = {}): Fake {
  const calls = { model: [] as DraftRequest[], inserts: [] as NewDraftRow[], superseded: 0 };
  const deps: DraftDeps = {
    threadId: "t1", requestedBy: "u1", regenerate: false, now: () => NOW, hasKey: true,
    loadThread: async () => ({ channel: "whatsapp", player_id: 42, match_ambiguous: false, account_confirmed: false }),
    countAccounts: async () => 1,
    findAccountsByPhone: async () => [],
    priorCategory: async () => null,
    loadExampleMessages: async () => [],
    appliedActions: async () => [],
    loadMessages: async () => over.msgs ?? [msg("inbound", "I cancelled 3 hours before, can I get a credit?", 1 * H)],
    latestDraftFor: async () => over.prior ?? null,
    supersedePending: async () => { calls.superseded++; },
    monthSpendUsd: async () => over.spend ?? 0,
    loadContext: async () => ({ ctx: over.ctx ?? lateCancel(0), keys: ["account", "first_name"] }),
    loadScheduleRows: async () => [],
    playbook: () => ({ text: "## 1. House rules", version: "test" }),
    callModel: async (req) => {
      calls.model.push(req);
      return { text: over.modelText ?? JSON.stringify({ reply: "Hey Jordan — happy to help!", staff_notes: "", category: "player_cancel", flags: [], offers_courtesy_credit: false }), stopReason: "end_turn", usage: { input_tokens: 9000, output_tokens: 300 } };
    },
    insertDraft: async (row) => { calls.inserts.push(row); return { id: `d${calls.inserts.length}`, created_at: new Date(NOW).toISOString() }; },
    ...over,
  };
  return { deps, calls };
}

// ── SUPPORT AGENT (Ryan 2026-11-08): guest passes, the dial, the tick, the scoreboard, overdue ─────────
console.log("\nSUPPORT AGENT: GUEST PASSES (src/lib/guestPass):");
{
  const NOWG = Date.parse("2026-11-08T18:00:00Z");
  const mem = { statusRaw: "ACTIVE", price: 6650, canceledAt: null, since: "2026-11-02T17:40:00Z" };
  const base: GuestPassFacts = { accountConfirmed: true, membership: mem, slug: "SATX600", codes: [], staffConfirmed: false, now: NOWG };
  const live = (code: string, used: number | null, end = "2027-11-08T05:59:00Z") => ({ api_id: 1, code, end_date_utc: end, deleted_at: null, used });
  eq("POSITIVE: active paying member, no code anywhere → create {slug}FP", decideGuestPass(base), { kind: "create", code: "SATX600FP" });
  eq("unknown account → ask for the phone number (never a screenshot)", decideGuestPass({ ...base, accountConfirmed: false }).kind, "ask_phone");
  eq("no membership → not_member", decideGuestPass({ ...base, membership: null }).kind, "not_member");
  eq("a CANCELED membership row → not_member", decideGuestPass({ ...base, membership: { ...mem, statusRaw: "CANCELED" } }).kind, "not_member");
  eq("a comp (ADDED_FROM_ADMIN) → a person", decideGuestPass({ ...base, membership: { ...mem, statusRaw: "ADDED_FROM_ADMIN" } }).kind, "person");
  eq("a $0 or unread price → a person", [decideGuestPass({ ...base, membership: { ...mem, price: 0 } }).kind, decideGuestPass({ ...base, membership: { ...mem, price: null } }).kind], ["person", "person"]);
  eq("cancelled but still active → a person", decideGuestPass({ ...base, membership: { ...mem, canceledAt: "2026-11-05T00:00:00Z" } }).kind, "person");
  eq("  but a cancelled member who already holds a code is told about it", decideGuestPass({ ...base, membership: { ...mem, canceledAt: "2026-11-05T00:00:00Z" }, codes: [live("HOU498FP", 3)] }).kind, "used_up");
  eq("  and so is a comp", decideGuestPass({ ...base, membership: { ...mem, statusRaw: "ADDED_FROM_ADMIN" }, codes: [live("SATX600FP", 1)] }).kind, "existing");
  eq("codes couldn't be read → a person (never create on a failed read)", decideGuestPass({ ...base, codes: null }).kind, "person");
  eq("a live code with uses left → existing, with the count and end", decideGuestPass({ ...base, codes: [live("SATX600FP", 1)] }), { kind: "existing", code: "SATX600FP", usesLeft: 2, endsOn: "Nov 7, 2027" });
  eq("A NEW MEMBERSHIP EARNS NO NEW USES: the old slug's live code, all used → used_up, no create", decideGuestPass({ ...base, codes: [live("SATX521FP", 3)] }), { kind: "used_up", code: "SATX521FP", resetsOn: "Nov 7, 2027" });
  eq("over-redeemed (uses aren't enforced) is still used_up", decideGuestPass({ ...base, codes: [live("SATX600FP", 5)] }).kind, "used_up");
  eq("uses couldn't be counted → a person", decideGuestPass({ ...base, codes: [live("SATX600FP", null)] }).kind, "person");
  eq("two live codes → a person", decideGuestPass({ ...base, codes: [live("SATX600FP", 0), live("SATX521FP", 0)] }).kind, "person");
  eq("an ENDED code with this exact name → a person (a create would be a duplicate)", decideGuestPass({ ...base, codes: [live("SATX600FP", 3, "2026-01-01T00:00:00Z")] }).kind, "person");
  eq("POSITIVE CONTROL: an ended code under an OLD slug doesn't block a new one", decideGuestPass({ ...base, codes: [live("SATX521FP", 3, "2026-01-01T00:00:00Z")] }).kind, "create");
  eq("a deleted code with this name → a person", decideGuestPass({ ...base, codes: [{ ...live("SATX600FP", 0), deleted_at: "2026-10-01T00:00:00Z" }] }).kind, "person");
  eq("membership under 24 hours → a person", decideGuestPass({ ...base, membership: { ...mem, since: "2026-11-08T10:00:00Z" } }).kind, "person");
  eq("  unless a staff message confirmed it", decideGuestPass({ ...base, membership: { ...mem, since: "2026-11-08T10:00:00Z" }, staffConfirmed: true }).kind, "create");
  eq("no readable slug → a person", decideGuestPass({ ...base, slug: null }).kind, "person");
  ok("the model never sees a code", !JSON.stringify(guestPassForModel({ kind: "existing", code: "SATX600FP", usesLeft: 2, endsOn: "x" })).includes("SATX600FP") && !JSON.stringify(guestPassForModel({ kind: "create", code: "SATX600FP" })).includes("SATX600FP"));
  ok("POSITIVE CONTROL: the create line is Ryan's words", /Your friends enter it on their own profile while logged in, good for 3 uses\./.test(guestPassForModel({ kind: "create", code: "X" })!.say));
  const c = { kind: "create" as const, code: "SATX600FP" }, ex = { kind: "existing" as const, code: "SATX600FP", usesLeft: 2, endsOn: "x" };
  eq("reply check: create needs the action and one {code}", [guestReplyProblem(c, "Your code is {code}.", "issue_guest_code"), !!guestReplyProblem(c, "Your code is {code}.", null), !!guestReplyProblem(c, "Code {code} {code}", "issue_guest_code")], [null, true, true]);
  ok("reply check: a code the model wrote itself is refused", !!guestReplyProblem(c, "Your code is SATX600FP.", "issue_guest_code") && !!guestReplyProblem(ex, "Use ATX12FP", null));
  eq("reply check: existing takes {code}, no action", [guestReplyProblem(ex, "It's {code}, 2 uses left.", null), !!guestReplyProblem(ex, "It's {code}.", "issue_guest_code")], [null, true]);
  ok("reply check: not_member carries no code", !!guestReplyProblem({ kind: "not_member" }, "Here's {code}", null) && guestReplyProblem({ kind: "not_member" }, "Guest passes come with a membership.", null) === null);
  eq("the server fills existing and used_up, never create", [guestCodeToFill(ex), guestCodeToFill(c), guestCodeToFill({ kind: "used_up", code: "A1FP", resetsOn: "x" })], ["SATX600FP", null, "A1FP"]);
}

console.log("\nSUPPORT AGENT: THE DIAL (auto / draft / off):");
{
  const on: AutoSendConfig = { auto_categories: ["veo"], action_categories: [], off_categories: ["booking"], credit_cap_cents: 1500, hold_minutes: 3, enabled: true, shadow: false };
  const dctx: DecisionContext = { context: buildDraftContext(lateCancel(0)), windowClosed: false, staffOwns: false, guestPass: null };
  const plain = { reply: "Videos go up within 24 to 48 hours.", category: "veo", flags: [] as string[], action: null };
  eq("POSITIVE CONTROL: veo on auto → auto_send", decideAutoSend(plain, dctx, on).decision, "auto_send");
  eq("OFF → a person, with why", decideAutoSend({ ...plain, category: "booking" }, dctx, on).reason, "The agent is off for booking.");
  eq("  even if also on the auto list (off wins)", decideAutoSend({ ...plain, category: "booking" }, dctx, { ...on, auto_categories: ["veo", "booking"] }).decision, "human");
  const dr = decideAutoSend({ ...plain, category: "logistics" }, dctx, on);
  ok("DRAFT ONLY → a person, saying it would have sent on its own", dr.decision === "human" && dr.reason.startsWith("Category logistics isn't turned on.") && dr.reason.includes(WOULD_HAVE_SENT));
  const dr2 = decideAutoSend({ ...plain, category: "logistics", flags: ["escalate"] }, dctx, on);
  ok("  and not when it wouldn't have (the flag stops it first)", dr2.decision === "human" && !dr2.reason.includes(WOULD_HAVE_SENT));
  eq("categoryMode reads the two lists", ["veo", "booking", "logistics"].map((x) => categoryMode(on, x)), ["auto", "off", "draft"]);
  eq("before 0263 (no off list) nothing is off", categoryMode({ auto_categories: [] }, "booking"), "draft");
  ok("every auto category is on the dial, and so are the always-a-person ones", AUTO_CATEGORIES.every((x) => DIAL_CATEGORIES.includes(x)) && ["complaint", "other", "refund"].every((x) => DIAL_CATEGORIES.includes(x)));
  ok("field_rental can be turned on", AUTO_CATEGORIES.includes("field_rental"));
}

console.log("\nSUPPORT AGENT: WHICH MESSAGES THE TICK DECIDES (tickSeesDrafts):");
{
  const T = Date.parse("2026-11-07T03:30:00Z");
  const staff = (minAgo: number, outcome = "pending") => ({ requested_by_user_id: "u1", created_at: new Date(T - minAgo * 60e3).toISOString(), outcome });
  eq("no draft yet → draft", tickSeesDrafts([], T), "draft");
  eq("THE PRINCE CASE: a person opened it and walked away → the tick decides", tickSeesDrafts([staff(STAFF_DRAFT_IDLE_MS / 60e3 + 1)], T), "draft");
  eq("a person opened it moments ago → leave it to them for now", tickSeesDrafts([staff(1)], T), "staff_looking");
  eq("the tick already drafted it → has_draft", tickSeesDrafts([{ requested_by_user_id: null, created_at: new Date(T).toISOString(), outcome: "pending" }], T), "has_draft");
  eq("a person sent or threw away a draft → has_draft", [tickSeesDrafts([staff(30, "sent_edited")], T), tickSeesDrafts([staff(30, "discarded")], T)], ["has_draft", "has_draft"]);
  eq("POSITIVE CONTROL: superseded drafts alone don't count as acted on", tickSeesDrafts([staff(30, "superseded")], T), "draft");
}

console.log("\nSUPPORT AGENT: THE WEEKLY LINE (src/lib/agentScoreboard):");
{
  const N = Date.parse("2026-11-08T20:00:00Z");
  let k = 0;
  const m = (thread: string, dir: "inbound" | "outbound", at: string, over: Partial<ScoreMsg> = {}): ScoreMsg => ({ id: `m${++k}`, thread_id: thread, direction: dir, sent_at: at, body: dir === "inbound" ? "When is the video up?" : "x", is_auto_reply: false, auto_sent_draft_id: null, sent_by_user_id: dir === "outbound" ? "u1" : null, media_kind: null, ...over });
  const rows = [
    m("a", "inbound", "2026-11-07T15:00:00Z"), m("a", "outbound", "2026-11-07T15:04:00Z", { auto_sent_draft_id: "d1", sent_by_user_id: null }),
    m("b", "inbound", "2026-11-07T16:00:00Z"), m("b", "outbound", "2026-11-07T16:10:00Z", { auto_sent_draft_id: "d2", sent_by_user_id: null }), m("b", "outbound", "2026-11-07T17:00:00Z"),
    m("c", "inbound", "2026-11-07T18:00:00Z"), m("c", "outbound", "2026-11-07T18:20:00Z", { id: "sentdraft" }),
    m("d", "inbound", "2026-11-07T19:00:00Z"), m("d", "outbound", "2026-11-07T19:00:30Z", { is_auto_reply: true, sent_by_user_id: null }), m("d", "outbound", "2026-11-07T20:00:00Z"),
    m("e", "inbound", "2026-11-08T19:00:00Z"),
    m("f", "inbound", "2026-11-08T19:30:00Z", { body: "thanks" }),
    m("g", "inbound", "2026-10-01T15:00:00Z"), m("g", "outbound", "2026-10-01T15:05:00Z"),
  ];
  const s = agentScoreboard(rows, new Set(["sentdraft"]), N);
  eq("counts: requests, resolved by the agent, answered by it, drafted, by a person, open", [s.requests, s.resolvedByAgent, s.answeredByAgent, s.drafted, s.byPerson, s.open], [5, 1, 2, 1, 1, 1]);
  eq("median first reply in support minutes (4, 10, 20, 60 → 15); the auto-reply isn't the first reply", s.medianFirstReplyMin, 15);
  eq("POSITIVE CONTROL: with no rows everything is zero and the median is unknown", agentScoreboard([], new Set(), N), { requests: 0, resolvedByAgent: 0, answeredByAgent: 0, drafted: 0, byPerson: 0, open: 0, medianFirstReplyMin: null });
}

// RULE CHANGED 2026-11-29 (Ryan): 30 minutes from 9 AM to 9 PM Central; a wait from 9 PM to 9 AM goes
// overdue at 10 AM. The three timing checks below are the old ones rewritten to the new rule.
console.log("\nSUPPORT AGENT: OVERDUE (30 min by day, 10 AM for the night, src/lib/awaitingReply):");
{
  eq("10:00 AM Central + 31 min → overdue", isOverdue("2026-11-06T16:00:00Z", Date.parse("2026-11-06T16:31:00Z")), true);
  eq("POSITIVE CONTROL: + 29 min → not yet", isOverdue("2026-11-06T16:00:00Z", Date.parse("2026-11-06T16:29:00Z")), false);
  eq("9:05 PM Central waits until 10 AM: not overdue at 7 AM, overdue at 10 AM", [isOverdue("2026-11-07T03:05:00Z", Date.parse("2026-11-07T13:00:00Z")), isOverdue("2026-11-07T03:05:00Z", Date.parse("2026-11-07T16:00:00Z"))], [false, true]);
  eq("no start → not overdue", isOverdue(null, Date.now()), false);
  const rowsQ = [{ id: "young", last_message_at: "2026-11-06T17:30:00Z", waiting_since: "2026-11-06T17:30:00Z" }, { id: "old", last_message_at: "2026-11-06T15:00:00Z", waiting_since: "2026-11-06T15:00:00Z" }];
  eq("the queue puts the overdue chat first", bucket(rowsQ, "needs", () => "human", Date.parse("2026-11-06T18:00:00Z")).rows.map((r) => r.id), ["old", "young"]);
}

console.log("\nSUPPORT AGENT: A HANDOFF STAYS WITH A PERSON (team_follow_up):");
{
  const held = (flags: string): AttentionDraft => ({ id: "d", thread_id: "t", based_on_message_id: "m", created_at: "2026-11-08T00:00:00Z", outcome: "sent_unchanged", error: null, decision: "auto_send", decision_reason: null, decision_shadow: false, hold_status: "sent", hold_note: null, hold_until: null, action_status: null, staff_notes: `[flags: ${flags}]\n- Field rental`, action: null });
  eq("a field rental the agent handed off stays in Needs a human", attentionFor({ awaiting: false, draft: held("team_follow_up"), humanRepliedSinceDraft: false }), { section: "human", reason: TEAM_FOLLOW_UP_NOTE, hold_until: null });
  eq("  until a person replies", attentionFor({ awaiting: false, draft: held("team_follow_up"), humanRepliedSinceDraft: true }), null);
  eq("POSITIVE CONTROL: the strike holding line keeps its own reason", attentionFor({ awaiting: false, draft: held("strike_dispute"), humanRepliedSinceDraft: false })?.reason, STRIKE_DISPUTE_NOTE);
  ok("the model can set the flag", (DRAFT_OUTPUT_SCHEMA.properties.flags.items.enum as readonly string[]).includes("team_follow_up"));
}

// tsx runs this file as CJS, which has no top-level await: the async sections run inside main().
async function main() {
// ── 7. the $150 monthly cap ───────────────────────────────────────────────────────────────────
console.log("\nTHE $150 MONTHLY CAP:");
{
  const under = fake({ spend: 149.99 });
  const r1 = await runDraft(under.deps);
  ok("POSITIVE CONTROL: at $149.99 spent, a draft is made (one model call)", r1.status === "ok" && under.calls.model.length === 1);
  const over = fake({ spend: 150.01 });
  const r2 = await runDraft(over.deps);
  ok("cost_usd forced over the cap ($150.01) → drafting stops", r2.status === "cap_reached");
  eq("  and the model is NOT called", over.calls.model.length, 0);
  ok("  and the card says so plainly", r2.status === "cap_reached" && /paused/.test(r2.message) && r2.message.includes("$150"));
  const exact = fake({ spend: 150 });
  ok("exactly $150.00 is already the cap", (await runDraft(exact.deps)).status === "cap_reached" && exact.calls.model.length === 0);
  const broken = fake({ monthSpendUsd: async () => { throw new Error("db down"); } });
  ok("a spend read that FAILS stops drafting too (fails closed)", (await runDraft(broken.deps)).status === "cap_reached" && broken.calls.model.length === 0);
  ok("capReached(NaN) is true", capReached(NaN));
  eq("cost of 9,000 in / 300 out at $4/$20 per million", draftCostUsd({ input_tokens: 9000, output_tokens: 300 }), 0.042);
  eq("a cache hit at 0.05x input, the Opus 5.5 rate", draftCostUsd({ cache_read_input_tokens: 1000000 }), 0.2);
  eq("every insert records its cost (failed ones too)", under.calls.inserts[0].cost_usd, 0.042);
  eq("the cap month starts on the 1st (UTC)", monthStartUtcIso(NOW), "2026-10-01T00:00:00.000Z");
}

// ── 9 + 5 + 6 through the orchestration ──────────────────────────────────────────────────────
console.log("\nORCHESTRATION (no draft, reuse, guards):");
{
  for (const [label, msgs, channel] of [
    ["STOP", [msg("inbound", "STOP", 1 * H)], "whatsapp"],
    ["a greeting", [msg("outbound", "Done", 3 * H), msg("inbound", "hello", 1 * H)], "whatsapp"],
    ["a closed WhatsApp window", [msg("inbound", "where's my credit", 30 * H)], "whatsapp"],
  ] as const) {
    const f = fake({ msgs: [...msgs], loadThread: async () => ({ channel, player_id: 42, match_ambiguous: false, account_confirmed: false }) });
    const r = await runDraft(f.deps);
    ok(`${label} → skipped, no model call, nothing stored`, r.status === "skipped" && f.calls.model.length === 0 && f.calls.inserts.length === 0);
  }
  const prior: StoredDraft = { id: "d-old", outcome: "pending", draft_text: "Hi!", staff_notes: "[flags: escalate] check", category: "x", error: null, created_at: "" };
  const reuse = fake({ prior });
  const rr = await runDraft(reuse.deps);
  ok("reopening a thread returns the stored draft for free (no model call)", rr.status === "ok" && rr.reused && reuse.calls.model.length === 0);
  ok("  with its flags split back out of the notes", rr.status === "ok" && rr.draft.flags[0] === "escalate" && rr.draft.staff_notes[0] === "check");
  const disc = fake({ prior: { ...prior, outcome: "discarded" } });
  ok("a discarded draft is NOT redrafted on reopen", (await runDraft(disc.deps)).status === "discarded" && disc.calls.model.length === 0);
  const regen = fake({ prior, regenerate: true });
  ok("Regenerate makes a new draft and supersedes the pending one", (await runDraft(regen.deps)).status === "ok" && regen.calls.model.length === 1 && regen.calls.superseded === 1);

  const dashy = fake();
  const rd = await runDraft(dashy.deps);
  ok("a model reply WITH an em dash is stored and shown without one", rd.status === "ok" && !hasDash(rd.draft.text) && !hasDash(dashy.calls.inserts[0].draft_text ?? ""));

  const courtesyText = JSON.stringify({ reply: "I'll add a one-time credit for this one.", staff_notes: "Courtesy credit: issue $12.00", category: "player_cancel", flags: ["needs_credit"], offers_courtesy_credit: true });
  const firstTimer = fake({ ctx: lateCancel(0), modelText: courtesyText });
  const rf = await runDraft(firstTimer.deps);
  ok("no courtesy yet, late cancel: the courtesy offer is SHOWN", rf.status === "ok" && /one-time credit/.test(rf.draft.text));
  ok("  and the model was told they are eligible", firstTimer.calls.model[0].messages[0].content.includes('"courtesy_credit_eligible": true'));
  const returner = fake({ ctx: lateCancel(7, false, true), modelText: courtesyText });
  const rx = await runDraft(returner.deps);
  ok("already had one, late cancel: a courtesy offer is NOT shown", rx.status === "failed");
  ok("  it is stored as failed with the reason", returner.calls.inserts[0].outcome === "failed" && /courtesy/.test(returner.calls.inserts[0].error ?? ""));
  ok("  and the model was told they are NOT eligible", returner.calls.model[0].messages[0].content.includes('"courtesy_credit_eligible": false'));

  const refused = fake({ callModel: async () => ({ text: null, stopReason: "refusal", usage: { input_tokens: 100, output_tokens: 0 } }) });
  ok("a refusal is stored as failed, with no retry", (await runDraft(refused.deps)).status === "failed" && refused.calls.inserts[0].outcome === "failed");
  // OPUS 5.6: the model can say its own output doesn't match the schema. HTTP 200, and the text may be cut-short JSON.
  const goodJson = JSON.stringify({ reply: "Hey Jordan, happy to help!", staff_notes: [], category: "booking", flags: [], offers_courtesy_credit: false });
  let sfCalls = 0;
  const schemaFail = fake({ callModel: async () => { sfCalls++; return { text: goodJson, stopReason: SCHEMA_FAILED_STOP, usage: { input_tokens: 9000, output_tokens: 300 } }; } });
  const sf = await runDraft(schemaFail.deps);
  ok("schema_enforcement_failed is a failed draft, even when the text happens to parse", sf.status === "failed" && schemaFail.calls.inserts[0].outcome === "failed" && schemaFail.calls.inserts[0].draft_text == null);
  ok("  the reason is stored, and it is still billed", schemaFail.calls.inserts[0].error === SCHEMA_FAILED_MESSAGE && schemaFail.calls.inserts[0].cost_usd > 0);
  ok("  one model call: runDraft itself never retries", sfCalls === 1);
  const endTurn = fake({ callModel: async () => ({ text: goodJson, stopReason: "end_turn", usage: { input_tokens: 9000, output_tokens: 300 } }) });
  ok("POSITIVE CONTROL: the same text with end_turn is a draft", (await runDraft(endTurn.deps)).status === "ok");
  eq("the JSON is the last text block, never blocks glued together", lastText([{ type: "thinking" }, { type: "text", text: '{"reply":"cut' }, { type: "text", text: ' {"ok":true} ' }]), '{"ok":true}');
  eq("  thinking blocks only: no text", lastText([{ type: "thinking" }]), null);
  eq("the teaching calls read JSON only from a finished reply", jsonFromReply<{ ok: boolean }>({ stop_reason: "end_turn", content: [{ type: "thinking" }, { type: "text", text: '{"ok":true}' }] }), { ok: true });
  let sfThrew = false; try { jsonFromReply({ stop_reason: SCHEMA_FAILED_STOP, content: [{ type: "text", text: '{"ok":true}' }] }); } catch { sfThrew = true; }
  ok("  and throw on schema_enforcement_failed, whatever the text says", sfThrew);
  // A REQUEST TO CHANGE A MATCH goes to a person (Ryan, 2027-01-01): the sixth escalation kind.
  ok("the model can say match_change", (DRAFT_OUTPUT_SCHEMA.properties.needs_person.enum as readonly string[]).includes("match_change"));
  {
    const ask = { reply: "", category: "logistics", flags: ["escalate"], action: null, image_unreadable: false, next_step: "escalate" as const, bot_question: null, request_kind: "action" as const, needs_person: "match_change" as const };
    const dc = decideAutoSend(ask, { context: buildDraftContext(lateCancel(0)), windowClosed: false, staffOwns: false }, { auto_categories: ["logistics"], action_categories: [], credit_cap_cents: 1500, hold_minutes: 3, enabled: true, shadow: false });
    eq("a match change request is never sent on its own", dc.decision, "human");
    const plan = handoffPlan(ask, dc, { windowClosed: false, staffOwns: false, agentOff: false });
    ok("  the player gets the escalation line and nothing else, and a person takes the chat", plan?.kind === "escalate" && plan.line === ESCALATION_LINE);
    ok("  it survives parsing", parseDraftOutput(JSON.stringify({ reply: "", staff_notes: [], category: "logistics", flags: [], offers_courtesy_credit: false, next_step: "escalate", needs_person: "match_change" }))?.needs_person === "match_change");
    ok("the instructions carry the rule, and keep questions as questions", /A REQUEST TO CHANGE A MATCH/.test(DRAFT_INSTRUCTIONS) && /Never say whether it will or won't happen/.test(DRAFT_INSTRUCTIONS) && /is still a question: answer it/.test(DRAFT_INSTRUCTIONS));
    ok("  and so does at-the-field-now", /AT THE FIELD NOW/.test(DRAFT_INSTRUCTIONS));
    const pbm = playbookForModel(readFileSync("docs/support/PLAYBOOK.md", "utf8"));
    ok("the playbook carries rule 27b with both examples", /27b\. \*\*A request to change a match goes to a person/.test(pbm) && /is a request: escalate/.test(pbm) && /are questions: answer/.test(pbm));
    ok("the playbook's own waitlist answer doesn't trip the holding-reply check", stallPhrase("If one opens you'll get a notification and a text, and you'll have 5 minutes to claim it.") == null);
    ok("POSITIVE CONTROL: the old wording did", stallPhrase("If one opens we'll send a notification and a text, and you'll have 5 minutes to claim it.") != null);
  }
  const nokey = fake({ hasKey: false });
  ok("no ANTHROPIC_API_KEY → not_configured, no call", (await runDraft(nokey.deps)).status === "not_configured" && nokey.calls.model.length === 0);
  let threw = false; try { assertAnthropicHost("https://api.anthropic.com.evil.com/v1"); } catch { threw = true; }
  ok("the API host is checked on the PARSED host: api.anthropic.com.evil.com is rejected", threw);
  let fine = true; try { assertAnthropicHost("https://api.anthropic.com"); } catch { fine = false; }
  ok("POSITIVE CONTROL: api.anthropic.com itself passes", fine);
}

// ── 3. outcomes ──────────────────────────────────────────────────────────────────────────────
console.log("\nOUTCOMES (sent unchanged / sent edited / discarded):");
{
  const draft = { id: "d1", thread_id: "t1", outcome: "pending", draft_text: "Hey Jordan! Your video goes up within 24 to 48 hours." };
  const base = { threadId: "t1", messageId: "m9", userId: "u1", nowIso: "2026-10-20T18:00:00.000Z" };
  eq("sent exactly as drafted → sent_unchanged, distance 0",
    draftOutcomePatch(draft, { ...base, sentBody: draft.draft_text })?.outcome, "sent_unchanged");
  eq("whitespace-only differences still count as unchanged",
    draftOutcomePatch(draft, { ...base, sentBody: `  ${draft.draft_text}\n` })?.edit_distance, 0);
  const edited = draftOutcomePatch(draft, { ...base, sentBody: "Hey Jordan! Your video goes up within 48 hours." });
  eq("an edited send → sent_edited", edited?.outcome, "sent_edited");
  ok("  with a positive edit distance and the message it became", (edited?.edit_distance ?? 0) > 0 && edited?.sent_message_id === "m9");
  eq("a draft_id from ANOTHER thread records nothing", draftOutcomePatch({ ...draft, thread_id: "t2" }, { ...base, sentBody: "x" }), null);
  eq("an outcome already recorded is never overwritten", draftOutcomePatch({ ...draft, outcome: "sent_unchanged" }, { ...base, sentBody: "x" }), null);
  eq("discard of a pending draft → discarded", discardPatch(draft, base)?.outcome, "discarded");
  eq("discard of a draft already sent records nothing", discardPatch({ ...draft, outcome: "sent_edited" }, base), null);
  eq("classifyDraftOutcome('abc','abd') distance 1", classifyDraftOutcome("abc", "abd"), { outcome: "sent_edited", edit_distance: 1 });
}

// ── 8. every send path writes the change log ─────────────────────────────────────────────────
console.log("\nCHANGE LOG FOR EVERY SEND PATH:");
{
  const rows: Record<string, unknown>[] = [];
  const store: LogStore = { insert: async (r) => { rows.push(r as unknown as Record<string, unknown>); }, list: async () => [], resolve: async () => {} };
  const common = { threadId: "t1", toPhone: PHONE, channel: "whatsapp" as const, appUserId: "u1", actorEmail: "staff@example.com", nowIso: "2026-10-20T18:00:00.000Z" };
  const caption = "Here is your match video Jordan";
  await logCrmSend({ ...common, kind: "media", path: "/api/crm/send-media", bodyLength: caption.length, sendError: null, mediaKind: "image" }, store);
  await logCrmSend({ ...common, kind: "template", path: "/api/crm/send-template", bodyLength: 120, sendError: "Meta 400: opted out", templateName: "support_followup" }, store);
  await logCrmSend({ ...common, kind: "text", path: "/api/crm/send", bodyLength: 40, sendError: null }, store);
  eq("three sends → three change_log rows", rows.length, 3);
  eq("the rows name their routes", rows.map((r) => r.endpoint), ["/api/crm/send-media", "/api/crm/send-template", "/api/crm/send"]);
  // A provider error is a plain Error, which recordWrite classifies as "unknown" (NO ANSWER): the
  // same classification /api/crm/send has always given a failed Telnyx or Meta send.
  eq("a media send that landed is landed; a template Meta refused is not", [rows[0].outcome, rows[1].outcome], ["landed", "unknown"]);
  const logged = JSON.stringify(rows);
  ok("POSITIVE CONTROL: the logged rows carry the recipient's last four digits", logged.includes('"recipient_last4":"0123"'));
  ok("no caption text in the log", !logged.includes(caption));
  ok("no full phone in the log", !logged.includes("5125550123") && !logged.includes(PHONE));
  eq("the media row records kind + caption length only", crmSendLogBody({ ...common, kind: "media", path: "/api/crm/send-media", bodyLength: 31, sendError: null, nowIso: "", mediaKind: "image" }),
    { thread_id: "t1", recipient_last4: "0123", channel: "whatsapp", kind: "media", message_length: 31, media_kind: "image" });
}

// ── unmatched phone numbers (2026-10-21) ─────────────────────────────────────────────────────
console.log("\nUNMATCHED PHONE NUMBERS:");
{
  // Digits only: every common format is the same number.
  for (const f of ["(512) 555-0100", "512-555-0100", "+15125550100", "512.555.0100", "1 512 555 0100", "5125550100", "+1 (512) 555 0100"]) {
    eq(`"${f}" → 5125550100`, phoneDigits10(f), "5125550100");
  }
  eq("a 7-digit local number is not matchable", phoneDigits10("555-0100"), null);
  eq("an 11-digit number not starting with 1 is not a US number", phoneDigits10("25125550100"), null);
  eq("a number inside a sentence is found", extractPhoneNumbers("hey it's (512) 555-0100, thanks!"), ["5125550100"]);
  eq("the two stored shapes searched for it", phoneShapes("5125550100"), ["+15125550100", "5125550100"]);
  eq("one account → suggest it", decideLinkSuggestion("5125550100", [{ id: 7, first_name: "Sam " }]), { kind: "one", player_id: 7, first_name: "Sam", last4: "0100" });
  eq("the same account found under both shapes is still ONE account", decideLinkSuggestion("5125550100", [{ id: 7, first_name: "Sam" }, { id: 7, first_name: "Sam" }]).kind, "one");
  const many = decideLinkSuggestion("5125550100", [{ id: 7, first_name: "Sam" }, { id: 9, first_name: "Ana" }]);
  eq("a number on two accounts → suggests nothing", many, { kind: "many", count: 2, last4: "0100" });
  ok("  and says so", /on 2 accounts, so there's no single match/.test(linkSuggestionText(many)));
  eq("no account → says so", linkSuggestionText(decideLinkSuggestion("5125550100", [])), "No account found for the number ending 0100.");
  eq("the suggestion reads \"Matches Sam, link?\"", linkSuggestionText({ kind: "one", player_id: 7, first_name: "Sam", last4: "0100" }), "Matches Sam (number ending 0100), link?");

  // An UNLINKED thread: the draft asks for the number and carries no account facts.
  let profileReads = 0;
  const factsCtx = { ...lateCancel(3), creditsCents: 1624, membership: { status: "ACTIVE", since: null, renews: null, canceledAt: null, price: 6650 } };
  const unlinkedThread = async () => ({ channel: "whatsapp", player_id: null, match_ambiguous: false, account_confirmed: false });
  const askText = JSON.stringify({ reply: "Happy to help! What's the phone number on your MatchDay account? You can find it in your profile in the app.", staff_notes: "", category: "account", flags: [], offers_courtesy_credit: false });
  const un = fake({ loadThread: unlinkedThread, modelText: askText, msgs: [msg("inbound", "where's my credit from last night?", 1 * H)], loadContext: async () => { profileReads++; return { ctx: factsCtx, keys: ["x"] }; } });
  const ru = await runDraft(un.deps);
  const sent = un.calls.model[0]?.messages[0].content ?? "";
  ok("unlinked thread → a draft is made", ru.status === "ok" && un.calls.model.length === 1);
  eq("  no account data is loaded at all", profileReads, 0);
  ok("  the model is told the account is unconfirmed and to ask", sent.includes('"account_confirmed": false') && sent.includes('"ask_for_account_phone": true'));
  ok("POSITIVE CONTROL: the facts fixture does carry a name, credits and a membership", factsCtx.firstName === "Jordan" && factsCtx.creditsCents === 1624);
  ok("  NO account facts in the request: no name, credits, membership or matches", !/Jordan|\$16\.24|\$66\.50|Westlake|"is_member": true/.test(sent) && sent.includes('"credit_balance": null') && sent.includes('"recent_matches": []'));
  ok("  the draft asks for the account's phone number", ru.status === "ok" && /phone number on your MatchDay account/.test(ru.draft.text));
  ok("  staff notes say why: \"No account found for this number.\" (first bullet)", ru.status === "ok" && ru.draft.staff_notes[0] === "No account found for this number.");
  ok("  and the stored notes say it too", (un.calls.inserts[0].staff_notes ?? "").includes("No account found for this number."));
  const dup = fake({ loadThread: unlinkedThread, modelText: JSON.stringify({ reply: "What's the phone number on your MatchDay account?", staff_notes: ["No account found for this number.", "Asked for it."], category: "account", flags: [], offers_courtesy_credit: false, match_ids: [] }) });
  const rd2 = await runDraft(dup.deps);
  eq("  the reason appears once even when the model also wrote it", rd2.status === "ok" && rd2.draft.staff_notes, ["No account found for this number.", "Asked for it."]);
  const dup2 = fake({ loadThread: unlinkedThread, modelText: JSON.stringify({ reply: "MatchDay is adult soccer, typically 16 and up.", staff_notes: ["Under 16: player says they're 14. No account found for this number."], category: "age", flags: ["under_16"], offers_courtesy_credit: false, match_ids: [] }) });
  const rd3 = await runDraft(dup2.deps);
  eq("  and once when the model buried it inside another bullet", rd3.status === "ok" && rd3.draft.staff_notes, ["No account found for this number.", "Under 16: player says they're 14."]);
  eq("  an unconfirmed thread is never courtesy-eligible", sent.includes('"courtesy_credit_eligible": false'), true);

  // AMBIGUOUS, not confirmed: same, with the account count.
  profileReads = 0;
  const amb = fake({ loadThread: async () => ({ channel: "whatsapp", player_id: 42, match_ambiguous: true, account_confirmed: false }), countAccounts: async () => 2, modelText: askText, loadContext: async () => { profileReads++; return { ctx: factsCtx, keys: [] }; } });
  const ra = await runDraft(amb.deps);
  ok("phone on 2 accounts, unconfirmed → notes say \"Number is on 2 accounts.\"", ra.status === "ok" && ra.draft.staff_notes[0] === "Number is on 2 accounts.");
  ok("  and the newest account's data is NOT loaded or sent", profileReads === 0 && !/Jordan/.test(amb.calls.model[0].messages[0].content));

  // LINKING makes the next draft include that player's info.
  let linkedNow = false; profileReads = 0;
  const flip = fake({
    loadThread: async () => (linkedNow ? { channel: "whatsapp", player_id: 42, match_ambiguous: true, account_confirmed: true } : { channel: "whatsapp", player_id: null, match_ambiguous: false, account_confirmed: false }),
    modelText: askText, loadContext: async () => { profileReads++; return { ctx: factsCtx, keys: ["first_name", "credits"] }; },
  });
  await runDraft(flip.deps);
  linkedNow = true;
  await runDraft({ ...flip.deps, regenerate: true });
  ok("before linking: no name in the request", !flip.calls.model[0].messages[0].content.includes("Jordan"));
  ok("after linking (confirmed by staff): the next draft's request carries the player's info", profileReads === 1 && flip.calls.model[1].messages[0].content.includes('"first_name": "Jordan"') && flip.calls.model[1].messages[0].content.includes('"credit_balance": "$16.24"'));
  ok("  even though the phone is still flagged on two accounts (confirmation wins)", flip.calls.model[1].messages[0].content.includes('"account_confirmed": true'));

  // A REPLY WITH A NUMBER suggests the single match, in any format, and never links.
  for (const typed of ["it's (512) 555-0100", "512-555-0100", "+15125550100"]) {
    const asked: string[] = [];
    const s1 = fake({ loadThread: unlinkedThread, modelText: askText, msgs: [msg("outbound", "What's the phone number on your account?", 2 * H), msg("inbound", typed, 1 * H)],
      findAccountsByPhone: async (d) => { asked.push(d); return [{ id: 7, first_name: "Sam" }]; } });
    const r = await runDraft(s1.deps);
    ok(`reply "${typed}" → suggests Sam (player 7), looked up by digits 5125550100`, "link_suggestion" in r && r.link_suggestion?.kind === "one" && (r.link_suggestion as { player_id: number }).player_id === 7 && asked[0] === "5125550100");
  }
  const s2 = fake({ loadThread: unlinkedThread, modelText: askText, msgs: [msg("inbound", "512 555 0100", 1 * H)], findAccountsByPhone: async () => [{ id: 7, first_name: "Sam" }, { id: 9, first_name: "Ana" }] });
  const r2 = await runDraft(s2.deps);
  ok("a number on two accounts suggests nothing and says so", "link_suggestion" in r2 && r2.link_suggestion?.kind === "many");
  const s3 = fake({ msgs: [msg("inbound", "my number is 512 555 0100", 1 * H)], findAccountsByPhone: async () => { throw new Error("should not be asked"); } });
  ok("a CONFIRMED thread never looks a number up", (await runDraft(s3.deps)).status === "ok");

  // THE LINK itself: who, when, before and after, read back.
  const logRows: Record<string, unknown>[] = [];
  const store: LogStore = { insert: async (r) => { logRows.push(r as unknown as Record<string, unknown>); }, list: async () => [], resolve: async () => {} };
  const mkIO = (start: number | null, sticks = true): LinkIO & { state: { player_id: number | null; account_confirmed_at: string | null; account_confirmed_by_user_id: string | null }; superseded: number } => {
    const io = {
      state: { player_id: start, account_confirmed_at: null as string | null, account_confirmed_by_user_id: null as string | null },
      superseded: 0,
      readThread: async () => ({ ...io.state }),
      readTarget: async (id: number) => (id === 404 ? null : { id, first_name: id === 7 ? "Sam" : "Ana", preferable_city_normalized: id === 8 ? "WAW" : "ATX" }),
      writeThread: async (p: { player_id: number; account_confirmed_at: string; account_confirmed_by_user_id: string | null }) => { if (sticks) io.state = { ...p }; },
      supersedePendingDrafts: async () => { io.superseded++; },
      now: () => "2026-10-21T15:00:00.000Z",
    };
    return io;
  };
  const actor = { appUserId: "user-ryan", email: "staff@example.com" };
  const io1 = mkIO(5);
  const lr = await linkThread({ threadId: "t1", playerId: 7, actor, confinedCity: null }, io1, store);
  ok("relink 5 → 7 lands (read-back shows player 7, confirmed)", lr.ok && lr.outcome === "landed" && io1.state.player_id === 7 && io1.state.account_confirmed_at != null);
  eq("  it is a CHANGE", lr.ok && lr.action, "change");
  eq("  the change log row says who, when, from and to", [logRows[0].actorName, logRows[0].actorEmail, logRows[0].at, (logRows[0].body as Record<string, unknown>).from_player_id, (logRows[0].body as Record<string, unknown>).to_player_id, logRows[0].source],
    ["staff@example.com", "staff@example.com", "2026-10-21T15:00:00.000Z", 5, 7, "crm-link"]);
  eq("  and records the confirming user on the thread", io1.state.account_confirmed_by_user_id, "user-ryan");
  eq("  the pending draft is superseded so the next one uses the new account", io1.superseded, 1);
  const io2 = mkIO(null);
  const l2 = await linkThread({ threadId: "t2", playerId: 7, actor, confinedCity: null }, io2, store);
  eq("an unlinked thread → action link", l2.ok && l2.action, "link");
  const io3 = mkIO(5, false);
  const l3 = await linkThread({ threadId: "t3", playerId: 7, actor, confinedCity: null }, io3, store);
  ok("a write that doesn't stick is NOT landed (read-back decides)", l3.ok && l3.outcome !== "landed");
  const io4 = mkIO(5);
  const before = logRows.length;
  const l4 = await linkThread({ threadId: "t4", playerId: 8, actor, confinedCity: "ATX" }, io4, store);
  ok("a city-confined account can't link to a player in another city (no write, no log)", !l4.ok && l4.status === 403 && io4.state.player_id === 5 && logRows.length === before);
  ok("POSITIVE CONTROL: the same confined account CAN link a player in its city", (await linkThread({ threadId: "t5", playerId: 7, actor, confinedCity: "ATX" }, mkIO(5), store)).ok);
}

// ── time awareness and the schedule (2026-10-21) ─────────────────────────────────────────────
console.log("\nTIME AND SCHEDULE:");
{
  // The PRUMC case: the player wrote Tue Oct 20 at 3:38 PM Central about "2 games today at PRUMC";
  // the draft is written Wed Oct 21 at 7:38 AM, 16 hours later.
  const WROTE = "2026-10-20T20:38:00.000Z"; // 3:38 PM CDT
  const NOW2 = Date.parse("2026-10-21T12:38:00.000Z"); // 7:38 AM CDT
  const CT = "America/Chicago";
  eq("how long ago, in the player's zone", sinceText(Date.parse(WROTE), NOW2, CT), "16h ago, yesterday 3:38 PM");
  eq("minutes when under an hour", sinceText(NOW2 - 25 * 60e3, NOW2, CT), "25 min ago, today 7:13 AM");
  const clock = buildClock({ now: NOW2, tz: CT, latestPlayerMsgIso: WROTE });
  eq("the clock names the last 7 days by date", clock.recent_days.slice(0, 3), ["today: Wednesday, Oct 21", "yesterday: Tuesday, Oct 20", "Monday, Oct 19"]);
  eq("the clock: now, zone, ago, very late (16h is not)", [clock.now_local, clock.time_zone, clock.latest_player_message, clock.reply_is_very_late],
    ["Wednesday, October 21, 2026 at 7:38 AM", "Central time (America/Chicago)", "16h ago, yesterday 3:38 PM", false]);
  eq("23h59m after → not very late", buildClock({ now: Date.parse(WROTE) + (24 * 60 - 1) * 60e3, tz: CT, latestPlayerMsgIso: WROTE }).reply_is_very_late, false);
  eq("24h01m after → very late", buildClock({ now: Date.parse(WROTE) + (24 * 60 + 1) * 60e3, tz: CT, latestPlayerMsgIso: WROTE }).reply_is_very_late, true);
  eq("the zone follows the player's city (Atlanta is Eastern)", buildClock({ now: NOW2, tz: "America/New_York", latestPlayerMsgIso: WROTE }).latest_player_message, "16h ago, yesterday 4:38 PM");
  ok("every transcript line carries its weekday and time in the player's zone",
    renderTranscript([{ id: "x", direction: "inbound", body: "2 games today at PRUMC?", sent_at: WROTE }], CT).startsWith("[Tue, Oct 20, 3:38 PM] Player:"));
  eq("the schedule window starts on the day the player WROTE (wall clock), 7 days on",
    scheduleWindow(WROTE, CT), { fromWall: "2026-10-20T00:00:00.000Z", toWall: "2026-10-28T00:00:00.000Z" });

  eq("PRUMC is a field token", fieldTokens("PRUMC"), ["prumc"]);
  eq("generic words are not", fieldTokens("Mueller Soccer Park Field 2"), ["mueller"]);
  const titles = ["PRUMC", "ATH Katy", "Mueller Soccer Park"];
  eq("\"2 games today at PRUMC\" names PRUMC", mentionedFields(["Are there 2 games today at PRUMC?"], titles), ["PRUMC"]);
  eq("\"at the park\" names no field", mentionedFields(["see you at the park tonight"], titles), []);
  ok("POSITIVE CONTROL: \"mueller\" does name Mueller", mentionedFields(["is mueller on tonight"], titles).length === 1);

  const row = (id: number, field: string, wall: string, utc: string, extra: Partial<ScheduleRow> = {}): ScheduleRow =>
    ({ api_id: id, field_title: field, start_date: wall, start_date_utc: utc, city_identifier: "HOU", is_cancelled: false, player_count: 12, max_player_count: 18, ...extra });
  const rows = [
    row(1, "PRUMC", "2026-10-20T18:00:00.000Z", "2026-10-20T23:00:00.000Z"),
    row(2, "PRUMC", "2026-10-20T20:00:00.000Z", "2026-10-21T01:00:00.000Z"),
    row(3, "PRUMC", "2026-10-22T19:00:00.000Z", "2026-10-23T00:00:00.000Z", { player_count: 15 }),
    row(4, "ATH Katy", "2026-10-21T20:00:00.000Z", "2026-10-22T01:00:00.000Z"),
    row(5, "Mueller Soccer Park", "2026-10-21T19:00:00.000Z", "2026-10-22T00:00:00.000Z", { city_identifier: "ATX" }),
  ];
  const sched = selectSchedule({ rows, texts: ["Are there 2 games today at PRUMC?"], cityCode: "HOU", now: NOW2 });
  eq("a named field picks that field's matches only", sched.entries.map((e) => e.match_id), [1, 2, 3]);
  eq("  last night's two are already over; Thursday's is upcoming with 3 spots",
    sched.entries.map((e) => [e.when_local, e.status, e.open_spots]),
    [["Tue, Oct 20, 6:00 PM", "already started or finished", 6], ["Tue, Oct 20, 8:00 PM", "already started or finished", 6], ["Thu, Oct 22, 7:00 PM", "upcoming", 3]]);
  eq("no field but \"tonight\" → the player's city", selectSchedule({ rows, texts: ["anything tonight?"], cityCode: "HOU", now: NOW2 }).entries.map((e) => e.match_id), [1, 2, 4, 3]);
  eq("no field and no day word → no schedule", selectSchedule({ rows, texts: ["where's my credit"], cityCode: "HOU", now: NOW2 }).basis, null);
  eq("a cancelled match says so", selectSchedule({ rows: [row(9, "PRUMC", "2026-10-22T19:00:00.000Z", "2026-10-23T00:00:00.000Z", { is_cancelled: true })], texts: ["PRUMC thursday?"], cityCode: null, now: NOW2 }).entries[0].status, "cancelled");

  // Times: "8pm", "8 PM", "8:00 p.m." are one time; a reply may quote only the schedule, the chat or the playbook.
  eq("time formats normalize", timesIn("8pm, 8 PM, 8:00 p.m. and 9:30am"), ["8:00 pm", "9:30 am"]);
  const allowed = [...sched.entries.map((e) => e.when_local), "Are there 2 games today at PRUMC?", "Support is 9am to 9pm Central."];
  eq("schedule times pass", unscheduledTimes("The next one is Thursday at 7:00 PM.", allowed), []);
  eq("support hours from the playbook pass", unscheduledTimes("We're around 9am to 9pm.", allowed), []);
  eq("an invented time is caught", unscheduledTimes("There's one tonight at 7:30pm!", allowed), ["7:30 pm"]);

  // Apologies (2026-10-22): a sorry for the wait only past 24 hours; under that, none.
  eq("over 24h, no apology → rejected", lateReplyProblem("Those were last night! The next one is Thursday at 7:00 PM.", true) != null, true);
  eq("over 24h, opens with sorry → fine", lateReplyProblem("Sorry for the slow reply! Those were last night.", true), null);
  eq("under 24h, apologizes for slowness → rejected", lateReplyProblem("Sorry for the slow reply! Thursday at 7:00 PM works.", false) != null, true);
  eq("under 24h, no apology, just the answer → fine", lateReplyProblem("Videos go up within 24 to 48 hours after the match.", false), null);
  eq("under 24h, sorry for a match we cancelled → fine", lateReplyProblem("Sorry about tonight's match!", false), null);
  eq("over 24h Veo answer: slow-reply apology, video timing stated plainly → fine", lateReplyProblem("Sorry for the slow reply! Videos go up within 24 to 48 hours after the match.", true), null);

  // Staff notes: the reason once, first, counted in the 3. Model shapes from stored drafts, 2026-10-22.
  const R = "No account found for this number.";
  eq("\"No account found for this number, so ...\" is cut to what follows", finalStaffNotes([
    "No account found for this number, so no account facts stated. Need the account phone before checking the two cancellations.",
    "Player asked for a refund of about $8 per cancelled booking.",
  ], R), [R, "Need the account phone before checking the two cancellations.", "Player asked for a refund of about $8 per cancelled booking."]);
  eq("\"Account still unconfirmed: no account matches this phone, so no facts verified.\" is cut", finalStaffNotes([
    "Account still unconfirmed: no account matches this phone, so no facts verified. Player gave a number but it did not link.",
  ], R), [R, "Player gave a number but it did not link."]);
  eq("\"Account still unconfirmed, check which ...\" keeps the instruction", finalStaffNotes(["Player just sent a phone number. Account still unconfirmed, check which account it matches."], R),
    [R, "Player just sent a phone number. Check which account it matches."]);
  eq("a bullet that is only the reason, in another shape, is dropped", finalStaffNotes(["No account matches this phone.", "Asked for it."], R), [R, "Asked for it."]);
  eq("\"No booking or account facts stated.\" is dropped", finalStaffNotes(["Under 16: player says they're 14.", "No booking or account facts stated."], R), [R, "Under 16: player says they're 14."]);
  eq("the reason counts as one of the 3", finalStaffNotes(["a", "b", "c"], R), [R, "a", "b"]);
  eq("two bullets that say the same thing → one", finalStaffNotes(["Check the cancel time.", "check the cancel time"], null), ["Check the cancel time."]);
  ok("POSITIVE CONTROL: a linked thread's notes are not cut", finalStaffNotes(["Account unconfirmed in Stripe, check it."], null)[0] === "Account unconfirmed in Stripe, check it.");

  // Notes: never more than 3 bullets.
  eq("5 bullets in → 3 out, in order", toNoteBullets(["a", "b", "c", "d", "e"]), ["a", "b", "c"]);
  eq("a dashed list in one string → bullets", toNoteBullets("- one\n- two\n- three\n- four"), ["one", "two", "three"]);

  // Through the orchestration.
  const pastText = JSON.stringify({ reply: "Both PRUMC games were last night, but there's another one Thursday at 7:00 PM with 3 spots left.", staff_notes: ["a", "b", "c", "d"], category: "booking", flags: [], offers_courtesy_credit: false, match_ids: [3] });
  const prumcMsgs = [msg("inbound", "Are there 2 games today at PRUMC?", NOW - Date.parse(WROTE) + (NOW2 - NOW))];
  prumcMsgs[0].sent_at = WROTE;
  const ctxHou = { ...lateCancel(5), cityCode: "HOU", matches: [] };
  const fy = fake({ now: () => NOW2, msgs: prumcMsgs, ctx: ctxHou, loadScheduleRows: async () => rows, modelText: pastText });
  const ry = await runDraft(fy.deps);
  const content = fy.calls.model[0]?.messages[0].content ?? "";
  ok("yesterday's \"today\" question: the request carries the clock (16h ago, yesterday 3:38 PM, not very late)", content.includes('"latest_player_message": "16h ago, yesterday 3:38 PM"') && content.includes('"reply_is_very_late": false'));
  ok("  and PRUMC's schedule with last night's games marked over and Thursday's upcoming", content.includes('"already started or finished"') && content.includes('"when_local": "Thu, Oct 22, 7:00 PM"') && content.includes("at the field the player named"));
  ok("  the draft that treats it as past and offers the real next time is SHOWN", ry.status === "ok" && /last night/.test(ry.draft.text) && /7:00 PM/.test(ry.draft.text));
  eq("  staff notes capped at 3 bullets", ry.status === "ok" && ry.draft.staff_notes.length, 3);
  ok("  the stored notes are 3 bullet lines", (fy.calls.inserts[0].staff_notes ?? "").split("\n").filter((l) => l.startsWith("- ")).length === 3);
  ok("  the mentioned match is stored with its kickoff (so the draft goes stale then)", fy.calls.inserts[0].context_keys.includes(matchKey(3, "2026-10-23T00:00:00.000Z")));

  const invent = fake({ now: () => NOW2, msgs: prumcMsgs, ctx: ctxHou, loadScheduleRows: async () => rows,
    modelText: JSON.stringify({ reply: "There's one tonight at 8:30pm at PRUMC.", staff_notes: [], category: "booking", flags: [], offers_courtesy_credit: false, match_ids: [] }) });
  const ri = await runDraft(invent.deps);
  ok("a draft with a match time NOT in the schedule is not shown", ri.status === "failed" && /isn't in our schedule \(8:30 pm\)/.test(ri.message));
  // Over 24 hours is only reachable on SMS: a WhatsApp thread that old is window_closed and gets no draft.
  const noSorry = fake({ now: () => NOW2 + 14 * H, msgs: prumcMsgs, ctx: ctxHou, loadScheduleRows: async () => rows,
    loadThread: async () => ({ channel: "sms", player_id: 42, match_ambiguous: false, account_confirmed: false }),
    modelText: JSON.stringify({ reply: "Both PRUMC games were Tuesday night. Next one is Thursday at 7:00 PM.", staff_notes: [], category: "booking", flags: [], offers_courtesy_credit: false, match_ids: [3] }) });
  const rn = await runDraft(noSorry.deps);
  ok("a 30h-late SMS draft that doesn't open with sorry is not shown, for that reason", rn.status === "failed" && /over 24 hours late/.test(rn.message));
  const quick = fake({ msgs: [msg("inbound", "any games tonight?", 0.5 * H)], ctx: { ...lateCancel(5), cityCode: "HOU" },
    modelText: JSON.stringify({ reply: "Sorry for the slow reply! Let me check tonight's games.", staff_notes: [], category: "booking", flags: [], offers_courtesy_credit: false, match_ids: [] }) });
  const rq = await runDraft(quick.deps);
  ok("a 30-minute reply that apologizes for slowness is not shown, for that reason", rq.status === "failed" && /wait under 24 hours/.test(rq.message));

  // Stale drafts.
  eq("a draft made 3h ago is stale", staleDraftReason({ created_at: new Date(NOW2 - 3 * H).toISOString() }, NOW2), "it was made more than 2 hours ago");
  eq("a draft made 30 min ago is fresh", staleDraftReason({ created_at: new Date(NOW2 - 0.5 * H).toISOString() }, NOW2), null);
  eq("a 30-min-old draft whose mentioned match kicked off 10 min ago is stale",
    staleDraftReason({ created_at: new Date(NOW2 - 0.5 * H).toISOString(), context_keys: [matchKey(3, new Date(NOW2 - 10 * 60e3).toISOString())] }, NOW2), "a match it mentions has started");
  const oldPrior: StoredDraft = { id: "d-3h", outcome: "pending", draft_text: "Let me check tonight's schedule", staff_notes: "- x", category: "booking", error: null, created_at: new Date(NOW - 3 * H).toISOString(), context_keys: [] };
  const fs1 = fake({ prior: oldPrior, msgs: [msg("inbound", "any news?", 4 * H)],
    modelText: JSON.stringify({ reply: "Still checking for you.", staff_notes: [], category: "other", flags: [], offers_courtesy_credit: false, match_ids: [] }) });
  const rs = await runDraft(fs1.deps);
  ok("opening a thread whose saved draft is stale supersedes it and makes a fresh one", rs.status === "ok" && !rs.reused && fs1.calls.superseded === 1 && fs1.calls.model.length === 1);
  const fresh = fake({ prior: { ...oldPrior, created_at: new Date(NOW - 0.5 * H).toISOString() } });
  ok("a fresh saved draft is reused (no model call)", (await runDraft(fresh.deps)).status === "ok" && fresh.calls.model.length === 0);
}

// ── phase 2: actions ─────────────────────────────────────────────────────────────────────────
console.log("\nPROPOSED ACTIONS:");
{
  const base = { staff_notes: [], flags: [], match_ids: [], offers_courtesy_credit: true };
  const credit = (amount: number | null, over: Record<string, unknown> = {}) => ({
    ...base, category: "player_cancel", reply: "We've credited $12.00 to your account, it'll apply to your next booking.",
    reply_without_action: "Normally we need 24 hours notice for a credit, but let me see what I can do.",
    action: { kind: "credit" as const, amount_cents: amount, reason: "late cancel, first courtesy", match_id: 9001 }, ...over,
  });
  const ctx = buildDraftContext(lateCancel(0));
  const g = (o: Parameters<typeof guardDraft>[0], c = ctx, applied: { kind: string }[] = []) => guardDraft(o, { courtesy_credit_eligible: c.courtesy_credit_eligible, context: c, appliedActions: applied });
  ok("POSITIVE CONTROL: a credit of the match price on a late cancel passes", g(credit(1200)).ok);
  const paid = g(credit(1299));
  ok("RULE 6: the paid amount ($12.99, with tax and fee) fails, for that reason", !paid.ok && /\$12\.99/.test(paid.error));
  ok("an amount that's nowhere in context fails", !g(credit(5000)).ok);
  ok("no amount fails", !g(credit(null)).ok);
  ok("a credit with no context to check fails", !guardDraft(credit(1200), { courtesy_credit_eligible: true }).ok);
  ok("a player_cancel credit not flagged as a courtesy fails", !g(credit(1200, { offers_courtesy_credit: false })).ok);
  ok("the second courtesy fails", !g(credit(1200), buildDraftContext(lateCancel(0, false, true))).ok);
  const far = buildDraftContext({ ...lateCancel(0), matches: [{ ...lateCancel(0).matches[0], playerCancelledAt: new Date(Date.parse(kickoff) - 30 * H).toISOString() }] });
  ok("a cancel 30 hours out is credited automatically, so no button", !g(credit(1200), far).ok);
  const club = buildDraftContext({ ...lateCancel(0), matches: [{ ...lateCancel(0).matches[0], state: "club_cancelled" }] });
  ok("a match already marked club-cancelled gets no button", !g(credit(1200, { category: "match_cancelled", offers_courtesy_credit: false }), club).ok);
  const unmarked = buildDraftContext({ ...lateCancel(0), matches: [{ ...lateCancel(0).matches[0], state: "played" }] });
  ok("POSITIVE CONTROL: a match not marked cancelled can (the host never showed)", g(credit(1200, { category: "match_cancelled", offers_courtesy_credit: false }), unmarked).ok);
  ok("a member's match gets no credit", !g(credit(1200, { category: "match_cancelled", offers_courtesy_credit: false }), buildDraftContext({ ...lateCancel(0, true), matches: [{ ...lateCancel(0).matches[0], state: "played" }] })).ok);
  ok("a category outside the list can't carry a credit", !g(credit(1200, { category: "veo", offers_courtesy_credit: false }), unmarked).ok);
  ok("the same action already applied on this thread fails", !g(credit(1200), ctx, [{ kind: "credit" }]).ok);
  ok("the version without the action can't say it's done", !g(credit(1200, { reply_without_action: "We've credited $12.00." })).ok);
  ok("a proposed action needs both versions", !g(credit(1200, { reply_without_action: "" })).ok);
  ok("an unconfirmed account can't carry an action", !g(credit(1200), buildDraftContext({ ...lateCancel(0), ambiguous: true, confirmed: false })).ok);
  ok("no action, but the reply says a credit is done: fails", !g({ ...base, offers_courtesy_credit: false, category: "player_cancel", reply: "We've credited your account." }).ok);
  const mem = buildDraftContext({ ...lateCancel(0, true), membership: { status: "ACTIVE", since: "2026-01-01T00:00:00Z", renews: null, canceledAt: null, price: 6650 } });
  ok("RULE 6, EVERYWHERE: a membership price is not a credit amount, even on a membership_billing draft", !g(credit(6650, { category: "membership_billing", offers_courtesy_credit: false }), mem).ok);
  ok("  nor from any other category", !g(credit(6650, { category: "needs_credit", offers_courtesy_credit: false }), mem).ok);
  const guest = { ...base, offers_courtesy_credit: false, category: "guest_pass", reply: "Your guest code is {code}, it works 3 times and goes live in a few minutes.", reply_without_action: "We're processing your guest passes.", action: { kind: "issue_guest_code" as const, amount_cents: null, reason: "member asked" } };
  ok("POSITIVE CONTROL: a guest code draft with the placeholder passes", g(guest, mem).ok);
  ok("a guest code without the placeholder fails (the model can't write a code)", !g({ ...guest, reply: "Your guest code is ATX597FP." }, mem).ok);
  ok("a guest code for a non-member fails", !g(guest, ctx).ok);
  const p1 = parseDraftOutput(JSON.stringify({ ...base, category: "x", reply: "hi", reply_without_action: "ignored", action: { kind: "none", amount_cents: null, reason: "" } }));
  eq("kind none parses to no action", [p1?.action, p1?.reply_without_action], [null, ""]);
  const schemaAction = DRAFT_OUTPUT_SCHEMA.properties.action.properties.kind.enum;
  eq("the model can propose a credit or a guest code, and cannot cancel a membership", schemaAction, ["none", "credit", "issue_guest_code"]);

  // Through runDraft: stored on the row, for the button.
  const text = JSON.stringify(credit(1200));
  const f = fake({ ctx: { ...lateCancel(0), creditsCents: 300 }, modelText: text });
  const r = await runDraft(f.deps);
  ok("the action comes back on the draft", r.status === "ok" && r.draft.action?.amount_cents === 1200 && r.draft.text_without_action !== null);
  eq("  stored with the player and the balance the draft saw", [f.calls.inserts[0].action?.player_id, f.calls.inserts[0].action?.balance_cents, f.calls.inserts[0].action?.is_courtesy], [42, 300, true]);
  const fp = fake({ modelText: JSON.stringify(credit(1299)) });
  const rp = await runDraft(fp.deps);
  ok("a credit that fails the guard is stored failed with no action", rp.status === "failed" && fp.calls.inserts[0].outcome === "failed" && fp.calls.inserts[0].action === null);
  const pressed: StoredDraft = { id: "d-p", outcome: "pending", draft_text: "We've credited $12.00.", staff_notes: null, category: "player_cancel", error: null, created_at: new Date(NOW - 5 * H).toISOString(), action_status: "landed" };
  const stale = fake({ prior: pressed });
  ok("a draft whose action landed is reused even though it's stale, no model call", (await runDraft(stale.deps)).status === "ok" && stale.calls.model.length === 0 && stale.calls.superseded === 0);
  const regen = fake({ prior: pressed, regenerate: true });
  await runDraft(regen.deps);
  ok("  and Regenerate can't replace it", regen.calls.model.length === 0 && regen.calls.superseded === 0);

  // Pressing the button.
  const mk = (over: Partial<ActionIO> = {}) => {
    const log = { writes: [] as unknown[], finished: [] as unknown[], claimed: false };
    const io: ActionIO = {
      threadId: "t1",
      loadDraft: async () => ({ id: "d1", thread_id: "t1", outcome: "pending", draft_text: "We've credited $8.00.", action_status: null, action: { kind: "credit", amount_cents: 800, reason: "late cancel", is_courtesy: true, player_id: 42, balance_cents: 300 } }),
      threadPlayerId: async () => 42, rightsRefusal: async () => null,
      guestPreflight: async () => ({ ok: true, code: "ATX597FP" }),
      creditPreflight: async () => null, // fixture: the live booking check passes (its own tests are in credit-match-test)
      claim: async () => { if (log.claimed) return false; log.claimed = true; return true; },
      writeCredit: async (a) => { log.writes.push(a); return { status: "landed" }; },
      writeGuestCode: async (c) => { log.writes.push(c); return { status: "landed" }; },
      finish: async (s, t) => { log.finished.push([s, t]); },
      ...over,
    };
    return { io, log };
  };
  const a1 = mk();
  const ra = await applyDraftAction(a1.io);
  ok("LANDED: the reply text comes back for the composer", ra.ok && ra.text === "We've credited $8.00.");
  eq("  the write carries the delta, the balance the draft saw, and the courtesy marker", a1.log.writes[0], { playerId: 42, deltaCents: 800, expectedBeforeCents: 300, reason: "Courtesy credit: late cancel" });
  ok("  and that reason counts as a prior courtesy next time", priorCourtesyFromLog([{ env: "production", outcome: "landed", changes: [{ key: "creditAmount", before: 0, after: 800 }, { key: "reason", before: "", after: creditReason({ reason: "late cancel", is_courtesy: true }) }] }]));
  ok("  and a non-courtesy credit doesn't carry the marker", creditReason({ reason: "no host", is_courtesy: false }) === "Claude draft: no host");
  ok("a phone in the model's reason is scrubbed before the log", !creditReason({ reason: "called 512-555-0100", is_courtesy: false }).includes("555"));
  const second = await applyDraftAction(a1.io);
  ok("a second press writes nothing", !second.ok && a1.log.writes.length === 1);
  for (const [status, label] of [["failed", "FAILED"], ["not_applied", "NOT APPLIED"], ["unknown", "UNKNOWN"]] as const) {
    const a = mk({ writeCredit: async () => ({ status, error: "nope" }) });
    const rf = await applyDraftAction(a.io);
    ok(`${label}: no reply text comes back, so the composer stays empty, and the error shows`, !rf.ok && rf.status === status && /nope/.test(rf.error) && !("text" in rf));
    eq(`  and the row records ${status}`, a.log.finished[0], [status, null]);
  }
  const noRights = mk({ rightsRefusal: async () => "EDIT CREDITS is required" });
  ok("no EDIT CREDITS: refused before any claim or write", !(await applyDraftAction(noRights.io)).ok && !noRights.log.claimed && noRights.log.writes.length === 0);
  const relinked = mk({ threadPlayerId: async () => 99 });
  ok("the thread was relinked: refused before any write", !(await applyDraftAction(relinked.io)).ok && relinked.log.writes.length === 0);
  const claimedElsewhere = mk({ claim: async () => false });
  ok("someone else claimed it first: no write", !(await applyDraftAction(claimedElsewhere.io)).ok && claimedElsewhere.log.writes.length === 0);
  const gc = mk({ loadDraft: async () => ({ id: "d2", thread_id: "t1", outcome: "pending", draft_text: "Your guest code is {code}, live in a few minutes.", action_status: null, action: { kind: "issue_guest_code", amount_cents: null, reason: "member asked", is_courtesy: false, player_id: 42, balance_cents: 0 } }) });
  const rg = await applyDraftAction(gc.io);
  ok("guest code: the code is filled into the reply after it's created", rg.ok && rg.text === "Your guest code is ATX597FP, live in a few minutes.");
  eq("  and stored, so a send compares against what was actually in the box", gc.log.finished[0], ["landed", "Your guest code is ATX597FP, live in a few minutes."]);
  const gr = mk({ loadDraft: gc.io.loadDraft, guestPreflight: async () => ({ ok: false, error: "already has one" }) });
  ok("guest code refused: no claim, no write", !(await applyDraftAction(gr.io)).ok && !gr.log.claimed && gr.log.writes.length === 0);
  eq("writeStatusFrom: credit LANDED / NOT APPLIED / ambiguous 502 / bare 403 / bare 500", [writeStatusFrom(200, { outcome: "LANDED" }), writeStatusFrom(200, { outcome: "NOT APPLIED" }), writeStatusFrom(502, { ambiguous: true }), writeStatusFrom(403, { error: "x" }), writeStatusFrom(500, { error: "x" })], ["landed", "not_applied", "unknown", "not_applied", "unknown"]);
  eq("writeStatusFrom: promo recordWrite states", [writeStatusFrom(200, { outcome: "landed" }), writeStatusFrom(200, { outcome: "notapplied" }), writeStatusFrom(409, { duplicate: true, error: "x" })], ["landed", "not_applied", "not_applied"]);

  // Guest code rules.
  const T = Date.parse("2026-10-31T12:00:00Z");
  const facts = { statusRaw: "ACTIVE", canceledAt: null, since: "2026-01-01T00:00:00Z", slug: "ATX597", existingCodes: [], staffConfirmed: false, now: T };
  eq("POSITIVE CONTROL: an active member past 24 hours with no code", guestCodeRefusal(facts), null);
  eq("the code is the slug plus FP", guestCodeFor("ATX597"), "ATX597FP");
  ok("no membership", /active membership/.test(guestCodeRefusal({ ...facts, statusRaw: "CANCELED" }) ?? ""));
  ok("a member who cancelled", /cancelled/.test(guestCodeRefusal({ ...facts, canceledAt: "2026-10-01T00:00:00Z" }) ?? ""));
  ok("an active FP code under an OLD slug refuses (member number changed)", /already has/.test(guestCodeRefusal({ ...facts, existingCodes: [{ code: "HOU12FP", end_date_utc: "2027-01-01T00:00:00Z", deleted_at: null }] }) ?? ""));
  eq("an expired one doesn't", guestCodeRefusal({ ...facts, existingCodes: [{ code: "ATX597FP", end_date_utc: "2026-01-01T00:00:00Z", deleted_at: null }] }), null);
  eq("a deleted one doesn't", guestCodeRefusal({ ...facts, existingCodes: [{ code: "ATX597FP", end_date_utc: "2027-01-01T00:00:00Z", deleted_at: "2026-02-01T00:00:00Z" }] }), null);
  ok("a membership 23 hours old refuses", /under 24 hours/.test(guestCodeRefusal({ ...facts, since: new Date(T - 23 * H).toISOString() }) ?? ""));
  eq("  unless a staff message confirmed it", guestCodeRefusal({ ...facts, since: new Date(T - 23 * H).toISOString(), staffConfirmed: true }), null);
  eq("25 hours old is fine", guestCodeRefusal({ ...facts, since: new Date(T - 25 * H).toISOString() }), null);
  ok("an unknown start date counts as new", /under 24 hours/.test(guestCodeRefusal({ ...facts, since: null }) ?? ""));
  ok("a slug that isn't letters then digits builds nothing", /couldn't be read/.test(guestCodeRefusal({ ...facts, slug: "ATX 597;" }) ?? ""));
  ok("a staff message confirming the membership counts", staffConfirmedMembership(["Your membership is active, you're all set"]));
  ok("the canned guest pass ask doesn't", !staffConfirmedMembership(["Send us a screenshot of the first MatchDay tab, the Home tab, showing your member number."]));
  const gb = guestCodeBody("ATX597FP", T);
  // ITEMISED (2026-11-07, Ryan): an EXPECTATION change, not a refactor. The start was `now` and every
  // such create failed with PROMOCODE_START_DATE_PASSED (SATX600FP, 2026-11-07 06:09 Central). It is now
  // the next whole minute, and the year runs from there. T is on a whole minute, so 12:00 → 12:01.
  eq("the promo request is built here, 100% off, 3 uses in total, one year from the next whole minute", [gb.code, gb.discountType, gb.value, gb.uses, gb.who, gb.which, gb.startDateUtc, gb.endDateUtc], ["ATX597FP", "PERCENT", 100, 3, "ALL_USERS", "TOTAL_USAGE", "2026-10-31T12:01:00.000Z", "2027-10-31T12:01:00.000Z"]);
  eq("…mid-minute rounds UP to the next minute, never back to now", guestCodeBody("X1FP", T + 31_000).startDateUtc, "2026-10-31T12:01:00.000Z");
  ok("…and the start is always in the future", Date.parse(guestCodeBody("X1FP", T + 59_999).startDateUtc) > T + 59_999);

  // Outcomes with two versions.
  const two = { id: "d1", thread_id: "t1", outcome: "pending", draft_text: "We've credited $8.00.", reply_without_action: "Let me check on that credit." };
  const oBase = { threadId: "t1", messageId: "m9", userId: "u1", nowIso: "2026-10-20T18:00:00.000Z" };
  eq("Use draft alone, sent as is → sent_unchanged", draftOutcomePatch(two, { ...oBase, sentBody: two.reply_without_action })?.outcome, "sent_unchanged");
  eq("the action version, sent as is → sent_unchanged", draftOutcomePatch(two, { ...oBase, sentBody: two.draft_text })?.outcome, "sent_unchanged");
}

// ── phase 2: length, examples, playbook, cameras ─────────────────────────────────────────────
console.log("\nLENGTH, EXAMPLES AND CAMERAS:");
{
  ok("the instructions default to one short sentence", /Default to one short sentence/.test(DRAFT_INSTRUCTIONS));
  ok("  and ban the closing offer", /Never end with a closing offer/.test(DRAFT_INSTRUCTIONS));
  ok("  the old 1 to 3 sentences is gone", !/1 to 3 short sentences/.test(DRAFT_INSTRUCTIONS));
  const pb = playbookForModel(readFileSync("docs/support/PLAYBOOK.md", "utf8"));
  ok("the playbook has the new rule, and no first-time wording", /One courtesy credit per account, lifetime/.test(pb) && !/first_time_player|first-time player/.test(pb));
  // CHANGED 2026-12-31 (Ryan): the 75 minute call and "typically 12" were the pre-1.93 facts. The call is 60 now.
  ok("  the minimum players and camera facts", /MORE TO PLAY/.test(pb) && /60 minutes before kickoff/.test(pb) && /recorded_fields/.test(pb));

  // ── THE PLAYBOOK AGAINST 1.93 AND INVIERNO '27 (Ryan, 2026-12-31) ──────────────────────────────────────
  // CARD HOLDS ARE OFF IN EVERY CITY. The playbook may say "pay only if the match makes" in two places only:
  // a line that forbids it, and a suggested answer under a heading that names when_match_makes.
  {
    const lines = pb.split("\n");
    let heading = "";
    const bad: string[] = [];
    let quote = "", quoteHeading = "", prose = "";
    const flushQuote = () => { if (quote && saysPayOnlyIfMakes(quote) && !/when_match_makes/.test(quoteHeading)) bad.push(`answer under "${quoteHeading}": ${quote.slice(0, 80)}`); quote = ""; };
    // Prose is judged a sentence at a time (the rule wraps over two lines): a sentence may carry the words only to forbid them.
    const flushProse = () => { for (const sentence of prose.split(/(?<=[.!?])\s+/)) if (saysPayOnlyIfMakes(sentence) && !/\bnever\b/i.test(sentence)) bad.push(`sentence: ${sentence.trim().slice(0, 80)}`); prose = ""; };
    for (const l of lines) {
      if (/^\*\*.+\*\*\s*$/.test(l.trim()) || /^#{2,4} /.test(l)) { flushQuote(); flushProse(); heading = l.trim(); continue; }
      if (l.startsWith(">")) { flushProse(); if (!quote) quoteHeading = heading; quote += ` ${l.slice(1).trim()}`; continue; }
      flushQuote();
      if (!l.trim()) { flushProse(); continue; }
      prose += ` ${l.trim()}`;
    }
    flushQuote(); flushProse();
    eq("the playbook never tells a player they pay only if the match makes while holds are off", bad, []);
    ok("  POSITIVE CONTROL: the check finds that sentence in its usual shapes", ["You only pay if the match makes.", "You won't be charged unless the match fills.", "Pay only if the match makes.", "You're only charged once the game has enough players.", "Nothing is charged until the match reaches its minimum."].every(saysPayOnlyIfMakes));
    ok("  and leaves the waitlist's true sentence alone", !saysPayOnlyIfMakes("Pay only if you get a spot.") && !saysPayOnlyIfMakes("Your card is saved and you're only charged if you get a spot.") && !saysPayOnlyIfMakes("The match didn't reach its minimum, so it was canceled."));
    ok("  the playbook does forbid it, in words", /Never say "you\s+only pay if the match makes"/.test(pb));
    ok("  and states the rule: charged when they join", /charged when they join\*\*, whether or not the match has reached its minimum/.test(pb));
    ok("  the card holds answer exists and sits under when_match_makes", /\*\*Card holds \(only when `payment_rule` is `when_match_makes`\)\*\*\n> You weren't charged\./.test(pb));

    // THE REPLY ITSELF IS STOPPED, whatever the model read.
    const say = (reply: string, rule?: string) => guardDraft({ reply, staff_notes: [], category: "booking", flags: [], offers_courtesy_credit: false, match_ids: [] },
      { courtesy_credit_eligible: false, context: rule === undefined ? undefined : { ...buildDraftContext({ ...lateCancel(0), paymentRule: rule as PaymentRule }) } });
    ok("a reply saying so is not shown when the city charges at the join", !say("No worries, you only pay if the match makes.", "at_join").ok);
    ok("  nor when the rule is unknown", !say("No worries, you only pay if the match makes.", "unknown").ok);
    ok("  nor with no context at all", !say("No worries, you only pay if the match makes.").ok);
    ok("  POSITIVE CONTROL: it is shown where card holds are on", say("No worries, you only pay if the match makes.", "when_match_makes").ok);
    ok("  POSITIVE CONTROL: the true answer is shown", say("You're charged when you join. Cancel more than 24 hours out and it comes back as MatchDay credit.", "at_join").ok);

    // THE CITY'S SETTING, read from its upcoming matches.
    const m = (holdRules: boolean, useHolds: boolean) => ({ holdRules, useHolds });
    eq("every upcoming match pays at the join (production today): at_join", paymentRuleOf([m(true, false), m(true, false)]), "at_join");
    eq("every one on card holds: when_match_makes", paymentRuleOf([m(true, true), m(true, true)]), "when_match_makes");
    eq("a city part way through a switch: unknown, so the bot states neither", paymentRuleOf([m(true, true), m(true, false)]), "unknown");
    eq("old-rules matches carry useHolds true and mean nothing (Warsaw today): at_join", paymentRuleOf([m(false, true)]), "at_join");
    eq("no upcoming matches: unknown", paymentRuleOf([]), "unknown");
    eq("the context carries it, for a linked account and for an unlinked chat", [buildDraftContext({ ...lateCancel(0), paymentRule: "at_join" }).payment_rule, buildDraftContext({ ...lateCancel(0), linked: false, paymentRule: "at_join" }).payment_rule, buildDraftContext(lateCancel(0)).payment_rule], ["at_join", "at_join", "unknown"]);

    // THE CANCEL REASON: only one staff recorded, only on a match we cancelled.
    const withReason = (state: string, cancelReason: string | null) => buildDraftContext({ ...lateCancel(0), matches: [{ ...lateCancel(0).matches[0], state, cancelReason }] }).recent_matches[0].cancel_reason;
    eq("a recorded 'players' reason on a match we cancelled reaches the bot in plain words", withReason("club_cancelled", "players"), "not enough players");
    eq("no recorded reason: null, so the reply gives none", withReason("club_cancelled", null), null);
    eq("a reason on a match the PLAYER cancelled is not passed on", withReason("player_cancelled", "players"), null);
    ok("rule 26 lets the bot say the minimum only on that recorded reason", /only\*\*\s+when the recorded reason is "not enough players"/.test(pb) && /With no recorded reason, say the match was\s+canceled and give no reason/.test(pb));
    // AN AUTOMATIC CREDIT IS THE MATCH PRICE (Ryan, 2027-01-01): the rain answer said "what you paid for your spot".
    ok("the rain answer: the match price comes back as MatchDay credit", /the match price comes back to you as MatchDay credit automatically/.test(pb));
    const promised = pb.split("\n").filter((l) => l.startsWith(">") && /what you paid|full amount|everything you paid/i.test(l));
    eq("  no suggested answer promises what they paid or the full amount", promised, []);
    ok("  and the instructions say never to", /Every automatic credit[^.]*is the match price: never say they get back "what you paid"/.test(DRAFT_INSTRUCTIONS));
    ok("  and the plain cancel answer gives no reason", /The match was canceled, so \{match price\} went back/.test(pb) && !/Since we cancelled the match/.test(pb));

    // FACTS MOST LIKELY TO DRIFT. Each number is the backend's constant at ba1a8179 or production's setting.
    const fact = (label: string, rx: RegExp) => ok(`fact: ${label}`, rx.test(pb));
    fact("the cancel call is 60 minutes", /called \*\*60 minutes before kickoff\*\*/);
    fact("a waitlist turn is 5 minutes", /\*\*5 minutes\*\* to tap CLAIM SPOT/);
    fact("first to claim from 70 minutes", /70 minutes before kickoff/);
    fact("the tournament cutoff is 90 minutes", /"Cutoff \{time\}" \(90 minutes before kickoff\)/);
    fact("credit until 24 hours, members 6 hours", /more than 24 hours before kickoff/.test(pb) ? /\*\*6 hours\*\* before kickoff/ : /$^/);
    fact("the season's dates", /starts Monday January 4, 2027 and runs 12 weeks, to Sunday March 28/);
    fact("the Cup needs 8 matches, climbing to 8 in week 9", /\*\*8 matches\*\*[^\n]*\n[^\n]*starts at 1 and climbs by one each week until it reaches 8 in week 9/);
    fact("the Climb's badges", /Green at 6 weeks, Ivory at 9, Gold\s+for all 12/);
    fact("tournament records", /1st is 2 wins, 2nd and 3rd are 1 win and 1 loss, 4th is 1 loss/);
    fact("a draw does not hurt", /A draw does not hurt Win %/);
    fact("the cancel notices", /in the app, by push, by email and by text/);
    fact("free first match needs no code", /only at matches marked Free in the app\*\*/.test(pb) ? /No code is needed/ : /$^/);
    fact("promo and referral codes still exist", /Promo codes and referral codes still exist/);
    ok("gone: the 75 minute call", !/\b75\b/.test(pb));
    ok("gone: 'There is no waitlist yet'", !/no waitlist/i.test(pb));
    ok("gone: the MATCHDAY first match code", !/"matchday" in lowercase|First-match codes|first match code is for brand new accounts/i.test(pb));
    ok("the bot is never told codes don't exist", !/codes (?:no longer|don't|do not) (?:exist|work)\b(?![^.]*Never say)/i.test(pb.replace(/Never say codes don't exist or no longer work\./, "")));
    // WORDING. Each word may appear only in the sentence that bans it.
    const uses = (rx: RegExp) => pb.split("\n").filter((l) => rx.test(l));
    eq("'tax' appears only in the rule that says service fee", uses(/\btax\b/i).filter((l) => !/never "tax"/.test(l)), []);
    eq("'patch' appears only in the rule that says badge", uses(/\bpatch\b/i).filter((l) => !/never "patch"/.test(l)), []);
    eq("'plate' appears only in the rule against it", uses(/\bplate\b/i).filter((l) => !/Never call it a\s*$|^\s*plate\.\*\*/.test(l)), []);
    ok("  POSITIVE CONTROL: those three rules are there", /never "tax"/.test(pb) && /never "patch"/.test(pb) && /Never call it a\s+plate/.test(pb));
    ok("no em dash or en dash in what the bot reads", !/[—–]/.test(pb));
    ok("the membership pause notes keep their exact words", /Hold requested: tell Ryan/.test(pb));
  }
  ok("  the Retool blind spot for staff", /check Retool/.test(pb));

  const m = (body: string, extra: Partial<DraftMsg> = {}) => msg("outbound", body, 1 * H, extra);
  const canned = "To cancel your membership: Profile tab, Membership Details, scroll to the bottom, Cancel Membership, confirm.";
  const picked = selectExamples([
    m("Awesome!"), m("Hey which field did you mean to book?"), m("Hey Jordan, you're all set"),
    m(canned), m(canned), m(canned),
    m("auto", { is_auto_reply: true }), m("tmpl", { template_name: "support_followup" }),
    m("I refunded your card"), m("Sure — done"), m("x".repeat(281)), m("Hi"), m("Awesome!"),
    m(`Mail ${EMAIL} or ${PHONE}`), m("Here you go https://app.veo.co/matches/123 and your code is ATX597FP"),
  ]);
  ok("POSITIVE CONTROL: real short replies are kept", picked.includes("Awesome!") && picked.includes("Hey which field did you mean to book?"));
  eq("a repeated short reply appears once", picked.filter((p) => p === "Awesome!").length, 1);
  ok("canned text with no template_name is dropped", !picked.some((p) => p.includes("Membership Details")));
  ok("auto-replies and templates are dropped", !picked.includes("auto") && !picked.includes("tmpl"));
  ok("a refund reply, a dashed reply, a very long reply and a bare hi are dropped", !picked.some((p) => /refund|—|^x+$|^Hi$/.test(p)));
  ok("another player's name, email, phone, link and code are scrubbed", !/Jordan|example\.com|555|veo\.co|ATX597/.test(picked.join(" ")) && picked.includes("Hey {name}, you're all set"));
  ok("\"Hey which field\" keeps its words (lower case isn't a name)", picked.some((p) => p.startsWith("Hey which")));
  eq("never more than 30", selectExamples(Array.from({ length: 50 }, (_, i) => m(`reply number ${i}`))).length, 30);

  const seen: (string | null)[] = [];
  const fx = fake({ ctx: lateCancel(0), priorCategory: async () => "veo", loadExampleMessages: async (c) => { seen.push(c); return [m("Awesome!"), m("Yes it's on")]; } });
  await runDraft(fx.deps);
  eq("examples come from the thread's last category", seen, ["veo"]);
  // RULE CHANGED 2026-12-10 (Ryan): the examples moved from the player's message into the cached system blocks.
  const fxSys = fx.calls.model[0].system;
  ok("  they reach the request under the agreed heading, as the second cached system block", fxSys.length === 2 && fxSys[1].text.startsWith("EXAMPLES OF HOW THE TEAM WRITES") && fxSys[1].text.includes("- Yes it's on") && !fx.calls.model[0].messages[0].content.includes("EXAMPLES OF"));
  ok("  both system blocks are cached for an hour; the player's message isn't", fxSys.every((b) => b.cache_control.type === "ephemeral" && b.cache_control.ttl === "1h") && typeof fx.calls.model[0].messages[0].content === "string");
  ok("  the playbook block carries nothing about this player", fxSys[0].text.startsWith(DRAFT_INSTRUCTIONS) && !/"account_confirmed"|CONVERSATION \(|Draft the next reply from MatchDay/.test(fxSys.map((b) => b.text).join("\n")) && /"account_confirmed"/.test(fx.calls.model[0].messages[0].content));
  ok("  and are counted in context_keys", fx.calls.inserts[0].context_keys.includes("examples:2"));
  const fy = fake({ loadExampleMessages: async () => { throw new Error("db down"); } });
  ok("an examples read that fails still drafts, with no block", (await runDraft(fy.deps)).status === "ok" && fy.calls.model[0].system.length === 1 && !JSON.stringify(fy.calls.model[0]).includes("EXAMPLES OF HOW THE TEAM WRITES (") && fy.calls.inserts[0].context_keys.includes("examples:0"));

  const at = (id: number, name: string, field: number, title: string, startUtc: string, cancelled = false): CameraRow => ({ field_id: field, field_title: title, name, start_date: startUtc, start_date_utc: startUtc, is_cancelled: cancelled });
  const CN = Date.parse("2026-10-31T12:00:00Z");
  const fields = buildRecordedFields([
    at(1, "Zipp 🎥", 1, "Zipp", "2026-10-20T20:00:00Z"), at(2, "Zipp 🎥", 1, "Zipp", "2026-11-03T20:00:00Z"),
    at(3, "Keswick 🎥", 2, "Keswick", "2026-10-21T20:00:00Z"), at(4, "Keswick", 2, "Keswick", "2026-10-22T20:00:00Z"), at(5, "Keswick", 2, "Keswick", "2026-10-23T20:00:00Z"),
    at(6, "Westlake", 3, "Westlake", "2026-10-24T20:00:00Z"),
    at(7, "Gone 🎥", 4, "Gone", "2026-10-24T20:00:00Z", true),
  ], CN);
  eq("only fields with a live marked match, most recorded first", fields.map((f) => [f.field, f.recorded_matches, f.matches]), [["Zipp", 2, 2], ["Keswick", 1, 3]]);
  eq("  with the last and next recorded match, wall clock as written", [fields[0].last_recorded, fields[0].next_recorded], ["Tue, Oct 20, 8:00 PM", "Tue, Nov 3, 8:00 PM"]);
  ok("a coded field with no marker isn't listed", !fields.some((f) => f.field === "Westlake"));
  const withCam = buildDraftContext({ ...lateCancel(0), recordedFields: fields });
  eq("the list reaches the context", withCam.recorded_fields.length, 2);
  eq("an unconfirmed account's context has none", buildDraftContext({ ...lateCancel(0), recordedFields: fields, ambiguous: true, confirmed: false }).recorded_fields, []);
  ok("the model is told to answer camera questions only from it", /Answer camera questions only from recorded_fields/.test(DRAFT_INSTRUCTIONS));
}

// ── phase 2: confirmed by conversation ───────────────────────────────────────────────────────
console.log("\nCONFIRMED BY CONVERSATION:");
{
  const acct = { firstName: "Jordan", creditsCents: 1624, matches: lateCancel(0).matches.map((x) => ({ ...x, name: "Westlake 8v8 🎥" })), membership: { status: "ACTIVE", since: "2026-06-12T00:00:00Z", renews: "2026-11-01T00:00:00Z", canceledAt: "2026-10-06T03:30:00Z", price: 6650 } };
  const staff = (body: string, extra: Partial<DraftMsg> = {}) => [msg("outbound", body, 2 * H, extra)];
  for (const b of ["Hey Jordan, let me check", "hey jordan!", "Thanks Jordan", "Jordan, can you resend that?", "All set, Jordan!", "I see $16.24 on your account", "That one was $12.00", "You paid $12.99", "Your Westlake 8v8 spot is set", "You cancelled on Oct 5", "You won't be charged on November 1", "Renews 11/1"]) {
    ok(`CONFIRMS: "${b}"`, staffRepliesConfirmAccount(staff(b), acct));
  }
  for (const b of ["Hey Sam, let me check", "Which account is this?", "Credits apply automatically", "That one was $8.00", "Cancel by the 5th", "Jordanna said hi", "We will check with Jordan's team at the field", "You cancelled on Oct 25", "Oct 15"]) {
    ok(`does not confirm: "${b}"`, !staffRepliesConfirmAccount(staff(b), acct));
  }
  ok("an auto-reply never confirms", !staffRepliesConfirmAccount(staff("Hey Jordan!", { is_auto_reply: true }), acct));
  ok("a template never confirms", !staffRepliesConfirmAccount(staff("Hey Jordan!", { template_name: "x" }), acct));
  ok("the player naming themselves doesn't confirm", !staffRepliesConfirmAccount([msg("inbound", "Hey it's Jordan", 2 * H)], acct));
  ok("a credit balance of $0 doesn't match a $0 mention", !staffRepliesConfirmAccount(staff("That's $0.00"), { ...acct, creditsCents: 0 }));

  let reads = 0;
  const amb = { channel: "whatsapp", player_id: 42, match_ambiguous: true, account_confirmed: false };
  const said = (body: string) => fake({ loadThread: async () => amb, countAccounts: async () => 2, msgs: [msg("outbound", body, 3 * H), msg("inbound", "where's my credit?", 1 * H)], loadContext: async () => { reads++; return { ctx: { ...lateCancel(0), ambiguous: true }, keys: ["first_name"] }; } });
  const yes = said("Hey Jordan, let me look");
  const ry = await runDraft(yes.deps);
  ok("staff addressed the linked name: context loads normally", yes.calls.model[0].messages[0].content.includes('"first_name": "Jordan"') && yes.calls.model[0].messages[0].content.includes('"account_confirmed": true'));
  eq("  and the first staff note says why", ry.status === "ok" && ry.draft.staff_notes[0], CONFIRMED_BY_STAFF_NOTE);
  reads = 0;
  const no = said("Hi, how can we help?");
  const rn = await runDraft(no.deps);
  ok("staff said nothing specific: read for the check, but NOTHING reaches the request", reads === 1 && !/Jordan|Westlake/.test(no.calls.model[0].messages[0].content) && no.calls.model[0].messages[0].content.includes('"account_confirmed": false'));
  ok("  and the notes give the usual reason", rn.status === "ok" && rn.draft.staff_notes[0] === "Number is on 2 accounts.");
  reads = 0;
  const none = fake({ loadThread: async () => amb, countAccounts: async () => 2, msgs: [msg("inbound", "where's my credit?", 1 * H)], loadContext: async () => { reads++; return { ctx: lateCancel(0), keys: [] }; } });
  await runDraft(none.deps);
  eq("no staff message at all: the account isn't even read", reads, 0);
  const outside = fake({ loadThread: async () => amb, countAccounts: async () => 2, msgs: [msg("outbound", "Hey Jordan", 3 * H), msg("inbound", "hi there, a question", 1 * H)], loadContext: async () => ({ forbidden: true }) });
  ok("a player outside a confined account's city stays unconfirmed, not an error", (await runDraft(outside.deps)).status === "ok" && outside.calls.model[0].messages[0].content.includes('"account_confirmed": false'));
}

// ── phase 2: discard reasons and staleness ───────────────────────────────────────────────────
console.log("\nDISCARD REASONS AND STALENESS:");
{
  eq("the four chips", DISCARD_CHIPS, ["Too long", "Wrong answer", "Missing info", "Wrong tone"]);
  eq("a chip alone", discardReasonText("Too long", ""), "Too long");
  eq("a chip with a note", discardReasonText("Wrong tone", " too stiff "), "Wrong tone: too stiff");
  eq("a phone number in the note is scrubbed", discardReasonText("Missing info", "call 512-555-0100"), "Missing info: call [phone]");
  eq("a made-up chip stores nothing", discardReasonText("Bad", "x"), null);
  eq("no chip stores nothing (a tab open from before this shipped)", discardReasonText(undefined, undefined), null);
  const d = { id: "d1", thread_id: "t1", outcome: "pending", draft_text: "x" };
  eq("the patch carries the reason", discardPatch(d, { threadId: "t1", userId: "u", nowIso: "n", reason: "Too long" })?.discard_reason, "Too long");
  const strip = (s: string) => s.replace(/\/\/[^\n]*/g, "");
  ok("POSITIVE CONTROL: the stale check still exists, in runDraft", /staleDraftReason\(prior/.test(strip(readFileSync("src/lib/aiDraftRun.ts", "utf8"))));
  const tick = strip(readFileSync("src/lib/aiDraftAutoRun.ts", "utf8"));
  ok("POSITIVE CONTROL: the tick drafts", /runDraft\(\{/.test(tick));
  // ITEMISED (2026-11-08, Ryan): an EXPECTATION change. The tick used to skip any message with a draft at all,
  // so a chat a person only opened was never decided (26 of 150 person-handled requests Oct 31 to Nov 8).
  // Now tickSeesDrafts decides (asserted at runtime in SUPPORT AGENT below); this pins that the tick obeys it
  // and regenerates only past it.
  // RULE CHANGED 2026-12-10 (Ryan): the second run for the same message is the one retry, only with a reason (attempt(first.retry, true)).
  ok("the tick skips unless tickSeesDrafts says draft, and regenerates only then", /const seen = tickSeesDrafts\(/.test(tick) && /if \(seen !== "draft"\) return seen;/.test(tick) && /attempt\(null, \(any\.data \?\? \[\]\)\.length > 0\)/.test(tick) && /if \(!first\.retry\) return first\.status;\s*const second = await attempt\(first\.retry, true\);/.test(tick) && (tick.match(/await attempt\(/g) ?? []).length === 2);
  // REMOVED 2026-11-29 (Ryan): the Suggested Reply card is gone, so its two checks (hold while hidden, "+ use
  // draft") went with it. The refund button that replaced it is checked in the send-path block below.
  ok("the tick's cron is every minute", /"\/api\/crm\/auto-send\/tick",\s*"schedule": "\* \* \* \* \*"/.test(readFileSync("vercel.json", "utf8")));
}

// ── auto-send: the decision ──────────────────────────────────────────────────────────────────
console.log("\nAUTO-SEND DECISION:");
{
  const on: AutoSendConfig = { auto_categories: ["veo", "player_cancel", "guest_pass", "booking"], action_categories: ["player_cancel", "guest_pass"], credit_cap_cents: 1500, hold_minutes: 3, enabled: true, shadow: false };
  const ctx = (over: Partial<DecisionContext> = {}, c: DraftContext = buildDraftContext(lateCancel(0))): DecisionContext => ({ context: c, windowClosed: false, staffOwns: false, guestPass: null, ...over });
  const plain = { reply: "Videos go up within 24 to 48 hours.", category: "veo", flags: [] as string[], action: null };
  const credit = (amount: number) => ({ reply: "We've credited it.", category: "player_cancel", flags: [] as string[], action: { kind: "credit" as const, amount_cents: amount, reason: "late cancel", match_id: 9001 } });
  const d = decideAutoSend;
  eq("POSITIVE: a plain reply in a category that's on → auto_send", d(plain, ctx(), on).decision, "auto_send");
  eq("POSITIVE: a credit of the match price under the cap, no prior courtesy → auto_send_with_action", d(credit(1200), ctx(), on).decision, "auto_send_with_action");
  for (const f of ["escalate", "refund_pushback", "strike_dispute", "under_16", "hold_requested"]) {
    const r = d({ ...plain, flags: [f] }, ctx(), on);
    ok(`HUMAN: flag ${f}`, r.decision === "human" && r.reason === ({ escalate: "Escalate", refund_pushback: "Refund pushback", strike_dispute: STRIKE_DISPUTE_NOTE, under_16: "Under 16", hold_requested: "Hold requested: tell Ryan" } as Record<string, string>)[f]);
  }
  // RULE CHANGED 2026-12-10 (Ryan): an urgent question with a good answer gets the answer; "urgent" no longer stops it.
  eq("SENDS: flag urgent alone", d({ ...plain, flags: ["urgent"] }, ctx(), on).decision, "auto_send");
  ok("POSITIVE CONTROL: the guest_pass and needs_credit flags don't stop it (action drafts carry them)", d({ ...plain, flags: ["guest_pass", "needs_credit"] }, ctx(), on).decision === "auto_send");
  const everything = { ...on, auto_categories: ["complaint", "payment", "account", "other"] };
  for (const c of ["complaint", "payment", "account", "other"]) {
    ok(`HUMAN: category ${c}, even if someone put it on the list`, d({ ...plain, category: c }, ctx(), everything).decision === "human");
  }
  const unconfirmed = buildDraftContext({ ...lateCancel(0), ambiguous: true, confirmed: false });
  ok("HUMAN: unconfirmed account and the reply states a fact", /unconfirmed/.test(d({ ...plain, reply: "You have $16.24 in credit." }, ctx({}, unconfirmed), on).reason));
  // RULE CHANGED 2026-11-29 (Ryan): "your membership" is not an account fact (his policy words say "Your
  // membership renews on the 1st"). "your credits" still is.
  ok("  also: \"your credits\"", d({ ...plain, reply: "Your credits are on your profile." }, ctx({}, unconfirmed), on).decision === "human");
  ok("  but not \"your membership\" in the policy words", d({ ...plain, reply: "Your membership renews on the 1st of each month." }, ctx({}, unconfirmed), on).decision === "auto_send");
  ok("  also: a date", d({ ...plain, reply: "That was on Oct 21." }, ctx({}, unconfirmed), on).decision === "human");
  eq("POSITIVE CONTROL: unconfirmed, asking for the number, states no fact → auto_send", d({ ...plain, reply: "What's the phone number on your MatchDay account? It's in your profile in the app." }, ctx({}, unconfirmed), on).decision, "auto_send");
  ok("HUMAN: the guard failed", /failed a check/.test(d({ ...plain, guardError: "a dash" }, ctx(), on).reason) && d({ ...plain, guardError: "a dash" }, ctx(), on).decision === "human");
  ok("HUMAN: the WhatsApp window is closed", /window/.test(d(plain, ctx({ windowClosed: true }), on).reason));
  // RULE CHANGED 2026-12-10 (Ryan): a person's reply anywhere in this conversation (not just the last 2 hours) keeps the bot out.
  eq("HUMAN: a person has this chat", d(plain, ctx({ staffOwns: true }), on).reason, STAFF_OWNS_REASON);
  ok("HUMAN: empty reply", /no reply/.test(d({ ...plain, reply: "  " }, ctx(), on).reason));
  ok("HUMAN: category not on", /isn't turned on/.test(d({ ...plain, category: "logistics" }, ctx(), on).reason));
  ok("HUMAN: a category the model invented", d({ ...plain, category: "brand_new" }, ctx(), on).decision === "human");
  ok("HUMAN: can send in this category but can't act in it", /Actions aren't/.test(d({ ...credit(1200), category: "veo" }, ctx(), on).reason));

  // The cap, exactly.
  // FIXTURE (2026-12-30): the player paid the price this sets. A credit is never more than what was paid for the spot.
  const m = (price: number) => buildDraftContext({ ...lateCancel(0), matches: [{ ...lateCancel(0).matches[0], price, charged: price }] });
  eq("cap: $15.00 exactly at a $15.00 cap → with action", d(credit(1500), ctx({}, m(1500)), on).decision, "auto_send_with_action");
  const over = d(credit(1501), ctx({}, m(1501)), on);
  ok("cap: $15.01 at a $15.00 cap → human, for that reason", over.decision === "human" && /over the \$15\.00 cap/.test(over.reason));
  ok("the amount must be a match price in context", /isn't a match price/.test(d(credit(800), ctx(), on).reason));

  // NEVER MORE THAN THE PLAYER PAID FOR THAT SPOT (Ryan, 2026-12-30).
  {
    const base = lateCancel(0).matches[0];
    const paid = (over: Partial<typeof base> & { creditUsed?: number | null }) => buildDraftContext({ ...lateCancel(0), matches: [{ ...base, ...over }] });
    eq("creditable: paid the price and the fee → the match price", creditableCents({ price: 1200, charged: 1299, creditUsed: 0 }), 1200);
    eq("creditable: paid half with a promo → what was paid", creditableCents({ price: 1200, charged: 650, creditUsed: 0 }), 650);
    eq("creditable: paid all of it with credits → the match price (credits used count as paid)", creditableCents({ price: 800, charged: 0, creditUsed: 800 }), 800);
    eq("creditable: part credits, part payment → the two added, capped at the price", creditableCents({ price: 1200, charged: 1192, creditUsed: 99 }), 1200);
    eq("creditable: paid $0 and used no credits → 0", creditableCents({ price: 900, charged: 0, creditUsed: 0 }), 0);
    eq("creditable: nothing known about what was paid → null", creditableCents({ price: 1200, charged: null }), null);
    eq("PAID WITH CREDITS: the courtesy credit still goes", d(credit(1200), ctx({}, paid({ charged: 0, creditUsed: 1200 })), on).decision, "auto_send_with_action");
    const zero = d(credit(1200), ctx({}, paid({ charged: 0, creditUsed: 0 })), on);
    ok("PAID $0: no credit, a person, for that reason", zero.decision === "human" && /paid \$0\.00/.test(zero.reason));
    const half = d(credit(1200), ctx({}, paid({ charged: 650, creditUsed: 0 })), on);
    ok("PAID LESS THAN THE PRICE: the full price is refused", half.decision === "human" && /never more than what was paid/.test(half.reason));
    eq("  POSITIVE CONTROL: the amount actually paid goes", d(credit(650), ctx({}, paid({ charged: 650, creditUsed: 0 })), on).decision, "auto_send_with_action");
    const unknown = d(credit(1200), ctx({}, paid({ charged: null })), on);
    ok("NOT KNOWN what was paid: a person", unknown.decision === "human" && /isn't known/.test(unknown.reason));
    // NO AUTOMATIC CREDIT FOR POOR HOSTING: a played match, not cut short, filed under needs_credit.
    const hostOn = { ...on, auto_categories: [...on.auto_categories, "needs_credit"], action_categories: [...on.action_categories, "needs_credit"] };
    const played = buildDraftContext({ ...lateCancel(0), matches: [{ ...base, state: "played", playerCancelledAt: null }] });
    const hosting = d({ ...credit(1200), category: "needs_credit" }, ctx({}, played), hostOn);
    eq("POOR HOSTING on a played match: a person, never automatic", [hosting.decision, hosting.reason], ["human", NOT_AUTO_CREDIT]);
    eq("  POSITIVE CONTROL: the same switches still send a late cancel's courtesy credit", d(credit(1200), ctx(), hostOn).decision, "auto_send_with_action");
    ok("the context shows the model credit_amount beside paid", buildDraftContext(lateCancel(0)).recent_matches[0].credit_amount === "$12.00");
  }
  ok("prior courtesy → human", d(credit(1200), ctx({}, buildDraftContext(lateCancel(0, false, true))), on).decision === "human");
  ok("courtesy history unreadable → human", d(credit(1200), ctx({}, buildDraftContext(lateCancel(0, false, null))), on).decision === "human");
  const club = buildDraftContext({ ...lateCancel(0), matches: [{ ...lateCancel(0).matches[0], state: "club_cancelled" }] });
  ok("a club-cancelled match, already credited → human", /already cancelled/.test(d(credit(1200), ctx({}, club), on).reason));
  // Guest code.
  // ITEMISED (2026-11-08, Ryan): an EXPECTATION change, reversing 2026-11-07. The agent may create a guest
  // code again, but only in guest_pass, only when the guest pass check (src/lib/guestPass) says create,
  // and only with guest_pass on as an action category. The 2026-11-07 cases that pinned "every guest code
  // goes to a person" are replaced by the cases below; the tick's real preflight and write are pinned too.
  const member = buildDraftContext({ ...lateCancel(0, true), membership: { status: "ACTIVE", since: "2026-01-01T00:00:00Z", renews: null, canceledAt: null, price: 6650 } });
  const code = { reply: "Your code is {code}.", category: "guest_pass", flags: ["guest_pass"], action: { kind: "issue_guest_code" as const, amount_cents: null, reason: "asked" } };
  const create = { kind: "create" as const, code: "SATX600FP" };
  eq("POSITIVE: guest_pass, check says create, action category on → auto_send_with_action", d(code, ctx({ guestPass: create }, member), on).decision, "auto_send_with_action");
  ok("HUMAN: guest_pass on but its action off", /Actions aren't turned on for guest_pass/.test(d(code, ctx({ guestPass: create }, member), { ...on, action_categories: ["player_cancel"] }).reason));
  eq("HUMAN: the check didn't run", d(code, ctx({ guestPass: null }, member), on).decision, "human");
  eq("HUMAN: the check says a person, with its reason", d(code, ctx({ guestPass: { kind: "person", reason: "Guest passes: comp." } }, member), on).reason, "Guest passes: comp.");
  eq("HUMAN: a code action when the check says existing", d(code, ctx({ guestPass: { kind: "existing", code: "SATX600FP", usesLeft: 2, endsOn: "Nov 7, 2027" } }, member), on).reason, GUEST_CODE_PERSON_ONLY);
  eq("POSITIVE: existing code, no action → auto_send", d({ ...code, reply: "Your guest code is SATX600FP, 2 uses left.", action: null }, ctx({ guestPass: { kind: "existing", code: "SATX600FP", usesLeft: 2, endsOn: "Nov 7, 2027" } }, member), on).decision, "auto_send");
  eq("HUMAN: a guest code proposed under promo_code", d({ ...code, category: "promo_code" }, ctx({ guestPass: create }, member), { ...on, auto_categories: [...on.auto_categories, "promo_code"], action_categories: ["guest_pass", "promo_code"] }).reason, GUEST_CODE_PERSON_ONLY);
  eq("guest_pass is an action category, promo_code is not", ["guest_pass", "promo_code"].filter((c) => AUTO_ACTION_CATEGORIES.includes(c)), ["guest_pass"]);
  eq("POSITIVE CONTROL: the real action categories are still there", AUTO_ACTION_CATEGORIES.includes("player_cancel"), true);
  eq("a stored row holding promo_code is filtered to the allowed list", decisionConfig({ ...on, action_categories: ["guest_pass", "promo_code", "player_cancel"] }).action_categories, ["guest_pass", "player_cancel"]);
  {
    const tick = readFileSync("src/lib/aiDraftAutoRun.ts", "utf8").replace(/\/\/[^\n]*/g, "");
    ok("THE TICK'S GUEST WRITE re-reads the membership live and re-decides before writing", /async guestPreflight\(playerId\)[\s\S]{0,200}liveGuestMembership\(ENV, playerId\)[\s\S]{0,900}decideGuestPass\(facts\)[\s\S]{0,120}a\.kind === "create"/.test(tick));
    ok("  and writes through createPromoWrite with the Promo Codes body, as the support agent", /async writeGuestCode\(code\)[\s\S]{0,120}createPromoWrite\(\{[\s\S]{0,120}guestCodeApiBody\(code, Date\.now\(\)\)[\s\S]{0,200}email: AUTO_SEND_ACTOR/.test(tick));
    ok("  and calls createPromoWrite in exactly one place", (tick.match(/createPromoWrite\(/g) ?? []).length === 1);
    const btn = readFileSync("src/app/api/crm/threads/[id]/ai-draft/action/route.ts", "utf8");
    ok("POSITIVE CONTROL: the person's button still reaches the promo route", /promoPOST/.test(btn));
  }

  // Shipped state: shadow, lists empty.
  const shipped: AutoSendConfig = { auto_categories: [], action_categories: [], credit_cap_cents: 1500, hold_minutes: 3, enabled: false, shadow: true };
  eq("shipped: not live", isAutoSendLive(shipped), false);
  eq("shadow with empty lists still shows what would happen", d(plain, ctx(), decisionConfig(shipped)).decision, "auto_send");
  eq("  including an action", d(credit(1200), ctx(), decisionConfig(shipped)).decision, "auto_send_with_action");
  ok("  and still sends a complaint to a person", d({ ...plain, category: "complaint" }, ctx(), decisionConfig(shipped)).decision === "human");
  const liveEmpty = { ...shipped, enabled: true, shadow: false };
  eq("LIVE with empty lists does nothing: the widening is shadow only", d(plain, ctx(), decisionConfig(liveEmpty)).decision, "human");
  eq("not live with a list set respects the list", d(plain, ctx(), decisionConfig({ ...shipped, auto_categories: ["booking"] })).decision, "human");
  eq("enabled with shadow on isn't live", isAutoSendLive({ enabled: true, shadow: true }), false);
  eq("shadow off but not enabled isn't live", isAutoSendLive({ enabled: false, shadow: false }), false);

  // The single allowed shape through the send route.
  const T = Date.parse("2026-10-31T12:00:00Z");
  const row = { thread_id: "t1", draft_text: "Hello", decision: "auto_send", hold_status: "sending", hold_until: new Date(T - 1000).toISOString(), outcome: "pending" };
  const arg = { threadId: "t1", body: "Hello", now: T };
  ok("THE ONE ALLOWED SHAPE: sending, hold over, live, decision stored, same text", autoSendAllowed(row, liveEmpty, arg));
  ok("  with an action decision too", autoSendAllowed({ ...row, decision: "auto_send_with_action" }, liveEmpty, arg));
  for (const [n, r, c, a] of [
    ["no draft", null, liveEmpty, arg],
    ["no config", row, null, arg],
    ["shadow on", row, { ...liveEmpty, shadow: true }, arg],
    ["disabled", row, { ...liveEmpty, enabled: false }, arg],
    ["still holding", { ...row, hold_status: "holding" }, liveEmpty, arg],
    ["cancelled", { ...row, hold_status: "cancelled" }, liveEmpty, arg],
    ["hold not over", { ...row, hold_until: new Date(T + 1000).toISOString() }, liveEmpty, arg],
    ["no hold time", { ...row, hold_until: null }, liveEmpty, arg],
    ["decision human", { ...row, decision: "human" }, liveEmpty, arg],
    ["no decision", { ...row, decision: null }, liveEmpty, arg],
    ["another thread", row, liveEmpty, { ...arg, threadId: "t2" }],
    ["different text", row, liveEmpty, { ...arg, body: "Something else" }],
    ["already sent", { ...row, outcome: "sent_unchanged" }, liveEmpty, arg],
  ] as const) {
    ok(`  refused: ${n}`, !autoSendAllowed(r as Parameters<typeof autoSendAllowed>[0], c as AutoSendConfig | null, a));
  }

  // The hold.
  const hold = (over: Partial<HoldRow> = {}): HoldRow => ({ id: "d1", thread_id: "t1", based_on_message_id: "b1", created_at: new Date(T - 3 * 60e3).toISOString(), hold_until: new Date(T - 1000).toISOString(), draft_text: "We've credited $8.00.", decision: "auto_send_with_action", action: { kind: "credit", amount_cents: 800, reason: "x", is_courtesy: true, player_id: 42, balance_cents: 0 }, ...over });
  const pmsg: DraftMsg = { id: "b1", direction: "inbound", body: "can I get a credit", sent_at: new Date(T - 5 * 60e3).toISOString() };
  const mkH = (over: Partial<HoldIO> = {}, msgs: DraftMsg[] = [pmsg]) => {
    const log = { moves: [] as string[], human: [] as string[], applied: 0, sent: [] as string[] };
    const io: HoldIO = {
      now: () => T, config: async () => liveEmpty, thread: async () => ({ channel: "sms", msgs }),
      moveHold: async (_id, from, to) => { log.moves.push(`${from}>${to}`); return true; },
      routeToHuman: async (_id, r) => { log.human.push(r); },
      applyAction: async () => { log.applied++; return { ok: true, status: "landed", text: "We've credited $8.00.", message: "" }; },
      send: async (_d, t) => { log.sent.push(t); return { ok: true }; },
      ...over,
    };
    return { io, log };
  };
  const h1 = mkH();
  eq("a hold that ends: applies, then sends", [await processHold(hold(), h1.io), h1.log.applied, h1.log.sent], ["sent", 1, ["We've credited $8.00."]]);
  eq("  and walks the states", h1.log.moves, ["holding>sending", "sending>sent"]);
  const h2 = mkH({ applyAction: async () => ({ ok: false, httpStatus: 409, status: "failed", error: "nope" }) });
  eq("the action write fails: NOTHING sends", [await processHold(hold(), h2.io), h2.log.sent.length], ["failed", 0]);
  ok("  and it goes to a person with the error", /nope/.test(h2.log.human[0]));
  const h3 = mkH({ send: async () => ({ ok: false, error: "Meta 400" }) });
  eq("the send fails after the credit landed: not retried", [await processHold(hold(), h3.io), h3.log.sent.length], ["failed", 0]);
  ok("  and the note says the action landed", /action landed/.test(h3.log.human[0]));
  const staffMsg: DraftMsg = { id: "s1", direction: "outbound", body: "On it", sent_at: new Date(T - 60e3).toISOString() };
  const h4 = mkH({}, [pmsg, staffMsg]);
  eq("a staff message cancels it: no money, no send", [await processHold(hold(), h4.io), h4.log.applied, h4.log.sent.length], ["cancelled", 0, 0]);
  const h5 = mkH({ config: async () => shipped });
  eq("the kill switch cancels it: no money, no send", [await processHold(hold(), h5.io), h5.log.applied, h5.log.sent.length], ["cancelled", 0, 0]);
  const h6 = mkH({}, [pmsg, { id: "b2", direction: "inbound", body: "actually never mind", sent_at: new Date(T - 60e3).toISOString() }]);
  eq("the player wrote again: cancelled", [await processHold(hold(), h6.io), h6.log.applied], ["cancelled", 0]);
  const h7 = mkH({ moveHold: async () => false });
  eq("another run took it: nothing happens", [await processHold(hold(), h7.io), h7.log.applied, h7.log.sent.length], ["skipped", 0, 0]);
  const autoMsg: DraftMsg = { ...staffMsg, auto_sent_draft_id: "d0" };
  eq("an earlier auto-send isn't a staff message", holdStopReason(hold(), [pmsg, autoMsg], "sms", liveEmpty, T), null);
  ok("an auto-send doesn't confirm an account", !staffRepliesConfirmAccount([{ ...autoMsg, body: "Hey Jordan!" }], { firstName: "Jordan", creditsCents: 0, membership: null, matches: [] }));
  ok("an auto-send isn't an example of how the team writes", selectExamples([{ ...autoMsg, body: "Awesome!" }]).length === 0);
  ok("the transcript labels it", renderTranscript([{ ...autoMsg, body: "Hi" }]).includes("MatchDay (sent automatically)"));
  ok("eligibility counts it as our answer (no draft on top of it)", !draftEligibility([pmsg, autoMsg], "sms", T).ok);

  // The kill switch.
  const sentAt = (i: number) => ({ thread_id: `t${i}`, sent_at: new Date(T - 40 * 60e3).toISOString() });
  const reply = (i: number, body: string, minsAfter = 5) => ({ thread_id: `t${i}`, body, sent_at: new Date(T - 40 * 60e3 + minsAfter * 60e3).toISOString() });
  for (const w of ["that's wrong", "No", "that's not what I asked", "that’s not right", "I want a refund", "can I talk to a human"]) {
    eq(`kill: "${w}" counts`, badAutoSendReplies([sentAt(1)], [reply(1, w)], T), 1);
  }
  for (const w of ["I know, thanks", "thanks!", "note taken", "humane", "wrongful"]) {
    eq(`kill: "${w}" doesn't`, badAutoSendReplies([sentAt(1)], [reply(1, w)], T), 0);
  }
  eq("kill: \"no worries\" counts too, whole words only go so far", badAutoSendReplies([sentAt(1)], [reply(1, "no worries")], T), 1);
  eq("kill: a reply after 30 minutes doesn't count", badAutoSendReplies([sentAt(1)], [reply(1, "wrong", 31)], T), 0);
  eq("kill: a message before the auto-send doesn't count", badAutoSendReplies([sentAt(1)], [reply(1, "wrong", -1)], T), 0);
  eq("kill: another thread's reply doesn't count", badAutoSendReplies([sentAt(1)], [reply(2, "wrong")], T), 0);
  eq("kill: an auto-send over an hour old doesn't count", badAutoSendReplies([{ thread_id: "t1", sent_at: new Date(T - 61 * 60e3).toISOString() }], [{ thread_id: "t1", body: "wrong", sent_at: new Date(T - 60 * 60e3).toISOString() }], T), 0);
  eq("kill: two complaints on one auto-send count once", badAutoSendReplies([sentAt(1)], [reply(1, "wrong"), reply(1, "no")], T), 1);
  eq("kill: the threshold is MORE than 3", KILL_MAX_BAD, 3);
  // 2026-11-02: refund denials auto-send, so "refund" after a MEMBERSHIP auto-send isn't a bad reaction.
  const memSent = (i: number) => ({ ...sentAt(i), category: "membership_billing" });
  eq("kill: \"I want a refund\" after a membership_billing auto-send doesn't count", badAutoSendReplies([memSent(1)], [reply(1, "I want a refund")], T), 0);
  eq("  \"refunded\" either", badAutoSendReplies([memSent(1)], [reply(1, "so I won't be refunded?")], T), 0);
  eq("  but \"that's wrong\" after it still counts", badAutoSendReplies([memSent(1)], [reply(1, "that's wrong")], T), 1);
  eq("\"I want a refund\" after a match_cancelled auto-send still counts", badAutoSendReplies([{ ...sentAt(1), category: "match_cancelled" }], [reply(1, "I want a refund")], T), 1);
  eq("  and after an auto-send whose category couldn't be read", badAutoSendReplies([{ ...sentAt(1), category: null }], [reply(1, "I want a refund")], T), 1);

  // Real-thread regression: a late cancel filed under another category with no courtesy flag.
  const noCourtesy = buildDraftContext(lateCancel(0, false, true));
  const g = guardDraft({ reply: "We've credited $12.00.", reply_without_action: "I'll get that added.", category: "needs_credit", flags: [], staff_notes: [], match_ids: [], offers_courtesy_credit: false, action: { kind: "credit", amount_cents: 1200, reason: "staff agreed", match_id: 9001 } }, { courtesy_credit_eligible: noCourtesy.courtesy_credit_eligible, context: noCourtesy });
  ok("a late cancel under another category, unflagged, fails the guard (seen on a real thread)", !g.ok && /own cancel/.test(g.error));
}

// ── reply length, the 25-day policy, membership auto-replies ─────────────────────────────────
console.log("\nREPLY LENGTH:");
{
  const on: AutoSendConfig = { auto_categories: ["veo"], action_categories: [], credit_cap_cents: 1500, hold_minutes: 3, enabled: true, shadow: false };
  const dctx: DecisionContext = { context: buildDraftContext(lateCancel(0)), windowClosed: false, staffOwns: false, guestPass: null };
  const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
  eq("wordCount counts words", [wordCount(words(40)), wordCount(`  ${words(3)}\n`)], [40, 3]);
  eq("a reply of exactly 40 words can send", decideAutoSend({ reply: words(40), category: "veo", flags: [], action: null }, dctx, on).decision, "auto_send");
  eq("41 words goes to a person, Reply too long", decideAutoSend({ reply: words(41), category: "veo", flags: [], action: null }, dctx, on), { decision: "human", reason: "Reply too long" });
  ok("the instructions aim under 20, with a hard limit of 30 unless there are two facts", /under 20 words/.test(DRAFT_INSTRUCTIONS) && /hard limit is 30 words, unless the reply has to state two facts/.test(DRAFT_INSTRUCTIONS));
}

// RULE CHANGED 2026-11-29 (Ryan): the 1st to the 5th is free, the 6th on is charged once more; no "25-day"
// wording. The two examples gain the cancel_by fields (null once cancelled); "the 5th itself is charged"
// became "the 5th itself is free" because that is the rule now, not to make it pass.
console.log("\nTHE MEMBERSHIP CANCEL RULE:");
{
  const at = (ymdCentral: string) => `${ymdCentral}T17:00:00.000Z`; // midday in Chicago
  eq("EXAMPLE: cancel Oct 2 → no Nov 1 charge, plays through Oct 31", cancelPolicyFor(at("2026-10-02")), { basis: "cancelled_on", charged_again: false, charge_date: null, last_day_to_play: "Oct 31, 2026", cancel_by: null, skips_charge_on: null });
  eq("EXAMPLE: cancel Oct 21 → charged Nov 1, plays through Nov 30", cancelPolicyFor(at("2026-10-21")), { basis: "cancelled_on", charged_again: true, charge_date: "Nov 1, 2026", last_day_to_play: "Nov 30, 2026", cancel_by: null, skips_charge_on: null });
  eq("the 4th is before the 5th", cancelPolicyFor(at("2026-10-04"))?.last_day_to_play, "Oct 31, 2026");
  eq("the 5th itself is free (Ryan 2026-11-29: the 1st to the 5th)", [cancelPolicyFor(at("2026-10-05"))?.charged_again, cancelPolicyFor(at("2026-10-05"))?.last_day_to_play], [false, "Oct 31, 2026"]);
  // NOT CANCELLED YET: the real dates a reply names (Ryan's example: "cancel by Dec 5 to skip the Jan 1 charge").
  const today = (ymd: string) => cancelPolicyFor(null, Date.parse(at(ymd)));
  eq("asked Nov 29: charged Dec 1 either way, cancel by Dec 5 to skip Jan 1", [today("2026-11-29")?.charge_date, today("2026-11-29")?.cancel_by, today("2026-11-29")?.skips_charge_on, today("2026-11-29")?.last_day_to_play], ["Dec 1, 2026", "Dec 5, 2026", "Jan 1, 2027", "Dec 31, 2026"]);
  eq("asked Dec 3: cancel by Dec 5 skips Jan 1, nothing more owed", [today("2026-12-03")?.charged_again, today("2026-12-03")?.cancel_by, today("2026-12-03")?.skips_charge_on], [false, "Dec 5, 2026", "Jan 1, 2027"]);
  eq("asked Dec 6: charged Jan 1, cancel by Jan 5 skips Feb 1", [today("2026-12-06")?.charge_date, today("2026-12-06")?.cancel_by, today("2026-12-06")?.skips_charge_on], ["Jan 1, 2027", "Jan 5, 2027", "Feb 1, 2027"]);
  eq("  and the 6th, 7th and 8th have no grace", [cancelPolicyFor(at("2026-10-06"))?.charged_again, cancelPolicyFor(at("2026-10-08"))?.charged_again], [true, true]);
  eq("December rolls into January", [cancelPolicyFor(at("2026-12-20"))?.charge_date, cancelPolicyFor(at("2026-12-20"))?.last_day_to_play], ["Jan 1, 2027", "Jan 31, 2027"]);
  eq("January rolls into a short February", cancelPolicyFor(at("2027-01-20"))?.last_day_to_play, "Feb 28, 2027");
  eq("the day is the Central day: 03:30 UTC on the 5th is still the 4th", cancelPolicyFor("2026-10-05T03:30:00Z")?.last_day_to_play, "Oct 31, 2026");
  eq("not cancelled yet → what a cancel today would mean", cancelPolicyFor(null, Date.parse(at("2026-10-21")))?.basis, "if_cancelled_today");
  eq("no cancel and no clock → nothing stated", cancelPolicyFor(null), null);
  const memberCtx = (canceledAt: string | null, nowMs?: number) => buildDraftContext({ ...lateCancel(0, true), nowMs, membership: { status: "ACTIVE", since: "2026-01-01T00:00:00Z", renews: "2026-11-01T00:00:00Z", canceledAt, price: 6650 } });
  const c21 = memberCtx(at("2026-10-21")), c2 = memberCtx(at("2026-10-02"));
  eq("the model gets the cancel date, the next charge date and the last day to play", [c21.membership?.cancelled_on, c21.membership?.next_charge, c21.membership?.cancel_policy?.last_day_to_play], ["Oct 21, 2026", "Nov 1, 2026", "Nov 30, 2026"]);
  const reply = (r: string, c: DraftContext, category = "membership_billing") => guardDraft({ reply: r, staff_notes: [], category, flags: [], offers_courtesy_credit: false, match_ids: [] }, { courtesy_credit_eligible: false, context: c });
  ok("EXAMPLE PASSES: Oct 21, plays through Nov 30", reply("One more charge on Nov 1, and you can play through Nov 30.", c21).ok);
  ok("EXAMPLE PASSES: Oct 21, through the end of November", reply("You can play through the end of November.", c21).ok);
  ok("EXAMPLE PASSES: Oct 2, plays through Oct 31", reply("No Nov 1 charge, and you can play through Oct 31.", c2).ok);
  const bad21 = reply("Your Nov 1 charge will go through, and you can keep playing through the end of October.", c21);
  ok("FAILS, the real case: Oct 21 with \"through the end of October\"", !bad21.ok && /Nov 30/.test(bad21.error));
  ok("FAILS: Oct 2 with \"through Nov 30\"", !reply("You can play through November 30.", c2).ok);
  ok("FAILS: the right month and the wrong day", !reply("You can play until Nov 15.", c21).ok);
  ok("FAILS: \"your last day is Oct 31\" on Oct 21", !reply("Your last day to play is Oct 31.", c21).ok);
  ok("a charge date alone isn't a last-play date", reply("Your Nov 1 charge will go through.", c2).ok);
  ok("\"go through, and\" isn't one either", reply("It'll go through, and you're set.", c21).ok);
  ok("only a membership reply is checked", reply("You can play through Oct 31.", c21, "veo").ok);
  ok("the reply without an action is checked too", !guardDraft({ reply: "Done.", reply_without_action: "You can play through October 31.", action: { kind: "credit", amount_cents: 1200, reason: "x" }, staff_notes: [], category: "membership_billing", flags: [], offers_courtesy_credit: false, match_ids: [] }, { courtesy_credit_eligible: false, context: c21 }).ok);
  const noRow = buildDraftContext(lateCancel(0));
  ok("no membership in context: nothing to check against", reply("You can play through Oct 31.", noRow).ok);
  const pb = playbookForModel(readFileSync("docs/support/PLAYBOOK.md", "utf8"));
  // WORDING CHANGED 2026-11-29: rule 8 now reads "cancels **on the 1st to the 5th**". Same examples.
  ok("POSITIVE CONTROL: the playbook has the rule and both examples", /cancels \*\*on the 1st to the 5th\*\*/.test(pb) && /Cancel Oct 2: no Nov 1 charge, plays through Oct 31/.test(pb) && /Cancel Oct 21: charged Nov 1, plays through Nov 30/.test(pb));
  ok("the old 7th-or-8th grace is gone from what the model reads", !/7th or 8th|by the 8th|after the 8th/.test(pb));
  ok("the instructions say to state it from the context, not the month name", /cancel_policy/.test(DRAFT_INSTRUCTIONS) && /Never work them out from a month name/.test(DRAFT_INSTRUCTIONS));
  const f = fake({ now: () => Date.parse(at("2026-10-21")), msgs: [{ id: "x", direction: "inbound", body: "how do I cancel", sent_at: at("2026-10-21") }], ctx: { ...lateCancel(0, true), membership: { status: "ACTIVE", since: null, renews: null, canceledAt: null, price: 6650 } } });
  await runDraft(f.deps);
  ok("through runDraft, the request carries what a cancel today would mean", f.calls.model[0].messages[0].content.includes('"last_day_to_play": "Nov 30, 2026"') && f.calls.model[0].messages[0].content.includes('"basis": "if_cancelled_today"'));
}

console.log("\nMEMBERSHIP AUTO-REPLIES:");
{
  const on: AutoSendConfig = { auto_categories: ["membership_billing"], action_categories: [], credit_cap_cents: 1500, hold_minutes: 3, enabled: true, shadow: false };
  const context = buildDraftContext({ ...lateCancel(0, true), membership: { status: "ACTIVE", since: "2026-01-01T00:00:00Z", renews: null, canceledAt: null, price: 6650 } });
  const reply = "You can cancel in the app: Profile tab, Membership Details, scroll down, Cancel Membership.";
  const decide = (msgs: DraftMsg[], over: Record<string, unknown> = {}, c: DraftContext = context, cfg = on) =>
    decideAutoSend({ reply, category: "membership_billing", flags: [], action: null, ...over }, { context: c, windowClosed: false, staffOwns: false, guestPass: null, msgs }, cfg);
  const inb = (b: string, ago = 1 * H) => msg("inbound", b, ago);
  const out = (b: string, extra: Partial<DraftMsg> = {}) => msg("outbound", b, 3 * H, extra);
  eq("POSITIVE: a member's first how-to-cancel on a confirmed account auto-sends", decide([inb("How do I cancel my membership?")]).decision, "auto_send");
  eq("the category can be turned on to send", AUTO_CATEGORIES.includes("membership_billing"), true);
  eq("it can never be turned on to act", AUTO_ACTION_CATEGORIES.includes("membership_billing"), false);
  eq("not turned on → human", decide([inb("How do I cancel?")], {}, context, { ...on, auto_categories: [] }).decision, "human");
  for (const w of ["dispute", "chargeback", "bank", "lawyer", "BBB", "scam", "fraud"]) {
    const r = decide([inb(`this is about my ${w} and my membership`)]);
    ok(`HUMAN: mentions ${w}`, r.decision === "human" && r.reason === `Mentions ${w.toLowerCase()}`);
  }
  ok("POSITIVE CONTROL: \"banking\" alone isn't \"bank\"", decide([inb("I was banking on playing more, how do I cancel?")]).decision === "auto_send");
  // CHANGED 2026-11-02 (Ryan's refund rule): a FIRST refund ask gets the policy answer on its own; it
  // used to go to a person as "Mentions refund". Asking again after hearing it is "Refund pushback".
  eq("a first refund ask, not eligible, auto-sends the policy answer", decide([inb("can I get a refund for this month?")]).decision, "auto_send");
  ok("only what they've said now counts: an old mention, already answered, doesn't", decide([inb("is this a scam?", 9 * H), out("Nope, we're real!"), inb("ok how do I cancel")]).decision === "auto_send");
  const toldTexts = ["We have a 25-day policy for cancels.", "You'll be charged on Nov 1 and can play through Nov 30.", "Your Nov 1 charge will still go through."];
  for (const t of toldTexts) {
    const r = decide([out(t), inb("but I just cancelled, why?")]);
    ok(`HUMAN: already told "${t}" and they wrote back → Refund pushback`, r.decision === "human" && r.reason === "Refund pushback");
  }
  ok("HUMAN: an auto-send told them, and they wrote back", decide([out(toldTexts[0], { auto_sent_draft_id: "d0" }), inb("that makes no sense")]).reason === "Refund pushback");
  ok("POSITIVE CONTROL: unrelated earlier reply, then a question", decide([out("Your match is at 7."), inb("how do I cancel?")]).decision === "auto_send");
  ok("an out-of-hours auto-reply isn't telling them the policy", decide([out("You'll be charged on Nov 1", { is_auto_reply: true }), inb("how do I cancel?")]).decision === "auto_send");
  const steps = "To cancel your membership: Profile tab, Membership Details, scroll to the bottom, Cancel Membership.";
  ok("HUMAN: can't find it after being given the steps", /after being given the steps/.test(decide([out(steps), inb("I can't find it")]).reason));
  ok("  there's no button", decide([out(steps), inb("there's no button")]).decision === "human");
  eq("POSITIVE CONTROL: can't find it before any steps → gets the steps", decide([inb("I can't find where to cancel")]).decision, "auto_send");
  for (const w of ["it's not letting me cancel", "the cancel isn't working", "it won't let me", "the button doesn't work", "I can't cancel in the app"]) {
    eq(`HUMAN: "${w}"`, decide([inb(w)]).reason, "In-app cancel isn't working");
  }
  ok("HUMAN: unconfirmed account, even with no fact stated", /unconfirmed/.test(decide([inb("how do I cancel")], {}, buildDraftContext({ ...lateCancel(0), ambiguous: true, confirmed: false })).reason));
  eq("HUMAN: flag escalate", decide([inb("how do I cancel")], { flags: ["escalate"] }).reason, "Escalate");
  eq("HUMAN: flag refund_pushback", decide([inb("how do I cancel")], { flags: ["refund_pushback"] }).reason, "Refund pushback");
  ok("HUMAN: a membership reply with an action", /can't carry an action/.test(decide([inb("how do I cancel")], { action: { kind: "credit", amount_cents: 1200, reason: "x" } }).reason));
  ok("HUMAN: no conversation to check, fails closed", decideAutoSend({ reply, category: "membership_billing", flags: [], action: null }, { context, windowClosed: false, staffOwns: false, guestPass: null }, on).decision === "human");
}

// ── 2026-11-02: no stalling, auto-link, the refund rule, cut short, the thread's city ─────────
console.log("\nNO STALLING:");
{
  const on: AutoSendConfig = { auto_categories: ["veo", "booking", "match_cancelled", "logistics", "strike"], action_categories: ["match_cancelled"], credit_cap_cents: 1500, hold_minutes: 3, enabled: true, shadow: false };
  const c = buildDraftContext(lateCancel(0));
  const dc = (msgs?: DraftMsg[], over: Partial<DecisionContext> = {}): DecisionContext => ({ context: c, windowClosed: false, staffOwns: false, guestPass: null, msgs, ...over });
  const plain = { reply: "Videos go up within 24 to 48 hours.", category: "veo", flags: [] as string[], action: null };
  eq("POSITIVE CONTROL: a plain answer still auto-sends", decideAutoSend(plain, dc([msg("inbound", "where's my video", 1 * H)]), on).decision, "auto_send");
  // Every one of these went out on its own between Oct 31 and Nov 2.
  for (const r of [
    "Thanks! Give me a sec to find your account, then I'll check on that video.",
    "Still here, Karam! The team's looking up the account on that number and checking the charge now.",
    "Still on it, Lion! The team's checking whether those two codes were ever applied, and we'll get back to you shortly.",
    "Hey Mohammed, so sorry about the lights last night! Let me check what happened with the match and I'll get it sorted for you.",
    "Hey Jose, the team's still checking on last night's Ann Richards match, and we'll update you as soon as we know.",
    "Hey Po, I'm not seeing tonight's match on your account yet. Which field was it at? The team will check and get back to you.",
    "Thanks Joel, we're still looking into Friday's two matches and will get back to you.",
    "Hang tight, one sec.",
  ]) {
    const d = decideAutoSend({ ...plain, reply: r }, dc(), on);
    ok(`HUMAN, stall: "${r.slice(0, 48)}…"`, d.decision === "human" && /^Holding reply nobody would follow up/.test(d.reason), d.reason);
  }
  for (const r of ["Your match is at 7:00 PM at Ann Richards.", "You can check your credit on the Profile tab.", "We play in the rain, and only cancel for lightning.", "What's the phone number on your MatchDay account?"]) {
    eq(`not a stall: "${r}"`, stallPhrase(r), null);
  }
  ok("the strike holding line is the one exception", decideAutoSend({ reply: "Thanks for letting us know, we'll check with the match manager.", category: "strike", flags: ["strike_dispute"], action: null }, dc(), on).decision !== "human" || !/^Holding reply/.test(decideAutoSend({ reply: "Thanks for letting us know, we'll check with the match manager.", category: "strike", flags: ["strike_dispute"], action: null }, dc(), on).reason));
  const g = guardDraft({ reply: "Let me check with the host and I'll get back to you.", staff_notes: [], category: "logistics", flags: [], offers_courtesy_credit: false, match_ids: [] }, { courtesy_credit_eligible: false });
  ok("a stall is fine in a draft a person sends: the guard lets it through to the card", g.ok);

  // ONE HOLDING LINE PER BURST.
  const held = [msg("inbound", "where's my credit", 3 * H), msg("outbound", "Give me a sec to find your account.", 2.9 * H, { auto_sent_draft_id: "d0" }), msg("inbound", "hello?", 1 * H)];
  eq("we held them and they wrote again → Waiting on a lookup", decideAutoSend(plain, dc(held), on), { decision: "human", reason: WAITING_ON_LOOKUP });
  ok("  also when a person's holding line was the last thing we sent", waitingOnLookup([msg("inbound", "x", 3 * H), msg("outbound", "Let me look into it.", 2 * H, { sent_by_user_id: "u" } as Partial<DraftMsg>), msg("inbound", "does it take this long?", 1 * H)]));
  ok("POSITIVE CONTROL: an answer was the last thing we sent → not waiting", !waitingOnLookup([msg("inbound", "x", 3 * H), msg("outbound", "Your match is at 7.", 2 * H), msg("inbound", "thanks, and Sunday?", 1 * H)]));
  ok("  an out-of-hours auto-reply isn't our last message", !waitingOnLookup([msg("inbound", "x", 3 * H), msg("outbound", "We're back at 9am, we'll get back to you then.", 2 * H, { is_auto_reply: true }), msg("inbound", "ok", 1 * H)]));
  ok("  nothing from the player since → not waiting", !waitingOnLookup([msg("inbound", "x", 3 * H), msg("outbound", "Let me check.", 2 * H)]));
  ok("isHoldingReply reads our messages only", isHoldingReply(msg("outbound", "Let me check.", H)) && !isHoldingReply(msg("inbound", "let me check my calendar", H)));
  // WORDING CHANGED 2026-11-29: the bullet is now "Never promise that anyone will check, confirm, ask, send...".
  ok("the instructions forbid holding lines", /Never promise that anyone will check, confirm, ask, send/.test(DRAFT_INSTRUCTIONS) && !/thank them and say you're checking/.test(DRAFT_INSTRUCTIONS) && !/say the team will (?:check|confirm)/.test(DRAFT_INSTRUCTIONS));
}

console.log("\nAUTO-LINK FROM A TYPED NUMBER:");
{
  const on: AutoSendConfig = { auto_categories: ["veo", "player_cancel"], action_categories: [], credit_cap_cents: 1500, hold_minutes: 3, enabled: true, shadow: false };
  const unlinked = async () => ({ channel: "whatsapp", player_id: null, match_ambiguous: false, account_confirmed: false });
  const answer = JSON.stringify({ reply: "Hey Sam, your video from Saturday is up on the Veo app.", staff_notes: [], category: "veo", flags: [], offers_courtesy_credit: false, match_ids: [], image_unreadable: false, reply_without_action: "", city_guess: "", action: { kind: "none", amount_cents: null, reason: "" } });
  // ONE account: linked, then answered with the account in hand, in the same run.
  let linked = false; const linkCalls: number[] = []; let after: { linkMiss: unknown } | null = null;
  const one = fake({
    modelText: answer, msgs: [msg("outbound", "What's the phone number on your account?", 2 * H), msg("inbound", "512-555-0100", 1 * H)],
    loadThread: async () => (linked ? { channel: "whatsapp", player_id: 7, match_ambiguous: false, account_confirmed: true } : { channel: "whatsapp", player_id: null, match_ambiguous: false, account_confirmed: false }),
    findAccountsByPhone: async () => [{ id: 7, first_name: "Sam" }],
    autoLink: async (id) => { linkCalls.push(id); linked = true; return true; },
    loadContext: async () => ({ ctx: { ...lateCancel(0), firstName: "Sam" }, keys: ["account", "first_name"] }),
    afterDraft: async (d) => { after = d; },
  });
  const r1 = await runDraft(one.deps);
  eq("one account → linked to it (player 7)", linkCalls, [7]);
  ok("  and the same run drafts WITH the account: the request carries it", one.calls.model.length === 1 && one.calls.model[0].messages[0].content.includes('"first_name": "Sam"') && one.calls.model[0].messages[0].content.includes('"account_confirmed": true'));
  ok("  the staff notes say it was auto-linked, first", r1.status === "ok" && r1.draft.staff_notes[0] === AUTO_LINKED_NOTE);
  ok("  no link suggestion left on the card", !("link_suggestion" in r1) || r1.link_suggestion == null);
  ok("  and the decision isn't held back by a link miss", (after as { linkMiss: unknown } | null)?.linkMiss === null);
  // Several accounts, or none: nothing linked, a person.
  for (const [label, accounts, kind] of [["several accounts", [{ id: 7, first_name: "Sam" }, { id: 9, first_name: "Ana" }], "many"], ["no account", [], "none"]] as const) {
    const calls: number[] = []; let miss: unknown = null;
    const f = fake({ loadThread: unlinked, modelText: answer, msgs: [msg("inbound", "512 555 0100", 1 * H)], findAccountsByPhone: async () => [...accounts], autoLink: async (id) => { calls.push(id); return true; }, afterDraft: async (d) => { miss = d.linkMiss; } });
    await runDraft(f.deps);
    eq(`${label} → nothing linked`, calls, []);
    eq(`  the decision gets the miss (${kind})`, (miss as { kind?: string } | null)?.kind, kind);
    const d = decideAutoSend({ reply: "Thanks!", category: "veo", flags: [], action: null }, { context: buildDraftContext({ ...lateCancel(0), linked: false }), windowClosed: false, staffOwns: false, guestPass: null, linkMiss: miss as LinkSuggestion }, on);
    ok(`  → human, saying why`, d.decision === "human" && (kind === "many" ? /on 2 accounts/ : /No account found/).test(d.reason), d.reason);
  }
  // A link that didn't land: drafted as unconfirmed, nothing claimed.
  const failed = fake({ loadThread: unlinked, modelText: answer, msgs: [msg("inbound", "512 555 0100", 1 * H)], findAccountsByPhone: async () => [{ id: 7, first_name: "Sam" }], autoLink: async () => false });
  const rf = await runDraft(failed.deps);
  ok("a link that didn't land drafts as unconfirmed and still suggests Sam", failed.calls.model[0].messages[0].content.includes('"account_confirmed": false') && "link_suggestion" in rf && rf.link_suggestion?.kind === "one");
  // The change log says why.
  const rows: Record<string, unknown>[] = [];
  const store: LogStore = { insert: async (r) => { rows.push(r as unknown as Record<string, unknown>); }, list: async () => [], resolve: async () => {} };
  const state = { player_id: null as number | null, account_confirmed_at: null as string | null, account_confirmed_by_user_id: null as string | null };
  const io: LinkIO = { readThread: async () => ({ ...state }), readTarget: async (id) => ({ id, first_name: "Sam", preferable_city_normalized: "ATX" }), writeThread: async (p) => { Object.assign(state, p); }, supersedePendingDrafts: async () => {}, now: () => "2026-11-02T15:00:00.000Z" };
  const lr = await linkThread({ threadId: "t9", playerId: 7, actor: { appUserId: null, email: "auto-send@clubhouse.system" }, confinedCity: null, reason: AUTO_LINKED_NOTE }, io, store);
  ok("the automatic link lands and logs the reason \"Auto-linked from typed number\"", lr.ok && lr.outcome === "landed" && JSON.stringify(rows[0].changes).includes("Auto-linked from typed number"));
}

console.log("\nMEMBERSHIP REFUND RULE:");
{
  const charge = { at: "2026-11-01T00:00:00.000Z", amountCents: 7199 };
  const base: RefundFacts = { askedAt: "2026-11-05T22:00:00.000Z", charge, matchesSinceCharge: 0, priorRefund: false, policyExplained: false };
  eq("ELIGIBLE: asked on the 5th (Central), nothing played, never refunded, never told", membershipRefundEligibility(base), { eligible: true, amountCents: 7199 });
  eq("NOT on the 6th", membershipRefundEligibility({ ...base, askedAt: "2026-11-06T15:00:00.000Z" }), { eligible: false, reason: "Asked after the 5th." });
  eq("  the day is Central: 04:30 UTC on the 6th is still the 5th", membershipRefundEligibility({ ...base, askedAt: "2026-11-06T04:30:00.000Z" }).eligible, true);
  eq("blocked by a prior refund", membershipRefundEligibility({ ...base, priorRefund: true }), { eligible: false, reason: "Already had a membership refund." });
  eq("blocked when the refund history can't be read", membershipRefundEligibility({ ...base, priorRefund: null }).eligible, false);
  eq("blocked by a prior explanation", membershipRefundEligibility({ ...base, policyExplained: true }), { eligible: false, reason: "We already explained the cancel-by-the-5th rule to them." });
  eq("blocked by a match played since the charge", membershipRefundEligibility({ ...base, matchesSinceCharge: 1 }).eligible, false);
  eq("blocked when matches can't be read", membershipRefundEligibility({ ...base, matchesSinceCharge: null }).eligible, false);
  eq("blocked with no charge", membershipRefundEligibility({ ...base, charge: null }).eligible, false);
  eq("blocked when asked in another month", membershipRefundEligibility({ ...base, askedAt: "2026-12-02T15:00:00.000Z" }).eligible, false);
  // The charge: the 1st of the month asked, for a membership live before it.
  eq("the charge is Nov 1 at the membership price", membershipChargeFor({ since: "2026-06-01T00:00:00Z", price: 7199, status: "ACTIVE" }, "2026-11-03T15:00:00Z"), charge);
  eq("a membership that began this month paid an intro, not a renewal", membershipChargeFor({ since: "2026-11-02T00:00:00Z", price: 7199, status: "ACTIVE" }, "2026-11-03T15:00:00Z"), null);
  eq("matches played since the charge", matchesPlayedSince([{ state: "played", startDateUtc: "2026-11-02T01:00:00Z" }, { state: "played", startDateUtc: "2026-10-30T01:00:00Z" }, { state: "player_cancelled", startDateUtc: "2026-11-03T01:00:00Z" }], charge.at), 1);
  // "Already explained": any earlier outbound, any thread, stating the policy or the cutoff.
  const ob = (body: string, at: string, extra: Record<string, unknown> = {}) => ({ body, sent_at: at, is_auto_reply: false, ...extra });
  ok("explained: \"25-day policy\" last month", policyExplainedBefore([ob("We have a 25-day policy for cancels.", "2026-10-02T15:00:00Z")], base.askedAt));
  ok("explained: \"cancel before the 5th\"", policyExplainedBefore([ob("If you cancel before the 5th you won't be charged.", "2026-10-02T15:00:00Z")], base.askedAt));
  ok("explained: \"on or after the 5th, you're charged\"", policyExplainedBefore([ob("On or after the 5th you're charged once more.", "2026-10-02T15:00:00Z")], base.askedAt));
  ok("NOT explained: our reply to THIS message doesn't count against them", !policyExplainedBefore([ob("We have a 25-day policy.", "2026-11-05T23:00:00Z")], base.askedAt));
  ok("NOT explained: an out-of-hours auto-reply", !policyExplainedBefore([ob("25-day policy", "2026-10-02T15:00:00Z", { is_auto_reply: true })], base.askedAt));
  ok("POSITIVE CONTROL: an unrelated earlier reply isn't an explanation", !policyExplainedBefore([ob("Your match is at 7 on the 5th.", "2026-10-02T15:00:00Z")], base.askedAt));
  eq("the refund's change-log reason prefix", MEMBERSHIP_REFUND_REASON_PREFIX, "Membership refund:");
  ok("a landed refund under that prefix counts", priorMembershipRefundFromLog([{ outcome: "landed", changes: [{ key: "reason", before: "", after: "Membership refund: Nov 1 charge" }] }]));
  ok("  one that didn't land doesn't", !priorMembershipRefundFromLog([{ outcome: "not_applied", changes: [{ key: "reason", before: "", after: "Membership refund: x" }] }]));
  // The decision.
  const on: AutoSendConfig = { auto_categories: ["membership_billing"], action_categories: [], credit_cap_cents: 1500, hold_minutes: 3, enabled: true, shadow: false };
  const mctx = (refund: RefundEligibility | null) => buildDraftContext({ ...lateCancel(0, true), membership: { status: "ACTIVE", since: "2026-06-01T00:00:00Z", renews: "2026-12-01T00:00:00Z", canceledAt: null, price: 7199 }, membershipRefund: refund });
  const ask = [msg("inbound", "I forgot to cancel, can I get a refund for Nov 1?", 1 * H)];
  const dm = (reply: string, refund: RefundEligibility | null) => decideAutoSend({ reply, category: "membership_billing", flags: [], action: null }, { context: mctx(refund), windowClosed: false, staffOwns: false, guestPass: null, msgs: ask }, on);
  // RULE CHANGED 2026-12-10 (Ryan): the eligibility rule is deleted. No eligibility reaches the model or the decision; a membership
  // refund request is escalated by the model as a refund, and a reply that promises one never sends.
  ok("a reply that claims the refund was made never sends", dm("We've refunded your $71.99 charge and ended your membership.", null).decision === "human");
  ok("the context carries no membership_refund", !("membership_refund" in mctx(null)));
  ok("a membership refund request the model escalates is a refund", escalationKind({ needs_person: "refund", flags: [] }, ESCALATE_REASON) === "refund");
  eq("not eligible → the policy answer auto-sends", dm("The Nov 1 charge stands under our 25-day policy. Cancel in the app: Profile tab, Membership Details, Cancel Membership.", { eligible: false, reason: "Asked after the 5th." }).decision, "auto_send");
  ok("not eligible and the reply promises a refund anyway → human", dm("We'll refund that for you.", { eligible: false, reason: "Asked after the 5th." }).decision === "human");
  const pb = playbookForModel(readFileSync("docs/support/PLAYBOOK.md", "utf8"));
  ok("PLAYBOOK rule 22: a person decides, no eligibility", /22\. \*\*Membership charge refunds \(Ryan, 2026-12-10/.test(pb) && /never says whether they qualify/.test(pb) && !/never had this refund before/.test(pb));
  ok("  and the instructions say the same", /MEMBERSHIP REFUNDS \(Ryan, 2026-12-10\)[^\n]*needs_person "refund"[^\n]*never say whether they qualify/.test(DRAFT_INSTRUCTIONS) && !/membership_refund/.test(DRAFT_INSTRUCTIONS));
  // Through runDraft: the facts are read and the answer reaches the request.
  const f = fake({
    now: () => Date.parse("2026-11-03T15:00:00Z"), msgs: [msg("inbound", "can I get a refund", 0)],
    loadThread: async () => ({ channel: "sms", player_id: 42, match_ambiguous: false, account_confirmed: true }),
    loadContext: async () => ({ ctx: { ...lateCancel(0, true), matches: [], membership: { status: "ACTIVE", since: "2026-06-01T00:00:00Z", renews: "2026-12-01T00:00:00Z", canceledAt: null, price: 7199 } }, keys: ["account", "matches"] }),
    priorMembershipRefund: async () => false, loadPlayerOutbound: async () => [],
  });
  f.deps.loadMessages = async () => [{ id: "z1", direction: "inbound", body: "can I get a refund", sent_at: "2026-11-03T14:59:00Z" }];
  await runDraft(f.deps);
  ok("through runDraft: no eligibility reaches the request on Nov 3", !f.calls.model[0].messages[0].content.includes("membership_refund") && f.calls.model[0].messages[0].content.includes('"membership"'));
}

console.log("\nTHE REFUND BUTTON:");
{
  // At the press, Stripe live decides.
  const ch = (over: Partial<LiveCharge> = {}): LiveCharge => ({ id: "ch_nov", status: "succeeded", amount: 7199, amount_refunded: 0, refunded: false, disputed: false, created: Date.parse("2026-11-01T06:00:00Z") / 1000, metadata: {}, ...over });
  eq("POSITIVE: paid, unrefunded, the amount on the draft, no earlier refund → go", liveRefundRefusal(ch(), 7199, [ch()]), null);
  ok("the charge was refunded since the draft (by hand) → no", /already refunded/.test(liveRefundRefusal(ch({ amount_refunded: 7199, refunded: true }), 7199, []) ?? ""));
  ok("AN EARLIER MEMBERSHIP REFUND IN STRIPE, made by hand, blocks it", /already had a membership refund in Stripe/.test(liveRefundRefusal(ch(), 7199, [ch(), ch({ id: "ch_sep", amount_refunded: 7199, refunded: true, created: Date.parse("2026-09-01T17:00:00Z") / 1000 })]) ?? ""));
  eq("  a partial refund counts too", !!liveRefundRefusal(ch(), 7199, [ch({ id: "ch_old", amount_refunded: 500 })]), true);
  eq("POSITIVE CONTROL: a refunded MATCH charge on the customer doesn't block it", liveRefundRefusal(ch(), 7199, [ch(), ch({ id: "ch_m", metadata: { matchId: "20806" }, amount_refunded: 1299, refunded: true })]), null);
  ok("the amount moved since the draft → regenerate", /Regenerate/.test(liveRefundRefusal(ch({ amount: 7242 }), 7199, []) ?? ""));
  ok("a match charge can't be refunded as a membership", /for a match/.test(liveRefundRefusal(ch({ metadata: { matchId: "1" } }), 7199, []) ?? ""));
  ok("disputed → no", /disputed/.test(liveRefundRefusal(ch({ disputed: true }), 7199, []) ?? ""));
  ok("not paid → no", !!liveRefundRefusal(ch({ status: "pending" }), 7199, []));
  ok("not in Stripe → no", !!liveRefundRefusal(null, 7199, []));
  // The press itself.
  const refundAction = { kind: "refund_membership" as const, amount_cents: 7199, reason: "charge on Nov 1, asked by the 5th, nothing played since", is_courtesy: false, player_id: 42, balance_cents: null, charge_id: "ch_nov", membership_id: 9001 };
  const mkR = (over: Partial<ActionIO> = {}) => {
    const log = { order: [] as string[], claimed: false };
    const io: ActionIO = {
      threadId: "t1",
      loadDraft: async () => ({ id: "d9", thread_id: "t1", outcome: "pending", draft_text: "We've refunded your $71.99 charge and ended your membership.", action_status: null, action: refundAction }),
      threadPlayerId: async () => 42, rightsRefusal: async (k) => (log.order.push(`rights:${k}`), null),
      guestPreflight: async () => ({ ok: false, error: "no" }),
      creditPreflight: async () => null,
      refundPreflight: async () => (log.order.push("preflight"), null),
      claim: async () => (log.order.push("claim"), !log.claimed && (log.claimed = true)),
      writeCredit: async () => { log.order.push("credit"); return { status: "landed" }; },
      writeGuestCode: async () => { log.order.push("code"); return { status: "landed" }; },
      writeRefund: async () => { log.order.push("refund"); return { status: "landed", ended: "Membership ended." }; },
      finish: async (st) => { log.order.push(`finish:${st}`); },
      ...over,
    };
    return { io, log };
  };
  const r1 = mkR();
  const res1 = await applyDraftAction(r1.io);
  ok("LANDED: the refund, then the reply text for the composer", res1.ok && res1.text.startsWith("We've refunded") && /Refund of \$71\.99 landed in Stripe\. Membership ended\./.test(res1.ok ? res1.message : ""));
  eq("  in order: rights (EDIT MEMBERSHIPS), the live Stripe check, the claim, the refund", r1.log.order, ["rights:refund_membership", "preflight", "claim", "refund", "finish:landed"]);
  const r2 = mkR({ refundPreflight: async () => "This player already had a membership refund in Stripe (2026-09-01)." });
  const res2 = await applyDraftAction(r2.io);
  ok("Stripe says no at the press → refused, no claim, no refund", !res2.ok && !r2.log.order.includes("claim") && !r2.log.order.includes("refund"));
  const r3 = mkR({ reasonPrefix: "Auto:" });
  const res3 = await applyDraftAction(r3.io);
  ok("A REFUND IS NEVER AUTOMATIC: an Auto: press is refused before anything is read", !res3.ok && r3.log.order.length === 0);
  const r4 = mkR({ rightsRefusal: async () => "You do not hold EDIT MEMBERSHIPS." });
  ok("without EDIT MEMBERSHIPS → refused, nothing moves", !(await applyDraftAction(r4.io)).ok);
  const r5 = mkR({ writeRefund: async () => ({ status: "unknown", error: "No clear answer from Stripe." }) });
  const res5 = await applyDraftAction(r5.io);
  ok("no clear answer from Stripe → UNKNOWN, the composer is left empty", !res5.ok && res5.status === "unknown");
  const r6 = mkR({ writeRefund: async () => ({ status: "landed", ended: "The membership did NOT end (no answer). End it in Player Lookup before sending." }) });
  const res6 = await applyDraftAction(r6.io);
  ok("refund landed but the end didn't → said plainly", res6.ok && /did NOT end/.test(res6.message));
  const r7 = mkR({ loadDraft: async () => ({ id: "d9", thread_id: "t1", outcome: "pending", draft_text: "x", action_status: null, action: { ...refundAction, charge_id: null } }) });
  ok("no charge id → refused, regenerate", !(await applyDraftAction(r7.io)).ok);
  // The draft attaches it from the rule, never from the model.
  const eligibleText = JSON.stringify({ reply: "We've refunded your $71.99 charge and ended your membership.", staff_notes: [], category: "membership_billing", flags: [], offers_courtesy_credit: false, match_ids: [], image_unreadable: false, reply_without_action: "", city_guess: "", action: { kind: "none", amount_cents: null, reason: "" } });
  const mem = { ...lateCancel(0, true), matches: [], membership: { status: "ACTIVE", since: "2026-06-01T00:00:00Z", renews: "2026-12-01T00:00:00Z", canceledAt: null, price: 6650, id: 9001 } };
  const mkF = (charge: MembershipCharge | null, prior = false) => {
    const f = fake({
      now: () => Date.parse("2026-11-03T15:00:00Z"), modelText: eligibleText,
      loadThread: async () => ({ channel: "sms", player_id: 42, match_ambiguous: false, account_confirmed: true }),
      loadContext: async () => ({ ctx: mem, keys: ["account", "matches"] }),
      priorMembershipRefund: async () => prior, loadPlayerOutbound: async () => [], membershipCharge: async () => charge,
    });
    f.deps.loadMessages = async () => [{ id: "z1", direction: "inbound", body: "I forgot to cancel, can I get a refund?", sent_at: "2026-11-03T14:59:00Z" }];
    return f;
  };
  const fe = mkF({ at: "2026-11-01T06:00:00Z", amountCents: 7199, chargeId: "ch_nov" });
  const re = await runDraft(fe.deps);
  // RULE CHANGED 2026-12-10 (Ryan): no draft carries the refund button any more: the rule that attached it is deleted.
  ok("no refund button, even for what the old rule called eligible", re.status === "ok" && re.draft.action === null);
  ok("POSITIVE CONTROL: the same draft still went out of runDraft", re.status === "ok" && re.draft.category === "membership_billing");
  ok("  the membership id never reaches the model", !fe.calls.model[0].messages[0].content.includes("9001"));
  const fp = mkF({ at: "2026-11-01T06:00:00Z", amountCents: 7199, chargeId: "ch_nov" }, true);
  const rp = await runDraft(fp.deps);
  ok("an earlier refund → no button, and nothing about eligibility reaches the model", rp.status === "ok" && rp.draft.action === null && !fp.calls.model[0].messages[0].content.includes("Already had a membership refund."));
  const fn = mkF(null);
  const rn = await runDraft(fn.deps);
  ok("no paid renewal in our Stripe copy → no button, nothing said to the model", rn.status === "ok" && rn.draft.action === null && !fn.calls.model[0].messages[0].content.includes("No paid renewal"));
}

console.log("\nMATCHES CUT SHORT:");
{
  const on: AutoSendConfig = { auto_categories: ["match_cancelled"], action_categories: ["match_cancelled"], credit_cap_cents: 1500, hold_minutes: 3, enabled: true, shadow: false };
  const played = { ...lateCancel(0).matches[0], state: "played", playerCancelledAt: null, matchId: 501 };
  const ctxCut = buildDraftContext({ ...lateCancel(0, false, true), matches: [{ ...played, cutShort: { reason: "lights", minutes_played: 25 } }] });
  const ctxPlain = buildDraftContext({ ...lateCancel(0, false, true), matches: [played] });
  const complaint = [msg("inbound", "the lights went out halfway through tonight, can I get a credit?", 1 * H)];
  const credit = { reply: "Sorry the lights cut it short, we've credited $12.00.", category: "match_cancelled", flags: [] as string[], action: { kind: "credit" as const, amount_cents: 1200, reason: "cut short, lights", match_id: 501 } };
  const dd = (c: DraftContext, draft = credit) => decideAutoSend(draft, { context: c, windowClosed: false, staffOwns: false, guestPass: null, msgs: complaint }, on);
  eq("MARKED cut short → credit the match price on its own, no courtesy rule (this player had one)", dd(ctxCut).decision, "auto_send_with_action");
  eq("UNMARKED + a lights complaint → human, check with the city manager", dd(ctxPlain), { decision: "human", reason: NOT_MARKED_CUT_SHORT });
  eq("  a plain reply too", dd(ctxPlain, { ...credit, action: null as never, reply: "Sorry about the lights." }).reason, NOT_MARKED_CUT_SHORT);
  ok("marked, but over the cap → human", decideAutoSend(credit, { context: ctxCut, windowClosed: false, staffOwns: false, guestPass: null, msgs: complaint }, { ...on, credit_cap_cents: 1000 }).decision === "human");
  eq("the model sees the mark", ctxCut.recent_matches[0].cut_short, { reason: "lights", minutes_played: 25 });
  for (const t of ["the lights went out", "lights were off at 9", "no lights tonight", "game got called for lightning, ended early", "rain stopped the match", "we only played 20 minutes", "the match was cut short"]) ok(`complaint: "${t}"`, complainsCutShort(t));
  for (const t of ["is tonight still on with the rain?", "what time does it start", "lights look great"]) ok(`not a complaint: "${t}"`, !complainsCutShort(t));
  eq("cut-short input: a valid mark", cutShortProblem("weather", 30, null), null);
  ok("cut-short input: other needs a note", !!cutShortProblem("other", 30, "  "));
  ok("cut-short input: minutes must be whole", !!cutShortProblem("lights", 12.5, null) && !!cutShortProblem("lights", -1, null));
}

console.log("\nTHE THREAD'S CITY:");
{
  const known = (c: string) => ["ATX", "HOU", "WAW", "SATX"].includes(c);
  eq("account first", nextThreadCity({ code: null, source: null }, { account: "ATX", field: "HOU", inferred: "WAW" }, known), { code: "ATX", source: "account" });
  eq("then a field they named", nextThreadCity({ code: null, source: null }, { field: "HOU", inferred: "WAW" }, known), { code: "HOU", source: "field" });
  eq("then the model's read", nextThreadCity({ code: null, source: null }, { inferred: "WAW" }, known), { code: "WAW", source: "inferred" });
  eq("an unknown code is ignored", nextThreadCity({ code: null, source: null }, { inferred: "NYC" }, known), null);
  eq("a staff choice is never overwritten", nextThreadCity({ code: "SATX", source: "staff" }, { account: "ATX" }, known), null);
  eq("a lower source doesn't replace a higher one", nextThreadCity({ code: "ATX", source: "account" }, { field: "HOU" }, known), null);
  eq("a link replaces an inferred city", nextThreadCity({ code: "HOU", source: "inferred" }, { account: "ATX" }, known), { code: "ATX", source: "account" });
  eq("no change, no write", nextThreadCity({ code: "ATX", source: "account" }, { account: "ATX" }, known), null);
  const staff = [
    { id: "ryan", is_admin: true, can_access_chats: true, city_identifier: null },
    { id: "ops", is_admin: false, can_access_chats: true, city_identifier: null },
    { id: "waw1", is_admin: false, can_access_chats: true, city_identifier: "WAW" },
    { id: "satx", is_admin: false, can_access_chats: false, city_identifier: "SATX" },
    { id: "bot", is_admin: true, can_access_chats: true, city_identifier: null, is_service_account: true },
  ];
  eq("a Warsaw thread pushes the Warsaw staff first", cityPushRecipients(staff, { assigneeId: null, cityCode: "WAW" }, "first"), ["waw1"]);
  eq("  then admins after 20 minutes", cityPushRecipients(staff, { assigneeId: null, cityCode: "WAW" }, "escalate"), ["ryan"]);
  eq("a city with no chat staff: today's rule, everyone unconfined", cityPushRecipients(staff, { assigneeId: null, cityCode: "SATX" }, "first"), ["ryan", "ops"]);
  eq("  and no second push", cityPushRecipients(staff, { assigneeId: null, cityCode: "SATX" }, "escalate"), []);
  eq("no city yet: unconfined staff only", cityPushRecipients(staff, { assigneeId: null, cityCode: null }, "first"), ["ryan", "ops"]);
  eq("assigned: the assignee, once", [cityPushRecipients(staff, { assigneeId: "ops", cityCode: "WAW" }, "first"), cityPushRecipients(staff, { assigneeId: "ops", cityCode: "WAW" }, "escalate")], [["ops"], []]);
  eq("escalation waits 20 minutes", ESCALATE_AFTER_MS, 20 * 60e3);
}

// ── needs a human, strike holding replies, images ────────────────────────────────────────────
console.log("\nNEEDS A HUMAN SECTION:");
{
  const base: AttentionDraft = { id: "d", thread_id: "t", based_on_message_id: "m", created_at: "2026-10-31T12:00:00Z", outcome: "pending", error: null, decision: "human", decision_reason: "Refund pushback", decision_shadow: false, hold_status: null, hold_note: null, hold_until: null, action_status: null, staff_notes: null, action: null };
  const at = (draft: AttentionDraft | null, awaiting = true, humanRepliedSinceDraft = false) => attentionFor({ awaiting, draft, humanRepliedSinceDraft });
  eq("decision human → the reason", at(base), { section: "human", reason: "Refund pushback", hold_until: null });
  eq("no draft for the latest inbound → No draft yet", at(null)?.reason, "No draft yet");
  eq("drafting failed → the failure text", at({ ...base, outcome: "failed", error: "Claude declined", decision: null })?.reason, "Claude declined");
  eq("drafting failed with a human decision → still the failure text", at({ ...base, outcome: "failed", error: "Bad draft" })?.reason, "Bad draft");
  eq("hold running → AUTO-SENDING", at({ ...base, decision: "auto_send", hold_status: "holding", hold_until: "2026-10-31T12:03:00Z" }), { section: "auto_sending", reason: null, hold_until: "2026-10-31T12:03:00Z" });
  eq("  sending counts too", at({ ...base, decision: "auto_send", hold_status: "sending" })?.section, "auto_sending");
  eq("hold cancelled → human, with why", at({ ...base, decision: "auto_send", hold_status: "cancelled", hold_note: "The player wrote again." })?.reason, "The player wrote again.");
  eq("hold failed → human, with why", at({ ...base, decision: "auto_send", hold_status: "failed", hold_note: "Stopped" })?.reason, "Stopped");
  eq("action failed → human", at({ ...base, decision: "auto_send_with_action", action_status: "not_applied" })?.reason, "The action failed.");
  eq("  action unknown → human", at({ ...base, decision: "auto_send_with_action", action_status: "unknown" })?.section, "human");
  eq("a card draft with no decision → human", at({ ...base, decision: null, decision_reason: null })?.reason, "Draft ready");
  eq("discarded → human", at({ ...base, outcome: "discarded" })?.reason, "Draft discarded");
  eq("shadow's would-send → still human, saying so", at({ ...base, decision: "auto_send", decision_shadow: true })?.reason, "Would auto-send, auto-send is off");
  eq("  with the amount", at({ ...base, decision: "auto_send_with_action", decision_shadow: true, action: { kind: "credit", amount_cents: 800 } })?.reason, "Would credit $8.00, auto-send is off");
  eq("nobody waiting, nothing held → in neither (Answered)", at(base, false), null);
  // A player waiting is never in neither, in every state above.
  const states: (AttentionDraft | null)[] = [null, base, { ...base, decision: null }, { ...base, outcome: "failed" }, { ...base, outcome: "discarded" }, { ...base, outcome: "sent_edited" }, { ...base, hold_status: "sent", decision: "auto_send" }, { ...base, decision: "auto_send" }, { ...base, hold_status: "cancelled" }, { ...base, hold_status: "holding" }];
  ok("A WAITING PLAYER IS NEVER IN NEITHER SECTION, in any draft state", states.every((d) => at(d) !== null));
  const held: AttentionDraft = { ...base, decision: "auto_send", outcome: "sent_unchanged", hold_status: "sent", staff_notes: "[flags: strike_dispute]\n- x" };
  eq("the strike holding reply went out: still human, though we spoke last", at(held, false), { section: "human", reason: STRIKE_DISPUTE_NOTE, hold_until: null });
  eq("  until a person replies", at(held, false, true), null);
  eq("POSITIVE CONTROL: another sent auto-send isn't held", at({ ...held, staff_notes: "- x" }, false), null);
  // A row against a newer message.
  const row = { section: "human" as const, reason: "Refund pushback", hold_until: null, as_of: "A" };
  eq("the row's section is used for the message it was worked out on", rowAttention({ awaiting: true, last_message_at: "A", attention: row })?.reason, "Refund pushback");
  eq("a newer player message → No draft yet until the next load", rowAttention({ awaiting: true, last_message_at: "B", attention: row })?.reason, "No draft yet");
  eq("a newer reply from us → Answered", rowAttention({ awaiting: false, last_message_at: "B", attention: row }), null);
  eq("no attention at all and waiting → human", rowAttention({ awaiting: true, last_message_at: "A" })?.section, "human");
  // Push timing.
  const T0 = Date.parse("2026-10-31T12:00:00Z");
  eq("push: 9m59s isn't due", humanPushDue(T0 - (10 * 60e3 - 1000), T0), false);
  eq("push: 10m is due", humanPushDue(T0 - 10 * 60e3, T0), true);
  eq("push: over 2h isn't (a deploy can't page about yesterday)", humanPushDue(T0 - (2 * 3600e3 + 1000), T0), false);
  eq("push: the marker is per inbound", humanPushPath("m1"), "/crm/human-push/m1");
}

// RULE CHANGED 2026-11-29 (Ryan): a disputed strike ESCALATES. The holding line ("I need to check with the
// match manager... we'll get back to you") promised a check, which the bot no longer does. The old
// "the holding line can send" positive became "the holding line never sends"; the promise negatives stay.
console.log("\nSTRIKE DISPUTES ESCALATE:");
{
  const on: AutoSendConfig = { auto_categories: ["strike", "veo"], action_categories: [], credit_cap_cents: 1500, hold_minutes: 3, enabled: true, shadow: false };
  const ctx: DecisionContext = { context: buildDraftContext(lateCancel(0)), windowClosed: false, staffOwns: false, guestPass: null };
  const hold = "Thanks for letting us know! I need to check with the match manager on that one, and we'll get back to you as soon as we hear.";
  const dispute = (reply: string, over: Record<string, unknown> = {}) => decideAutoSend({ reply, category: "strike", flags: ["strike_dispute"], action: null, ...over }, ctx, on);
  eq("the old holding line never sends now", dispute(hold), { decision: "human", reason: STRIKE_DISPUTE_NOTE });
  const plan = handoffPlan({ reply: hold, category: "strike", flags: ["strike_dispute"], action: null }, dispute(hold), { windowClosed: false, staffOwns: false, agentOff: false });
  eq("  and the handoff is the escalation line", plan?.kind, "escalate");
  for (const b of ["We removed it.", "I'll remove that strike", "Your strike was cleared", "We'll clear it", "We reset your strikes", "It's been taken off", "I'll have it taken off, the match manager agreed", "You have 2 strikes, I'll check with the match manager", "You're at two strikes, checking with the match manager", "1 active strike, let me ask the match manager", "That won't count, I'll ask the match manager"]) {
    const r = dispute(b);
    ok(`NEGATIVE: "${b}" routes to a person`, r.decision === "human" && r.reason.startsWith(STRIKE_DISPUTE_NOTE));
  }
  ok("a strike question with no dispute can send", decideAutoSend({ reply: "Strikes are for members, and 4 of them is a week's suspension.", category: "strike", flags: [], action: null }, ctx, on).decision === "auto_send");
  ok("  but it can't state a count either", decideAutoSend({ reply: "You have 3 strikes.", category: "strike", flags: [], action: null }, ctx, on).decision === "human");
  ok("a strike can never act", decideAutoSend({ reply: "Strikes are for members.", category: "strike", flags: [], action: { kind: "credit", amount_cents: 1200, reason: "x" } }, ctx, { ...on, action_categories: ["strike"] }).decision === "human");
  eq("strike can be turned on to send", AUTO_CATEGORIES.includes("strike"), true);
  eq("strike can't be turned on to act", AUTO_ACTION_CATEGORIES.includes("strike"), false);
  eq("the flag on any other category still stops it", decideAutoSend({ reply: hold, category: "veo", flags: ["strike_dispute"], action: null }, ctx, on).reason, STRIKE_DISPUTE_NOTE);
  const pb = playbookForModel(readFileSync("docs/support/PLAYBOOK.md", "utf8"));
  // RULE CHANGED 2026-11-29: the strike answer is "escalate", not the holding line. Same positive control, new text.
  ok("POSITIVE CONTROL: the playbook has the strike answer", /\*\*What to do:\*\* escalate \(rules 10 and 27\)/.test(pb));
  ok("the playbook no longer carries the strike holding line", !/check with the match manager on that/.test(pb));
  ok("the playbook has the never-played rule: always escalate, never promise the refund", /30\. \*\*A member who never played/.test(pb) && /The bot never\s+does any of it and never promises it/.test(pb) && /escalate \(rule 27\)/.test(pb));
  ok("the playbook has no 25-day wording, the swap rule and both fixed lines", !/25[- ]day/i.test(pb) && /tap View Teams, tap their spot and pick another one/.test(pb) && pb.includes(ESCALATION_LINE) && pb.includes(RENTAL_LINE));
  ok("the playbook's strike answer no longer states a count", !/I see \{n\} strike/.test(pb));
}

const baseOut = (): DraftOutput => ({ reply: "", staff_notes: [], category: "other", flags: [], offers_courtesy_credit: false, match_ids: [], next_step: "answer", bot_question: null });
// ESCALATION, BOT QUESTIONS, NO PROMISES (Ryan, 2026-11-29). Every real line below went out on its own in
// the two weeks to Nov 29, or is the exact reply that started a fix.
console.log("\nESCALATION AND BOT QUESTIONS:");
{
  const on: AutoSendConfig = { auto_categories: ["logistics", "veo", "booking", "match_cancelled", "membership_billing", "guest_pass"], action_categories: [], credit_cap_cents: 1500, hold_minutes: 3, enabled: true, shadow: false };
  const ctx: DecisionContext = { context: buildDraftContext(lateCancel(0)), windowClosed: false, staffOwns: false, guestPass: null };
  const free = { windowClosed: false, staffOwns: false, agentOff: false };
  const d = (reply: string, category: string, over: Record<string, unknown> = {}) => ({ reply, category, flags: [] as string[], action: null, ...over });
  for (const line of [
    "Thanks Sam. Tonight's Lou Fusz match still shows as on in our records, so the team will confirm with the city manager what happened.",
    "Hey Alex, the team will ask the host and the field staff about your wallet from Tuesday night's match.",
    "Since it's not on your account, we'll send you the Veo link here.",
    "Thursday's match is still inside the 24 to 48 hour window, so look for the Veo link in the match chat by tonight.",
    "Guest passes work as a code your friends enter. A teammate will send you yours.",
    "I'm passing this to the team so they can look at restoring your free first match.",
    "Let me take a look at your account.",
    "Let me find your booking.",
    "We'll get back to you soon.",
    "Someone will be in touch.",
  ]) ok(`BLOCKED: "${line.slice(0, 60)}"`, decideAutoSend(d(line, "logistics"), ctx, on).reason.startsWith(STALL_REASON_LEAD));
  ok("POSITIVE CONTROL: a plain answer still sends", decideAutoSend(d("We play in the rain, and only call it for lightning.", "logistics"), ctx, on).decision === "auto_send");
  ok("POSITIVE CONTROL: the escalation line itself isn't a stall", decideAutoSend(d(ESCALATION_LINE, "logistics"), ctx, on).decision === "auto_send");
  eq("the escalation line is exactly Ryan's", ESCALATION_LINE, "Hi, I need to escalate this to someone who can help.");
  // FIELD RENTALS (Ryan, 2026-11-29): all five details in → this exact line, then Needs a person like any escalation.
  eq("the rental line is exactly Ryan's", RENTAL_LINE, "Thanks, that's everything we need for your rental request.");
  ok("the wider filter lets the rental line through", stallPhrase(RENTAL_LINE) === null && decideAutoSend(d(RENTAL_LINE, "field_rental"), ctx, { ...on, auto_categories: [...on.auto_categories, "field_rental"] }).decision === "auto_send");
  ok("POSITIVE CONTROL: the old rental promise is still blocked", stallPhrase("Thanks, that's everything we need. The city team will confirm availability with you.") !== null);
  const rental = d("", "field_rental", { next_step: "escalate", flags: ["team_follow_up"] });
  const rentalPlan = handoffPlan(rental, decideAutoSend(rental, ctx, on), free);
  eq("a rental with every detail escalates with the rental line", rentalPlan?.kind === "escalate" ? rentalPlan.line : rentalPlan?.kind, RENTAL_LINE);
  // RULE CHANGED 2026-12-10 (Ryan): only the five kinds escalate; the line is the night line in closed hours.
  eq("  an escalation of one of the five gets the plain line", (() => { const e = d("", "logistics", { next_step: "escalate", needs_person: "refund" }); const p = handoffPlan(e, decideAutoSend(e, ctx, on), free); return p?.kind === "escalate" ? p.line : p?.kind; })(), ESCALATION_LINE);
  eq("  and the night line in closed hours", (() => { const e = d("", "logistics", { next_step: "escalate", needs_person: "angry" }); const p = handoffPlan(e, decideAutoSend(e, ctx, on), { ...free, night: true }); return p?.kind === "escalate" ? p.line : p?.kind; })(), ESCALATION_LINE_NIGHT);
  eq("  the night line says a person picks it up in the morning", ESCALATION_LINE_NIGHT, "Thanks, this one needs a person on our team. Someone will pick it up in the morning.");
  ok("  and counts as a handoff line", isHandoffLine(ESCALATION_LINE_NIGHT));
  eq("  an escalate with none of the five sends no line: Bot Questions", (() => { const e = d("", "logistics", { next_step: "escalate" }); return handoffPlan(e, decideAutoSend(e, ctx, on), free)?.kind; })(), "bot_question");
  ok("  and after the rental line, a new message from the player sends nothing more", alreadyEscalated([msg("inbound", "Nov 14, LBJ, 6pm, 2 hours, 20 people", 2 * H), msg("outbound", RENTAL_LINE, 1.5 * H, { auto_sent_draft_id: "x" } as Partial<DraftMsg>), msg("inbound", "great!", 1 * H)]));
  ok("the instructions name the rental line", DRAFT_INSTRUCTIONS.includes(RENTAL_LINE));

  // next_step decides before anything else.
  const bq = d("", "other", { next_step: "bot_question", bot_question: { question: "Can a guest use the free first match?", best_guess: "No", checked: "playbook" } });
  eq("a bot_question with no reply doesn't send, and carries the question", decideAutoSend(bq, ctx, on), { decision: "human", reason: `${BOT_QUESTION_LEAD}: Can a guest use the free first match?` });
  // RULE CHANGED 2026-12-10 (Ryan): a bot question still answers: its reply goes through the same checks as any other.
  const bqAns = d("Guests can't use the free first match, it's for the player's own first booking.", "logistics", { next_step: "bot_question", bot_question: { question: "Can a guest use the free first match?", best_guess: "No", checked: "playbook" } });
  eq("a bot_question WITH a reply sends it", decideAutoSend(bqAns, ctx, on).decision, "auto_send");
  eq("  its handoff sends nothing", handoffPlan(bq, decideAutoSend(bq, ctx, on), free)?.kind, "bot_question");
  const esc = d("", "logistics", { next_step: "escalate", needs_person: "strike_removal" });
  eq("escalate never sends the model's reply", decideAutoSend(esc, ctx, on), { decision: "human", reason: ESCALATE_REASON });
  eq("  its handoff is the escalation line", handoffPlan(esc, decideAutoSend(esc, ctx, on), free)?.kind, "escalate");
  ok("  even in a category that always goes to a person (complaint)", handoffPlan(d("", "complaint", { next_step: "escalate", needs_person: "angry" }), decideAutoSend(d("", "complaint", { next_step: "escalate", needs_person: "angry" }), ctx, on), free)?.kind === "escalate");
  for (const k of ["refund", "strike_removal", "membership_change", "account_access", "angry"] as const) ok(`  each of the five escalates: ${k}`, handoffPlan(d("", "other", { next_step: "escalate", needs_person: k }), { decision: "human", reason: ESCALATE_REASON }, free)?.kind === "escalate");
  // RULE CHANGED 2026-12-10 (Ryan): "Membership refund eligible" no longer exists as a reason.
  ok("  the code's own refund rule (pushback) escalates as a refund", escalationKind({ flags: [] }, "Refund pushback") === "refund" && escalationKind({ flags: [] }, "Membership refund eligible: $71.99") === null);
  ok("  a membership mention of a chargeback is angry, a broken in-app cancel is a membership change", escalationKind({ flags: [] }, "Mentions chargeback") === "angry" && escalationKind({ flags: [] }, "In-app cancel isn't working") === "membership_change");
  ok("  POSITIVE CONTROL: a reply that was too long is none of them", escalationKind({ flags: [] }, "Reply too long") === null);
  ok("an answer that sends has no handoff", handoffPlan(d("Yes", "logistics"), decideAutoSend(d("Yes", "logistics"), ctx, on), free) === null);
  // A blocked "we'll check" line: an action category escalates, a fact goes to Ryan.
  const refundStall = d("The team will confirm with the city manager.", "match_cancelled");
  // RULE CHANGED 2026-12-10 (Ryan): a blocked stall is written again (the tick's retry), then goes to Bot Questions; no line.
  eq("a stall about a cancelled match goes to Bot Questions, no line", handoffPlan(refundStall, decideAutoSend(refundStall, ctx, on), free)?.kind, "bot_question");
  const factStall = d("The team will confirm tonight's 9:15 runs that way.", "logistics");
  eq("a stall about a fact becomes a bot question", handoffPlan(factStall, decideAutoSend(factStall, ctx, on), free)?.kind, "bot_question");
  const wallet = d("The team will ask the host about your wallet.", "logistics", { flags: ["team_follow_up"] });
  // RULE CHANGED 2026-12-10 (Ryan): a lost item isn't one of the five: no line.
  eq("a lost item flagged for follow-up goes to Bot Questions, no line", handoffPlan(wallet, decideAutoSend(wallet, ctx, on), free)?.kind, "bot_question");
  // Silent: nothing goes to the player.
  eq("silent when a person has the chat, even for one of the five", handoffPlan(esc, decideAutoSend(esc, ctx, on), { ...free, staffOwns: true })?.kind, "silent");
  eq("silent when the WhatsApp window is closed", handoffPlan(esc, decideAutoSend(esc, ctx, on), { ...free, windowClosed: true })?.kind, "silent");
  // RULE CHANGED 2026-12-10 (Ryan): the escalation line goes out ONLY for the five kinds. Everything else that can't be sent is quiet:
  // to Bot Questions (and a person), or silent when there was nothing to answer.
  const plainEsc = d("", "logistics", { next_step: "escalate" });
  eq("the agent off for the category: silent", handoffPlan(plainEsc, decideAutoSend(plainEsc, ctx, on), { ...free, agentOff: true })?.kind, "silent");
  eq("the draft failed a check: Bot Questions, no line", handoffPlan({ ...plainEsc, guardError: "x" }, decideAutoSend({ ...plainEsc, guardError: "x" }, ctx, on), free)?.kind, "bot_question");
  eq("under 16: silent, a person's call", handoffPlan(d("x", "age", { flags: ["under_16"] }), decideAutoSend(d("x", "age", { flags: ["under_16"] }), ctx, on), free)?.kind, "silent");
  eq("a plain human reason with no flag (the Nov 29 case): Bot Questions, no line", handoffPlan(d("x", "other"), decideAutoSend(d("x", "other"), ctx, on), free)?.kind, "bot_question");
  eq("nothing to answer (spam, an ack): silent", handoffPlan(d("", "other"), decideAutoSend(d("", "other"), ctx, on), free)?.kind, "silent");
  // A PERSON HAS THE CHAT: from a person's reply in this conversation until done or handed back.
  const owned = [msg("inbound", "hi", 50 * H), msg("outbound", "Hey, what's up?", 49 * H, { sent_by_user_id: "u" } as Partial<DraftMsg>), msg("inbound", "any news?", 1 * H)];
  ok("staffOwnsChat: a person replied in this conversation", staffOwnsChat(owned));
  ok("  marked done after that reply: the bot is back", !staffOwnsChat(owned, { doneAt: NOW - 48 * H }));
  ok("  handed back after it: the bot is back", !staffOwnsChat(owned, { handbackAt: NOW - 48 * H }));
  ok("  POSITIVE CONTROL: done BEFORE the reply still leaves the person owning it", staffOwnsChat(owned, { doneAt: NOW - 49.5 * H }));
  ok("  a gap of 3 days starts a new conversation", !staffOwnsChat([msg("outbound", "Done!", 100 * H, { sent_by_user_id: "u" } as Partial<DraftMsg>), msg("inbound", "new question", 1 * H)]));
  ok("  an auto-send or the out-of-hours reply is not a person", !staffOwnsChat([msg("inbound", "hi", 3 * H), msg("outbound", "Hey!", 2 * H, { auto_sent_draft_id: "x", sent_by_user_id: "u" } as Partial<DraftMsg>), msg("outbound", "We're closed", 2 * H, { is_auto_reply: true } as Partial<DraftMsg>), msg("inbound", "?", 1 * H)]));
  // One escalation per wait.
  const escalated = [msg("inbound", "my wallet", 3 * H), msg("outbound", ESCALATION_LINE, 2 * H, { auto_sent_draft_id: "x" } as Partial<DraftMsg>), msg("inbound", "any news??", 1 * H)];
  ok("alreadyEscalated: our last message was the line", alreadyEscalated(escalated));
  ok("POSITIVE CONTROL: a person replied after it → not escalated", !alreadyEscalated([...escalated.slice(0, 2), msg("outbound", "Found it!", 1.5 * H, { sent_by_user_id: "u" } as Partial<DraftMsg>), msg("inbound", "thanks", 1 * H)]));
  const again = decideAutoSend(esc, { ...ctx, msgs: escalated }, on);
  eq("the player writes again after it → a person, nothing sent", [again.reason, handoffPlan(esc, again, free)?.kind], [ALREADY_ESCALATED, "silent"]);
  // The flag that keeps the chat in Needs a person.
  eq("withFlag adds to the flags line", withFlag("[flags: team_follow_up]\n- note", "escalated"), "[flags: team_follow_up, escalated]\n- note");
  eq("withFlag creates one", withFlag("- note", "escalated"), "[flags: escalated]\n- note");
  eq("withFlag doesn't repeat", withFlag("[flags: escalated]", "escalated"), "[flags: escalated]");
  const sentEsc: AttentionDraft = { id: "e", thread_id: "t", based_on_message_id: "m", created_at: iso(H), outcome: "sent_unchanged", error: null, decision: "auto_send", decision_reason: "Escalated: Escalate", decision_shadow: false, hold_status: "sent", hold_note: null, hold_until: null, action_status: null, staff_notes: "[flags: escalated]\n- Lost wallet", action: null };
  eq("an escalation that went out stays in Needs a person, with why", attentionFor({ awaiting: false, draft: sentEsc, humanRepliedSinceDraft: false }), { section: "human", reason: "Escalated: Escalate", hold_until: null });
  eq("  until a person replies", attentionFor({ awaiting: false, draft: sentEsc, humanRepliedSinceDraft: true }), null);

  // No staff moves.
  ok("BLOCKED: the real spot swap reply", guardDraft({ ...baseOut(), reply: "Hey Jordan, no need to cancel, we can switch you! Which match and time do you want to move to?", category: "booking" }, { courtesy_credit_eligible: false }).ok === false);
  for (const line of ["Yes, we can move you if the new match has an open spot!", "I'll move you over to the orange team.", "Next time, message us first and we can move you over."]) ok(`BLOCKED: "${line}"`, movePromise(line) != null);
  ok("POSITIVE CONTROL: the self-serve answer passes", movePromise("You can switch yourself: open the match, tap View Teams, tap your spot and pick another one.") == null && guardDraft({ ...baseOut(), reply: "You can switch yourself: open the match, tap View Teams, tap your spot and pick another one.", category: "booking" }, { courtesy_credit_eligible: false }).ok);

  // No spot counts within 3 hours of kickoff.
  const T = Date.parse("2026-11-24T00:00:00Z");
  const near = guardDraft({ ...baseOut(), reply: "Good news, tonight's 8pm at Keswick Park still has 6 open spots.", category: "booking" }, { courtesy_credit_eligible: false, nearKickoff: true });
  ok("BLOCKED: the real Keswick reply near kickoff", near.ok === false);
  ok("POSITIVE CONTROL: the same reply further out passes", guardDraft({ ...baseOut(), reply: "Good news, tonight's 8pm at Keswick Park still has 6 open spots.", category: "booking" }, { courtesy_credit_eligible: false, nearKickoff: false }).ok);
  ok("the spot pattern reads the shapes players see", ["6 open spots", "a few spots left", "spots available", "still has room", "it's not full"].every(statesSpotCount) && !statesSpotCount("Book More Spots from the Home tab"));
  ok("withholdSpots: 2h59m out yes, 3h01m out no, started no", withholdSpots(T + 179 * 60e3, T) && !withholdSpots(T + 181 * 60e3, T) && !withholdSpots(T - 60e3, T));
  const sched = selectSchedule({ rows: [
    { api_id: 1, field_title: "Keswick Park", start_date: "2026-11-24T01:00:00.000Z", start_date_utc: new Date(T + 2 * H).toISOString(), city_identifier: "ATL", is_cancelled: false, player_count: 12, max_player_count: 18 },
    { api_id: 2, field_title: "Keswick Park", start_date: "2026-11-26T01:00:00.000Z", start_date_utc: new Date(T + 50 * H).toISOString(), city_identifier: "ATL", is_cancelled: false, player_count: 12, max_player_count: 18 },
  ] as ScheduleRow[], texts: ["Keswick today?"], cityCode: "ATL", now: T });
  eq("the schedule withholds the near match's count and keeps the far one", sched.entries.map((e) => [e.open_spots, e.spots ?? null]), [[null, "check the app for live spots"], [6, null]]);
  eq("  and says it is near kickoff", sched.nearKickoff, true);

  // Membership replies name real dates.
  const mctx: DecisionContext = { ...ctx, msgs: [msg("inbound", "how do I avoid the next charge?", 1 * H)] };
  eq("BLOCKED: \"cancel before the 5th\"", decideAutoSend(d("Cancel before the 5th and you won't be charged next month.", "membership_billing"), mctx, on).decision, "human");
  ok("POSITIVE CONTROL: real dates go through that check", !/real dates/.test(decideAutoSend(d("Cancel by Dec 5, 2026 to skip the Jan 1, 2027 charge.", "membership_billing"), mctx, on).reason));
  ok("the instructions carry the self-serve swap and the escalation order", /tap View Teams, tap their spot and pick another one/.test(DRAFT_INSTRUCTIONS) && /"escalate": THE LAST RESORT, only for what a person must do by hand/.test(DRAFT_INSTRUCTIONS) && /never write "the 5th"/.test(DRAFT_INSTRUCTIONS));

  // The schema and the parse.
  ok("the schema requires next_step and bot_question", (DRAFT_OUTPUT_SCHEMA.required as readonly string[]).includes("next_step") && (DRAFT_OUTPUT_SCHEMA.required as readonly string[]).includes("bot_question"));
  const parsed = parseDraftOutput(JSON.stringify({ ...baseOut(), next_step: "bot_question", bot_question: { question: "Call me at 512-555-0100, can guests use it?", best_guess: "no", checked: "x" } }));
  eq("parse keeps next_step, scrubs a phone out of the question", [parsed?.next_step, parsed?.bot_question?.question], ["bot_question", "Call me at [phone], can guests use it?"]);
  eq("an old-shape reply parses as answer with no question", [parseDraftOutput(JSON.stringify(baseOut()))?.next_step, parseDraftOutput(JSON.stringify(baseOut()))?.bot_question], ["answer", null]);

  // THE BUG FOUND ON THE WAY (on main since dcf9f2f): the guest words pattern held literal backspace
  // characters where \b belonged, so "guest" and "pass" never matched.
  ok("guest words match \"guest pass\" and \"my friend\"", GUEST_WORDS_RX.test("how do I get my guest pass") && GUEST_WORDS_RX.test("can my friend come"));
  ok("POSITIVE CONTROL: a match question isn't a guest ask", !GUEST_WORDS_RX.test("is the 8pm still on"));
}

// RYAN'S POLICY WORDS AND {dates} (2026-11-29): one copy for the saved reply and the bot.
console.log("\nMEMBERSHIP POLICY WORDS AND {dates}:");
{
  const at = (ymd: string) => Date.parse(`${ymd}T17:00:00.000Z`);
  eq("Nov 29: charged Dec 1 either way, cancel by Dec 5, plays through Dec 31", datesLine(at("2026-11-29")), "you'll be charged on Dec 1, 2026 either way. Cancel by Dec 5, 2026 and that's your last charge, and you can keep playing through Dec 31, 2026.");
  eq("Dec 3: cancel by Dec 5 and no more charges", datesLine(at("2026-12-03")), "cancel by Dec 5, 2026 and you won't be charged again. You can keep playing through Dec 31, 2026.");
  eq("Dec 5 itself is still free", datesLine(at("2026-12-05")).startsWith("cancel by Dec 5, 2026 and you won't be charged again"), true);
  eq("Dec 6 rolls to the Jan 1 charge", datesLine(at("2026-12-06")).startsWith("you'll be charged on Jan 1, 2027 either way. Cancel by Jan 5, 2027"), true);
  eq("fillSavedReply fills the token", fillSavedReply("For you right now: {dates}", at("2026-12-03")), "For you right now: cancel by Dec 5, 2026 and you won't be charged again. You can keep playing through Dec 31, 2026.");
  eq("POSITIVE CONTROL: text without the token is untouched", fillSavedReply("Cancel by the 5th.", at("2026-12-03")), "Cancel by the 5th.");
  ok("the words and the line carry no dash", !MEMBERSHIP_POLICY_WORDS.some(hasDash) && !hasDash(datesLine(at("2026-11-29"))));
  ok("the words aren't a stall", MEMBERSHIP_POLICY_WORDS.every((w) => stallPhrase(w) === null) && stallPhrase(datesLine(at("2026-11-29"))) === null);
  ok("the instructions carry Ryan's words", MEMBERSHIP_POLICY_WORDS.every((w) => DRAFT_INSTRUCTIONS.includes(w)));
  const on: AutoSendConfig = { auto_categories: ["membership_billing"], action_categories: [], credit_cap_cents: 1500, hold_minutes: 3, enabled: true, shadow: false };
  const mctx: DecisionContext = { context: buildDraftContext(lateCancel(0)), windowClosed: false, staffOwns: false, guestPass: null, msgs: [msg("inbound", "how does cancelling work?", 1 * H)] };
  const full = `${MEMBERSHIP_POLICY_WORDS.join(" ")} For you right now: ${datesLine(at("2026-11-29"))}`;
  const r = decideAutoSend({ reply: full, category: "membership_billing", flags: [], action: null }, mctx, on);
  ok("the full policy with real dates gets past the length and date checks", r.reason !== "Reply too long" && !/real dates/.test(r.reason));
  eq("  the words without the dates line go to a person", decideAutoSend({ reply: MEMBERSHIP_POLICY_WORDS.join(" "), category: "membership_billing", flags: [], action: null }, mctx, on).reason, "A membership reply needs real dates, not \"the 5th\" or \"next month\".");
  eq("  the long allowance is only for the policy words", decideAutoSend({ reply: Array.from({ length: 60 }, (_, i) => `word${i}`).join(" "), category: "membership_billing", flags: [], action: null }, mctx, on).reason, "Reply too long");
  ok("telling the policy with a real date counts as explained before (refund rule)", statesCancelPolicy("Cancel by Dec 5, 2026 and you won't be charged again.") && statesCancelPolicy(MEMBERSHIP_POLICY_WORDS[1]));
  // SOURCE (an HTTP boundary): the list route fills {dates} unless ?raw=1, and only the admin editor asks raw.
  const route = readFileSync("src/app/api/crm/canned-responses/route.ts", "utf8");
  const admin = readFileSync("src/components/CannedResponsesAdminView.tsx", "utf8");
  const picker = readFileSync("src/app/(internal)/match-ops/player-chats/components/TemplatesPicker.tsx", "utf8");
  // CONVERTED 2027-01-02 from a source match on the fill expression, which moved into lib/savedReplies: what a
  // row comes back as is now asserted on the computed value. The route half stays a source check (HTTP boundary).
  const savedRow = { body_text: "Dates: {dates}" }, savedAt = Date.parse("2026-12-03T18:00:00Z");
  const usSaved = savedReplyFor(savedRow, US_STRIPE_ACCOUNT_ID, savedAt).body_text;
  ok("a saved reply's {dates} is filled for a US player", usSaved === fillSavedReply(savedRow.body_text, savedAt) && /Dec 5, 2026/.test(String(usSaved)));
  ok("the list route returns rows untouched only for raw, and every other answer goes through savedReplyFor",
    /get\("raw"\) === "1"\) return Response\.json\(\{ responses: res\.data/.test(route) && /savedReplyFor\(/.test(route));
  ok("the admin editor reads raw", /canned-responses\?raw=1/.test(admin));
  ok("NEGATIVE: the chat picker never reads raw", /\/api\/crm\/canned-responses\?thread=/.test(picker) && !/raw=1/.test(picker));
}

// PART 2 (Ryan, 2026-11-29): handoffs that land. Thanks and ok aren't one; overdue by Central time; Ryan's pushes.
console.log("\nHANDOFFS THAT LAND:");
{
  const at = (iso: string) => Date.parse(iso);
  const iso = (ms: number) => new Date(ms).toISOString();
  // The overdue time, in America/Chicago.
  eq("by day: 10:00 AM CST is overdue at 10:30", iso(overdueAtMs(at("2026-11-30T16:00:00Z"))), "2026-11-30T16:30:00.000Z");
  eq("8:50 PM is still day: overdue 9:20 PM", iso(overdueAtMs(at("2026-12-01T02:50:00Z"))), "2026-12-01T03:20:00.000Z");
  eq("9:05 PM is night: overdue 10 AM the next day", iso(overdueAtMs(at("2026-12-01T03:05:00Z"))), "2026-12-01T16:00:00.000Z");
  eq("1 AM is night: overdue 10 AM the same day", iso(overdueAtMs(at("2026-12-01T07:00:00Z"))), "2026-12-01T16:00:00.000Z");
  eq("8:59 AM is night: overdue 10 AM that day", iso(overdueAtMs(at("2026-12-01T14:59:00Z"))), "2026-12-01T16:00:00.000Z");
  eq("9:00 AM is day: overdue 9:30", iso(overdueAtMs(at("2026-12-01T15:00:00Z"))), "2026-12-01T15:30:00.000Z");
  eq("across the March DST change: Sat 10 PM CST → Sun 10 AM CDT (15:00Z)", iso(overdueAtMs(at("2027-03-14T04:00:00Z"))), "2027-03-14T15:00:00.000Z");
  eq("summer: 10 PM CDT → 10 AM CDT (15:00Z)", iso(overdueAtMs(at("2026-07-02T03:00:00Z"))), "2026-07-02T15:00:00.000Z");
  // Thanks and ok aren't a handoff. Every positive is a real message from the two weeks to Nov 29.
  for (const t of ["Okay thanks", "Gotcha thanks", "Oh damn ok", "Thanks", "Ok thanks", "okay, thank you", "Sounds good thanks for your understanding as well", "👌🏼", "👍", "No worries, thanks", "Thank you! I appreciate it", "Liked “MatchDay SC: Welcome! Play unlimited matches”", "Reacted 👍 to your message"])
    ok(`ACK: "${t.slice(0, 50)}"`, isAckText(t, null));
  for (const t of ["yes", "no", "512-555-0100", "+15125550100", "ok 8pm", "Is the 8pm still on?", "do you know", "I left my wallet at the field", "thanks, and Sunday?", "can you refund me thanks", "Nooo😭 why"])
    ok(`NOT AN ACK: "${t}"`, !isAckText(t, null));
  ok("an image or a voice note is never an ack; a reaction always is", !isAckText("", "image") && !isAckText("", "audio") && isAckText(null, "reaction"));
  ok("ackOnly: every pending message has to be one", ackOnly([{ body: "ok", media_kind: null }, { body: "thanks", media_kind: null }]) && !ackOnly([{ body: "my wallet?", media_kind: null }, { body: "thanks", media_kind: null }]) && !ackOnly([]));
  const noneRow = { awaiting: true, last_message_at: "A", attention: { section: "none" as const, reason: "x", hold_until: null, as_of: "A" } };
  eq("a nothing-owed row is in no section on the client", rowAttention(noneRow), null);
  eq("  POSITIVE CONTROL: a human row stays human", rowAttention({ ...noneRow, attention: { ...noneRow.attention, section: "human" as const } })?.section, "human");
  eq("the bot doesn't draft a reply to only thanks", draftEligibility([msg("outbound", "Your match is at 7.", 2 * H), msg("inbound", "Okay thanks", 1 * H)], "whatsapp", NOW), { ok: false, reason: "greeting" });
  ok("  POSITIVE CONTROL: a real question still gets a draft", draftEligibility([msg("outbound", "Your match is at 7.", 2 * H), msg("inbound", "and Sunday?", 1 * H)], "whatsapp", NOW).ok);
  // Ryan's pushes.
  const staff = [{ id: "r", email: "RMancuso@playmatchday.com" }, { id: "n", email: "n@x.com" }, { id: "svc", email: "rmancuso@playmatchday.com", is_service_account: true }];
  eq("withRyan adds Ryan once, by email, never a service account", withRyan(["n", "r"], staff), ["n", "r"]);
  eq("  and to an empty list", withRyan([], staff), ["r"]);
  const due = at("2026-11-30T16:30:00Z");
  eq("overdueStep: before → null, at → 0, +1h59 → 0, +2h → 1, +6h → 3", [overdueStep(due, due - 1), overdueStep(due, due), overdueStep(due, due + 119 * 60e3), overdueStep(due, due + 2 * H), overdueStep(due, due + 6 * H)], [null, 0, 0, 1, 3]);
  eq("each step has its own marker", [overduePath("m1", 0), overduePath("m1", 1)], ["/crm/human-push/m1/overdue/0", "/crm/human-push/m1/overdue/1"]);
  eq("the overdue push reads like the frame", overduePushText({ first_name: "Marco", last_name: "Ruiz", preferable_city_normalized: "Houston" }, "+15125550187", "Lost wallet at ATH Pearland", 42 * 60e3),
    { title: "Overdue · Marco Ruiz, Houston", body: "Lost wallet at ATH Pearland. Waiting 42 min for a person." });
  eq("waitedText", [waitedText(42 * 60e3), waitedText(190 * 60e3), waitedText(3 * 86400e3)], ["42 min", "3h 10m", "3 days"]);
  // What the chat shows.
  const human = { section: "human" as const, reason: "Escalate", staff_note: "Lost wallet: check with the host.", escalated: true };
  eq("staff line on an escalation", staffOnlyLine(human), "Staff only: Escalated because it needs a person (Lost wallet: check with the host). The bot did not promise anything.");
  eq("staff line carries the useful note", staffOnlyLine({ ...human, escalated: false, staff_note: "No account found for this number." }), "Staff only: No account found for this number.");
  eq("staff line on a bot question", staffOnlyLine({ ...human, escalated: false, reason: "Bot question: Can a guest use the free first match?" }), "Staff only: Bot question: Can a guest use the free first match? Nothing was sent to the player.");
  eq("NEGATIVE: no line when nothing is owed", staffOnlyLine({ ...human, section: "none" }), null);
  const banner = { section: "human" as const, wait_started_at: "2026-11-30T15:12:00Z", overdue_at: "2026-11-30T15:42:00Z", pushes: [{ at: "2026-11-30T15:14:00Z", to_you: true, others: 2 }, { at: "2026-11-30T15:44:00Z", to_you: true, others: 1 }] };
  eq("the banner at 42 minutes", overdueBanner(banner, at("2026-11-30T15:54:00Z")), { waiting: "Needs a person · waiting 42 min", detail: "Overdue after 30 min · you and 2 others were pushed at 9:14 and 9:44" });
  eq("POSITIVE CONTROL: no banner before it's overdue", overdueBanner(banner, at("2026-11-30T15:40:00Z")), null);
  eq("a night wait says when", overdueBanner({ ...banner, wait_started_at: "2026-11-30T07:00:00Z", overdue_at: "2026-11-30T16:00:00Z", pushes: [] }, at("2026-11-30T16:05:00Z"))?.detail, "Overdue at 10:00 AM · nobody was pushed");
  eq("Mark done warns on a chat still owed", markDoneWarning(banner, []), "This player never got a reply from a person. Mark done anyway?");
  eq("  not once a person replied on screen", markDoneWarning(banner, [{ direction: "outbound", sent_at: "2026-11-30T15:50:00Z", sent_by_user_id: "u" }]), null);
  ok("  an auto-send or the escalation line isn't a person's reply", markDoneWarning(banner, [{ direction: "outbound", sent_at: "2026-11-30T15:50:00Z", sent_by_user_id: null }]) !== null);
  eq("  no warning when nothing is owed", markDoneWarning({ section: "none", wait_started_at: null }, []), null);
}

const iso30 = (ms: number) => new Date(ms).toISOString();
// PART 3 (Ryan, 2026-11-29): bot questions, answered in the chat, saved into what the bot knows.
console.log("\nBOT QUESTIONS:");
{
  const at = (iso: string) => Date.parse(iso);
  // RULE CHANGED 2026-12-10 (Ryan): the bot has already answered, so the banner asks for a check.
  eq("the chat banner", questionBanner("Can a guest use the free first match?"), "The bot answered with its best guess and wants this checked: Can a guest use the free first match? Reply below if it needs correcting. Tick Save so the bot knows next time.");
  eq("  a question without a question mark gets a stop", questionBanner("Parking at Lou Fusz after 8pm"), "The bot answered with its best guess and wants this checked: Parking at Lou Fusz after 8pm. Reply below if it needs correcting. Tick Save so the bot knows next time.");
  eq("the tick box label", SAVE_TICK_LABEL, "Save as the bot's answer");
  eq("escalates by the overdue rule: by day 30 min", iso30(escalateAtMs(at("2026-11-30T16:00:00Z"))), "2026-11-30T16:30:00.000Z");
  eq("  at night, 10 AM", iso30(escalateAtMs(at("2026-12-01T05:00:00Z"))), "2026-12-01T16:00:00.000Z");
  const open = { status: "open" as const, escalate_at: "2026-11-30T16:30:00Z" };
  // RULE CHANGED 2026-12-10 (Ryan): no countdown: questions don't escalate on a timer. An old escalated row still says so.
  eq("escalatesText", [escalatesText(open, at("2026-11-30T16:12:00Z")), escalatesText(open, at("2026-11-30T16:31:00Z")), escalatesText({ ...open, status: "escalated" }, 0)],
    ["", "", "Escalated"]);
  eq("answeredLabel", [answeredLabel({ status: "answered", saved_answer_id: "a" }), answeredLabel({ status: "answered", saved_answer_id: null }), answeredLabel({ status: "escalated", saved_answer_id: null })], ["Saved", "Sent, not saved", "Escalated, not answered"]);

  // THE ANSWER BOX ON THE BOT QUESTIONS PAGE (Ryan, 2026-12-30; Figma 23785:45).
  {
    // ANSWERING NEVER MESSAGES A PLAYER UNLESS THE BOX IS TICKED: send is true only for the literal true.
    const plan = (b: unknown) => resolveRequest(b);
    const sends = (b: Record<string, unknown>) => { const r = plan({ action: "answer", text: "We email receipts on request.", ...b }); return "error" in r || r.action !== "answer" ? "refused" : r.send; };
    eq("no send key: no player is messaged", sends({}), false);
    for (const v of ["true", 1, "yes", {}, [], null, false]) eq(`  send_to_player ${JSON.stringify(v)}: no player is messaged`, sends({ send_to_player: v }), false);
    eq("  POSITIVE CONTROL: send_to_player true does send", sends({ send_to_player: true }), true);
    eq("Remember for next time is on by default", (plan({ action: "answer", text: "x" }) as { remember?: boolean }).remember, true);
    eq("  and off only when it is unticked", (plan({ action: "answer", text: "x", remember: false }) as { remember?: boolean }).remember, false);
    eq("the answer is trimmed", (plan({ action: "answer", text: "  hello  " }) as { text?: string }).text, "hello");
    ok("an empty answer is refused", "error" in plan({ action: "answer", text: "   " }));
    ok("an answer over 2,000 characters is refused", "error" in plan({ action: "answer", text: "a".repeat(2001) }));
    eq("Not needed carries no text, no save and no send", plan({ action: "not_needed", text: "ignored", send_to_player: true, remember: true }), { action: "not_needed" });
    ok("an unknown action is refused", "error" in plan({ action: "delete" }) && "error" in plan(null) && "error" in plan("answer"));
    eq("a conflict is saved over only with confirm true", [(plan({ action: "answer", text: "x" }) as { confirm?: boolean }).confirm, (plan({ action: "answer", text: "x", confirm: "true" }) as { confirm?: boolean }).confirm, (plan({ action: "answer", text: "x", confirm: true }) as { confirm?: boolean }).confirm], [false, false, true]);

    // "Also send to the player" and WhatsApp's 24 hour window.
    eq("the window is open: the box can be ticked, no note", sendOption([{ can_send: true }]), { enabled: true, note: null });
    eq("the window is closed: the box is disabled and says why", sendOption([{ can_send: false }]), { enabled: false, note: "WhatsApp's 24 hour window is closed, so this can't be sent." });
    eq("a group with every window closed: disabled", sendOption([{ can_send: false }, { can_send: false }]).enabled, false);
    eq("a group with one closed: it says how many it can reach", sendOption([{ can_send: true }, { can_send: true }, { can_send: false }]), { enabled: true, note: "It can go to 2 of 3 players. WhatsApp's 24 hour window is closed for the other." });
    eq("the labels", [REMEMBER_LABEL, SEND_LABEL], ["Remember for next time", "Also send to the player"]);
    eq("a group's row says how many asked; one player's says nothing (their name shows)", [askedByText(3), askedByText(1)], ["Asked by 3 players", ""]);

    // GROUPS: only what the model said is the same is joined. Unsure is null, and null is never merged.
    const rows = [
      { id: "a", group_id: null, created_at: "2026-12-11T00:00:00Z" }, { id: "b", group_id: null, created_at: "2026-12-29T00:00:00Z" },
      { id: "c", group_id: null, created_at: "2026-12-30T00:00:00Z" }, { id: "d", group_id: null, created_at: "2026-12-30T01:00:00Z" },
    ];
    eq("unsure about every one: nothing is merged", [...applySameAs(rows, [{ id: "b", same_as_id: null }, { id: "c", same_as_id: null }])], []);
    eq("POSITIVE CONTROL: two said to be the same share the older one's id", [...applySameAs(rows, [{ id: "b", same_as_id: "a" }])].sort(), [["a", "a"], ["b", "a"]]);
    eq("a chain of three is one group", [...applySameAs(rows, [{ id: "b", same_as_id: "a" }, { id: "c", same_as_id: "b" }])].map(([id]) => id).sort(), ["a", "b", "c"]);
    eq("  and the fourth is left alone", applySameAs(rows, [{ id: "b", same_as_id: "a" }, { id: "c", same_as_id: "b" }]).has("d"), false);
    eq("a question pointed at itself, or at one that isn't there, joins nothing", [...applySameAs(rows, [{ id: "b", same_as_id: "b" }, { id: "c", same_as_id: "zzz" }])], []);
    const grouped = [{ id: "a", group_id: "a", created_at: "2026-12-11T00:00:00Z" }, { id: "b", group_id: "a", created_at: "2026-12-29T00:00:00Z" }, { id: "c", group_id: null, created_at: "2026-12-30T00:00:00Z" }];
    eq("a new question joining an existing group takes that group's id, and the group keeps its own", [...applySameAs(grouped, [{ id: "c", same_as_id: "b" }])], [["c", "a"]]);

    // Closed without a reply in the chat, and the expired list.
    eq("the new closed labels", [answeredLabel({ status: "not_needed", saved_answer_id: null }), answeredLabel({ status: "expired", saved_answer_id: null }), answeredLabel({ status: "answered", saved_answer_id: null, sent_message_id: null }), answeredLabel({ status: "answered", saved_answer_id: null, sent_message_id: "m" })], ["Not needed", "Expired", "Answered, not saved", "Sent, not saved"]);
    eq("a question from before this shipped never expires (the 23 stay open)", [canExpire("2026-12-30T00:48:15.548Z"), canExpire("2026-11-30T23:19:13Z")], [false, false]);
    eq("  POSITIVE CONTROL: one asked after it can", canExpire("2027-01-02T00:00:00.000Z"), true);
    const resolve = readFileSync("src/app/api/crm/bot-questions/[id]/resolve/route.ts", "utf8");
    // A source check, because the send sits behind an HTTP boundary: the ONLY call to the send route in the
    // resolve route is inside the block that plan.send opens, and nothing sends before the conflict check returns.
    ok("the resolve route sends only inside if (plan.send)", resolve.split("sendPOST(").length === 2 && resolve.indexOf("if (plan.send) {") > 0 && resolve.indexOf("if (plan.send) {") < resolve.indexOf("sendPOST(") && resolve.indexOf("savedConflicts(") < resolve.indexOf("sendPOST("));
    ok("  and Not needed returns before any save or send", resolve.indexOf('plan.action === "not_needed"') < resolve.indexOf("crm_bot_answers") && resolve.indexOf('return Response.json({ ok: true, closed });') < resolve.indexOf("sendPOST("));
  }
  eq("what's saved: the greeting name is cut, no dashes, no phone", answerToSave("Hey Dana, guests don't get the free first match — call 512-555-0100 if stuck."), "Guests don't get the free first match, call [phone] if stuck.");
  ok("POSITIVE CONTROL: an answer with no greeting is kept as written", answerToSave("Guests don't get the free first match.") === "Guests don't get the free first match.");
  const many = Array.from({ length: 120 }, (_, i) => ({ question: `q${i}`, answer: "a".repeat(100) }));
  eq("saved answers for the bot stop at the limit", savedAnswersForModel(many).length, SAVED_LIMIT);
  ok("  and at the character budget", savedAnswersForModel(Array.from({ length: 20 }, () => ({ question: "q", answer: "a".repeat(2000) }))).length === 7);
  const now = at("2026-11-29T18:00:00Z");
  const w = weekStrip({ nowMs: now,
    autoSent: [{ sent_at: "2026-11-29T10:00:00Z", isHandoffLine: false }, { sent_at: "2026-11-28T10:00:00Z", isHandoffLine: true }, { sent_at: "2026-11-20T10:00:00Z", isHandoffLine: true }, { sent_at: "2026-11-19T10:00:00Z", isHandoffLine: true }],
    questions: [{ created_at: "2026-11-27T10:00:00Z" }, { created_at: "2026-11-15T10:00:00Z" }] });
  eq("the weekly strip counts this 7 days against the 7 before", w, { now: { answeredByBot: 1, askedYou: 1, escalated: 1 }, last: { answeredByBot: 0, askedYou: 0, escalated: 2 } });
  eq("  and the trend line", escalationTrend(w), "Escalations ▼ from 2 last week");
  // What the bot reads.
  const ctxD = buildDraftContext(lateCancel(0));
  const withSaved = buildDraftRequest({ playbook: "P", context: ctxD, msgs: [msg("inbound", "hi there, can a guest play free?", H)], now: NOW, savedAnswers: [{ question: "Can a guest use the free first match?", answer: "Guests don't get it." }] });
  ok("the request carries SAVED ANSWERS when there are some", withSaved.messages[0].content.includes("SAVED ANSWERS") && withSaved.messages[0].content.includes("Guests don't get it."));
  ok("  POSITIVE CONTROL: and no block when there are none", !buildDraftRequest({ playbook: "P", context: ctxD, msgs: [msg("inbound", "x", H)], now: NOW }).messages[0].content.includes("SAVED ANSWERS"));
  // SOURCE (HTTP and DB boundaries): who may teach, and that teaching never sends.
  const strip = (s: string) => s.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  const answerRoute = strip(readFileSync("src/app/api/crm/bot-questions/[id]/answer/route.ts", "utf8"));
  const answersRoute = strip(readFileSync("src/app/api/crm/bot-answers/[id]/route.ts", "utf8"));
  ok("POSITIVE CONTROL: the answer route gates on canTeachBot", /if \(!auth\.canTeachBot\) return/.test(answerRoute));
  ok("  and so do edit and delete", /if \(!auth\.canTeachBot\) return/.test(answersRoute));
  ok("NEGATIVE: teaching never sends a message", !/\/api\/crm\/send|sendWhatsApp|telnyx/i.test(answerRoute + answersRoute));
  ok("NEGATIVE: and never logs the answer text (lengths only)", !/body: \{[^}]*\banswer\b\s*[,}]/.test(answerRoute + answersRoute) && /answer_length/.test(answerRoute));
  ok("crmAuth reads the right fresh from the row", /const canTeachBot = row\.can_teach_bot === true;/.test(readFileSync("src/lib/crmAuth.ts", "utf8")));
  const tick = strip(readFileSync("src/lib/aiDraftAutoRun.ts", "utf8"));
  // RULE CHANGED 2026-12-10 (Ryan): the question is recorded whenever the model asked one, sent or not; nothing escalates on a timer.
  ok("the tick records a question the model asked even when its answer goes out", /if \(output\.next_step === "bot_question"\) await recordQuestion\(/.test(tick));
  ok("NEGATIVE: no escalation on a timer", !/Bot question not answered in time/.test(tick) && !/escalate_at"?\)?\s*>\s*now/.test(tick));
  ok("POSITIVE CONTROL: the tick still marks questions a person answered", /status: "answered", answered_at: reply\.data\.sent_at/.test(tick));
  const inbox = strip(readFileSync("src/app/(internal)/match-ops/player-chats/v2/Inbox2.tsx", "utf8"));
  ok("the tick box shows only with a question and the right", /beforeSend=\{detail\?\.bot_question && detail\.can_teach_bot \?/.test(inbox));
}

// POLICY QUESTIONS FOR EVERYONE (Ryan, 2026-11-29). The real case: an SMS chat with no account, Nov 29
// 1:30 PM: "Do I have to pay if I cancel on the 30?" The bot wrote a good answer and it went nowhere.
console.log("\nPOLICY QUESTIONS WITHOUT AN ACCOUNT:");
{
  const on: AutoSendConfig = { auto_categories: ["membership_billing", "policy"], action_categories: [], credit_cap_cents: 1500, hold_minutes: 3, enabled: true, shadow: false };
  const nov29 = Date.parse("2026-11-29T19:30:26Z");
  const unconf = buildDraftContext({ linked: false, ambiguous: false, firstName: null, city: null, isMember: null, membership: null, creditsCents: null, matchesPlayed: null, strikes: null, matches: [], nowMs: nov29 });
  eq("an unconfirmed context carries today's membership rule", [unconf.account_confirmed, unconf.membership_rule_today?.charge_date, unconf.membership_rule_today?.cancel_by, unconf.membership_rule_today?.last_day_to_play], [false, "Dec 1, 2026", "Dec 5, 2026", "Dec 31, 2026"]);
  const m = [msg("inbound", "Do I have to pay if I cancel on the 30? ", 1 * H)];
  const c: DecisionContext = { context: unconf, windowClosed: false, staffOwns: false, guestPass: null, msgs: m };
  const reply = `${MEMBERSHIP_POLICY_WORDS.join(" ")} For you right now: you'll be charged on Dec 1, 2026 either way. Cancel by Dec 5, 2026 and that's your last charge, and you can keep playing through Dec 31, 2026.`;
  const q = { reply, category: "membership_billing", flags: [] as string[], action: null, request_kind: "question" as const, next_step: "answer" as const };
  eq("THE NOV 29 MESSAGE: the policy answer goes out with no account", decideAutoSend(q, c, on).decision, "auto_send");
  ok("  the rule's own dates aren't account facts", !statesAccountFact(reply, ruleDates(unconf)));
  ok("  POSITIVE CONTROL: another date still is", statesAccountFact("Your last match was Nov 12.", ruleDates(unconf)));
  const real = "Yes, if you cancel on Nov 30 there's one last charge on Dec 1, 2026, and you can keep playing through Dec 31, 2026. Which city do you play in?";
  eq("THE DRY-RUN REPLY (Nov 30 from \"the 30\") goes out as a policy answer", decideAutoSend({ ...q, reply: real }, c, on).decision, "auto_send");
  eq("  POSITIVE CONTROL: a money amount still stops it", decideAutoSend({ ...q, reply: "You paid $71.99 on Nov 1." }, c, on).reason, "The account is unconfirmed and the reply states an account fact.");
  ok("  and outside a membership policy answer a stray date still counts", statesAccountFact("See you Nov 30.", ruleDates(unconf), false));
  eq("  a request to cancel it for them still goes to a person", decideAutoSend({ ...q, request_kind: "action" }, c, on).reason, "The account is unconfirmed.");
  eq("  and so does an action of any kind", decideAutoSend({ ...q, action: { kind: "credit", amount_cents: 800, reason: "x" } }, c, on).reason, "The account is unconfirmed.");
  // Human-only categories split into a question and a request.
  const payQ = { reply: "Cancels more than 24 hours out go back to your MatchDay account as credit.", category: "payment", flags: [] as string[], action: null, request_kind: "question" as const };
  eq("a question ABOUT payments is answered, decided as policy", decideAutoSend(payQ, c, on).decision, "auto_send");
  eq("  a request to DO something there goes to a person", decideAutoSend({ ...payQ, request_kind: "action" }, c, on).reason, "Category payment always goes to a person.");
  eq("  with policy not turned on, the question waits for the dial", decideAutoSend(payQ, c, { ...on, auto_categories: ["membership_billing"] }).decision, "human");
  eq("  a draft with no request_kind is read as an action (the safe reading)", parseDraftOutput(JSON.stringify(baseOut()))?.request_kind, "action");
  ok("policy can be turned on by the dial", AUTO_CATEGORIES.includes("policy") && DIAL_CATEGORIES.includes("policy"));
  ok("the schema requires request_kind, and the instructions explain it", (DRAFT_OUTPUT_SCHEMA.required as readonly string[]).includes("request_kind") && /POLICY QUESTIONS ARE ANSWERED FOR EVERYONE/.test(DRAFT_INSTRUCTIONS));
  // RULE CHANGED 2026-12-10 (Ryan): an unconfirmed request to change a membership escalates only when the model names it as one of the five.
  const free = { windowClosed: false, staffOwns: false, agentOff: false };
  const blocked = decideAutoSend({ ...q, request_kind: "action" }, c, on);
  eq("an unconfirmed request with none of the five: Bot Questions, no line", handoffPlan({ ...q, request_kind: "action" }, blocked, free)?.kind, "bot_question");
  eq("  the same request named a membership change: the escalation line", handoffPlan({ ...q, request_kind: "action", needs_person: "membership_change" }, blocked, free)?.kind, "escalate");
  eq("  POSITIVE CONTROL: a person who has the chat still keeps it silent", handoffPlan({ ...q, request_kind: "action", needs_person: "membership_change" }, blocked, { ...free, staffOwns: true })?.kind, "silent");
  const tick = readFileSync("src/lib/aiDraftAutoRun.ts", "utf8").replace(/\/\/[^\n]*/g, "");
  ok("a draft that failed outright is written once more, never turned into the line", /if \(live && repairNote == null\) retry = reason;/.test(tick) && !/escalateDraft\(sb, result\.draft_id/.test(tick));
}

// RYAN, 2026-11-29: assigned overdue pushes, no tacked-on follow-up, faster replies.
console.log("\nOVERDUE TO THE ASSIGNEE, FOLLOW-UPS, SPEED:");
{
  const staff = [{ id: "r", email: "rmancuso@playmatchday.com" }, { id: "a", email: "a@x.com" }, { id: "n", email: "n@x.com" }];
  eq("assigned: the assignee and Ryan, at the overdue time", overdueRecipients(staff, "a", 0, ["n", "r"]), ["a", "r"]);
  eq("  and on every repeat", overdueRecipients(staff, "a", 3, ["n", "r"]), ["a", "r"]);
  eq("assigned to Ryan himself: Ryan once", overdueRecipients(staff, "r", 0, ["n", "r"]), ["r"]);
  eq("POSITIVE CONTROL: unassigned keeps Ryan and the admins at step 0", overdueRecipients(staff, null, 0, ["n", "r"]), ["n", "r"]);
  eq("  then Ryan alone", overdueRecipients(staff, null, 1, ["n", "r"]), ["r"]);
  ok("a policy answer stops, with no follow-up question", /A policy answer is the same everywhere: answer it and stop, with no follow-up question/.test(DRAFT_INSTRUCTIONS) && !/end the reply with one short question asking which city/.test(DRAFT_INSTRUCTIONS));
  // RULE CHANGED 2026-12-10 (Ryan): wait for the player to finish: 90 seconds of quiet after their latest message.
  eq("the bot drafts 90 seconds after the last message", DRAFT_AFTER_MS, 90e3);
}

// STOPPING THE BOT'S PENDING REPLY (Ryan, 2026-11-29): Stop, typing, a person's send, or assigning.
console.log("\nSTOP THE PENDING BOT REPLY:");
{
  const T = Date.parse("2026-11-29T20:00:00Z");
  eq("the line counts down", botHoldText({ status: "holding", hold_until: new Date(T + 45e3).toISOString() }, T), "Bot replying in 0:45");
  eq("  past due or sending: now", [botHoldText({ status: "holding", hold_until: new Date(T - 1e3).toISOString() }, T), botHoldText({ status: "sending", hold_until: null }, T)], ["Bot replying now", "Bot replying now"]);
  eq("  nothing pending: no line", botHoldText(null, T), null);
  // SOURCE (HTTP boundary): every person's send path, and assigning, stops a holding reply on that chat.
  const strip = (s: string) => s.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  const send = strip(readFileSync("src/app/api/crm/send/route.ts", "utf8"));
  ok("POSITIVE CONTROL: a person's text send stops it first, only with a person", /if \(appUserId\) await cancelPendingBotReply\(supabase, threadId, \{[^}]*\}, "sent"\)/.test(send));
  ok("NEGATIVE: the auto-send itself (no person) never cancels a hold", (send.match(/cancelPendingBotReply\(/g) ?? []).length === 1);
  for (const r of ["send-media", "send-template"]) ok(`${r}: a person's send stops it too`, /if \(appUserId && auth\.canSendMessages\) await cancelPendingBotReply\(supabase, threadId, \{[^}]*\}, "sent"\)/.test(strip(readFileSync(`src/app/api/crm/${r}/route.ts`, "utf8"))));
  ok("assigning to someone stops it (not unassigning)", /if \(toUserId\) await cancelPendingBotReply\(supabase, threadId, \{[^}]*\}, "assigned"\)/.test(strip(readFileSync("src/app/api/crm/threads/[id]/assign/route.ts", "utf8"))));
  const lib = strip(readFileSync("src/lib/autoSendCancel.ts", "utf8"));
  ok("only a holding reply is cancelled (one already sending can't be called back)", /\.eq\("thread_id", threadId\)\.eq\("hold_status", "holding"\)/.test(lib) && !/eq\("hold_status", "sending"\)\s*\.select\("id"\)/.test(lib));
  const inbox = strip(readFileSync("src/app/(internal)/match-ops/player-chats/v2/Inbox2.tsx", "utf8"));
  ok("2.0: typing while it's holding stops it", /if \(text\.trim\(\) && pending\?\.status === "holding"\) void stopBotReply\("typing"\)/.test(inbox));
}

console.log("\nIMAGES:");
{
  const img = (id: string, over: Partial<DraftMsg> = {}): DraftMsg => ({ id, direction: "inbound", body: "", sent_at: iso(1 * H), media_kind: "image", media_url: `t/${id}/a.jpg`, ...over });
  eq("only the last 3 images in the burst", imagesToAttach([img("a"), img("b"), img("c"), img("d")]).map((m) => m.id), ["b", "c", "d"]);
  eq("not a sticker, and not one with no stored file", imagesToAttach([img("a", { media_kind: "sticker" }), img("b", { media_url: null })]).length, 0);
  const SECRET = "QkFTRTY0SU1BR0VCWVRFUw==";
  const seenPaths: string[] = [];
  const ok1 = fake({
    msgs: [img("old1"), msg("outbound", "Got it", 2 * H), img("n1"), img("n2"), img("n3"), img("n4"), msg("inbound", "see these", 0.5 * H)],
    loadImage: async (id, path) => { seenPaths.push(path); return { messageId: id, mediaType: "image/jpeg", data: SECRET }; },
    modelText: JSON.stringify({ reply: "Those screenshots show the match.", staff_notes: ["Strike screen naming Westlake."], category: "strike", flags: [], offers_courtesy_credit: false, match_ids: [], image_unreadable: false, reply_without_action: "", action: { kind: "none", amount_cents: null, reason: "" } }),
  });
  const r1 = await runDraft(ok1.deps);
  const req = ok1.calls.model[0];
  eq("the last 3 from the burst are read", seenPaths, ["t/n2/a.jpg", "t/n3/a.jpg", "t/n4/a.jpg"]);
  ok("  the transcript names them", req.messages[0].content.includes("attached as image 1") && req.messages[0].content.includes("attached as image 3"));
  ok("  older ones stay placeholders", (req.messages[0].content.match(/\[player sent an image\]/g) ?? []).length === 2);
  const api = toApiRequest(req) as { messages: { content: { type: string; text?: string; source?: { data: string; media_type: string } }[] }[] };
  eq("the API request has 3 image blocks and the text", api.messages[0].content.map((b) => b.type), ["image", "image", "image", "text"]);
  eq("  as base64 JPEG", [api.messages[0].content[0].source?.media_type, api.messages[0].content[0].source?.data], ["image/jpeg", SECRET]);
  ok("  and `images` itself doesn't go out as an API field", !("images" in (api as object)));
  eq("no image: the request is the plain text shape", typeof (toApiRequest({ ...req, images: [] }).messages[0] as { content: unknown }).content, "string");
  ok("IMAGE BYTES STAY OUT OF THE ROW", r1.status === "ok" && !JSON.stringify(ok1.calls.inserts[0]).includes(SECRET));
  ok("  and out of the prompt text, and what the card gets", !req.messages[0].content.includes(SECRET) && !JSON.stringify(r1).includes(SECRET));
  ok("  counted in context_keys", ok1.calls.inserts[0].context_keys.includes("images:3"));
  ok("the cost is recorded like any other", ok1.calls.inserts[0].cost_usd > 0);
  ok("the instructions ask for the description in the first note, and no contact details", /first staff note/.test(DRAFT_INSTRUCTIONS) && /Never read a payment number, email or phone number out of an image/.test(DRAFT_INSTRUCTIONS));
  const contact = (reply: string, notes: string[] = []) => ({ reply, staff_notes: notes, category: "other", flags: [], offers_courtesy_credit: false, match_ids: [] });
  ok("with an image: an email in the reply fails", !guardDraft(contact("Your email is sam@example.com"), { courtesy_credit_eligible: false, imagesAttached: true }).ok);
  ok("  a card number fails", !guardDraft(contact("Card 4242 4242 4242 4242 was declined"), { courtesy_credit_eligible: false, imagesAttached: true }).ok);
  ok("  a phone fails", !guardDraft(contact("Your number is 512-555-0100"), { courtesy_credit_eligible: false, imagesAttached: true }).ok);
  const scrubbed = guardDraft(contact("It says your card was declined.", ["Error dialog, card 4242 4242 4242 4242, sam@example.com"]), { courtesy_credit_eligible: false, imagesAttached: true });
  ok("  in the notes they're scrubbed, and the draft still shows", scrubbed.ok && !/4242|example\.com/.test(scrubbed.output.staff_notes[0]) && /Error dialog/.test(scrubbed.output.staff_notes[0]));
  ok("POSITIVE CONTROL: a member number is fine", guardDraft(contact("That's member ATX597, you're all set."), { courtesy_credit_eligible: false, imagesAttached: true }).ok);

  const on: AutoSendConfig = { auto_categories: ["veo"], action_categories: [], credit_cap_cents: 1500, hold_minutes: 3, enabled: true, shadow: false };
  const dctx: DecisionContext = { context: buildDraftContext(lateCancel(0)), windowClosed: false, staffOwns: false, guestPass: null };
  eq("an image-led message follows its category", decideAutoSend({ reply: "Videos go up in 24 to 48 hours.", category: "veo", flags: [], action: null, image_unreadable: false }, dctx, on).decision, "auto_send");
  // RULE CHANGED 2026-12-10 (Ryan): an unreadable image with a reply (asking what it shows) goes through the checks; with none, a person.
  eq("the model couldn't read it and wrote nothing → human, Image unreadable", decideAutoSend({ reply: "", category: "veo", flags: [], action: null, image_unreadable: true }, dctx, on), { decision: "human", reason: "Image unreadable" });
  eq("  with a reply asking what it shows, it sends", decideAutoSend({ reply: "I can't open that picture. What does it say?", category: "veo", flags: [], action: null, image_unreadable: true }, dctx, on).decision, "auto_send");
  const broken: DraftOutput[] = [];
  const f2 = fake({ msgs: [img("n1")], loadImage: async () => null, afterDraft: async (d) => { broken.push(d.output); } });
  await runDraft(f2.deps);
  eq("an image that won't load counts as unreadable", broken[0]?.image_unreadable, true);
  ok("  and stays a placeholder", f2.calls.model[0].messages[0].content.includes("[player sent an image]") && f2.calls.model[0].images.length === 0);

  // The real downscale.
  const sharp = (await import("sharp")).default;
  const big = await sharp({ create: { width: 3000, height: 1500, channels: 3, background: { r: 10, g: 120, b: 60 } } }).png().toBuffer();
  const small = await sharp({ create: { width: 400, height: 300, channels: 3, background: { r: 10, g: 120, b: 60 } } }).png().toBuffer();
  const tall = await sharp({ create: { width: 800, height: 2400, channels: 3, background: { r: 10, g: 120, b: 60 } } }).withMetadata({ exif: { IFD0: { Copyright: "secret-gps" } } }).jpeg().toBuffer();
  const mb = await sharp(await downscaleForModel(big)).metadata();
  const mt = await sharp(await downscaleForModel(tall)).metadata();
  const ms = await sharp(await downscaleForModel(small)).metadata();
  eq("a wide image: long edge 1024, as JPEG", [mb.width, mb.height, mb.format], [1024, 512, "jpeg"]);
  eq("a tall image: long edge 1024", [mt.width, mt.height], [341, 1024]);
  eq("a small image isn't enlarged", [ms.width, ms.height], [400, 300]);
  eq("metadata is dropped", mt.exif, undefined);
}

// ── source pairings (a click and an HTTP route are not observable here) ──────────────────────
console.log("\nSOURCE PAIRINGS:");
{
  const strip = (s: string) => s.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  const composer = strip(readFileSync("src/app/(internal)/match-ops/player-chats/components/Composer.tsx", "utf8"));
  // CHANGED 2026-11-29 (Ryan): the Suggested Reply card is gone. The one button left, an eligible membership
  // refund, fills the box through onFilled and never sends. Same three properties, new component.
  const onFilled = composer.slice(composer.indexOf("onFilled={"), composer.indexOf("/>", composer.indexOf("onFilled={")));
  ok("POSITIVE CONTROL: the Composer wires the refund button's onFilled", onFilled.length > 20 && onFilled.includes("setBody(text)"));
  ok("the refund button fills the box and NEVER sends (no submitText, no fetch in onFilled)", !/submitText|fetch\(|send/i.test(onFilled.replace("setBody", "")));
  ok("the Composer sends the draft_id with the text it sends", /draft_id:\s*usedDraftId/.test(composer));
  ok("NEGATIVE: the Composer renders no Suggested Reply card", !/AiDraftCard/.test(composer));
  const card = strip(readFileSync("src/app/(internal)/match-ops/player-chats/components/RefundAction.tsx", "utf8"));
  ok("the refund button never calls a send route, only the action route", !/\/api\/crm\/send/.test(card) && /\/ai-draft\/action/.test(card));
  for (const [route, path] of [["send", "/api/crm/send"], ["send-media", "/api/crm/send-media"], ["send-template", "/api/crm/send-template"]] as const) {
    const src = strip(readFileSync(`src/app/api/crm/${route}/route.ts`, "utf8"));
    const calls = [...src.matchAll(/logCrmSend\(\{([^}]*)\}\)/g)].map((m) => m[1]);
    ok(`${route}: calls logCrmSend with its own path`, calls.length > 0 && calls.every((c) => c.includes(`path: "${path}"`)));
    ok(`${route}: passes a LENGTH, never the text, into the log`, calls.every((c) => /bodyLength:\s*\w+\.length/.test(c) && !/\b(body|caption|renderedBody|vars):/.test(c)));
    ok(`${route}: does not call recordWrite directly (one logging shape)`, !/recordWrite\(/.test(src));
  }
  const draftRoute = strip(readFileSync("src/app/api/crm/threads/[id]/ai-draft/route.ts", "utf8")) + strip(readFileSync("src/lib/aiDraftDeps.ts", "utf8")) + strip(readFileSync("src/lib/aiDraftAutoRun.ts", "utf8")).replace(/import \{ POST as sendPOST \}[^\n]*\n/, "").replace(/\/\/ The one path to a player[\s\S]*?\n\}\n/, "");
  const runSrc = strip(readFileSync("src/lib/aiDraftRun.ts", "utf8"));
  // CHANGED 2026-11-02 (Ryan): a typed number on exactly one account links the thread automatically.
  // What stays pinned: the draft path links ONLY through linkThread (read-back, change_log), only with
  // the auto-link reason, and never writes player_id itself.
  ok("POSITIVE CONTROL: the shared link IO writes the thread", /from\("crm_threads"\)\.update\(patch\)/.test(strip(readFileSync("src/lib/crmThreadLink.ts", "utf8"))));
  ok("the draft path links through linkThread, with the auto-link reason", /linkThread\([\s\S]{0,200}reason: AUTO_LINKED_NOTE/.test(draftRoute));
  eq("  and in exactly one place", (draftRoute.match(/linkThread\(/g) ?? []).length, 1);
  const writesPlayer = /\.update\(\{[^}]*\bplayer_id\b|\.player_id\s*=(?!=)/;
  ok("POSITIVE CONTROL: the pattern finds the webhook's player_id write", writesPlayer.test(strip(readFileSync("src/app/api/whatsapp/webhook/route.ts", "utf8"))));
  ok("the draft path never writes player_id itself", !writesPlayer.test(draftRoute + runSrc));
  // REMOVED 2026-11-29: the card's Link button went with the card (the context pane keeps its own).
  const actionRoute = strip(readFileSync("src/app/api/crm/threads/[id]/ai-draft/action/route.ts", "utf8"));
  ok("POSITIVE CONTROL: the action route posts to the credit and promo routes' own handlers", /creditPOST\(/.test(actionRoute) && /promoPOST/.test(actionRoute));
  ok("the action route never sends a message, and writes through no apiWrite of its own", !/sendWhatsApp|telnyx|\/api\/crm\/send|apiWrite\(|recordWrite\(/i.test(actionRoute));
  const sendRoute = strip(readFileSync("src/app/api/crm/send/route.ts", "utf8"));
  ok("THE SEND ROUTE: autoSentDraftId is set in exactly one place, behind autoSendAllowed", (sendRoute.match(/autoSentDraftId = /g) ?? []).length === 1 && /if \(autoSendAllowed\([^\n]*\) autoSentDraftId = draftId;/.test(sendRoute));
  ok("  and the check only runs with no human actor", /if \(!appUserId && parsed\.auto_send === true && draftId\)/.test(sendRoute));
  ok("  and everything else with no human still gets no_human_actor", /if \(!appUserId\) \{\s*if \(!autoSentDraftId\) \{[\s\S]{0,200}no_human_actor/.test(sendRoute));
  ok("  the refusal is the only bare !appUserId check (crm-characterize's pin can't match anything else)", (sendRoute.match(/if \(!appUserId\)/g) ?? []).length === 1);
  const creditRoute = strip(readFileSync("src/app/api/matchday/[env]/players/[playerId]/credits/route.ts", "utf8"));
  const promoRoute = strip(readFileSync("src/app/api/promos/create/route.ts", "utf8"));
  ok("POSITIVE CONTROL: the credit and promo routes gate on a person's session", /authenticateCredits\(req\)/.test(creditRoute) && /authenticateCapability\(req, "managePromos"\)/.test(promoRoute));
  ok("THE CREDIT AND PROMO ROUTES STAY CLOSED TO THE CRON SECRET", !/CRON_SECRET|authenticateCrm/.test(creditRoute + promoRoute));
  ok("the draft route never sends a message (no send helpers imported)", !/sendWhatsApp|telnyx|\/api\/crm\/send/i.test(draftRoute));
  ok("the draft route reads no Stripe and spreads no profile into the context", !/fetchPlayerPayments|\.\.\.p\b|\.\.\.raw|\.\.\.listRow/.test(draftRoute));
}

// PAST STAFF ANSWERS AND EMAILS (Ryan, 2026-12-10): how a person answered other players who asked the same
// thing.
console.log("\nSPAM, THE WRONG ACCOUNT, CACHING (Ryan, 2026-12-10):");
{
  const on: AutoSendConfig = { auto_categories: ["membership_billing", "booking", "other", "policy"], action_categories: [], credit_cap_cents: 1500, hold_minutes: 1, enabled: true, shadow: false };
  const free = { windowClosed: false, staffOwns: false, agentOff: false };
  const mem = { status: "ACTIVE", since: "2026-06-01T00:00:00Z", renews: "2026-12-01T00:00:00Z", canceledAt: null, price: 4900 };
  const ctxNo = buildDraftContext({ ...lateCancel(0, true), membership: null });
  const ctxMem = buildDraftContext({ ...lateCancel(0, true), membership: mem });
  const asks = [msg("inbound", "Why was I charged $49 for my membership on Dec 1?", 1 * H)];
  const dd = (o: Partial<DecisionDraft>, c = ctxNo, extra: Partial<DecisionContext> = {}) => decideAutoSend({ reply: "", category: "other", flags: [], action: null, ...o }, { context: c, windowClosed: false, staffOwns: false, guestPass: null, msgs: asks, ...extra }, on);
  // SPAM: nothing sent, the chat marked done.
  const spam = { reply: "", category: "other", flags: ["spam"], action: null, next_step: "answer" as const };
  eq("spam → human with the spam reason", dd(spam), { decision: "human", reason: SPAM_REASON });
  eq("  its handoff marks the chat done", handoffPlan(spam, dd(spam), free)?.kind, "spam");
  eq("  even with a reply written, nothing goes out", dd({ ...spam, reply: "Thanks, not interested." }).decision, "human");
  eq("  even with the WhatsApp window closed it is marked done", handoffPlan(spam, dd(spam), { ...free, windowClosed: true })?.kind, "spam");
  eq("  but a chat a person has is left alone (silent, not closed)", handoffPlan(spam, dd(spam), { ...free, staffOwns: true })?.kind, "silent");
  ok("POSITIVE CONTROL: an empty reply with no spam flag is silent, not closed", handoffPlan({ ...spam, flags: [] }, dd({ ...spam, flags: [] }), free)?.kind === "silent");
  const tickSrc = readFileSync("src/lib/aiDraftAutoRun.ts", "utf8");
  ok("the tick closes a spam chat through change_log and the status log, only if it is open", /if \(plan\?\.kind === "spam"\) \{[\s\S]{0,300}closeAsSpam\(sb, threadId\)/.test(tickSrc) && /\.update\(\{ status: "closed", closed_at: at, closed_by_user_id: null \}\)\.eq\("id", threadId\)\.eq\("status", "open"\)/.test(tickSrc) && /writeThreadStatusLog\(sb, \{ threadId, action: "close", performedByUserId: null, reason: SPAM_CLOSE_REASON \}\)/.test(tickSrc) && /source: "crm-bot-spam"/.test(tickSrc));
  ok("  NEGATIVE: the close is the only status write in the tick", (tickSrc.match(/status: "closed"/g) ?? []).length === 1);
  // THE WRONG ACCOUNT: ask, say nothing about this one, and it goes out whatever the category.
  // RULE CHANGED 2026-12-10 (Ryan, later the same day): phone only, never an email. the ask is for the phone number only.
  const ask = { reply: "Can you send the phone number on your MatchDay account? I want to make sure I'm looking at the right one.", category: "membership_billing", flags: ["account_mismatch"], action: null, next_step: "ask_player" as const, request_kind: "question" as const };
  eq("a mismatch ask goes out", dd(ask), { decision: "auto_send", reason: ACCOUNT_MISMATCH_REASON });
  eq("  in a category that always goes to a person too", dd({ ...ask, category: "account", request_kind: "action" }).decision, "auto_send");
  ok("  one that states an account fact doesn't", dd({ ...ask, reply: "Your account has $12.00 in credit and no membership. What's the phone number on your MatchDay account?" }).decision === "human");
  ok("  one that asks for an email doesn't", dd({ ...ask, reply: "What's the email or phone number on your MatchDay account?" }).reason.includes("asks for an email"));
  ok("  one that doesn't ask for the phone number doesn't", dd({ ...ask, reply: "Let's sort this out together." }).reason.includes("doesn't ask"));
  ok("  a person's chat: nothing", dd(ask, ctxNo, { staffOwns: true }).reason === STAFF_OWNS_REASON);
  ok("  and it can't carry an action", dd({ ...ask, action: { kind: "credit", amount_cents: 500, reason: "x" } }).decision === "human");
  // The model didn't flag it: a membership charge on an account with no membership never gets an answer.
  const answered = { reply: "Your membership renews on the 1st of each month. Cancel by Dec 5, 2026 to skip the Jan 1, 2027 charge.", category: "membership_billing", flags: [], action: null, next_step: "answer" as const, request_kind: "question" as const };
  eq("an unflagged membership answer to an account with no membership doesn't go out", dd(answered).reason, MISMATCH_UNFLAGGED);
  eq("  and the retry is told to ask (Bot Questions only if it still can't)", handoffPlan(answered, dd(answered), free)?.kind, "bot_question");
  ok("POSITIVE CONTROL: the same answer to a member is not stopped by it", dd(answered, ctxMem).reason !== MISMATCH_UNFLAGGED);
  ok("the instructions ask for the phone number only and say the system relinks", /THE QUESTION DOESN'T FIT THE LINKED ACCOUNT/.test(DRAFT_INSTRUCTIONS) && /flag "account_mismatch"/.test(DRAFT_INSTRUCTIONS) && /ask for the phone number on their MatchDay account \(never an email\)/.test(DRAFT_INSTRUCTIONS) && /never ask for an email/.test(DRAFT_INSTRUCTIONS) && !/ask for the email|for the email or phone|phone number or email on/.test(DRAFT_INSTRUCTIONS) && /Never read a payment number, email or phone number out of an image/.test(DRAFT_INSTRUCTIONS));
  const pbText = readFileSync("docs/support/PLAYBOOK.md", "utf8");
  ok("the playbook says never ask for an email, and rule 31 asks for the phone number", /never ask for an email, which the\s+app doesn't show/.test(pbText) && /ask for the phone number on their MatchDay account, never an email/.test(pbText) && !/email or phone|or the email on it/.test(pbText));
  ok("NEGATIVE: nothing in the drafting code looks an account up by email", !/findAccountsByEmail|extractEmails/.test(readFileSync("src/lib/aiDraftRun.ts", "utf8") + readFileSync("src/lib/aiDraftDeps.ts", "utf8")));
  ok("the schema allows both new flags", (DRAFT_OUTPUT_SCHEMA.properties.flags.items.enum as readonly string[]).includes("account_mismatch") && (DRAFT_OUTPUT_SCHEMA.properties.flags.items.enum as readonly string[]).includes("spam"));
  // THE RELINK: the player answers our mismatch ask with a number on one OTHER account.
  const answer = JSON.stringify({ reply: "Hey Sam, your membership renews Jan 1.", staff_notes: [], category: "membership_billing", flags: [], offers_courtesy_credit: false, match_ids: [], image_unreadable: false, reply_without_action: "", city_guess: "", action: { kind: "none", amount_cents: null, reason: "" } });
  const run = async (o: { flags: string[]; found: { id: number; first_name: string }[]; typed?: string; autoSent?: boolean }) => {
    let pid = 42; const links: number[] = []; const asked: string[] = [];
    const f = fake({
      modelText: answer,
      msgs: [msg("inbound", "why was I charged", 3 * H), msg("outbound", "Can you send the email or phone on your MatchDay account?", 2 * H, o.autoSent === false ? {} : { auto_sent_draft_id: "dAsk" } as Partial<DraftMsg>), msg("inbound", o.typed ?? "512-555-0100", 1 * H)],
      loadThread: async () => ({ channel: "whatsapp", player_id: pid, match_ambiguous: false, account_confirmed: true }),
      findAccountsByPhone: async (d) => (/\d/.test(d) ? o.found : []),
      draftFlags: async (id) => { asked.push(id); return o.flags; },
      autoLink: async (id) => { links.push(id); pid = id; return true; },
    });
    const r = await runDraft(f.deps);
    return { r, links, asked };
  };
  const a1 = await run({ flags: ["account_mismatch"], found: [{ id: 7, first_name: "Sam" }] });
  eq("after our mismatch ask, a number on one other account relinks to it", a1.links, [7]);
  ok("  the draft says it was relinked, first", a1.r.status === "ok" && a1.r.draft.staff_notes[0] === RELINKED_NOTE);
  eq("  the ask was read from the draft behind our last message", a1.asked, ["dAsk"]);
  // RULE CHANGED 2026-12-10 (Ryan, later the same day): phone only, never an email. an email the player sends relinks nothing.
  eq("NEGATIVE: an email doesn't relink", (await run({ flags: ["account_mismatch"], found: [{ id: 7, first_name: "Sam" }], typed: "it's sam@example.com" })).links, []);
  eq("NEGATIVE: the same account they're already linked to: no relink", (await run({ flags: ["account_mismatch"], found: [{ id: 42, first_name: "Jo" }] })).links, []);
  eq("NEGATIVE: several accounts on the number: no relink", (await run({ flags: ["account_mismatch"], found: [{ id: 7, first_name: "Sam" }, { id: 9, first_name: "Ana" }] })).links, []);
  eq("NEGATIVE: our last message wasn't a mismatch ask: a number they type relinks nothing", (await run({ flags: [], found: [{ id: 7, first_name: "Sam" }] })).links, []);
  eq("NEGATIVE: a person sent our last message: nothing", (await run({ flags: ["account_mismatch"], found: [{ id: 7, first_name: "Sam" }], autoSent: false })).links, []);
  eq("lastBotDraftBefore skips the out-of-hours auto reply", lastBotDraftBefore([msg("outbound", "ask", 3 * H, { auto_sent_draft_id: "d1" } as Partial<DraftMsg>), msg("outbound", "We're closed", 2 * H, { is_auto_reply: true } as Partial<DraftMsg>), msg("inbound", "x", 1 * H)], new Date(NOW - 1 * H).toISOString()), "d1");
  // CACHE COST: a 1-hour write is 2x input, a read 0.05x.
  eq("a 1-hour cache write costs 2x input", draftCostUsd({ input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1e6, cache_creation: { ephemeral_1h_input_tokens: 1e6 } }), 8);
  eq("  a read 0.05x", draftCostUsd({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1e6 }), 0.2);
  eq("  POSITIVE CONTROL: plain input unchanged", draftCostUsd({ input_tokens: 1e6, output_tokens: 0 }), 4);
}

console.log("\nPAST STAFF ANSWERS:");
{
  const t0 = Date.parse("2026-12-01T18:00:00Z");
  const m = (thread: string, direction: "inbound" | "outbound", body: string, min: number, extra: Record<string, unknown> = {}) => ({ thread_id: thread, direction, body, sent_at: new Date(t0 + min * 60e3).toISOString(), ...extra });
  const rows = [
    m("a", "inbound", "My friends say my guest code doesn't work", 0), m("a", "inbound", "it's SATX489", 1),
    m("a", "outbound", "Your friends may be leaving off the FP at the end of the code, it has to be typed in full.", 5, { sent_by_user_id: "u" }),
    m("b", "inbound", "Will I get my money back in my bank account?", 0),
    m("b", "outbound", "No, the credit goes to your account to use for a future match.", 3, { sent_by_user_id: "u" }),
    m("c", "inbound", "guest code not working for my friends", 0),
    m("c", "outbound", "I went ahead and issued a new guest code for you as a courtesy.", 2, { sent_by_user_id: "u" }),
    m("d", "inbound", "guest code for my friends won't work", 0),
    m("d", "outbound", "Your friends need to type the guest code exactly as sent.", 2, { auto_sent_draft_id: "x", sent_by_user_id: "u" }),
  ] as Parameters<typeof pastExchanges>[0];
  const ex = pastExchanges(rows);
  eq("pairs a player's run of messages with the next reply a PERSON typed", ex.map((e) => e.player), ["My friends say my guest code doesn't work / it's SATX489", "Will I get my money back in my bank account?", "guest code not working for my friends"]);
  const picked = selectPastAnswers("hi my guest code is not working for my friends", ex);
  eq("the guest code question picks the guest code answer", picked.map((p) => p.staff), ["Your friends may be leaving off the FP at the end of the code, it has to be typed in full."]);
  ok("  NEGATIVE: a one-off courtesy is never offered as how things work", !picked.some((p) => /courtesy/.test(p.staff)));
  ok("  NEGATIVE: the bot's own auto-send isn't a staff answer", !ex.some((e) => /exactly as sent/.test(e.staff)));
  ok("  and the other player's code is scrubbed", picked.length > 0 && !/SATX489/.test(JSON.stringify(picked)));
  eq("the money-back question picks the credit answer", selectPastAnswers("Will I be getting my money back in my bank sccount", ex).map((p) => p.staff), ["No, the credit goes to your account to use for a future match."]);
  eq("POSITIVE CONTROL: an unrelated question picks nothing", selectPastAnswers("What time does the Saturday match start?", ex), []);
  const req = buildDraftRequest({ playbook: "## 1. Rules", context: buildDraftContext(lateCancel(0)), msgs: [msg("inbound", "guest code", 1 * H)], now: Date.now(), pastAnswers: picked, repairNote: "Reply too long" });
  ok("the request carries them, and the retry's reason", /PAST STAFF ANSWERS/.test(req.messages[0].content) && /COULDN'T BE SENT: Reply too long/.test(req.messages[0].content));
  ok("POSITIVE CONTROL: without them neither block is there", !/PAST STAFF ANSWERS|COULDN'T BE SENT/.test(buildDraftRequest({ playbook: "## 1. Rules", context: buildDraftContext(lateCancel(0)), msgs: [msg("inbound", "guest code", 1 * H)], now: Date.now() }).messages[0].content));
  ok("the schema requires needs_person, and the parse defaults it to none", (DRAFT_OUTPUT_SCHEMA.required as readonly string[]).includes("needs_person") && parseDraftOutput(JSON.stringify(baseOut()))?.needs_person === "none");
}

}

main().then(
  () => {
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail || pass === 0 ? 1 : 0);
  },
  (e) => { console.error(e); process.exit(1); },
);
