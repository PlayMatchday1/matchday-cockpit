// SUITE RUNNER. Runs each suite in its own process and FAILS if a suite times out, exits non-zero,
// reports any failure, OR runs ZERO assertions — a suite whose mock no longer matches can load
// nothing, assert nothing, and exit 0, and that is the hole this guard exists for.
//
//   node scripts/run-suites.mjs         # the node guards — this is what `npm run verify` runs
//   node scripts/run-suites.mjs --e2e   # the browser suites, ON DEMAND (needs `npm run dev` up)
//
// THERE IS NO QUARANTINE ANY MORE, and no drift guard for one. Quarantine existed because the
// browser suites were MANDATORY on every push, so a red one had to be excluded loudly rather than
// waved through. They are not mandatory now — the pre-push hook runs the node guards and nothing
// else — so a browser suite that is red is simply a suite you do not run, and bookkeeping about
// which ones those are is bookkeeping about nothing. See "The bar" in CLAUDE.md.
//
// The node suites below are NOT a general test suite. They are the guards on what reaches a player:
// the stage deny-list, the production host guard, the wall-clock trap, the change-log hook, and the
// credits / roster / promo write models. That is the whole reason they still run on every push.
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";

const E2E = process.argv.includes("--e2e");


// The Node suites, in the order `verify` ran them.
// THE UNIT SUITES THAT SURVIVE THE TESTING RULE — writes to the MatchDay API, and the guards
// that pin traps which have already cost a real production write. Nine model/scope suites for
// internal dashboards and read gates were deleted with the policy change; a wrong number on an
// internal screen is visible to Ryan and says so faster than a suite does.
//
// matchops-auth-test is KEPT despite testing reads: a route shipped with NO gate is invisible
// on screen, which is exactly the case a suite has to cover.
const NODE_SUITES = [
  "scripts/ffm-soldout-test.ts",
  // The Free First Match field switch: a loop of production match writes. Diff only, paced, no retry,
  // the first match that does not land stops it.
  "scripts/ffm-field-switch-test.ts",
  // The city boundary's decision table — including the one rule that disagrees with the
  // city-manager tier on purpose (confinement beats is_admin).
  "scripts/city-confinement-test.ts",
  // Ops lead (opsLead.ts): everything in Match Ops as an admin there, and the inventory of is_admin
  // terms left in the Ops pages and routes. A new "admins only" inside Ops fails here.
  "scripts/ops-lead-test.ts",
  // City managers in the staff app: the preset's grants, marked vs unmarked, and the scoped week.
  "scripts/city-manager-staff-app-test.ts",
  // The All tabs preset and the staff app's per-person manager pay rule (0260).
  "scripts/all-tabs-preset-test.ts",
  "scripts/confined-routes-test.ts",
  // The credits city scope. Its own suite because it guards MONEY on a route whose guard cannot be
  // exercised without a confined login — the decision is pure, so it runs on every commit instead.
  "scripts/credits-city-scope-test.ts",
  "scripts/strike-removal-test.ts",
  // The Growth right. can_access_growth meant Player Lifecycle until 2026-08-23 and now means the
  // Growth tab; a stale grant read as a new one is the failure the whole rename exists to prevent,
  // and no browser suite can see it — 0140 reset the column on every row, so the interesting rows
  // do not exist to log in as.
  // THE PWA's LAUNCH ROUTE. verify-city-confinement drives /city/* directly and passes; an
  // installed app opens manifest.json's start_url instead, which was a Match Ops page no city
  // manager can open. The suite tested the rooms and nothing tested the door.
  "scripts/pwa-launch-door-test.ts",
  "scripts/warsaw-city-test.ts",
  // A CITY ON ITS OWN STRIPE ACCOUNT stays out of the US numbers, US Stripe is never asked about its members,
  // and the bot hands its membership questions to a person (Ryan, 2027-01-01).
  "scripts/city-account-test.ts",
  // CITY ORDER. Every city list alphabetical by the name shown, from one list (cityOrder.ts): the shared
  // lists and ordering helpers at runtime, plus a scan of src/ for a city literal out of order (Ryan,
  // 2026-12-04). Display only, but the one way a new page can come out of order again.
  "scripts/city-order-test.ts",
  // SLATE REVIEW, ALL CITIES. The card's Revenue and Net must equal the city cards added up, every week,
  // to the dollar as drawn (Ryan, 2026-12-29). Read back from the strips' own markup, with controls.
  "scripts/slate-all-cities-test.ts",
  // PAGED READS. Every read of more than one page in src/ must sort on a unique key of its table, or a
  // page break inside a tie reads one row twice and another never (Field Costs lost a Keswick Park
  // match that way, Ryan, 2026-12-07). A source scan with fixture controls: the flaw is in the query
  // text and only shows on live data, so nothing computed inside the gate can observe it.
  "scripts/paged-read-order-test.ts",
  // FINANCE ATTRIBUTION. The type and city every Stripe payment is reported under: the backend's
  // revenueType and cityIdentifier labels first, then a membership charge's own membership, the email
  // guess last (Ryan, 2026-11-16). A wrong rule moves money between cities in closed months, silently.
  "scripts/fin-txn-attribution-test.ts",
  // WARSAW — the first city that is not in types.CITIES. Nothing had ever tested one, which is how
  // a half-registered city shipped: WAW was in CITY_SCOPES and nowhere else. Also holds the line
  // the other way — a partner market must never appear in CITIES or CITY_DISPLAY_ORDER.
  // META AD SPEND. In the fast set because it is a background job that DELETES rows in the finance
  // ledger and rewrites them. Its three failure modes are all silent: a dropped market understates
  // spend, a widened ownership predicate eats hand-entered rows with no undo, and a float in the
  // money path is wrong for months before anyone notices. None are visible on the page.
  // EVERY PARTNER'S COST MUST EQUAL THEIR PAYOUT. buildPartnerPayoutsByVenueMonth had a fixed
  // argument list that could only express flat_percentage, so PARMER's RENTAL_PLUS_PROFIT_SHARE
  // deal was computed on stale seed columns — $1,815 on every internal surface against $2,006 on
  // the partner's own page. Structural, not numeric: it also fails if a NEW PayoutModel is added
  // without a parity case, so the next non-standard deal cannot quietly misstate a city.
  // RECURRING EXPENSES — ONE WINDOW, THREE READOUTS, ONE NUMBER. The page had two period controls
  // that never spoke: the chips summed the quarter while the header said August, and the TOTAL
  // column summed a window that excluded columns sitting right beside it, so rows with real May
  // and June money totalled $0.00. Structural — it asserts the chip, the row totals and the
  // booked total are the same figure at every grain.
  // APPLICATIONS — the element_id collision. Elementor stores the field ID and never the label,
  // and field_dff8b68 is Company on the partnerships form and Last Name on the team application.
  // A global id->label map files partner companies into applicants' surnames. Also guards the
  // rule that spam must never key on location: Georgia is a US state and Atlanta is in it.
  "scripts/web-submissions-test.ts",
  // MEMBERSHIP CHARTS. Two of these guard bugs that were invisible by eye in the mockup: an axis
  // whose top tick stops below the series max (the tallest bar then leaves the chart silently under
  // overflow:visible) and a tooltip that escapes its card at either end of a series. The third
  // comes from a shipped bug elsewhere — the Expenses page had a chip, a column total and a footer
  // summing three different windows and nothing caught it.
  "scripts/membership-chart-test.ts",
  // MEMBERSHIP HISTORY (Player Lookup's Membership card, the Chats Membership tab): what a player is
  // told they paid, when a membership ended and why. Fixtures shaped like the three production players
  // of 2026-11-07, plus Retool, undated, PAST_DUE and never a member; every absence has a control.
  "scripts/membership-history-test.ts",
  "scripts/recurring-window-test.ts",
  "scripts/partner-payout-parity-test.ts",
  // THE FOURTH PAYOUT MODEL, and the third kept intact beside it as the way back. Pins Ryan's
  // worked example (660 -> 248), the floor (a weak match pays the bare rental, never a clawback),
  // both sweep invariants (the new model never pays more than the old; the gap is exactly $96
  // wherever the split clears the floor), exact reconciliation including where MatchDay goes
  // negative, and that no site branches on the bare model literal.
  "scripts/partner-floor-payout-test.ts",
  "scripts/partner-member-spots-test.ts",
  // Who counts as a member decides which spots a partner payout values; the rule also has a SQL
  // mirror (0223) the gate cannot execute, so its floor is pinned here against the TS constant.
  "scripts/membership-floor-test.ts",
  "scripts/meta-ad-spend-test.ts",
  // THE LEDGER FLOOR IS NOT A TUNABLE. Its own suite because the reason it exists is not the
  // obvious one: fin_expenses has NO rows of any kind before 2026-04-30, so ad spend in Dec-Mar
  // renders five months of P&L that read as complete and are not. Lowering the constant looks
  // harmless and is not; this fails with the reason in the message.
  "scripts/meta-expense-floor-test.ts",
  /* AN EMPTY PULL MUST NOT EMPTY THE LEDGER, driven rather than reasoned about. If Meta answers
   * with nothing — outage, revoked token, paused account, a 200 with an empty data array — the
   * old code deleted every Meta expense row and returned 200 with rows_replaced: 0. This runs
   * syncMetaAdSpend against a stubbed Graph and a fake client that records every statement, and
   * checks what reached the database. Demonstrated red against the pre-fix rollup: DELETE ran,
   * INSERT did not, $4,900.00 of ledger gone, reported as a success. */
  "scripts/meta-empty-pull-test.ts",
  /* WHICH MARKET AN AD SET BELONGS TO, AND WHEN AN INSTALL MOVED. Both decisions are invisible
   * on screen and both fail toward a plausible number: a wrong parent files a market's whole CPI
   * under another city with every figure still rendering, and a missed observation makes install
   * restatement unmeasurable, which is the only reason that log exists. Carries the real
   * geo-automation episode as a fixture — the ad set was 59.7% Houston of TOTAL spend and 99.1%
   * of NAMED, which is why Unknown is excluded from the vote and never from the money. */
  "scripts/meta-adset-model-test.ts",
  /* THE ADS OVERVIEW'S SHAPING. Three decisions that are invisible on screen and all fail toward a
   * plausible table: a row is the ad set's PARENT market and not the market its money landed in
   * (group by served market and home share is 100% by construction, Unknown belongs to nobody, and
   * the 39.9% Houston story disappears); the expansion rolls a 50-market tail but NEVER Unknown;
   * and everything left out — sub-floor ad sets, markets we do not buy in — is counted somewhere
   * or the page quietly loses money and players. */
  "scripts/ads-overview-test.ts",
  "scripts/mutation-tests.ts",
  "scripts/prod-guard-test.ts",
  "scripts/mdapi-gate-test.ts",
  "scripts/mdapi-gate-guard-test.ts",
  // LOCAL MODE. The Clubhouse pointed at a MatchDay backend on this machine still talks to the ONE
  // Supabase, which is production. Each guard behind MATCHDAY_LOCAL_API (write client, read/sync
  // client, sync routes, change_log) is proven on with zero requests, and off as identical to main.
  "scripts/local-mode-guard-test.ts",
  /* MATCH OPS › OFFERS. An offer changes what a player is charged, so the guards are on what it sends:
   * the edit body is only what changed (a loaded, untouched offer sends nothing), a launched offer
   * never sends a locked field, the deal's cents match the backend's applyOfferDeal, wall clock
   * stays wall clock, and the allowlist gate refuses in order (503, 403, 404) with its own control. */
  "scripts/offers-model-test.ts",
  "scripts/stage-denylist-test.ts",
  "scripts/change-log-test.ts",
  // "[object Object]" REACHED A PERSON. A PostgrestError is a plain object, so String(e) prints
  // that literal text and the message naming the column is lost — Deonna read it after filling in
  // the whole Add venue drawer. Cheap, pure, and it pins the three call sites in the drawer she
  // used as well as the helper.
  "scripts/error-text-test.ts",
  // STAFF SIGN-IN CODES BY TEXT (2026-10-29): a code is never stored in telnyx_sms_log (body or raw)
  // while a normal message is kept in full; the Send SMS hook sends only to staff numbers, inside
  // the 30 second cooldown and 5 an hour, and only for a correctly signed request.
  "scripts/sign-in-code-test.ts",
  "scripts/review-account-test.ts",
  // How Clubhouse reads the production MatchDay API (2026-10-21, after the R15 outage): the paced
  // client, a forced 503 stopping the location and matches syncs after one request, the hourly roster
  // pick, reviews from rosters, the night pass's window quarters, Download players from our copy.
  "scripts/mdapi-pacing-test.ts",
  // THE GOAL SHEET'S ARITHMETIC. Pure, sub-second, and it pins the exact fault the spreadsheet it
  // replaces has: a total that disagrees with its own rows because each row was rounded first.
  "scripts/field-goals-test.ts",
  // THE 2027 OPERATIONS PLAN'S ARITHMETIC. Ryan asked for these by name: the seed equals the forecast
  // (parsed from the 0200 SQL itself), a city is the sum of its rows, add-then-remove returns every
  // total, and the 2026 route's filters keep 2027 rows off the 2026 page. Pure, sub-second.
  "scripts/ops-plan-test.ts",
  // The current month's average: whose calendar (Chicago, not the runtime's UTC) and which
  // days (completed only, through yesterday). Guards a figure that moved twice a day.
  "scripts/goal-clock-test.ts",
  // WHO GETS MONEY AND HOW MUCH, for the whole-match credit run. Pure, and it pins the rule that
  // decides a refund (card charge + the wallet credit they spent), the exclusions, the caps, and
  // the second-run skip that stops a player being paid twice.
  "scripts/credit-all-test.ts",
  // TEXT THE PLAYERS on Credit everyone who paid (2026-11-07): the approved wording, {amount} as 9.00,
  // unknown placeholders and empty messages block, wall-clock day and time, only LANDED credits are
  // texted, STOP replies skipped, the message checked before any credit, and the log holds the
  // message as written with counts — never a phone or a filled text.
  "scripts/credit-text-test.ts",
  "scripts/write-routes-logged-test.ts",
  /* EVERY SCHEDULED PATH MUST ANSWER THE VERB VERCEL SENDS. Cron issues a GET; a route exporting
   * only POST answers 405 every night and NOTHING says so — the cron dashboard shows the job
   * firing, no fin_sync_log row is written, and a table just stops filling. Four of the five
   * scheduled paths were in that state on 2026-09-18, one of them hourly, and meta-ad-spend had
   * a single log row in its entire life while $4,392.97 of ad spend went unrecorded. The routes
   * are fixed; this is here for the NEXT cron somebody adds. Pure, sub-second, and its detector
   * carries its own controls — the comment blocks on those routes discuss GET at length, so a
   * naive /GET/ test reports green on the exact bug it exists to catch. */
  "scripts/cron-verb-test.ts",
  "scripts/walltime-guard-test.ts",
  // THE DRAWER'S DATE/TIME MODEL. A match-record write: a silent hour shift here moves
  // kickoff for everyone holding a spot, and it looks correct on screen while it does so.
  // Also the ONLY guard on an inverted pair — the API stores end-before-start without complaint
  // (staging 2557: 2xx, read back inverted), so nothing downstream will catch it.
  "scripts/matchwhen-test.ts",
  // ACTIVE MEMBERS, ONE PREDICATE. Three surfaces showed 391 / 387 / 455 under one label on
  // 2026-08-28. Nothing was broken — three code paths had each decided separately what a
  // "member" is. Runs Home's fold and the snapshot's fold over one fixture and requires the
  // same answer, with a control proving the fixture can tell the two apart.
  "scripts/membership-parity-test.ts",
  // FIELDS. A field record decides what a match says it was played on, and the two traps here
  // are silent: recommendedPlayerCount is a TOTAL (a 9v9 pitch stores 18, and the mockup sent
  // 9), and the create DTO is a whitelist where one extra key 400s the whole create.
  "scripts/fields-model-test.ts",
  // CITY MANAGER CHECK-IN. A PUBLIC, no-login write endpoint: the honeypot, the IP rate limit and
  // the validation are the only things between the open internet and an insert, and each of those
  // is a refusal — an assertion whose passing value is "nothing was written" passes just as
  // happily when the code does nothing, so every one carries a positive control. Also pins the
  // month rules: a check-in is ABOUT one month and FILED in another (2 of the 12 real rows
  // disagree), and the overdue logic depends on keeping them apart.
  "scripts/check-in-form-test.ts",
  // REVENUE IS PRE-TAX. mdapi_match_players carries two money columns that differ by the city's
  // sales tax rate (5-9%), and reading the wrong one produces a number that looks fine. It did,
  // for as long as the Data Room existed — and total_amount is only populated from 2025-12,
  // which is why 32 months rendered $0.00.
  "scripts/revenue-pretax-test.ts",
  // THE CONFINED MANAGER DROPDOWN. It decides who a city manager can put on a match, which
  // decides who gets paid, and it was wrong in both directions: NYC and El Paso offered NOBODY,
  // while SATX and DFW offered eight people on no roster at all.
  "scripts/city-manager-roster-test.ts",
  // THE TEAM-COUNT CONTROL. Changing TEAMS used to send {teamNumbers} alone, leaving the mode it
  // switched INTO holding a capacity nobody had set — production match 18125 landed on 4 teams
  // reading a stale maxTeamSize4Team and showed players a FRACTIONAL team size. The rung fields
  // are TOTALS, not per side, which is why the first assertion has a control on 9 vs 36.
  "scripts/team-shape-test.ts",
  // A VENUE'S TOTALS ARE ITS FIELDS', ADDED UP. Venues & Fields computes five per-venue numbers
  // the server never sent, so they are the ones that will drift — a filter applied to the rows
  // and not the total, a sort that drops one. The checker returns BREAKS, and an empty array is
  // both "reconciles" and "nothing was checked", so every assertion here carries a control.
  "scripts/venue-rollup-test.ts",
  // LAPSED-MEMBER SPOTS. The page is near-empty by design — 4 of 90 today — so an empty render and
  // a broken query look identical unless the denominator prints. The grouping is proven on a
  // fixture that HAS lapsed holders, and membership state is ANY row ACTIVE: 153 people hold an
  // ACTIVE and a CANCELED row at once, and newest-row logic would call every one of them lapsed.
  "scripts/lapsed-spots-test.ts",
  // A COPY CARRIES ITS PRICE. CREATE_FIELDS was nine keys doing double duty as required AND
  // allowed, so registrationPrice was actively REFUSED on create and the API defaults an absent
  // price to 0. Production 18408 sold 44 spots at $0 against $15 siblings. There is no paused
  // state to fall back on — the create endpoint refuses isCancelled — so the body being right at
  // creation is the whole of the safety.
  "scripts/copy-match-body-test.ts",
  /* COPY ONTO PICKED DATES. In the mandatory set because a copy is a LIVE MATCH on production that
   * a player can register against, and because its one hard rule fails silently: endDate is
   * SHIFTED by the start's delta, never retargeted onto the picked date. Get that wrong and a
   * match ends before it starts, or a midnight-crossing fixture is truncated by a day — both of
   * which render as a perfectly ordinary card in the grid. This is the only place that is visible. */
  "scripts/copy-retarget-test.ts",
  // NEW MATCH ON A FIELD. A blank match has no source price to inherit; the body builder must refuse
  // rather than omit one (18408 went live at $0). Also Philadelphia's zone/tax and the city lists.
  "scripts/new-match-from-field-test.ts",
  // A MONEY FIELD YOU CAN TYPE IN. Both panels bound `value` to a formatted string on every
  // render, so the field reformatted on every keystroke and the caret landed in the cents.
  // Asserts focus -> type "12" -> blur reads 12.00 with 1200 on the wire, with a control that
  // fails if the field reformats mid-type.
  "scripts/money-input-test.ts",
  // CONVERT TO 4 TEAMS. It must not drift into auto-bump: the server's own bump stacks players on
  // team 1, never uses team 4, and sets a capacity of 28 that nothing derives. Ours is even, in
  // signup order, and the shape comes from teamCountWrites. Also pins the shape-first ordering,
  // the before-map, and that a partial failure names who is stranded.
  "scripts/convert-four-test.ts",
  // REDUCE TO 2 TEAMS. The mirror of convert-4 with its write order REVERSED, and that reversal is
  // the point: shrinking removes teams people are standing on, so the players come off first and
  // `teamNumbers: 2` goes last. Pins that order against being tidied into a mirror, the refusal
  // when more real players than spots, the before-map ahead of every write, and that the shape is
  // teamCountWrites' TOTAL rather than a per-side number.
  "scripts/reduce-two-test.ts",
  // THE ROSTER PANEL'S TEXT. It sends real SMS to real phones, and the number on the button is
  // PHONES, not rows — one person with two spots is one text. Also pins that a subset list can only
  // ever NARROW a server-resolved recipient set, that every existing recipient filter survives it,
  // and that the log records whether a send was everyone or a selection.
  "scripts/roster-panel-test.ts",
  // TWO REVENUE BASES, AND NO FIGURE MAY MIX THEM. Slate Review showed a pre-tax $12.00 DPP
  // beside a tax-inclusive membership share and called the sum revenue. This pins which call
  // site reads which helper, and the tax rates as GET /cities SERVES them — I measured OKC at
  // 8.65 and it is 8.625, and Warsaw is a real 0 that must never be divided.
  // THE MEMBER-SPOT RATE. Its basis is the PRIOR COMPLETE MONTH, because taking both halves from
  // the month in progress made a match's member revenue depend on the day you looked at it —
  // measured at -93% from day 2 to month end on San Antonio, three months running. Pins the basis
  // month, that a missing rate is withheld rather than reported as zero, and that venue and match
  // stay reconciled because both are spots x one rate.
  "scripts/member-rate-test.ts",
  "scripts/revenue-basis-test.ts",
  /* ONE BASIS PER GRAIN, AND MEMBERSHIP COUNTED ONCE. Finance › Revenue's city table held
   * $14,099.07 of allocated membership inside a column headed DPP REVENUE and then added
   * membership again beside it on the other basis — a Total of $100,183.81 against $91,818.65
   * collected, with Member mix dividing by it. Every figure involved looked like revenue, which
   * is why three people read the page and nobody saw it; what can be checked is the arithmetic
   * identity, so that is all this asserts. Pure, sub-second, and it carries the pre-fix
   * arithmetic beside each assertion so none of them can pass vacuously. */
  "scripts/revenue-city-basis-test.ts",
  "scripts/promo-model-test.ts",
  "scripts/cost-basis-confinement-test.ts",
  "scripts/cost-ratio-band-test.ts",
  "scripts/pace-projection-test.ts",
  "scripts/crm-characterize-test.ts",
  // CLAUDE DRAFTS IN PLAYER CHATS. Model-written text built from player data sent to a third party,
  // on a $20 monthly budget: what leaves for the API (no email, no phone), the courtesy-credit and
  // em dash guards, the cap, the sent/edited/discarded record, and the change log on every send path.
  "scripts/ai-draft-test.ts",
  // Receipts the bot sends on its own (receipts.ts): only to the phone on the player's own account, never on a
  // typed number, never another player's charge, and no link ever reaches the model.
  "scripts/receipts-test.ts",
  // Where a field is and where to park (aiDraftFields.ts): the right one of two similar names, nothing said about
  // a missing parking note, and never a field's contact, phone or rental rate in a reply.
  "scripts/field-info-test.ts",
  // A match's price, format, field number and notes (aiDraftMatches.ts): the discounted price, never a price for
  // a member's own spot, the right one of two that night, and never fakes, minimums or staff notes in a reply.
  "scripts/match-info-test.ts",
  // A bot credit is for one match (creditMatch.ts): never for an upcoming match the player is still booked in,
  // never on a price that matches a different match, one credit per match, and the booking re-read before the write.
  "scripts/credit-match-test.ts",
  // Live match alerts (liveMatchAlert.ts, 0296): what counts as a report, who is pushed and in what order, the
  // one line a player gets, and a busy night through the real passes on an in-memory database.
  "scripts/live-match-alert-test.ts",
  "scripts/crm-host-guard-test.ts",
  "scripts/seam-stripped-test.ts",
  "scripts/matchops-auth-test.ts",
  "scripts/crm-push-test.ts",
  // A player's text sent on to the backend for STOP and START: the exact signed bytes, only to MatchDay's hosts,
  // off when the setting is empty, and never able to hold up or break the webhook. No player data in a log line.
  "scripts/telnyx-forward-test.ts",
  // What staff read a hold as: Charged, Credited, Not charged.
  "scripts/hold-labels-test.ts",
  // A cover photo's framing saves when the drag ends: one write at a time, and no drag is dropped.
  "scripts/framing-saver-test.ts",
  // The staff app's one control on a 1.93 match: more to play while it waits for its minimum, spots left otherwise.
  "scripts/more-to-play-test.ts",
  // One number and a switch for what players see: the switch's positions, which number the box holds, the question
  // before a minimum that makes the match, the refusals, and the cancels-in countdown on a made match.
  "scripts/show-now-test.ts",
  // The APP pill on a Gameday Ops row: the app's own words from the row the app is sent, and that the player list is
  // read a list at a time by the list routes, never per match.
  "scripts/app-pill-test.ts",
  // The staff app's match sheet: the Players see switch, the one number and the "makes the match" question as the
  // board's own functions answer them, the manager rows at Manager Pay's rate, the waitlist popup's read and its guards.
  "scripts/app-sheet-test.ts",
  // The waitlist card in the match panel: who is waiting in MatchDay's own line order from the staff holds view, the
  // tournament list kept apart, join times on the match's clock, the phone number that is copied, and that only the
  // panel asks for the names, behind the roster's own guard.
  "scripts/waitlist-card-test.ts",
  // The discounted match price: the two editor boxes against the wire, that a save of something else names no price,
  // that a discounted match is never sent registrationPrice, the checks before a write, copies at the normal price,
  // the Gameday row's two prices, and what a guest spot costs. An API without discounts gets today's bodies.
  "scripts/discounted-price-test.ts",
  // THE PLAYER CHATS CONTEXT PANE. Every section header states its section's answer while shut, so
  // the summaries must be DERIVED from the rows under them — a header written separately goes stale
  // silently on a pane whose job is answering a billing question. Also rations the colour (a clean
  // player has no red anywhere), keeps the pane from linking a thread, and pins that the pane and
  // Player Lookup share ONE profile mapping so they cannot quote different balances.
  "scripts/context-pane-test.ts",
  // PLAYER CHATS 2.0 (2026-11-06). The new inbox's computed rules — Needs reply holds only threads
  // waiting on us, the wait colours, the WhatsApp window pill and closed-window sentence, the credit
  // presets through the shared validator, the next match on the WALL CLOCK — and the boundaries a
  // screenshot cannot show: Give credit writes through the guarded route once, Cancel spot is a link,
  // the new files never send on their own, one context read per thread.
  "scripts/chats-inbox2-test.ts",
  // CHANGE LOG 2.0 (2026-11-07). One identity per person (keyed on actor_email), a label for every
  // stored source (the old From filter showed 0 for all), TEST rows listed but never counted, syncs
  // hidden by default, the minute collapse (×N, and one player's removals across matches), the plain
  // sentences, server-side filters and Load older paging.
  "scripts/change-log-2-test.ts",
  // ONE PLAYER'S MATCH HISTORY. Two things a screenshot cannot catch: "cancelled" meaning both
  // "he pulled out" and "we called it off" (opposite implications for money, only one carries a
  // strike), and a Stripe charge joining on a key that is not what its field is named — a
  // userMatchId stored under `matchId` puts a real amount on the wrong match and nothing looks
  // wrong. Also pins that merging cancelled rows in never moves the played count.
  "scripts/match-history-test.ts",
  // THE DOCKED CHAT'S CANNED LINES. A snippet lands in the operator's draft one keystroke from a
  // player, so a line that states a membership fact must not exist for a player who has no
  // membership, and a cancellation line must not exist for a membership nobody cancelled. Both
  // failures look correct on screen — the sentence is only wrong against data a screenshot does
  // not contain. Also pins the mismatch send label and Banner B byte for byte.
  "scripts/dock-account-test.ts",
  "scripts/verify-checkin-model.ts",
  "scripts/fewer-requests-test.ts",
  // A Warsaw account sees and makes only codes limited to Warsaw fields; a new hire can sign in with sign-ups off.
  "scripts/promo-warsaw-test.ts",
  "scripts/staff-sign-in-test.ts",
  // What a browser may read by itself: the list in migration 0303 against the code; and the reads and saves moved to the server.
  "scripts/direct-tables-test.ts",
  "scripts/server-reads-test.ts",
  /* GAMEDAY OPS' STAT STRIP AND METER. Here because the fill percentage is the number an operator
   * judges a day by and the wrong definition of it is plausible (an average of per-match
   * percentages), and because `atRisk` decides which matches the page shouts about — a match that
   * is about to auto-cancel with too few real players is a match record about to say it did not
   * happen. */
  "scripts/gameday-strip-test.ts",
  /* THE FAKE-SPOT LADDER. Here because a fake count is DERIVED (fake = capacity - rung - real), so
   * a control that writes one writes to nothing, and a control that writes only the rung in force
   * silently reverses an hour later when the match crosses the next mark. Both are invisible at the
   * moment of the write and visible to a player as a match that looks full when it should have
   * cancelled. */
  "scripts/fake-ladder-test.ts",
  "scripts/fake-roster-plan-test.ts",
  "scripts/gameday-reviews-test.ts",
  "scripts/reviews-scope-test.ts",
  "scripts/crm-thread-scope-test.ts",
  "scripts/app-push-test.ts",
  "scripts/app-match-v2-test.ts",
  // The staff app's view of a match chat message: the player app's reply, reaction, edit and
  // delete markers honoured only on their own document, phone and email never passed on.
  "scripts/match-chat-test.ts",
  // Cancel reasons: Not enough players stored as the auto-cancels' "players" and counted with them.
  "scripts/cancel-reasons-test.ts",
  /* MATCH NAMES: trimmed on every write, and the cancel confirmation compares trimmed and case-insensitive.
   * The Atlanta " One Touch" matches could not be cancelled at all (2026-11-06) — a cancel is a match record
   * saying what happened, so the rule sits in the gate. */
  "scripts/match-name-test.ts",
  "scripts/app-credits-test.ts",
  /* AN ASSERTION OVER AN EMPTY COLLECTION PASSES WITHOUT TESTING ANYTHING. 27 sites across 10
   * browser suites were in that shape, and one had been green for a round while testing nothing.
   * This keeps the count at zero. */
  "scripts/vacuous-assertion-guard-test.ts",
  "scripts/roster-edit-model-test.ts",
  "scripts/credits-model-test.ts",
  "scripts/membership-model-test.ts",
  /* THE MEMBERS PAGE (2026-11-13) — ends memberships, re-prices them and sets city prices and strike
   * fines. Search across cities with the text never sent to MatchDay, no write without a reason,
   * strike Remove off behind STRIKE_BACKEND_FIX_LIVE, invalid prices refused, two facts after a write. */
  "scripts/members-page-test.ts",
  // Warsaw on the Members page: złoty amounts, the first price, what an end may claim, and who may change it.
  "scripts/warsaw-members-test.ts",
  // A one-city account cannot ban, or credit the match of, another city's player by sending the number.
  "scripts/confined-player-writes-test.ts",
  // Who can change staff rights: every route that writes app_users is called by each kind of non-admin.
  "scripts/app-users-writers-test.ts",
  // View as on the website: read only on the server, two hours, logged, and nothing read as the admin.
  "scripts/view-as-web-test.ts",
  // US player counts leave Warsaw out, by the right city for each thing.
  "scripts/us-scope-test.ts",
  "scripts/promo-edit-model-test.ts",
  // The 🎥 name transform — a MatchDay match-name write that reaches players in the live app.
  "scripts/veo-name-sync-test.ts",
  // THE VEO MATCHER — which recording is posted into which match chat. Every decision here lands
  // as a message players read, and the looser thresholds mean a mis-read title now posts rather
  // than queueing. src/lib/veo.test.ts ran under no command until this line existed.
  "scripts/veo-matcher-test.ts",
  // THE DAY VIEW'S ARITHMETIC. Its tally strip is also its filter, so the five film states must
  // partition the day exactly — a match in the total and in no state is a row nobody can click,
  // and a flagged post counted under both "posted" and "flagged" makes the strip add to more than
  // the day. Both look like numbers on screen. Asserted over all 7,776 five-match combinations,
  // plus the score trace summing to the score on the row over all 180 score shapes.
  "scripts/veo-day-test.ts",
  // "RECENTLY UPLOADED" — the Veo page's second axis, and two clocks that are easy to get subtly
  // wrong. received_at is a true instant, a match's start_date is a wall clock, and subtracting one
  // from the other silently turns "5 days late" into "4" for every film that arrives overnight —
  // which is most of them. Also pins that a hand-assignment is not counted as a post here either.
  "scripts/veo-recent-test.ts",
  // VEO FILMS MATCHED BY CAMERA AND START TIME (2026-12-30). Which chat a film is posted into, decided
  // from Veo's own record instead of the title: time zones, late starts, back to back, moved and blank
  // cameras, the venue tie rules, a film going into a chat once, and Veo being down ending in one alert.
  "scripts/veo-camera-test.ts",
  // The mirror write-through: only on LANDED, only the read-back value, production only.
  "scripts/mirror-writethrough-test.ts",
  // The Gusto payroll CSV — proves the email alias moved no amount or memo.
  "scripts/gusto-alias-email-test.ts",
  // /admin/fields — the field-ID → venue mapping. Not a write yet, but the number it will be
  // committed against: matches gained, revenue attributed, and cost added at the venue's rate,
  // including the event-marker exclusion that let ATH Pearland bill $0 for 26 months. A wrong
  // preview is a wrong decision taken deliberately, and no screen check can see the arithmetic.
  "scripts/field-id-admin-test.ts",
  // Finance › Cost, realized on both sides. Guards the wall-clock-as-instant trap (shipped three
  // times) with fixtures whose two readings disagree on purpose, and pins that NO path on that
  // page reads a cost override — the fixtures key one 100× the derived figure.
  "scripts/cost-realized-test.ts",
  // FINANCE › CITIES ADDS UP (2026-10-10): each city's field rows plus its "No field" row equal its
  // revenue and field cost, and the city rows plus Unassigned equal All cities — through
  // computeCityPnl and citiesTotal, the page's own code. Replaced the browser suite
  // verify-citypnl-redesign, which tested the layout this page no longer has.
  "scripts/cities-sums-test.ts",
  // Field Costs' "$540 ran so far · $900 scheduled". The parts must add to the computed figure for
  // every row — weekday rates, reservation slots straddling now, charged cancellations, combined
  // legs — and the cut must be the true instant, not the wall clock. Pure arithmetic, so it is
  // checked on computed values; the page cannot show a drift of a cent.
  "scripts/field-cost-split-test.ts",
  // Field Costs' "Show inactive". Hiding a venue that is due money is the failure that cannot be
  // seen on the page doing it: the fixture prepays on a day already past with no bank record, proves
  // the OpEx calendar alone misses it, and proves the inactive rule still keeps it. Also: the
  // footer's totals are identical with inactive venues shown or hidden.
  "scripts/field-cost-activity-test.ts",
  // OpEx follows each venue's pay schedule, past and future; a set month is the total. Every field
  // venue's days must add up to its Field Costs figure on EVERY day of the month as "today" —
  // two pages, two code paths, and a moving today. Caught a $200.01 three-way split on the way in.
  "scripts/opex-field-sum-test.ts",
  // OpEx and Master Schedule weeks start on Sunday from one constant (and Monday pages keep Monday);
  // OpEx draws its own header; projections: off == the build without them, paid + expected +
  // projected == the header, a weekly projection lands where it should, a past one is never paid.
  "scripts/opex-projections-test.ts",
  // OpEx Meta ad charges on their real days: charges + unbilled = spend to the cent; Meta's logged
  // charges kept; a gap between two logged bill charges closes exactly; no month-end Meta row once
  // charges show; the Cost report's monthly marketing (spend) unchanged; the auto projection.
  "scripts/opex-meta-billing-test.ts",
  // Finance › Expenses, one month grouped by category: category totals sum to the month (Match
  // Manager Pay included); one bubble shows one category; an added expense appears once and raises
  // its category and the month by its amount ("every month" writes 12, skipping months booked); the
  // Cost report's monthly figures are unchanged.
  "scripts/expenses-page-test.ts",
  // Match Promotion's NEW badge. Both decisions that carry the rule are invisible in the DOM — the
  // prior slate INCLUDING cancelled matches (excluding them mis-flagged 21 of 31), and the tests
  // nesting per field rather than per city (a city-wide reading lost 19 cases). A badge is a badge
  // on screen whichever way it was derived.
  "scripts/match-promotion-new-test.ts",
  /* THE SLOT KEY THE CANCEL COLOUR IS BUILT ON. Keying on (field, weekday, time) orphans a slot
   * that moves; dropping time merges back-to-back matches, which is worse — measured, 5 drift
   * cases against 27 parallel ones. Times are CLUSTERED, and this pins both shapes. */
  "scripts/slot-cluster-test.ts",
  "scripts/promo-tags-test.ts",
  /* A PROMO CODE BELONGS TO A PUSH. It always did in the table; the draft model held one per CHANNEL
   * and fanned it onto every row on save, so a Thursday code and a Saturday blank came back as two
   * Thursday codes. Pure functions, invisible in the DOM — and the last block runs the real rows
   * through a load-and-save with no edits, read-only, which is the only place the old fan-out and
   * the new per-row write could ever disagree. */
  "scripts/promo-push-code-test.ts",
  "scripts/funnel-month-test.ts",
  "scripts/behavior-daily-test.ts",
  "scripts/behavior-export-test.ts",
  /* THE CANCEL WINDOW FOLLOWS THE WEEK ON SCREEN, not today — a chip beside a cancellation has to
   * mean "before the week you are looking at" or it reads as a contradiction. Also pins what the
   * removed cancel section was not allowed to take with it: the four-colour scale and
   * getCancelPatterns' own default anchor. */
  "scripts/cancel-window-test.ts",
  // MATCH MANAGERS. Not here for the arithmetic — here for the NAME and the DEAD CONTROL. "City
  // manager" means three unrelated things in this codebase (a Clubhouse login with confinement, a
  // 6-row directory table, and this 87-person roster), and a label using the API's word would read
  // as correct forever while being wrong now. The other half pins CAN_ADD/CAN_REMOVE to false: the
  // MatchDay API exposes neither endpoint, so enabling either button compiles fine and ships a
  // control that does nothing. Both failures are invisible on screen.
  "scripts/match-managers-test.ts",
  // ASSIGNING A MANAGER TO A MATCH — the one write the API offers on this, and it decides WHO GETS
  // PAID. In the fast set under the bar's exception: it changes what a match record says happened
  // and what Manager Pay pays. Pins the detach value proven on staging (null detaches; "" is a 400;
  // an omitted field changes nothing), that the diff is the body, that a null managerId cannot
  // paint the first manager into the select, and that the confirmation names a person rather than
  // an id. The $20/$30 figure is asserted AGAINST payAmount rather than restated — two paths
  // answering one money question is the shape that cost four months on PARMER.
  "scripts/manager-assign-test.ts",
  // PLAYER LOOKUP'S SEARCH. In the fast set for the reason the bug survived so long: its own
  // comment claimed ?email= was a universal fuzzy over email, NAME and phone "confirmed live", and
  // it never matched a name at all — Anderson King was unfindable by his first name for the life of
  // the feature because his email happens to hold his last. The suite's first block is the
  // assertion that would have caught it and never existed: a player whose NAME contains the term
  // and whose EMAIL does not. It also pins that a two-word query is two predicates, and that the
  // header prints the TOTAL rather than the page size.
  "scripts/player-lookup-search-test.ts",
  // PLAYER DATA ROOM. In the fast set for the total, not the layout: a Total column that covered a
  // different window than the columns beside it is the THIRD total in this app to disagree with
  // what is on screen, after the Expenses chip/column/footer and the Membership KPI. It also pins
  // the one thing the brief asked for that is NOT true — a row total equals the sum of its visible
  // cells only for the ADDITIVE measures; for Players it is a distinct count and is deliberately
  // smaller — and the heat ramp's contrast ceiling as a number rather than an opinion.
  "scripts/data-room-test.ts",
  // CHURN. In the fast set for the tile that did nothing: it was a <button> inside a <button>, the
  // parser unnested it silently, and "click to show only these" was dead copy on a dead control —
  // no error, no warning, and nothing on screen to say so. Also pins that the window really
  // defaults to this year (all time was 9,427 people, a third of everyone who ever registered) and
  // that the middle tier's LABEL is derived from the threshold, so the tile and the filter cannot
  // disagree. The number 10 is not pinned anywhere; the relationship is.
  "scripts/churn-test.ts",
  // THE NAV BADGES AND THE MOUNT GATE. Not arithmetic — waste. Four hooks each fetched for
  // themselves from four different trees, so a cold page load fired 4× awaiting-count, 2×
  // manager-pay/week and 2× partner-dashboards/actionable at ~7s each. None of it blocks anything
  // on screen, which is exactly why it survived: the cost is entirely server-side and invisible.
  // Also pins that SectionFrame's opt-out DEFAULTS to the old behaviour, so freeing one section
  // cannot silently free the five that genuinely read g.data.
  "scripts/shared-badge-fetch-test.ts",
  // SOCCER CENTRAL'S TWO PITCHES. In the fast set because it guards a MONEY separation: the
  // doubling lives in the RATE ($180 on fin_venues 53), the charged unit count stays 1, and the
  // match count is 2 for denominators only. Double the rate and the units and a tournament bills
  // $360. The suite asserts no cost path can see matchUnits, and that the capacity constant is
  // behaviourally identical to the `> 22` it replaced across the whole integer range.
  "scripts/socc-two-pitch-test.ts",
  "scripts/members-by-city-test.ts",
  "scripts/lapsed-removal-test.ts",
  "scripts/manager-pay-added-test.ts",
  "scripts/month-and-copy-test.ts",
  "scripts/week-buckets-test.ts",
  "scripts/crm-auto-close-test.ts",
];
const ALL_E2E = readdirSync("scripts/e2e").filter((f) => /^verify-.*\.mjs$/.test(f)).sort().map((f) => `scripts/e2e/${f}`);
// --e2e runs EVERY browser suite. Nothing is excluded, because nothing is mandatory.
const suites = !E2E ? NODE_SUITES : ALL_E2E;
// e2e: 240s per suite — verify-year runs a full-year reconciliation and legitimately needs
// ~2-3 min; a shorter cap timed it out even though it passes.
/* THE CAP SCALES WITH THE POOL, because it measures WALL CLOCK and a pooled suite spends part of
 * that queueing behind its neighbours rather than working. 240s was set for a suite running alone;
 * applying it unchanged under contention is what turned three healthy suites red at concurrency 4.
 * The cap still does its job — catching a suite that has HUNG — it just stops calling contention a
 * hang. */
