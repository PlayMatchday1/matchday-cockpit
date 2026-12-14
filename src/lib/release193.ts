/* 1.93 (WAITLISTS, NEW CHARGING, TOURNAMENT SPOTS) ON THE CLUBHOUSE'S MATCH SCREENS.
 *
 * Read-only model. Every field below is one the 1.93 backend sends; none of it is on the production
 * API yet (backend-193, branch feature/1.93-waitlists). On today's API the keys are ABSENT, and
 * absent is how the screens know to say "not on this backend yet" instead of showing an empty list
 * that looks like "nobody is holding a spot".
 *
 * SOURCES (backend-193, apps/api/src):
 *   GET admin/matches/:id  -> `holds` (matches.service.ts holdsForAdmin, :4191): booking_holds rows,
 *                             newest first, empty on a match without hold rules. Amounts in CENTS.
 *                          -> `holdRules`, `holdState` (matches columns, docs/1.93-plan.md §3.2)
 *                          -> `tournamentCheck` { spots, twoTeamMax, splits, message } | null (§5.7)
 *   Tournament made        -> tournament.service.ts fill(), :301:
 *                             teamSize = max((twoTeamMax + spots) / 4, maxTeamSize4Team ?? 0),
 *                             and the match opens 4 x teamSize spots at once (§19.4, D15).
 */

export type AdminHold = {
  id: number; userId: number; kind: "SPOT" | "TOURNAMENT" | string; state: string;
  userMatchId: number | null; guestUserMatchIds?: number[] | null;
  subtotal: number; creditAmount: number; cardAmount: number; serviceFee: number; holdAmount: number;
  currency?: string | null; paymentIntentId?: string | null;
  placeHoldAt?: string | null; fixCardBy?: string | null; captureBefore?: string | null;
  leftAt?: string | null; capturedAt?: string | null; releasedAt?: string | null;
  releaseReason?: string | null; lastError?: string | null; createdAt?: string | null;
};

export type TournamentCheck = { spots: number; twoTeamMax: number; splits: boolean; message: string | null };

/* ── TOURNAMENT SPOTS: WHAT THE 4-TEAM BOX OPENS ─────────────────────────────────────────────── */

export type TournamentLine = {
  /** The tournament number: the 2-team max plus the tournament spots (24 + 4 = 28). */
  at: number;
  /** What 1.93 opens when the tournament makes: 4 x max(at / 4, the box). */
  opens: number;
  text: string;
  /** The box holds a number that reads as a TOTAL (everything the Clubhouse and Retool have
   *  written so far: 40, 36, 28 ...), and 1.93 multiplies it by 4. Null when there is no clash. */
  clash: string | null;
};

/** Null when the match has no tournament spots (tournamentCheck null or absent) or they do not
 *  split into 4 teams (the backend's own message is shown instead, by the caller). */
export function tournamentLine(twoTeamMax: unknown, box: unknown, check: TournamentCheck | null | undefined): TournamentLine | null {
  if (!check || !check.splits) return null;
  const two = Number(twoTeamMax);
  const spots = Number(check.spots);
  if (!Number.isFinite(two) || !Number.isFinite(spots) || spots <= 0) return null;
  const at = two + spots;
  const v = box === "" || box == null ? 0 : Number(box);
  const per = Math.max(at / 4, Number.isFinite(v) ? v : 0);
  const opens = 4 * per;
  const text = v > 0 && opens > at
    ? `At ${at} the tournament makes, and every spot up to 4 × ${v} = ${opens} opens. 0 or empty: it stays at ${at}.`
    : `At ${at} the tournament makes. With this box at 0 or empty it stays at ${at}; a number here opens every spot up to 4 times it.`;
  /* THE CLASH. Production stores this column as a total (docs/matchday-api-facts.md "Capacity
   * model"; prod 17256 = 40 for four teams of ten; the production backend's autoBumpMatch compares
   * it with maxPlayerCount). A value of at least the tournament number is a total by any reading. */
  const clash = v >= at
    ? `This box has always held a total (${v} = 4 × ${Math.round((v / 4) * 10) / 10}). The 1.93 backend reads it as players per team, so this match would open ${opens} spots.`
    : null;
  return { at, opens, text, clash };
}

/* ── HOLDS: WHO IS HOLDING WHAT, AND WERE THEY CHARGED ───────────────────────────────────────── */

export type Tone = "ok" | "warn" | "bad" | "muted";
export type HoldRow = {
  id: number; userId: number; who: string;
  /** Where the hold sits: a booked spot, the full-match waitlist, or the tournament spots. */
  place: "Spot" | "Waitlist" | "Tournament spots";
  status: string; tone: Tone;
  /** The answer to "was I charged?": Charged / Refunded / Not charged / Charging. */
  charged: "Charged" | "Refunded" | "Refund on the way" | "Charging" | "Not charged";
  /** Extra detail for the status (fix-by, hold date, release reason, the left-late time). */
  detail: string | null;
  spots: number;
  card: number; credit: number; fee: number; total: number; subtotal: number;
  paymentIntentId: string | null;
};

