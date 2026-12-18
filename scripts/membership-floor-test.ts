// Offline suite: scripts/run-suites.mjs runs it with NODE_OPTIONS=--conditions=react-server. Set the same to run it by hand.
/* THE PAYING-MEMBER RULE: the guard on who counts as a member (2026-10-14; "above $5" since 2026-10-27).
 *
 * Member classification decides which FREE spots are member spots, and member spots are what a
 * partner payout values. So this rule moves money, and it lives in TWO places the gate can reach
 * only one of: membershipStats.ts (TypeScript, asserted at runtime below) and migration 0235's
 * paid_member_subscription view (SQL, which no node suite can execute).
 *
 * THE SQL HALF IS A SOURCE ASSERTION, and that is deliberate — a database boundary makes it
 * unobservable inside the gate. Per CLAUDE.md it is narrowed to the PAIRING (the floor written
 * beside its PAID_MEMBER_MIN_PRICE_CENTS label) and asserts the NEGATIVE too: no `price > 0` and no
 * other floor in the view body, because a drifted copy arrives as an added line, not a changed one.
 */
import { readFileSync } from "node:fs";
import {
  PAID_MEMBER_MIN_PRICE_CENTS, PAID_MEMBER_RULE_LABEL, isPaidMemberSubscription, isPaidExternalMember,
} from "../src/lib/membershipStats";
import { membershipEndIso, STRIPE_END_COLUMNS, type StripeEndForEnd } from "../src/lib/membershipEnd";
import { hasMembershipAtMatchTime, type MembershipWindowsByUserId } from "../src/lib/mdapiMatchesRead";

let pass = 0; const fails: string[] = [];
const is = (name: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log(`  ok  ${name}`); }
  else { fails.push(`${name} — got ${g} want ${w}`); console.log(`  XX  ${name} — got ${g} want ${w}`); }
};

const floorDollars = PAID_MEMBER_MIN_PRICE_CENTS / 100;
const sub = (over: Record<string, unknown>) =>
  isPaidMemberSubscription({ status: "ACTIVE", price: 66, member_email: "player@gmail.com", ...over });

console.log("\nthe price floor is the plan's monthly price, in dollars on the row");
{
  is("a $66 plan is a member", sub({ price: 66 }), true);
  is("the floor itself is a member", sub({ price: floorDollars }), true);
  is("one cent under the floor is not", sub({ price: floorDollars - 0.01 }), false);
  is("a $1 a month plan is not a member", sub({ price: 1 }), false);
  is("a $5 plan is not a member", sub({ price: 5 }), false);
  is("a $6 plan is a member", sub({ price: 6 }), true);
  is("the rule is above $5", PAID_MEMBER_MIN_PRICE_CENTS, 501);
  is("a $0 comp is not a member", sub({ price: 0 }), false);
  is("a null price is not a member", sub({ price: null }), false);
  is("a numeric(10,2) string price converts", sub({ price: "18.00" }), true);
  is("an unparseable price is not a member", sub({ price: "n/a" }), false);
  is("the label says the rule", PAID_MEMBER_RULE_LABEL, "plan above $5");
}

console.log("\nstaff and unfinished checkouts are out at any price");
{
  is("@playmatchday.com staff at $66 is not a member", sub({ member_email: "a@playmatchday.com" }), false);
  is("@matchday.com fill at $66 is not a member", sub({ member_email: "x1@matchday.com" }), false);
  is("INCOMPLETE is not a member", sub({ status: "INCOMPLETE" }), false);
  is("INCOMPLETE_EXPIRED is not a member", sub({ status: "INCOMPLETE_EXPIRED" }), false);
  is("CANCELED still passes the rule (windows need it)", sub({ status: "CANCELED" }), true);
}

console.log("\nthe raw-row helper and the MemberLike predicate are one rule");
{
  const like = (price_cents: number) => isPaidExternalMember({
    status: "ACTIVE", price_cents, email: "p@gmail.com", activation_date: null, canceled_at: null, city: "",
  });
  is("MemberLike at the floor", like(PAID_MEMBER_MIN_PRICE_CENTS), true);
  is("MemberLike one cent under", like(PAID_MEMBER_MIN_PRICE_CENTS - 1), false);
}

