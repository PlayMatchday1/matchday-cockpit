// RECEIPTS THE BOT SENDS ON ITS OWN (Ryan, 2026-12-31): src/lib/receipts.ts and its path through runDraft.
//
//   NODE_OPTIONS="--conditions=react-server" npx tsx scripts/receipts-test.ts
//
// WHY THIS IS A SUITE. A receipt link opens a player's payment to whoever holds it. The ways it can go wrong
// are all silent: the link going to a number that isn't the account's, a typed phone number being taken as
// proof, another player's charge on a shared Stripe customer, a link the model made up, the word "tax".
// Everything here runs on fakes: no Stripe, no database, no model.
import { readFileSync } from "node:fs";
import {
  asksForReceipt, receiptAccess, matchReceiptCharges, membershipReceiptInvoices, buildReceiptItems, receiptsForModel,
  receiptReplyProblem, fillReceiptLinks, receiptRefsIn, receiptNote, isStripeLink,
  RECEIPT_NOT_OWN_PHONE, RECEIPT_NO_ACCOUNT, RECEIPT_MANY_ACCOUNTS, RECEIPT_UNREADABLE, RECEIPT_NOT_RUN, RECEIPT_MATCH_CAP, RECEIPT_MEMBERSHIP_CAP,
  RECEIPT_OPEN_SOON, RECEIPT_CATEGORY, asksAboutTax, TAX_QUESTION_REASON, asksForMembershipReceipt, MEMBERSHIP_RECEIPT_REASON, RECEIPT_NO_LINK, RECEIPT_FOREIGN_LINK, paidFullyWithCredit, type ChargeIn, type InvoiceIn, type ReceiptAnswer, type ReceiptItem,
} from "../src/lib/receipts";
import {
  buildDraftContext, buildDraftRequest, guardDraft, decideAutoSend, handoffPlan, toApiRequest, AUTO_CATEGORIES, DRAFT_INSTRUCTIONS, wordCount, REPLY_WORD_LIMIT,
  type AutoSendConfig, type DecisionContext, type DraftContextIn, type DraftMsg, type DraftOutput, type DraftRequest,
} from "../src/lib/aiDraftModel";
import { runDraft, type DraftDeps, type NewDraftRow } from "../src/lib/aiDraftRun";
import { playbookForModel } from "../src/lib/aiDraftPlaybook";

let pass = 0;
const fails: string[] = [];
const ok = (name: string, cond: boolean, detail = "") => { if (cond) { pass++; console.log(`  ok  ${name}`); } else { fails.push(name); console.log(`  FAILED  ${name} ${detail}`); } };
const eq = (name: string, got: unknown, want: unknown) => ok(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);

const NOW = Date.parse("2026-12-31T20:00:00Z");
const H = 3600e3;
const PLAYER = 42;
const OTHER = 77;
const LINK_A = "https://pay.stripe.com/receipts/payment/TEST_A_own_match";
const LINK_B = "https://pay.stripe.com/receipts/payment/TEST_B_own_older";
const LINK_OTHER = "https://pay.stripe.com/receipts/payment/TEST_OTHER_PLAYER";
const LINK_INV = "https://invoice.stripe.com/i/acct_test/TEST_INV_own";
const LINK_INV_OTHER = "https://invoice.stripe.com/i/acct_test/TEST_INV_OTHER";

const charge = (over: Partial<ChargeIn>): ChargeIn => ({
  id: "ch_1", created: Math.floor(NOW / 1000) - 86400, amount: 1299, amount_refunded: 0, status: "succeeded", paid: true,
  receipt_url: LINK_A, customer: "cus_own", metadata: { userId: String(PLAYER), matchId: "9001", userMatchId: "555", type: "match" }, ...over,
});
const invoice = (over: Partial<InvoiceIn>): InvoiceIn => ({
  id: "in_1", created: Math.floor(NOW / 1000) - 30 * 86400, amount_paid: 7199, status: "paid", customer: "cus_own",
  hosted_invoice_url: LINK_INV, userId: String(PLAYER), paidAt: Math.floor(NOW / 1000) - 30 * 86400, ...over,
});
const own = new Set(["cus_own"]);

console.log("\nWHAT COUNTS AS ASKING FOR A RECEIPT:");
{
  for (const t of ["Can I get a receipt for last night?", "I need an invoice for my membership", "necesito un recibo", "me mandan la factura?", "proof of payment please", "comprobante de pago"]) {
    eq(`asks: "${t}"`, asksForReceipt(t), true);
  }
  for (const t of ["what time is the match tonight?", "I received the code, thanks", "can I cancel my spot?"]) eq(`does not ask: "${t}"`, asksForReceipt(t), false);
}

