/* THE STAFF APP'S MATCH SHEET (Ryan, 2026-12-31; Figma 23793:62): the two things it draws that the Gameday row did
 * not carry. No "server-only": pure, so the suite reads it.
 *
 * MANAGERS: one row per manager on the match, in the match editor's own two slots, with what the match pays each.
 * The pay is Manager Pay's own rule (managerPayCompute.payAmount: the capacity and whether it is co-managed), so
 * the sheet, the Manager Schedule and the payroll cannot say different numbers. A cancelled match pays nothing.
 *
 * WAITLIST: the people waiting, in MatchDay's own order, with the phone as the panel shows it and as it copies
 * (waitlistModel). Nothing else of the holds view leaves here. */
import { payAmount } from "./managerPayCompute";
import { checkDiscountWrites, DISCOUNTED_PRICE_KEY, hasDiscountSupport, priceMovedRefusal, pricePair, type PricePair } from "./matchDiscount";
import { phoneShown, phoneToCopy, type WaitlistRow } from "./waitlistModel";

type Row = Record<string, unknown>;
export type SheetManager = { slot: "managerId" | "secondManagerId"; id: number; name: string; pay: number };

const person = (v: unknown): { id: number | null; name: string | null } => {
  const r = v && typeof v === "object" ? (v as Row) : null;
  const id = r && Number.isInteger(Number(r.id)) && r.id != null ? Number(r.id) : null;
  return { id, name: r ? [r.firstName, r.lastName].filter((x) => typeof x === "string" && x.trim()).join(" ").trim() || null : null };
};

/** The managers on a match row as MatchDay sends it (the admin list row or the one-match read). */
export function sheetManagers(match: Row): SheetManager[] {
  const idOf = (key: string, p: { id: number | null }) => (Number.isInteger(Number(match[key])) && match[key] != null ? Number(match[key]) : p.id);
  const first = person(match.manager), second = person(match.secondManager);
  const a = idOf("managerId", first), b = idOf("secondManagerId", second);
  const max = match.maxPlayerCount == null ? null : Number(match.maxPlayerCount);
  const pay = match.isCancelled === true ? 0 : payAmount(Number.isFinite(max as number) ? max : null, a != null && b != null);
  const out: SheetManager[] = [];
  if (a != null) out.push({ slot: "managerId", id: a, name: first.name ?? `Manager ${a}`, pay });
  if (b != null) out.push({ slot: "secondManagerId", id: b, name: second.name ?? `Manager ${b}`, pay });
  return out;
}

export type SheetWaiting = { position: number; name: string; phone: string | null; phoneCopy: string | null; spots: number };
export const sheetWaitlist = (rows: readonly WaitlistRow[]): SheetWaiting[] =>
  rows.map((r) => ({ position: r.position, name: r.name, phone: phoneShown(r.phone), phoneCopy: phoneToCopy(r.phone), spots: r.spots }));

/* THE PRICE CARD (Figma 23813:62; 2027-01-01). The prices as MatchDay holds them, and only where its API has
 * discounts: no key, and the phone draws no control. Every rule about an amount is matchDiscount.ts's. */
export const sheetPrice = (match: Row): PricePair | null => (hasDiscountSupport(match) ? pricePair(match) : null);

/** Why a discount cannot be set, changed or cleared from the sheet, or null. Checked before ANY write of the save:
 *  a cancelled or ended match (endDateUtc is TRUE UTC), the price moved since staff saw it, then the same check
 *  the match editor's own save makes. */
export function sheetDiscountRefusal(want: number | null, seen: PricePair, match: Row, nowMs: number): { status: number; error: string; priceChanged?: true } | null {
  if (match.isCancelled === true) return { status: 409, error: "This match is cancelled, so its price can't be changed. Nothing was saved." };
  const end = typeof match.endDateUtc === "string" ? Date.parse(match.endDateUtc) : Number.NaN;
  if (Number.isFinite(end) && nowMs >= end) return { status: 409, error: "This match has ended, so its price can't be changed. Nothing was saved." };
  if (hasDiscountSupport(match)) {
    const moved = priceMovedRefusal(seen, match);
    if (moved) return { ...moved, priceChanged: true };
    if (want !== null && !(Number(match.registrationPrice) > 0)) return { status: 400, error: "This match is free, so it can't have a discounted price. Nothing was saved." };
  }
  const bad = checkDiscountWrites({ [DISCOUNTED_PRICE_KEY]: want }, match);
  return bad ? { status: bad.status, error: bad.error } : null;
}
