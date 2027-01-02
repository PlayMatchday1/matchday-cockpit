// WHERE A FIELD IS AND WHERE TO PARK (Ryan, 2027-01-01): src/lib/aiDraftFields.ts and its path through runDraft.
//
//   NODE_OPTIONS="--conditions=react-server" npx tsx scripts/field-info-test.ts
//
// WHY THIS IS A SUITE. The bot's answer sends a person somewhere. The failures are silent: the address of the
// other Hattrick, a parking note we don't have, and, worst, a field contact's phone or our rental rate in a text
// to a player. Everything here runs on fakes: no MatchDay, no database, no model.
import { readFileSync } from "node:fs";
import { toFieldRecord, fieldsForDraft, fieldReplyProblem, isPlaceQuestion, surfaceAndGear, zipText, type FieldRecord } from "../src/lib/aiDraftFields";
import { DRAFT_INSTRUCTIONS, REPLY_WORD_LIMIT, wordCount, decideAutoSend, buildDraftContext, selectPastAnswers, toApiRequest, type AutoSendConfig, type DraftContextIn, type DraftMatchIn, type DraftMsg, type DraftOutput, type DraftRequest } from "../src/lib/aiDraftModel";
import { runDraft, type DraftDeps, type NewDraftRow } from "../src/lib/aiDraftRun";
import { playbookForModel } from "../src/lib/aiDraftPlaybook";

let pass = 0;
const fails: string[] = [];
const ok = (name: string, cond: boolean, detail = "") => { if (cond) { pass++; console.log(`  ok  ${name}`); } else { fails.push(name); console.log(`  FAILED  ${name} ${detail}`); } };
const eq = (name: string, got: unknown, want: unknown) => ok(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);

const NOW = Date.parse("2027-01-01T18:00:00Z");
const H = 3600e3;
const CONTACT = "Dale Groundskeeper", CONTACT_PHONE = "(972) 555-0142", RATE = "$145 per hour";

// Rows shaped like GET /admin/fields, each carrying what must never leave: a contact, a phone, a rate.
const raw = (id: number, title: string, city: string, address: string | null, zipcode: number | null, parkingNote: string | null, over: Record<string, unknown> = {}) => ({
  id, title, city: { abbr: city, name: city }, address, zipcode, parkingNote, abbr: null, deletedAt: null, lat: 1, lng: 2,
  description: "", mapSteps: null,
  contactName: CONTACT, contactPhone: CONTACT_PHONE, phoneNumbers: [{ phoneNumber: CONTACT_PHONE }], rentalRate: RATE, hourlyRate: 14500, notes: [`Ask ${CONTACT}`], ...over,
});
const ROWS = [
  raw(2179, "J. J. Pearce High School", "DFW", "1600 N Coit Rd, Richardson", 75080, "Parking at school.", { abbr: "J.J. Pearce", description: `Play under the lights on the awesome turf field! Call ${CONTACT} at ${CONTACT_PHONE} about the turf. Turf rental is ${RATE}.` }),
  raw(1321, "Crossbar Rowlett", "DFW", "8900 Princeton Rd, Rowlett", 75089, "Parking at the facility", { mapSteps: [{ title: "Parking far side of Field 6", detail: "The lot is just past the end zone." }, { title: "Locked?", detail: `Call ${CONTACT_PHONE}` }] }),
  raw(1816, "Bob Jones Park", "DFW", "3901 N White Chapel Blvd, Southlake", 76092, ""),
  raw(1288, "The Hattrick T.", "HOU", "11121 Hufsmith Road, Tomball", 77375, "At facility", { abbr: "HT Tomball" }),
  raw(2213, "Hattrick Oakridge", "HOU", "28137 Robinson Rd, Conroe", 77385, "At facility", { abbr: "HT Oakridge" }),
  raw(892, "ATH Katy", "HOU", "23910 Katy Fwy, Katy", 77494, "Parking via Mercantile Pkwy", { abbr: "ATH Katy" }),
  raw(32, "ATH Pearland", "HOU", "11049 M. Hermann Dr Suite 190, Pearland", 77584, "Park out front.", { abbr: "ATH Pearland" }),
  raw(1024, "The Hattrick Leander", "ATX", "1280 S Bagdad Rd, Leander", 78641, "Parking at the facility", { abbr: "HT LEANDER" }),
  raw(2113, "Friends Select School", "PHL", "1651 Benjamin Franklin Pkwy, Philadelphia", 19103, null),
  raw(9999, "Retired Park", "DFW", "1 Old Rd, Dallas", 75001, "x", { deletedAt: "2026-01-01T00:00:00Z" }),
];
const RECORDS = ROWS.map(toFieldRecord).filter((f): f is FieldRecord => f != null);
const noLeak = (s: string) => !s.includes("Groundskeeper") && !s.replace(/\D/g, "").includes("9725550142") && !/\$145|14500|rentalRate|contact(?:Name|Phone)|hourlyRate/.test(s);