/** Where a hold sits. A hold with no booked row is a WAITING one; the backend's admin answer does
 *  not say which waitlist entry it belongs to (waitlistEntryId is not selected), so SPOT with no row
 *  is read as the full-match waitlist and TOURNAMENT with no row as the tournament spots. */
export function holdPlace(h: Pick<AdminHold, "kind" | "userMatchId">): HoldRow["place"] {
  if (h.userMatchId != null) return "Spot";
  return h.kind === "TOURNAMENT" ? "Tournament spots" : "Waitlist";
}

const RELEASE_WORDS: Record<string, string> = {
  LEFT_FREE: "left before free cancellation ended",
  MATCH_SHORT: "match did not reach its minimum",
  MATCH_CANCELLED: "match cancelled",
  TOURNAMENT_CLOSED: "tournament spots closed",
  CAPTURE_FAILED: "the charge failed",
  CARD_NOT_FIXED: "card not fixed in time",
};

export function holdRow(h: AdminHold, who: string, fmtTime: (iso: string) => string): HoldRow {
  const t = (iso: string | null | undefined) => (iso ? fmtTime(iso) : null);
  let status: string, tone: Tone, charged: HoldRow["charged"], detail: string | null = null;
  switch (h.state) {
    case "HELD":
      status = h.holdAmount > 0 ? "Held" : "Held (credit only)"; tone = "ok"; charged = "Not charged"; break;
    case "PENDING_CONFIRM":
      status = "Payment not finished"; tone = "muted"; charged = "Not charged"; break;
    case "CARD_SAVED":
      status = "Card saved"; tone = "ok"; charged = "Not charged";
      detail = h.placeHoldAt ? `hold placed ${t(h.placeHoldAt)}` : null; break;
    case "CARD_FIX_NEEDED":
      status = "Card problem"; tone = "bad"; charged = "Not charged";
      detail = h.fixCardBy ? `fix by ${t(h.fixCardBy)}` : "no time limit (waitlist)"; break;
    case "FAILED":
      status = "Card problem"; tone = "bad"; charged = "Not charged"; detail = "the hold failed"; break;
    case "CAPTURING":
      status = "Charging"; tone = "warn"; charged = "Charging"; break;
    case "CAPTURED":
      status = "Charged"; tone = "ok"; charged = "Charged"; detail = h.capturedAt ? t(h.capturedAt) : null; break;
    case "RELEASING":
      status = "Releasing"; tone = "muted"; charged = "Not charged"; break;
    case "RELEASED":
      status = "Released"; tone = "muted"; charged = "Not charged"; break;
    case "REFUNDING":
      status = "Refunding"; tone = "warn"; charged = "Refund on the way"; break;
    case "REFUNDED":
      status = "Refunded"; tone = "muted"; charged = "Refunded"; break;
    default:
      status = h.state; tone = "muted"; charged = "Not charged";
  }
  if ((h.state === "RELEASING" || h.state === "RELEASED" || h.state === "REFUNDING" || h.state === "REFUNDED") && h.releaseReason) {
    detail = RELEASE_WORDS[h.releaseReason] ?? h.releaseReason.toLowerCase().replace(/_/g, " ");
  }
  // A late leaver's hold is kept, and captured if the match makes (plan §19.1)
  if (h.leftAt) detail = [detail, `left ${t(h.leftAt)}, kept until the match is made or cancelled`].filter(Boolean).join(" · ");
  return {
    id: h.id, userId: h.userId, who, place: holdPlace(h), status, tone, charged, detail,
    spots: 1 + (h.guestUserMatchIds?.length ?? 0),
    card: h.cardAmount, credit: h.creditAmount, fee: h.serviceFee, total: h.holdAmount, subtotal: h.subtotal,
    paymentIntentId: h.paymentIntentId ?? null,
  };
}

/** The holds as the screen orders them: booked spots, then the waitlist, then the tournament
 *  spots; inside each, the backend's order (newest first). */
export function holdRows(holds: AdminHold[], nameOf: (userId: number) => string, fmtTime: (iso: string) => string): HoldRow[] {
  const rank: Record<HoldRow["place"], number> = { Spot: 0, Waitlist: 1, "Tournament spots": 2 };
  return holds
    .map((h, i) => ({ r: holdRow(h, nameOf(h.userId), fmtTime), i }))
    .sort((a, b) => rank[a.r.place] - rank[b.r.place] || a.i - b.i)
    .map((x) => x.r);
}

/** Time in the match's own zone, as "Sat Dec 13, 6:00 PM". These are TRUE UTC instants (Prisma
 *  timestamps), not the match's wall-clock startDate. */
export function holdTimeFormatter(timeZone: string): (iso: string) => string {
  const f = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? iso : f.format(d); };
}
