// Offline suite: scripts/run-suites.mjs runs it with NODE_OPTIONS=--conditions=react-server. Set the same to run it by hand.
/* LIVE MATCH ALERTS (Ryan, 2026-12-30): what counts as a live report, who is told and in what order, what
 * the push says, and A BUSY NIGHT run through the real server passes (findLiveReports, runLiveAlerts) on
 * an in-memory database with the Expo push service answered here. Nothing leaves this process: fetch is
 * replaced, and a call to any other host fails the suite.
 *
 * These guard what reaches a player (one fixed line, no time promised) and what reaches staff phones (one
 * alert per match, never one per player). Every "nothing was sent" is paired with a control that sends. */
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  alertPushText, alertStages, chatOwnerName, liveKindOf, liveMatchFor, nextAlertAction, startsWithWhy, wallTime, withOwner,
  LIVE_PLAYER_LINE, LIVE_STEP_MS, liveAudienceOf, type AlertStaff, type LiveMatch, type SentPush,
} from "../src/lib/liveMatchAlert";
import { notifyAppNeedsHuman } from "../src/lib/appPushHuman";
import { arrivedAfterLaunch, PUSH_LAUNCH_ISO } from "../src/lib/appPushHumanRules";
import { findLiveReports, runLiveAlerts, liveAlertThreadIds, isLiveReported } from "../src/lib/liveMatchAlertServer";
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

// ── 3. who, in what order ────────────────────────────────────────────────────────────────────────
console.log("\nwho is told, in order");
const person = (id: string, email: string, full_name: string, over: Partial<AlertStaff> = {}): AlertStaff => ({ id, email, full_name, hasDevice: true, notificationsOn: true, ...over });
const STAFF: AlertStaff[] = [
  person("abraham", "abraham@example.com", "Abraham Garcia", { is_city_manager: true, city_identifier: "SATX" }),
  person("garrett", "garrett@example.com", "Garrett Suits", { is_city_manager: true, city_identifier: "ATX" }),
  person("joba", "joba@example.com", "Joba Adeyinka", { is_city_manager: true, city_identifier: "HOU" }),
  person("yara", "yara@example.com", "Yara Usheta", { is_city_manager: true, city_identifier: "HOU" }),
  person("wilfried", "wilfried@example.com", "Wilfried Nyamsi", { is_city_manager: true, city_identifier: "STL", hasDevice: false }),
  person("ben", "ben@example.com", "Ben Faye", { is_city_manager: true, city_identifier: "ATL", notificationsOn: false }),
  person("sim", "staff-app-test@playmatchday.com", "Staff App Test (Austin)", { is_city_manager: true, city_identifier: "ATX", hasDevice: false }),
  person("deonna", "dgarcia@playmatchday.com", "Deonna Garcia"),
  person("ryan", "rmancuso@playmatchday.com", "Ryan Mancuso"),
  person("svc", "clubhouse-e2e@playmatchday.com", "E2E", { is_service_account: true, is_city_manager: true, city_identifier: "SATX" }),
];
const shape = (st: ReturnType<typeof alertStages>) => st.map((s) => `${s.owners.map((o) => o.firstName).join("+")}${s.cc.length ? ` (cc ${s.cc.map((o) => o.firstName).join("+")})` : ""}`);
is("San Antonio: the manager with Deonna copied, then Deonna, then Ryan", shape(alertStages(STAFF, "SATX")), ["Abraham (cc Deonna)", "Deonna", "Ryan"]);
is("Houston has two managers: both are named", shape(alertStages(STAFF, "HOU"))[0], "Joba+Yara (cc Deonna)");
is("Austin: the simulator-only test manager is not a working device", shape(alertStages(STAFF, "ATX"))[0], "Garrett (cc Deonna)");
is("a city with no manager starts with Deonna", shape(alertStages(STAFF, "OKC")), ["Deonna", "Ryan"]);
is("a manager with no working device: starts with Deonna", shape(alertStages(STAFF, "STL")), ["Deonna", "Ryan"]);
is("a manager with notifications off: starts with Deonna", shape(alertStages(STAFF, "ATL")), ["Deonna", "Ryan"]);
const noDeonna = STAFF.map((s) => (s.id === "deonna" ? { ...s, hasDevice: false } : s));
is("Deonna has no working device, no manager: starts with Ryan", shape(alertStages(noDeonna, "OKC")), ["Ryan"]);
is("  and a city with a manager skips her: the manager, then Ryan", shape(alertStages(noDeonna, "SATX")), ["Abraham", "Ryan"]);
is("a service account is never an owner", alertStages(STAFF, "SATX")[0].owners.map((o) => o.id), ["abraham"]);
is("why a city does not start with its manager: none", startsWithWhy(STAFF, "OKC"), "no city manager");
is("  no device", startsWithWhy(STAFF, "STL"), "Wilfried: no working device");
is("  notifications off", startsWithWhy(STAFF, "ATL"), "Ben: notifications off");
is("  POSITIVE CONTROL: San Antonio does start with its manager", startsWithWhy(STAFF, "SATX"), null);

