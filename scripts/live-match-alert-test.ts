// Offline suite: scripts/run-suites.mjs runs it with NODE_OPTIONS=--conditions=react-server. Set the same to run it by hand.
/* WHO GETS WHICH STAFF PUSH AND HOW A PUSH CLEARS (Ryan, 2026-12-31): what counts as a live report, who is told,
 * what the push says, every clearing rule, and A BUSY NIGHT run through the real server passes (findLiveReports, runLiveAlerts) on
 * an in-memory database with the Expo push service answered here. Nothing leaves this process: fetch is
 * replaced, and a call to any other host fails the suite.
 *
 * These guard what reaches a player (one fixed line, no time promised) and what reaches staff phones (one
 * alert per match, never one per player). Every "nothing was sent" is paired with a control that sends. */
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  alertPushText, botQuestionRoute, chatRoute, chatSecondRoute, emergencyRoute, hostingPushText, isHostingComplaint, liveKindOf, liveMatchFor, nextAlertAction,
  openedPushText, ownerNameOf, ryanCopiesOf, startsWithWhy, unansweredRoute, wallTime, withOwner, withoutOpeners,
  LIVE_PLAYER_LINE, LIVE_STEP_MS, liveAudienceOf, type AlertStaff, type LiveMatch, type SentPush,
} from "../src/lib/liveMatchAlert";
import { notifyAppNeedsHuman } from "../src/lib/appPushHuman";
import { arrivedAfterLaunch, PUSH_LAUNCH_ISO } from "../src/lib/appPushHumanRules";
import { findLiveReports, runLiveAlerts, liveAlertThreadIds, isLiveReported } from "../src/lib/liveMatchAlertServer";
import { pushBotQuestion, stillOpenAfter3h } from "../src/lib/aiDraftAutoRun";
import { badgeCounts, doneThreads, humanSource, openedSince, waitingFor, waitingOn, type BadgeStaff } from "../src/lib/crmNeedsHuman";
import { syncAppBadges } from "../src/lib/appPush";
import { sentAlertOf, unreadAlerts, zeroHeld } from "../src/lib/unreadAlerts";
import { readFileSync } from "node:fs";
import { isHandoffLine } from "../src/lib/aiDraftModel";

let pass = 0, fail = 0;
const ok = (m: string) => { pass++; console.log(`  ok  ${m}`); };
const bad = (m: string, d = "") => { fail++; console.log(`  XX  ${m} ${d}`); };
const is = (m: string, got: unknown, want: unknown) => (JSON.stringify(got) === JSON.stringify(want) ? ok(m) : bad(m, `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`));
const yes = (m: string, v: boolean, d = "") => (v ? ok(m) : bad(m, d));

// ── 1. what a player has to say ──────────────────────────────────────────────────────────────────
console.log("\nwhat counts as a live match problem (the words are from real chats, Dec 20 to 30)");
for (const [text, kind] of [
  ["the light are not on and its been 8 minutes", "lights"],
  ["Nobody is here and the lights are all off.", "lights"],
  ["field lights are not on and I don't know where the host is at", "lights"],
  ["the host is not present", "no_host"],
  ["once again there is no host for the 7pm at soccer central", "no_host"],
  ["no manager was there so I ended up leaving", "no_host"],
  ["the road is close", "road"],
  ["the gate is locked, we can't get in", "gate"],
  ["Is the Sporti Complex game in San Antonio game canceled? The 7-8 pm game?", "cancelled"],
  ["is tonight's game still on", "cancelled"],
  ["no hay luz en la cancha", "lights"],
  ["las luces están apagadas", "lights"],
  ["no hay nadie aqui", "no_host"],
  ["el porton esta cerrado", "gate"],
] as const) is(`"${text}"`, liveKindOf(text), kind);
for (const text of ["Do you know what time the game starts please", "Can I cancel my booking for tomorrow?", "Is there a manager I can talk to about a rental", "Thanks!", "How do I get my receipts", "I want to cancel my membership"]) {
  is(`NOT one: "${text}"`, liveKindOf(text), null);
}

// ── 2. the window ────────────────────────────────────────────────────────────────────────────────
console.log("\nthe window: 2 hours before kickoff until the match ends");
const T = Date.parse("2026-12-31T01:00:00.000Z"); // 7:00 PM Central on Dec 30
const MIN = 60e3;
const mk = (over: Partial<LiveMatch> = {}): LiveMatch => ({ matchId: 1, fieldTitle: "Soccer Central Field 4", cityCode: "SATX", startsAtMs: T, endsAtMs: T + 60 * MIN, startWall: "7:00 PM", cancelled: false, ...over });
is("2 hours and a minute before kickoff: not yet", liveMatchFor([mk()], T - 121 * MIN), null);
is("  POSITIVE CONTROL: 1 hour 59 before: live", liveMatchFor([mk()], T - 119 * MIN)?.matchId, 1);
is("during the match: live", liveMatchFor([mk()], T + 30 * MIN)?.matchId, 1);
is("the minute it ends: over", liveMatchFor([mk()], T + 60 * MIN), null);
is("a cancelled match is never live", liveMatchFor([mk({ cancelled: true })], T), null);
is("two back to back: the one in play wins over the one still to come", liveMatchFor([mk({ matchId: 2, startsAtMs: T + 60 * MIN, endsAtMs: T + 120 * MIN }), mk()], T + 10 * MIN)?.matchId, 1);
is("the kickoff is read off the wall clock, not shifted", wallTime("2026-12-20T19:00:00.000Z"), "7:00 PM");

// ── 3. who gets which push ───────────────────────────────────────────────────────────────────────
console.log("\nwho gets which push");
const person = (id: string, email: string, full_name: string, over: Partial<AlertStaff> = {}): AlertStaff => ({ id, email, full_name, hasDevice: true, notificationsOn: true, ...over });
const STAFF: AlertStaff[] = [
  person("abraham", "abraham@example.com", "Abraham Garcia", { is_city_manager: true, city_identifier: "SATX" }),
  person("garrett", "garrett@example.com", "Garrett Suits", { is_city_manager: true, city_identifier: "ATX" }),
  person("joba", "joba@example.com", "Joba Adeyinka", { is_city_manager: true, city_identifier: "HOU" }),
  person("yara", "yara@example.com", "Yara Usheta", { is_city_manager: true, city_identifier: "HOU" }),
  person("wilfried", "wilfried@example.com", "Wilfried Nyamsi", { is_city_manager: true, city_identifier: "STL", hasDevice: false }),
  person("sim", "staff-app-test@playmatchday.com", "Staff App Test (Austin)", { is_city_manager: true, city_identifier: "ATX", hasDevice: false }),
  person("deonna", "dgarcia@playmatchday.com", "Deonna Garcia"),
  person("miguel", "mavendano@playmatchday.com", "Miguel Avendano"),
  person("ryan", "rmancuso@playmatchday.com", "Ryan Mancuso"),
  person("nick", "nzelfine@playmatchday.com", "Nick Zelfine"),
  person("svc", "clubhouse-e2e@playmatchday.com", "E2E", { is_service_account: true, is_city_manager: true, city_identifier: "SATX" }),
];
const show = (r: { owners: { firstName: string }[]; to: string[] }) => `${ownerNameOf(r as never)} -> ${[...r.to].sort().join(", ")}`;
is("1. a live emergency in San Antonio: the manager, Deonna, Miguel and Ryan, all at once, and it is Abraham's", show(emergencyRoute(STAFF, "SATX", true)), "Abraham -> abraham, deonna, miguel, ryan");
is("   Houston has two managers: both are named and both are pushed", show(emergencyRoute(STAFF, "HOU", true)), "Joba and Yara -> deonna, joba, miguel, ryan, yara");
is("   a city with no manager starts with Deonna's name", show(emergencyRoute(STAFF, "OKC", true)), "Deonna -> deonna, miguel, ryan");
is("   a manager with no working device: Deonna's name, and he is not pushed", show(emergencyRoute(STAFF, "STL", true)), "Deonna -> deonna, miguel, ryan");
is("   Austin: the test account's simulator is not a device", show(emergencyRoute(STAFF, "ATX", true)), "Garrett -> deonna, garrett, miguel, ryan");
is("   Ryan's copy turned off: the other three", show(emergencyRoute(STAFF, "SATX", false)), "Abraham -> abraham, deonna, miguel");
is("3. an ordinary chat: Deonna first, Ryan copied. No city manager", show(chatRoute(STAFF, null, true)), "Deonna -> deonna, ryan");
is("   an assigned chat is the assignee's", show(chatRoute(STAFF, "garrett", true)), "Garrett -> garrett, ryan");
is("   Ryan's copy off", show(chatRoute(STAFF, null, false)), "Deonna -> deonna");
is("   10 minutes with no reply: Miguel, and it is still Deonna's", show(chatSecondRoute(STAFF, null)), "Deonna -> miguel");
is("4. a chat nobody has answered: Deonna and Miguel, Ryan copied", show(unansweredRoute(STAFF, null, true)), "Deonna -> deonna, miguel, ryan");
is("   Ryan's copy off: Deonna and Miguel only (no two-hourly push to Ryan, no admins)", show(unansweredRoute(STAFF, null, false)), "Deonna -> deonna, miguel");
is("5. a bot question: Ryan and Deonna, and it is Ryan's", show(botQuestionRoute(STAFF, false)), "Ryan -> deonna, ryan");
is("   still open after 3 hours: Ryan again, alone", show(botQuestionRoute(STAFF, true)), "Ryan -> ryan");
const everyRoute = [emergencyRoute(STAFF, "SATX", true), emergencyRoute(STAFF, "ATX", true), emergencyRoute(STAFF, "OKC", true), chatRoute(STAFF, null, true), chatSecondRoute(STAFF, null), unansweredRoute(STAFF, null, true), botQuestionRoute(STAFF, false), botQuestionRoute(STAFF, true)];
is("Nick is on no push of any kind", everyRoute.filter((r) => r.to.includes("nick")).length, 0);
is("a service account is on none", everyRoute.filter((r) => r.to.includes("svc")).length, 0);
is("a city manager gets an emergency and never an ordinary chat, its 10 minute step or the unanswered push", [emergencyRoute(STAFF, "SATX", true).to.includes("abraham"), chatRoute(STAFF, null, true).to.includes("abraham"), chatSecondRoute(STAFF, null).to.includes("abraham"), unansweredRoute(STAFF, null, true).to.includes("abraham")], [true, false, false, false]);
is("POSITIVE CONTROL: Miguel is on every kind but the first ordinary push and bot questions", [emergencyRoute(STAFF, "SATX", true), emergencyRoute(STAFF, "ATL", true), emergencyRoute(STAFF, "OKC", true), chatSecondRoute(STAFF, null), unansweredRoute(STAFF, null, true)].every((r) => r.to.includes("miguel")), true);
is("every route has an owner, so every push starts with a name", everyRoute.every((r) => !!ownerNameOf(r)), true);
is("the title", withOwner("Deonna", "Needs a person"), "Deonna: Needs a person");
is("  never twice", withOwner("Deonna", "Deonna: Needs a person"), "Deonna: Needs a person");
is("why a city is not its manager's: none", startsWithWhy(STAFF, "OKC"), "no city manager");
is("  no device", startsWithWhy(STAFF, "STL"), "Wilfried: no working device");
is("  POSITIVE CONTROL: San Antonio is its manager's", startsWithWhy(STAFF, "SATX"), null);

