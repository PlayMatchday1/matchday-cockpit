import "server-only";
// A CITY ON ITS OWN STRIPE ACCOUNT STAYS OUT OF THE US NUMBERS (Ryan, 2027-01-01). Fixtures only: no network,
// no database. Warsaw has no memberships yet, so every path is driven with made-up ones: a Warsaw card member,
// a Warsaw one-month (BLIK) pass, and a second city on account 3 that no code names.
import { readFileSync } from "node:fs";
import {
  CITY_ACCOUNT_KEY, accountDay, accountMoney, isUsRow, playerAccount, rowAccount, stripeAccountOf, subscriptionAccount,
} from "../src/lib/cityAccount";
import { countActiveMembers, memberLikeFromSubscription } from "../src/lib/membershipStats";
import { buildMembersByCity, reportDatesFor } from "../src/lib/membersByCity";
import { loadMembershipWindowsByUserId } from "../src/lib/mdapiMatchesRead";
import { mapToDbRow } from "../src/lib/mdapiSubscriptionsSync";
import { breakerVerdict, loadBreakerInput } from "../src/lib/subsBreaker";
import { readGrowthFromViews } from "../src/lib/growthFromViews";
import { aggregate, fetchAll } from "../src/app/api/cities/users-lens/route";
import { loadMemberRows } from "../src/lib/membersPageData";
import { loadSubs, syncSubEnds } from "../src/lib/stripeSubEnds";
import { paymentsStripeAccount, playerStripeAccount, verdictFrom } from "../src/lib/membershipRouteCommon";
import { verdictLogValue, verdictSentence } from "../src/lib/membershipAdminModel";
import { factsFromVerdict } from "../src/lib/membersPageModel";
import { buildProfile } from "../src/lib/playerProfile";
import { buildMembershipHistory, type SubRow } from "../src/lib/membershipHistory";
import { paidLabel } from "../src/lib/lookupPaid";
import { validateAdjustment } from "../src/lib/creditsModel";
import { membershipSummary, paymentsSummary } from "../src/lib/paneSections";
import { shortMoney } from "../src/lib/inbox2Model";
import { decideAutoSend, handoffPlan, ESCALATION_LINE, type AutoSendConfig, type DraftContext, type DraftContextIn, type DraftMsg, type DraftOutput, type DraftRequest } from "../src/lib/aiDraftModel";
import { runDraft, type DraftDeps, type NewDraftRow } from "../src/lib/aiDraftRun";
import { aboutMembershipBilling } from "../src/lib/aiDraftOffUs";
import { offUsCityCodes, threadStripeAccount } from "../src/lib/cityAccountLoad";
import { REPLY_NOT_READ, REPLY_OFF_US, savedReplyFor } from "../src/lib/savedReplies";
import { MEMBERSHIP_POLICY_WORDS } from "../src/lib/membershipCancelRule";

let pass = 0, fail = 0;
const yes = (name: string, c: unknown) => { if (c) pass++; else { fail++; console.log(`  ✗ ${name}`); } };
const is = (name: string, a: unknown, b: unknown) => { const x = JSON.stringify(a), y = JSON.stringify(b); if (x === y) pass++; else { fail++; console.log(`  ✗ ${name}\n      got ${x}\n      want ${y}`); } };

// ── fixtures ──
type Sub = { membership_id: number; user_id: number; status: string; price: number; member_email: string; activation_date: string; canceled_at: string | null; city_identifier: string; city_account: string | null; city_member_slug: string; cancel_reason: null; synced_at: string };
const sub = (id: number, city: string, acct: string | null, price: number, over: Partial<Sub> = {}): Sub => ({
  membership_id: id, user_id: id + 1000, status: "ACTIVE", price, member_email: `p${id}@example.com`, activation_date: "2026-10-17T10:00:00Z",
  canceled_at: null, city_identifier: city, city_account: acct, city_member_slug: `${city}${id}`, cancel_reason: null, synced_at: "2027-01-01T00:00:00Z", ...over,
});
const US = [sub(1, "ATX", "1", 66), sub(2, "HOU", null, 66), sub(3, "NYC", null, 66), sub(4, "ATX", "1", 45, { status: "PAST_DUE" })];
const OFF = [
  sub(11, "WAW", "2", 99), sub(12, "WAW", "2", 99, { activation_date: "2026-11-20T10:00:00Z" }),
  sub(13, "WAW", null, 99),            // written before the stamp existed
  sub(14, "KRK", "3", 80),             // a second city, known by its setting alone
  sub(15, "ATX", "3", 80),             // the setting beats the name
];
const ALL = [...US, ...OFF];
const NOW = new Date("2027-01-01T18:00:00Z");

