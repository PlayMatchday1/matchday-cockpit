// A BOT CREDIT IS FOR ONE MATCH (Ryan, 2026-12-31): src/lib/creditMatch.ts and its checks in the draft guard,
// the auto-send decision and the write.
//
//   NODE_OPTIONS="--conditions=react-server" npx tsx scripts/credit-match-test.ts
//
// WHY THIS IS A SUITE. A credit is money on a player's account. The gap it closes let a player be credited for
// an upcoming match and keep the spot, because a credit was matched to a match by price. Everything here runs
// on fakes: no MatchDay API, no database, no model.
import {
  bookingFor, creditWriteRefusal, promisesCredit, STILL_BOOKED, SEVERAL_SPOTS, ALREADY_CREDITED, BOOKING_UNREADABLE, CREDIT_NEEDS_MATCH,
  NOT_ON_ROSTER, PLAYED_NOT_CUT_SHORT, CREDIT_SINCE, type CreditWriteFacts, type RosterRow,
} from "../src/lib/creditMatch";
import {
  buildDraftContext, guardDraft, decideAutoSend, parseDraftOutput, DRAFT_OUTPUT_SCHEMA, DRAFT_INSTRUCTIONS, NOT_AUTO_CREDIT,
  type AutoSendConfig, type DecisionContext, type DraftContextIn, type DraftMatchIn, type DraftOutput,
} from "../src/lib/aiDraftModel";
import { applyDraftAction, type ActionIO } from "../src/lib/aiDraftAction";
import { processHold, type HoldIO, type HoldRow } from "../src/lib/aiDraftAuto";
import { readFileSync } from "node:fs";
import { playbookForModel } from "../src/lib/aiDraftPlaybook";

let pass = 0;
const fails: string[] = [];
const ok = (name: string, cond: boolean, detail = "") => { if (cond) { pass++; console.log(`  ok  ${name}`); } else { fails.push(name); console.log(`  FAILED  ${name} ${detail}`); } };
const eq = (name: string, got: unknown, want: unknown) => ok(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);

const NOW = Date.parse("2026-12-31T18:00:00Z");
const H = 3600e3;
const P = 42;
const future = new Date(NOW + 20 * H).toISOString();
const past = new Date(NOW - 20 * H).toISOString();
const row = (over: Partial<RosterRow> = {}): RosterRow => ({ userId: P, isCancelled: false, paidStatus: "PAID", refunded: false, ...over });

console.log("\nTHE PLAYER'S BOOKING ON ONE MATCH:");
{
  eq("one live spot", bookingFor([row(), row({ userId: 7 })], P), { spots: 1, rows: 1, refunded: false });
  eq("cancelled: no spot, one row", bookingFor([row({ isCancelled: true })], P), { spots: 0, rows: 1, refunded: false });
  eq("REBOOKED after cancelling: the live row counts, and there are two rows", bookingFor([row({ isCancelled: true }), row()], P), { spots: 1, rows: 2, refunded: false });
  eq("a guest is a row under the host: two spots", bookingFor([row(), row()], P), { spots: 2, rows: 2, refunded: false });
  eq("an unfinished checkout (WAITING) holds no spot and is not a row", bookingFor([row({ paidStatus: "WAITING" }), row({ paidStatus: "WAITING" })], P), { spots: 0, rows: 0, refunded: false });
  eq("MatchDay's own refund mark is carried", bookingFor([row({ isCancelled: true, refunded: true })], P).refunded, true);
  eq("someone else's rows are not theirs", bookingFor([row({ userId: 7 })], P), { spots: 0, rows: 0, refunded: false });
}