// ── 4. the steps ─────────────────────────────────────────────────────────────────────────────────
console.log("\nthe steps (pure)");
const stages = alertStages(STAFF, "SATX");
const push = (stage: number, atMs: number, names: string[], okk = true): SentPush => ({ stage, at: new Date(atMs).toISOString(), to: names.map((n) => n.toLowerCase()), names, ok: okk });
const st = (pushes: SentPush[], over: Partial<Parameters<typeof nextAlertAction>[0]> = {}) => ({ createdAtMs: T, endsAtMs: T + 60 * MIN, pushes, lastOpen: null, handled: false, ...over });
is("a new alert: the first push, now", nextAlertAction(st([]), stages, T), { do: "push", stage: 0, note: null });
is("9 minutes later, nobody opened: wait", nextAlertAction(st([push(0, T, ["Abraham"])]), stages, T + 9 * MIN).do, "wait");
const second = nextAlertAction(st([push(0, T, ["Abraham"])]), stages, T + 10 * MIN);
yes("10 minutes, nobody opened: Deonna, told who was alerted and when", second.do === "push" && second.stage === 1 && second.note === "Abraham was alerted at 7:00 PM and has not opened it.", JSON.stringify(second));
const third = nextAlertAction(st([push(0, T, ["Abraham"]), push(1, T + 10 * MIN, ["Deonna"])]), stages, T + 20 * MIN);
yes("10 more: Ryan, the same way", third.do === "push" && third.stage === 2 && third.note === "Deonna was alerted at 7:10 PM and has not opened it.", JSON.stringify(third));
is("Ryan was told and nobody opened it: nobody is left, no more pushes", nextAlertAction(st([push(0, T, ["Abraham"]), push(1, T + 10 * MIN, ["Deonna"]), push(2, T + 20 * MIN, ["Ryan"])]), stages, T + 45 * MIN).do, "wait");
is("someone opened the chat: the reminders stop", nextAlertAction(st([push(0, T, ["Abraham"])], { lastOpen: { atMs: T + 4 * MIN, firstName: "Abraham" } }), stages, T + 13 * MIN).do, "wait");
const left = nextAlertAction(st([push(0, T, ["Abraham"])], { lastOpen: { atMs: T + 4 * MIN, firstName: "Abraham" } }), stages, T + 14 * MIN);
yes("  they left without a reply: 10 minutes after the open the reminders start again", left.do === "push" && left.stage === 1 && left.note === "Abraham opened it at 7:04 PM and has not replied.", JSON.stringify(left));
is("an open from BEFORE the last push does not hold it", nextAlertAction(st([push(0, T, ["Abraham"]), push(1, T + 10 * MIN, ["Deonna"])], { lastOpen: { atMs: T + 4 * MIN, firstName: "Abraham" } }), stages, T + 20 * MIN).do, "push");
const failed = nextAlertAction(st([push(0, T, ["Abraham"], false)]), stages, T + 1 * MIN);
yes("a push that reached no device: the next person is told at once", failed.do === "push" && failed.stage === 1 && /did not go through/.test(failed.note ?? ""), JSON.stringify(failed));
is("a person replied or marked it done: closed", nextAlertAction(st([push(0, T, ["Abraham"])], { handled: true }), stages, T + 3 * MIN), { do: "close", reason: "handled" });
is("the match ended: everything stops", nextAlertAction(st([push(0, T, ["Abraham"])]), stages, T + 60 * MIN), { do: "close", reason: "match ended" });
is("the job ran 35 minutes late: ONE step, not three", nextAlertAction(st([push(0, T, ["Abraham"])]), stages, T + 35 * MIN), { do: "push", stage: 1, note: "Abraham was alerted at 7:00 PM and has not opened it." });
is("LIVE_STEP_MS is 10 minutes", LIVE_STEP_MS, 600000);