console.log("\nthe SQL mirror (0235) carries the same floor, and no other");
{
  const sql = readFileSync("supabase/migrations/0235_paid_member_above_five.sql", "utf8");
  const sql0223 = readFileSync("supabase/migrations/0223_paid_member_subscription.sql", "utf8");
  const view = sql.match(/CREATE OR REPLACE VIEW public\.paid_member_subscription[\s\S]*?;/)?.[0] ?? "";
  is("the view body was found (positive control)", view.length > 0, true);
  is("the floor is written beside its constant's name",
    new RegExp(`price \\* 100 >= ${PAID_MEMBER_MIN_PRICE_CENTS}\\s+-- PAID_MEMBER_MIN_PRICE_CENTS`).test(view), true);
  const floors = [...view.matchAll(/price[^\n]*?(>=|>)\s*(\d+)/g)].map((m) => `${m[1]} ${m[2]}`);
  is("exactly one price comparison in the view, and it is the floor", floors, [`>= ${PAID_MEMBER_MIN_PRICE_CENTS}`]);
  is("the internal-email pattern matches INTERNAL_EMAIL_RX", view.includes("!~* '@matchday\\.|@playmatchday\\.'"), true);
  const fn = sql0223.match(/CREATE OR REPLACE FUNCTION public\.fin_member_spots_by_venue_month[\s\S]*?\$\$;/)?.[0] ?? "";
  is("member spots read the rule, not the raw table",
    [fn.includes("from paid_member_subscription s"), /from mdapi_subscriptions/.test(fn)], [true, false]);
}

console.log("\na cancelling member stays a member until the paid period ends (membershipEnd, 2026-12-17)");
{
  const sm = "stripe_metadata";
  const st = (o: Partial<StripeEndForEnd>): StripeEndForEnd => ({ match_method: sm, stripe_ended_at: null, stripe_cancel_at: null,
    stripe_cancel_at_period_end: null, stripe_current_period_end: null, ...o });
  // Gil Flores, membership 43420: pressed cancel 43 s after joining, Stripe ends it 2027-01-01.
  const gil = { status: "ACTIVE", canceled_at: "2026-11-27T20:09:11.63+00:00" };
  const gilStripe = st({ stripe_cancel_at: "2027-01-01T05:59:59+00:00", stripe_current_period_end: "2027-01-01T05:59:59+00:00" });
  is("Gil: the end is Stripe's scheduled end, not the day he pressed cancel", membershipEndIso(gil, gilStripe), "2027-01-01T05:59:59+00:00");
  const w: MembershipWindowsByUserId = new Map([["72153", [{ activation_date: "2026-11-27T20:08:28.833+00:00", canceled_at: membershipEndIso(gil, gilStripe) }]]]);
  is("Gil is a member at his Dec 9 match", hasMembershipAtMatchTime(72153, "2026-12-10T01:00:00.000Z", w), true);
  const old: MembershipWindowsByUserId = new Map([["72153", [{ activation_date: "2026-11-27T20:08:28.833+00:00", canceled_at: gil.canceled_at }]]]);
  is("control: the old window (canceled_at) said he was not", hasMembershipAtMatchTime(72153, "2026-12-10T01:00:00.000Z", old), false);
  is("Gil is not a member after Stripe's end", hasMembershipAtMatchTime(72153, "2027-01-02T01:00:00.000Z", w), false);
  is("ended beats scheduled", membershipEndIso({ status: "CANCELED", canceled_at: "2026-10-12T13:47:00Z" },
    st({ stripe_ended_at: "2026-12-01T04:59:59Z", stripe_cancel_at: "2026-12-05T00:00:00Z" })), "2026-12-01T04:59:59Z");
  is("period end counts only when cancel_at_period_end", membershipEndIso({ status: "CANCELED", canceled_at: "2026-10-01T00:00:00Z" },
    st({ stripe_cancel_at_period_end: true, stripe_current_period_end: "2026-11-01T04:59:59Z" })), "2026-11-01T04:59:59Z");
  is("control: a period end without cancel_at_period_end is not an end", membershipEndIso({ status: "CANCELED", canceled_at: "2026-10-01T00:00:00Z" },
    st({ stripe_cancel_at_period_end: false, stripe_current_period_end: "2026-11-01T04:59:59Z" })), "2026-10-01T00:00:00Z");
  is("an unmatched Stripe row is not trusted", membershipEndIso({ status: "CANCELED", canceled_at: "2026-10-01T00:00:00Z" },
    st({ match_method: "unmatched", stripe_ended_at: "2027-06-01T00:00:00Z" })), "2026-10-01T00:00:00Z");
  is("ACTIVE with no Stripe row has no end yet", membershipEndIso({ status: "ACTIVE", canceled_at: "2026-11-27T20:09:11Z" }, null), null);
  is("CANCELED with no Stripe row ends at canceled_at, as before", membershipEndIso({ status: "CANCELED", canceled_at: "2026-10-01T00:00:00Z" }, undefined), "2026-10-01T00:00:00Z");
  is("a never-cancelled ACTIVE membership has no end", membershipEndIso({ status: "ACTIVE", canceled_at: null }, null), null);
  is("the loader selects exactly the columns 0287 grants", STRIPE_END_COLUMNS.split(",").map((c) => c.trim()),
    ["membership_id", "match_method", "stripe_ended_at", "stripe_cancel_at", "stripe_cancel_at_period_end", "stripe_current_period_end"]);
}

