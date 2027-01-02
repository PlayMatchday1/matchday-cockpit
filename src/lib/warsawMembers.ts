/* WARSAW ON THE MEMBERS PAGE (Ryan, 2027-01-02). Pure: every decision the Warsaw view makes.
 *
 * Warsaw sells on its own Stripe account, in złoty. Everything here comes from the MatchDay backend's admin
 * membership endpoints (backend-poland-pay docs/poland/CLUBHOUSE.md), read live; nothing is asked of Stripe and
 * the US member rows never meet these (membersPageData drops off-US rows from the US view).
 *
 * MONEY is whole grosze and is always printed with them: "199.00 zł". The list's own `price` is whole złoty, cut
 * off, and is never used. DATES are UTC instants printed in the member's own time zone.
 *
 * TWO KINDS OF MEMBER. A card member renews on their own date. A BLIK month is paid once and ends. */
import { accountMoney } from "./cityAccount";
import { csvCell, durationLabel, personTag, strikesLabel, type Chip, type Fact, type MemberRow, type NextCell, type PersonTag } from "./membersPageModel";

export const WARSAW_NAME = "Warsaw";
const PLN = 2; // MatchDay's id for the Polish Stripe account, for the money format only
const DEFAULT_TZ = "Europe/Warsaw";
export const zl = (grosze: number) => accountMoney(grosze, PLN);

export type Kind = "SUBSCRIPTION" | "ONE_TIME_MONTH";
export type WarsawRow = MemberRow & {
  kind: Kind; amountCents: number | null; timeZone: string;
  periodEnd: string | null; isMemberNow: boolean; renewalOff: boolean;
  nextChargeAt: string | null; nextChargeCents: number | null;
  failing: boolean; waiting: boolean; waitingUntil: string | null;
};

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const int = (v: unknown): number | null => { const n = Number(v); return v != null && v !== "" && Number.isInteger(n) ? n : null; };

/* ── IS THE BACKEND READY ──────────────────────────────────────────────────────────────────────
 * The release that added these endpoints also added `totalMatching` beside the list (CLUBHOUSE.md §1). An older
 * backend answers the same address without it: read on production 2027-01-02, keys data/limit/page/totalItems. */
export const backendIsReady = (res: unknown): boolean =>
  !!res && typeof res === "object" && typeof (res as Record<string, unknown>).totalMatching === "number";

/** One list row. Null for a row with no ids. Throws when a row is not Warsaw's or carries no exact price: showing
 *  another city's member here, or a guessed price, is worse than an error. */
export function warsawRow(r: Record<string, unknown>): WarsawRow | null {
  const id = int(r.membershipId), user = int(r.userId);
  if (id == null || user == null) return null;
  if (r.cityIdentifier !== "WAW") throw new Error(`MatchDay listed membership ${id} (${String(r.cityIdentifier)}) under Warsaw.`);
  if (String(r.currency ?? "").toLowerCase() !== "pln") throw new Error(`Membership ${id} is not in złoty (${String(r.currency)}).`);
  const amount = int(r.amountCents);
  return {
    membershipId: id, userId: user, city: "WAW", slug: str(r.cityIdentifierAndMemberId),
    firstName: str(r.firstName), lastName: str(r.lastName), email: str(r.memberEmail), phone: str(r.phoneNumber),
    status: str(r.status) ?? "", priceDollars: amount == null ? null : amount / 100, // sorting only
    activationDate: str(r.activationDate), canceledAt: str(r.canceledAt), cancelReason: str(r.cancelReason),
    comment: str(r.comment), suspendedTo: str(r.suspendedTo), strikePoints: int(r.strikePoints) ?? 0, absentOwed: int(r.absentOwed) ?? 0,
    kind: r.kind === "ONE_TIME_MONTH" ? "ONE_TIME_MONTH" : "SUBSCRIPTION", amountCents: amount, timeZone: str(r.timeZone) ?? DEFAULT_TZ,
    periodEnd: str(r.currentPeriodEnd), isMemberNow: r.isMemberNow === true, renewalOff: r.renewalOff === true,
    nextChargeAt: str(r.nextChargeAt), nextChargeCents: int(r.nextChargeAmountCents),
    failing: r.isPastDue === true, waiting: r.waitingOnBank === true, waitingUntil: str(r.waitingOnBankUntil),
  };
}

