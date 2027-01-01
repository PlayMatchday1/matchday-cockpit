/* THE DISCOUNTED MATCH PRICE (Ryan, 2026-12-31; Figma 23802:3969). No "use client", no "server-only":
 * shared by both editors, the Gameday row, the copy paths, the PUT route and the guard suite.
 *
 * WHAT THE BACKEND SENDS (contract: discounted-price-contract.md, backend feature/discounted-price,
 * NOT on any API yet when this was written; nothing here was probed):
 *   registrationPrice  what players are charged. While a discount is on this IS the discounted price.
 *   normalPrice        the normal price, only while a discount is on; otherwise null. A backend
 *                      without discounts sends no such key at all.
 * WHAT IT TAKES on PUT admin/matches/:id:
 *   discountedPrice    cents sets or changes the discount, null clears it, left out leaves it alone.
 *   normalPrice        cents, the normal price of a match that has (or is getting) a discount.
 *   registrationPrice  refused alone on a discounted match when it differs (PRICE_HAS_DISCOUNT).
 *
 * THE EDITORS SHOW TWO BOXES, AND NEITHER IS THE WIRE. "Price" is always the normal price and
 * "Discounted price" is empty or what players pay. priceView turns a match as read into the boxes;
 * priceWire turns the boxes' diff into the body. Both editors import these, so they cannot differ.
 *
 * PRESENT OR ABSENT, like every newer key (matchEditModel.ts, match193Fields.ts): a match only has a
 * discount box when the API sent `normalPrice`. Absent means no box, and nothing sent. */

export const DISCOUNTED_PRICE_KEY = "discountedPrice" as const;
export const NORMAL_PRICE_KEY = "normalPrice" as const;
export const DISCOUNTED_PRICE_LABEL = "Discounted price";

type Data = Record<string, unknown> | null | undefined;

const usd = (cents: unknown) => `$${(Number(cents) / 100).toFixed(2)}`;
const blank = (v: unknown) => v === null || v === undefined || v === "";

/** This API has discounts: the match carries `normalPrice`, as a number or null. */
export function hasDiscountSupport(m: Data): boolean {
  if (!m || !(NORMAL_PRICE_KEY in m)) return false;
  const v = m[NORMAL_PRICE_KEY];
  return v === null || (typeof v === "number" && Number.isFinite(v));
}

/** A discount is on exactly when `normalPrice` is a number. */
export function discountOn(m: Data): boolean {
  return !!m && typeof m[NORMAL_PRICE_KEY] === "number" && Number.isFinite(m[NORMAL_PRICE_KEY] as number);
}

/** The two boxes for a match as the API returned it. `registrationPrice` here is the PRICE box: the
 *  normal price, whether or not a discount is on. */
export function priceView(m: Data): { registrationPrice: unknown; discountedPrice: number | null } {
  if (discountOn(m)) return { registrationPrice: m![NORMAL_PRICE_KEY], discountedPrice: Number(m!.registrationPrice) };
  return { registrationPrice: m?.registrationPrice ?? null, discountedPrice: null };
}

/** The price a COPY starts at: the normal price, never the discounted one. A copy has no discount. */
export function copyPrice(src: Data): unknown {
  return priceView(src).registrationPrice;
}

/** What is wrong with a discounted price, in a few words for beside the box, or null. Empty is no
 *  discount and is never wrong. `price` is the Price box (the normal price), in cents. */
export function discountError(price: unknown, discounted: unknown): string | null {
  if (blank(discounted)) return null;
  const d = Number(discounted);
  if (typeof discounted !== "number" || !Number.isInteger(d)) return "Enter an amount, or leave it empty.";
  if (d <= 0) return "Must be more than $0.";
  if (blank(price) || !Number.isFinite(Number(price))) return "Set the price first.";
  if (d >= Number(price)) return `Must be lower than the price (${usd(price)}).`;
  return null;
}

