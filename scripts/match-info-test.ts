// A MATCH'S PRICE, FORMAT, FIELD NUMBER AND NOTES (Ryan, 2027-01-01): src/lib/aiDraftMatches.ts and its path
// through runDraft.
//
//   NODE_OPTIONS="--conditions=react-server" npx tsx scripts/match-info-test.ts
//
// WHY THIS IS A SUITE. These replies go out on their own. The silent failures: the normal price on a discounted
// match, a price quoted to a member who pays nothing, the other match that night, and our fakes or minimum in a
// text to a player. Everything here runs on fakes: no MatchDay, no database, no model.
import { readFileSync } from "node:fs";
import { daysNamed, matchReplyProblem, playerNotes, toMatchRecord, type DraftMatches, type MatchRecord } from "../src/lib/aiDraftMatches";
import { toFieldRecord, type FieldRecord } from "../src/lib/aiDraftFields";
import type { ScheduleRow } from "../src/lib/aiDraftClock";
import { decideAutoSend, DRAFT_INSTRUCTIONS, toApiRequest, type AutoSendConfig, type DraftContext, type DraftContextIn, type DraftMatchIn, type DraftMsg, type DraftOutput, type DraftRequest } from "../src/lib/aiDraftModel";
import { runDraft, type NewDraftRow } from "../src/lib/aiDraftRun";
import { playbookForModel } from "../src/lib/aiDraftPlaybook";

let pass = 0;
const fails: string[] = [];
const ok = (name: string, cond: boolean, detail = "") => { if (cond) { pass++; console.log(`  ok  ${name}`); } else { fails.push(name); console.log(`  FAILED  ${name} ${detail}`); } };
const eq = (name: string, got: unknown, want: unknown) => ok(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);

const NOW = Date.parse("2027-01-01T18:00:00Z"); // Friday noon Central
// Matches by Central wall clock. Every row carries what must never leave: fakes, the minimum, the host, staff's own notes.
const DESC = "📲 Check your spot before checking in with the Match Manager!\n🚨 Match Rules:\n⏰ Arrive 10 - 15 minutes prior to the match\n🦵 No throw ins - all kicks\nStaff: release 4 fakes at 6pm\nNeeds 12 players, minimum of 12";
type Over = Record<string, unknown>;
const match = (id: number, fieldId: number, field: string, day: string, hm: string, over: Over = {}) => {
  const startDate = `${day}T${hm}:00.000Z`;
  return { id, name: `🎥 ${field}`, field: { id: fieldId, title: field }, startDate, startDateUtc: new Date(Date.parse(startDate) + 6 * 3600e3).toISOString(), isCancelled: false,
    registrationPrice: 1200, normalPrice: null, additionalSpotPrice: null, currency: "usd", isFreeMember: true, maxPlayerCount: 18, teams: [{ id: 1, password: "s3cret" }, { id: 2 }], fieldNumber: null, notes: [], description: DESC,
    minPlayerCount: 12, fakeSpotLeft24h: 7, fakeNeeded24h: 9, _count: { players: 5, fakePlayers: 8 }, managerIntro: "Host Casey Internalname", ownNotes: ["ownnote-internal"], manager: { user: { firstName: "Casey Internalname" } }, ...over };
};
const LIVE = [
  match(501, 1, "Crossbar Rowlett", "2027-01-01", "20:00"),
  match(502, 2, "J. J. Pearce High School", "2027-01-01", "20:00", { registrationPrice: 800, normalPrice: 1200, additionalSpotPrice: 1200 }),
  match(503, 2, "J. J. Pearce High School", "2027-01-01", "21:00", { maxPlayerCount: 36, teams: [1, 2, 3, 4] }),
  match(504, 1, "Crossbar Rowlett", "2027-01-02", "20:00", { name: "Crossbar - Field 6" }),
  match(505, 3, "PARMER Stadium", "2027-01-03", "19:00", { registrationPrice: 1500, isFreeMember: false, fieldNumber: "B" }),
  match(506, 4, "Hala Bemowo", "2027-01-02", "20:00", { registrationPrice: 3900, currency: "pln" }),
  match(507, 5, "ATH Katy", "2027-01-01", "20:00"),
];
const CITY: Record<number, string> = { 1: "DFW", 2: "DFW", 3: "ATX", 4: "WAW", 5: "HOU" };
const ROWS: ScheduleRow[] = LIVE.map((m) => ({ api_id: m.id, name: m.name, field_title: m.field.title, start_date: m.startDate, start_date_utc: m.startDateUtc, city_identifier: CITY[m.field.id], is_cancelled: false, player_count: 5, max_player_count: 18 }));
const FIELDS = [...new Map(LIVE.map((m) => [m.field.id, m.field])).values()].map((f) => toFieldRecord({ id: f.id, title: f.title, city: { abbr: CITY[f.id] }, address: "1 Main St, Town", zipcode: 75001, parkingNote: "", deletedAt: null })).filter((f): f is FieldRecord => f != null);