console.log("\nWHO MAY BE SENT ONE: ONLY THE PHONE ON THEIR OWN ACCOUNT:");
{
  eq("the writing phone is on the linked account, and only that one: yes", receiptAccess({ linkedPlayerId: PLAYER, accountsOnThreadPhone: [{ id: PLAYER }] }), { ok: true, playerId: PLAYER });
  eq("WRONG NUMBER: the chat is linked to an account whose phone isn't the one writing (a typed number linked it)",
    receiptAccess({ linkedPlayerId: PLAYER, accountsOnThreadPhone: [] }), { ok: false, reason: RECEIPT_NOT_OWN_PHONE });
  eq("WRONG NUMBER: the writing phone belongs to a different account than the linked one",
    receiptAccess({ linkedPlayerId: PLAYER, accountsOnThreadPhone: [{ id: OTHER }] }), { ok: false, reason: RECEIPT_NOT_OWN_PHONE });
  eq("UNLINKED CHAT: no account on the chat", receiptAccess({ linkedPlayerId: null, accountsOnThreadPhone: [{ id: PLAYER }] }), { ok: false, reason: RECEIPT_NO_ACCOUNT });
  eq("SEVERAL ACCOUNTS on the writing phone, even when one is the linked one", receiptAccess({ linkedPlayerId: PLAYER, accountsOnThreadPhone: [{ id: PLAYER }, { id: OTHER }] }), { ok: false, reason: RECEIPT_MANY_ACCOUNTS });
  eq("the same account listed twice (two stored phone shapes) is one account", receiptAccess({ linkedPlayerId: PLAYER, accountsOnThreadPhone: [{ id: PLAYER }, { id: PLAYER }] }).ok, true);
  eq("the phone read failed: a person", receiptAccess({ linkedPlayerId: PLAYER, accountsOnThreadPhone: null }), { ok: false, reason: RECEIPT_NOT_RUN });
}

console.log("\nWHICH STRIPE ROWS ARE THE PLAYER'S OWN:");
{
  const rows = [
    charge({ id: "ch_new" }),
    charge({ id: "ch_old", created: Math.floor(NOW / 1000) - 9 * 86400, receipt_url: LINK_B, metadata: { userId: String(PLAYER), matchId: "9000" } }),
    charge({ id: "ch_other_same_customer", receipt_url: LINK_OTHER, metadata: { userId: String(OTHER), matchId: "9002" } }),
    charge({ id: "ch_other_customer_no_user", customer: "cus_else", receipt_url: LINK_OTHER, metadata: { matchId: "9003" } }),
    charge({ id: "ch_membership", metadata: { userId: String(PLAYER) } }),
    charge({ id: "ch_failed", status: "failed", paid: false }),
    charge({ id: "ch_no_link", receipt_url: null }),
    charge({ id: "ch_odd_link", receipt_url: "https://example.com/receipt" }),
    charge({ id: "ch_no_user_own_customer", created: Math.floor(NOW / 1000) - 20 * 86400, metadata: { userMatchId: "12" } }),
  ];
  const mine = matchReceiptCharges(rows, PLAYER, own);
  eq("kept: the player's paid match payments, newest first", mine.map((c) => c.id), ["ch_new", "ch_old", "ch_no_user_own_customer"]);
  ok("ANOTHER PLAYER'S CHARGE ON THE SAME STRIPE CUSTOMER is dropped", !mine.some((c) => c.receipt_url === LINK_OTHER));
  eq("POSITIVE CONTROL: that charge is kept for the player it names", matchReceiptCharges(rows, OTHER, new Set()).map((c) => c.id), ["ch_other_same_customer"]);
  eq("a search hit with no customer of ours still needs to name the player", matchReceiptCharges([charge({ customer: null, metadata: { matchId: "1" } })], PLAYER, new Set()), []);
  const inv = membershipReceiptInvoices([
    invoice({ id: "in_own" }), invoice({ id: "in_other", userId: String(OTHER), hosted_invoice_url: LINK_INV_OTHER }),
    invoice({ id: "in_open", status: "open" }), invoice({ id: "in_zero", amount_paid: 0 }), invoice({ id: "in_no_user", userId: null, created: Math.floor(NOW / 1000) - 60 * 86400 }),
  ], PLAYER, own);
  eq("membership invoices: paid, with a link, naming this player (or unnamed on their own customer)", inv.map((i) => i.id), ["in_own", "in_no_user"]);
  ok("isStripeLink: only https on a stripe.com host", isStripeLink(LINK_A) && isStripeLink(LINK_INV) && !isStripeLink("http://pay.stripe.com/x") && !isStripeLink("https://stripe.com.evil.com/x") && !isStripeLink("https://evil.com/pay.stripe.com/") && !isStripeLink(null));

  const many = Array.from({ length: 300 }, (_, n) => charge({ id: `ch_${n}`, created: Math.floor(NOW / 1000) - n * 86400, metadata: { userId: String(PLAYER), matchId: String(1000 + n) } }));
  const items = buildReceiptItems(matchReceiptCharges(many, PLAYER, own), Array.from({ length: 40 }, (_, n) => invoice({ id: `in_${n}`, created: Math.floor(NOW / 1000) - n * 30 * 86400 })), new Map());
  eq("A PLAYER WITH HUNDREDS OF BOOKINGS is offered the newest few only", [items.filter((i) => i.kind === "match").length, items.filter((i) => i.kind === "membership").length], [RECEIPT_MATCH_CAP, RECEIPT_MEMBERSHIP_CAP]);
  eq("  refs run R1.. in order, match payments first", items.slice(0, 3).map((i) => `${i.ref}:${i.kind}`), ["R1:match", "R2:match", "R3:match"]);
}

const labels = new Map([[9001, { name: "Westlake 8v8", startDate: "2026-12-30T19:00:00.000Z" }]]);
const ITEMS: ReceiptItem[] = buildReceiptItems(
  matchReceiptCharges([charge({}), charge({ id: "ch_old", created: Math.floor(NOW / 1000) - 9 * 86400, receipt_url: LINK_B, amount: 1299, amount_refunded: 1299, metadata: { userId: String(PLAYER), matchId: "9000" } })], PLAYER, own),
  membershipReceiptInvoices([invoice({})], PLAYER, own), labels,
);
const READY: ReceiptAnswer = { kind: "ready", items: ITEMS };