console.log("\nRyan's copies: one switch per kind, on unless turned off");
is("no columns yet (before 0297): all four on", ryanCopiesOf({ id: true }), { live: true, hosting: true, chat: true, unanswered: true });
is("no config row at all: all four on", ryanCopiesOf(null), { live: true, hosting: true, chat: true, unanswered: true });
is("one turned off turns off only that one", ryanCopiesOf({ copy_ryan_chat: false, copy_ryan_live: true }), { live: true, hosting: true, chat: false, unanswered: true });
is("only the exact value false turns one off", ryanCopiesOf({ copy_ryan_live: "false", copy_ryan_hosting: 0, copy_ryan_chat: null }), { live: true, hosting: true, chat: true, unanswered: true });

console.log("\nopening a chat clears it for that person only");
is("the person who opened it gets no reminder; the others do", withoutOpeners(["deonna", "miguel", "ryan"], new Set(["miguel"])), ["deonna", "ryan"]);
is("  POSITIVE CONTROL: nobody opened it, everyone is reminded", withoutOpeners(["deonna", "miguel"], new Set()), ["deonna", "miguel"]);
{
  const staffRows = [{ id: "deonna", can_access_chats: true }, { id: "miguel", is_admin: true }, { id: "abraham", can_access_chats: true, is_city_manager: true, city_identifier: "SATX" }];
  const threads = [{ id: "t1", city_code: "SATX" }, { id: "t2", city_code: "ATX" }, { id: "t3", city_code: "SATX" }];
  const none = badgeCounts(staffRows, threads, ["deonna", "miguel", "abraham"]);
  const after = badgeCounts(staffRows, threads, ["deonna", "miguel", "abraham"], new Set(["deonna|t1"]));
  is("before anyone opens anything: 3, 3, and 2 for San Antonio's manager", [...none.values()], [3, 3, 2]);
  is("Deonna opens one chat: HER badge drops by one, Miguel's and Abraham's do not move", [...after.values()], [2, 3, 2]);
}

// ── 4. a live emergency: repeats, the open, the pause ────────────────────────────────────────────
console.log("\na live emergency repeats every 10 minutes until it is handled or the match ends");
const alertPush = (atMs: number, okk = true): SentPush => ({ kind: "alert", at: new Date(atMs).toISOString(), to: [], names: ["Abraham"], ok: okk });
const openedPush = (atMs: number): SentPush => ({ kind: "opened", at: new Date(atMs).toISOString(), to: [], names: ["Abraham"], ok: true });
const st = (pushes: SentPush[], over: Partial<Parameters<typeof nextAlertAction>[0]> = {}) => ({ endsAtMs: T + 60 * MIN, pushes, lastOpen: null, handled: false, ...over });
const open = (atMs: number, who = "abraham", name = "Abraham") => ({ atMs, userId: who, firstName: name });
is("a new emergency: everyone is pushed now", nextAlertAction(st([]), T), { do: "alert", note: null });
is("9 minutes later, nobody opened: wait", nextAlertAction(st([alertPush(T)]), T + 9 * MIN).do, "wait");
is("10 minutes, nobody opened: everyone again", nextAlertAction(st([alertPush(T)]), T + 10 * MIN), { do: "alert", note: "Nobody has opened it since 7:00 PM." });
is("  and again 10 minutes after that, for as long as it takes", nextAlertAction(st([alertPush(T), alertPush(T + 10 * MIN), alertPush(T + 20 * MIN)]), T + 30 * MIN).do, "alert");
is("one person opens it: the others are told who, once", nextAlertAction(st([alertPush(T)], { lastOpen: open(T + 4 * MIN) }), T + 5 * MIN), { do: "opened", by: open(T + 4 * MIN) });
is("  told already: the repeats are paused, even past the 10 minute mark", nextAlertAction(st([alertPush(T), openedPush(T + 5 * MIN)], { lastOpen: open(T + 4 * MIN) }), T + 11 * MIN).do, "wait");
is("  no reply and not closed 10 minutes after that open: everyone again, the opener included", nextAlertAction(st([alertPush(T), openedPush(T + 5 * MIN)], { lastOpen: open(T + 4 * MIN) }), T + 14 * MIN), { do: "alert", note: "Abraham opened it at 7:04 PM and has not replied." });
is("  after that repeat an OLD open pauses nothing: 10 minutes later, again", nextAlertAction(st([alertPush(T), openedPush(T + 5 * MIN), alertPush(T + 14 * MIN)], { lastOpen: open(T + 4 * MIN) }), T + 24 * MIN).do, "alert");
is("  a second person opening after the repeat is announced once more", nextAlertAction(st([alertPush(T), openedPush(T + 5 * MIN), alertPush(T + 14 * MIN)], { lastOpen: open(T + 16 * MIN, "deonna", "Deonna") }), T + 17 * MIN).do, "opened");
is("someone replied or it was marked done: closed for everyone", nextAlertAction(st([alertPush(T)], { handled: true }), T + 3 * MIN), { do: "close", reason: "handled" });
is("the match ended: everything stops", nextAlertAction(st([alertPush(T)]), T + 60 * MIN), { do: "close", reason: "match ended" });
is("the job ran 35 minutes late: ONE push round, not three", nextAlertAction(st([alertPush(T)]), T + 35 * MIN).do, "alert");
is("LIVE_STEP_MS is 10 minutes", LIVE_STEP_MS, 600000);

// ── 5. the words ─────────────────────────────────────────────────────────────────────────────────
console.log("\nthe words");
const owners = emergencyRoute(STAFF, "SATX", true).owners;
const text = alertPushText({ owners, kind: "lights", fieldTitle: "Soccer Central", startWall: "7:00 PM", said: { firstName: "Marco", text: "the lights are off and nobody is here" }, players: 3, note: null });
is("an emergency starts with the owner's first name", text.title, "Abraham: lights off at Soccer Central");
is("then the kickoff, what the player said, how many wrote in, and whether it ran", text.body, "7:00 PM kickoff. Marco: \"the lights are off and nobody is here\". 3 players wrote in. Did the match run? Mark it cut short on Gameday if play was lost.");
const told = openedPushText({ owners, kind: "lights", fieldTitle: "Soccer Central", openerFirstName: "Deonna", openedAtMs: T + 4 * MIN });
is("the others are told who opened it", [told.title, told.body], ["Abraham: Deonna opened lights off at Soccer Central", "Deonna opened the chat at 7:04 PM. Reminders are paused. They start again in 10 minutes if there is no reply."]);
const hosting = hostingPushText({ owners, fieldTitle: "Soccer Central Field 4", startWall: "7:00 PM", said: { firstName: "Zay", text: "Host was very late and we lost half the match" } });
is("a hosting complaint", [hosting.title, hosting.body], ["Abraham: hosting complaint, Soccer Central Field 4 7:00 PM", "Zay: \"Host was very late and we lost half the match\". The match is not marked cut short. The bot gave no credit and promised nothing. Later complaints about this match join this one."]);
yes("no em dash or en dash in any of it", ![text.title, text.body, told.title, told.body, hosting.title, hosting.body, LIVE_PLAYER_LINE].some((s) => /[—–]/.test(s)));
is("the player is told only that the team was alerted", LIVE_PLAYER_LINE, "Thanks for letting us know. The team has been alerted.");
yes("  and no time is promised", !/\b(soon|shortly|minutes?|hours?|tonight|right away|asap|momentarily)\b|\d/i.test(LIVE_PLAYER_LINE));
yes("  POSITIVE CONTROL: that check finds a promise", /\b(soon|shortly|minutes?|hours?|tonight|right away|asap|momentarily)\b|\d/i.test("Someone will be there in 10 minutes."));
yes("the line is a handoff line: a person owns the chat after it", isHandoffLine(LIVE_PLAYER_LINE));
for (const t of ["Host was very late I would like to play on time", "The host didn't show up for my game tonight", "no manager was there so I ended up leaving", "it was badly hosted and about 30 minutes were lost", "the lights just never came on", "super disorganized, we only played 20 minutes"]) is(`a hosting complaint: "${t}"`, isHostingComplaint(t), true);
for (const t of ["How do I get my receipts?", "Great match, the host was awesome", "Can I cancel my booking for tomorrow?", "Is there a manager I can talk to about a rental"]) is(`NOT one: "${t}"`, isHostingComplaint(t), false);
is("the live alert setting reads 'everyone' only from that exact word", [liveAudienceOf("everyone"), liveAudienceOf("ryan"), liveAudienceOf(undefined), liveAudienceOf("Everyone"), liveAudienceOf(true)], ["everyone", "ryan", "ryan", "ryan", "ryan"]);

