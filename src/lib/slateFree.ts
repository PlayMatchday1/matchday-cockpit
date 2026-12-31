/* SLATE REVIEW'S FREE COLUMN, SPLIT BY WHY THE SPOT COST NOTHING (Ryan, 2026-12-17). PURE, no I/O.
 *
 * Free is a real player's own spot that took no cash. Members never count as Free, whatever their plan
 * ($0 staff memberships and $1 a month plans included): their spot is the membership's. The kinds:
 *   offer       an Offer campaign (Starting 11 and the like) priced the player's own spot at $0. The
 *               booking carries no offer id (facts doc, 2026-11-25), so the campaign is inferred: a
 *               named-list campaign the player is on, else a live free-match campaign covering the
 *               match. With campaigns readable and none fitting, the spot is "other".
 *   firstMatch  promo FIRST-MATCH-AUTO, the automatic free first match.
 *   promo       any other promo code that took the spot to $0, by code.
 *   staff       a FREE spot with no membership behind it: a staff or manager account, or a player staff
 *               added free (MatchDay books both through joinFreeMatch).
 *   other       a $0 spot none of the above explains (a $0 match, or an offer-shaped spot no campaign fits).
 * Paid: cash, credits (whole or part; the Credits column shows them, Ryan 2026-12-17), guests (their host
 * pays), members. Free + Paid = spots, as before.
 *
 * THE OFFERS come from GET /admin/offers/page (one read per report build). "N used this week" is counted
 * here from our rows, the one split the backend does not give (facts doc, 2026-11-25). */

import type { FreeKind } from "./lastWeekByCityView";
export type { FreeKind };
export const FREE_KIND_LABEL: Record<FreeKind, string> = {
  offer: "Offer", firstMatch: "First match", promo: "Promo", staff: "Staff", other: "Other",
};
export const FIRST_MATCH_CODE = "FIRST-MATCH-AUTO";

/** What the report needs of an Offers campaign. */
export type OfferLite = {
  id: number; name: string; dealType: string; dealAmount: number; audienceMode: string; playerIds: number[];
  appliesFieldIds: number[]; matchIds: number[]; startsLocal: string; endsLocal: string | null;
  launchedAt: string | null; status: string; granted: number | null;
};

/** A campaign from GET /admin/offers/page cut down to what the report reads. */
export function toOfferLite(c: {
  id: number; name: string; dealType: string; dealAmount: number; audienceMode: string; playerIds?: number[] | null;
  appliesFieldIds?: number[] | null; matchIds?: number[] | null; startsLocal: string; endsLocal: string | null;
  launchedAt: string | null; status: string; results?: { granted?: number | null } | null;
}): OfferLite {
  return { id: c.id, name: c.name, dealType: c.dealType, dealAmount: Number(c.dealAmount) || 0, audienceMode: c.audienceMode,
    playerIds: c.playerIds ?? [], appliesFieldIds: c.appliesFieldIds ?? [], matchIds: c.matchIds ?? [], startsLocal: c.startsLocal,
    endsLocal: c.endsLocal, launchedAt: c.launchedAt, status: c.status, granted: c.results?.granted ?? null };
}

/** "12/01 Scissortail Park - Starting 11 December" -> "Starting 11 December": the date prefix and the
 *  "where -" prefix staff put on campaign names are dropped. */
export function offerShortName(name: string): string {
  const s = name.replace(/^\s*\d{1,2}\/\d{1,2}(\/\d{2,4})?\s+/, "").trim();
  const i = s.indexOf(" - ");
  const rest = i >= 0 ? s.slice(i + 3).trim() : s;
  return rest || s || name;
}

/** Can this campaign take a spot to $0? FREE_MATCH, SET_PRICE 0, PERCENT_OFF 100, or any AMOUNT_OFF. */
export const offerCanZero = (o: OfferLite) =>
  o.dealType === "FREE_MATCH" || (o.dealType === "SET_PRICE" && Number(o.dealAmount) === 0)
  || (o.dealType === "PERCENT_OFF" && Number(o.dealAmount) >= 100) || o.dealType === "AMOUNT_OFF";

/** Launched, not an announcement, and running at some point in [fromLocal, toLocal] (wall clock, "YYYY-MM-DD HH:MM"). */
export function offerLiveIn(o: OfferLite, fromLocal: string, toLocal: string): boolean {
  if (!o.launchedAt || o.status === "DRAFT" || o.dealType === "NONE") return false;
  const start = (o.startsLocal ?? "").slice(0, 16), end = o.endsLocal ? o.endsLocal.slice(0, 16) : null;
  return start <= toLocal && (end == null || end >= fromLocal);
}