/* ── DATES ─────────────────────────────────────────────────────────────────────────────────────── */
const valid = (iso: string | null | undefined): iso is string => !!iso && !Number.isNaN(Date.parse(iso));
export function day(iso: string | null | undefined, tz: string, withYear = false): string {
  return valid(iso) ? new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric", ...(withYear ? { year: "numeric" as const } : {}) }).format(new Date(iso)) : "—";
}
/** "Mar 12" this year, "Mar 12, 2028" in any other. */
export function dayNear(iso: string | null | undefined, tz: string, now: number): string {
  if (!valid(iso)) return "—";
  const y = (t: number) => new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric" }).format(new Date(t));
  return day(iso, tz, y(Date.parse(iso)) !== y(now));
}

/* ── STATUS BUTTONS ────────────────────────────────────────────────────────────────────────────── */
export type WTab = "current" | "ending" | "waiting" | "pastdue" | "suspended" | "past";
export const W_TABS: { tab: WTab; label: string }[] = [
  { tab: "current", label: "Current" }, { tab: "ending", label: "Ending" }, { tab: "waiting", label: "Waiting on bank" },
  { tab: "pastdue", label: "Past due" }, { tab: "suspended", label: "Suspended" }, { tab: "past", label: "Past" },
];
export const isBlik = (r: Pick<WarsawRow, "kind">) => r.kind === "ONE_TIME_MONTH";
/** Ended: MatchDay says so, or a BLIK month whose time is up before the job that closes it has run. */
export const isPastW = (r: WarsawRow) => r.status.toUpperCase() === "CANCELED" || (isBlik(r) && !r.isMemberNow);
export const isWaiting = (r: WarsawRow) => !isPastW(r) && r.waiting;
export const isPastDueW = (r: WarsawRow) => !isPastW(r) && !r.waiting && (r.failing || r.status.toUpperCase() === "PAST_DUE");
/** Will stop on its own: every BLIK month, and a card member whose renewal is off. */
export const isEnding = (r: WarsawRow) => !isPastW(r) && !isWaiting(r) && !isPastDueW(r) && (isBlik(r) || r.renewalOff);
export const isSuspendedW = (r: WarsawRow, now: number) => !isPastW(r) && valid(r.suspendedTo) && Date.parse(r.suspendedTo) > now;
export function inWTab(r: WarsawRow, tab: WTab, now: number): boolean {
  switch (tab) {
    case "current": return !isPastW(r);
    case "ending": return isEnding(r);
    case "waiting": return isWaiting(r);
    case "pastdue": return isPastDueW(r);
    case "suspended": return isSuspendedW(r, now);
    case "past": return isPastW(r);
  }
}
export function wCounts(rows: readonly WarsawRow[], now: number): Record<WTab, number> {
  const c: Record<WTab, number> = { current: 0, ending: 0, waiting: 0, pastdue: 0, suspended: 0, past: 0 };
  for (const r of rows) for (const t of W_TABS) if (inWTab(r, t.tab, now)) c[t.tab]++;
  return c;
}
/** "17 card · 7 BLIK", over Current, so the two always add up to it. */
export function kindSplit(rows: readonly WarsawRow[]): { card: number; blik: number } {
  const cur = rows.filter((r) => !isPastW(r));
  return { card: cur.filter((r) => !isBlik(r)).length, blik: cur.filter(isBlik).length };
}