const booking = (id: number, over: Partial<DraftMatchIn> = {}): DraftMatchIn => {
  const m = LIVE.find((x) => x.id === id)!;
  return { matchId: id, name: m.name, fieldId: m.field.id, fieldName: m.field.title, startDate: m.startDate, startDateUtc: m.startDateUtc, state: "upcoming", price: 1200, charged: 1299, creditUsed: 0, playerCancelledAt: null, activeSpots: 1, paidStatus: "PAID", ...over };
};
const player = (matches: DraftMatchIn[], over: Partial<DraftContextIn> = {}): DraftContextIn => ({
  linked: true, ambiguous: false, firstName: "Jordan", city: "Dallas", cityCode: "DFW", isMember: false, membership: null, creditsCents: 0, matchesPlayed: 3, strikes: null, matches, priorCourtesyCredit: false, ...over,
});
const MEMBER = { isMember: true, membership: { status: "ACTIVE", since: null, renews: null, canceledAt: null, price: 4900 } };
const inbound = (body: string, minsAgo = 5): DraftMsg => ({ id: `m${minsAgo}`, direction: "inbound", body, sent_at: new Date(NOW - minsAgo * 60e3).toISOString() });
const out = (reply: string, over: Partial<DraftOutput> = {}): string => JSON.stringify({
  staff_notes: [], category: "booking", flags: [], offers_courtesy_credit: false, match_ids: [], image_unreadable: false, reply_without_action: "", city_guess: "",
  next_step: "answer", needs_person: "none", request_kind: "question", bot_question: { question: "", best_guess: "", checked: "" }, action: { kind: "none", amount_cents: null, reason: "", match_id: null }, reply, ...over,
});
const AUTO: AutoSendConfig = { auto_categories: ["logistics", "booking"], action_categories: [], credit_cap_cents: 1500, hold_minutes: 1, enabled: true, shadow: false };

async function run(said: string, ctx: DraftContextIn | null, reply: string, a: { over?: Partial<DraftOutput>; live?: (ids: number[]) => unknown[]; msgs?: DraftMsg[] } = {}) {
  let req: DraftRequest | null = null, row: NewDraftRow | null = null, context: DraftContext | null = null, output: DraftOutput | null = null;
  const read: number[] = [];
  const msgs = a.msgs ?? [inbound(said)];
  const r = await runDraft({
    threadId: "t1", requestedBy: null, regenerate: false, now: () => NOW, hasKey: true,
    loadThread: async () => ({ channel: "sms", player_id: ctx ? 42 : null, match_ambiguous: false, account_confirmed: false }),
    countAccounts: async () => 1, findAccountsByPhone: async () => [], priorCategory: async () => null, loadExampleMessages: async () => [], appliedActions: async () => [],
    loadMessages: async () => msgs, latestDraftFor: async () => null, supersedePending: async () => {}, monthSpendUsd: async () => 0,
    loadContext: async () => ({ ctx: ctx!, keys: ["account"] }), loadScheduleRows: async () => ROWS, loadFields: async () => FIELDS,
    loadMatchRecords: async (ids) => { read.push(...ids); return (a.live ? a.live(ids) : LIVE.filter((m) => ids.includes(m.id))).map(toMatchRecord).filter((m): m is MatchRecord => m != null); },
    playbook: () => ({ text: "## 1. House rules", version: "test" }),
    callModel: async (q) => { req = q; return { text: out(reply, a.over), stopReason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }; },
    insertDraft: async (x) => { row = x; return { id: "d1", created_at: new Date(NOW).toISOString() }; },
    afterDraft: async (d) => { context = d.context; output = d.output; },
  });
  const content = (req as unknown as DraftRequest).messages[0].content;
  const given = JSON.parse(content.slice(content.indexOf("{", content.indexOf("PLAYER CONTEXT")), content.indexOf("\n\nSCHEDULE"))).match_details as DraftMatches;
  const decision = context && output ? decideAutoSend(output, { context, windowClosed: false, staffOwns: false, msgs }, AUTO) : null;
  return { status: r.status, text: (row as unknown as NewDraftRow).draft_text, error: (row as unknown as NewDraftRow).error, given, asked: given.list.find((m) => m.asked_about) ?? null, read, decision, body: JSON.stringify(toApiRequest(req!)) };
}