const BASE_TIMEOUT_MS = E2E ? 240_000 : 180_000;
let TIMEOUT_MS = () => BASE_TIMEOUT_MS;

function run(suite) {
  return new Promise((resolve) => {
    const isTs = suite.endsWith(".ts");
    const cmd = isTs ? "npx" : "node";
    const args = isTs ? ["tsx", suite] : [suite];
    // MDAPI_GATE_STORE=off: a guard never takes a slot in the production MatchDay gate (mdapiGate.ts).
    // Guards mock fetch; the gate's own suite injects a fake slot store.
    const env = { ...process.env, MDAPI_GATE_STORE: "off", ...(isTs ? { NODE_OPTIONS: "--conditions=react-server" } : {}) };
    const child = spawn(cmd, args, { env });
    let out = "";
    const grab = (b) => { out += b.toString(); };
    child.stdout.on("data", grab); child.stderr.on("data", grab);
    /* THE CAP COUNTS AWAKE TIME ONLY (2026-11-02). Ten back-to-back runs on a laptop that slept
     * overnight failed suites that take a second ("TIMED OUT after 180s" at 675 to 1,056 s): the
     * wall clock ran on while nothing did. A one-second heartbeat finds those gaps (any gap over 30 s
     * means this runner itself was not running) and leaves them out; a suite that truly hangs is
     * still killed after 180 s awake. */
    const started = Date.now();
    let lastTick = started, asleep = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      if (now - lastTick > 30_000) asleep += now - lastTick - 1000;
      lastTick = now;
      if (now - started - asleep > TIMEOUT_MS()) {
        clearInterval(timer);
        child.kill("SIGKILL");
        resolve({ suite, ok: false, why: `TIMED OUT after ${TIMEOUT_MS() / 1000}s awake${asleep ? ` (${Math.round(asleep / 1000)}s asleep not counted)` : ""}`, out });
      }
    }, 1000);
    child.on("close", (code) => {
      clearInterval(timer);
      // last "(N) passed, (M) failed" anywhere in the output (also matches "Assertions: N passed, M failed")
      const matches = [...out.matchAll(/(\d+)\s+passed,\s+(\d+)\s+failed/g)];
      const last = matches[matches.length - 1];
      // exit 3 is the harness guard's NETWORK signal (retried 3×, gave up / died mid-run) — name it
      // so the summary line itself separates a network death from an assertion failure ("N failed").
      if (code === 3) return resolve({ suite, ok: false, why: "NETWORK — retried 3×, gave up (not an assertion failure; see output)", out });
      if (code !== 0) return resolve({ suite, ok: false, why: `exited ${code}`, out });
      if (!last) return resolve({ suite, ok: false, why: "ZERO ASSERTIONS — no 'N passed, M failed' summary (rotted mock / early return?)", out });
      const passed = Number(last[1]), failed = Number(last[2]);
      if (passed === 0) return resolve({ suite, ok: false, why: "ZERO ASSERTIONS — 0 passed (suite ran no checks)", out });
      if (failed > 0) return resolve({ suite, ok: false, why: `${failed} failed`, out });
      resolve({ suite, ok: true, passed, out });
    });
  });
}