/* ── ONE ROW AS THE TABLE SHOWS IT ─────────────────────────────────────────────────────────────── */
export function wChip(r: WarsawRow, now: number): Chip {
  if (isPastW(r)) return { label: "Past", tone: "muted" };
  if (isPastDueW(r)) return { label: "Past due", tone: "bad" };
  if (isWaiting(r)) return { label: "Waiting on bank", tone: "bad" };
  if (isSuspendedW(r, now)) return { label: "Suspended", tone: "bad" };
  if (r.status.toUpperCase() === "ADDED_FROM_ADMIN") return { label: "Comped", tone: "info" };
  if (!isBlik(r) && r.renewalOff) return { label: "Ending", tone: "warn" };
  return null;
}
export const endedAt = (r: WarsawRow): string | null => r.canceledAt ?? r.periodEnd;
export function wNext(r: WarsawRow, now: number): NextCell {
  const d = (iso: string | null) => dayNear(iso, r.timeZone, now);
  if (isPastW(r)) return { main: endedAt(r) ? `Ended ${d(endedAt(r))}` : "Ended", sub: null, tone: "muted", at: endedAt(r) };
  if (isWaiting(r)) return { main: r.waitingUntil ? `Confirm by ${d(r.waitingUntil)}` : "Waiting on bank", sub: null, tone: "bad", at: r.waitingUntil };
  if (isPastDueW(r)) return { main: "Payment failed", sub: null, tone: "bad", at: null };
  if (isBlik(r) || r.renewalOff) return { main: r.periodEnd ? `Ends ${d(r.periodEnd)}` : "Ending", sub: null, tone: "warn", at: r.periodEnd };
  if (r.nextChargeAt) return { main: d(r.nextChargeAt), sub: null, tone: "plain", at: r.nextChargeAt };
  return { main: r.status.toUpperCase() === "ADDED_FROM_ADMIN" ? "No charge" : "No date given", sub: null, tone: "muted", at: null };
}
export type WarsawView = WarsawRow & {
  cityName: string; name: string; tag: PersonTag; chip: Chip; next: NextCell; days: number | null; duration: string;
  listPrice: string | null; paidCents: null; hasComment: boolean; custom: boolean;
  blik: boolean; sinceLabel: string; cancelLabel: string;
};
export function wView(r: WarsawRow, planCents: number | null, now: number): WarsawView {
  const start = valid(r.activationDate) ? Date.parse(r.activationDate) : NaN, e = isPastW(r) ? endedAt(r) : null;
  const days = Number.isNaN(start) ? null : Math.max(0, Math.floor(((valid(e) ? Date.parse(e) : now) - start) / 86_400_000));
  return {
    ...r, cityName: WARSAW_NAME, name: [r.firstName, r.lastName].map((x) => (x ?? "").trim()).filter(Boolean).join(" ") || "(no name)",
    tag: personTag(r.email), chip: wChip(r, now), next: wNext(r, now), days, duration: durationLabel(days),
    listPrice: r.amountCents == null ? null : zl(r.amountCents), paidCents: null, hasComment: !!r.comment,
    // A BLIK month was bought at the price of its day; only a card member can be on a price of their own.
    custom: !isBlik(r) && !isPastW(r) && planCents != null && r.amountCents != null && r.amountCents !== planCents,
    blik: isBlik(r), sinceLabel: day(r.activationDate, r.timeZone, true), cancelLabel: r.canceledAt ? day(r.canceledAt, r.timeZone, true) : "—",
  };
}

/** Polish letters are found without them: "zielinski" finds Zieliński. ł does not decompose, so it is named. */
export const fold = (s: string): string => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ł/g, "l").replace(/Ł/g, "L");

export const W_CSV_HEADERS = ["Member ID", "Name", "Email", "Tag", "Status", "Paid by", "City", "Phone", "Since", "Duration", "Price (zł)",
  "Next payment", "Strikes", "Cancel date", "Cancel reason", "Comment"];
export function warsawCsv(rows: readonly WarsawView[]): string {
  const lines = [W_CSV_HEADERS, ...rows.map((r) => [
    r.slug, r.name, r.email, r.tag ?? "", r.chip?.label ?? "", r.blik ? "BLIK month" : "Card", r.cityName, r.phone, r.sinceLabel, r.duration,
    r.amountCents == null ? "" : (r.amountCents / 100).toFixed(2), r.next.main, r.strikePoints,
    r.canceledAt ? r.cancelLabel : "", r.cancelReason, r.comment,
  ])].map((l) => l.map(csvCell).join(","));
  return lines.join("\r\n") + "\r\n";
}
export { strikesLabel };

/* ── AMOUNTS TYPED IN ZŁ ───────────────────────────────────────────────────────────────────────────
 * 2 zł is Stripe's smallest charge in złoty, and the backend refuses a lower plan. THE UPPER LIMITS ARE OURS, to
 * catch a slip: 1,000 zł a month (five times the 199 zł on staging, so 1990 or 19900 is refused), 500 zł a fine. */
