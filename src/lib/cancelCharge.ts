// IS A CANCELLED MATCH CHARGED BY THE FIELD? (Ryan, 2026-12-07). Pure; the server reads live in
// cancelChargeServer.ts (GET /api/finance/cancel-charges) and useFinanceData applies this once, at load.
//
// THE RULE. A cancelled match is charged only when its cancel reason is Not enough players
// (cancelReasons.ts: a reason staff saved, or MatchDay's own auto-cancel) AND its venue is set to
// bill cancelled matches (fin_venues.charge_on_cancel, still checked where the cost is counted).
// Every other reason, Slate change, Weather, Facility, Manager, Other and Unknown (no reason saved
// and none worked out), is never charged. A cancel whose reason could not be read is not charged.
//
// THE ONE-OFF. A row in fin_match_charge_overrides (0280) says what the field actually did for one
// match, with a reason, and wins over the rule in either direction. It does not touch the venue.
//
// WHY: Round Rock 20642 (Fri Nov 13 2026, 8:00 PM) was a slate change the field never billed, and
// Field Costs showed it as "cancelled, charged" $77 because Round Rock bills cancelled matches.

import type { CancelReason } from "./cancelReasons";

export type MatchChargeOverride = { charged: boolean; reason: string; by: string; at: string };

export type CancelChargeInfo = {
  reason: CancelReason;
  /** True when staff saved the reason; false when it was worked out at read time. */
  stored: boolean;
  note: string | null;
  override: MatchChargeOverride | null;
};

/** Before the venue's own setting, which the cost functions still apply. */
export function cancelIsCharged(info: CancelChargeInfo | null | undefined): boolean {
  if (!info) return false;
  if (info.override) return info.override.charged;
  return info.reason === "players";
}

/** The cancelled matches split into the ones the rule (or a one-off) charges and the rest. */
export function splitCancelled<T extends { id: string }>(
  all: readonly T[], charges: Record<string, CancelChargeInfo>,
): { charged: T[]; uncharged: T[] } {
  const charged: T[] = [], uncharged: T[] = [];
  for (const s of all) (cancelIsCharged(charges[s.id]) ? charged : uncharged).push(s);
  return { charged, uncharged };
}

export const CHARGE_REASON_MAX = 280;

/** The reason a one-off carries, checked: null when fine, else the sentence to show. */
export function chargeReasonProblem(reason: unknown): string | null {
  const r = typeof reason === "string" ? reason.trim() : "";
  if (!r) return "Give a short reason.";
  if (r.length > CHARGE_REASON_MAX) return `Keep the reason under ${CHARGE_REASON_MAX} characters.`;
  return null;
}