console.log("\nWHAT THE MODEL IS GIVEN: THE PAYMENTS, NEVER A LINK:");
{
  const m = receiptsForModel(READY)!;
  ok("no link, and nothing from a link, in what the model reads", !/stripe\.com|TEST_A|TEST_INV|https?:/i.test(JSON.stringify(m)));
  ok("POSITIVE CONTROL: the items themselves do hold the links", ITEMS[0].url === LINK_A && ITEMS[2].url === LINK_INV);
  eq("each payment has a ref, what it is and the card amount", m.payments.map((p) => [p.ref, p.kind, p.what, p.card_amount, p.refunded]), [["R1", "match", "Westlake 8v8", "$12.99", null], ["R2", "match", "Match", "$12.99", "$12.99"], ["R3", "membership", "Membership", "$71.99", null]]);
  eq("a kickoff prints as it reads at the field (7:00 PM), not shifted", (m.payments[0] as { kickoff_local?: string | null }).kickoff_local, "Wed, Dec 30, 7:00 PM");
  ok("the model is told to say the link expires", m.say.includes(RECEIPT_OPEN_SOON));
  ok("a chat a person handles gets no payments and is told to send nothing", receiptsForModel({ kind: "person", reason: RECEIPT_NOT_OWN_PHONE })!.payments.length === 0 && /Send no reply/.test(receiptsForModel({ kind: "person", reason: "x" })!.say));
  eq("not asked: nothing in context", receiptsForModel(null), null);
  const base: DraftContextIn = { linked: true, ambiguous: false, firstName: "Jordan", city: "Austin", isMember: false, membership: null, creditsCents: 0, matchesPlayed: 3, strikes: null, matches: [], receipts: READY };
  const msgs: DraftMsg[] = [{ id: "m1", direction: "inbound", body: "Can I get a receipt for last night?", sent_at: new Date(NOW - H).toISOString() }];
  const req = buildDraftRequest({ playbook: "## 1. House rules", context: buildDraftContext(base), msgs, now: NOW });
  const body = JSON.stringify(toApiRequest(req));
  ok("THE REQUEST THAT LEAVES FOR THE MODEL carries no receipt link", !/stripe\.com|TEST_A|TEST_B|TEST_INV/.test(body));
  ok("POSITIVE CONTROL: that request does carry the payments list", body.includes("Westlake 8v8") && body.includes("R1"));
  const unconfirmed = buildDraftContext({ ...base, linked: false });
  ok("an unconfirmed account is never given the payments, whatever was worked out", unconfirmed.receipts?.payments.length === 0);
}