// ── 6. A BUSY NIGHT, through the real passes ─────────────────────────────────────────────────────
// An in-memory stand-in for the tables the passes touch, with the two unique rules that are the claims.
type Row = Record<string, unknown>;
type Filter = (r: Row) => boolean;
class FakeDb {
  tables = new Map<string, Row[]>();
  unique: Record<string, string[][]> = { crm_live_alerts: [["env", "match_id"]], crm_live_alert_reports: [["message_id"]], app_push_chat_waits: [["thread_id", "wait_started_at"]] };
  seq = 0;
  rows(t: string) { if (!this.tables.has(t)) this.tables.set(t, []); return this.tables.get(t)!; }
  asked: Record<string, number> = {}; // how many requests went to each table
  from(t: string) { this.asked[t] = (this.asked[t] ?? 0) + 1; return new Query(this, t); }
}
class Query implements PromiseLike<{ data: Row[] | null; error: { message: string; code?: string } | null; count?: number }> {
  private filters: Filter[] = []; private op: "select" | "insert" | "update" | "delete" | "upsert" = "select";
  private payload: Row | Row[] | null = null; private orders: [string, boolean][] = []; private lim: number | null = null; private one = false;
  constructor(private db: FakeDb, private t: string) {}
  select() { return this; }
  insert(p: Row | Row[]) { this.op = "insert"; this.payload = p; return this; }
  upsert(p: Row | Row[]) { this.op = "upsert"; this.payload = p; return this; }
  update(p: Row) { this.op = "update"; this.payload = p; return this; }
  delete() { this.op = "delete"; return this; }
  eq(c: string, v: unknown) { this.filters.push((r) => r[c] === v); return this; }
  in(c: string, v: unknown[]) { this.filters.push((r) => v.includes(r[c])); return this; }
  is(c: string, v: unknown) { this.filters.push((r) => (r[c] ?? null) === v); return this; }
  gt(c: string, v: string) { this.filters.push((r) => String(r[c] ?? "") > v); return this; }
  gte(c: string, v: string) { this.filters.push((r) => String(r[c] ?? "") >= v); return this; }
  lt(c: string, v: string) { this.filters.push((r) => String(r[c] ?? "") < v); return this; }
  lte(c: string, v: string) { this.filters.push((r) => String(r[c] ?? "") <= v); return this; }
  not(c: string, _op: string, v: unknown) { this.filters.push((r) => (r[c] ?? null) !== v); return this; }
  neq(c: string, v: unknown) { this.filters.push((r) => r[c] !== v); return this; }
  like(c: string, v: string) { const rx = new RegExp(`^${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*")}$`, "s"); this.filters.push((r) => rx.test(String(r[c] ?? ""))); return this; }
  /** PostgREST's "match": a Postgres regular expression, whose dot also matches a line break. */
  filter(c: string, op: string, v: string) { if (op !== "match") throw new Error(`the made-up database has no filter ${op}`); const rx = new RegExp(v, "s"); this.filters.push((r) => rx.test(String(r[c] ?? ""))); return this; }
  range(from: number, to: number) { this.from0 = from; this.lim = to - from + 1; return this; }
  private from0 = 0;
  ilike(c: string, v: string) { this.filters.push((r) => String(r[c] ?? "").toLowerCase() === v.toLowerCase()); return this; }
  order(c: string, o?: { ascending?: boolean }) { this.orders.push([c, o?.ascending !== false]); return this; }
  limit(n: number) { this.lim = n; return this; }
  maybeSingle() { this.one = true; return this.run().then((r) => ({ ...r, data: (r.data?.[0] ?? null) as Row | null })); }
  single() { return this.maybeSingle(); }
  then<A, B>(f?: ((v: { data: Row[] | null; error: { message: string; code?: string } | null }) => A | PromiseLike<A>) | null, g?: ((e: unknown) => B | PromiseLike<B>) | null) { return this.run().then(f, g); }
  private async run(): Promise<{ data: Row[] | null; error: { message: string; code?: string } | null }> {
    const rows = this.db.rows(this.t);
    if (this.op === "insert" || this.op === "upsert") {
      const out: Row[] = [];
      for (const p of Array.isArray(this.payload) ? this.payload : [this.payload!]) {
        const clash = (this.db.unique[this.t] ?? []).some((cols) => rows.some((r) => cols.every((c) => r[c] === (p[c] ?? (c === "env" ? "production" : undefined)))));
        if (clash) { if (this.op === "upsert") continue; return { data: null, error: { message: `duplicate key value violates unique constraint on ${this.t}`, code: "23505" } }; }
        const row: Row = { id: `${this.t}-${++this.db.seq}`, created_at: new Date(clock).toISOString(), ...(this.t === "crm_live_alerts" ? { env: "production", push_count: 0, pushes: [], closed_at: null } : {}), ...p };
        rows.push(row); out.push(row);
      }
      return { data: out, error: null };
    }
    const hit = rows.filter((r) => this.filters.every((f) => f(r)));
    if (this.op === "update") { for (const r of hit) Object.assign(r, this.payload); return { data: hit, error: null }; }
    if (this.op === "delete") { this.db.tables.set(this.t, rows.filter((r) => !hit.includes(r))); return { data: hit, error: null }; }
    let outRows = [...hit];
    for (const [c, asc] of [...this.orders].reverse()) outRows.sort((a, b) => (String(a[c] ?? "") < String(b[c] ?? "") ? -1 : String(a[c] ?? "") > String(b[c] ?? "") ? 1 : 0) * (asc ? 1 : -1));
    if (this.lim != null) outRows = outRows.slice(this.from0, this.from0 + this.lim);
    return { data: outRows, error: null };
  }
}

