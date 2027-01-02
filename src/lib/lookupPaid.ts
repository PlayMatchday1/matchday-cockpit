/* PLAYER LOOKUP 2.0: THE PAID COLUMN AND THE "CHECKOUT NOT FINISHED" RULE (Ryan, 2026-12-09).
 *
 * Pure, so the rule can be read in one place and the page and any later surface say the same thing.
 *
 * WHAT IT NEVER SAYS. "Credited": nothing we can read ties a credit to a cancelled match, so a row
 * reports what was paid for the spot, the credit USED at checkout, and the refunded flag, nothing
 * else. "$0.00" for an unknown price: null is unknown and says so in words.
 *
 * WAITING IS NOT A MATCH. paidStatus WAITING is a checkout that never settled (CLAUDE.md, the
 * roster population). It is not played and not upcoming; the page shows it only under All. */

import { accountMoney } from "@/lib/cityAccount";
import type { HistoryRow } from "@/lib/matchHistory";

export const isUnfinished = (r: Pick<HistoryRow, "paidStatus">): boolean => r.paidStatus === "WAITING";

/* KNOWN CODES GET A FRIENDLY NAME; anything else shows as the code itself.
 * Starting 11 is an Offer, not a promo code (docs/matchday-api-facts.md, 2026-11-25): its bookings
 * carry no code at all, so this branch only fires if a code is ever named for it. */
export function promoLabel(code: string): string {
  const c = code.trim();
  if (c.toUpperCase() === "FIRST-MATCH-AUTO") return "Free first match";
  if (/^STARTING[\s_-]?11\b/i.test(c)) return "Starting 11";
  return c;
}

export type PaidRow = Pick<HistoryRow, "price" | "credit" | "charge" | "paidStatus" | "isFirstMatch" | "promoCode" | "promocodeId" | "refunded" | "where">;

export function paidLabel(r: PaidRow, opts: { member: boolean }): string {
  if (isUnfinished(r)) return "Not paid";
  const parts: string[] = [];
  // In the match city's currency (lib/cityAccount): "$12.99", or "49.00 zł" in Warsaw.
  const usd = (cents: number) => accountMoney(cents, r.where?.account);
  const price = r.price ?? null;
  const credit = r.credit ?? 0;

  // What kind of spot it was.
  let kind: string | null = null;
  if (r.promoCode) kind = promoLabel(r.promoCode);
  else if (r.promocodeId != null) kind = `Code ${r.promocodeId}`;
  else if (r.isFirstMatch === true && (price ?? 0) === 0) kind = "Free first match";
  else if (r.paidStatus === "FREE") kind = opts.member ? "Member" : "Free";

  // What money moved. A Stripe charge is what the card was actually charged, so it leads.
  let amount: string | null = null;
  if (r.charge) {
    amount = r.charge.status === "succeeded" ? usd(r.charge.amount) : `${usd(r.charge.amount)} ${r.charge.status}`;
    if (credit > 0) amount += ` + ${usd(credit)} credit`;
  } else if (credit > 0) {
    amount = price != null && price > credit ? `${usd(price - credit)} + ${usd(credit)} credit` : `${usd(credit)} credit`;
  } else if (price != null && price > 0) {
    amount = usd(price);
  }

  if (kind) parts.push(kind);
  if (amount) parts.push(amount);
  if (!parts.length) parts.push(price === 0 ? "$0.00, no code" : "Amount not recorded");
  if (r.refunded === true) parts.push("Refunded");
  return parts.join(" · ");
}