// ── 5. the words ─────────────────────────────────────────────────────────────────────────────────
console.log("\nthe words");
const text = alertPushText({ stage: stages[0], kind: "lights", fieldTitle: "Soccer Central", startWall: "7:00 PM", said: { firstName: "Marco", text: "the lights are off and nobody is here" }, players: 3, note: null });
is("the title starts with the owner's first name", text.title, "Abraham: lights off at Soccer Central");
is("then the kickoff, what the player said, how many wrote in, and whether it ran", text.body, "7:00 PM kickoff. Marco: \"the lights are off and nobody is here\". 3 players wrote in. Did the match run? Mark it cut short on Gameday if play was lost.");
is("two managers: both names", alertPushText({ stage: alertStages(STAFF, "HOU")[0], kind: "no_host", fieldTitle: "ATH Katy", startWall: "8:00 PM", said: null, players: 1, note: null }).title, "Joba and Yara: no host at ATH Katy");
is("one player is 'player'", alertPushText({ stage: stages[1], kind: "gate", fieldTitle: "LBJ", startWall: "6:30 PM", said: null, players: 1, note: "Abraham was alerted at 7:00 PM and has not opened it." }).body, "6:30 PM kickoff. 1 player wrote in. Abraham was alerted at 7:00 PM and has not opened it. Did the match run? Mark it cut short on Gameday if play was lost.");
yes("no em dash or en dash in any of it", ![text.title, text.body, LIVE_PLAYER_LINE].some((s) => /[—–]/.test(s)));
is("the player is told only that the team was alerted", LIVE_PLAYER_LINE, "Thanks for letting us know. The team has been alerted.");
yes("  and no time is promised", !/\b(soon|shortly|minutes?|hours?|tonight|right away|asap|momentarily)\b|\d/i.test(LIVE_PLAYER_LINE));
yes("  POSITIVE CONTROL: that check finds a promise", /\b(soon|shortly|minutes?|hours?|tonight|right away|asap|momentarily)\b|\d/i.test("Someone will be there in 10 minutes."));
yes("the line is a handoff line: it never trips the kill switch and a person owns the chat after it", isHandoffLine(LIVE_PLAYER_LINE));

console.log("\nevery other push that needs a person starts with its owner");
const who = STAFF.map((s) => ({ id: s.id, email: s.email, full_name: s.full_name, is_city_manager: s.is_city_manager, is_service_account: s.is_service_account, city_identifier: s.city_identifier }));
is("an assigned chat: the assignee", chatOwnerName(who, "deonna", "SATX"), "Deonna");
is("unassigned: the city's manager", chatOwnerName(who, null, "SATX"), "Abraham");
is("unassigned, two managers: both", chatOwnerName(who, null, "HOU"), "Joba and Yara");
is("unassigned, Austin: the test account is not named", chatOwnerName(who, null, "ATX"), "Garrett");
is("no manager in the city: Deonna", chatOwnerName(who, null, "OKC"), "Deonna");
is("no city at all: Deonna", chatOwnerName(who, null, null), "Deonna");
is("no Deonna: Ryan", chatOwnerName(who.filter((u) => u.id !== "deonna"), null, null), "Ryan");
is("the title", withOwner("Abraham", "Needs a person"), "Abraham: Needs a person");
is("  never twice", withOwner("Abraham", "Abraham: Needs a person"), "Abraham: Needs a person");