const match = (fieldId: number, fieldName: string, hoursFromNow: number): DraftMatchIn => {
  const utc = new Date(NOW + hoursFromNow * H).toISOString();
  return { name: fieldName, startDate: new Date(NOW + (hoursFromNow - 6) * H).toISOString(), startDateUtc: utc, state: hoursFromNow > 0 ? "upcoming" : "played", price: 1200, charged: 1299, creditUsed: 0, playerCancelledAt: null, matchId: fieldId * 10 + (hoursFromNow > 0 ? 1 : 0), fieldId, fieldName };
};
const player = (cityCode: string, matches: DraftMatchIn[]): DraftContextIn => ({
  linked: true, ambiguous: false, firstName: "Jordan", city: cityCode, cityCode, isMember: false, membership: null, creditsCents: 0,
  matchesPlayed: matches.filter((m) => m.state === "played").length, strikes: null, matches, priorCourtesyCredit: false,
});
const inbound = (body: string): DraftMsg => ({ id: "m1", direction: "inbound", body, sent_at: new Date(NOW - 5 * 60e3).toISOString() });
const out = (over: Partial<DraftOutput> & { reply: string }): string => JSON.stringify({
  staff_notes: [], category: "logistics", flags: [], offers_courtesy_credit: false, match_ids: [], image_unreadable: false, reply_without_action: "", city_guess: "",
  next_step: "answer", needs_person: "none", request_kind: "question", bot_question: { question: "", best_guess: "", checked: "" }, action: { kind: "none", amount_cents: null, reason: "", match_id: null }, ...over,
});

type Ran = { req: DraftRequest; body: string; row: NewDraftRow; output: DraftOutput | null; status: string; fields: ReturnType<typeof fieldsForDraft> };
async function run(a: { text: string; ctx: DraftContextIn; model: string; linked?: boolean; loadFields?: DraftDeps["loadFields"] }): Promise<Ran> {
  let req: DraftRequest | null = null, row: NewDraftRow | null = null, output: DraftOutput | null = null;
  const deps: DraftDeps = {
    threadId: "t1", requestedBy: null, regenerate: false, now: () => NOW, hasKey: true,
    loadThread: async () => ({ channel: "sms", player_id: a.linked === false ? null : 42, match_ambiguous: false, account_confirmed: false }),
    countAccounts: async () => 1, findAccountsByPhone: async () => [], priorCategory: async () => null, loadExampleMessages: async () => [], appliedActions: async () => [],
    loadMessages: async () => [inbound(a.text)], latestDraftFor: async () => null, supersedePending: async () => {}, monthSpendUsd: async () => 0,
    loadContext: async () => ({ ctx: a.ctx, keys: ["account"] }), loadScheduleRows: async () => [],
    loadFields: a.loadFields ?? (async () => RECORDS),
    playbook: () => ({ text: "## 1. House rules", version: "test" }),
    callModel: async (r) => { req = r; return { text: a.model, stopReason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }; },
    insertDraft: async (r) => { row = r; return { id: "d1", created_at: new Date(NOW).toISOString() }; },
    afterDraft: async (d) => { output = d.output; },
  };
  const r = await runDraft(deps);
  const body = JSON.stringify(toApiRequest(req!));
  const content = (req as unknown as DraftRequest).messages[0].content;
  const ctx = JSON.parse(content.slice(content.indexOf("{", content.indexOf("PLAYER CONTEXT")), content.indexOf("\n\nSCHEDULE")));
  return { req: req!, body, row: row!, output, status: r.status, fields: ctx.fields };
}
const pick = (texts: string[], city: string | null, matches: DraftMatchIn[] = []) => fieldsForDraft({ records: RECORDS, matches, texts: [texts], cityCodes: [city], now: NOW });
const names = (f: ReturnType<typeof pick>) => f.list.filter((x) => x.named_by_player).map((x) => x.field);