console.log("\nRIGHT BEFORE THE WRITE (creditWriteRefusal):");
{
  const f = (over: Partial<CreditWriteFacts> = {}): CreditWriteFacts => ({ matchId: 9001, booking: { spots: 0, rows: 1, refunded: false }, startUtc: future, cutShort: false, creditedBefore: false, creditSinceCancel: false, now: NOW, ...over });
  eq("POSITIVE CONTROL: cancelled, one spot, never credited: the credit may be written", creditWriteRefusal(f()), null);
  eq("STILL BOOKED in a match that hasn't started: no credit", creditWriteRefusal(f({ booking: { spots: 1, rows: 1, refunded: false } })), STILL_BOOKED);
  eq("REBOOKED after cancelling: no credit (two rows, so a person)", creditWriteRefusal(f({ booking: { spots: 1, rows: 2, refunded: false } })), SEVERAL_SPOTS);
  eq("A FAILED READ: no credit, a person", creditWriteRefusal(f({ booking: null })), BOOKING_UNREADABLE);
  eq("  the start couldn't be read: the same", creditWriteRefusal(f({ startUtc: null })), BOOKING_UNREADABLE);
  eq("  whether it was credited before couldn't be read: the same", creditWriteRefusal(f({ creditedBefore: null })), BOOKING_UNREADABLE);
  eq("  the credit history couldn't be read: the same", creditWriteRefusal(f({ creditSinceCancel: null })), BOOKING_UNREADABLE);
  eq("a credit that names no match (a draft from before this change)", creditWriteRefusal(f({ matchId: null })), CREDIT_NEEDS_MATCH);
  eq("ALREADY CREDITED by a draft's credit", creditWriteRefusal(f({ creditedBefore: true })), ALREADY_CREDITED);
  eq("ALREADY CREDITED by the app (the row is marked refunded)", creditWriteRefusal(f({ booking: { spots: 0, rows: 1, refunded: true } })), ALREADY_CREDITED);
  eq("a credit added by hand after the cancel: a person checks", creditWriteRefusal(f({ creditSinceCancel: true })), CREDIT_SINCE);
  eq("several spots, all cancelled: a person", creditWriteRefusal(f({ booking: { spots: 0, rows: 2, refunded: false } })), SEVERAL_SPOTS);
  eq("several spots, still booked: a person, not \"cancel in the app\"", creditWriteRefusal(f({ booking: { spots: 2, rows: 2, refunded: false } })), SEVERAL_SPOTS);
  eq("no booking on that match at all: a person", creditWriteRefusal(f({ booking: { spots: 0, rows: 0, refunded: false } })), NOT_ON_ROSTER);
  eq("played, kept the spot, marked cut short: the credit stands", creditWriteRefusal(f({ booking: { spots: 1, rows: 1, refunded: false }, startUtc: past, cutShort: true })), null);
  eq("played, kept the spot, NOT marked cut short: a person (bad hosting is never automatic)", creditWriteRefusal(f({ booking: { spots: 1, rows: 1, refunded: false }, startUtc: past })), PLAYED_NOT_CUT_SHORT);
}

// ── the draft guard and the decision ─────────────────────────────────────────────────────────
const match = (over: Partial<DraftMatchIn>): DraftMatchIn => ({
  name: "Westlake 8v8", startDate: "2027-01-01T14:00:00.000Z", startDateUtc: future, state: "player_cancelled", price: 1200, charged: 1299,
  playerCancelledAt: new Date(NOW - 2 * H).toISOString(), matchId: 9001, activeSpots: 0, bookingRows: 1, ...over,
});
const ctxIn = (matches: DraftMatchIn[], over: Partial<DraftContextIn> = {}): DraftContextIn => ({
  linked: true, ambiguous: false, firstName: "Jordan", city: "Austin", isMember: false, membership: null, creditsCents: 0, matchesPlayed: 3,
  strikes: { active: 0, limit: 4, suspended: false }, matches, priorCourtesyCredit: false, nowMs: NOW, ...over,
});
const out = (matchId: number | null, over: Partial<DraftOutput> = {}): DraftOutput => ({
  reply: "We've added a one-time credit of $12.00 to your account, it'll apply to your next booking.", reply_without_action: "Normally we need 24 hours notice for a credit.",
  staff_notes: [], category: "player_cancel", flags: [], offers_courtesy_credit: true, match_ids: [], image_unreadable: false, city_guess: "",
  next_step: "answer", needs_person: "none", request_kind: "action", bot_question: null,
  action: { kind: "credit", amount_cents: 1200, reason: "late cancel, first courtesy", match_id: matchId }, ...over,
});
const guard = (o: DraftOutput, c: DraftContextIn) => { const context = buildDraftContext(c); return guardDraft(o, { courtesy_credit_eligible: context.courtesy_credit_eligible, context }); };
const on: AutoSendConfig = { auto_categories: ["player_cancel", "needs_credit", "match_cancelled"], action_categories: ["player_cancel", "needs_credit", "match_cancelled"], credit_cap_cents: 1500, hold_minutes: 3, enabled: true, shadow: false };
const decide = (o: DraftOutput, c: DraftContextIn) => decideAutoSend(o, { context: buildDraftContext(c), windowClosed: false, staffOwns: false } as DecisionContext, on);
const errOf = (r: ReturnType<typeof guard>) => (r.ok ? "" : r.error);