/** The field limit or match limit admits this match. Empty limits admit anything. */
export const offerAppliesTo = (o: OfferLite, fieldId: number | null, matchId: number) =>
  ((o.matchIds ?? []).length === 0 || o.matchIds.includes(matchId))
  && ((o.appliesFieldIds ?? []).length === 0 || (fieldId != null && o.appliesFieldIds.includes(fieldId)));

/** The campaign that most likely priced this spot at $0, or null. A named list naming the player wins. */
export function attributeOffer(offers: OfferLite[], userId: number, fieldId: number | null, matchId: number, matchLocal: string): OfferLite | null {
  const fits = offers.filter((o) => offerCanZero(o) && offerLiveIn(o, matchLocal, matchLocal) && offerAppliesTo(o, fieldId, matchId));
  return fits.find((o) => o.audienceMode === "PLAYERS" && (o.playerIds ?? []).includes(userId))
    ?? fits.find((o) => o.audienceMode !== "PLAYERS") ?? null;
}

/** One roster row, as the report reads it. */
export type SpotRow = {
  userId: number; userType: string | null; paidStatus: string | null; amount: number; creditAmount: number;
  promoCode: string | null; isMember: boolean; guestsTimesPrice: number;
};
export type SpotMatch = { id: number; fieldId: number | null; local: string; listPrice: number; freeForMembers: boolean };
export type SpotVerdict = { free: false } | { free: true; kind: FreeKind; label: string; offerId?: number };

/* WHAT A HOST'S GUESTS COST, so the rest of the booking's amount is the host's own spot (Ryan, 2026-12-31).
 * It was guests x the match's price TODAY. A discount set or cleared after the booking made that wrong both
 * ways: a host and two guests at a discounted $8 ($24) on a match back at $12 left nothing for the host and
 * read Free; a host free by an offer with one $12 guest on a match now at $8 left $4 and read Paid.
 * Decided from what was paid. `others` are the match's other known prices: its normal price while a discount
 * is on, and the discounted and normal prices change_log records for it (matchDiscount.ts).
 *   the amount fits today's price (host and guests, or guests only)   today's answer, untouched
 *   no other price is known                                           today's answer, untouched
 *   it is exactly (1 + guests) x another known price                  everyone paid that price
 *   it is exactly guests x another known price                        the guests paid, the host did not
 *   it fits both readings, or neither                                 today's answer: nothing is guessed */
export function guestsShareCents(amount: number, guests: number, listPrice: number, others: readonly number[] | null | undefined): number {
  const today = guests * listPrice;
  if (guests <= 0 || !others || others.length === 0) return today;
  if (amount === (1 + guests) * listPrice || amount === today) return today;
  const known = [...new Set(others)].filter((p) => p > 0 && p !== listPrice);
  const all = known.filter((p) => amount === (1 + guests) * p), guestsOnly = known.filter((p) => amount === guests * p);
  if (all.length > 0 && guestsOnly.length === 0) return guests * all[0];
  if (guestsOnly.length > 0 && all.length === 0) return amount;
  return today;
}

/** Free or paid, and if free, why. offers null: the campaigns could not be read. */
export function classifySpot(r: SpotRow, m: SpotMatch, offers: OfferLite[] | null): SpotVerdict {
  if (r.userType !== "PLAYER") return { free: false };               // guests (paid by the host) and additional spots
  if (r.paidStatus === "FREE") return r.isMember ? { free: false } : { free: true, kind: "staff", label: FREE_KIND_LABEL.staff };
  if (r.creditAmount > 0) return { free: false };                     // credits are paid (the Credits column), not Free
  const own = r.amount - r.guestsTimesPrice;
  if (own > 0) return { free: false };
  if (r.promoCode) return r.promoCode === FIRST_MATCH_CODE
    ? { free: true, kind: "firstMatch", label: FREE_KIND_LABEL.firstMatch }
    : { free: true, kind: "promo", label: `Promo ${r.promoCode}` };
  if (r.isMember && m.freeForMembers) return { free: false };        // a member host who paid only for guests
  if (m.listPrice <= 0) return { free: true, kind: "other", label: "Other ($0 match)" };
  if (offers == null) return { free: true, kind: "offer", label: "Offer (offers not readable)" };
  const o = attributeOffer(offers, r.userId, m.fieldId, m.id, m.local);
  return o ? { free: true, kind: "offer", label: `Offer ${offerShortName(o.name)}`, offerId: o.id }
    : { free: true, kind: "other", label: "Other (no promo, credit, offer or membership found)" };
}

/** "Offer: Starting 11 December, 30 players, 4 used this week" (Ryan's wording). */
export function offerNoteLine(o: OfferLite, usedThisWeek: number): string {
  const players = o.audienceMode === "PLAYERS" ? (o.playerIds ?? []).length : o.granted;
  const who = players == null ? "" : `, ${players} player${players === 1 ? "" : "s"}`;
  return `Offer: ${offerShortName(o.name)}${who}, ${usedThisWeek} used this week`;
}