// ── e2e: make sure a dev server is up (start one if not, tear it down after) ──
const ping = () => new Promise((res) => { const req = http.get("http://localhost:3000", () => { req.destroy(); res(true); }); req.on("error", () => res(false)); req.setTimeout(1500, () => { req.destroy(); res(false); }); });
let devProc = null;
if (E2E && !(await ping())) {
  console.log("↻ no dev server on :3000 — starting `npm run dev` …");
  devProc = spawn("npm", ["run", "dev"], { detached: true, stdio: "ignore" });
  const start = Date.now();
  while (Date.now() - start < 90_000) { if (await ping()) break; await new Promise((r) => setTimeout(r, 2000)); }
  if (!(await ping())) { console.log("✗ dev server did not come up in 90s"); if (devProc) try { process.kill(-devProc.pid, "SIGKILL"); } catch {} process.exit(1); }
  console.log("✓ dev up");
}

// ── WARM THE DEV SERVER BEFORE ANY SUITE (Phase 22, landed 29e) ──────────────
// `next dev` COMPILES ROUTES ON DEMAND, and the first suite to touch an uncompiled route pays
// for it inside its own waitForSelector/waitForFunction budget (10-30s). That is why timeout
// failures land on DIFFERENT suites from run to run and all pass when run alone — contention
// with the compiler, not a defect in what they assert.
//
// Paying the compile ONCE, sequentially, before any suite starts removes that. Measured on
// phase22-gate: 429s → 259s sequential.
//
// This is the dev-server half of the problem. The bigger lever (`next build && next start`) is
// deliberately NOT here: it is unmeasured and it strips the CRM realtime test seam that
// verify-crm-characterize depends on.
//
// Cherry-picked from phase22-gate 5eb553e — THIS BLOCK ONLY. The one-auth-event-per-run change
// and the concurrency switch in that commit did NOT come with it and remain unsoaked there.
if (E2E) {
  const WARM = [
    "/home", "/match-ops", "/match-ops/gameday", "/match-ops/change-log", "/match-ops/field-ops",
    "/match-ops/master-schedule", "/match-ops/partner-dashboards", "/match-ops/reviews",
    "/match-ops/slate-review", "/match-ops/promos", "/match-ops/player-lookup",
    "/match-ops/player-chats", "/match-ops/manager-pay/history",
    "/city/manager-pay", "/city/reviews", "/city/gameday",
    "/match-ops/match-panel/17494", "/match-ops/matches/2470", "/match-ops/matches/501/roster",
    "/matchops/checkin/2470",
  ];
  const t0 = Date.now();
  process.stdout.write(`↻ warming ${WARM.length} routes (next dev compiles on demand) `);
  for (const r of WARM) {
    try {
      const res = await fetch(`http://localhost:3000${r}`, { redirect: "manual" });
      await res.arrayBuffer().catch(() => {});
      process.stdout.write(".");
    } catch { process.stdout.write("x"); }
  }
  console.log(` done in ${Math.round((Date.now() - t0) / 1000)}s`);
}