const AUTO: AutoSendConfig = { auto_categories: ["logistics"], action_categories: [], credit_cap_cents: 1500, hold_minutes: 1, enabled: true, shadow: false };

async function main() {
  console.log("\nA FIRST-TIME PLAYER ASKS HOW TO GET THERE:");
  {
    const reply = "It's at 1600 N Coit Rd, Richardson, 75080. Parking's at the school. Open the match in the app and tap Directions and it'll take you there.";
    const r = await run({ text: "Hi, first time playing! How do I get to J.J. Pearce?", ctx: player("DFW", [match(2179, "J. J. Pearce High School", 6)]), model: out({ reply }) });
    eq("the model is given the address, zipcode and parking note from the record", [r.fields.list[0].field, r.fields.list[0].address, r.fields.list[0].zipcode, r.fields.list[0].parking_note], ["J. J. Pearce High School", "1600 N Coit Rd, Richardson", "75080", "Parking at school."]);
    eq("  with their booking on it", r.fields.list[0].their_matches, [{ kickoff_local: "Fri, Jan 1, 6:00 PM", upcoming: true }]);
    eq("  and only that field", r.fields.list.length, 1);
    eq("the reply passes every check as written", [r.status, r.row.draft_text], ["ok", reply]);
    const ctx = buildDraftContext(player("DFW", []));
    eq("  and could go out on its own where logistics is on", decideAutoSend({ reply, category: "logistics", flags: [], action: null, request_kind: "question", next_step: "answer" }, { context: ctx, windowClosed: false, staffOwns: false, msgs: [inbound("how do I get there?")] }, AUTO).decision, "auto_send");

    const long = `It's at 1600 N Coit Rd, Richardson, 75080. ${"Park in the lot by the turf and walk in from there. ".repeat(3)}Open the match in the app and tap Directions.`;
    const withField = { ...ctx, fields: r.fields }, decide = (reply: string) => decideAutoSend({ reply, category: "logistics", flags: [], action: null, request_kind: "question", next_step: "answer" }, { context: withField, windowClosed: false, staffOwns: false, msgs: [inbound("how do I get there?")] }, AUTO);
    eq("a reply with the address in it may run past 40 words", [wordCount(long) > REPLY_WORD_LIMIT, decide(long).decision], [true, "auto_send"]);
    eq("  POSITIVE CONTROL: the same length with no address may not", decide(long.replace("1600 N Coit Rd", "the school on the corner there")).reason, "Reply too long");

    const unnamed = await run({ text: "how do I get to the field?", ctx: player("DFW", [match(2179, "J. J. Pearce High School", 6)]), model: out({ reply }) });
    eq("no field named: the one they're booked at is there", unnamed.fields.list.map((f) => f.field), ["J. J. Pearce High School"]);
    const stranger = await run({ text: "How do I get to JJ Pearce?", ctx: player("DFW", []), linked: false, model: out({ reply }) });
    eq("a number on no account still gets the field it names", stranger.fields.list.map((f) => f.address), ["1600 N Coit Rd, Richardson"]);
    const friends = await run({ text: "me and my friends want to play, where are you?", ctx: player("DFW", []), linked: false, model: out({ reply: "Which city are you in?", next_step: "ask_player" }) });
    eq("  and an everyday word (friends) names no field when the city isn't known", friends.fields.list, []);
  }

  console.log("\nAN EDIT ON THE FIELDS PAGE SHOWS UP BY ITSELF:");
  {
    let reads = 0;
    const live = async () => { reads++; return [toFieldRecord(raw(2179, "J. J. Pearce High School", "DFW", "1600 N Coit Rd, Richardson", 75080, reads === 1 ? "Old lot." : "New lot."))!]; };
    const a = await run({ text: "parking at Pearce?", ctx: player("DFW", []), model: out({ reply: "x" }), loadFields: live });
    const b = await run({ text: "parking at Pearce?", ctx: player("DFW", []), model: out({ reply: "x" }), loadFields: live });
    eq("the second draft reads the record again", [a.fields.list[0].parking_note, b.fields.list[0].parking_note, reads], ["Old lot.", "New lot.", 2]);
    const down = await run({ text: "parking at Pearce?", ctx: player("DFW", []), model: out({ reply: "Open the match in the app, and Directions opens it in maps." }), loadFields: async () => { throw new Error("503"); } });
    eq("a failed read still drafts, and says so to the model", [down.status, down.fields.readable, down.fields.list.length], ["ok", false, 0]);
  }

  console.log("\nPARKING:");
  {
    const r = await run({ text: "Where do I park at Crossbar?", ctx: player("DFW", []), model: out({ reply: "Parking's at the facility, 8900 Princeton Rd, Rowlett, 75089. Open the match and tap Directions." }) });
    eq("the parking note and the app's walking steps are there", [r.fields.list[0].parking_note, r.fields.list[0].walking_steps], ["Parking at the facility", ["Parking far side of Field 6: The lot is just past the end zone."]]);
    const gate = await run({
      text: "Which gate do I go in at Crossbar?", ctx: player("DFW", []),
      model: out({ reply: "It's at 8900 Princeton Rd, Rowlett, 75089, with parking at the facility. For the gate, ask in the match chat.", next_step: "bot_question", bot_question: { question: "Which gate should players use at Crossbar Rowlett?", best_guess: "main", checked: "fields" } }),
    });
    eq("WHICH GATE: the answer goes, and no bot question is raised even when the model raises one", [gate.output?.next_step, gate.output?.bot_question], ["answer", null]);
    const other = await run({
      text: "Crossbar: can I bring my dog?", ctx: player("DFW", []),
      model: out({ reply: "Open the match in the app for the field's notes.", next_step: "bot_question", bot_question: { question: "Are dogs allowed at Crossbar Rowlett?", best_guess: "no", checked: "playbook" } }),
    });
    eq("POSITIVE CONTROL: a question that isn't about the place still reaches Ryan", [other.output?.next_step, other.output?.bot_question?.question], ["bot_question", "Are dogs allowed at Crossbar Rowlett?"]);
    eq("a locked gate or lights off is not a place question", [isPlaceQuestion("The gate is locked at LBJ, who opens it?"), isPlaceQuestion("Lights are off at the field location"), isPlaceQuestion("Which parking lot is closest?")], [false, false, true]);
  }

  console.log("\nA FIELD WITH NO PARKING NOTE:");
  {
    const r = await run({ text: "Where do I park at Bob Jones?", ctx: player("DFW", []), model: out({ reply: "It's at 3901 N White Chapel Blvd, Southlake, 76092. Open the match and tap Directions." }) });
    eq("the address is given", r.fields.list[0].address, "3901 N White Chapel Blvd, Southlake");
    ok("  and there is no parking entry at all, not an empty one", !("parking_note" in r.fields.list[0]), JSON.stringify(r.fields.list[0]));
    ok("POSITIVE CONTROL: a field with a note has the entry", "parking_note" in pick(["Crossbar"], "DFW").list[0]);
    ok("a field with no address has no address entry either", !("address" in fieldsForDraft({ records: [toFieldRecord(raw(5, "Zenith Field", "DFW", " ", null, null))!], matches: [], texts: [["zenith"]], cityCodes: ["DFW"], now: NOW }).list[0]));
    ok("the instructions say to leave it out", /leave it out and say nothing about it being missing/.test(DRAFT_INSTRUCTIONS));
  }

  console.log("\nTWO SIMILAR NAMES:");
  {
    const T = match(1288, "The Hattrick T.", 5), O = match(2213, "Hattrick Oakridge", 30);
    eq("'the Hattrick' with a booking at Tomball: that one only", [names(pick(["how do I get to the Hattrick?"], "HOU", [T])), pick(["how do I get to the Hattrick?"], "HOU", [T]).unclear_which], [["The Hattrick T."], []]);
    eq("  a booking at the other one: the other one", names(pick(["how do I get to the Hattrick?"], "HOU", [O])), ["Hattrick Oakridge"]);
    eq("  an upcoming booking beats a past one", names(pick(["the hat trick, where is it"], "HOU", [T, match(2213, "Hattrick Oakridge", -48)])), ["The Hattrick T."]);
    eq("no booking: ask which", pick(["how do I get to the Hattrick?"], "HOU").unclear_which, ["The Hattrick T.", "Hattrick Oakridge"]);
    eq("booked at both: ask which", pick(["address for hatrick?"], "HOU", [T, O]).unclear_which, ["The Hattrick T.", "Hattrick Oakridge"]);
    eq("the town or the full name settles it", [names(pick(["Hattrick in Tomball"], "HOU")), names(pick(["Hattrick Oakridge address"], "HOU")), names(pick(["where is ATH Katy"], "HOU"))], [["The Hattrick T."], ["Hattrick Oakridge"], ["ATH Katy"]]);
    eq("the Hattrick in another city is not in it", names(pick(["the Hattrick"], "ATX")), ["The Hattrick Leander"]);
    eq("two different fields named are both given, and nothing is unclear", [names(pick(["is Crossbar or Pearce closer?"], "DFW")).length, pick(["is Crossbar or Pearce closer?"], "DFW").unclear_which], [2, []]);
    const r = await run({ text: "Where's the Hattrick?", ctx: player("HOU", []), model: out({ reply: "Which match do you mean, the one at The Hattrick T. or Hattrick Oakridge?", next_step: "ask_player" }) });
    eq("through runDraft, the model is told it's unclear", [r.status, r.fields.unclear_which], ["ok", ["The Hattrick T.", "Hattrick Oakridge"]]);
  }

  console.log("\nA CONTACT OR A RATE NEVER REACHES A REPLY:");
  {
    ok("POSITIVE CONTROL: the rows really carry them", !noLeak(JSON.stringify(ROWS)));
    ok("nothing of them survives the cut", noLeak(JSON.stringify(RECORDS)), JSON.stringify(RECORDS));
    const ctx = player("DFW", [match(2179, "J. J. Pearce High School", 6), match(1321, "Crossbar Rowlett", 30)]);
    const good = await run({ text: "How do I get to Pearce?", ctx, model: out({ reply: "It's at 1600 N Coit Rd, Richardson, 75080." }) });
    ok("nothing of them is in the whole request to the model", noLeak(good.body));
    ok("  POSITIVE CONTROL: the address is in that same request", good.body.includes("1600 N Coit Rd, Richardson"));
    for (const [name, reply] of [
      ["a contact's phone", `It's at 1600 N Coit Rd. Call Dale at ${CONTACT_PHONE}.`],
      ["a phone with no punctuation", "Text 9725550142 when you get there."],
      ["a Polish phone", "Dzwoń +48 22 555 01 42"],
      ["our rate", `We get the field for ${RATE}.`],
      ["a rental price", "The rental rate is about 145 an hour."],
    ] as const) {
      const r = await run({ text: "who runs Pearce and what does it cost you?", ctx, model: out({ reply }) });
      eq(`${name} in a reply: refused, never shown`, [r.status, r.row.draft_text, r.row.outcome], ["failed", null, "failed"]);
    }
    eq("any price on a field rental ask is refused", fieldReplyProblem("It runs about $120.", "field_rental") != null, true);
    eq("POSITIVE CONTROL: addresses, zipcodes, a match price and the player's own number pass", [
      fieldReplyProblem("It's at 11049 M. Hermann Dr Suite 190, Pearland, 77584. Tap Directions.", "logistics"),
      fieldReplyProblem("It's at 13000 Harris Ridge Blvd, Austin, 78753, by Field 11 or 12.", "logistics"),
      fieldReplyProblem("Your match was $12.99.", "booking"),
      fieldReplyProblem("Is (512) 555-0100 the number on your account?", "account", ["my number is 512-555-0100"]),
    ], [null, null, null, null]);
    eq("a past staff answer that carries a phone number is not shown to the model", selectPastAnswers("where is the Pearce field parking", [
      { player: "where is the Pearce parking", staff: `Call the field at ${CONTACT_PHONE} for that`, at: "2026-12-01" },
      { player: "where is the Pearce parking", staff: "Parking is right at the school there", at: "2026-12-01" },
    ]).map((x) => x.staff), ["Parking is right at the school there"]);
  }

  console.log("\nWHAT ELSE COMES FROM THE RECORD:");
  {
    eq("surface, shoes and waivers are kept; formats, prices and contacts are not", [
      surfaceAndGear("🔥 Premium turf. MatchDay runs organized 9v9 games on turf. Cleats or turfs recommended but not required. Turf rental is $90."),
      surfaceAndGear("Important! Must fill our waiver: https://katyisc.com/waiver", 1156), surfaceAndGear("A great spot."),
    ], ["Premium turf. Cleats or turfs recommended but not required.", "Must fill our waiver: https://katyisc.com/waiver", null]);
    eq("the Katy ISC waiver is dropped from every other field, and the surface stays", [surfaceAndGear("You must create a Waiver! https://katyisc.com/waiver-form\n", 892), surfaceAndGear("Great turf. Must fill our waiver: https://katyisc.com/waiver", 2213)], [null, "Great turf."]);
    eq("  another venue's own waiver is kept", surfaceAndGear("Sign the Dome waiver at the desk.", 7), "Sign the Dome waiver at the desk.");
    eq("a zipcode the API sent as a number keeps its leading zero", [zipText(75080, "DFW"), zipText(1452, "WAW"), zipText(2134, "BOS"), zipText(null, "DFW"), zipText(0, "DFW")], ["75080", "01-452", "02134", null, null]);
    ok("a retired field is not given", !RECORDS.some((f) => f.title === "Retired Park"));
  }

  console.log("\nTHE PLAYBOOK AND THE INSTRUCTIONS:");
  {
    const pb = playbookForModel(readFileSync("docs/support/PLAYBOOK.md", "utf8"));
    ok("rule 33: the address, the parking note, open the match and tap Directions", /33\. \*\*Where a field is/.test(pb) && /\*\*open the match and tap Directions\*\*/.test(pb));
    ok("  the match chat for what we don't have, and no bot question", /match chat is the place to ask\. Don't raise a bot question for it/.test(pb));
    ok("  never the contact or the rent", /Never give a field contact's name or phone, or what a field costs us to rent/.test(pb));
    ok("the instructions say the same", /tap Directions/.test(DRAFT_INSTRUCTIONS) && /unclear_which/.test(DRAFT_INSTRUCTIONS) && /never a bot_question/.test(DRAFT_INSTRUCTIONS));
  }

  console.log(`\n${pass} passed, ${fails.length} failed`);
  if (fails.length) { for (const f of fails) console.log(`  FAILED: ${f}`); process.exit(1); }
}
main().catch((e) => { console.error(e); process.exit(1); });