export const PLN_MIN = 200;
export const PRICE_MAX = 100_000;
export const FINE_MAX = 50_000;
/** "199", "199.50" or "199,50", with or without zł. Null for anything else. */
export function grosze(input: string): number | null {
  const m = /^(\d{1,7})(?:[.,](\d{1,2}))?$/.exec(input.trim().replace(/\s*(zł|zl|pln)$/i, ""));
  return m ? Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0")) : null;
}
export const typed = (g: number | null): string => (g == null ? "" : g % 100 ? (g / 100).toFixed(2) : String(g / 100));
function amountRefusal(what: "price" | "fine", max: number, g: number | null, current: number | null): string | null {
  if (g == null || !Number.isInteger(g)) return "Enter an amount in zł, like 199 or 199.50.";
  if (g < PLN_MIN) return `The ${what} must be at least ${zl(PLN_MIN)}.`;
  if (g > max) return `The ${what} must be at most ${zl(max)}. Check for a typo.`;
  return current != null && g === current ? `That is already the ${what}.` : null;
}
export const priceRefusalW = (g: number | null, current: number | null) => amountRefusal("price", PRICE_MAX, g, current);
export const fineRefusalW = (g: number | null, current: number | null) => amountRefusal("fine", FINE_MAX, g, current);
/** THE FIRST PRICE STARTS SELLING, so the caller must say it knows that. */
export function firstPriceRefusal(current: number | null, confirmed: boolean): string | null {
  if (current == null && !confirmed) return "Warsaw has no price yet, so saving one starts selling memberships. Confirm that first.";
  if (current != null && confirmed) return "Warsaw already has a price, so membership is already on. Reload the page and use Edit.";
  return null;
}
/** The name the plan gets in the Polish Stripe account. */
export const warsawPlanName = (now: Date, g: number) =>
  `${new Intl.DateTimeFormat("en-US", { timeZone: DEFAULT_TZ }).format(now)} ${typed(g)} PLN`;

/* ── BLIK MONTHS ───────────────────────────────────────────────────────────────────────────────── */
export type PaidMonth = { paidAt: string | null; cents: number; refundedCents: number | null };
export function monthsOf(rows: readonly Record<string, unknown>[], membershipId: number): PaidMonth[] {
  return rows.filter((m) => int(m.membershipId) === membershipId)
    .map((m) => ({ paidAt: str(m.paidAt), cents: int(m.amountCents) ?? 0, refundedCents: m.refundState === "UNKNOWN" ? null : int(m.refundedCents) }))
    .sort((a, b) => Date.parse(a.paidAt ?? "") - Date.parse(b.paidAt ?? ""));
}
/** "2 · Jan 20, Feb 20". */
export const monthsLabel = (m: readonly PaidMonth[], tz: string, now: number): string =>
  m.length ? `${m.length} · ${m.map((x) => dayNear(x.paidAt, tz, now)).join(", ")}` : "None";
/** What was kept: paid less refunded. Says so when Stripe's refunds could not be read. */
export function paidLabel(m: readonly PaidMonth[]): string {
  const gross = m.reduce((n, x) => n + x.cents, 0);
  return m.some((x) => x.refundedCents == null) ? `${zl(gross)} before refunds (refunds could not be read)`
    : `${zl(gross - m.reduce((n, x) => n + (x.refundedCents ?? 0), 0))} (net of refunds)`;
}

/* ── ENDING A MEMBERSHIP ───────────────────────────────────────────────────────────────────────── */
export function endCopy(r: WarsawRow, name: string, now: number): string {
  const first = name.split(" ")[0] || "This member";
  const paid = r.periodEnd && !isPastDueW(r) && !isWaiting(r) ? ` ${first} paid to ${dayNear(r.periodEnd, r.timeZone, now)} and is not refunded automatically.` : " Nothing is refunded automatically.";
  return `${isBlik(r) ? "" : "Cancels the card membership in Stripe immediately. "}Member pricing stops today.${paid}`;
}
export type WResult = { title: string; facts: Fact[]; allGood: boolean; note?: string };
/** WHAT THE BACKEND SAYS STRIPE DID, AND NOTHING MORE. `true` comes back only once Stripe has answered that the
 *  subscription ended. A refusal is a 409 MEMBERSHIP_NOT_ENDED, and nothing was changed. */