let clock = T;
const iso = (ms: number) => new Date(ms).toISOString();
// Expo, answered here. A token in `dead` gets an error ticket; `down` makes the request itself fail.
const sentPushes: { to: string; title: string; body: string; badge?: number; keys?: string }[] = [];
const dead = new Set<string>();
let expoDown = false;
let otherHosts = 0;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  if (!String(url).startsWith("https://exp.host/")) { otherHosts++; throw new Error(`unexpected request to ${String(url)}`); }
  const msgs = JSON.parse(String(init?.body ?? "[]")) as { to: string; title: string; body: string; badge?: number }[];
  if (expoDown) return new Response("down", { status: 503 });
  const data = msgs.map((m) => {
    if (dead.has(m.to)) return { status: "error", message: "the device could not be reached", details: { error: "MessageRateExceeded" } };
    sentPushes.push({ to: m.to, title: m.title, body: m.body, badge: m.badge, keys: Object.keys(m).sort().join(",") });
    return { status: "ok", id: `ticket-${sentPushes.length}` };
  });
  return new Response(JSON.stringify({ data }), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

function world(audience: string | null = "everyone") {
  const db = new FakeDb();
  db.rows("app_users").push(
    { id: "abraham", email: "abraham@example.com", full_name: "Abraham Garcia", is_city_manager: true, city_identifier: "SATX", can_access_chats: true },
    { id: "garrett", email: "garrett@example.com", full_name: "Garrett Suits", is_city_manager: true, city_identifier: "ATX", can_access_chats: true },
    { id: "deonna", email: "dgarcia@playmatchday.com", full_name: "Deonna Garcia", is_ops_lead: true },
    { id: "ryan", email: "rmancuso@playmatchday.com", full_name: "Ryan Mancuso", is_admin: true },
    { id: "miguel", email: "mavendano@playmatchday.com", full_name: "Miguel Avendano", is_admin: true },
    { id: "nick", email: "nzelfine@playmatchday.com", full_name: "Nick Zelfine", is_admin: true },
  );
  for (const id of ["abraham", "garrett", "deonna", "ryan", "miguel", "nick"]) db.rows("app_push_tokens").push({ token: `tok-${id}`, app_user_id: id, build_type: "app_store" });
  db.rows("app_push_switches").push({ event: "player_chat", enabled: true });
  db.rows("crm_auto_send_config").push({ id: true, live_alert_audience: audience });
  db.rows("mdapi_matches").push(
    { api_id: 501, field_title: "Soccer Central Field 4", city_identifier: "SATX", start_date: "2026-12-30T19:00:00.000Z", start_date_utc: iso(T), end_date_utc: iso(T + 60 * MIN), is_cancelled: false },
    { api_id: 502, field_title: "LBJ", city_identifier: "ATX", start_date: "2026-12-30T18:30:00.000Z", start_date_utc: iso(T - 30 * MIN), end_date_utc: iso(T + 30 * MIN), is_cancelled: false },
    { api_id: 503, field_title: "Zipp Park", city_identifier: "SATX", start_date: "2026-12-30T19:00:00.000Z", start_date_utc: iso(T), end_date_utc: iso(T + 60 * MIN), is_cancelled: true },
  );
  return db;
}
let msgSeq = 0;
function player(db: FakeDb, n: number, matchId: number | null, opts: { waiting?: boolean; unlinked?: boolean } = {}) {
  const threadId = `thread-${n}`;
  db.rows("crm_threads").push({ id: threadId, player_id: opts.unlinked ? null : n });
  if (!opts.unlinked) db.rows("mdapi_users").push({ id: n, first_name: `Player${n}` });
  if (matchId != null && !opts.unlinked) db.rows("mdapi_match_players").push({ user_id: n, match_api_id: matchId, is_cancelled: false, paid_status: opts.waiting ? "WAITING" : "PAID", deleted_at: null });
  return threadId;
}
function says(db: FakeDb, threadId: string, body: string, atMs = clock) {
  const id = `msg-${++msgSeq}`;
  db.rows("crm_messages").push({ id, thread_id: threadId, direction: "inbound", body, sent_at: iso(atMs), sent_by_user_id: null });
  return id;
}
const sb = (db: FakeDb) => db as unknown as SupabaseClient;
const tick = async (db: FakeDb, at: number, launchMs = 0) => { clock = at; const found = await findLiveReports(sb(db), { now: at, onlyEmails: null, launchMs }); const ran = await runLiveAlerts(sb(db), { now: at, onlyEmails: null }); return { found, ran }; };

const ALL4_SATX = ["tok-abraham", "tok-deonna", "tok-miguel", "tok-ryan"];
const tos = (from = 0) => sentPushes.slice(from).map((p) => p.to).sort();
// A chat in Needs a person, for the ordinary push pass.
function chat(db: FakeDb, id: string, lastInboundMs: number, body = "I need help with my account", over: Record<string, unknown> = {}) {
  db.rows("crm_threads").push({ id, status: "open", assigned_to_user_id: null, player_id: null, phone_number: "+15125550100", last_message_at: iso(lastInboundMs), last_message_preview: "x", last_message_direction: "inbound", no_reply_needed_at: null, city_code: "SATX", ...over });
  db.rows("crm_messages").push({ id: `m-${id}-${lastInboundMs}`, thread_id: id, direction: "inbound", body, sent_at: iso(lastInboundMs), sent_by_user_id: null, media_kind: null, is_auto_reply: false });
}
const pass3 = (db: FakeDb, now: number, ids: string[], launchMs = 0) => notifyAppNeedsHuman(sb(db), now, { hasModelKey: false, onlyEmails: null, launchMs, threadIds: ids });

async function scenarios() {
  console.log("\nA BUSY NIGHT: many reports at once");
  {
    const db = world(); sentPushes.length = 0; dead.clear(); clock = T + 8 * MIN;
    const satx = Array.from({ length: 10 }, (_, i) => player(db, 100 + i, 501));
    const atx = Array.from({ length: 3 }, (_, i) => player(db, 200 + i, 502));
    satx.forEach((t, i) => says(db, t, i % 2 ? "the lights are off and there is no host" : "lights are not on, nobody is here", clock - i * 1000));
    atx.forEach((t) => says(db, t, "the gate is locked", clock));
    says(db, player(db, 300, 501), "How do I get my receipts?");                 // not a problem
    says(db, player(db, 301, null), "the lights are off");                       // no spot in any match
    says(db, player(db, 302, 501, { waiting: true }), "the lights are off");     // a checkout that never finished
    says(db, player(db, 303, 503), "is the game cancelled?");                    // the match is already cancelled
    says(db, player(db, 304, 501, { unlinked: true }), "the lights are off");    // no account on the chat
    const a = await tick(db, clock);
    is("13 reports are filed, and only the 13", a.found.reports, 13);
    is("  into 2 alerts: one per match", db.rows("crm_live_alerts").length, 2);
    is("each match pushes its four people once: 8 pushes for 13 players, never one per player", sentPushes.length, 8);
    is("  San Antonio: the manager, Deonna, Miguel and Ryan, all at once", sentPushes.filter((p) => /Soccer Central/.test(p.title)).map((p) => p.to).sort(), ALL4_SATX);
    is("  every one of those starts with the manager's name", [...new Set(sentPushes.filter((p) => /Soccer Central/.test(p.title)).map((p) => p.title))], ["Abraham: lights off at Soccer Central Field 4"]);
    is("  Austin: its own manager's name", [...new Set(sentPushes.filter((p) => /LBJ/.test(p.title)).map((p) => p.title))], ["Garrett: locked gate at LBJ"]);
    yes("  the body has the kickoff, the count and a player's words", /^7:00 PM kickoff\. Player\d+: ".+"\. 10 players wrote in\. Did the match run\?/.test(sentPushes.find((p) => p.to === "tok-abraham")?.body ?? ""));
    is("  Nick gets nothing", sentPushes.filter((p) => p.to === "tok-nick").length, 0);
    is("the ordinary push pass is told which chats an alert covers: all 13", (await liveAlertThreadIds(sb(db))).size, 13);
    yes("the bot is told a player's message was filed (so it sends the one line, not an answer)", await isLiveReported(sb(db), [db.rows("crm_live_alert_reports")[0].message_id as string]));
    is("  POSITIVE CONTROL: and not for a message that was not", await isLiveReported(sb(db), ["msg-none"]), false);

    console.log("\nA BUSY NIGHT: repeat messages and the same tick twice");
    const before = sentPushes.length;
    const again = await tick(db, clock);
    is("the same minute run again: no new report, no push", [again.found.reports, sentPushes.length - before], [0, 0]);
    says(db, satx[0], "still no lights!!", clock + 1 * MIN);
    says(db, satx[0], "the lights are STILL off", clock + 1 * MIN);
    says(db, player(db, 110, 501), "no host here either", clock + 2 * MIN);
    const more = await tick(db, clock + 2 * MIN);
    is("a player writing again, and an 11th player: reports go up", more.found.reports, 3);
    is("  but nobody is pushed for them, and there are still 2 alerts", [sentPushes.length - before, db.rows("crm_live_alerts").length], [0, 2]);

    console.log("\nrule 10: nobody opens it, so all four are pushed again every 10 minutes");
    await tick(db, T + 18 * MIN);
    const round2 = sentPushes.slice(before).filter((p) => /Soccer Central/.test(p.title));
    is("10 minutes on: the same four again", round2.map((p) => p.to).sort(), ALL4_SATX);
    yes("  with the new count, saying nobody has opened it", /11 players wrote in\. Nobody has opened it since 7:08 PM\./.test(round2[0]?.body ?? ""), round2[0]?.body);
    const n3 = sentPushes.length;
    await tick(db, T + 27 * MIN);
    is("  9 minutes after that: nothing", sentPushes.length - n3, 0);
    await tick(db, T + 28 * MIN);
    is("  10 minutes after that: the four again (the LBJ match is still on, so its four too)", sentPushes.length - n3, 8);
    await tick(db, T + 31 * MIN);
    is("the LBJ match ended at 7:30: its alert is closed for everyone", db.rows("crm_live_alerts").find((r) => r.match_id === 502)?.closed_reason, "match ended");
    await tick(db, T + 61 * MIN);
    is("the Soccer Central match ends: closed, and nothing is open any more", [db.rows("crm_live_alerts").find((r) => r.match_id === 501)?.closed_reason, db.rows("crm_live_alerts").filter((r) => r.closed_at == null).length], ["match ended", 0]);
    const n4 = sentPushes.length;
    await tick(db, T + 75 * MIN);
    is("  after the match ends nobody is pushed again", sentPushes.length - n4, 0);
  }

  console.log("\nA BUSY NIGHT: a push that fails");
  {
    const db = world(); sentPushes.length = 0; dead.clear(); dead.add("tok-abraham"); clock = T + 5 * MIN;
    says(db, player(db, 400, 501), "lights are off");
    await tick(db, clock);
    is("the manager's phone refused it: the other three still got it", tos(), ["tok-deonna", "tok-miguel", "tok-ryan"]);
    is("  their pushes carry his name, since it is his", [...new Set(sentPushes.map((p) => p.title))], ["Abraham: lights off at Soccer Central Field 4"]);
    dead.clear();
    const n = sentPushes.length;
    await tick(db, clock + 10 * MIN);
    is("10 minutes on the repeat reaches all four, his phone included", tos(n), ALL4_SATX);
  }

  console.log("\nA BUSY NIGHT: the job running late");
  {
    const db = world(); sentPushes.length = 0; clock = T + 2 * MIN;
    says(db, player(db, 500, 501), "there is no host", clock);
    await tick(db, T + 14 * MIN); // the job did not run for 12 minutes; the message is still inside the 15 minute scan
    is("a report 12 minutes old is still filed, and pushed once to the four", [db.rows("crm_live_alert_reports").length, sentPushes.length], [1, 4]);
    const n = sentPushes.length;
    await tick(db, T + 49 * MIN); // then it stalls for 35 minutes
    is("35 minutes late: ONE round to the four, not three rounds", sentPushes.length - n, 4);
    const n2 = sentPushes.length;
    await tick(db, T + 50 * MIN);
    is("  the next minute sends nothing: the 10 minutes start from that round", sentPushes.length - n2, 0);
  }

  console.log("\nrules 8, 9, 10: opening it, leaving it, replying");
  {
    const db = world(); sentPushes.length = 0; clock = T + 1 * MIN;
    const th = player(db, 600, 501);
    says(db, th, "lights off");
    await tick(db, clock);
    db.rows("crm_thread_reads").push({ thread_id: th, user_id: "abraham", last_read_at: iso(T + 4 * MIN) });
    const n = sentPushes.length;
    await tick(db, T + 5 * MIN);
    const told = sentPushes.slice(n);
    is("Abraham opens it: the other three are told, and he is not", told.map((p) => p.to).sort(), ["tok-deonna", "tok-miguel", "tok-ryan"]);
    is("  it says who opened it", [...new Set(told.map((p) => p.title))], ["Abraham: Abraham opened lights off at Soccer Central Field 4"]);
    const n2 = sentPushes.length;
    await tick(db, T + 6 * MIN); await tick(db, T + 11 * MIN); await tick(db, T + 13 * MIN);
    is("  told once only, and the repeats are paused (nothing at the 10 minute mark)", sentPushes.length - n2, 0);
    await tick(db, T + 14 * MIN);
    const back = sentPushes.slice(n2);
    is("no reply and not closed 10 minutes after he opened it: all four again, him included", back.map((p) => p.to).sort(), ALL4_SATX);
    yes("  saying he opened it and has not replied", /Abraham opened it at 7:04 PM and has not replied\./.test(back[0]?.body ?? ""), back[0]?.body);
    db.rows("crm_messages").push({ id: "reply-1", thread_id: th, direction: "outbound", body: "On it", sent_at: iso(T + 15 * MIN), sent_by_user_id: "abraham" });
    const n3 = sentPushes.length;
    await tick(db, T + 30 * MIN); await tick(db, T + 45 * MIN);
    is("a reply to the player clears it for everyone: closed as handled, no more pushes", [db.rows("crm_live_alerts")[0].closed_reason, sentPushes.length - n3], ["handled", 0]);

    console.log("\nrule 11: a new message on a closed item opens it again as a new item");
    says(db, player(db, 601, 501), "the lights went off again", T + 46 * MIN);
    await tick(db, T + 47 * MIN);
    is("the closed alert is open again and the four are pushed as for a new one", [db.rows("crm_live_alerts")[0].closed_at, tos(n3)], [null, ALL4_SATX]);
    yes("  with no stale note about who opened it before", !/opened it at|Nobody has opened/.test(sentPushes.at(-1)?.body ?? ""), sentPushes.at(-1)?.body);
  }
  {
    const db = world(); sentPushes.length = 0; clock = T + 1 * MIN;
    const th = player(db, 610, 501);
    says(db, th, "no host");
    await tick(db, clock);
    db.rows("crm_thread_status_log").push({ id: "close-1", thread_id: th, action: "close", performed_by_user_id: "deonna", performed_at: iso(T + 3 * MIN) });
    const n = sentPushes.length;
    await tick(db, T + 12 * MIN);
    is("Mark done clears it for everyone too", [db.rows("crm_live_alerts")[0].closed_reason, sentPushes.length - n], ["handled", 0]);
  }

  console.log("\nTHE LIVE ALERT SETTING: Ryan only (where it stays until he switches it)");
  for (const [label, audience] of [["the setting is 'ryan'", "ryan"], ["the column is not there", null]] as const) {
    const db = world(audience); sentPushes.length = 0; clock = T + 1 * MIN;
    if (audience === null) db.tables.set("crm_auto_send_config", [{ id: true }]);
    says(db, player(db, 700, 501), "the lights are off");
    await tick(db, clock);
    is(`${label}: the emergency goes to Ryan's phone and nobody else's`, tos(), ["tok-ryan"]);
    is("  and still starts with the name of the person who owns it", sentPushes[0]?.title, "Abraham: lights off at Soccer Central Field 4");
    await tick(db, clock + 10 * MIN);
    is("  the repeat too", tos(), ["tok-ryan", "tok-ryan"]);
  }

  console.log("\n3. an ordinary chat: Deonna first, Miguel after 10 minutes, never the city manager");
  {
    const db = world(); sentPushes.length = 0;
    chat(db, "c1", T + 1 * MIN);
    const r1 = await pass3(db, T + 2 * MIN, ["c1"]);
    is("the first push goes to Deonna, with Ryan copied", [r1[0]?.action, tos()], ["sent", ["tok-deonna", "tok-ryan"]]);
    is("  it starts with her name", [...new Set(sentPushes.map((p) => p.title))], ["Deonna: Needs a person"]);
    is("  San Antonio's manager is not pushed", sentPushes.filter((p) => p.to === "tok-abraham").length, 0);
    const n = sentPushes.length;
    await pass3(db, T + 9 * MIN, ["c1"]);
    is("9 minutes with no reply: nobody else yet", sentPushes.length - n, 0);
    await pass3(db, T + 11 * MIN, ["c1"]);
    is("10 minutes with no reply from a person: Miguel", [tos(n), sentPushes.at(-1)?.title], [["tok-miguel"], "Deonna: Still needs a person"]);
    const n2 = sentPushes.length;
    await pass3(db, T + 12 * MIN, ["c1"]); await pass3(db, T + 20 * MIN, ["c1"]);
    is("  once only", sentPushes.length - n2, 0);
  }
  {
    const db = world(); sentPushes.length = 0;
    chat(db, "c2", T + 1 * MIN);
    await pass3(db, T + 2 * MIN, ["c2"]);
    db.rows("crm_thread_reads").push({ thread_id: "c2", user_id: "miguel", last_read_at: iso(T + 5 * MIN) });
    const n = sentPushes.length;
    await pass3(db, T + 11 * MIN, ["c2"]);
    is("rule 8: Miguel already opened the chat, so his 10 minute reminder is not sent", sentPushes.length - n, 0);
  }
  {
    const db = world(); sentPushes.length = 0;
    chat(db, "c3", T + 1 * MIN);
    await pass3(db, T + 2 * MIN, ["c3"]);
    // Deonna replies at 7:05. The chat is no longer waiting on a person.
    db.rows("crm_messages").push({ id: "r-c3", thread_id: "c3", direction: "outbound", body: "Got you", sent_at: iso(T + 5 * MIN), sent_by_user_id: "deonna", media_kind: null, is_auto_reply: false });
    Object.assign(db.rows("crm_threads").find((t) => t.id === "c3")!, { last_message_direction: "outbound", last_message_at: iso(T + 5 * MIN) });
    const n = sentPushes.length;
    await pass3(db, T + 11 * MIN, ["c3"]); await pass3(db, T + 40 * MIN, ["c3"]);
    is("rule 9: a reply to the player clears it for everyone: no Miguel push, no unanswered push", sentPushes.length - n, 0);
    // rule 11: the player writes again
    db.rows("crm_messages").push({ id: "m-c3-b", thread_id: "c3", direction: "inbound", body: "one more thing", sent_at: iso(T + 50 * MIN), sent_by_user_id: null, media_kind: null, is_auto_reply: false });
    Object.assign(db.rows("crm_threads").find((t) => t.id === "c3")!, { last_message_direction: "inbound", last_message_at: iso(T + 50 * MIN) });
    await pass3(db, T + 51 * MIN, ["c3"]);
    is("rule 11: a new message from the player pushes as a new item", tos(n), ["tok-deonna", "tok-ryan"]);
  }
  {
    const db = world(); sentPushes.length = 0;
    db.tables.set("crm_auto_send_config", [{ id: true, live_alert_audience: "everyone", copy_ryan_chat: false, copy_ryan_unanswered: false }]);
    chat(db, "c4", T + 1 * MIN);
    await pass3(db, T + 2 * MIN, ["c4"]);
    is("Ryan's copy of ordinary chats turned off: Deonna alone", tos(), ["tok-deonna"]);
    const n = sentPushes.length;
    await pass3(db, T + 32 * MIN, ["c4"]);
    is("  and of unanswered chats off: Deonna and Miguel, not Ryan (plus Miguel's 10 minute push)", tos(n), ["tok-deonna", "tok-miguel", "tok-miguel"]);
  }
  {
    const db = world(); sentPushes.length = 0;
    chat(db, "c5", T + 1 * MIN, "I was charged twice for my membership", { assigned_to_user_id: "garrett" });
    await pass3(db, T + 2 * MIN, ["c5"]);
    is("an assigned chat goes to its assignee, by name", [tos(), [...new Set(sentPushes.map((p) => p.title))]], [["tok-garrett", "tok-ryan"], ["Garrett: Needs a person"]]);
  }

  console.log("\n4. a chat nobody has answered: Deonna and Miguel, once");
  {
    const db = world(); sentPushes.length = 0;
    chat(db, "u1", T + 1 * MIN);
    await pass3(db, T + 2 * MIN, ["u1"]); await pass3(db, T + 11 * MIN, ["u1"]);
    const n = sentPushes.length;
    await pass3(db, T + 30 * MIN, ["u1"]);
    is("just before it is overdue: nothing", sentPushes.length - n, 0);
    await pass3(db, T + 32 * MIN, ["u1"]);
    is("overdue: Deonna and Miguel, Ryan copied", tos(n), ["tok-deonna", "tok-miguel", "tok-ryan"]);
    yes("  it starts with her name and says how long", /^Deonna: Overdue/.test(sentPushes.at(-1)?.title ?? "") && /Waiting 31 min for a person\./.test(sentPushes.at(-1)?.body ?? ""), `${sentPushes.at(-1)?.title} / ${sentPushes.at(-1)?.body}`);
    const n2 = sentPushes.length;
    await pass3(db, T + 33 * MIN, ["u1"]); await pass3(db, T + 3 * 60 * MIN, ["u1"]); await pass3(db, T + 5 * 60 * MIN, ["u1"]);
    is("  once: no two-hourly push to Ryan, and no push to every admin", sentPushes.length - n2, 0);
    is("  Nick never got one", sentPushes.filter((p) => p.to === "tok-nick").length, 0);
  }
  {
    const db = world(); sentPushes.length = 0;
    chat(db, "u2", T + 1 * MIN);
    await pass3(db, T + 2 * MIN, ["u2"]); await pass3(db, T + 11 * MIN, ["u2"]);
    db.rows("crm_thread_reads").push({ thread_id: "u2", user_id: "deonna", last_read_at: iso(T + 20 * MIN) });
    const n = sentPushes.length;
    await pass3(db, T + 32 * MIN, ["u2"]);
    is("rule 8: Deonna opened it, so the unanswered push skips her and reaches the others", tos(n), ["tok-miguel", "tok-ryan"]);
  }

  console.log("\n2. a hosting complaint on a played match: one item for the four");
  {
    const db = world(); sentPushes.length = 0;
    // Match 510 was played two hours ago at Soccer Central and is not marked cut short.
    db.rows("mdapi_matches").push({ api_id: 510, field_title: "Soccer Central Field 4", city_identifier: "SATX", start_date: "2026-12-30T16:00:00.000Z", start_date_utc: iso(T - 180 * MIN), end_date_utc: iso(T - 120 * MIN), is_cancelled: false });
    for (const n of [800, 801]) { db.rows("mdapi_match_players").push({ user_id: n, match_api_id: 510, is_cancelled: false, paid_status: "PAID", deleted_at: null }); db.rows("mdapi_users").push({ id: n, first_name: `Player${n}` }); }
    chat(db, "h1", T + 1 * MIN, "Host was very late and we lost half the match", { player_id: 800 });
    const r1 = await pass3(db, T + 2 * MIN, ["h1"]);
    is("the first complaint pushes the manager, Deonna, Miguel and Ryan", [r1[0]?.action, tos()], ["sent", ALL4_SATX]);
    is("  as a hosting item in the manager's name", [...new Set(sentPushes.map((p) => p.title))], ["Abraham: hosting complaint, Soccer Central Field 4 4:00 PM"]);
    yes("  saying no credit was given and nothing promised", /The bot gave no credit and promised nothing\./.test(sentPushes[0]?.body ?? ""));
    const n = sentPushes.length;
    chat(db, "h2", T + 3 * MIN, "no host showed up at soccer central today", { player_id: 801 });
    const r2 = await pass3(db, T + 4 * MIN, ["h2"]);
    is("a second player on the same match joins that item: nobody is pushed again", [r2[0]?.reason, sentPushes.length - n], ["Joins the hosting item for this match.", 0]);
    await pass3(db, T + 12 * MIN, ["h1", "h2"]);
    is("  and there is no separate 10 minute push for a hosting item", sentPushes.length - n, 0);
    // A match that IS marked cut short is credited by the bot's own rule and is not an item for a person.
    db.rows("mdapi_matches").push({ api_id: 511, field_title: "Sporti", city_identifier: "SATX", start_date: "2026-12-30T16:00:00.000Z", start_date_utc: iso(T - 180 * MIN), end_date_utc: iso(T - 120 * MIN), is_cancelled: false });
    db.rows("mdapi_match_players").push({ user_id: 802, match_api_id: 511, is_cancelled: false, paid_status: "PAID", deleted_at: null }); db.rows("mdapi_users").push({ id: 802, first_name: "Player802" });
    db.rows("match_cut_short").push({ env: "production", match_id: 511, reason: "lights", minutes_played: 20 });
    chat(db, "h3", T + 5 * MIN, "the host was late", { player_id: 802 });
    const n2 = sentPushes.length;
    await pass3(db, T + 6 * MIN, ["h3"]);
    is("POSITIVE CONTROL: the same words about a match marked cut short are an ordinary chat (Deonna)", tos(n2), ["tok-deonna", "tok-ryan"]);
  }
  {
    const db = world("ryan"); sentPushes.length = 0;
    db.rows("mdapi_matches").push({ api_id: 520, field_title: "LBJ", city_identifier: "ATX", start_date: "2026-12-30T16:00:00.000Z", start_date_utc: iso(T - 180 * MIN), end_date_utc: iso(T - 120 * MIN), is_cancelled: false });
    db.rows("mdapi_match_players").push({ user_id: 810, match_api_id: 520, is_cancelled: false, paid_status: "PAID", deleted_at: null }); db.rows("mdapi_users").push({ id: 810, first_name: "Player810" });
    chat(db, "h4", T + 1 * MIN, "the manager never showed", { player_id: 810, city_code: "ATX" });
    await pass3(db, T + 2 * MIN, ["h4"]);
    is("while the setting is Ryan only, a hosting item goes to Ryan alone, in the manager's name", [tos(), sentPushes[0]?.title], [["tok-ryan"], "Garrett: hosting complaint, LBJ 4:00 PM"]);
  }

  console.log("\n5. a bot question: Ryan and Deonna, and Ryan again after 3 hours");
  {
    const db = world(); sentPushes.length = 0;
    db.rows("crm_threads").push({ id: "q-thread", player_id: null, phone_number: "+15125550142" });
    await pushBotQuestion(sb(db), "q-thread", "Can a guest use the free first match?");
    is("a new question goes to Ryan and Deonna", tos(), ["tok-deonna", "tok-ryan"]);
    is("  and is Ryan's", sentPushes[0]?.title, "Ryan: bot question · Number ending 0142");
    const L = T;
    db.rows("crm_bot_questions").push(
      { id: "q-new", thread_id: "q-thread", question: "Can a guest use the free first match?", status: "open", created_at: iso(L + 1 * MIN) },
      { id: "q-old", thread_id: "q-thread", question: "An old one", status: "open", created_at: iso(L - 20 * 86400e3) },
      { id: "q-done", thread_id: "q-thread", question: "Answered", status: "answered", created_at: iso(L + 1 * MIN) },
    );
    is("2 hours 59 on: no reminder is due", (await stillOpenAfter3h(sb(db), L + 180 * MIN, L)).map((q) => q.id), []);
    const due = await stillOpenAfter3h(sb(db), L + 182 * MIN, L);
    is("3 hours on and still open: that question, and never one from before launch or one that was answered", due.map((q) => q.id), ["q-new"]);
    const n = sentPushes.length;
    await pushBotQuestion(sb(db), "q-thread", due[0].question, true, due[0].id);
    is("  the reminder goes to Ryan alone", [tos(n), sentPushes.at(-1)?.title], [["tok-ryan"], "Ryan: bot question still open · Number ending 0142"]);
    is("  once: it is not due again", (await stillOpenAfter3h(sb(db), L + 400 * MIN, L)).map((q) => q.id), []);
  }

  console.log("\nrule 8: the icon badge is per person");
  {
    const db = world();
    db.rows("crm_thread_reads").push({ thread_id: "t1", user_id: "deonna", last_read_at: iso(T + 5 * MIN) }, { thread_id: "t2", user_id: "deonna", last_read_at: iso(T - 5 * MIN) });
    const threads = [{ id: "t1", city_code: "SATX", last_message_at: iso(T) }, { id: "t2", city_code: "ATX", last_message_at: iso(T) }];
    const opened = await openedSince(sb(db), threads, ["deonna", "miguel"]);
    is("a chat counts as opened only if it was opened after the player last wrote", [...opened], ["deonna|t1"]);
    const staffRows = [{ id: "deonna", can_access_chats: true }, { id: "miguel", is_admin: true }];
    is("Deonna's badge drops to 1; Miguel's stays 2", [...badgeCounts(staffRows, threads, ["deonna", "miguel"], opened).values()], [1, 2]);
    // The player writes again on t1: it is back on her badge.
    const again = await openedSince(sb(db), [{ ...threads[0], last_message_at: iso(T + 9 * MIN) }, threads[1]], ["deonna", "miguel"]);
    is("rule 11: a new message from the player puts it back on her badge", [...badgeCounts(staffRows, threads, ["deonna", "miguel"], again).values()], [2, 2]);
  }

  console.log("\nNOTHING OLD SENDS A PUSH");
  {
    const L = T; // launch
    is("a message from before launch does not count as arrived after it", arrivedAfterLaunch(iso(L - 1), L), false);
    is("  POSITIVE CONTROL: one at launch or later does", [arrivedAfterLaunch(iso(L), L), arrivedAfterLaunch(iso(L + MIN), L)], [true, true]);
    is("  a missing time never pushes", [arrivedAfterLaunch(null, L), arrivedAfterLaunch("", L)], [false, false]);
    yes("the shipped launch time is a real instant", Number.isFinite(Date.parse(PUSH_LAUNCH_ISO)));

    const db = world(); sentPushes.length = 0; clock = L + 2 * MIN;
    says(db, player(db, 900, 501), "the lights are off", L - 3 * MIN);
    const newer = player(db, 901, 501);
    const a = await tick(db, clock, L);
    is("a live report written before launch: not filed, nobody pushed", [a.found.reports, sentPushes.length], [0, 0]);
    says(db, newer, "the lights are off", L + 1 * MIN);
    const b = await tick(db, clock, L);
    is("  POSITIVE CONTROL: the same words after launch are filed and pushed", [b.found.reports, sentPushes.length > 0], [1, true]);

    const db2 = world(); sentPushes.length = 0;
    const now = L + 5 * MIN;
    chat(db2, "old-two-weeks", L - 14 * 86400e3);   // one of the nine that an open bot question was hiding
    chat(db2, "old-yesterday", L - 20 * 3600e3);    // overdue backlog: would get the unanswered push
    chat(db2, "old-eleven-min", L - 11 * MIN);      // would get its first push and Miguel's 10 minute push
    chat(db2, "new", L + 2 * MIN);
    const res = await pass3(db2, now, ["old-two-weeks", "old-yesterday", "old-eleven-min", "new"], L);
    const by = new Map(res.map((r) => [r.thread_id, r]));
    is("all four are Needs a person (none is hidden)", res.filter((r) => r.action === "not_human").length, 0);
    is("the three old chats are skipped, each for that reason", ["old-two-weeks", "old-yesterday", "old-eleven-min"].map((id) => `${by.get(id)?.action}: ${by.get(id)?.reason}`), Array(3).fill("skipped: From before launch: in Needs a person, no push."));
    is("  nothing was claimed or logged for them: no first push, no 10 minute push, no unanswered push", [db2.rows("app_push_chat_waits").filter((w) => w.thread_id !== "new").length, db2.rows("app_push_log").filter((l) => !String(l.subject).startsWith("new")).length], [0, 0]);
    is("POSITIVE CONTROL: the chat with a message after launch is pushed", [by.get("new")?.action, tos()], ["sent", ["tok-deonna", "tok-ryan"]]);
    const before = sentPushes.length;
    const res2 = await pass3(db2, now, ["old-eleven-min"], L - 30 * 86400e3);
    is("POSITIVE CONTROL: without the launch rule that chat would have pushed (first push and Miguel's)", [res2[0]?.action, tos(before)], ["sent", ["tok-deonna", "tok-miguel", "tok-ryan"]]);
  }

  console.log("\nbefore the migrations are applied");
  {
    const missing = { from: () => { const q: Record<string, unknown> = {}; for (const k of ["select", "eq", "in", "is", "gt", "gte", "lte", "not", "order", "limit"]) q[k] = () => q; q.then = (f: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'relation "public.crm_live_alerts" does not exist' } }).then(f); return q; } } as unknown as SupabaseClient;
    is("without 0296 the alert pass says so and does nothing", await runLiveAlerts(missing, { now: T }), { skipped: "migration 0296 is not applied" });
    is("  and no chat is treated as covered", (await liveAlertThreadIds(missing)).size, 0);
    const db = world(); sentPushes.length = 0;
    db.tables.set("crm_auto_send_config", [{ id: true }]); // neither 0296's column nor 0297's
    chat(db, "pre", T + 1 * MIN);
    await pass3(db, T + 2 * MIN, ["pre"]);
    is("without 0297 the ordinary push works, with Ryan's copy on", tos(), ["tok-deonna", "tok-ryan"]);
  }

  /* ONE NUMBER PER PERSON (Ryan, 2027-01-01): the icon, the badge sync and the red numbers in the app are all
   * waitingFor. Miguel's phone kept an old number because nothing lowered it. */
  console.log("\none shared count: the push, the silent correction and the app read the same thing");
  const num = async (db: FakeDb, id: string) => (await waitingFor(sb(db), [id]))?.get(id)?.length;
  const opens = (db: FakeDb, user: string, thread: string, at: number) => db.rows("crm_thread_reads").push({ thread_id: thread, user_id: user, last_read_at: iso(at) });
  const answers = (db: FakeDb, thread: string, by: string, at: number) => { Object.assign(db.rows("crm_threads").find((t) => t.id === thread)!, { last_message_direction: "outbound", last_message_at: iso(at) }); db.rows("crm_messages").push({ id: `r-${thread}-${at}`, thread_id: thread, direction: "outbound", body: "On it", sent_at: iso(at), sent_by_user_id: by, media_kind: null, is_auto_reply: false }); };
  const iconOf = (db: FakeDb, id: string) => db.rows("app_push_tokens").find((t) => t.token === `tok-${id}`)!.badge;
  {
    const db = world(); sentPushes.length = 0; clock = T + 5 * MIN;
    for (const id of ["a", "b", "c"]) chat(db, id, T, undefined, { city_code: id === "c" ? "SATX" : null });
    is("three chats need a person: Miguel's number is 3, San Antonio's manager's is 1", [await num(db, "miguel"), await num(db, "abraham")], [3, 1]);
    const r = await pass3(db, T + 11 * MIN, ["a"]);
    is("  the push that reaches Miguel carries that 3", [r[0]?.action, sentPushes.filter((p) => p.to === "tok-miguel").map((p) => p.badge)], ["sent", [3]]);
    is("  and it is written on his phone's row", iconOf(db, "miguel"), 3);

    let n = sentPushes.length;
    await syncAppBadges(sb(db));
    is("the minute after: his phone is right already, so nothing goes to it", sentPushes.slice(n).filter((p) => p.to === "tok-miguel").length, 0);

    console.log("  somebody else handles one");
    answers(db, "a", "deonna", T + 12 * MIN); n = sentPushes.length;
    await syncAppBadges(sb(db));
    const low = sentPushes.slice(n).find((p) => p.to === "tok-miguel");
    is("Deonna answers a chat: Miguel's icon is lowered to 2 within the minute", [low?.badge, iconOf(db, "miguel")], [2, 2]);
    is("  silently: a number and nothing else, no title, body or sound", low?.keys, "badge,to");
    n = sentPushes.length; await syncAppBadges(sb(db)); await syncAppBadges(sb(db));
    is("  and never again for the same number", sentPushes.length - n, 0);
    Object.assign(db.rows("crm_threads").find((t) => t.id === "b")!, { status: "closed" }); await syncAppBadges(sb(db));
    is("a close lowers it too", [await num(db, "miguel"), iconOf(db, "miguel")], [1, 1]);
    Object.assign(db.rows("crm_threads").find((t) => t.id === "c")!, { assigned_to_user_id: "deonna" });
    is("assigning a chat to somebody does not: it is still unanswered", await num(db, "miguel"), 1);
  }
  {
    console.log("  one person reads one");
    const db = world(); sentPushes.length = 0;
    for (const id of ["a", "b"]) chat(db, id, T);
    await syncAppBadges(sb(db));
    opens(db, "miguel", "a", T + 2 * MIN); const n = sentPushes.length;
    await syncAppBadges(sb(db));
    is("Miguel opens a chat: his number drops to 1, Ryan's and Deonna's stay 2", [await num(db, "miguel"), await num(db, "ryan"), await num(db, "deonna")], [1, 2, 2]);
    is("  and only his phone is corrected", sentPushes.slice(n).map((p) => [p.to, p.badge]), [["tok-miguel", 1]]);
    is("  the notifications to clear: his for that chat, nobody else's", [await doneThreads(sb(db), "miguel", ["a", "b"], new Set(["b"])), await doneThreads(sb(db), "ryan", ["a", "b"], new Set(["a", "b"]))], [["a"], []]);
    Object.assign(db.rows("crm_threads").find((t) => t.id === "a")!, { last_message_at: iso(T + 9 * MIN) });
    db.rows("crm_messages").push({ id: "a-again", thread_id: "a", direction: "inbound", body: "Hello?", sent_at: iso(T + 9 * MIN), sent_by_user_id: null, media_kind: null, is_auto_reply: false });
    is("the player writes again: it is back on his", await num(db, "miguel"), 2);
  }
  {
    console.log("  what stays on the lock screen");
    const db = world();
    chat(db, "waits", T); db.rows("crm_bot_questions").push({ id: "q", thread_id: "asked", status: "open", answered_at: null, created_at: iso(T) }, { id: "q2", thread_id: "settled", status: "answered", answered_at: iso(T), created_at: iso(T) });
    db.rows("crm_live_alerts").push({ id: "al", closed_at: null }, { id: "over", closed_at: iso(T) });
    db.rows("crm_live_alert_reports").push({ alert_id: "al", thread_id: "lights", message_id: "x1", created_at: iso(T) }, { alert_id: "over", thread_id: "ended", message_id: "x2", created_at: iso(T) });
    const asked = ["waits", "asked", "settled", "lights", "ended", "handled"];
    is("cleared: handled, a settled question, an ended alert. Kept: waiting, an open question, an open alert", await doneThreads(sb(db), "ryan", asked, new Set(["waits"])), ["settled", "ended", "handled"]);
    opens(db, "ryan", "lights", T + MIN); opens(db, "ryan", "asked", T - MIN);
    is("  an alert he opened is cleared; one he last opened before it was raised is not", await doneThreads(sb(db), "ryan", asked, new Set(["waits"])), ["settled", "lights", "ended", "handled"]);
    is("nothing delivered: nothing is asked of the database", await (async () => { const d = world(); d.asked = {}; await doneThreads(sb(d), "ryan", [], new Set()); return d.asked; })(), {});
  }
  {
    console.log("  a burst, and many open chats");
    const burst = async (chats: number) => { const db = world(); sentPushes.length = 0; const ids = Array.from({ length: chats }, (_, i) => `b${i}`); for (const id of ids) chat(db, id, T); db.asked = {}; const human = humanSource(sb(db));
      await notifyAppNeedsHuman(sb(db), T + 3 * MIN, { hasModelKey: false, onlyEmails: null, launchMs: 0, threadIds: ids, human }); const mid = sentPushes.length; await syncAppBadges(sb(db), human); return { drafts: db.asked.crm_ai_drafts, pushes: mid, silent: sentPushes.length - mid, miguel: iconOf(db, "miguel") }; };
    const five = await burst(5), forty = await burst(40);
    is("40 chats in one minute: one push each to Deonna and Ryan, and the silent correction once per other phone", [forty.pushes, forty.silent], [80, 4]);
    is("  Miguel is not pushed yet, and his icon still says 40", forty.miguel, 40);
    is("  the queue's drafts are read once for the pass and once for every badge together: three reads (five until 2027-01-02, when the three flag reads became one), for 5 chats as for 40", [five.drafts, forty.drafts], [3, 3]);
    const db = world(); for (let i = 0; i < 1500; i++) chat(db, `m${i}`, T); db.asked = {};
    is("1,500 open chats: counted in full", await num(db, "miguel"), 1500);
    yes("  the reads are asked for in parts, not per chat", (db.asked.crm_thread_reads ?? 0) <= 15, String(db.asked.crm_thread_reads));
  }
  {
    console.log("  when something is not there");
    const db = world(); chat(db, "a", T); sentPushes.length = 0; expoDown = true;
    const down = await syncAppBadges(sb(db)); expoDown = false;
    is("Expo is down: not written as sent, so the next minute tries again", [down.sent, iconOf(db, "miguel"), (await syncAppBadges(sb(db))).sent > 0, iconOf(db, "miguel")], [0, null, true, 1]);
    const old = world(); chat(old, "a", T); const from = old.from.bind(old); sentPushes.length = 0;
    (old as unknown as { from: unknown }).from = (t: string) => { const q = from(t); if (t === "app_push_tokens") { const sel = q.select.bind(q); (q as unknown as { select: unknown }).select = (c?: string) => (/badge/.test(c ?? "") ? Promise.resolve({ data: null, error: { message: "column app_push_tokens.badge does not exist" } }) : sel()); } return q; };
    is("before 0298: the correction says so and sends nothing", [(await syncAppBadges(sb(old))).skipped, sentPushes.length], ["migration 0298 is not applied", 0]);
    is("an account without Player Chats, a service account and nobody: nothing waits", [waitingOn({ id: "x" } as BadgeStaff, [{ id: "a", city_code: null }]).length, waitingOn({ id: "s", is_admin: true, is_service_account: true }, [{ id: "a", city_code: null }]).length, waitingOn(null, [{ id: "a", city_code: null }]).length], [0, 0, 0]);
    const route = readFileSync("src/app/api/app/badge/route.ts", "utf8"), push = readFileSync("src/lib/appPush.ts", "utf8");
    yes("the app's route and the push count with the same function", route.includes("waitingFor(auth.supabase, [auth.appUserId])") && push.includes("waitingFor(sb, ids, source)"));
    yes("the route never answers 0 for a count it could not read", route.includes("if (!waiting) return") && !/count: 0/.test(route));
  }

  /* A 0 NEVER TAKES AN UNREAD ALERT OFF A LOCK SCREEN (Ryan, 2027-01-01). iOS clears all of an app's
   * notifications when a push sets its badge to 0, and the badge counts chats only. */
  console.log("\na 0 is held back while an alert that is not a chat is open and unread");
  const closeChat = (db: FakeDb, id: string) => Object.assign(db.rows("crm_threads").find((t) => t.id === id)!, { status: "closed" });
  const sync = async (db: FakeDb, at: number) => { clock = at; const n = sentPushes.length; await syncAppBadges(sb(db)); return sentPushes.slice(n).map((p) => `${p.to.slice(4)}:${p.badge}`).sort(); };
  const held = async (db: FakeDb, ids = ["miguel", "nick"]) => [...await zeroHeld(sb(db), ids)];
  /** One ordinary chat waiting on everybody, every icon at 1, then lights off at the 7:00 PM match. */
  const night = async () => {
    const db = world(); sentPushes.length = 0; chat(db, "c", T - 30 * MIN);
    await sync(db, T - 20 * MIN);
    const lights = player(db, 700, 501); says(db, lights, "the lights are off", T + MIN); await tick(db, T + 2 * MIN);
    return { db, lights };
  };
  {
    const { db, lights } = await night();
    is("a live alert goes to its four, each still showing the 1 chat", sentPushes.slice(-4).map((p) => [p.to, p.badge]).sort(), ["abraham", "deonna", "miguel", "ryan"].map((x) => [`tok-${x}`, 1]));
    closeChat(db, "c");
    is("the chat closes while the alert is unread: Nick, who was not sent it, goes to 0. The others are not touched", await sync(db, T + 4 * MIN), ["nick:0"]);
    is("  Miguel's count is 0, and his phone is still written down as 1", [await num(db, "miguel"), iconOf(db, "miguel")], [0, 1]);
    is("  still held a minute later, and nothing is sent twice", await sync(db, T + 5 * MIN), []);
    Object.assign(db.rows("crm_live_alerts")[0], { closed_at: iso(T + 6 * MIN), closed_reason: "handled" });
    is("the alert is closed: now their 0 goes, silently, once", [await sync(db, T + 7 * MIN), sentPushes.at(-1)?.keys, await sync(db, T + 8 * MIN)], [["abraham:0", "deonna:0", "miguel:0", "ryan:0"], "badge,to", []]);
    void lights;
  }
  {
    const { db, lights } = await night(); closeChat(db, "c"); await sync(db, T + 4 * MIN);
    opens(db, "miguel", lights, T + 5 * MIN);
    is("Miguel reads the alert: his 0 goes. Deonna and Ryan have not, so theirs is still held", await sync(db, T + 6 * MIN), ["miguel:0"]);
    db.rows("app_push_log").push({ id: "zz", app_user_id: "miguel", subject: `live:${db.rows("crm_live_alerts")[0].id}:9`, ticket_status: "ok", dry_run: false, created_at: iso(T + 15 * MIN) });
    is("  a repeat sent after he looked is unread again", await held(db), ["miguel"]);
    is("  and is not cleared from his lock screen when the app opens", await doneThreads(sb(db), "miguel", [lights, "c"], new Set()), ["c"]);
  }
  {
    const db = world(); sentPushes.length = 0; chat(db, "c", T - 30 * MIN); await sync(db, T); closeChat(db, "c");
    is("nobody was sent any other alert: everybody with a number goes to 0", await sync(db, T + MIN), ["abraham:0", "deonna:0", "miguel:0", "nick:0", "ryan:0"]);
    const b = world(); sentPushes.length = 0; const lights = player(b, 701, 501); says(b, lights, "the lights are off", T + MIN); await tick(b, T + 2 * MIN);
    is("a push with words to somebody with no chats waiting carries no number at all, never a 0", sentPushes.map((p) => p.badge), [undefined, undefined, undefined, undefined]);
    is("  and nothing is written down as shown", iconOf(b, "miguel") ?? null, null);
  }
  {
    console.log("  hosting complaints and bot questions");
    const log = (db: FakeDb, subject: string, over: Row = {}) => db.rows("app_push_log").push({ id: `l${++db.seq}`, app_user_id: "miguel", subject, ticket_status: "ok", dry_run: false, created_at: iso(T), reason: null, ...over });
    is("what a logged push was about", ["live:ab-1:3", "hosting:501", "t1:bot-question", "q1:bot-question:again", "t1", "t1:second:m1", "t1:unanswered:m1"].map((x) => sentAlertOf(x)?.kind ?? null), ["live", "hosting", "question-chat", "question", null, null, null]);
    const host = world(); host.rows("crm_threads").push({ id: "h", status: "open" }); log(host, "hosting:501", { reason: "Hosting complaint, match 501 · chat h" });
    is("an unread hosting complaint holds", await held(host), ["miguel"]);
    host.rows("crm_messages").push({ id: "bot", thread_id: "h", direction: "outbound", sent_by_user_id: null, sent_at: iso(T + MIN) });
    is("  the bot writing to the player does not release it", await held(host), ["miguel"]);
    host.rows("crm_messages").push({ id: "rep", thread_id: "h", direction: "outbound", sent_by_user_id: "deonna", sent_at: iso(T + 2 * MIN) });
    is("  a person's reply does", await held(host), []);
    const shut = world(); shut.rows("crm_threads").push({ id: "h", status: "closed" }); log(shut, "hosting:501", { reason: "x · chat h" });
    is("  so does closing the chat", await held(shut), []);
    const ask = world(); log(ask, "t:bot-question"); log(ask, "q2:bot-question:again"); ask.rows("crm_bot_questions").push({ id: "q1", thread_id: "t", status: "open", answered_at: null }, { id: "q2", thread_id: "t2", status: "open", answered_at: null });
    is("an open bot question and a reminder hold", [...(await unreadAlerts(sb(ask), ["miguel"])).get("miguel")!].sort(), ["t", "t2"]);
    Object.assign(ask.rows("crm_bot_questions")[0], { status: "answered", answered_at: iso(T) }); opens(ask, "miguel", "t2", T + MIN);
    is("  one answered and the other read: released", await held(ask), []);
    // End to end: the real hosting push records which chat it is about.
    const real = world(); sentPushes.length = 0; real.rows("mdapi_users").push({ id: 950, first_name: "Zay" }); real.rows("mdapi_match_players").push({ user_id: 950, match_api_id: 502, is_cancelled: false, paid_status: "PAID", deleted_at: null });
    chat(real, "hc", T + 50 * MIN, "The host was very late and we lost half the match", { player_id: 950 }); clock = T + 53 * MIN;
    const r = await pass3(real, clock, ["hc"]);
    is("a hosting push sent for real holds for everyone it reached, until they read that chat", [r[0]?.reason, await held(real)], ["Hosting item", ["miguel"]]);
    opens(real, "miguel", "hc", clock + MIN); is("  read: released", await held(real), []);
  }
  {
    console.log("  when it cannot be told, the notification is kept");
    const log = (db: FakeDb, subject: string) => db.rows("app_push_log").push({ id: `l${++db.seq}`, app_user_id: "miguel", subject, ticket_status: "ok", dry_run: false, created_at: iso(T), reason: null });
    const gone = world(); log(gone, "live:vanished:1"); is("the alert's row is gone: held", await held(gone), ["miguel"]);
    const nochat = world(); log(nochat, "hosting:501"); is("a hosting push that does not say which chat: held", await held(nochat), ["miguel"]);
    const sending = world(); sending.rows("crm_live_alerts").push({ id: "s", closed_at: null, push_count: 1, pushes: [] }); is("an alert being sent this moment: everybody is held", await held(sending), ["miguel", "nick"]);
    const broken = world(); const from = broken.from.bind(broken); (broken as unknown as { from: unknown }).from = (t: string) => { if (t === "app_push_log") throw new Error("down"); return from(t); };
    is("the log cannot be read: everybody is held", await held(broken), ["miguel", "nick"]);
    const failed = world(); failed.rows("app_push_log").push({ id: "f", app_user_id: "miguel", subject: "live:x:1", ticket_status: "error", dry_run: false, created_at: iso(T) }); is("a push Expo refused never reached the phone: it holds nothing", await held(failed), []);
    const route = readFileSync("src/app/api/app/badge/route.ts", "utf8");
    yes("the app is told to leave its icon alone by the same check", route.includes("const hold = waiting.length === 0 && (await zeroHeld(auth.supabase, [auth.appUserId])).has(auth.appUserId);"));
  }

  is("nothing in this suite reached a real host", otherHosts, 0);
}

scenarios().then(() => {
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
}, (e) => { console.error(e); process.exit(1); });