// Wall-clock for the run, so every gate reports its own duration and a regression in the gate
// itself is visible rather than felt.
const RUN_T0 = Date.now();

/* EVERY SUITE REPORTS ITS OWN WALL CLOCK. The run total was the only number printed, so "the e2e
 * lane takes 19 minutes" could be answered but "which suites" could not — and the answer to that
 * is what decides whether the fix is parallelism, a timeout, or deleting something. The slowest
 * are listed again at the bottom so the tail is visible without re-reading 39 lines.
 *
 * ── THE E2E LANE RUNS IN A WORKER POOL ───────────────────────────────────────────────────────
 *
 * It was a serial for-await loop: 39 suites, 1,201s, each one launching its own Chromium and
 * logging in again. WHY IT HAD TO BE SERIAL WAS CROSS-SUITE INTERFERENCE — two suites writing the
 * same production rows race, and the loser reports a failure that has nothing to do with its own
 * subject. That reason is gone: the suites that write are quarantined and carry in-file refusals,
 * so what is left is a set of READERS against one shared dev server, and readers do not collide.
 *
 * TWO, NOT FOUR — AND FOUR WAS MEASURED, NOT GUESSED. The ceiling is not this machine, it is the
 * single `next dev` process every suite shares: dev compiles routes ON DEMAND, so four browsers
 * asking for different routes at once queue behind one compiler. At 4 the run did not just get
 * slower, it went RED — verify-matchpanel (138s serial), verify-pace-grain (129s) and
 * verify-period-anchor (144s) all blew the 240s cap, and two more suites failed outright. Five
 * failures the serial lane does not have.
 *
 * At 2 the contention is bounded and the slow suites stay inside their cap. If this needs to go
 * higher, the fix is NOT a bigger number — it is running the suites against `next build && next
 * start` instead of `next dev`, which removes on-demand compilation altogether. That is the real
 * ceiling and it is worth doing; it is not this change. Override with E2E_CONCURRENCY.
 *
 * THE NODE SET STAYS SERIAL. It is 28 suites and, with the production build now moved off this
 * path, ~29s in total — there is nothing to win, and several of those suites read and restore
 * shared files (tsconfig.json among them), which is exactly the interference this pool assumes
 * has been removed.
 */
