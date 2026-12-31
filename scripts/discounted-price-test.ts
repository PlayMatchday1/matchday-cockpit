/* THE DISCOUNTED MATCH PRICE (src/lib/matchDiscount.ts; Ryan, 2026-12-31). What this guards is what a player is
 * CHARGED: a save of something else must never name a price, a match with a discount must never be sent
 * registrationPrice, a copy must start at the normal price with no discount, and an API without discounts must
 * get exactly the bodies it gets today. The match shapes are the contract's own examples (14301: $10.00 normal,
 * $7.00 discounted). Runtime assertions on what the functions return; nothing here reads the network. */
import { DISCOUNTED_PRICE_KEY, NORMAL_PRICE_KEY, NORMAL_PRICE_SELECT, checkDiscountWrites, copyPrice, discountBefore, discountError, discountNotLanded,
  discountOn, discountPricesFromLog, discountReadKeys, guestSpotPrice, hasDiscountSupport, paidAKnownPrice, priceView, priceWire, usualPrice, usualPriceCents } from "../src/lib/matchDiscount";
import { computeWeeklyPayments, fallbackRateCents, type PartnerRegRow } from "../src/lib/partnerStats";
import { appCancelFigures, cancelCreditCents, planCreditRun } from "../src/lib/creditsModel";
import { bookedSpots, bookingMoneyRows, pricePerSpotCents } from "../src/lib/disputesModel";
import { readDiscountPrices } from "../src/lib/matchDiscountServer";
import { buttonMatchNote, costCeiling, matchInfo, normalPriceOf, setPriceProblem } from "../src/lib/offersModel";
import { classifyMatchSpots } from "../src/lib/gamedaySpots";
import { guestsShareCents } from "../src/lib/slateFree";
import { listPriceCents, redemptionStats } from "../src/lib/promoRedemptions";
import { priceRange } from "../src/lib/publicSite";
import { buildCopyBody, COPY_FIELDS } from "../src/lib/copyMatch";
import { EDITABLE_KEYS, diffKeys, pick } from "../src/lib/matchEditModel";
import { trimMatch } from "../src/lib/gamedayApiShape";
import { appliedOnServer, changesFromBody } from "../src/lib/changeLogModel";

