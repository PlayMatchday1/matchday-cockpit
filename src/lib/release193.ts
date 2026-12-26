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
 *                          -> `tournamentCheck` { spots, twoTeamMax, splits, message } | null: whether the
 *                             match's numbers make a tournament (tournament-rules.ts :91). `spots` is the
 *                             tournament list's size, minPlayers4Team less maxTeamSize2Team; null when
 *                             minPlayers4Team is not set.
 */

export type AdminHold = {
  id: number; userId: number; kind: "SPOT" | "TOURNAMENT" | string; state: string;
  userMatchId: number | null; guestUserMatchIds?: number[] | null;
  subtotal: number; creditAmount: number; cardAmount: number; serviceFee: number; holdAmount: number;
  currency?: string | null; paymentIntentId?: string | null;
  placeHoldAt?: string | null; fixCardBy?: string | null; captureBefore?: string | null;
  leftAt?: string | null; capturedAt?: string | null; releasedAt?: string | null;
  releaseReason?: string | null; lastError?: string | null; createdAt?: string | null;
  /** The backend's own reading of the hold for staff (staff-holds.service.ts staffHoldStatus). ABSENT on an API
   *  that does not send it yet (production, 2026-12-27): the label then comes from `state`, as before. */
  staffStatus?: string | null;
};

export type TournamentCheck = { spots: number; twoTeamMax: number; splits: boolean; message: string | null };

/* ── THE TOURNAMENT LINE: WHEN THIS MATCH BECOMES ONE ────────────────────────────────────────────
 * Since 2026-12-16 (backend-193 tournament-rules.ts): a match becomes a tournament when it reaches
 * Min players, 4 teams (minPlayers4Team, a total) by 90 minutes before kickoff, and then fills up to
 * Max spots, 4 teams (a total, at least the minimum). Empty minimum: no tournament. It also needs auto
 * bump on and the 1.93 rules (tournamentCapable, :117). The older model (tournamentSpots, and a 4-team
 * box read as players per team and multiplied by 4) is gone from the backend and from here.
 * "Not a tournament" on: never a tournament, whatever the numbers say (backend 3629e424: no bump, no list).
 * Worked out from the boxes as they stand. It does NOT judge the numbers: that is the backend's rule,
 * shown from tournamentCheck.message and from a refused save. */
export function tournamentLine(min4: unknown, max4: unknown, on: { isAutoBump: unknown; holdRules: unknown; notTournament?: unknown }): string {
  if (on.notTournament === true) return "No tournament: Not a tournament is on, so this match is never bumped to one.";
  const n = min4 === "" || min4 == null ? null : Number(min4);
  if (n === null || !Number.isFinite(n)) return "No tournament: Min players, 4 teams is empty.";
  const top = max4 === "" || max4 == null ? 0 : Number(max4);
  let text = `This match becomes a tournament when it reaches ${n} players by 90 minutes before kickoff`;
  text += Number.isFinite(top) && top > 0 ? `, and can then fill up to ${top} (Max spots, 4 teams).` : ". Max spots, 4 teams is not set.";
  if (on.isAutoBump !== true) text += " Only with auto bump on: it is off.";
  if (on.holdRules === false) text += " Only on a match on the 1.93 rules: this one is on today's rules.";
  return text;
}

/* ── HOLDS: WHO IS HOLDING WHAT, AND WERE THEY CHARGED ───────────────────────────────────────── */

export type Tone = "ok" | "warn" | "bad" | "muted";
export type HoldRow = {
  id: number; userId: number; who: string;
  /** Where the hold sits: a booked spot, the full-match waitlist, or the tournament spots. */
  place: "Spot" | "Waitlist" | "Tournament spots";
  status: string; tone: Tone;
  /** The answer to "was I charged?": Charged / Credited / Refunded / Not charged / Charging. */
  charged: "Charged" | "Credited" | "Refunded" | "Refund on the way" | "Charging" | "Not charged";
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

/* THE LABEL COMES FROM staffStatus WHERE THE API SENDS IT (Ryan, 2026-12-27). A player whose price came back as
 * MatchDay credit keeps a hold in state CAPTURED, so `state` alone read "Charged"; staffStatus says CREDITED.
 * Each value reads with the words `state` already had here, except the three that `state` cannot tell apart:
 * CREDITED, LEFT_CHARGED and LEFT_HOLD_KEPT. A missing value, or one not listed, falls back to `state`. */
const STAFF_STATUS_AS: Record<string, string> = {
  PAYING: "PENDING_CONFIRM", CARD_SAVED: "CARD_SAVED", CARD_PROBLEM: "CARD_FIX_NEEDED", HELD: "HELD",
  LEFT_HOLD_KEPT: "LEFT_HOLD_KEPT", CHARGING: "CAPTURING", CHARGED: "CAPTURED", LEFT_CHARGED: "LEFT_CHARGED",
  RELEASING: "RELEASING", RELEASED: "RELEASED", REFUNDING: "REFUNDING", REFUNDED: "REFUNDED",
  CREDITED: "CREDITED", FAILED: "FAILED",
};

export function holdRow(h: AdminHold, who: string, fmtTime: (iso: string) => string): HoldRow {
  const t = (iso: string | null | undefined) => (iso ? fmtTime(iso) : null);
  let status: string, tone: Tone, charged: HoldRow["charged"], detail: string | null = null;
  const reads = (h.staffStatus && STAFF_STATUS_AS[h.staffStatus]) || h.state;
  switch (reads) {
    case "CREDITED":
      status = "Credited"; tone = "muted"; charged = "Credited"; detail = h.capturedAt ? `charged ${t(h.capturedAt)}` : null; break;
    case "LEFT_CHARGED":
      status = "Left, charged"; tone = "ok"; charged = "Charged"; detail = h.capturedAt ? t(h.capturedAt) : null; break;
    case "LEFT_HOLD_KEPT":
      status = "Left, hold kept"; tone = "ok"; charged = "Not charged"; break;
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
  // Once credited or charged there is nothing kept any more, only the time they left.
  const settled = reads === "CREDITED" || reads === "LEFT_CHARGED";
  if (h.leftAt) detail = [detail, `left ${t(h.leftAt)}${settled ? "" : ", kept until the match is made or cancelled"}`].filter(Boolean).join(" · ");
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