/** THE BODY. `changes` is the editor's diff, where `registrationPrice` is the Price box and
 *  `discountedPrice` the other one; `on` is whether the match had a discount when it was loaded.
 *  Every other key passes through untouched, and a diff that touches neither box is returned as it is:
 *  a save of something else never names a price, so it can never change one.
 *    no discount, Price changed                {registrationPrice}                  as today
 *    no discount, discount typed               {discountedPrice} (+ normalPrice when Price changed too)
 *    discount on, Price changed                {normalPrice}
 *    discount on, discount changed             {discountedPrice} (+ normalPrice)
 *    discount on, discount emptied             {discountedPrice: null} (+ normalPrice)
 *  registrationPrice is never sent for a match with a discount. */
export function priceWire(changes: Record<string, unknown>, on: boolean): Record<string, unknown> {
  const hasP = "registrationPrice" in changes, hasD = DISCOUNTED_PRICE_KEY in changes;
  if (!hasP && !hasD) return changes;
  const out: Record<string, unknown> = { ...changes };
  delete out.registrationPrice; delete out[DISCOUNTED_PRICE_KEY];
  const p = changes.registrationPrice;
  const d = blank(changes[DISCOUNTED_PRICE_KEY]) ? null : changes[DISCOUNTED_PRICE_KEY];
  if (!hasD) {
    if (on) out[NORMAL_PRICE_KEY] = p; else out.registrationPrice = p;
    return out;
  }
  if (d === null && !on) {           // an emptied box on a match with no discount: nothing to clear
    if (hasP) out.registrationPrice = p;
    return out;
  }
  out[DISCOUNTED_PRICE_KEY] = d;
  if (hasP) out[NORMAL_PRICE_KEY] = p;
  return out;
}

/** The discount keys of a sent body that the match read back afterwards does NOT bear out. */
export function discountNotLanded(sent: Record<string, unknown>, after: Data): string[] {
  const out: string[] = [];
  const hasD = DISCOUNTED_PRICE_KEY in sent, hasN = NORMAL_PRICE_KEY in sent;
  const d = sent[DISCOUNTED_PRICE_KEY], n = sent[NORMAL_PRICE_KEY];
  if (hasD) {
    const ok = d === null ? !!after && after[NORMAL_PRICE_KEY] == null
      : discountOn(after) && Number(after!.registrationPrice) === Number(d);
    if (!ok) out.push(DISCOUNTED_PRICE_KEY);
  }
  if (hasN) {
    // Sent with a clear, the normal price becomes the match's price; otherwise it stays beside it.
    const ok = hasD && d === null ? !!after && Number(after.registrationPrice) === Number(n)
      : discountOn(after) && Number(after![NORMAL_PRICE_KEY]) === Number(n);
    if (!ok) out.push(NORMAL_PRICE_KEY);
  }
  return out;
}

const isCents = (v: unknown) => typeof v === "number" && Number.isInteger(v);

/** Checks the discount keys of a PUT body against the match as this API returned it, before anything
 *  is sent. Returns the refusal, or null. Also refuses a different `registrationPrice` sent by itself
 *  for a match with a discount: the backend refuses it too (PRICE_HAS_DISCOUNT), because it cannot
 *  know which of the two prices was meant. */