let pass = 0; const fails: string[] = [];
const is = (m: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`  ✓ ${m}`); }
  else { fails.push(m); console.log(`  ✗ ${m} got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); }
};

const base = { id: 14301, name: "Onion Creek", description: "d", type: "REGULAR", startDate: "2027-01-05T19:00:00.000Z", endDate: "2027-01-05T20:30:00.000Z",
  fieldId: 7, maxPlayerCount: 18, isFreeMember: true, additionalSpotPrice: null, guestCount: 10, minPlayerCount: 10, teams: [{}, {}] };
const OLD = { ...base, registrationPrice: 1000 };                       // an API without discounts: no key at all
const OFF = { ...base, registrationPrice: 1000, normalPrice: null };    // discounts supported, none on
const ON = { ...base, registrationPrice: 700, normalPrice: 1000 };      // $7.00, normally $10.00

console.log("reading a match");
is("an API without the key has no discounts", [hasDiscountSupport(OLD), discountOn(OLD)], [false, false]);
is("a null normal price: supported, none on", [hasDiscountSupport(OFF), discountOn(OFF)], [true, false]);
is("a number: a discount is on", [hasDiscountSupport(ON), discountOn(ON)], [true, true]);
is("the boxes of a discounted match: Price is the normal price", priceView(ON), { registrationPrice: 1000, discountedPrice: 700 });
is("the boxes with no discount", priceView(OFF), { registrationPrice: 1000, discountedPrice: null });
is("the boxes on an API without discounts", priceView(OLD), { registrationPrice: 1000, discountedPrice: null });

console.log("the message beside the box");
is("empty is no discount, never wrong", [discountError(1000, null), discountError(1000, ""), discountError(1000, undefined)], [null, null, null]);
is("between $0 and the price is fine", discountError(1000, 700), null);
is("$0 is refused", discountError(1000, 0), "Must be more than $0.");
is("below $0 is refused", discountError(1000, -100), "Must be more than $0.");
is("the price itself is refused", discountError(1000, 1000), "Must be lower than the price ($10.00).");
is("above the price is refused", discountError(1000, 1200), "Must be lower than the price ($10.00).");
is("no price to be below", discountError("", 700), "Set the price first.");
is("one cent under the price is fine", discountError(1000, 999), null);

console.log("the body");
const other = { name: "New name", minPlayerCount: 12 };
is("a save of something else is returned as it is (no discount)", priceWire(other, false) === other, true);
is("a save of something else is returned as it is (discount on)", priceWire(other, true) === other, true);
is("…and names no price", Object.keys(priceWire(other, true)).some((k) => /price/i.test(k)), false);
is("no discount, Price changed: as today", priceWire({ registrationPrice: 1200 }, false), { registrationPrice: 1200 });
is("no discount, discount typed", priceWire({ discountedPrice: 700 }, false), { discountedPrice: 700 });
is("no discount, both typed", priceWire({ registrationPrice: 1200, discountedPrice: 700 }, false), { discountedPrice: 700, normalPrice: 1200 });
is("no discount, an emptied box sends nothing", priceWire({ discountedPrice: null, name: "x" }, false), { name: "x" });
is("discount on, Price changed: normalPrice, never registrationPrice", priceWire({ registrationPrice: 1200 }, true), { normalPrice: 1200 });
is("discount on, discount changed", priceWire({ discountedPrice: 800 }, true), { discountedPrice: 800 });
is("discount on, both changed", priceWire({ registrationPrice: 1200, discountedPrice: 800 }, true), { discountedPrice: 800, normalPrice: 1200 });
is("discount on, cleared", priceWire({ discountedPrice: null }, true), { discountedPrice: null });
is("discount on, cleared with a new price", priceWire({ discountedPrice: "", registrationPrice: 1200 }, true), { discountedPrice: null, normalPrice: 1200 });
is("other keys ride along untouched", priceWire({ name: "x", discountedPrice: 800 }, true), { name: "x", discountedPrice: 800 });
{
  // POSITIVE CONTROL for the "never registrationPrice" claims: the same check finds it where it must be.
  const cases: Record<string, unknown>[] = [{ registrationPrice: 1200 }, { discountedPrice: 800 }, { registrationPrice: 1200, discountedPrice: 800 },
    { discountedPrice: null }, { discountedPrice: null, registrationPrice: 1200 }];
  is("a match with a discount is never sent registrationPrice", cases.map((c) => "registrationPrice" in priceWire(c, true)), [false, false, false, false, false]);
  is("…and the check sees it on a match without one", "registrationPrice" in priceWire({ registrationPrice: 1200 }, false), true);
}

console.log("the editors' diff, end to end");
{
  // What both editors do: boxes from priceView, the shared diff, then priceWire.
  const keys = [...EDITABLE_KEYS, DISCOUNTED_PRICE_KEY];
  const boxes = (m: Record<string, unknown>) => ({ ...m, ...priceView(m) });
  const body = (m: Record<string, unknown>, edit: Record<string, unknown>) => {
    const loaded = boxes(m), state = { ...loaded, ...edit };
    return priceWire(pick(state, diffKeys(keys, loaded, state)), discountOn(m));
  };
  is("a discounted match opens with nothing staged", body(ON, {}), {});
  is("changing its name sends the name only", body(ON, { name: "Renamed" }), { name: "Renamed" });
  is("changing its minimum sends the minimum only", body(ON, { minPlayerCount: 12 }), { minPlayerCount: 12 });
  is("Clear sends the clear only", body(ON, { discountedPrice: null }), { discountedPrice: null });
  is("a new discounted price", body(ON, { discountedPrice: 800 }), { discountedPrice: 800 });
  is("a new normal price", body(ON, { registrationPrice: 1200 }), { normalPrice: 1200 });
  is("setting one on a match with none", body(OFF, { discountedPrice: 700 }), { discountedPrice: 700 });
  is("a half-typed price is not a change", body(ON, { registrationPrice: "" }), {});
  is("an API without discounts: a price edit is today's body", body(OLD, { registrationPrice: 1200 }), { registrationPrice: 1200 });
  is("an API without discounts: a name edit is today's body", body(OLD, { name: "Renamed" }), { name: "Renamed" });
}

console.log("the route's check, before anything is sent");
const refused = (b: Record<string, unknown>, m: Record<string, unknown>) => { const r = checkDiscountWrites(b, m); return r ? [r.status, r.field] : null; };
is("a body with no price passes on every kind of match", [refused({ name: "x" }, OLD), refused({ name: "x" }, OFF), refused({ name: "x" }, ON)], [null, null, null]);
is("a price change with no discount passes, as today", [refused({ registrationPrice: 1200 }, OLD), refused({ registrationPrice: 1200 }, OFF)], [null, null]);
is("a different registrationPrice alone on a discounted match is refused", refused({ registrationPrice: 1200 }, ON), [400, "registrationPrice"]);
is("the same registrationPrice on a discounted match passes", refused({ registrationPrice: 700 }, ON), null);
is("a discount on an API without discounts is refused, nothing sent", refused({ discountedPrice: 700 }, OLD), [409, "discountedPrice"]);
is("a normal price on an API without discounts is refused", refused({ normalPrice: 1200 }, OLD), [409, "normalPrice"]);
is("setting a discount passes", refused({ discountedPrice: 700 }, OFF), null);
is("$0 is refused", refused({ discountedPrice: 0 }, OFF), [400, "discountedPrice"]);
is("the price itself is refused", refused({ discountedPrice: 1000 }, OFF), [400, "discountedPrice"]);
is("judged against the normal price sent with it", [refused({ discountedPrice: 1100, normalPrice: 1200 }, OFF), refused({ discountedPrice: 1200, normalPrice: 1200 }, OFF)], [null, [400, "discountedPrice"]]);
is("judged against the stored normal price on a discounted match", [refused({ discountedPrice: 900 }, ON), refused({ discountedPrice: 1000 }, ON)], [null, [400, "discountedPrice"]]);
is("not a whole number is refused", [refused({ discountedPrice: 7.5 }, OFF), refused({ discountedPrice: "700" }, OFF)], [[400, "discountedPrice"], [400, "discountedPrice"]]);
is("clearing passes", refused({ discountedPrice: null }, ON), null);
is("clearing with a new price passes", refused({ discountedPrice: null, normalPrice: 1200 }, ON), null);
is("a normal price alone with no discount is refused", refused({ normalPrice: 1200 }, OFF), [400, "normalPrice"]);
is("a normal price at or under the discounted one is refused", [refused({ normalPrice: 700 }, ON), refused({ normalPrice: 701 }, ON)], [[400, "normalPrice"], null]);
is("registrationPrice beside a discount key is refused", refused({ registrationPrice: 1200, discountedPrice: 700 }, OFF), [400, "registrationPrice"]);

console.log("did it land, and what the log says");
is("a set discount that reads back", discountNotLanded({ discountedPrice: 700 }, ON), []);
is("a set discount that did not take", discountNotLanded({ discountedPrice: 700 }, OFF), ["discountedPrice"]);
is("a set discount that reads back at another price", discountNotLanded({ discountedPrice: 800 }, ON), ["discountedPrice"]);
is("a clear that reads back", discountNotLanded({ discountedPrice: null }, OFF), []);
is("a clear that did not take", discountNotLanded({ discountedPrice: null }, ON), ["discountedPrice"]);
is("a new normal price that reads back", discountNotLanded({ normalPrice: 1000 }, ON), []);
is("a new normal price that did not take", discountNotLanded({ normalPrice: 1200 }, ON), ["normalPrice"]);
is("a clear with a new price: the price becomes it", discountNotLanded({ discountedPrice: null, normalPrice: 1200 }, { ...OFF, registrationPrice: 1200 }), []);
is("the read-back keys include both prices when a discount key was sent", discountReadKeys(["name", "discountedPrice"]), ["name", "discountedPrice", "registrationPrice", "normalPrice"]);
is("…and are the keys themselves otherwise", discountReadKeys(["name", "registrationPrice"]), ["name", "registrationPrice"]);
is("the flat key diff alone would call a landed discount not applied", appliedOnServer(OFF, ON, ["discountedPrice"]), false);
is("with the read-back keys it is applied", appliedOnServer(OFF, ON, discountReadKeys(["discountedPrice"])), true);
is("the log row for a new discount: none to $7.00", changesFromBody(discountBefore(OFF), { discountedPrice: 700 }, (k) => k),
  [{ key: "discountedPrice", field: "discountedPrice", before: null, after: 700 }]);
is("the log row for a clear: $7.00 to none", changesFromBody(discountBefore(ON), { discountedPrice: null }, (k) => k),
  [{ key: "discountedPrice", field: "discountedPrice", before: 700, after: null }]);
is("the log row for a new normal price: $10.00 to $12.00", changesFromBody(discountBefore(ON), { normalPrice: 1200 }, (k) => k),
  [{ key: "normalPrice", field: "normalPrice", before: 1000, after: 1200 }]);

console.log("copies");
is("a copy of a discounted match starts at the normal price", buildCopyBody(ON).registrationPrice, 1000);
is("…and carries no discount key", [DISCOUNTED_PRICE_KEY in buildCopyBody(ON), NORMAL_PRICE_KEY in buildCopyBody(ON)], [false, false]);
is("a copy to another date too", buildCopyBody(ON, { iso: "2027-01-12", hhmm: "20:00" }).registrationPrice, 1000);
{
  const src = { ...ON, cityName: "Austin", autoCanceled: true, autoCanceledMinutes: 75 }, c = buildCopyBody(src, { iso: "2027-01-12" });
  is("BOTH COPY RULES ON ONE COPY: a discounted US match on 75 minutes copies to 60 minutes, the normal price and no discount",
    [c.autoCanceledMinutes, c.registrationPrice, DISCOUNTED_PRICE_KEY in c, NORMAL_PRICE_KEY in c], [60, 1000, false, false]);
}
is("a copy with no discount keeps its price", [buildCopyBody(OFF).registrationPrice, buildCopyBody(OLD).registrationPrice], [1000, 1000]);
is("neither discount key can be copied or created", [COPY_FIELDS.includes(DISCOUNTED_PRICE_KEY), COPY_FIELDS.includes(NORMAL_PRICE_KEY),
  (EDITABLE_KEYS as readonly string[]).includes(DISCOUNTED_PRICE_KEY), (EDITABLE_KEYS as readonly string[]).includes(NORMAL_PRICE_KEY)], [false, false, false, false]);
is("copyPrice", [copyPrice(ON), copyPrice(OFF), copyPrice(OLD)], [1000, 1000, 1000]);

console.log("the Gameday row");
{
  const row = (m: Record<string, unknown>) => trimMatch(m as Parameters<typeof trimMatch>[0]) as Record<string, unknown>;
  is("a discounted row carries both prices", [row(ON).registrationPrice, row(ON).normalPrice], [700, 1000]);
  is("a row with no discount carries a null normal price", [row(OFF).registrationPrice, row(OFF).normalPrice], [1000, null]);
  is("a row from an API without discounts has no such key", "normalPrice" in row(OLD), false);
  is("only the discounted row draws the crossed-out price", [discountOn(row(ON)), discountOn(row(OFF)), discountOn(row(OLD))], [true, false, false]);
}

console.log("what a guest spot costs");
is("no guest price: the match price", guestSpotPrice(OFF), 1000);
is("no guest price, discount on: the discounted price", guestSpotPrice(ON), 700);
is("a guest price the same as the normal price, discount on: the discounted price", guestSpotPrice({ ...ON, additionalSpotPrice: 1000 }), 700);
is("a guest price of its own, discount on: left as it is", guestSpotPrice({ ...ON, additionalSpotPrice: 500 }), 500);
is("a guest price with no discount: left as it is", guestSpotPrice({ ...OFF, additionalSpotPrice: 1000 }), 1000);
is("a guest price equal to the DISCOUNTED price: left as it is", guestSpotPrice({ ...ON, additionalSpotPrice: 700 }), 700);

/* ── THE REST OF THE CLUBHOUSE (Ryan, 2026-12-31): the usual price where a page means the usual price, what was
 * paid where it means money. Every block proves the no-discount case is exactly what it was. ── */

console.log("the usual price");
is("normal price while a discount is on", [usualPriceCents(800, 1200), usualPrice(ON)], [1200, 1000]);
is("the price itself with none, or on an API without discounts", [usualPriceCents(800, null), usualPriceCents(800, undefined), usualPrice(OFF), usualPrice(OLD)], [800, 800, 1000, 1000]);
is("no price at all stays no price", [usualPriceCents(null, null), usualPriceCents(undefined, undefined), usualPriceCents("", null)], [null, null, null]);
is("a free match stays free", usualPriceCents(0, null), 0);
is("the mirror's select reads the normal price out of the stored API row", NORMAL_PRICE_SELECT, "normal_price:raw->normalPrice");

console.log("partner payouts: the fallback member rate");
{
  // The formula as it was before this change, verbatim.
  const old = (registration_price: unknown) => { const c = Math.round(Number(registration_price)); return Number.isFinite(c) && c > 0 ? c : null; };
  const prices: unknown[] = [];
  for (let p = -200; p <= 6000; p += 37) prices.push(p);
  prices.push(0, 1, 800, 899.5, "1200", null, undefined, "abc", 3900.4);
  is("with no normal price the rate is the old formula, to the cent, for every price tried",
    prices.filter((p) => fallbackRateCents({ registration_price: p, normal_price: null }) !== old(p) || fallbackRateCents({ registration_price: p }) !== old(p)).length, 0);
  is("…and the check is not vacuous: most of those prices give a rate", prices.filter((p) => old(p) !== null).length > 150, true);
  is("a discounted next match gives the NORMAL price", fallbackRateCents({ registration_price: 800, normal_price: 1200 }), 1200);
  is("CONTROL: the discounted price is what the old formula would have paid on", old(800), 800);

  // The whole payment, through the period engine, for a period with member spots and no drop-ins.
  const reg = (over: Partial<PartnerRegRow>): PartnerRegRow => ({
    user_id: "u1", email: "a@b.com", field: "Hattrick", match_start: "2026-09-10T19:00:00Z", match_canceled: false, player_canceled_at: null,
    payment_type: "MEMBER", promocode: null, match_price_paid: 0, user_type: "PLAYER", match_api_id: 1, ...over,
  });
  const CFG = { revenueSharePct: 50, paymentStartDate: "2026-09-01", paymentDayOfWeek: 0, paymentCadence: "monthly" as const,
    revenueModel: "flat_percentage" as const, revenueModelNext: "flat_percentage_with_members" as const, revenueModelFrom: "2026-09-01" };
  const members = [reg({ user_id: "m1" }), reg({ user_id: "m2", match_api_id: 2 }), reg({ user_id: "m3", match_api_id: 3 })];
  const period = (rate: number | null) => computeWeeklyPayments(members, [], { ...CFG, memberSpotRateCents: rate }, [], new Date("2026-09-30T12:00:00Z"))
    .weeklyPayments.find((w) => w.weekStartDate === "2026-09-01")!;
  const usual = period(fallbackRateCents({ registration_price: 1200, normal_price: null }));
  const discounted = period(fallbackRateCents({ registration_price: 800, normal_price: 1200 }));
  is("a discounted next match: the member rate is the normal $12.00", [discounted.memberRateCents, discounted.memberRateSource], [1200, { kind: "current" }]);
  is("…3 member spots are worth $36.00, not $24.00", discounted.memberRevenue, 36);
  is("…and the whole period is identical to the one with no discount", JSON.stringify(discounted), JSON.stringify(usual));
  is("CONTROL: paid on the discounted price it would have differed", JSON.stringify(period(800)) === JSON.stringify(usual), false);
  is("no discount: the period is identical to the old formula's", JSON.stringify(usual), JSON.stringify(period(old(1200))));
}

console.log("cancel a match: what those players really paid");
{
  const rows = [
    { id: 1, userId: 11, paidStatus: "PAID", amount: 1200, totalAmount: 1299, creditAmount: 0 },      // paid before the discount
    { id: 2, userId: 12, paidStatus: "PAID", amount: 800, totalAmount: 866, creditAmount: 0 },        // paid the discounted price
    { id: 3, userId: 13, paidStatus: "PAID", amount: 800, totalAmount: 0, creditAmount: 800 },        // paid it all with credit
    { id: 4, userId: 14, paidStatus: "FREE", amount: 0, totalAmount: 0, creditAmount: 0 },            // a member
    { id: 5, userId: 15, paidStatus: "WAITING", amount: 800, totalAmount: 866, creditAmount: 0 },     // never settled
    { id: 6, userId: 16, paidStatus: "PAID", amount: 800, totalAmount: 866, isCancelled: true },      // already left
    { id: 7, userId: 17, paidStatus: "FREE", amount: 0, totalAmount: 0, isFakePlayer: true },         // a fake
  ];
  is("the sum of what the booked players paid: $12.99 + $8.66 + $8.00 credit", cancelCreditCents(rows), 1299 + 866 + 800);
  is("CONTROL: players x today's price would have said something else", 5 * 800 === cancelCreditCents(rows), false);
  is("it is the same sum Credit everyone pays those players", planCreditRun(rows.filter((r) => r.paidStatus !== "WAITING")).totalCents, cancelCreditCents(rows));
  is("nobody booked: $0", cancelCreditCents([]), 0);
  is("only members: $0", cancelCreditCents([rows[3]]), 0);
  is("a PAID row with no amount: not known, so no dollar figure", cancelCreditCents([rows[0], { id: 9, userId: 19, paidStatus: "PAID" }]), null);
}

console.log("cancel a match, on the staff app people have on their phones (ba2362f)");
{
  // The live app's own sentence, copied from src/ui/CancelMatch.tsx at ba2362f. It cannot leave an amount out.
  const usdApp = (c: number) => `${(c / 100).toFixed(2)}`;
  const line = (p: { count: number | string; perPlayerCents: number; totalCents: number }) => p.count === 0 ? "No players are signed up, so nobody is texted or credited."
    : `Cancelling texts all ${p.count} player${p.count === 1 ? "" : "s"} on this match and credits each account ${usdApp(p.perPlayerCents)} (${usdApp(p.totalCents)} in all).`;
  const paid = (userId: number, totalAmount: number | undefined, x: object = {}) => ({ id: userId, userId, paidStatus: "PAID", amount: 800, totalAmount, creditAmount: 0, ...x });
  is("CONTROL: an empty total made the app print 0.00", line({ count: 2, perPlayerCents: 800, totalCents: null as never }), "Cancelling texts all 2 players on this match and credits each account 8.00 (0.00 in all).");
  is("everyone paid the same: plain numbers, exact", line(appCancelFigures([paid(1, 866), paid(2, 866)])), "Cancelling texts all 2 players on this match and credits each account 8.66 (17.32 in all).");
  is("one player", line(appCancelFigures([paid(1, 866)])), "Cancelling texts all 1 player on this match and credits each account 8.66 (8.66 in all).");
  is("different amounts: the exact total, and the average is called one", line(appCancelFigures([paid(1, 1299), paid(2, 866), { id: 3, userId: 3, paidStatus: "FREE", amount: 0, totalAmount: 0 }])),
    "Cancelling texts all 3 (credits vary, average shown) players on this match and credits each account 7.22 (21.65 in all).");
  is("an amount that could not be read: a minimum, said as one, never 0.00", line(appCancelFigures([paid(1, 866), paid(2, undefined)])),
    "Cancelling texts all 2 (some amounts unknown, total is a minimum) players on this match and credits each account 8.33 (16.66 in all).");
  is("two spots on one account are not called the same each", typeof appCancelFigures([paid(1, 866), { ...paid(1, 866), id: 9 }]).count, "string");
  is("Ryan's sentence, 14 players and 141.40", line({ ...appCancelFigures([...Array(13)].map((_, i) => paid(i + 1, 1000)).concat([paid(14, 1140)])) }),
    "Cancelling texts all 14 (credits vary, average shown) players on this match and credits each account 10.10 (141.40 in all).");
  is("14 players all credited the same: the plain sentence", line(appCancelFigures([...Array(14)].map((_, i) => paid(i + 1, 1010)))),
    "Cancelling texts all 14 players on this match and credits each account 10.10 (141.40 in all).");
  is("nobody signed up", line(appCancelFigures([])), "No players are signed up, so nobody is texted or credited.");
  const mixed = [paid(1, 1299), paid(2, 866)];
  is("the app's total is the web's total whenever the web has one", [appCancelFigures(mixed).totalCents, appCancelFigures(mixed).resultCount], [cancelCreditCents(mixed), 2]);
}

console.log("disputes: what a booking's money says");
{
  const t = (s: number) => new Date(Date.parse("2026-12-20T20:00:00Z") + s * 1000).toISOString();
  const row = (user_type: string, sec: number, x: object = {}) => ({ user_type, match_api_id: 5, user_id: 9, paid_status: "PAID", created_at: t(sec), ...x });
  const host = row("PLAYER", 0);
  is("a host alone: 1 spot", bookedSpots(host, [host]), 1);
  is("a host and one guest of the same checkout: 2 spots", bookedSpots(host, [host, row("GUEST", 1)]), 2);
  is("another match's, another player's and an unfinished checkout's guests are not theirs",
    bookedSpots(host, [host, row("GUEST", 1, { match_api_id: 6 }), row("GUEST", 1, { user_id: 10 }), row("GUEST", 1, { paid_status: "WAITING" })]), 1);
  const second = row("PLAYER", 4000);
  is("booked twice: each booking has its own guests", [bookedSpots(host, [host, row("GUEST", 1), second, row("GUEST", 4001), row("GUEST", 4002)]), bookedSpots(second, [host, row("GUEST", 1), second, row("GUEST", 4001), row("GUEST", 4002)])], [2, 3]);
  is("a guest who fits no booking, or guests not read: not known", [bookedSpots(host, [host, row("GUEST", 900)]), bookedSpots(host, null)], [null, null]);
  is("an additional spot is one; a guest's own row has no count", [bookedSpots(row("ADDITIONAL_SPOT", 0), null), bookedSpots(row("GUEST", 0), [])], [1, null]);

  is("one spot: its own amount, whatever the match's price", [pricePerSpotCents(1200, 1, [1200, null]), pricePerSpotCents(600, 1, [1200, null])], [1200, 600]);
  is("a host and one guest on a $12 match: $12.00", pricePerSpotCents(2400, 2, [1200, null]), 1200);
  is("bought at the normal price, now discounted: still $12.00", pricePerSpotCents(2400, 2, [800, 1200]), 1200);
  is("a host whose own spot was free and one $12 guest: never $6.00", pricePerSpotCents(1200, 2, [1200, null]), null);
  is("an amount the match's prices do not explain: left out", pricePerSpotCents(2160, 2, [1200, null]), null);
  is("two readings: left out", pricePerSpotCents(2400, 3, [800, 1200]), null);
  is("no amount, $0, or spots not known: left out", [pricePerSpotCents(null, 1, [1200]), pricePerSpotCents(0, 1, [1200]), pricePerSpotCents(1200, null, [1200])], [null, null, null]);

  const b = (x: object) => bookingMoneyRows({ userType: "PLAYER", paidStatus: "PAID", amountCents: 1200, totalCents: 1299, creditCents: 0, spots: 1, pricePerSpotCents: 1200, promocodeId: null, ...x });
  is("a plain booking", b({}), [["Payment", "PAID · $12.99 charged · 1 spot"], ["Price charged per spot, before fees", "$12.00"], ["How it adds up", "$12.00 before fees + $0.99 service fee = $12.99 charged"]]);
  is("a host and one guest", b({ amountCents: 2400, totalCents: 2598, spots: 2 }), [["Payment", "PAID · $25.98 charged · 2 spots"], ["Price charged per spot, before fees", "$12.00"], ["How it adds up", "$24.00 before fees + $1.98 service fee = $25.98 charged"]]);
  is("a promo code", b({ amountCents: 600, totalCents: 650, pricePerSpotCents: 600, promocodeId: 7 }), [["Payment", "PAID · $6.50 charged · 1 spot"], ["Price charged per spot, before fees", "$6.00"], ["Discount", "A promo code was applied; the amounts here are after it"], ["How it adds up", "$6.00 before fees + $0.50 service fee = $6.50 charged"]]);
  is("credit used: production's own example adds up", b({ amountCents: 3600, totalCents: 1085, creditCents: 2598, spots: 3 })[2], ["How it adds up", "$36.00 before fees + $0.83 service fee - $25.98 MatchDay credit used = $10.85 charged"]);
  is("numbers that do not add up are not summed", b({ totalCents: 900 }).map((r) => r[0]), ["Payment", "Price charged per spot, before fees", "Before fees"]);
  is("spots and price not known: both left out", b({ spots: null, pricePerSpotCents: null }), [["Payment", "PAID · $12.99 charged"], ["How it adds up", "$12.00 before fees + $0.99 service fee = $12.99 charged"]]);
  is("a guest's own row says whose booking paid", b({ userType: "GUEST", amountCents: 0, totalCents: 0, spots: null, pricePerSpotCents: null }), [["Payment", "A guest spot, paid for in the host's booking"]]);
  is("nothing here is ever called the match price", JSON.stringify([b({}), b({ promocodeId: 7 })]).toLowerCase().includes("match price"), false);
}

console.log("offers: normally, and the cost ceiling");
{
  const mo = (x: object) => ({ id: 1, name: "Onion Creek", startLocal: "2027-01-05T19:00", fieldId: 7, fieldTitle: "Onion Creek", fieldCover: null, cityId: 1,
    price: 1200, players: 11, maxPlayers: 16, minPlayers: 10, upcoming: true, ...x });
  const plain = mo({}), disc = mo({ price: 800, normalPrice: 1200 }), nullNormal = mo({ normalPrice: null });
  is("normalPriceOf", [normalPriceOf(plain), normalPriceOf(disc), normalPriceOf(nullNormal)], [1200, 1200, 1200]);
  is("a discounted match reads Normally $12, not $8", matchInfo(disc).startsWith("Normally $12 "), true);
  is("no discount: the line is exactly what it was", [matchInfo(plain), matchInfo(nullNormal)], [matchInfo(mo({})), matchInfo(mo({}))]);
  is("CONTROL: the same line at the discounted price would read $8", matchInfo(mo({ price: 800 })).startsWith("Normally $8 "), true);
  is("the button note too", [buttonMatchNote(disc).startsWith("Normally $12 "), buttonMatchNote(plain) === buttonMatchNote(nullNormal)], [true, true]);
  const f = { dealType: "PERCENT_OFF", dealAmount: 50, audienceMode: "PLAYERS", cityIds: [], scope: "ANY", appliesFieldIds: [], usesPerPlayer: 1, maxRedemptions: null } as never;
  const count = { count: 10, heldBack: 0, players: 10, mostItCanCost: null } as never;
  is("the ceiling is worked out at the normal price", costCeiling(f, count, [disc as never]), { cents: 600 * 10, basis: "at today's top price of $12" });
  is("…the same as with no discount", costCeiling(f, count, [disc as never]), costCeiling(f, count, [plain as never]));
  is("CONTROL: at the discounted price it would have been lower", costCeiling(f, count, [mo({ price: 800 }) as never])?.cents, 400 * 10);
  is("a set price is still checked against what the match costs now", [setPriceProblem({ dealType: "SET_PRICE", dealAmount: 900 } as never, disc) !== null,
    setPriceProblem({ dealType: "SET_PRICE", dealAmount: 700 } as never, disc)], [true, null]);
  is("…and with no discount the message is exactly what it was", setPriceProblem({ dealType: "SET_PRICE", dealAmount: 1300 } as never, plain),
    "That is above this match's normal $12. Set it at or below that.");
}

console.log("past discounted prices, from the change log");
{
  const log = [
    { match_id: 14301, changes: [{ key: "discountedPrice", before: null, after: 700 }] },                       // set
    { match_id: 14301, changes: [{ key: "discountedPrice", before: 700, after: 800 }, { key: "name", before: "a", after: "b" }] }, // changed
    { match_id: 14301, changes: [{ key: "discountedPrice", before: 800, after: null }, { key: "normalPrice", before: 1000, after: 1200 }] }, // cleared
    { match_id: 14302, changes: [{ key: "registrationPrice", before: 900, after: 1100 }] },                     // an ordinary price edit
    { match_id: 14303, changes: [{ key: "minPlayerCount", before: 8, after: 10 }] },
    { match_id: 14304, changes: "not a list" },
  ];
  const past = discountPricesFromLog(log);
  is("every discounted and normal price the match has had", past.get(14301), [700, 800, 1000, 1200]);
  is("an ordinary price edit is NOT read: no verdict changes without a discount", [past.has(14302), past.has(14303), past.has(14304)], [false, false, false]);
  is("paid exactly a known price, per spot", [paidAKnownPrice(700, 1, past.get(14301)), paidAKnownPrice(1600, 2, past.get(14301))], [true, true]);
  is("an amount in between is not evidence", [paidAKnownPrice(750, 1, past.get(14301)), paidAKnownPrice(1500, 2, past.get(14301))], [false, false]);
  is("nothing known, nothing paid, no spots: never", [paidAKnownPrice(700, 1, undefined), paidAKnownPrice(700, 1, []), paidAKnownPrice(0, 1, [700]), paidAKnownPrice(700, 0, [700])], [false, false, false, false]);
}

console.log("Gameday paid spots");
{
  const L = { fakeUsers: new Set<number>(), memberAt: () => false, codeOf: () => "" };
  const players = [
    { id: 1, userId: 11, paidStatus: "PAID", userType: "PLAYER", amount: 700 },      // paid the discounted $7.00
    { id: 2, userId: 12, paidStatus: "PAID", userType: "PLAYER", amount: 1000 },     // paid the normal $10.00
    { id: 3, userId: 13, paidStatus: "PAID", userType: "PLAYER", amount: 500 },      // paid less than any price it had
    { id: 4, userId: 14, paidStatus: "PAID", userType: "PLAYER", amount: 1400 },     // host and a guest at $7.00 each
    { id: 5, userId: 14, paidStatus: "PAID", userType: "GUEST", amount: 0 },
  ];
  const on = { id: 14301, startDateUtc: "2027-01-06T01:00:00.000Z", registrationPrice: 700, normalPrice: 1000, players };
  const cleared = { id: 14301, startDateUtc: "2027-01-06T01:00:00.000Z", registrationPrice: 1000, normalPrice: null, players };
  const tally = (s: { paid: number; below: number }) => [s.paid, s.below];
  is("while the discount is on: discounted and normal payers are paid", tally(classifyMatchSpots(on, L)), [4, 1]);
  is("after it is cleared, on today's price alone: they read below (the fault)", tally(classifyMatchSpots(cleared, L)), [1, 4]);
  const withPast = { ...L, pastPrices: (id: number) => (id === 14301 ? [700, 1000] : undefined) };
  is("after it is cleared, with the recorded discounted price: paid again", tally(classifyMatchSpots(cleared, withPast)), [4, 1]);
  is("…and the one who paid less than any price is still below", classifyMatchSpots(cleared, withPast).belowBookings.map((b) => b.bookingId), [3]);
  is("no record for the match: exactly today's verdicts", JSON.stringify(classifyMatchSpots(cleared, { ...L, pastPrices: () => undefined })), JSON.stringify(classifyMatchSpots(cleared, L)));
  is("a guest spot at a guest price equal to the normal price, discount on: paid at the discounted price",
    tally(classifyMatchSpots({ ...on, additionalSpotPrice: 1000, players: [{ id: 9, userId: 19, paidStatus: "PAID", userType: "ADDITIONAL_SPOT", amount: 700 }] }, L)), [1, 0]);
}

console.log("Slate Review: what a host's guests cost");
is("no guests: nothing", guestsShareCents(1200, 0, 1200, [800]), 0);
is("no other price known: today's rule", [guestsShareCents(2400, 2, 1200, []), guestsShareCents(2400, 2, 1200, null), guestsShareCents(999, 2, 1200, undefined)], [2400, 2400, 2400]);
is("the amount fits today's price: today's rule, whatever else is known", [guestsShareCents(3600, 2, 1200, [800]), guestsShareCents(2400, 2, 1200, [800])], [2400, 2400]);
is("NOT DECIDABLE: host and two guests at a discounted $8.00 is $24.00, which is also two guests at today's $12.00; today's rule stands and the host reads as not paying",
  2400 - guestsShareCents(2400, 2, 1200, [800, 1200]), 0);
is("host and ONE guest at a discounted $8.00, price back at $12.00: the host paid", 1600 - guestsShareCents(1600, 1, 1200, [800]), 800);
is("CONTROL: on today's price alone that host read as not paying", 1600 - 1 * 1200 > 0, true);
is("host free by an offer, one guest at $12.00, match now discounted to $8.00: the host did not pay", 1200 - guestsShareCents(1200, 1, 800, [1200]), 0);
is("CONTROL: on today's price alone that host read as paying $4.00", 1200 - 1 * 800, 400);
is("an amount that fits both readings of other prices: today's rule", guestsShareCents(1600, 1, 1200, [800, 1600]), 1200);
is("an amount that fits nothing: today's rule", guestsShareCents(1750, 1, 1200, [800]), 1200);

console.log("Promo Codes: list price");
{
  const mm = (reg: number | null, normal?: unknown) => ({ api_id: 1, start_date: "2026-12-01T19:00:00.000Z", is_cancelled: false, registration_price: reg, normal_price: normal });
  is("a discounted match counts at its normal price", listPriceCents(mm(800, 1200)), 1200);
  is("no discount: the price, as before", [listPriceCents(mm(800, null)), listPriceCents(mm(800)), listPriceCents(mm(null)), listPriceCents(undefined)], [800, 800, 0, 0]);
  const use = { api_id: 5, user_id: 9, match_api_id: 1, is_cancelled: false, canceled_at: null, paid_status: "FREE", deleted_at: null } as never;
  const worth = (m: ReturnType<typeof mm>) => redemptionStats([use], new Map([[1, m]]), "2026-12-31T12:00:00").worthCents;
  is("the tile's total uses it", [worth(mm(800, 1200)), worth(mm(1200, null))], [1200, 1200]);
}

console.log("the public website's price range");
is("a discounted match counts at its normal price", priceRange([{ registration_price: 800, normal_price: 1200 }, { registration_price: 1500 }]), { min: 1200, max: 1500 });
is("no discount: the range it always was", priceRange([{ registration_price: 800, normal_price: null }, { registration_price: 1500 }]), { min: 800, max: 1500 });
is("CONTROL: under $5 is still left out", priceRange([{ registration_price: 400 }, { registration_price: 900 }]), { min: 900, max: 900 });

void (async () => {
  console.log("old discounts: nothing is read while there are none");
  {
    let reads: string[] = [];
    const sb = (rows: { match_id: number; changes: { key: string; before: unknown; after: unknown }[] }[], fail = false) => ({ from: () => {
      let ids: number[] | null = null, key = "";
      const q: Record<string, unknown> = {}; for (const m of ["select", "eq"]) q[m] = () => q;
      q.in = (_c: string, v: number[]) => { ids = v; return q; };
      q.contains = (_c: string, v: string) => { key = JSON.parse(v)[0].key; return q; };
      q.limit = async () => { reads.push(ids ? "matches" : "any"); if (fail) return { data: null, error: { message: "down" } };
        return { data: rows.filter((r) => (!ids || ids.includes(r.match_id)) && r.changes.some((c) => c.key === key)), error: null }; };
      return q; } }) as never;
    const many = [...Array(900)].map((_, i) => i + 1);
    const none = await readDiscountPrices(sb([]), many);
    is("900 matches and no discount anywhere: only the one question, no read per match", [reads.filter((r) => r === "matches").length, none.byMatch.size, none.error], [0, 0, null]);
    reads = []; const some = await readDiscountPrices(sb([{ match_id: 7, changes: [{ key: "discountedPrice", before: null, after: 800 }] }]), [7, 8]);
    is("a discount exists: read for the page's matches", [reads.includes("matches"), [...some.byMatch]], [true, [[7, [800]]]]);
    reads = []; const down = await readDiscountPrices(sb([], true), [7]);
    is("a failed question is an error, never none", [down.error, down.byMatch.size], ["change_log: down", 0]);
    reads = []; await readDiscountPrices(sb([]), []); is("no matches: no question", reads, []);
  }

console.log(`\ndiscounted-price: ${pass} passed, ${fails.length} failed`);
if (fails.length || pass === 0) process.exit(1);
})();