console.log("\nthe SQL mirror of the end (0287) is the same rule, and member spots use it");
{
  const sql = readFileSync("supabase/migrations/0287_membership_window_end.sql", "utf8");
  const rule = sql.match(/CREATE OR REPLACE FUNCTION public\.membership_window_end[\s\S]*?\$\$;/)?.[0] ?? "";
  is("the rule body was found (positive control)", rule.length > 0, true);
  const branches = [...rule.matchAll(/-- MEMBERSHIP_END: ([a-z ]+)/g)].map((m) => m[1].trim());
  is("the SQL branches are the TS branches, in order", branches, ["stripe ended", "stripe scheduled", "period end", "still active", "fallback"]);
  is("SQL trusts only a metadata-matched Stripe row", (rule.match(/p_match_method = 'stripe_metadata'/g) ?? []).length, 3);
  const fn = sql.match(/CREATE OR REPLACE FUNCTION public\.fin_member_spots_by_venue_month[\s\S]*?\$\$;/)?.[0] ?? "";
  is("the member-spots body was found (positive control)", fn.length > 0, true);
  is("member spots end the window at membership_window_end, never at canceled_at",
    [fn.includes("public.membership_window_end(s.status, s.canceled_at"), /s\.canceled_at is null or s\.canceled_at >/.test(fn)], [true, false]);
  is("member spots still read the paying rule", [fn.includes("from paid_member_subscription s"), /from mdapi_subscriptions/.test(fn)], [true, false]);
  const grant = sql.match(/GRANT SELECT \(([^)]*)\)\s+ON public\.mdapi_subscription_stripe_end TO authenticated/)?.[1] ?? "";
  const granted = grant.split(",").map((c) => c.trim());
  is("every column the loader selects is granted", STRIPE_END_COLUMNS.split(",").map((c) => c.trim()).every((c) => granted.includes(c)), true);
  is("the Stripe subscription id is not granted", granted.includes("stripe_subscription_id"), false);
  // A source assertion because the policy lives behind the database boundary (CLAUDE.md, source-text
  // rule): the pairing is "the select policy on this table names admins and refuses city managers",
  // and the negative is that no policy on it is open to every signed-in user.
  const policies = [...sql.matchAll(/CREATE POLICY \w+\s+ON public\.mdapi_subscription_stripe_end[\s\S]*?;/g)].map((m) => m[0]);
  is("one select policy on Stripe's dates (positive control)", policies.length, 1);
  is("it admits admins and refuses city managers, keyed on email",
    [/u\.is_admin = true/.test(policies[0] ?? ""), /u\.is_city_manager IS NOT TRUE/.test(policies[0] ?? ""), /lower\(auth\.jwt\(\) ->> 'email'\)/.test(policies[0] ?? "")], [true, true, true]);
  is("no policy on Stripe's dates is open to every signed-in user", policies.some((p) => /USING \(true\)/i.test(p)), false);
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) { fails.forEach((f) => console.log(`  XX  ${f}`)); process.exit(1); }
if (pass === 0) { console.log("ZERO ASSERTIONS — that is a failure, not a pass"); process.exit(1); }