// ── 6. A BUSY NIGHT, through the real passes ─────────────────────────────────────────────────────
// An in-memory stand-in for the tables the passes touch, with the two unique rules that are the claims.
type Row = Record<string, unknown>;
type Filter = (r: Row) => boolean;
class FakeDb {
  tables = new Map<string, Row[]>();
  unique: Record<string, string[][]> = { crm_live_alerts: [["env", "match_id"]], crm_live_alert_reports: [["message_id"]] };
  seq = 0;
  rows(t: string) { if (!this.tables.has(t)) this.tables.set(t, []); return this.tables.get(t)!; }
  from(t: string) { return new Query(this, t); }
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
const sentPushes: { to: string; title: string; body: string }[] = [];
const dead = new Set<string>();
let otherHosts = 0;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  if (!String(url).startsWith("https://exp.host/")) { otherHosts++; throw new Error(`unexpected request to ${String(url)}`); }
  const msgs = JSON.parse(String(init?.body ?? "[]")) as { to: string; title: string; body: string }[];
  const data = msgs.map((m) => {
    if (dead.has(m.to)) return { status: "error", message: "the device could not be reached", details: { error: "MessageRateExceeded" } };
    sentPushes.push({ to: m.to, title: m.title, body: m.body });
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
  );
  for (const id of ["abraham", "garrett", "deonna", "ryan"]) db.rows("app_push_tokens").push({ token: `tok-${id}`, app_user_id: id, build_type: "app_store" });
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

async function busyNight() {
console.log("\nA BUSY NIGHT: many reports at once");
{
  const db = world(); sentPushes.length = 0; dead.clear(); clock = T + 8 * MIN;
  const satx = Array.from({ length: 10 }, (_, i) => player(db, 100 + i, 501));
  const atx = Array.from({ length: 3 }, (_, i) => player(db, 200 + i, 502));
  satx.forEach((t, i) => says(db, t, i % 2 ? "the lights are off and there is no host" : "lights are not on, nobody is here", clock - i * 1000));
  atx.forEach((t) => says(db, t, "the gate is locked", clock));
  says(db, player(db, 300, 501), "How do I get my receipts?");                                   // not a problem
  says(db, player(db, 301, null), "the lights are off");                                         // no spot in any match
  says(db, player(db, 302, 501, { waiting: true }), "the lights are off");                       // a checkout that never finished
  says(db, player(db, 303, 503), "is the game cancelled?");                                      // the match is already cancelled
  says(db, player(db, 304, 501, { unlinked: true }), "the lights are off");                      // no account on the chat
  const a = await tick(db, clock);
  is("13 reports are filed, and only the 13", a.found.reports, 13);
  is("  into 2 alerts: one per match", db.rows("crm_live_alerts").length, 2);
  is("ONE push per match (plus Deonna's copy), not one per player: 4 pushes for 13 players", sentPushes.length, 4);
  const toAbraham = sentPushes.filter((p) => p.to === "tok-abraham");
  is("  Abraham gets exactly one", toAbraham.length, 1);
  is("  it starts with his name and says what and where", toAbraham[0]?.title, "Abraham: lights off at Soccer Central Field 4");
  yes("  and has the kickoff, the count and a player's words", /^7:00 PM kickoff\. Player\d+: ".+"\. 10 players wrote in\. Did the match run\?/.test(toAbraham[0]?.body ?? ""), toAbraham[0]?.body);
  is("  Deonna gets the same push, with his name on it, so she can see whose it is", sentPushes.filter((p) => p.to === "tok-deonna").map((p) => p.title).sort(), ["Abraham: lights off at Soccer Central Field 4", "Garrett: locked gate at LBJ"]);
  is("  Ryan gets nothing yet", sentPushes.filter((p) => p.to === "tok-ryan").length, 0);
  is("the ordinary Needs a person push is told which chats an alert covers: all 13", (await liveAlertThreadIds(sb(db))).size, 13);
  yes("the bot is told a player's message was filed (so it sends the one line, not an answer)", await isLiveReported(sb(db), [db.rows("crm_live_alert_reports")[0].message_id as string]));
  is("  POSITIVE CONTROL: and not for a message that was not", await isLiveReported(sb(db), ["msg-none"]), false);

  console.log("\nA BUSY NIGHT: repeat messages and the same tick twice");
  const before = sentPushes.length;
  const again = await tick(db, clock);
  is("the same minute run again: no new report, no push", [again.found.reports, sentPushes.length - before], [0, 0]);
  says(db, satx[0], "still no lights!!", clock + 1 * MIN);
  says(db, satx[0], "the lights are STILL off", clock + 1 * MIN);
  const eleventh = player(db, 110, 501); says(db, eleventh, "no host here either", clock + 2 * MIN);
  const more = await tick(db, clock + 2 * MIN);
  is("a player writing again, and an 11th player: reports go up", more.found.reports, 3);
  is("  but nobody is pushed for them", sentPushes.length - before, 0);
  is("  and there are still 2 alerts", db.rows("crm_live_alerts").length, 2);

  console.log("\nA BUSY NIGHT: 10 minutes with nobody opening the chat");
  const t10 = T + 8 * MIN + 10 * MIN;
  await tick(db, t10);
  const toDeonna = sentPushes.slice(before).filter((p) => p.to === "tok-deonna");
  is("Deonna is pushed by name, once per match", toDeonna.map((p) => p.title).sort(), ["Deonna: lights off at Soccer Central Field 4", "Deonna: locked gate at LBJ"]);
  yes("  told who was alerted and when, with the new count", /11 players wrote in\. Abraham was alerted at 7:08 PM and has not opened it\./.test(toDeonna.find((p) => /Soccer/.test(p.title))?.body ?? ""), toDeonna.map((p) => p.body).join(" | "));
  is("  Ryan still has nothing", sentPushes.filter((p) => p.to === "tok-ryan").length, 0);
  await tick(db, t10 + 10 * MIN);
  const toRyan = sentPushes.filter((p) => p.to === "tok-ryan");
  is("10 more minutes: Ryan, by name, once per match", toRyan.map((p) => p.title).sort(), ["Ryan: lights off at Soccer Central Field 4", "Ryan: locked gate at LBJ"]);
  yes("  the same way", /Deonna was alerted at 7:18 PM and has not opened it\./.test(toRyan.find((p) => /Soccer/.test(p.title))?.body ?? ""), toRyan.map((p) => p.body).join(" | "));
  const n = sentPushes.length;
  await tick(db, t10 + 25 * MIN);
  is("after Ryan nobody is left: no more pushes", sentPushes.length - n, 0);
  is("the LBJ match ended at 7:30: its alert closed", db.rows("crm_live_alerts").find((r) => r.match_id === 502)?.closed_reason, "match ended");
  await tick(db, T + 61 * MIN);
  is("the match ends: the alert closes", db.rows("crm_live_alerts").find((r) => r.match_id === 501)?.closed_reason, "match ended");
  is("  and nothing is open any more", db.rows("crm_live_alerts").filter((r) => r.closed_at == null).length, 0);
}

console.log("\nA BUSY NIGHT: a push that fails");
{
  const db = world(); sentPushes.length = 0; dead.clear(); dead.add("tok-abraham"); clock = T + 5 * MIN;
  says(db, player(db, 400, 501), "lights are off");
  await tick(db, clock);
  is("the manager's phone refused it: he got nothing", sentPushes.filter((p) => p.to === "tok-abraham").length, 0);
  is("  it is recorded as not delivered", (db.rows("crm_live_alerts")[0].pushes as SentPush[])[0]?.ok, false);
  await tick(db, clock + 1 * MIN);
  const d2 = sentPushes.filter((p) => p.to === "tok-deonna" && p.title.startsWith("Deonna:"));
  is("the next minute, not 10 minutes later, Deonna is pushed by name", d2.length, 1);
  yes("  and told the first push did not go through", /The push to Abraham at 7:05 PM did not go through\./.test(d2[0]?.body ?? ""), d2[0]?.body);
  dead.clear();
}

console.log("\nA BUSY NIGHT: the job running late");
{
  const db = world(); sentPushes.length = 0; clock = T + 2 * MIN;
  const th = player(db, 500, 501);
  says(db, th, "there is no host", clock);
  // The job did not run for 12 minutes. The message is still inside the 15 minute scan.
  await tick(db, T + 14 * MIN);
  is("a report 12 minutes old is still filed, on the time the player wrote", db.rows("crm_live_alert_reports").length, 1);
  is("  ONE push goes, to the manager first: not three at once", sentPushes.filter((p) => !p.title.startsWith("Abraham:")).length, 0);
  // Then it stalls for 35 minutes.
  const n = sentPushes.length;
  await tick(db, T + 49 * MIN);
  is("35 minutes late: exactly one step is taken (Deonna)", sentPushes.slice(n).map((p) => p.title), ["Deonna: no host at Soccer Central Field 4"]);
  const n2 = sentPushes.length;
  await tick(db, T + 50 * MIN);
  is("  the next minute sends nothing: the 10 minutes start from that push", sentPushes.length - n2, 0);
  await tick(db, T + 59 * MIN);
  is("  10 minutes after it: Ryan", sentPushes.slice(n2).map((p) => p.title), ["Ryan: no host at Soccer Central Field 4"]);
}

console.log("\nopening the chat, leaving it, replying");
{
  const db = world(); sentPushes.length = 0; clock = T + 1 * MIN;
  const th = player(db, 600, 501);
  says(db, th, "lights off");
  await tick(db, clock);
  db.rows("crm_thread_reads").push({ thread_id: th, user_id: "abraham", last_read_at: iso(T + 4 * MIN) });
  const n = sentPushes.length;
  await tick(db, T + 11 * MIN);
  await tick(db, T + 13 * MIN);
  is("Abraham opened the chat: no reminder at 10 minutes", sentPushes.length - n, 0);
  await tick(db, T + 14 * MIN);
  const after = sentPushes.slice(n);
  is("he left without replying: 10 minutes after he opened it, Deonna is pushed", after.map((p) => p.title), ["Deonna: lights off at Soccer Central Field 4"]);
  yes("  told that he opened it and did not reply", /Abraham opened it at 7:04 PM and has not replied\./.test(after[0]?.body ?? ""), after[0]?.body);
  db.rows("crm_messages").push({ id: "reply-1", thread_id: th, direction: "outbound", body: "On it", sent_at: iso(T + 15 * MIN), sent_by_user_id: "abraham" });
  const n2 = sentPushes.length;
  await tick(db, T + 30 * MIN);
  is("a person replied: the alert closes as handled and nothing more is sent", [db.rows("crm_live_alerts")[0].closed_reason, sentPushes.length - n2], ["handled", 0]);
}

console.log("\nTHE SETTING: Ryan only (where it starts), and Everyone");
{
  is("the setting reads 'everyone' only from that exact word", [liveAudienceOf("everyone"), liveAudienceOf("ryan"), liveAudienceOf(undefined), liveAudienceOf(null), liveAudienceOf("Everyone"), liveAudienceOf(true)], ["everyone", "ryan", "ryan", "ryan", "ryan", "ryan"]);
  for (const [label, audience] of [["the setting is 'ryan'", "ryan"], ["the column is not there yet", null]] as const) {
    const db = world(audience); sentPushes.length = 0; clock = T + 1 * MIN;
    if (audience === null) db.tables.set("crm_auto_send_config", [{ id: true }]);
    says(db, player(db, 700, 501), "the lights are off");
    await tick(db, clock);
    is(`${label}: the first push goes to Ryan's phone and nobody else's`, sentPushes.map((p) => p.to), ["tok-ryan"]);
    is("  and still starts with the name of the person who would have got it", sentPushes[0]?.title, "Abraham: lights off at Soccer Central Field 4");
    await tick(db, clock + 10 * MIN);
    await tick(db, clock + 20 * MIN);
    is("  the later steps too: Deonna's, then his own, all to Ryan only", sentPushes.map((p) => `${p.to} ${p.title.split(":")[0]}`), ["tok-ryan Abraham", "tok-ryan Deonna", "tok-ryan Ryan"]);
  }
  const db = world("everyone"); sentPushes.length = 0; clock = T + 1 * MIN;
  says(db, player(db, 701, 501), "the lights are off");
  await tick(db, clock);
  is("POSITIVE CONTROL: on 'everyone' the same report goes to the manager and Deonna, not Ryan", sentPushes.map((p) => p.to).sort(), ["tok-abraham", "tok-deonna"]);
}

console.log("\nNOTHING OLD SENDS A PUSH");
{
  const L = T; // launch
  is("a message from before launch does not count as arrived after it", arrivedAfterLaunch(iso(L - 1), L), false);
  is("  POSITIVE CONTROL: one at launch or later does", [arrivedAfterLaunch(iso(L), L), arrivedAfterLaunch(iso(L + MIN), L)], [true, true]);
  is("  a missing time never pushes", [arrivedAfterLaunch(null, L), arrivedAfterLaunch("", L)], [false, false]);
  yes("the shipped launch time is a real instant", Number.isFinite(Date.parse(PUSH_LAUNCH_ISO)));

  // Live reports: a lights-off message from before launch is never filed, whenever 0296 is applied.
  const db = world(); sentPushes.length = 0; clock = L + 2 * MIN;
  says(db, player(db, 800, 501), "the lights are off", L - 3 * MIN);
  const newer = player(db, 801, 501);
  const a = await tick(db, clock, L);
  is("a live report written before launch: not filed, nobody pushed", [a.found.reports, sentPushes.length], [0, 0]);
  says(db, newer, "the lights are off", L + 1 * MIN);
  const b = await tick(db, clock, L);
  is("  POSITIVE CONTROL: the same words after launch are filed and pushed", [b.found.reports, sentPushes.length > 0], [1, true]);

  // Needs a person, through the real pass: an old chat back in the list sends nothing; a new message does.
  const db2 = world(); sentPushes.length = 0;
  const now = L + 5 * MIN;
  const chat = (id: string, lastInboundMs: number) => {
    db2.rows("crm_threads").push({ id, status: "open", assigned_to_user_id: null, player_id: null, phone_number: "+15125550100", last_message_at: iso(lastInboundMs), last_message_preview: "x", last_message_direction: "inbound", no_reply_needed_at: null, city_code: "SATX" });
    db2.rows("crm_messages").push({ id: `m-${id}`, thread_id: id, direction: "inbound", body: "I need help with a refund", sent_at: iso(lastInboundMs), sent_by_user_id: null, media_kind: null, is_auto_reply: false });
  };
  chat("old-two-weeks", L - 14 * 86400e3);   // one of the nine: hidden by a bot question since mid December
  chat("old-yesterday", L - 20 * 3600e3);    // other backlog, still inside the overdue push window
  chat("old-ten-min", L - 10 * MIN);         // would have had its FIRST push (inside 2 hours) but for launch
  chat("new", L + 2 * MIN);
  const res = await notifyAppNeedsHuman(sb(db2), now, { hasModelKey: false, onlyEmails: null, launchMs: L, threadIds: ["old-two-weeks", "old-yesterday", "old-ten-min", "new"] });
  const by = new Map(res.map((r) => [r.thread_id, r]));
  is("all four are Needs a person (none is hidden)", res.filter((r) => r.action === "not_human").length, 0);
  is("the three old chats are skipped, each for that reason", ["old-two-weeks", "old-yesterday", "old-ten-min"].map((id) => `${by.get(id)?.action}: ${by.get(id)?.reason}`), Array(3).fill("skipped: From before launch: in Needs a person, no push."));
  is("  no first push was claimed for them, and no overdue marker written", [db2.rows("app_push_chat_waits").filter((w) => w.thread_id !== "new").length, db2.rows("change_log").length], [0, 0]);
  is("POSITIVE CONTROL: the chat with a message after launch is pushed", by.get("new")?.action, "sent");
  yes("  to the city's manager and Ryan, and only for that chat", sentPushes.length > 0 && sentPushes.every((p) => ["tok-abraham", "tok-ryan"].includes(p.to)), JSON.stringify(sentPushes.map((p) => p.to)));
  is("  starting with whose it is", [...new Set(sentPushes.map((p) => p.title))], ["Abraham: Needs a person"]);
  // The same four with launch a month back: the old ones DO push, so the check above is the launch rule and not a broken pass.
  const before = sentPushes.length;
  const res2 = await notifyAppNeedsHuman(sb(db2), now, { hasModelKey: false, onlyEmails: null, launchMs: L - 30 * 86400e3, threadIds: ["old-ten-min"] });
  is("POSITIVE CONTROL: without the launch rule that last chat would have pushed", [res2[0]?.action, sentPushes.length > before], ["sent", true]);
}

console.log("\nbefore the migration is applied");
{
  const missing = { from: () => { const q: Record<string, unknown> = {}; for (const k of ["select", "eq", "in", "is", "gt", "gte", "lte", "not", "order", "limit"]) q[k] = () => q; q.then = (f: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'relation "public.crm_live_alerts" does not exist' } }).then(f); return q; } } as unknown as SupabaseClient;
  is("the alert pass says so and does nothing", await runLiveAlerts(missing, { now: T }), { skipped: "migration 0296 is not applied" });
  is("no chat is treated as covered", (await liveAlertThreadIds(missing)).size, 0);
}

is("nothing in this suite reached a real host", otherHosts, 0);
}

busyNight().then(() => {
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
}, (e) => { console.error(e); process.exit(1); });