const E2E_CONCURRENCY = Math.max(1, Number(process.env.E2E_CONCURRENCY ?? 2));
const POOL = E2E ? E2E_CONCURRENCY : 1;
TIMEOUT_MS = () => BASE_TIMEOUT_MS * POOL;

const results = [];
if (POOL === 1) {
  for (const s of suites) {
    process.stdout.write(`▶ ${s} … `);
    const t0 = Date.now();
    const r = await run(s);
    r.ms = Date.now() - t0;
    results.push(r);
    console.log((r.ok ? `ok (${r.passed} assertions)` : `FAIL — ${r.why}`) + ` · ${(r.ms / 1000).toFixed(1)}s`);
  }
} else {
  console.log(`▶ ${suites.length} suites, ${POOL} at a time\n`);
  /* ONE LINE PER SUITE, PRINTED ON COMPLETION — never a "▶ starting" line. Four workers
   * interleaving their starts and finishes on one stdout produces output that cannot be read,
   * and a half-written line is how a passing suite comes to look like a failing one. */
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= suites.length) return;
      const s = suites[i];
      const t0 = Date.now();
      const r = await run(s);
      r.ms = Date.now() - t0;
      results.push(r);
      console.log(
        `${r.ok ? "✓" : "✗"} ${s} … ` +
        (r.ok ? `ok (${r.passed} assertions)` : `FAIL — ${r.why}`) +
        ` · ${(r.ms / 1000).toFixed(1)}s`,
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(POOL, suites.length) }, () => worker()));
  // Completion order is ragged; the report reads better in the order the suites are listed.
  results.sort((a, b) => suites.indexOf(a.suite) - suites.indexOf(b.suite));
}
if (devProc) { try { process.kill(-devProc.pid, "SIGKILL"); } catch {} }