/** A stand-in for the database: eq / in / order / range / limit over fixture rows. */
function fakeDb(tables: Record<string, Record<string, unknown>[]>, rpcs: Record<string, Record<string, unknown>[]> = {}) {
  const log: string[] = [];
  const sb = { from: (table: string) => { log.push(table); return query(tables[table] ?? []); }, rpc: (name: string) => query(rpcs[name] ?? []) };
  function query(all: Record<string, unknown>[]) {
    let rows = [...all];
    const q: Record<string, unknown> = {};
    for (const m of ["select", "order", "gte", "gt", "lt", "is", "not", "or", "ilike", "neq"]) q[m] = () => q;
    q.eq = (k: string, v: unknown) => { rows = rows.filter((r) => r[k] === v); return q; };
    q.in = (k: string, v: unknown[]) => { rows = rows.filter((r) => v.includes(r[k])); return q; };
    q.range = (a: number, b: number) => { rows = rows.slice(a, b + 1); return q; };
    q.limit = (n: number) => { rows = rows.slice(0, n); return q; };
    q.maybeSingle = async () => ({ data: rows[0] ?? null, error: null });
    q.upsert = async () => ({ error: null });
    q.then = (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => Promise.resolve({ data: rows, error: null, count: rows.length }).then(ok, no);
    return q;
  }
  return { sb: sb as never, log };
}

async function main() {
  // ── the rule ──
  is("the setting decides", [stripeAccountOf(1, "WAW"), stripeAccountOf("2", "ATX"), stripeAccountOf(3, "KRK")], [1, 2, 3]);
  is("a missing setting: Warsaw by code or name, everyone else US", [stripeAccountOf(null, "WAW"), stripeAccountOf(undefined, "Warsaw"), stripeAccountOf(null, "ELP"), stripeAccountOf(null, null)], [2, 2, 1, 1]);
  is("US rows kept, others out", ALL.filter(isUsRow).map((r) => r.membership_id), [1, 2, 3, 4]);
  is("the membership held beats the home city", [playerAccount({ cityIdentifier: "WAW" }, { abbr: "ATX", stripeAccountId: 1 }), playerAccount({ stripeAccountId: 1 }, { abbr: "WAW", stripeAccountId: 2 }), playerAccount(null, { stripeAccountId: 3 })], [2, 1, 3]);
  is("a row that says nothing is not guessed", subscriptionAccount({ id: 5 }), null);
  is("money", [accountMoney(4900, 1), accountMoney(4900, 2), accountMoney(4900, 3), accountMoney(-500, 1)], ["$49.00", "49.00 zł", "49.00", "-$5.00"]);
  is("a Warsaw date is the member's own day", accountDay("2027-01-16T23:30:00Z", 2, true), "Jan 17, 2027");

  // ── the sync stamps it ──
  const stamped = mapToDbRow({ membershipId: 9, userId: 9 } as never, "KRK", "x", 3);
  is("the sync stamps the city's setting on raw", (stamped.raw as Record<string, unknown>)[CITY_ACCOUNT_KEY], 3);
  is("…and a city without one reads back as US", rowAccount({ city_account: (mapToDbRow({ membershipId: 9, userId: 9 } as never, "ELP", "x").raw as Record<string, number>)[CITY_ACCOUNT_KEY] }), 1);

  // ── 1. US numbers ──
  is("Active members (paid): with and without the others", [countActiveMembers(ALL, NOW), countActiveMembers(US, NOW)], [2, 2]);
  yes("CONTROL: a US row is a member", memberLikeFromSubscription(US[0]));
  is("…and the same row on account 3 is not", memberLikeFromSubscription(OFF[4]), null);
  const dates = reportDatesFor(NOW);
  const t = buildMembersByCity(ALL, dates), tUs = buildMembersByCity(US, dates);
  is("Members by City is the US-only table", { ...t, rowsPulled: 0 }, { ...tUs, rowsPulled: 0 });
  is("…unassigned holds the unmapped US city and nothing else (control: 1, not 0)", t.unassigned.members, 1);
  const { sb } = fakeDb({ mdapi_subscriptions: ALL, mdapi_subscription_stripe_end: [] });
  is("membership windows: US users only", [...(await loadMembershipWindowsByUserId(sb)).keys()].sort(), ["1001", "1002", "1003", "1004"]);
  is("…any plan too", (await loadMembershipWindowsByUserId(sb, { anyPlan: true })).size, 4);
  // The real loaders, over the same rows: one US player with a match and revenue, members on every account.
  const profiles = ALL.map((r) => ({ user_id: r.user_id, first_match_date: "2026-10-20", first_match_month: "2026-10", first_match_city: "Austin", last_match_date: "2026-12-20", matches_played: 3, city_counts: {}, ev: r.user_id === 1001 ? ["2026-11|ATX|Field A|1"] : [] }));
  const money = [{ period: "2026-11-01", kind: "charge", city: "Austin", type: "Membership", gross_cents: 660000, tax_cents: 0, fin_venue_id: null, excluded: false }];
  const growth = async (s: Sub[]) => JSON.stringify((await readGrowthFromViews(fakeDb({ growth_player_profile: profiles, mdapi_subscriptions: s }, { fin_txn_sums: money }).sb, NOW.toISOString())).arppCard);
  const g0 = await growth(US);
  is("the Growth revenue per player card: same with the others in the table", await growth(ALL), g0);
  yes("CONTROL: the same extra members on the US account do move it", (await growth(ALL.map((r) => ({ ...r, city_account: "1" })))) !== g0);
  // Who the revenue is divided by: two players in Austin, one of them also in Warsaw, one in Warsaw alone, one in account 3's city.
  const ev = (id: number, ...e: string[]) => ({ ...profiles[0], user_id: id, ev: e });
  const people4 = [ev(1, "2026-11|ATX|Field A|1"), ev(2, "2026-11|ATX|Field A|1", "2026-11|WAW|Field W|2"), ev(3, "2026-10|WAW|Field W|2", "2026-11|WAW|Field W|2"), ev(4, "2026-11|KRK|Field K|3")];
  const setting: Record<string, string | null> = { ATX: "1", WAW: "2", KRK: "3" };
  const matches = (on: boolean) => Object.entries(setting).map(([c, a]) => ({ city_identifier: on ? c : `old${c}`, city_account: a }));
  const dec = async (ms: Record<string, unknown>[]) => (await readGrowthFromViews(fakeDb({ growth_player_profile: people4, mdapi_matches: ms, mdapi_subscriptions: [] }, { fin_txn_sums: money }).sb, NOW.toISOString())).arppCard!.series!.network["2026-11"];
  is("revenue per player counts US players: two in Austin, neither of the other two", await dec(matches(true)), { arpp: 3300, net: 6600, players: 2 });
  is("CONTROL: with no setting to read, only Warsaw is known by name", (await dec(matches(false))).players, 3);
  is("which codes are off the US account", [...await offUsCityCodes(fakeDb({ mdapi_matches: matches(true) }).sb, ["ATX", "WAW", "KRK", "WAW", ""])], ["WAW", "KRK"]);
  await offUsCityCodes({ from: () => { throw new Error("down"); } } as never, ["ATX"]).then(() => yes("an unread city is not called US", false), () => yes("an unread city is not called US", true));

  const users = ALL.map((r) => ({ id: r.user_id, email: r.member_email, created_at: "2026-10-01T00:00:00Z", completed_sign_up_at: "2026-10-01T00:00:00Z", preferable_city_normalized: "ATX", is_fake_player: false, is_member: true }));
  const lens = async (s: Sub[]) => { const d = await fetchAll(fakeDb({ mdapi_users: users, mdapi_subscriptions: s }).sb); return JSON.stringify(aggregate(d.users, d.players, d.matches, d.subs, NOW, null, null)); };
  const l0 = await lens(US);
  is("Cities users: same with the others in the table", await lens(ALL), l0);
  yes("CONTROL: the same extra members on the US account do move it", (await lens(ALL.map((r) => ({ ...r, city_account: "1" })))) !== l0);

  // ── the safety check ──
  const inp = await loadBreakerInput(fakeDb({ mdapi_subscriptions: ALL, mdapi_subscription_stripe_end: [], stripe_member_unpaid_invoices: [] }).sb, "full", 4);
  is("the sync's safety check counts US memberships", [inp.prev, breakerVerdict(inp).blocked], [4, false]);

  // ── 2. Members page ──
  const members = await loadMemberRows("production", fakeDb({ mdapi_subscriptions: ALL, mdapi_subscription_stripe_end: [], stripe_member_unpaid_invoices: [] }).sb, true);
  is("Members page rows (list, search, counts, CSV and panel all read these)", members.rows.map((r) => r.membershipId).sort(), [1, 2, 3, 4]);

  // ── 4. US Stripe is never asked ──
  is("Stripe end dates: the work list is US only", (await loadSubs(sb)).map((r) => r.membership_id), [1, 2, 3, 4]);
  const asked: string[] = [];
  const canceled = ALL.map((r) => ({ ...r, status: "CANCELED" }));
  const invoices = ALL.map((r) => ({ md_membership_id: r.membership_id, subscription_id: `sub_${r.membership_id}`, created_at_utc: "2026-12-01T06:00:00Z" }));
  await syncSubEnds(fakeDb({ mdapi_subscriptions: canceled, stripe_member_invoices: invoices, mdapi_subscription_stripe_end: [] }).sb,
    { subscriptions: { retrieve: async (id: string) => { asked.push(id); return { id, status: "canceled", metadata: {}, items: { data: [] } }; } } } as never, { limit: 50, gapMs: 0, now: NOW }).catch((e) => console.log("  (sync ended early)", String(e).slice(0, 120)));
  is("…and Stripe was asked about the US ones only (control: it was asked)", asked.sort(), ["sub_1", "sub_2", "sub_3", "sub_4"]);

  let reads = 0;
  const read = async () => { reads++; return { found: false, error: null, status: null, unitAmount: null } as never; };
  const off = await verdictFrom(true, "sub_waw", () => true, 2, read), blik = await verdictFrom(true, null, () => true, 2, read);
  is("a Warsaw card member and a BLIK month: Stripe not asked", [reads, off.stripe, blik.stripe], [0, "elsewhere", "elsewhere"]);
  const us = await verdictFrom(true, "sub_us", () => true, 1, read), comp = await verdictFrom(true, null, () => true, 1, read);
  is("CONTROL: a US one is asked; a US comp is still absent", [reads, us.stripe, comp.stripe], [1, "absent", "absent"]);
  for (const v of [off, blik]) for (const act of ["end", "price"] as const) {
    const said = [verdictSentence(v, act), verdictLogValue(v), ...factsFromVerdict(act, { status: "LANDED", verdict: v }).facts.map((f) => f.text)].join(" ");
    yes(`${act}: says it could not be checked from here`, /could not be checked from here/.test(verdictSentence(v, act)) && /could not be checked from here/.test(said));
    yes(`${act}: never says nothing was charged, or no subscription`, !/nothing was being charged|nothing to cancel|no Stripe subscription|no charge changed|\. Billing has stopped/i.test(said));
  }
  yes("CONTROL: the US comp still says it", /nothing was being charged/.test(verdictSentence(comp, "end")));
  const people = [{ id: 1, email: "a@x.com", preferable_city_normalized: "WAW", city_account: "2" }, { id: 2, preferable_city_normalized: "ATX", city_account: "1" }];
  const pdb = fakeDb({ mdapi_users: people, mdapi_subscriptions: [{ user_id: 2, status: "ACTIVE", city_identifier: "WAW", city_account: "2" }] }).sb;
  is("payments: a Warsaw player by id, a US-home Warsaw member, a US player", [await paymentsStripeAccount(pdb, "production", "1", null), await paymentsStripeAccount(pdb, "production", "2", null),
    await paymentsStripeAccount(fakeDb({ mdapi_users: people }).sb, "production", "2", null)], [2, 2, 1]);
  is("…and by email alone", await paymentsStripeAccount(fakeDb({ mdapi_users: [people[0]] }).sb, "production", null, "a@x.com"), 2);
  is("a write reads the membership first, then our copy of the home city", [
    await playerStripeAccount(pdb, 1, { userSubscriptions: [{ id: 7, cityIdentifier: "ATX" }] }, 7), await playerStripeAccount(pdb, 1, { userSubscriptions: [{ id: 7 }] }, 7)], [1, 2]);
  /* SOURCE, because the route needs a signed-in request: the account is settled BEFORE the one Stripe read. */
  for (const f of ["src/app/api/lookup/[env]/payments/route.ts", "src/app/api/crm/threads/[id]/context/route.ts"]) {
    const s = readFileSync(f, "utf8"), g = s.search(/!isUsAccount\(/), r = s.indexOf("await fetchPlayerPayments(");
    yes(`${f}: the check comes before the only Stripe read`, g > 0 && r > g && s.split("await fetchPlayerPayments(").length === 2);
  }

  // ── 3. Player Lookup ──
  const raw = (s: Record<string, unknown>) => ({ id: 50, firstName: "Ola", creditAmount: 2500, matches: [], userSubscriptions: [{ id: 11, status: "ACTIVE", amount: 9900, activationDate: "2026-12-17T10:00:00Z", currentPeriodEnd: "2027-01-16T23:30:00Z", ...s }] });
  const prof = (s: Record<string, unknown>, home: Record<string, unknown> | null) => buildProfile({ raw: raw(s), listRow: home ? { preferableCity: home } : null, resolveActor: async () => null });
  const waw = { name: "Warsaw", abbr: "WAW", stripeAccountId: 2 }, atx = { name: "Austin", abbr: "ATX", stripeAccountId: 1 };
  const card1 = await prof({ cityIdentifier: "WAW", stripeAccountId: 2, billingKind: "ONE_TIME_MONTH" }, waw), usP = await prof({}, atx);
  is("the profile carries the account and the one-month pass", [card1.player.account, card1.membership?.account, card1.membership?.oneMonth, usP.player.account, usP.membership?.oneMonth], [2, 2, true, 1, false]);
  const hist = (rows: Partial<SubRow>[], live: Parameters<typeof buildMembershipHistory>[0]["live"]) => buildMembershipHistory({
    rows: rows.map((r, i) => ({ membership_id: 11 + i, status: "ACTIVE", price: 99, activation_date: "2026-12-17T10:00:00Z", canceled_at: null, cancel_reason: null, ...r })), invoices: [], refunds: [], live, now: NOW, syncedAt: null });
  const live = (account: number, oneMonth = false) => ({ id: 11, statusRaw: "ACTIVE", canceledAt: null, renews: "2027-01-16T23:30:00Z", priceCents: 9900, account, oneMonth });
  const hc = hist([{ city_identifier: "WAW", city_account: "2" }], live(2)), hb = hist([{ city_identifier: "WAW", city_account: "2" }], live(2, true));
  is("history, a Warsaw card member: zł and the real date", hc.now.sub, "99.00 zł plan · renews Jan 17");
  is("history, a one-month pass: runs to, never renews", hb.now.sub, "99.00 zł for one month · runs to Jan 17");
  const ended = hist([{ city_identifier: "WAW", city_account: "2", status: "CANCELED" }], null);
  for (const [n, x] of [["card", hc], ["pass", hb], ["ended", ended]] as const) {
    const all = JSON.stringify([x.now, x.items, x.footer]);
    yes(`history, ${n}: no dollar, no 1st, no "no paid invoice"`, !/\$|\b1, 20|Ended about|no paid invoice|Never charged|No renewal paid/i.test(all));
    yes(`history, ${n}: payments could not be checked from here`, /could not be checked from here/.test(all) && x.summary.offUs === "all");
  }
  const usH = hist([{}], live(1));
  yes("CONTROL: a US member's history still reads in dollars", usH.now.sub.startsWith("$99.00 plan") && usH.summary.offUs === "none");
  is("a US and a Warsaw membership: the total is the US one, and says so", hist([{}, { city_identifier: "WAW", city_account: "2" }], null).summary.offUs, "some");
  const spot = (account?: number) => paidLabel({ price: 4900, credit: 0, paidStatus: "PAID", where: { field: null, city: null, manager: null, coManaged: false, account } } as never, { member: false });
  is("a match is priced in its own city's money", [spot(2), spot(1), spot()], ["49.00 zł", "$49.00", "$49.00"]);
  is("a credit button in zł", [shortMoney(1500, 2), shortMoney(1550, 2), shortMoney(1500)], ["15 zł", "15.50 zł", "$15"]);
  is("a credit adjustment speaks zł", validateAdjustment({ raw: "+25", reason: "goodwill", beforeCents: 0, playerName: "Ola", canEdit: true, money: (c) => accountMoney(c, 2) }).consequence, "Ola's balance goes from 0.00 zł to 25.00 zł.");
  is("the chat pane: real date, and payments not checked", [membershipSummary({ status: "ACTIVE", canceledAt: null, renews: "2027-01-16T23:30:00Z", account: 2 }).text, paymentsSummary(null, "x", "other_account").text], ["Member · renews Jan 17", "Could not be checked from here"]);

  // ── 5. the bot ──
  const US_REPLY = `${MEMBERSHIP_POLICY_WORDS.join(" ")} For you right now: cancel by Jan 5 and you can play until Jan 31.`;
  const ctx = (stripeAccount: number | undefined): DraftContextIn => ({ linked: true, ambiguous: false, firstName: "Ola", city: "Warsaw", cityCode: stripeAccount === 2 ? "WAW" : "ATX", isMember: true, creditsCents: 2500, matchesPlayed: 3, strikes: null, matches: [], stripeAccount,
    membership: { status: "ACTIVE", statusRaw: "ACTIVE", since: "2026-12-17T10:00:00Z", renews: "2027-01-16T23:30:00Z", canceledAt: null, price: 9900 } } as DraftContextIn);
  const AUTO = { auto_categories: ["membership_billing", "logistics", "booking"], action_categories: [], credit_cap_cents: 1500, hold_minutes: 1, enabled: true, shadow: false } as unknown as AutoSendConfig;
  async function bot(said: string, a: { ctx: DraftContextIn | null; reply?: string; over?: Partial<DraftOutput>; deps?: Partial<DraftDeps>; city?: string | null }) {
    let req: DraftRequest | null = null, row: NewDraftRow | null = null, got: { context: DraftContext; output: DraftOutput } | null = null, stripe = 0;
    const msgs: DraftMsg[] = [{ id: "m1", direction: "inbound", body: said, sent_at: new Date(+NOW - 300e3).toISOString() }];
    await runDraft({
      threadId: "t", requestedBy: null, regenerate: false, now: () => +NOW, hasKey: true,
      loadThread: async () => ({ channel: "sms", player_id: a.ctx ? 42 : null, match_ambiguous: false, account_confirmed: false, city_code: a.city ?? null }),
      countAccounts: async () => 1, findAccountsByPhone: async () => [], priorCategory: async () => null, loadExampleMessages: async () => [], appliedActions: async () => [],
      loadMessages: async () => msgs, latestDraftFor: async () => null, supersedePending: async () => {}, monthSpendUsd: async () => 0,
      loadContext: async () => ({ ctx: a.ctx!, keys: ["account"] }), loadScheduleRows: async () => [], playbook: () => ({ text: "## 1. House rules", version: "test" }),
      accountsOnThreadPhone: async () => [{ id: 42 }], loadReceipts: async () => { stripe++; return []; },
      callModel: async (q) => { req = q; return { text: JSON.stringify({ reply: a.reply ?? US_REPLY, staff_notes: [], category: "membership_billing", flags: [], offers_courtesy_credit: false, match_ids: [], image_unreadable: false, reply_without_action: "", city_guess: "", next_step: "answer", needs_person: "none", request_kind: "question", bot_question: { question: "", best_guess: "", checked: "" }, action: { kind: "none", amount_cents: null, reason: "", match_id: null }, ...a.over }), stopReason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }; },
      insertDraft: async (x) => { row = x; return { id: "d", created_at: NOW.toISOString() }; },
      afterDraft: async (d) => { got = d; }, ...a.deps,
    });
    const g = got as unknown as { context: DraftContext; output: DraftOutput } | null, r = row as unknown as NewDraftRow;
    const d = g ? decideAutoSend(g.output, { context: g.context, windowClosed: false, staffOwns: false, msgs } as never, AUTO) : null;
    const c = String((req as unknown as DraftRequest).messages[0].content); const at = c.indexOf("PLAYER CONTEXT");
    return { row: r, text: r.draft_text ?? "", d, plan: g && d ? handoffPlan(g.output, d, { windowClosed: false, staffOwns: false, agentOff: false }) : null, given: c.slice(at, c.indexOf("\n\nSCHEDULE", at)), stripe };
  }
  const handed = (b: Awaited<ReturnType<typeof bot>>) => [b.text, b.d?.decision, b.plan?.kind, (b.plan as { line?: string } | null)?.line];
  const TO_PERSON = ["", "human", "escalate", ESCALATION_LINE];
  const w1 = await bot("How do I cancel my membership?", { ctx: ctx(2) });
  is("a Warsaw member asks to cancel: no US words kept, a person answers", handed(w1), TO_PERSON);
  yes("…the model was given no US rule, date or dollar", !/last_day|cancel_by|Jan 5|Jan 31|"price":"|\$/.test(w1.given) && /"membership_rule_today":\s*null/.test(w1.given) && w1.given.includes("25.00 zł"));
  yes("…and the staff note says why, with no US date", /could not be checked from here/.test(w1.row.staff_notes ?? "") && !/Jan/.test(w1.row.staff_notes ?? ""));
  is("in Polish, filed as something else", handed(await bot("Jak anulować członkostwo? Kiedy pobierzecie opłatę?", { ctx: ctx(2), over: { category: "booking" } })), TO_PERSON);
  is("a US rule slipped into another answer", handed(await bot("What time is my match?", { ctx: ctx(2), over: { category: "logistics" } })), TO_PERSON);
  is("a city on account 3 that no code names", handed(await bot("When is my membership charged?", { ctx: ctx(3) })), TO_PERSON);
  is("nobody linked, the chat is known to be Warsaw", handed(await bot("How do I cancel my membership?", { ctx: null, city: "WAW" })), TO_PERSON);
  is("nobody linked, the city's own matches say account 3", handed(await bot("How do I cancel my membership?", { ctx: null, city: "KRK", deps: { cityAccount: async () => 3 } })), TO_PERSON);
  is("nobody linked, only the model read the city", handed(await bot("I play in Warsaw, how do I cancel my membership?", { ctx: null, over: { city_guess: "WAW" } })), TO_PERSON);
  const rc = await bot("Can I get a receipt for my match?", { ctx: ctx(2), reply: "Here it is", over: { category: "receipt" } });
  is("a Warsaw receipt ask never reads US Stripe", [rc.stripe, rc.d?.decision], [0, "human"]);
  const u1 = await bot("How do I cancel my membership?", { ctx: ctx(1) });
  yes("CONTROL: a US member still gets the rule and dates", /last_day/.test(u1.given) && u1.text.includes("Jan 5") && !u1.given.includes("membership_billing\":"));
  is("CONTROL: a US receipt ask reads Stripe", (await bot("Can I get a receipt for my match?", { ctx: ctx(1), reply: "One moment", over: { category: "receipt" } })).stripe, 1);
  const park = await bot("Where do I park?", { ctx: ctx(2), reply: "There is a lot by the gate.", over: { category: "logistics" } });
  is("CONTROL: a Warsaw player's other questions are still answered", park.text, "There is a lot by the gate.");

  // ── the saved reply ──
  const policy = { id: "r1", label: "Membership policy", body_text: `${MEMBERSHIP_POLICY_WORDS.join("\n\n")}\n\nFor you right now: {dates}` }, video = { id: "r2", label: "Recordings", body_text: "Match videos go up within 24 to 48 hours." };
  is("the US membership reply is off for a Warsaw chat: no text, and why", savedReplyFor(policy, 2, +NOW), { ...policy, body_text: null, off_reason: REPLY_OFF_US });
  is("…and off when the city couldn't be read", savedReplyFor(policy, null, +NOW), { ...policy, body_text: null, off_reason: REPLY_NOT_READ });
  is("…and with the dates typed in place of the token", savedReplyFor({ body_text: MEMBERSHIP_POLICY_WORDS[1] }, 3, +NOW).body_text, null);
  yes("CONTROL: a US chat gets today's dates", /Jan 5/.test(savedReplyFor(policy, 1, +NOW).body_text ?? "") && savedReplyFor(policy, 1, +NOW).off_reason === undefined);
  is("CONTROL: other replies are untouched", savedReplyFor(video, 2, +NOW), video);
  const chats = [{ id: "a", player_id: 1, city_code: "ATX" }, { id: "b", player_id: null, city_code: "WAW" }, { id: "c", player_id: 2, city_code: null }, { id: "d", player_id: null, city_code: null }];
  const cdb = fakeDb({ crm_threads: chats, mdapi_users: people, mdapi_matches: matches(true) }).sb;
  is("the chat's account: the linked player, else the chat's city", await Promise.all(["a", "b", "c", "d"].map((id) => threadStripeAccount(cdb, "production", id))), [2, 2, 1, 1]);
  is("words", ["cancel my subscription", "ile kosztuje karnet", "where is the field", "I want to cancel my spot"].map(aboutMembershipBilling), [true, true, false, false]);
}
main().then(() => { console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); }, (e) => { console.error(e); process.exit(1); });