console.log("\nCANCELLED: THE ONE COURTESY CREDIT STILL WORKS:");
{
  const c = ctxIn([match({})]);
  ok("POSITIVE CONTROL: a late cancel, named by its match id, passes the guard", guard(out(9001), c).ok, errOf(guard(out(9001), c)));
  eq("  and the bot gives it on its own", decide(out(9001), c).decision, "auto_send_with_action");
  ok("what the model reads carries the match id and the booking", (() => { const m = buildDraftContext(c).recent_matches[0]; return m.match_id === 9001 && m.still_booked === false && m.spots_booked === 1 && m.already_credited === false; })());
  ok("a credit that names no match fails the guard", /must name its match/.test(errOf(guard(out(null), c))));
  ok("  and goes to a person", /must name its match/.test(decide(out(null), c).reason));
  ok("a credit naming a match that isn't the player's fails", /isn't one of this player's matches/.test(errOf(guard(out(777), c))));
  ok("one courtesy per account is unchanged: a second is refused", !guard(out(9001), ctxIn([match({})], { priorCourtesyCredit: true })).ok);
  ok("the cap is unchanged: never more than what was paid", /paid less than/.test(errOf(guard(out(9001), ctxIn([match({ charged: 600 })])))));
  eq("a cancel over 24 hours out is still not a courtesy", guard(out(9001), ctxIn([match({ playerCancelledAt: new Date(NOW - 30 * H).toISOString(), startDateUtc: new Date(NOW + 10 * H).toISOString() })])).ok, false);
}