const failed = results.filter((r) => !r.ok);
console.log(`\n${"=".repeat(60)}\n${results.length} suites · ${results.length - failed.length} ok · ${failed.length} FAILED · ${Math.round((Date.now() - RUN_T0) / 1000)}s`);
{
  const slow = [...results].sort((a, b) => (b.ms ?? 0) - (a.ms ?? 0)).slice(0, 8);
  const total = results.reduce((a, r) => a + (r.ms ?? 0), 0) || 1;
  const top = slow.reduce((a, r) => a + (r.ms ?? 0), 0);
  const wall = Date.now() - RUN_T0;
  console.log(
    `\nslowest ${slow.length} — ${Math.round((top / total) * 100)}% of ${Math.round(total / 1000)}s of suite time` +
    (POOL > 1 ? `, run in ${Math.round(wall / 1000)}s wall clock across ${POOL} workers` : "") + ":");
  for (const r of slow) console.log(`    ${((r.ms ?? 0) / 1000).toFixed(1).padStart(6)}s  ${r.suite}`);
}
for (const f of failed) {
  console.log(`\n✗ ${f.suite} — ${f.why}`);
  console.log(f.out.split("\n").slice(-12).map((l) => "    " + l).join("\n"));
}

process.exit(failed.length ? 1 : 0);