console.log("\nTHE CHECKS ON WHAT THE MODEL WROTE:");
{
  const good = `Here's your receipt for Wednesday's match at Westlake, $12.99 on your card: {receipt:R1}. ${RECEIPT_OPEN_SOON}`;
  eq("a reply with a placeholder from the list passes", receiptReplyProblem(READY, good), null);
  ok("it fits the auto-send word limit once the link is in", wordCount(fillReceiptLinks(good, READY)) <= REPLY_WORD_LIMIT);
  ok("a link the model wrote itself is refused", /Stripe link itself/.test(receiptReplyProblem(READY, `Here you go: ${LINK_OTHER}`) ?? ""));
  ok("  ...also with no receipt check behind the draft", /Stripe link itself/.test(receiptReplyProblem(null, "See https://pay.stripe.com/receipts/x") ?? ""));
  ok("a placeholder that isn't one of this player's payments is refused", /isn't one of this player's payments/.test(receiptReplyProblem(READY, "Here: {receipt:R9}") ?? ""));
  ok("a placeholder in a chat that can't be sent one is refused", /can't be sent one/.test(receiptReplyProblem({ kind: "person", reason: "x" }, "Here: {receipt:R1}") ?? ""));
  ok("a placeholder with no check behind it is refused", /no receipt check/.test(receiptReplyProblem(null, "Here: {receipt:R1}") ?? ""));
  ok("a misshapen placeholder is refused", /wrong shape/.test(receiptReplyProblem(READY, "Here: {receipt R1}") ?? ""));
  ok("more than 3 links is refused", /more than 3/.test(receiptReplyProblem({ kind: "ready", items: [...ITEMS, { ...ITEMS[0], ref: "R4" }] }, "{receipt:R1} {receipt:R2} {receipt:R3} {receipt:R4}") ?? ""));
  ok("\"tax\" is refused", /service fee/.test(receiptReplyProblem(READY, "The receipt shows $12.00 plus tax: {receipt:R1}") ?? ""));
  eq("POSITIVE CONTROL: \"service fee\" passes", receiptReplyProblem(READY, "The receipt shows $12.00 plus the service fee: {receipt:R1}"), null);
  for (const t of ["We emailed your receipt, and here it is too: {receipt:R1}", "It was sent to your email. {receipt:R1}", "Check your inbox for it, or use {receipt:R1}"]) {
    ok(`"emailed" is refused: ${t.slice(0, 32)}`, /not emailed/.test(receiptReplyProblem(READY, t) ?? ""));
  }
  ok("\"we never email anything\" is refused (refund emails exist)", /Refund emails exist/.test(receiptReplyProblem(READY, "We never email anything, so here it is: {receipt:R1}") ?? ""));
  eq("POSITIVE CONTROL: \"we don't email receipts\" is true and passes", receiptReplyProblem(READY, "We don't email receipts, so here it is: {receipt:R1}"), null);
  eq("a reply about something else, with no receipt check, is untouched", receiptReplyProblem(null, "The match starts at 7:00 PM."), null);

  eq("the link goes in where the placeholder was", fillReceiptLinks("A {receipt:R1} B {receipt:R3}", READY), `A ${LINK_A} B ${LINK_INV}`);
  let threw = false; try { fillReceiptLinks("A {receipt:R9}", READY); } catch { threw = true; }
  ok("a placeholder with no link throws: the draft fails, nothing half-filled goes out", threw);
  threw = false; try { fillReceiptLinks("A {receipt:R1}", { kind: "person", reason: "x" }); } catch { threw = true; }
  ok("  ...and so does one in a chat a person handles", threw);
  eq("the staff note names the payment and never the link", receiptNote(READY, receiptRefsIn(good)), "Receipt link read from Stripe just now: Westlake 8v8 Dec 30, 2026 $12.99");
  ok("  (no link in the note)", !/stripe\.com/.test(receiptNote(READY, ["R1", "R3"]) ?? ""));

  const out = (reply: string, over: Partial<DraftOutput> = {}): DraftOutput => ({
    reply, staff_notes: [], category: RECEIPT_CATEGORY, flags: [], offers_courtesy_credit: false, match_ids: [], reply_without_action: "", action: null,
    image_unreadable: false, city_guess: "", next_step: "answer", needs_person: "none", request_kind: "action", bot_question: null, ...over,
  });
  ok("guardDraft passes the good reply", guardDraft(out(good), { courtesy_credit_eligible: false, receipts: READY }).ok);
  ok("guardDraft refuses a model-written link on ANY draft, receipt or not", !guardDraft(out(`See ${LINK_OTHER}`, { category: "payment" }), { courtesy_credit_eligible: false }).ok);
  ok("guardDraft refuses a receipt reply that carries an action", !guardDraft(out(good, { action: { kind: "credit", amount_cents: 1200, reason: "x" }, reply_without_action: good }), { courtesy_credit_eligible: false, receipts: READY }).ok);
}

console.log("\nTHE DECISION: SENT ON ITS OWN ONLY WHEN THE PHONE IS THE ACCOUNT'S:");
{
  const on: AutoSendConfig = { auto_categories: [RECEIPT_CATEGORY, "booking"], action_categories: [], credit_cap_cents: 1500, hold_minutes: 3, enabled: true, shadow: false };
  const ctxIn: DraftContextIn = { linked: true, ambiguous: false, firstName: "Jordan", city: "Austin", isMember: false, membership: null, creditsCents: 0, matchesPlayed: 3, strikes: null, matches: [], receipts: READY };
  const dctx = (over: Partial<DecisionContext> = {}): DecisionContext => ({ context: buildDraftContext(ctxIn), windowClosed: false, staffOwns: false, receipts: READY, ...over });
  const sent = fillReceiptLinks(`Here's your receipt for Wednesday's match, $12.99 on your card: {receipt:R1}. ${RECEIPT_OPEN_SOON}`, READY);
  const draft = { reply: sent, category: RECEIPT_CATEGORY, flags: [] as string[], action: null, image_unreadable: false, next_step: "answer" as const, bot_question: null, request_kind: "action" as const, needs_person: "none" as const };
  eq("POSITIVE CONTROL: the account's own phone, category on: sent on its own", decideAutoSend(draft, dctx(), on).decision, "auto_send");
  ok("the dial lists receipt, so an admin can turn it on", AUTO_CATEGORIES.includes(RECEIPT_CATEGORY));
  ok("category not turned on: a person sends it", decideAutoSend(draft, dctx(), { ...on, auto_categories: ["booking"] }).decision === "human");
  for (const reason of [RECEIPT_NOT_OWN_PHONE, RECEIPT_NO_ACCOUNT, RECEIPT_MANY_ACCOUNTS, RECEIPT_UNREADABLE]) {
    const d = decideAutoSend(draft, dctx({ receipts: { kind: "person", reason } }), on);
    eq(`a person: ${reason.slice(9, 60)}`, [d.decision, d.reason], ["human", reason]);
    eq("  nothing goes out, not the escalation line, not a bot question", handoffPlan(draft, d, { windowClosed: false, staffOwns: false, agentOff: false })?.kind, "silent");
  }
  // A RECEIPT REPLY WITH NO RECEIPT LINK IS NEVER SENT BY THE BOT (Ryan, 2027-01-01).
  {
    const silent = (d: ReturnType<typeof decideAutoSend>, dr: typeof draft) => handoffPlan(dr, d, { windowClosed: false, staffOwns: false, agentOff: false })?.kind;
    const noLink = { ...draft, reply: "I can't find a card payment for that match on your account." };
    const nl = decideAutoSend(noLink, dctx(), on);
    eq("NO MATCHING PAYMENT, and the bot says so: not sent, a person answers", [nl.decision, nl.reason], ["human", RECEIPT_NO_LINK]);
    eq("  nothing goes out", silent(nl, noLink), "silent");
    const esc = decideAutoSend({ ...draft, reply: "", next_step: "escalate" as const }, dctx(), on);
    eq("NO MATCHING PAYMENT, and the bot escalates as told: a person, and no reply to send", [esc.decision, handoffPlan({ ...draft, reply: "", next_step: "escalate" as const }, esc, { windowClosed: false, staffOwns: false, agentOff: false })?.kind !== "escalate"], ["human", true]);
    const empty = decideAutoSend(noLink, dctx({ receipts: { kind: "ready", items: [] } }), on);
    eq("the player has no card payments at all: still a person", empty.reason, RECEIPT_NO_LINK);
    eq("A RECEIPT REPLY WITH NO LINK, filed under another category: the same", decideAutoSend({ ...noLink, category: "payment", request_kind: "question" as const }, dctx(), on).reason, RECEIPT_NO_LINK);
    eq("  and one the model filed as receipt with no receipt check behind it", decideAutoSend(noLink, dctx({ receipts: null }), on).decision, "human");
    eq("a reply carrying a Stripe link that isn't this player's is never sent", decideAutoSend({ ...draft, reply: `Here: ${LINK_OTHER}` }, dctx(), on).reason, RECEIPT_FOREIGN_LINK);
    eq("POSITIVE CONTROL: the player's own link, with the sentence's full stop right after it, sends", decideAutoSend({ ...draft, reply: `Your receipt: ${LINK_A}.` }, dctx(), on).decision, "auto_send");

    // THE ONE EXCEPTION: paid fully with credit, confirmed from the booking data, for the one match the reply names.
    const booking = (over: Partial<DraftContextIn["matches"][number]>) => ({ name: "Parmer 8v8", startDate: "2026-12-29T19:00:00.000Z", startDateUtc: "2026-12-30T01:00:00.000Z", state: "played", price: 1200, charged: 0, creditUsed: 1200, playerCancelledAt: null, matchId: 9100, activeSpots: 1, bookingRows: 1, ...over });
    const withMatches = (ms: DraftContextIn["matches"]) => dctx({ context: buildDraftContext({ ...ctxIn, matches: ms }) });
    const creditReply = { ...draft, reply: "That spot was paid with MatchDay credit, so there was no card charge and there's no card receipt for it.", match_ids: [9100] };
    eq("PAID FULLY WITH CREDIT, confirmed: the credit answer sends on its own", decideAutoSend(creditReply, withMatches([booking({})]), on).decision, "auto_send");
    eq("  credit covering more than the price still counts", decideAutoSend(creditReply, withMatches([booking({ creditUsed: 1500 })]), on).decision, "auto_send");
    eq("PAID PARTLY WITH CREDIT: the no-link credit answer is not sent", decideAutoSend(creditReply, withMatches([booking({ charged: 650, creditUsed: 600 })]), on).reason, RECEIPT_NO_LINK);
    eq("  ...the partly-credit reply that carries the card receipt link does send", decideAutoSend({ ...draft, reply: `Your receipt shows the $6.50 charged to your card: ${LINK_A}. ${RECEIPT_OPEN_SOON}`, match_ids: [9100] }, withMatches([booking({ charged: 650, creditUsed: 600 })]), on).decision, "auto_send");
    eq("  credit that covers only part with $0.00 on the card (a free or promo spot): not confirmed", decideAutoSend(creditReply, withMatches([booking({ creditUsed: 600 })]), on).reason, RECEIPT_NO_LINK);
    eq("CREDIT THAT CAN'T BE CONFIRMED, what was paid isn't known: a person", decideAutoSend(creditReply, withMatches([booking({ charged: null, creditUsed: null })]), on).reason, RECEIPT_NO_LINK);
    eq("  the credit used isn't known", decideAutoSend(creditReply, withMatches([booking({ creditUsed: null })]), on).reason, RECEIPT_NO_LINK);
    eq("  the price isn't known", decideAutoSend(creditReply, withMatches([booking({ price: null })]), on).reason, RECEIPT_NO_LINK);
    eq("  the reply names no match", decideAutoSend({ ...creditReply, match_ids: [] }, withMatches([booking({})]), on).reason, RECEIPT_NO_LINK);
    eq("  the reply names a match that isn't the player's", decideAutoSend({ ...creditReply, match_ids: [555] }, withMatches([booking({})]), on).reason, RECEIPT_NO_LINK);
    eq("  the reply names two matches", decideAutoSend({ ...creditReply, match_ids: [9100, 9101] }, withMatches([booking({}), booking({ matchId: 9101 })]), on).reason, RECEIPT_NO_LINK);
    eq("  the named match was paid by card, though another one was paid with credit", decideAutoSend({ ...creditReply, match_ids: [9101] }, withMatches([booking({}), booking({ matchId: 9101, charged: 1299, creditUsed: 0 })]), on).reason, RECEIPT_NO_LINK);
    eq("  a confirmed credit booking doesn't let a different no-link reply through", decideAutoSend({ ...noLink, match_ids: [9100] }, withMatches([booking({})]), on).reason, RECEIPT_NO_LINK);
    eq("paidFullyWithCredit reads the booking, and unknown is no", [paidFullyWithCredit({ match_id: 1, match_price: "$12.00", paid: "$0.00", credit_used: "$12.00" }), paidFullyWithCredit({ match_id: 1, match_price: "$12.00", paid: null, credit_used: "$12.00" }), paidFullyWithCredit({ match_id: 1, match_price: "$12.00", paid: "$0.00", credit_used: null }), paidFullyWithCredit({ match_id: 1, match_price: "$0.00", paid: "$0.00", credit_used: "$0.00" })], [true, false, false, false]);
    ok("the model is shown what each booking used in credit", buildDraftContext({ ...ctxIn, matches: [booking({})] }).recent_matches[0].credit_used === "$12.00");
  }

  // A MEMBERSHIP RECEIPT is a person's to send (Ryan, 2027-01-01): links are for match payments only.
  for (const q of ["Can I get a receipt for my membership?", "I need an invoice for the monthly charge for work", "receipt for my subscription please", "necesito el recibo de mi membresía"]) {
    eq(`a membership receipt ask: "${q.slice(0, 36)}"`, asksForMembershipReceipt(q), true);
    const d = decideAutoSend(draft, dctx({ msgs: [{ id: "m9", direction: "inbound", body: q, sent_at: new Date(NOW - H).toISOString() }] }), on);
    eq("  goes to a person whatever the bot drafted (here: a reply carrying a link)", [d.decision, d.reason], ["human", MEMBERSHIP_RECEIPT_REASON]);
    eq("  and nothing goes out", handoffPlan(draft, d, { windowClosed: false, staffOwns: false, agentOff: false })?.kind, "silent");
  }
  eq("POSITIVE CONTROL: a match receipt ask is not one, even from a member", [asksForMembershipReceipt("Can I get a receipt for last night's match?"), asksForMembershipReceipt("I'm a member, can I get the receipt for Tuesday's match?"), asksForMembershipReceipt("how much is a membership?")], [false, false, false]);
  const invoiceReply = { ...draft, reply: `Here it is: ${LINK_INV}` };
  eq("a reply carrying an invoice link never sends, however it got there", decideAutoSend(invoiceReply, dctx(), on).reason, MEMBERSHIP_RECEIPT_REASON);
  eq("  nor one carrying the invoice-style receipt link", decideAutoSend({ ...draft, reply: "Here: https://pay.stripe.com/receipts/invoices/TEST_X?s=ap" }, dctx(), on).reason, MEMBERSHIP_RECEIPT_REASON);
  // A QUESTION ABOUT A TAX LINE goes to a person, whatever the model drafted and whatever category it chose.
  const taxMsgs = (body: string): DraftMsg[] => [{ id: "t1", direction: "inbound", body, sent_at: new Date(NOW - H).toISOString() }];
  for (const q of ["Why does my receipt say Total excluding tax?", "What is the VAT - TX line on my invoice?", "Is that extra $3.75 a tax?", "por que me cobran impuestos?"]) {
    const d = decideAutoSend({ ...draft, category: "payment", request_kind: "question", reply: "That line is our service fee." }, dctx({ receipts: null, msgs: taxMsgs(q) }), on);
    eq(`a tax question goes to a person: "${q.slice(0, 40)}"`, [d.decision, d.reason], ["human", TAX_QUESTION_REASON]);
    eq("  and nothing goes out", handoffPlan({ ...draft, category: "payment" }, d, { windowClosed: false, staffOwns: false, agentOff: false })?.kind, "silent");
  }
  eq("POSITIVE CONTROL: the same receipt ask with no tax in it still sends", decideAutoSend(draft, dctx({ msgs: taxMsgs("Can I get my receipt for last night?") }), on).decision, "auto_send");
  eq("\"taxi\" and \"text\" are not tax", [asksAboutTax("I took a taxi there"), asksAboutTax("text me the details"), asksAboutTax("is there sales tax?")], [false, false, true]);
  const other = decideAutoSend({ ...draft, category: "booking", reply: "What's the phone number on your MatchDay account?" }, dctx({ receipts: { kind: "person", reason: RECEIPT_NO_ACCOUNT } }), on);
  eq("A RECEIPT ASK THE MODEL FILED UNDER ANOTHER CATEGORY still sends nothing (no asking for a phone number)", other.decision, "human");
  eq("a receipt draft with no receipt check behind it: a person", decideAutoSend(draft, dctx({ receipts: null }), on).reason, RECEIPT_NOT_RUN);
  eq("a receipt draft on an unconfirmed account: a person", decideAutoSend(draft, dctx({ context: buildDraftContext({ ...ctxIn, linked: false }) }), on).reason, RECEIPT_NO_ACCOUNT);
  eq("POSITIVE CONTROL: with no receipt ask, an ordinary booking answer still sends", decideAutoSend({ ...draft, category: "booking", reply: "Yes, you can book in the app." }, dctx({ receipts: null }), on).decision, "auto_send");
}

// ── the whole run, on fakes ──────────────────────────────────────────────────────────────────
type Fake = { deps: DraftDeps; calls: { model: DraftRequest[]; inserts: NewDraftRow[]; stripe: number[]; phone: number; after: { receipts: ReceiptAnswer | null | undefined }[] } };
function fake(over: Partial<DraftDeps> & { ask?: string; modelReply?: string; category?: string; nextStep?: string } = {}): Fake {
  const calls: Fake["calls"] = { model: [], inserts: [], stripe: [], phone: 0, after: [] };
  const deps: DraftDeps = {
    threadId: "t1", requestedBy: null, regenerate: false, now: () => NOW, hasKey: true,
    loadThread: async () => ({ channel: "whatsapp", player_id: PLAYER, match_ambiguous: false, account_confirmed: false }),
    countAccounts: async () => 1,
    findAccountsByPhone: async () => [],
    accountsOnThreadPhone: async () => { calls.phone++; return [{ id: PLAYER }]; },
    loadReceipts: async (playerId) => { calls.stripe.push(playerId); return ITEMS; },
    priorCategory: async () => null,
    loadExampleMessages: async () => [],
    appliedActions: async () => [],
    loadMessages: async () => [{ id: "m1", direction: "inbound", body: over.ask ?? "Can I get a receipt for last night's match?", sent_at: new Date(NOW - H).toISOString() }],
    latestDraftFor: async () => null,
    supersedePending: async () => {},
    monthSpendUsd: async () => 0,
    loadContext: async () => ({ ctx: { linked: true, ambiguous: false, firstName: "Jordan", city: "Austin", isMember: false, membership: null, creditsCents: 0, matchesPlayed: 3, strikes: null, matches: [] }, keys: ["account"] }),
    loadScheduleRows: async () => [],
    playbook: () => ({ text: "## 1. House rules", version: "test" }),
    callModel: async (req) => {
      calls.model.push(req);
      return {
        text: JSON.stringify({
          reply: over.modelReply ?? `Here's your receipt for Wednesday's match at Westlake, $12.99 on your card: {receipt:R1}. ${RECEIPT_OPEN_SOON}`,
          staff_notes: [], category: over.category ?? RECEIPT_CATEGORY, flags: [], offers_courtesy_credit: false, next_step: over.nextStep ?? "answer", request_kind: "action",
        }),
        stopReason: "end_turn", usage: { input_tokens: 9000, output_tokens: 300 },
      };
    },
    insertDraft: async (row) => { calls.inserts.push(row); return { id: `d${calls.inserts.length}`, created_at: new Date(NOW).toISOString() }; },
    afterDraft: async (d) => { calls.after.push({ receipts: d.receipts }); },
    ...over,
  };
  return { deps, calls };
}

async function main() {
  console.log("\nTHE WHOLE RUN: A RECEIPT ASK FROM THE ACCOUNT'S OWN PHONE:");
  {
    const f = fake();
    const r = await runDraft(f.deps);
    eq("a draft is made", r.status, "ok");
    eq("Stripe is read once, for the linked player", f.calls.stripe, [PLAYER]);
    const row = f.calls.inserts[0];
    ok("the stored reply carries the player's own link", !!row.draft_text?.includes(LINK_A));
    ok("  and no other link, and no placeholder", !row.draft_text?.includes(LINK_B) && !row.draft_text?.includes(LINK_INV) && !/\{receipt/.test(row.draft_text ?? ""));
    ok("the staff note names the payment, not the link", /Receipt link read from Stripe just now: Westlake 8v8/.test(row.staff_notes ?? "") && !/stripe\.com/.test(row.staff_notes ?? ""));
    ok("what was sent to the model has no link in it", !/stripe\.com|TEST_A/.test(JSON.stringify(toApiRequest(f.calls.model[0]))));
    ok("POSITIVE CONTROL: it does have the payments list", JSON.stringify(toApiRequest(f.calls.model[0])).includes("Westlake 8v8"));
    ok("the context keys say how many payments were offered, never a link", row.context_keys.includes("receipts:3") && !row.context_keys.some((k) => /stripe/.test(k)));
    eq("the decision is handed the receipt answer", f.calls.after[0]?.receipts?.kind, "ready");
  }

  console.log("\nTHE WHOLE RUN: WRONG NUMBER AND UNLINKED CHAT:");
  {
    const told = fake({ accountsOnThreadPhone: async () => [{ id: OTHER }], modelReply: "", nextStep: "escalate" });
    await runDraft(told.deps);
    eq("WRONG NUMBER: Stripe is never read", told.calls.stripe, []);
    eq("  the decision is told a person sends it", told.calls.after[0]?.receipts, { kind: "person", reason: RECEIPT_NOT_OWN_PHONE });
    const wrong = fake({ accountsOnThreadPhone: async () => [{ id: OTHER }] });
    await runDraft(wrong.deps);
    eq("  (Stripe is not read when the model ignores that, either)", wrong.calls.stripe, []);
    ok("  a placeholder the model wrote anyway fails the draft: no link can be filled", wrong.calls.inserts[0].outcome === "failed" && !/stripe\.com/.test(wrong.calls.inserts[0].draft_text ?? ""));
    ok("  the model was given no payments", !JSON.stringify(toApiRequest(wrong.calls.model[0])).includes("Westlake 8v8"));

    const typed = fake({
      ask: "My number is 512-555-0100, send me my receipt",
      loadThread: async () => ({ channel: "whatsapp", player_id: PLAYER, match_ambiguous: false, account_confirmed: true }),
      findAccountsByPhone: async () => [{ id: PLAYER, first_name: "Jordan" }],
      accountsOnThreadPhone: async () => [],
      modelReply: "", nextStep: "escalate",
    });
    await runDraft(typed.deps);
    eq("A PHONE NUMBER TYPED IN THE CHAT proves nothing: Stripe is never read", typed.calls.stripe, []);
    eq("  a person sends it", typed.calls.after[0]?.receipts, { kind: "person", reason: RECEIPT_NOT_OWN_PHONE });
    ok("  the staff note says why", (typed.calls.inserts[0].staff_notes ?? "").includes(RECEIPT_NOT_OWN_PHONE));

    const unlinked = fake({ loadThread: async () => ({ channel: "whatsapp", player_id: null, match_ambiguous: false, account_confirmed: false }), accountsOnThreadPhone: async () => [], modelReply: "", nextStep: "escalate" });
    await runDraft(unlinked.deps);
    eq("UNLINKED CHAT: Stripe is never read", unlinked.calls.stripe, []);
    eq("  a person sends it", unlinked.calls.after[0]?.receipts, { kind: "person", reason: RECEIPT_NO_ACCOUNT });

    const many = fake({ accountsOnThreadPhone: async () => [{ id: PLAYER }, { id: OTHER }], modelReply: "", nextStep: "escalate" });
    await runDraft(many.deps);
    eq("A NUMBER ON TWO ACCOUNTS: Stripe is never read, a person sends it", [many.calls.stripe, many.calls.after[0]?.receipts], [[], { kind: "person", reason: RECEIPT_MANY_ACCOUNTS }]);

    const down = fake({ loadReceipts: async () => { throw new Error("Stripe is down"); }, modelReply: "", nextStep: "escalate" });
    await runDraft(down.deps);
    eq("Stripe unreadable: a person sends it, nothing is retried", down.calls.after[0]?.receipts, { kind: "person", reason: RECEIPT_UNREADABLE });

    const member = fake({ ask: "Can I get a receipt for my membership charge this month?", modelReply: "", nextStep: "escalate" });
    await runDraft(member.deps);
    eq("A MEMBERSHIP RECEIPT ASK: Stripe is never read, even from the account's own phone", member.calls.stripe, []);
    eq("  a person sends it", member.calls.after[0]?.receipts, { kind: "person", reason: MEMBERSHIP_RECEIPT_REASON });
    ok("  the model was given no payments", !JSON.stringify(toApiRequest(member.calls.model[0])).includes("Westlake 8v8"));

    const noAsk = fake({ ask: "What time is the match tonight?", modelReply: "It starts tonight, check the app for the time.", category: "logistics" });
    await runDraft(noAsk.deps);
    eq("NOT A RECEIPT ASK: no phone check and no Stripe read at all", [noAsk.calls.phone, noAsk.calls.stripe.length], [0, 0]);

    const stray = fake({ modelReply: `Here it is: ${LINK_OTHER}` });
    await runDraft(stray.deps);
    ok("a link the model wrote itself never reaches a draft that can be sent", stray.calls.inserts[0].outcome === "failed" && !(stray.calls.inserts[0].draft_text ?? "").includes(LINK_OTHER));
  }

  console.log("\nA BUSY NIGHT: 200 PLAYERS ASK AT ONCE:");
  {
    const runs = await Promise.all(Array.from({ length: 200 }, (_, n) => {
      const id = 1000 + n;
      const link = `https://pay.stripe.com/receipts/payment/TEST_PLAYER_${id}_END`;
      const f = fake({
        loadThread: async () => ({ channel: "whatsapp", player_id: id, match_ambiguous: false, account_confirmed: false }),
        accountsOnThreadPhone: async () => [{ id }],
        loadReceipts: async (playerId) => { f.calls.stripe.push(playerId); return [{ ...ITEMS[0], url: `https://pay.stripe.com/receipts/payment/TEST_PLAYER_${playerId}_END` }]; },
      });
      return runDraft(f.deps).then(() => ({ id, link, f }));
    }));
    ok("every player gets their own link and nobody else's", runs.every((r) => { const t = r.f.calls.inserts[0].draft_text ?? ""; return t.includes(r.link) && (t.match(/TEST_PLAYER_/g) ?? []).length === 1; }));
    eq("one Stripe read per ask", runs.every((r) => r.f.calls.stripe.length === 1 && r.f.calls.stripe[0] === r.id), true);
  }

  console.log("\nTHE PLAYBOOK AND THE INSTRUCTIONS:");
  {
    const pb = playbookForModel(readFileSync("docs/support/PLAYBOOK.md", "utf8"));
    const start = pb.indexOf("### 2.12b Receipts and invoices");
    ok("POSITIVE CONTROL: the playbook sent to the model has the receipts section", start > 0);
    const sec = pb.slice(start, pb.indexOf("\n### ", start + 10));
    ok("  a typed phone number or email is never proof", /typed in the chat is never proof/.test(sec));
    ok("  a spot paid with credit has no card receipt", /paid fully with MatchDay credit has no card receipt/.test(sec));
    ok("  the link expires and the player is told", /The link expires/.test(sec));
    ok("  never \"emailed\", and never \"we never email anything\"", /Never say a receipt was emailed/.test(sec) && /refund does send an email/.test(sec));
    ok("  no example answer in it says a receipt was emailed", !sec.split("\n").filter((l) => l.startsWith(">")).some((l) => /e-?mail/i.test(l)));
    ok("  a membership receipt goes to a person and is never promised", /A membership receipt or invoice goes to a person/.test(sec) && /never\s+promise one/.test(sec));
    ok("  and nothing in it still says the bot sends a membership invoice", !/Stripe invoice for a membership charge/.test(sec) && !/that month's membership charge/.test(sec));
    ok("the instructions say match payments only", /RECEIPTS are for MATCH PAYMENTS ONLY/.test(DRAFT_INSTRUCTIONS));
    ok("what the model reads about receipts says membership goes to a person", /Membership charges are not here/.test(receiptsForModel(READY)!.say));
    ok("  a receipt reply with no link goes to a person, except the confirmed credit answer", /reply with no receipt link in it is never sent by the bot/.test(sec));
    ok("  a tax line question goes to a person, and a company-name invoice is never promised", /asks about a tax line[\s\S]{0,80}goes to\s+a person/.test(sec) && /Never promise one/.test(sec));
    ok("the instructions say the same about a tax line", /A TAX LINE:/.test(DRAFT_INSTRUCTIONS) && /never say whether it is or isn't a tax/.test(DRAFT_INSTRUCTIONS));
    ok("  no example answer in it says tax", !sec.split("\n").filter((l) => l.startsWith(">")).some((l) => /\btax/i.test(l)));
    ok("the instructions tell the model the link is only ever a placeholder", /\{receipt:REF\}/.test(DRAFT_INSTRUCTIONS) && /Never write a link yourself/.test(DRAFT_INSTRUCTIONS));
  }

  /* THE RUNNER READS THIS LINE. A suite with no summary is reported as ZERO ASSERTIONS and fails. */
  console.log(`\nreceipts: ${pass} passed, ${fails.length} failed`);
  if (fails.length) { for (const f of fails) console.log(`  FAILED: ${f}`); process.exit(1); }
}
main().catch((e) => { console.error(e); process.exit(1); });