export type EndAnswer =
  | { kind: "ended"; gone: boolean | null }          // `gone`: the read-back; null when it could not be read
  | { kind: "nothing" }                               // `false`: no membership matched
  | { kind: "refused" }
  | { kind: "rejected"; message: string }
  | { kind: "unknown" };
export function endResult(a: EndAnswer, m: { blik: boolean; stripeId: string | null }): WResult {
  const ended = "Membership ended", not = "Membership not ended";
  if (a.kind === "ended") {
    const md: Fact = a.gone === false ? { who: "MatchDay", state: "bad", text: "Said it ended, but the player's record still lists it. Check before trying again." }
      : { who: "MatchDay", state: a.gone ? "ok" : "unknown", text: a.gone ? "Ended · reason saved" : "Said it ended, but the player's record could not be read back." };
    const st: Fact = m.blik ? { who: "Stripe", state: "absent", text: "Nothing to cancel: a BLIK month never renews" }
      : { who: "Stripe", state: "ok", text: "Confirmed the cancel · no more charges" };
    return { title: a.gone === false ? not : ended, facts: [md, st], allGood: a.gone === true };
  }
  if (a.kind === "refused") return {
    title: not, allGood: false,
    facts: [{ who: "MatchDay", state: "absent", text: "Still active · nothing was changed" }, { who: "Stripe", state: "bad", text: "Did not confirm the cancel · still charging" }],
    note: `This member is still active and still being charged. Try again, or cancel ${m.stripeId ? shortId(m.stripeId) : "the subscription"} in the Polish Stripe account. Logged to Change Log.`,
  };
  if (a.kind === "unknown") return {
    title: "Not known if it ended", allGood: false,
    facts: [{ who: "MatchDay", state: "unknown", text: "No clear answer. Reload and check the member before trying again." }],
  };
  return { title: not, allGood: false, facts: [{ who: "MatchDay", state: "bad", text: a.kind === "nothing" ? "Found no membership to end. Nothing was changed." : a.message }] };
}
export const shortId = (id: string) => (id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-3)}` : id);
/** The refusal inside a rejected write's body, read from its error code. The body may be cut short, so no JSON.parse. */
export const isStripeRefusal = (status: number, body: string): boolean => status === 409 && /"errorCode"\s*:\s*"MEMBERSHIP_NOT_ENDED"/.test(body);

/** A card member's price change. MatchDay's row is read back. MatchDay does not pass on a Stripe refusal for this
 *  one (updateUserSubscriptionPrice, subscriptions.service.ts:1666 at 4d24b12f), so Stripe is never claimed. */
export function memberPriceResult(cents: number, readBack: number | null): WResult {
  if (readBack === null) return { title: "Not known if the price changed", allGood: false, facts: [{ who: "MatchDay", state: "unknown", text: "The member could not be read back. Check before trying again." }] };
  if (readBack !== cents) return { title: "Price not changed", allGood: false, facts: [{ who: "MatchDay", state: "bad", text: `Reported success, but the price is still ${zl(readBack)}.` }] };
  return { title: "Price changed", allGood: false,
    facts: [{ who: "MatchDay", state: "ok", text: `Price now ${zl(cents)}, from the next charge` },
      { who: "Stripe", state: "unknown", text: "MatchDay does not say whether Stripe took the new price" }],
    note: "Logged to Change Log. Check the next charge in the Polish Stripe account." };
}
/** The city's price and fine: one fact, MatchDay's own record read back. `first` is the price that turned it on. */
export function cityResult(what: "price" | "fine", cents: number, landed: boolean | null, first: boolean): WResult {
  const label = what === "price" ? "Member price" : "Strike fine";
  if (landed !== true) return { title: `${label} not ${landed === null ? "confirmed" : "changed"}`, allGood: false, facts: [{ who: "MatchDay", state: landed === null ? "unknown" : "bad",
    text: landed === null ? "The setting could not be read back. Check before trying again." : "Reported success, but the setting did not change." }] };
  return { title: what === "price" && first ? "Warsaw membership is on" : `${label} ${first ? "set" : "changed"}`, allGood: true,
    facts: [{ who: "MatchDay", state: "ok", text: `${label} now ${zl(cents)}${what === "price" ? " · new signups and new BLIK months only" : ""}` }] };
}
