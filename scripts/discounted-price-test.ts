/* THE DISCOUNTED MATCH PRICE (src/lib/matchDiscount.ts; Ryan, 2026-12-31). What this guards is what a player is
 * CHARGED: a save of something else must never name a price, a match with a discount must never be sent
 * registrationPrice, a copy must start at the normal price with no discount, and an API without discounts must
 * get exactly the bodies it gets today. The match shapes are the contract's own examples (14301: $10.00 normal,
 * $7.00 discounted). Runtime assertions on what the functions return; nothing here reads the network. */
import { DISCOUNTED_PRICE_KEY, NORMAL_PRICE_KEY, checkDiscountWrites, copyPrice, discountBefore, discountError, discountNotLanded,
  discountOn, discountReadKeys, guestSpotPrice, hasDiscountSupport, priceView, priceWire } from "../src/lib/matchDiscount";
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

console.log(`\ndiscounted-price: ${pass} passed, ${fails.length} failed`);
if (fails.length || pass === 0) process.exit(1);