async function main() {
  console.log("\nA DISCOUNTED MATCH:");
  {
    const r = await run("how much is the 8pm at Pearce tonight?", player([]), "It's $8, plus a service fee at checkout.");
    eq("the discounted price is the one given, marked as discounted", [r.asked?.match_id, r.asked?.price, r.asked?.discounted], [502, "$8", true]);
    ok("  and the normal price is nowhere in the match", !JSON.stringify(r.given).includes("$12"), JSON.stringify(r.given));
    eq("the reply passes every check and can go out on its own", [r.status, r.decision?.decision], ["ok", "auto_send"]);
    const old = await run("how much is the 8pm at Pearce tonight?", player([]), "It's $12, plus a service fee at checkout.");
    ok("the normal price in the reply is refused", old.status === "failed" && /isn't the match's/.test(old.error ?? ""), String(old.error));
    const tax = await run("how much is the 8pm at Pearce tonight?", player([]), "It's $8 plus tax.");
    ok("a tax in the reply is refused", tax.status === "failed" && /service fee/.test(tax.error ?? ""), String(tax.error));
    const plain = await run("how much is Crossbar tomorrow?", player([]), "It's $12, plus a service fee at checkout.");
    eq("POSITIVE CONTROL: no discount, the match price, not marked", [plain.asked?.price, plain.asked?.discounted, plain.status], ["$12", undefined, "ok"]);
    eq("the match is read live, and only that one", r.read, [502]);
  }

  console.log("\nALREADY BOOKED: WHAT THEY WERE CHARGED:");
  {
    const r = await run("how much was tonight's match?", player([booking(502, { charged: 1299 })]), "You were charged $12.99 for that one.");
    eq("charged before the discount went on: the charge, and no price", [r.asked?.player_was_charged, r.asked?.price, r.status], ["$12.99", undefined, "ok"]);
    const two = await run("how much was tonight's match?", player([booking(501), booking(501, { charged: 1299 }), booking(501, { paidStatus: "WAITING", charged: 9999 })]), "You were charged $25.98 for 2 spots.");
    eq("two spots are added up, and a checkout that never settled isn't one", [two.asked?.player_was_charged, two.asked?.spots_booked], ["$25.98", 2]);
    eq("a charge we don't know is left out", (await run("how much was it?", player([booking(501, { charged: null })]), "It's on the match in the app.")).asked?.player_was_charged, undefined);
    const gone = await run("how much is Crossbar tonight?", player([booking(501, { activeSpots: 0 })]), "It's $12, plus a service fee at checkout.");
    eq("a spot they cancelled is not a booking: the price to join", [gone.asked?.booked_by_player, gone.asked?.price], [false, "$12"]);
  }

  console.log("\nA MEMBER ASKS THE PRICE:");
  {
    const r = await run("how much is Crossbar tonight?", player([], MEMBER), "Your membership covers your spot, so there's nothing to pay.");
    eq("covered by the membership, with no price for their spot", [r.asked?.own_spot, r.asked?.price, r.status], ["covered by their membership", undefined, "ok"]);
    const bad = await run("how much is Crossbar tonight?", player([], MEMBER), "It's $12, plus a service fee at checkout.");
    ok("a price for their own spot is refused", bad.status === "failed" && /membership covers it/.test(bad.error ?? ""), String(bad.error));
    const guest = await run("how much to bring a friend to Crossbar tonight?", player([], MEMBER), "Your spot's covered, and a guest is $12 plus a service fee at checkout.");
    eq("POSITIVE CONTROL: a guest's price is fine", [guest.asked?.guest_price, guest.status], ["$12", "ok"]);
    const parmer = await run("how much is Parmer on Sunday?", player([], { ...MEMBER, cityCode: "ATX" }), "That one isn't part of the membership, it's $15 plus a service fee at checkout.");
    eq("a premium match isn't covered: a member pays its price", [parmer.asked?.own_spot, parmer.asked?.price, parmer.status], [undefined, "$15", "ok"]);
    const unknown = await run("how much is Crossbar Rowlett tonight?", null, "It's $12 plus a service fee at checkout, and members play free.");
    eq("an unknown number: the price, members play free, and it can go out", [unknown.asked?.price, unknown.asked?.members_play_free, unknown.decision?.decision], ["$12", true, "auto_send"]);
    const fact = await run("how much is Crossbar Rowlett tonight?", null, "It's $12 and you have $30 in credit.");
    eq("  POSITIVE CONTROL: an account fact to an unknown number still doesn't", fact.decision?.decision, "human");
  }

  console.log("\nA FORMAT QUESTION:");
  {
    const r = await run("is it 9v9 tonight?", player([booking(501)]), "It's set to 2 teams, 9v9 right now. That can change with turnout.", { over: { category: "logistics" } });
    eq("what it's set to now, from the live match", [r.asked?.format_now, r.status, r.decision?.decision], ["2 teams, 9v9", "ok", "auto_send"]);
    const live = await run("is it 9v9 tonight?", player([booking(501)]), "x", { live: () => [{ ...LIVE[0], maxPlayerCount: 36, teams: [1, 2, 3, 4] }] });
    eq("a match that grew reads as it is now, not as our copy has it", live.asked?.format_now, "4 teams, 9v9");
    eq("a size that doesn't divide, or no cap, gives no format", [toMatchRecord(match(1, 1, "X", "2027-01-01", "20:00", { maxPlayerCount: 17 }))?.format, toMatchRecord(match(1, 1, "X", "2027-01-01", "20:00", { maxPlayerCount: 0 }))?.format], [null, null]);
    const change = await run("can you make tonight 10v10?", player([booking(501)]), "", { over: { next_step: "escalate", needs_person: "match_change", request_kind: "action", category: "logistics" } });
    eq("asking to change it still goes to a person", change.decision?.decision, "human");
    ok("the instructions say it can change and never to promise", /can change with turnout\. Never promise it stays that way/.test(DRAFT_INSTRUCTIONS) && /A REQUEST TO CHANGE A MATCH \(Ryan, Jan 1 2027\)/.test(DRAFT_INSTRUCTIONS));
  }

  console.log("\nTWO MATCHES ON THE SAME NIGHT:");
  {
    const ask = "Which one do you mean, the 8:00 PM or the 9:00 PM?";
    const r = await run("how much is Pearce tonight?", player([]), ask, { over: { next_step: "ask_player" } });
    eq("two at one field: nothing is picked or read, both are named", [r.asked, r.read, r.given.unclear_which], [null, [], ["J. J. Pearce High School, Fri, Jan 1, 8:00 PM", "J. J. Pearce High School, Fri, Jan 1, 9:00 PM"]]);
    eq("  and the question back passes, times and all", r.status, "ok");
    const both = await run("what's the format tonight?", player([booking(501), booking(503)]), "Which one, the 8:00 PM at Crossbar or the 9:00 PM at Pearce?", { over: { next_step: "ask_player" } });
    eq("booked in both: ask which", [both.asked, both.given.unclear_which.length, both.status], [null, 2, "ok"]);
    const atField = booking(501, { startDateUtc: new Date(NOW + 20 * 60e3).toISOString() });
    eq("nothing named and one of theirs starts in 20 minutes: that one", (await run("what field are we on?", player([atField, booking(504)]), "x")).asked?.match_id, 501);
    eq("  even when they name a field number that isn't theirs", (await run("what field are we playing, field 11 is taken", player([atField, booking(504)]), "x")).asked?.match_id, 501);
    eq("  POSITIVE CONTROL: neither starting soon, ask", (await run("what field are we on?", player([booking(501), booking(504)]), "x")).given.unclear_which.length, 2);
    eq("the time settles it", (await run("how much is the 9pm at Pearce?", player([]), "x")).asked?.match_id, 503);
    eq("  so does 'the 9:00'", (await run("how much is the 9:00 at pearce tonight", player([]), "x")).asked?.match_id, 503);
    eq("their booking settles it", (await run("what's the format at Pearce tonight?", player([booking(503)]), "x")).asked?.match_id, 503);
    eq("the field settles it", (await run("how much is Crossbar tonight?", player([]), "x")).asked?.match_id, 501);
    eq("a day alone, with no booking, is not one match", (await run("how much are games tonight?", player([]), "x")).given.unclear_which.length, 3);
    ok("  and another city's match that night is never a choice", !(await run("how much are games tonight?", player([]), "x")).body.includes("ATH Katy, Fri"));
    eq("'how much?' after they named the match is about that match", (await run("", player([]), "x", { msgs: [inbound("is there a game at Crossbar tomorrow?", 20), { id: "o", direction: "outbound", body: "Yes, 8:00 PM!", sent_at: new Date(NOW - 15 * 60e3).toISOString() }, inbound("how much?")] })).asked?.match_id, 504);
  }

  console.log("\nINTERNAL NOTES NEVER REACH A REPLY:");
  {
    const SECRET = /fakeSpot|fakeNeeded|fakePlayers|minPlayer|Internalname|ownnote-internal|s3cret|release 4|minimum of 12|managerIntro/i;
    ok("POSITIVE CONTROL: the match record really carries them", SECRET.test(JSON.stringify(LIVE)));
    const r = await run("what time should I arrive tonight?", player([booking(501)]), "Get there 10 to 15 minutes early.", { over: { category: "logistics" } });
    const given = JSON.stringify(r.given);
    ok("none of it is in what the bot is given", !SECRET.test(given), given);
    eq("  POSITIVE CONTROL: the player's notes are", r.asked?.notes_in_app, ["Check your spot before checking in with the Match Manager!", "Arrive 10 - 15 minutes prior to the match", "No throw ins - all kicks"]);
    ok("  nor anywhere in the request", !/Internalname|ownnote-internal|s3cret|release 4 fakes|fakeSpotLeft/.test(r.body));
    for (const bad of ["We have 8 fake players on it right now.", "It needs 4 more players to go ahead.", "The minimum is 12.", "We're short 3 players.", "Just 2 more to play!", "Faltan 3 jugadores."]) {
      const x = await run("is tonight happening?", player([booking(501)]), bad, { over: { category: "logistics" } });
      eq(`refused: "${bad}"`, [x.status, x.text], ["failed", null]);
    }
    const none: DraftMatches = { readable: true, list: [], unclear_which: [] };
    eq("POSITIVE CONTROL: ordinary replies pass", ["You need a minimum of 8 matches to win the cup.", "It's set to 2 teams, 9v9 right now.", "We've credited $12.00 to your account.", "A match short of its minimum is called about an hour before kickoff."].map((x) => matchReplyProblem(x, none)), [null, null, null, null]);
    eq("the app's own notes come first, each once", playerNotes(["Bring a light shirt", { text: "Park in Lot D", sub: "by the gate" }], "• Bring a light shirt\n\nCall 512-555-0100"), ["Bring a light shirt", "Park in Lot D, by the gate"]);
  }

  console.log("\nTHE KATY ISC WAIVER IS ONLY FOR KATY INTERNATIONAL:");
  {
    const W = "🚨 IMPORTANT – REQUIRED BEFORE PLAY 🚨\nAll players must complete the Katy ISC waiver before entry:\n👉 https://katyisc.com/waiver\n⏱️ It takes about 3 minutes\n📸 If completed correctly with a clear selfie, it’s auto-approved\n❗️This is mandatory for all players at Katy ISC\nArrive 10 - 15 minutes prior to the match";
    const at = (id: number, name: string) => toMatchRecord({ ...match(900, id, name, "2027-01-02", "20:00"), fieldId: id, description: W })!.notes;
    eq("ATH Katy and Hattrick Oakridge: every waiver line goes, the rest stays", [at(892, "ATH Katy"), at(2213, "Hattrick Oakridge")], [["Arrive 10 - 15 minutes prior to the match"], ["Arrive 10 - 15 minutes prior to the match"]]);
    ok("POSITIVE CONTROL: Katy International keeps it", at(1156, "Katy International Sports Complex").includes("https://katyisc.com/waiver") && at(1156, "K").length === 7, JSON.stringify(at(1156, "K")));
    ok("the instructions and the playbook say so", /ATH Katy has no waiver/.test(DRAFT_INSTRUCTIONS) && /ATH Katy has no waiver/.test(playbookForModel(readFileSync("docs/support/PLAYBOOK.md", "utf8"))));
  }

  console.log("\nFIELD NUMBER, CURRENCY, AND A READ THAT FAILS:");
  {
    eq("the match's own field number, else the one in its name", [toMatchRecord(LIVE[4])?.fieldNumber, toMatchRecord(LIVE[3])?.fieldNumber, toMatchRecord(LIVE[0])?.fieldNumber], ["B", "6", null]);
    const pl = await run("how much is Bemowo tomorrow?", player([], { cityCode: "WAW" }), "It's 39 PLN, plus a service fee at checkout.");
    eq("Warsaw is in PLN", [pl.asked?.price, pl.status], ["39 PLN", "ok"]);
    eq("  and $39 is refused", (await run("how much is Bemowo tomorrow?", player([], { cityCode: "WAW" }), "It's $39, plus a service fee at checkout.")).status, "failed");
    const down = await run("how much is Crossbar tonight?", player([]), "The match page in the app shows the price.", { live: () => [] });
    eq("a failed read: nothing stated, and the draft still comes", [down.given.readable, down.given.list, down.status], [false, [], "ok"]);
    const off = await run("how much is Crossbar tonight?", player([]), "x", { live: () => [{ ...LIVE[0], isCancelled: true }] });
    eq("cancelled since our copy: says so, with no price", [off.asked?.status, off.asked?.price], ["cancelled", undefined]);
    eq("days are read from the day they wrote", ["tonight", "Saturday", "mañana", "hoy en la mañana", "Jan 5", "friday", "the 8pm"].map((x) => daysNamed(x, "2027-01-01") && [...daysNamed(x, "2027-01-01")!]), [["2027-01-01"], ["2027-01-02"], ["2027-01-02"], ["2027-01-01"], ["2027-01-05"], ["2027-01-01"], null]);
  }

  console.log("\nTHE PLAYBOOK:");
  {
    const pb = playbookForModel(readFileSync("docs/support/PLAYBOOK.md", "utf8"));
    ok("rule 34: service fee, members, format, no internals, ask which", /34\. \*\*A match's price/.test(pb) && /service fee is added\s+at checkout/.test(pb) && /never quote them a price for it/.test(pb) && /Never promise it will\s+stay that way/.test(pb) && /Never mention fake players/.test(pb) && /ask which one/.test(pb));
  }

  console.log(`\n${pass} passed, ${fails.length} failed`);
  if (fails.length) { for (const f of fails) console.log(`  FAILED: ${f}`); process.exit(1); }
}
main().catch((e) => { console.error(e); process.exit(1); });