export function checkDiscountWrites(body: Record<string, unknown>, apiMatch: Data): { status: number; error: string; field: string } | null {
  const hasD = DISCOUNTED_PRICE_KEY in body, hasN = NORMAL_PRICE_KEY in body, hasP = "registrationPrice" in body;
  const on = discountOn(apiMatch);
  if (!hasD && !hasN) {
    if (on && hasP && Number(body.registrationPrice) !== Number(apiMatch!.registrationPrice)) {
      return { status: 400, field: "registrationPrice",
        error: `This match has a discounted price (${usd(apiMatch!.registrationPrice)}, normally ${usd(apiMatch![NORMAL_PRICE_KEY])}). Change either price in the match editor on the Clubhouse website, or clear the discount there first. Nothing was changed.` };
    }
    return null;
  }
  if (!hasDiscountSupport(apiMatch)) {
    return { status: 409, field: hasD ? DISCOUNTED_PRICE_KEY : NORMAL_PRICE_KEY, error: "This MatchDay API has no discounted price yet. Nothing was sent." };
  }
  if (hasP) return { status: 400, field: "registrationPrice", error: "Send the normal price as normalPrice with a discount, not registrationPrice. Nothing was sent." };
  const d = body[DISCOUNTED_PRICE_KEY], n = body[NORMAL_PRICE_KEY];
  if (hasD && d !== null && !isCents(d)) return { status: 400, field: DISCOUNTED_PRICE_KEY, error: `${DISCOUNTED_PRICE_LABEL} must be a whole number of cents, or empty.` };
  if (hasN && (!isCents(n) || (n as number) < 0)) return { status: 400, field: NORMAL_PRICE_KEY, error: "Price must be a whole number of cents." };
  const setting = hasD && d !== null;
  if (hasN && !on && !setting) return { status: 400, field: NORMAL_PRICE_KEY, error: "This match has no discounted price. Nothing was sent." };
  const normal = hasN ? n : on ? apiMatch![NORMAL_PRICE_KEY] : apiMatch!.registrationPrice;
  if (setting) {
    const bad = discountError(normal, d);
    if (bad) return { status: 400, field: DISCOUNTED_PRICE_KEY, error: `${DISCOUNTED_PRICE_LABEL}: ${bad} Nothing was sent.` };
  } else if (hasN && !hasD && Number(apiMatch!.registrationPrice) >= Number(n)) {
    return { status: 400, field: NORMAL_PRICE_KEY, error: `The price must be higher than the discounted price (${usd(apiMatch!.registrationPrice)}). Nothing was sent.` };
  }
  return null;
}

/* ── THE PRICE STAFF WERE LOOKING AT (the staff app's match sheet, 2027-01-01) ───────────────────────────────
 * A save can carry the two prices that were on the screen. If the match no longer has them, somebody changed the
 * price in the meantime: the save is refused and the new price is said, never written over. Optional: a save
 * without it (both website editors, and the staff app before this) is judged exactly as before. */
export type PricePair = { registrationPrice: number | null; normalPrice: number | null };
export function pricePair(m: Data): PricePair {
  return { registrationPrice: typeof m?.registrationPrice === "number" ? m.registrationPrice : null, normalPrice: discountOn(m) ? Number(m![NORMAL_PRICE_KEY]) : null };
}
/** A price pair from a request body, or null when it is not one. */
export function pricePairFrom(v: unknown): PricePair | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  const ok = (x: unknown) => x === null || isCents(x);
  return ok(r.registrationPrice) && ok(r.normalPrice) ? { registrationPrice: r.registrationPrice as number | null, normalPrice: r.normalPrice as number | null } : null;
}
/** The refusal when the price is not the one staff saw, or null. */
export function priceMovedRefusal(seen: PricePair, apiMatch: Data): { status: 409; error: string } | null {
  const now = pricePair(apiMatch);
  if (now.registrationPrice === seen.registrationPrice && now.normalPrice === seen.normalPrice) return null;
  const words = now.registrationPrice === null ? "This match has no price now."
    : now.normalPrice !== null ? `It is now ${usd(now.registrationPrice)}, normally ${usd(now.normalPrice)}.` : `It is now ${usd(now.registrationPrice)} with no discount.`;
  return { status: 409, error: `Someone changed this match's price while you had it open. ${words} Nothing was saved. Check the price, then save again.` };
}

/** For change_log: the match as read before the write, with the two body keys filled in the way the
 *  editors show them, so a row reads "discounted price: none to $8.00" and not "nothing to $8.00". */
export function discountBefore(apiMatch: Data): Record<string, unknown> {
  const v = priceView(apiMatch);
  return { ...(apiMatch ?? {}), [DISCOUNTED_PRICE_KEY]: v.discountedPrice, [NORMAL_PRICE_KEY]: v.registrationPrice };
}

/** The match keys a body's discount keys move, for the read-back that decides LANDED and for the mirror. */
export function discountReadKeys(keys: readonly string[]): string[] {
  const touches = keys.includes(DISCOUNTED_PRICE_KEY) || keys.includes(NORMAL_PRICE_KEY);
  return touches ? [...new Set([...keys, "registrationPrice", NORMAL_PRICE_KEY])] : [...keys];
}

