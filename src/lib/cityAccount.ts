/* WHICH STRIPE ACCOUNT A CITY IS ON, DECIDED IN ONE PLACE (Ryan, 2027-01-01).
 *
 * The Clubhouse holds the US Stripe key and no other. A city on its own account (Warsaw is the first)
 * sells in its own currency and bills on each member's own date, so its memberships must stay out of the
 * US member counts and revenue, and a question about its billing can never be answered from US Stripe.
 *
 * THE CITY'S OWN SETTING DECIDES: MatchDay's City.stripeAccountId, 1 for the US account. It reaches us as
 *   mdapi_subscriptions.raw.cityStripeAccountId   stamped by the subscriptions sync from /admin/cities
 *   a live subscription row's stripeAccountId     on backends that send it
 *   mdapi_users.raw.preferableCity / a live list row's preferableCity .stripeAccountId
 *   mdapi_matches.raw.field.city.stripeAccountId
 * Read on production 2027-01-01 from mdapi_matches: every US city 1, Warsaw 2, and the old ELP and NYC
 * records carry no setting. MISSING IS THEREFORE US, except for the cities in FALLBACK: a row written before
 * the stamp existed, or a payload without the setting, still says which city it is.
 *
 * Pure: no Supabase, no network, safe in a client component. */

export const US_STRIPE_ACCOUNT_ID = 1;

/** The key the sync adds to mdapi_subscriptions.raw, and the select that reads it back. */
export const CITY_ACCOUNT_KEY = "cityStripeAccountId";
export const CITY_ACCOUNT_SELECT = `city_account:raw->>${CITY_ACCOUNT_KEY}`;
/** A match's city setting, for a select on mdapi_matches. */
export const MATCH_ACCOUNT_SELECT = "city_account:raw->field->city->>stripeAccountId";
/** A player's home city setting, for a select on mdapi_users. */
export const HOME_ACCOUNT_SELECT = "city_account:raw->preferableCity->>stripeAccountId";

/* ONLY for a row whose setting is missing. A second city needs no entry here: its setting is enough. */
const FALLBACK: Record<string, number> = { WAW: 2, WARSAW: 2 };

const int = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** The account a city bills on. `setting` is the city's stripeAccountId; `city` its code or name. */
export function stripeAccountOf(setting: unknown, city?: string | null): number {
  return int(setting) ?? FALLBACK[(city ?? "").trim().toUpperCase()] ?? US_STRIPE_ACCOUNT_ID;
}

/** A row of our own copies: mdapi_subscriptions, mdapi_matches or mdapi_users, read with the selects above. */
export type CityAccountRow = {
  city_account?: string | number | null;
  city_identifier?: string | null;
  preferable_city_normalized?: string | null;
};
export const rowAccount = (r: CityAccountRow): number =>
  stripeAccountOf(r.city_account, r.city_identifier ?? r.preferable_city_normalized ?? null);
/** THE TEST EVERY US NUMBER USES. */
export const isUsRow = (r: CityAccountRow): boolean => rowAccount(r) === US_STRIPE_ACCOUNT_ID;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

/** A live userSubscriptions row. Null when it says nothing about its account or city. */
export function subscriptionAccount(sub: unknown): number | null {
  const s = obj(sub);
  if (!s) return null;
  const nested = obj(s.city);
  const setting = s.stripeAccountId ?? nested?.stripeAccountId;
  const city = text(s.cityIdentifier) ?? text(nested?.abbr);
  return int(setting) == null && !city ? null : stripeAccountOf(setting, city);
}
/** A live city object (preferableCity, field.city). Null when there is no city. */
export function cityObjectAccount(city: unknown): number | null {
  const c = obj(city);
  return c ? stripeAccountOf(c.stripeAccountId, text(c.abbr) ?? text(c.name)) : null;
}

/* THE PLAYER'S ACCOUNT. The membership they hold decides, because that is what is being billed; with none,
 * their home city. `home` is the preferableCity object from the list row, which is the one that carries it. */
export function playerAccount(sub: unknown, home: unknown): number {
  return subscriptionAccount(sub) ?? cityObjectAccount(home) ?? US_STRIPE_ACCOUNT_ID;
}

/* ── MONEY AND DATES, PER ACCOUNT ──────────────────────────────────────────────────────────────
 * An account nobody has described here shows its amount with no currency sign: a bare number is honest, a
 * dollar sign on someone else's money is not. Its dates print in UTC for the same reason. */
type AccountInfo = { suffix: string | null; currencyWord: string; timeZone: string };
const ACCOUNTS: Record<number, AccountInfo> = {
  1: { suffix: null, currencyWord: "dollars", timeZone: "America/Chicago" },
  2: { suffix: "zł", currencyWord: "złoty", timeZone: "Europe/Warsaw" },
};
export const isUsAccount = (account: number | null | undefined): boolean => (account ?? US_STRIPE_ACCOUNT_ID) === US_STRIPE_ACCOUNT_ID;
export const currencyWord = (account: number | null | undefined): string =>
  ACCOUNTS[account ?? US_STRIPE_ACCOUNT_ID]?.currencyWord ?? "the city's own currency";
export const accountTimeZone = (account: number | null | undefined): string => ACCOUNTS[account ?? US_STRIPE_ACCOUNT_ID]?.timeZone ?? "UTC";

/** Minor units (cents, grosze) as the account writes them: "$12.99", "49.00 zł", "49.00". */
export function accountMoney(minor: number | null | undefined, account: number | null | undefined): string {
  const n = typeof minor === "number" && Number.isFinite(minor) ? minor : 0;
  const amount = `${n < 0 ? "-" : ""}${isUsAccount(account) ? "$" : ""}${(Math.abs(n) / 100).toFixed(2)}`;
  const suffix = ACCOUNTS[account ?? US_STRIPE_ACCOUNT_ID]?.suffix;
  return suffix ? `${amount} ${suffix}` : amount;
}
/** A billing date off the US account, on the member's own calendar: "Jan 17" or "Jan 17, 2027". US dates have
 *  their own rule (the 1st, printed in UTC) and never come through here. */
export function accountDay(iso: string | null | undefined, account: number | null | undefined, withYear = false): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return "—";
  return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(withYear ? { year: "numeric" as const } : {}), timeZone: accountTimeZone(account) });
}

/* ── WHAT THE PAGES SAY WHEN US STRIPE CAN'T ANSWER ─────────────────────────────────────────── */
export const NOT_CHECKABLE = "This is on a different Stripe account from the US one, so it could not be checked from here.";
export const PAYMENTS_NOT_CHECKABLE = "This player's city is on a different Stripe account from the US one, so their payments could not be checked from here. That does not mean they have no payments.";
export const ADD_OFF_US = "This player's city is on a different Stripe account from the US one. The free membership is made on the US account, so it can't be added from here.";
/** The `kind` a payments answer carries when US Stripe was not asked. */
export const OTHER_ACCOUNT = "other_account";