console.log("\nSTILL BOOKED IN A MATCH THAT HASN'T STARTED: NO CREDIT, NO PROMISE:");
{
  const booked = ctxIn([match({ state: "upcoming", playerCancelledAt: null, activeSpots: 1 })]);
  eq("the context says so", buildDraftContext(booked).recent_matches[0].still_booked, true);
  ok("a needs_credit credit for it fails the guard (THE GAP: it used to pass on price)", /still has a spot/.test(errOf(guard(out(9001, { category: "needs_credit", offers_courtesy_credit: false }), booked))));
  ok("a player_cancel credit for it fails too", /still has a spot/.test(errOf(guard(out(9001), booked))));
  eq("the bot never gives it on its own", decide(out(9001, { category: "needs_credit", offers_courtesy_credit: false }), booked), { decision: "human", reason: STILL_BOOKED });
  const tell = out(null, { action: null, reply_without_action: "", offers_courtesy_credit: false, reply: "You're still booked in that match. Cancel it in the app first (open the match and tap Cancel Registration), then message us back." });
  ok("POSITIVE CONTROL: telling them to cancel in the app first passes", guard(tell, booked).ok, errOf(guard(tell, booked)));
  const promise = { ...tell, reply: "Cancel your spot in the app and we'll add the credit to your account right after." };
  ok("promising the credit does not", /promised a credit/.test(errOf(guard(promise, booked))));
  for (const t of ["Once you cancel, you'll get a credit.", "Cancel it and the credit will be on your account.", "We can issue a credit once you cancel."]) eq(`a promise: "${t}"`, promisesCredit(t), true);
  for (const t of ["Cancel it in the app first, then message us back.", "Our cancellation window is 24 hours before kickoff."]) eq(`not a promise: "${t}"`, promisesCredit(t), false);
  ok("POSITIVE CONTROL: the same promise is fine when nothing is still booked (the no-action reply of a real credit)", guard({ ...promise, category: "booking" }, ctxIn([match({})])).ok);
  const unknown = ctxIn([match({ activeSpots: null, bookingRows: null })]);
  ok("a booking that isn't known is never credited on a guess", /isn't known/.test(errOf(guard(out(9001), unknown))) && decide(out(9001), unknown).decision === "human");
}

console.log("\nREBOOKED AFTER CANCELLING:");
{
  // The history still says "they cancelled" (a cancelled row exists), but a live row holds a spot.
  const re = ctxIn([match({ state: "player_cancelled", activeSpots: 1, bookingRows: 2 })]);
  eq("the context says still booked, whatever the history row says", buildDraftContext(re).recent_matches[0].still_booked, true);
  ok("the credit fails the guard", /still has a spot/.test(errOf(guard(out(9001), re))));
  eq("and the bot never gives it", decide(out(9001), re).decision, "human");
}

console.log("\nTWO MATCHES AT THE SAME PRICE, ONLY ONE CANCELLED:");
{
  const cancelled = match({ matchId: 9001, name: "Westlake 8v8" });
  const upcoming = match({ matchId: 9002, name: "Parmer 8v8", state: "upcoming", playerCancelledAt: null, activeSpots: 1 });
  const c = ctxIn([upcoming, cancelled]);
  ok("POSITIVE CONTROL: the credit for the cancelled one passes", guard(out(9001), c).ok, errOf(guard(out(9001), c)));
  eq("  and is given", decide(out(9001), c).decision, "auto_send_with_action");
  ok("THE GAP: the same $12.00 for the one still booked fails, though the other match at that price was cancelled", /still has a spot/.test(errOf(guard(out(9002), c))));
  eq("  and is never given", decide(out(9002), c), { decision: "human", reason: STILL_BOOKED });
  ok("  filed as needs_credit instead: the same", /still has a spot/.test(errOf(guard(out(9002, { category: "needs_credit", offers_courtesy_credit: false }), c))));
  const played = match({ matchId: 9003, name: "Round Rock 8v8", state: "played", playerCancelledAt: null, activeSpots: 1, startDateUtc: past });
  const c2 = ctxIn([played, cancelled]);
  eq("a played match at the same price is not the cancelled one: no automatic credit (bad hosting rule unchanged)", decide(out(9003, { category: "needs_credit", offers_courtesy_credit: false }), c2), { decision: "human", reason: NOT_AUTO_CREDIT });
}

console.log("\nONE CREDIT PER MATCH, AND SEVERAL SPOTS:");
{
  const done = ctxIn([match({ alreadyCredited: true })]);
  ok("a match already credited fails the guard", errOf(guard(out(9001), done)).startsWith(ALREADY_CREDITED));
  eq("  and is never given again", decide(out(9001), done).reason, ALREADY_CREDITED);
  const two = ctxIn([match({ bookingRows: 2 })]);
  eq("a booking with several spots goes to a person", decide(out(9001), two), { decision: "human", reason: SEVERAL_SPOTS });
  const cut = ctxIn([match({ state: "played", playerCancelledAt: null, activeSpots: 1, startDateUtc: past, cutShort: { reason: "lights", minutes_played: 25 } })], { priorCourtesyCredit: true });
  const cutOut = out(9001, { category: "match_cancelled", offers_courtesy_credit: false, reply: "Sorry the lights cut it short, we've credited $12.00.", reply_without_action: "Sorry the lights cut it short." });
  eq("UNCHANGED: a match marked cut short is credited on its own", decide(cutOut, cut).decision, "auto_send_with_action");
}

console.log("\nTHE SHAPE THE MODEL FILLS IN:");
{
  const a = DRAFT_OUTPUT_SCHEMA.properties.action;
  ok("the action carries match_id, and it is required", "match_id" in a.properties && (a.required as readonly string[]).includes("match_id"));
  eq("THE BOT NEVER CANCELS OR REMOVES ANYONE: the only actions are none, credit and a guest code", a.properties.kind.enum, ["none", "credit", "issue_guest_code"]);
  const parsed = parseDraftOutput(JSON.stringify({ reply: "x", staff_notes: [], category: "player_cancel", flags: [], offers_courtesy_credit: true, action: { kind: "credit", amount_cents: 1200, reason: "r", match_id: 9001 } }));
  eq("the match id survives parsing", parsed?.action?.match_id, 9001);
  eq("a missing or bad one is null, which fails the guard", parseDraftOutput(JSON.stringify({ reply: "x", staff_notes: [], category: "player_cancel", flags: [], offers_courtesy_credit: true, action: { kind: "credit", amount_cents: 1200, reason: "r", match_id: "9001" } }))?.action?.match_id, null);
  ok("the instructions say: still booked, cancel in the app first, promise nothing", /STILL BOOKED/.test(DRAFT_INSTRUCTIONS) && /Cancel Registration/.test(DRAFT_INSTRUCTIONS) && /never promise one/.test(DRAFT_INSTRUCTIONS));
  const pb = playbookForModel(readFileSync("docs/support/PLAYBOOK.md", "utf8"));
  ok("the playbook says the same", /still booked/i.test(pb) && /Cancel Registration/.test(pb) && /One credit per match/i.test(pb));
}

async function main() {
  console.log("\nTHE WRITE: THE BOOKING IS RE-READ FIRST, BY THE BOT AND BY THE STAFF BUTTON:");
  const mk = (preflight: ActionIO["creditPreflight"], matchId: number | null = 9001) => {
    const log = { writes: [] as unknown[], claimed: 0, asked: 0 };
    const io: ActionIO = {
      threadId: "t1",
      loadDraft: async () => ({ id: "d1", thread_id: "t1", outcome: "pending", draft_text: "We've credited $12.00.", action_status: null, action: { kind: "credit", amount_cents: 1200, reason: "late cancel", is_courtesy: true, player_id: P, balance_cents: 0, match_id: matchId } }),
      threadPlayerId: async () => P, rightsRefusal: async () => null,
      guestPreflight: async () => ({ ok: false, error: "n/a" }),
      creditPreflight: async (a) => { log.asked++; return preflight(a); },
      claim: async () => { log.claimed++; return true; },
      writeCredit: async (a) => { log.writes.push(a); return { status: "landed" }; },
      writeGuestCode: async () => ({ status: "landed" }),
      finish: async () => {},
    };
    return { io, log };
  };
  {
    const good = mk(async () => null);
    const r = await applyDraftAction(good.io);
    ok("POSITIVE CONTROL: the check passes, the credit is written once", r.ok && good.log.writes.length === 1 && good.log.asked === 1);
    const booked = mk(async () => STILL_BOOKED);
    const r2 = await applyDraftAction(booked.io);
    ok("BOOKED AGAIN since the reply was drafted: nothing is written, nothing is claimed", !r2.ok && r2.error === STILL_BOOKED && booked.log.writes.length === 0 && booked.log.claimed === 0);
    const failed = mk(async () => { throw new Error("MatchDay 503"); });
    const r3 = await applyDraftAction(failed.io);
    ok("THE READ FAILS: nothing is written, and the reason says a person checks", !r3.ok && r3.error === BOOKING_UNREADABLE && failed.log.writes.length === 0);
    const twice = mk(async () => ALREADY_CREDITED);
    ok("already credited: nothing is written", !(await applyDraftAction(twice.io)).ok && twice.log.writes.length === 0);
  }
  {
    // The bot's own send: a refused credit sends NOTHING and hands the chat to a person.
    const T = NOW;
    const sent: string[] = []; const routed: string[] = []; const moves: string[] = [];
    const hold: HoldRow = { id: "d1", thread_id: "t1", based_on_message_id: "b1", created_at: new Date(T - 3 * 60e3).toISOString(), hold_until: new Date(T - 1000).toISOString(), draft_text: "We've credited $12.00.", decision: "auto_send_with_action", action: { kind: "credit", amount_cents: 1200, reason: "late cancel", is_courtesy: true, player_id: P, balance_cents: 0, match_id: 9001 }, category: "player_cancel" } as HoldRow;
    const refusing = mk(async () => STILL_BOOKED);
    const io: HoldIO = {
      now: () => T,
      config: async () => on,
      thread: async () => ({ channel: "whatsapp", msgs: [{ id: "b1", direction: "inbound", body: "can I get a credit", sent_at: new Date(T - 4 * 60e3).toISOString() }] }),
      moveHold: async (_id, _from, to) => { moves.push(to); return true; },
      applyAction: () => applyDraftAction(refusing.io),
      send: async (_d, text) => { sent.push(text); return { ok: true }; },
      routeToHuman: async (_id, note) => { routed.push(note); },
    } as unknown as HoldIO;
    const outcome = await processHold(hold, io);
    ok("the bot's send: a refused credit sends no message to the player", sent.length === 0, `outcome ${outcome} moves ${moves.join(",")}`);
    ok("  writes no credit", refusing.log.writes.length === 0);
    ok("  and passes the chat to a person with the reason", routed.length === 1 && routed[0].includes(STILL_BOOKED));
  }

  /* THE RUNNER READS THIS LINE. A suite with no summary is reported as ZERO ASSERTIONS and fails. */
  console.log(`\ncredit-match: ${pass} passed, ${fails.length} failed`);
  if (fails.length) { for (const f of fails) console.log(`  FAILED: ${f}`); process.exit(1); }
}
main().catch((e) => { console.error(e); process.exit(1); });