/** What a guest spot costs (Ryan, 2026-12-31): the match's guest price when it has its own, else the
 *  match price. With a discount on, a guest price that is the same as the normal price is not its own
 *  price, so guests get the discounted price too. A different guest price is left as it is. */
export function guestSpotPrice(m: Data): number {
  const price = Number(m?.registrationPrice ?? 0);
  const spot = m?.additionalSpotPrice;
  if (spot === null || spot === undefined) return price;
  if (discountOn(m) && Number(spot) === Number(m![NORMAL_PRICE_KEY])) return price;
  return Number(spot);
}

/* ── THE USUAL PRICE, AND WHAT WAS REALLY PAID (Ryan, 2026-12-31) ────────────────────────────────────────
 * One rule for every page: where a page means the match's USUAL price it uses the normal price (normalPrice
 * while a discount is on, otherwise registrationPrice); where it means money it uses what each player paid.
 * Both helpers below return exactly registrationPrice when there is no normal price, so every reader behaves
 * as it did before discounts until the backend sends one. */

/** The select fragment that brings the normal price out of our copy of a match (mdapi_matches.raw keeps the
 *  API row; there is no column). Null on a row synced from an API without discounts, and with no discount. */
export const NORMAL_PRICE_SELECT = "normal_price:raw->normalPrice";

/** The usual price in cents from a mirror row's two values. `normal` is NORMAL_PRICE_SELECT's value. */
export function usualPriceCents(registration: unknown, normal: unknown): number | null {
  if (typeof normal === "number" && Number.isFinite(normal)) return normal;
  if (registration === null || registration === undefined || registration === "") return null;
  const n = Number(registration);
  return Number.isFinite(n) ? n : null;
}

/** The usual price of a match as the API sent it. */
export function usualPrice(m: Data): number | null {
  return usualPriceCents(m?.registrationPrice, m?.[NORMAL_PRICE_KEY]);
}

/* A PLAYER WHO PAID A DISCOUNTED PRICE PAID, ALSO AFTER THE DISCOUNT IS CLEARED OR CHANGED. A match keeps only
 * its price now, and a booking does not record the price it was sold at. The one record of an earlier
 * discounted price is our own change_log: every discount set, changed or cleared through the Clubhouse is a
 * row whose `changes` carry the discounted and the normal price before and after. Those are the prices
 * below; a price change made anywhere else is not in them, and a match with no such row has none, so its
 * bookings are judged exactly as before. Only the two discount keys are read, never registrationPrice: an
 * ordinary price edit must not change any verdict. */
export type LoggedChange = { key?: unknown; before?: unknown; after?: unknown };
export function discountPricesFromLog(rows: readonly { match_id?: unknown; changes?: unknown }[]): Map<number, number[]> {
  const out = new Map<number, Set<number>>();
  for (const r of rows) {
    const id = Number(r.match_id);
    if (!Number.isFinite(id) || !Array.isArray(r.changes)) continue;
    for (const c of r.changes as LoggedChange[]) {
      if (c?.key !== DISCOUNTED_PRICE_KEY && c?.key !== NORMAL_PRICE_KEY) continue;
      for (const v of [c.before, c.after]) {
        if (typeof v === "number" && Number.isInteger(v) && v > 0) (out.get(id) ?? out.set(id, new Set()).get(id)!).add(v);
      }
    }
  }
  return new Map([...out].map(([k, v]) => [k, [...v].sort((a, b) => a - b)]));
}

/** `paidCents` for `spots` spots is EXACTLY one of the prices this match is known to have been sold at, per
 *  spot. Exact, not "at least": an amount in between is not evidence of anything. */
export function paidAKnownPrice(paidCents: number, spots: number, prices: readonly number[] | null | undefined): boolean {
  if (!prices || prices.length === 0 || !(spots > 0) || !Number.isFinite(paidCents) || paidCents <= 0) return false;
  return prices.some((p) => p > 0 && p * spots === Math.round(paidCents));
}
