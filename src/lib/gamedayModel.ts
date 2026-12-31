// Gameday Ops — the pure board model (Phase 15). No "use client", no "server-only":
// shared by the route, the component, and the tests, so they cannot drift. Every
// derived number here is computed from a raw API match + the current instant; the
// board stores nothing.
//
// GROUNDED IN THE LIVE API (probed on staging), where it CONFLICTS with the mockup
// the API wins — see docs/matchday-api-facts.md "Gameday Ops":
//   • order is by the REAL instant `startDateUtc`, not wall-clock + a per-city
//     offset. The mockup faked time; the API carries the true instant, so no offset
//     math exists here and the mockup's "day offset" auto-cancel bug cannot occur.
//   • the current fake count is OBSERVED (`_count.fakePlayers`), not derived from
//     the ladder. The ladder (`fakeSpotLeft{36,24,12,6,3}h`) drives only the
//     next-release forecast. This resolves the Part-B "do fakes clear?" question:
//     current fakes are whatever the backend reports; the ladder is a forecast.
//   • "cancelled" is `isCancelled` (the derived did-it-happen), NOT `autoCanceled`
//     (a policy flag). See the auto_canceled memory.

export type ApiCount = { players?: number; fakePlayers?: number };
export type ApiMatch = {
  id: number;
  name: string;
  startDate: string;          // wall-clock local time at the field's city
  startDateUtc: string;       // the true kickoff instant (used for ordering)
  endDateUtc?: string | null; // the true END instant — how long since the whistle
  isCancelled?: boolean;      // the real did-it-happen flag (READONLY)
  autoCanceled?: boolean;     // THE SWITCH. false => this match can never auto-cancel.
  autoCanceledMinutes?: number; // MINUTES before kickoff (spec says hours; spec is wrong)
  minPlayerCount?: number;
  maxPlayerCount?: number | null; // capacity cap; null/0 = special event (no cap)
  /* MAX SPOTS at each shape — the app's own name for them (MatchEditor "Max spots, 2 teams" /
   * "Max spots, 4 teams"). TOTALS, not per side. Unlike maxPlayerCount these do not move when a
   * match is converted or bumped, which is why realFillPct measures against them. */
  maxTeamSize2Team?: number | null; maxTeamSize4Team?: number | null;
  /* THE FIELD ITSELF, joined on by the route: match.field_id -> fin_venue_fields.mdapi_field_id ->
   * fin_venues.max_players. Null when the field is not mapped or the venue has no number, and the
   * chain in fieldSpots() falls through rather than dropping the match. */
  fieldId?: number | null;
  venueMaxPlayers?: number | null;
  registrationPrice?: number; // cents
  /** The normal price while a discount is on, then registrationPrice is the discounted price; null with no
   *  discount. ABSENT on an API without discounts (src/lib/matchDiscount.ts). */
  normalPrice?: number | null;
  fakeSpotLeft36h?: number; fakeSpotLeft24h?: number; fakeSpotLeft12h?: number;
  fakeSpotLeft6h?: number; fakeSpotLeft3h?: number;
  isAutoBump?: boolean;
  /** On the 1.93 rules (hold rules). ABSENT on an API without them. */
  holdRules?: boolean;
  /** 1.93: WAITING, ON (made) or CANCELLED, as the API sends it; absent on a row without it. */
  holdState?: string;
  /** What players see in the app's lists: this match's row of the PLAYER list (src/lib/appPill.ts). Absent on a
   *  cancelled or started match, and when that list was not read. */
  app?: import("./appPill").AppRow;
  /** Free first match switch (backend 1.89). ABSENT on a backend without it; only `false` means off. */
  firstMatchFreeEnabled?: boolean;
  category?: string; type?: string;
  /* THE RATING, carried on the /admin/matches list rows the gameday route already pages through —
   * no second read. starRating is 0 rather than null when nothing has been left, so COUNT is the
   * field that says whether a rating exists. See src/lib/gamedayReviews.ts. */
  starRating?: number; starRatingCount?: number;
  _count?: ApiCount;
  /** Who holds each spot — paid / member / promo — attached by the gameday routes (gamedaySpots.ts).
   *  Null when its lookups failed; absent on payloads that predate it. */
  spots?: import("./gamedaySpots").MatchSpots | null;
  additionalSpotPrice?: number | null;
  field?: { title?: string | null; city?: { id?: number; name?: string | null; timeZone?: { abbr?: string | null; name?: string | null } | null } | null } | null;
  manager?: { firstName?: string; lastName?: string } | null;
  teams?: { teamNumber?: number }[] | null;
};

// Colour thresholds, in HOURS to the auto-cancel DEADLINE (not to kickoff). Named
// so the report can state what fraction of a week they'd colour.
export const CRIT_HOURS = 3;
export const WARN_HOURS = 6;
// Band boundaries, in minutes from now.
export const DONE_MIN = -90;   // more than 90 min past kickoff => finished
export const SOON_MIN = 240;   // within four hours => "next four hours"

export const MARKS: [number, keyof ApiMatch][] = [
  [36, "fakeSpotLeft36h"], [24, "fakeSpotLeft24h"], [12, "fakeSpotLeft12h"],
  [6, "fakeSpotLeft6h"], [3, "fakeSpotLeft3h"],
];

const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export const kickoffMs = (m: ApiMatch): number => Date.parse(m.startDateUtc);
export const minsUntil = (m: ApiMatch, now: number): number => (kickoffMs(m) - now) / 60000;
// `_count.players` is the TOTAL occupied count (real + fake); `_count.fakePlayers` is
// the fakes among them. The REAL count — the number an operator acts on at a field — is
// the difference. A fake is a placeholder, not a player who will show up. (Confirmed on
// production 17325: players 6, fakePlayers 3 => 3 real.) Do NOT collapse this back to
// `players` (that double-counts fakes: it inflates "real" and then openSpots =
// cap-real-fake subtracts the fakes twice).
export const realCount = (m: ApiMatch): number => Math.max(0, n(m._count?.players) - n(m._count?.fakePlayers));

// IMPORTANT — the two endpoints differ, and this is why realCount above is still CORRECT for the
// Gameday board: the LIST endpoint (GET /admin/matches, what gameday/route.ts reads) DOES return
// `_count: { players, fakePlayers }` (probed on prod: every match carries fakePlayers), so
// realCount = players − fakePlayers is right for the board. Only the DETAIL endpoint (the match
// panel) is missing fakePlayers — hence realOccupancyFromRoster below, used ONLY there. realCount is
// untouched; no Gameday number changes.
//
// The match DETAIL endpoint (GET /admin/matches/{id}) carries only `_count: { players }` — real +
// fake, active, PLAYER-type; NO fakePlayers, and it excludes cancelled/guests/additional-spots.
// (Proven on production: 17476 players=10 with 8 fake roster rows → 2 real; 17650 14 with 13 fake →
// 1 real; 17558 15 with 0 fake → 15.) So on the detail path the fake count must come from the ROSTER
// (/admin/matches/{id}/players), and REAL active players = players − (roster FAKE rows, not cancelled).
// This is what the fakeSpotLeft ceiling math needs; do NOT reach for _count.fakePlayers here (absent).
export type RosterRow = { isFakePlayer?: boolean; isCancelled?: boolean; canceledAt?: string | null; refunded?: boolean; paidStatus?: string | null; user?: { isFakePlayer?: boolean } };
export const rosterRowIsFake = (r: RosterRow): boolean => r.isFakePlayer === true || r.user?.isFakePlayer === true;
export const rosterRowCancelled = (r: RosterRow): boolean => r.isCancelled === true || r.canceledAt != null;

// WHAT _count.players ACTUALLY COUNTS — proven on production 17516 (2026-08-14): 38 user-match rows,
// _count.players 18. The gap is NOT cancellations. It is:
//     PAID 15 + FREE-not-cancelled 3            = 18  ← counted
//     paidStatus "WAITING" 18 + isCancelled 2   = 20  ← NOT counted
// A WAITING row is a sign-up whose payment never settled; a retried checkout leaves one behind each
// time, which is how one player produced 27 rows on that match. CLAUDE.md says "_count.players is
// authoritative; players.length includes cancelled rows" — true but INCOMPLETE: it also excludes
// WAITING. Any surface that lists a roster must use THIS predicate or it will disagree with every
// occupancy number on the board.
export const rosterRowCounts = (r: RosterRow): boolean =>
  !rosterRowCancelled(r) && r.refunded !== true && r.paidStatus !== "WAITING";
export function realOccupancyFromRoster(playersCount: number, roster: RosterRow[]): number {
  // The fakes subtracted must come from the SAME population playersCount (_count.players) counted.
  // This previously excluded only cancelled fakes, so a fake row sitting at paidStatus "WAITING" —
  // never in _count to begin with — would have been subtracted anyway and under-reported the real
  // occupancy. Same family of bug as the roster list; one predicate fixes both.
  const fakes = (roster ?? []).filter((r) => rosterRowIsFake(r) && rosterRowCounts(r)).length;
  return Math.max(0, (Number(playersCount) || 0) - fakes);
}
export const filledCount = (m: ApiMatch): number => n(m._count?.players); // total occupied (real + fake)
export const fakeCount = (m: ApiMatch): number => n(m._count?.fakePlayers); // OBSERVED, not ladder-derived
export const capacity = (m: ApiMatch): number | null => {
  const c = m.maxPlayerCount;
  return c == null || c === 0 ? null : c; // null/0 => special event, no cap
};
// real + fake + open === capacity, EXACTLY (open is defined as the remainder, never
// negative). With a real cap this is an identity; assert it as equality, not >=.
export const openSpots = (m: ApiMatch): number | null => {
  const cap = capacity(m);
  return cap == null ? null : Math.max(0, cap - realCount(m) - fakeCount(m));
};

export const teamCount = (m: ApiMatch): number => (Array.isArray(m.teams) ? m.teams.length : 0);
// SHORTFALL BASIS (Q3, flagged): the minimum-to-avoid-auto-cancel is compared against
// REAL players only — a fake won't show up to play. The MatchDay API does not expose
// whether its own auto-cancel counts fakes; if it turns out it does, change realCount ->
// filledCount on these two lines (only). See docs/matchday-api-facts.md.
export const short = (m: ApiMatch): boolean => realCount(m) < n(m.minPlayerCount);
export const shortBy = (m: ApiMatch): number => Math.max(0, n(m.minPlayerCount) - realCount(m));

// ── time / ordering ──────────────────────────────────────────────────────────
// Local wall-clock time-of-day for display, parsed from the STRING (never new Date
// on a wall-clock value — it has no zone). Returns e.g. "6:00 PM".
export function localClock(m: ApiMatch): string {
  const t = /T(\d{2}):(\d{2})/.exec(m.startDate || "");
  if (!t) return "";
  let h = Number(t[1]); const mm = t[2]; const ap = h >= 12 ? "PM" : "AM";
  h = h % 12 === 0 ? 12 : h % 12;
  return `${h}:${mm} ${ap}`;
}
// The DECIDE-BY wall-clock in the match's own city (Phase 21 §7). DERIVED from the kickoff
// wall string minus the lead — the two clocks can never drift because the deadline is never
// carried as its own string. Same discipline as localClock: parse HH:MM off startDate (a
// wall-clock value with no zone) and do integer-minute arithmetic. NEVER new Date() here —
// the deadline shares the kickoff's timezone, so subtracting minutes in wall time is exact.
export function deadlineClock(m: ApiMatch): string {
  const t = /T(\d{2}):(\d{2})/.exec(m.startDate || "");
  if (!t) return "";
  let mins = Number(t[1]) * 60 + Number(t[2]) - n(m.autoCanceledMinutes);
  mins = ((mins % 1440) + 1440) % 1440;                // wrap into the same day
  let h = Math.floor(mins / 60); const mm = String(mins % 60).padStart(2, "0");
  const ap = h >= 12 ? "PM" : "AM"; h = h % 12 === 0 ? 12 : h % 12;
  return `${h}:${mm} ${ap}`;
}
// The standard auto-cancel lead. A row states its lead only when it DIFFERS from this; the
// mechanism ("auto-cancels this many minutes before kickoff") is stated ONCE in the legend
// (Phase 21 §7e), not repeated identically on every row. 60 since 1.93 (Ryan, 2026-12-31); it was 75.
export const STD_LEAD = 60;
export const tzAbbr = (m: ApiMatch): string => m.field?.city?.timeZone?.abbr?.trim() || "";
// The date the operator files this match under — its LOCAL wall-clock calendar date
// (YYYY-MM-DD), which is exactly how the API's fromDate/toDate filter bounds it.
export const localDate = (m: ApiMatch): string => (m.startDate || "").slice(0, 10);
// Real kickoff order across timezones: sort by the true instant, ascending.
export function byKickoff(a: ApiMatch, b: ApiMatch): number { return kickoffMs(a) - kickoffMs(b); }

export function fmtDur(min: number): string {
  const a = Math.abs(Math.round(min)), h = Math.floor(a / 60), mm = a % 60;
  return h ? `${h}h ${mm}m` : `${mm}m`;
}

// ── bands ────────────────────────────────────────────────────────────────────
export type Band = "live" | "soon" | "later" | "done" | "cx";
export function bandOf(m: ApiMatch, now: number): Band {
  if (m.isCancelled) return "cx";        // cancelled sinks to the bottom whatever the time
  const t = minsUntil(m, now);
  if (t <= DONE_MIN) return "done";
  if (t <= 0) return "live";
  if (t <= SOON_MIN) return "soon";
  return "later";
}
export const BANDS: { k: Band; t: string }[] = [
  { k: "live", t: "KICKED OFF" },
  { k: "soon", t: "NEXT FOUR HOURS" },
  { k: "later", t: "LATER" },
  { k: "done", t: "FINISHED" },
  { k: "cx", t: "CANCELLED" },
];

// ── THE ONE "still to come" predicate (Phase 21 §0) ──────────────────────────
// Three things used to disagree about this set: the header chip compared kickoff to now
// (minsUntil > 0); the STILL TO COME group used matchGroup, which held anything within 90m
// PAST kickoff (minsUntil > DONE_MIN); and the row printed "in play" the instant kickoff
// passed (minsUntil <= 0). So a match kicked off 20m ago read "in play" while sitting inside
// a group that counted it as still-to-come, and the chip left it out entirely — one set, three
// numbers. Now there is ONE rule and everyone calls it: a match is STILL TO COME iff its
// kickoff is in the future. Anything past kickoff is in play (or, >90m later, finished). A
// cancelled match is never "still to come" whatever its clock — its outcome is settled.
export const stillToCome = (m: ApiMatch, now: number): boolean => !m.isCancelled && minsUntil(m, now) > 0;
// In play: kicked off, not cancelled, not yet finished (< 90m past kickoff).
export const inPlay = (m: ApiMatch, now: number): boolean => !m.isCancelled && minsUntil(m, now) <= 0 && minsUntil(m, now) > DONE_MIN;

// ── the top-level GROUPS ──────────────────────────────────────────────────────
// The board splits by outcome, not just time: only STILL TO COME rows are actionable
// (risk rails, shortfall chips, decide-by countdowns). IN PLAY, CANCELLED and FINISHED get
// their own treatment and NO risk tier — a match already kicked off has no shortfall to
// fix, and a countdown to a decision that already passed is noise. ONE function, used by BOTH
// the Detail and Snapshot views, so they can never disagree about a match's group — and built
// on the SAME stillToCome() predicate the chip and the rows use (Phase 21 §0), so the STILL
// TO COME count is identical everywhere. Order is deliberate: still-to-come (actionable) at
// top, then in-play (happening now, informational), then the two settled outcomes — cancelled
// (costly, may need follow-up) above finished (routine, nothing to do).
export type MatchGroup = "todo" | "inplay" | "cancelled" | "finished";
export function matchGroup(m: ApiMatch, now: number): MatchGroup {
  if (m.isCancelled) return "cancelled";
  if (stillToCome(m, now)) return "todo";              // kickoff in the future — the ONE predicate
  if (minsUntil(m, now) <= DONE_MIN) return "finished"; // > 90m past kickoff
  return "inplay";                                      // past kickoff, still under way
}
export const GROUPS: { k: MatchGroup; t: string }[] = [
  { k: "todo", t: "STILL TO COME" },
  { k: "inplay", t: "IN PLAY" },
  { k: "cancelled", t: "CANCELLED" },
  { k: "finished", t: "FINISHED" },
];

// ── fake-spot ladder countdown ───────────────────────────────────────────────
// Fakes are clamped by available room: a rung of 8 on a match with 2 spots free is
// 2 fakes. room = cap - real (fakes occupy real spots).
export function clampFakes(m: ApiMatch, rung: number): number {
  const cap = capacity(m);
  const room = cap == null ? rung : Math.max(0, cap - realCount(m));
  return Math.min(Math.max(0, rung), room);
}
// The next mark that actually RELEASES spots: the soonest upcoming mark (largest
// markH still ahead of us) whose clamped rung is below the current fake count.
export type Release = { mark: number; inMin: number; drop: number };
export function nextRelease(m: ApiMatch, now: number): Release | null {
  if (m.isCancelled) return null;
  const h = minsUntil(m, now) / 60;
  if (h <= 0) return null;
  const cur = fakeCount(m);
  for (const [mark, key] of MARKS) {           // 36 → 3 (soonest-upcoming is the largest still ahead)
    if (h > mark) {
      const rung = clampFakes(m, n(m[key] as number));
      const drop = cur - rung;
      if (drop > 0) return { mark, inMin: Math.round((h - mark) * 60), drop };
    }
  }
  return null;
}
// The mark about to fire (soonest upcoming), for highlighting the rung on the tile.
export function nextMark(m: ApiMatch, now: number): number | null {
  const h = minsUntil(m, now) / 60;
  if (h <= 0) return null;
  for (const [mark] of MARKS) if (h > mark) return mark;
  return null;
}

// ── auto-cancel drives the tile ──────────────────────────────────────────────
// Does this match auto-cancel AT ALL? Everything deadline-shaped must ask this first. A match with
// the switch off has a minutes value sitting in the payload, but it is inert — reading it without
// the flag is what made the board show a countdown to a deadline that cannot arrive.
export const autoCancels = (m: ApiMatch): boolean => m.autoCanceled === true;

// The deadline is autoCanceledMinutes BEFORE kickoff. Distance to the DEADLINE (not
// kickoff) decides the colour. Because kickoff is a real instant, this needs no day
// offset — the mockup's "tomorrow coloured a day early" bug cannot occur here.
export const deadlineMs = (m: ApiMatch): number => kickoffMs(m) - n(m.autoCanceledMinutes) * 60000;
export const minsToDeadline = (m: ApiMatch, now: number): number => (deadlineMs(m) - now) / 60000;
export type AcLevel = "" | "warn" | "crit";
export function acLevel(m: ApiMatch, now: number): AcLevel {
  if (m.isCancelled || minsUntil(m, now) <= 0 || !short(m) || capacity(m) == null) return "";
  const h = minsToDeadline(m, now) / 60;       // a passed deadline is h <= 0 => crit
  if (h <= CRIT_HOURS) return "crit";
  if (h <= WARN_HOURS) return "warn";
  return "";
}

// ── risk tier (Snapshot view) ────────────────────────────────────────────────
// Three states from ONE function, on the SAME short()/minsToDeadline() the rest of the
// board uses. Distinct from acLevel (the card's 3h/6h crit/warn tint): the snapshot's
// red is a single 2-hour "cancel call is imminent" threshold.
export const CANCEL_SOON_MINUTES = 120;
export type RiskTier = "green" | "amber" | "red";
export function riskTier(m: ApiMatch, now: number): RiskTier {
  // NO AUTO-CANCEL => NO DEADLINE RISK. Being short still matters and is still shown, but the
  // urgency of "decide within 2h" is about a cancellation that will never happen here.
  if (!autoCancels(m)) return "green";
  // GREEN when the minimum is met — OR the match carries no live cancel risk (cancelled,
  // finished, or uncapped). RED needs BOTH short AND the cancel call within 2h; a full
  // match close to its deadline stays green.
  if (m.isCancelled || minsUntil(m, now) <= 0 || capacity(m) == null || !short(m)) return "green";
  return minsToDeadline(m, now) <= CANCEL_SOON_MINUTES ? "red" : "amber";
}

// ── vs MIN — the real count against the minimum (Phase 21 §3/§5/§6) ──────────
// ONE relationship drives three things that must never disagree: the marker's glyph+fill,
// the "vs MIN" chip, and whether the row lands in the at-min tier. It is (real − min), and
// nothing else — NOT total fill, NOT the segment geometry (a match can be full of fakes and
// still be short: fakes never clear a minimum, see §4). "over" = above the line, "at" =
// exactly on it (met, barely — one cancellation from short), "short" = below.
export type VsMin = "over" | "at" | "short";
export const vsMinDelta = (m: ApiMatch): number => realCount(m) - n(m.minPlayerCount); // signed: +over / 0 / −short
export function vsMin(m: ApiMatch): VsMin {
  const d = vsMinDelta(m);
  return d > 0 ? "over" : d === 0 ? "at" : "short";
}
// The SNAPSHOT row rail (Phase 21 §6). Three colours from riskTier, with the exactly-at-min
// tier split OUT of green into its own amber — a match sitting on its minimum is one no-show
// from short and must not read as "fine" (green). riskTier itself is LEFT UNTOUCHED (§9): the
// at-min tier is a display layer on top of it, not a change to the cancel-risk rule. amber
// therefore covers both "short but the call is not imminent" and "exactly at the line"; the
// three distinct colours (green over-min, amber at-line/short-far, red short-and-imminent)
// remain.
export function snapRail(m: ApiMatch, now: number): RiskTier {
  const rt = riskTier(m, now);
  if (rt !== "green") return rt;                       // short-amber / short-red pass through unchanged
  // green = met or inert. Split the exactly-at-min, still-live, capped case to amber.
  if (stillToCome(m, now) && capacity(m) != null && vsMin(m) === "at") return "amber";
  return "green";
}

// ── the minimum, marked on the bar ───────────────────────────────────────────
// All as percentages of capacity, so the marker sits at its own number and the
// hatched band's width IS the shortfall.
export type Fill = { realPct: number; fakePct: number; minPct: number; gapPct: number; hit: boolean; cleared: boolean };
export function fill(m: ApiMatch): Fill | null {
  const cap = capacity(m); if (cap == null) return null;
  const pct = (x: number) => (x / cap) * 100;
  return {
    realPct: pct(realCount(m)), fakePct: pct(fakeCount(m)),
    minPct: pct(n(m.minPlayerCount)), gapPct: pct(shortBy(m)),
    hit: !short(m), cleared: !short(m),
  };
}

// ── flags & attention ────────────────────────────────────────────────────────
export type Flag = { k: "bad" | "warn" | "info"; t: string };
export function flags(m: ApiMatch, now: number): Flag[] {
  const out: Flag[] = [];
  if (m.isCancelled || minsUntil(m, now) <= 0) return out;
  if (!m.manager) out.push({ k: "bad", t: "NO MANAGER" });
  const f = fakeCount(m), open = openSpots(m), cap = capacity(m);
  if (cap != null && f > 0 && open === 0) out.push({ k: "warn", t: `FULL ONLY BECAUSE OF ${f} FAKE` });
  if (f > realCount(m)) out.push({ k: "warn", t: "MORE FAKE THAN REAL" });
  if (cap != null && minsUntil(m, now) < 180 && (open ?? 0) > 6) out.push({ k: "warn", t: `${open} SPOTS UNSOLD, ${fmtDur(minsUntil(m, now))} OUT` });
  if (m.isAutoBump) out.push({ k: "info", t: "AUTO-BUMP TO TOURNAMENT" });
  return out;
}
export function attention(m: ApiMatch, now: number): boolean {
  // Only still-to-come rows can need attention (same predicate as the chip and the group).
  // The at-min tier counts too (Phase 21 §6): exactly on the minimum is one no-show from
  // short, so it belongs on the "Needs attention" list alongside acLevel and the flags.
  // acLevel is the DEADLINE reason and only counts when the match can actually auto-cancel; the
  // other reasons (at-min, bad/warn flags) stand on their own.
  return stillToCome(m, now) &&
    ((autoCancels(m) && acLevel(m, now) !== "") || (capacity(m) != null && vsMin(m) === "at") ||
      flags(m, now).some((f) => f.k === "bad" || f.k === "warn"));
}

// ── selection / filtering (drives BOTH the grid and the stats) ────────────────
export type BoardFilter = "all" | "att" | "upc";
export function passesFilter(m: ApiMatch, now: number, filter: BoardFilter): boolean {
  // "upc" is the SAME stillToCome() the chip counts and the STILL TO COME group holds (§0).
  return filter === "all" ? true : filter === "att" ? attention(m, now) : stillToCome(m, now);
}
export function inCities(m: ApiMatch, cities: Set<string>): boolean {
  return cities.size === 0 || cities.has(m.field?.city?.name ?? "");
}

/* ── THE STAT STRIP AND THE ALERT BANNER ──────────────────────────────────────────────────────
 * Pure. Nothing here fetches and nothing renders; the board reads these so the tiles, the banner
 * and the rows cannot disagree about who is at risk.
 */

/** AT RISK = still to come AND short on REAL players. The banner's population, and the strip's. */
export const atRisk = (m: ApiMatch, now: number): boolean => stillToCome(m, now) && short(m);

/**
 * REAL SPOTS FILLED, for the whole day: sum(real) / sum(fieldSpots).
 *
 * NOT AN AVERAGE OF PER-MATCH PERCENTAGES. A 4-of-4 match and a 2-of-40 match average to 52%
 * and are together 6 of 44, which is 14%. Averaging percentages weights a tiny match the same as
 * a huge one, and on a day with one small full match it reads as a good day when it was not.
 *
 * FAKES ARE OUT OF THE NUMERATOR AND IN THE DENOMINATOR — they occupy a spot that a real player
 * could have taken, so they belong to capacity and never to fill. That is the whole point of the
 * measure: it answers "how much of today did real people actually buy".
 *
 * Matches with no capacity contribute to neither side. Returns null when nothing has capacity,
 * because 0/0 rendered as "0%" is a claim about a day that had no spots to fill.
 */
/**
 * MAX SPOTS at the shape the match is actually at — the denominator realFillPct measures against.
 *
 * WHY NOT capacity(). maxPlayerCount is capacity NOW, the bookable cap, and it MOVES: the manual
 * convert-4 path writes maxPlayerCount = perTeam x 4, so 22 across two teams becomes 44 and the
 * percentage FALLS when a match gets more popular, while MatchDay's own auto-bump does not move it
 * at all — proven on staging (teamNumbers 4 alone left maxPlayerCount at 22) and on production
 * 18360, four teams at maxPlayerCount 32 against a 4-team total of 40. A denominator that moves
 * for two different reasons in two different directions cannot answer "how much of today did real
 * people actually buy".
 *
 * A SEPARATE FUNCTION, DELIBERATELY. capacity() has fifteen call sites — the meter, the rails, the
 * open-spot badges, the amber and red rules — and every one of them is asking "how full is what I
 * can currently sell", which is a different and also honest question. Not one of them changes.
 *
 * NULL WHEN capacity() IS NULL, so the set of matches that contribute to the ratio is exactly the
 * set that contributed before. A no-cap special event still belongs to neither side.
 */
export const maxSpots = (m: ApiMatch): number | null => {
  const cap = capacity(m);
  if (cap == null) return null;
  /* AN EMPTY teams ARRAY IS NOT TWO TEAMS. teamCount returns 0 for a payload with no teams key and
   * for one with an empty list, and those mean "we do not know the shape" — not "it is a 2-team
   * match". Guessing 2 there would hand the match a 2-team max spots it may never have been at, so
   * an unknown shape reads its own capacity and nothing else. */
  const shape = teamCount(m) === 0 ? null : teamCount(m) >= 4 ? m.maxTeamSize4Team : m.maxTeamSize2Team;
  /* FALLBACK. A match that is not auto-bump has no 4-team max spots at all — MatchEditor disables
   * that input when isAutoBump is false — so null and 0 both mean "not configured", and the match
   * keeps its own capacity rather than dropping out of the denominator entirely. */
  if (shape == null || shape <= 0) return cap;
  /* NEVER BELOW capacity. If a match is somehow booked past its shape max, the smaller number would
   * print a fill above 100%, which is a number nobody can act on. Take the larger. */
  return Math.max(shape, cap);
};

/**
 * FIELD SPOTS — how many a match could hold on the pitch we are paying for. The denominator the
 * "Real spots filled" tile measures against, and the last of three links:
 *
 *   fin_venues.max_players   THE FIELD, when we know it. Edited on Field Ops and visible there,
 *                            which is the whole reason it is first: a number nobody can correct
 *                            must not set a percentage the COO reads.
 *   else maxSpots(m)         the shape the match is at — maxTeamSize4Team / 2Team.
 *   else maxPlayerCount      capacity now.
 *
 * NOT fin_venues.max_spots, which is dead: written once by the Add Venue dialog, updated nowhere,
 * read nowhere (FinVenue.max_spots is hydrated in useFinanceData and has no consumer — the Soccer
 * Central two-pitch rule reads a SCHEDULE row's max_spots, derived from max_player_count, which is
 * a different value on a different row). The input that wrote it has been removed.
 *
 * COVERAGE, MEASURED: 96% of the 132 matches in Sep 1-7 land on a venue with max_players, and 88%
 * over 90 days. The gap is concentrated — San Juan Diego alone is 107 of the 122 uncovered matches
 * in that window — and every uncovered match falls through to the two links below rather than
 * leaving the denominator, so a gap costs precision on that match and never a missing match.
 *
 * NEVER BELOW capacity, the same guard as maxSpots: a venue whose stored max is under a real
 * booking cap would print a fill above 100%. Bicentennial Park is that case today, max_players 18
 * against an observed 20.
 *
 * NULL WHEN capacity() IS NULL, so the set of matches that contribute is unchanged.
 */
export const fieldSpots = (m: ApiMatch): number | null => {
  const cap = capacity(m);
  if (cap == null) return null;
  const venue = m.venueMaxPlayers;
  if (venue != null && venue > 0) return Math.max(venue, cap);
  return maxSpots(m);
};

export function realFillPct(ms: readonly ApiMatch[]): { pct: number | null; real: number; cap: number; fake: number } {
  let real = 0, cap = 0, fake = 0;
  for (const m of ms) {
    const c = fieldSpots(m);
    if (c == null || c <= 0) continue;
    real += realCount(m);
    fake += fakeCount(m);
    cap += c;
  }
  return { pct: cap > 0 ? (real / cap) * 100 : null, real, cap, fake };
}

/* THE SECTIONS, IN RENDER ORDER.
 *
 * THE SPEC ASKED FOR THREE — Still to come, In play, Finished. CANCELLED IS A FOURTH, ADDED
 * DELIBERATELY, and it is a deviation worth stating: on a live board today 10 of 24 matches were
 * cancelled. With three sections the footer read "24 of 24 matches" above 14 rows, and ten matches
 * simply were not on the page. A board that silently drops 40% of the day is worse than one with an
 * extra heading, so cancelled gets a section — collapsed by default, because nobody is acting on it. */
export type DayBucket = "soon" | "live" | "done" | "cx";
export const DAY_BUCKETS: { k: DayBucket; t: string }[] = [
  { k: "soon", t: "Still to come" },
  { k: "live", t: "In play" },
  { k: "done", t: "Finished" },
  { k: "cx", t: "Cancelled" },
];
export function dayBucket(m: ApiMatch, now: number): DayBucket {
  if (m.isCancelled) return "cx";
  if (stillToCome(m, now)) return "soon";
  if (inPlay(m, now)) return "live";
  return "done";
}

/** The strip's five tiles. Only three of them filter; `all` and `fill` are display-only. */
export type StripKey = "all" | "risk" | "soon" | "live" | "fill";
export const FILTERING_TILES: readonly StripKey[] = ["risk", "soon", "live"];

/**
 * THE METER'S GEOMETRY, in percent of the track. Real and fake are stacked and TOGETHER CLAMPED to
 * 100 — a roster that somehow exceeds capacity must not paint past the track and out of the cell.
 * `minPct` is the notch. `labelPct` is the label's centre, clamped into 12–88% so a minimum at 0 or
 * at capacity still has its text inside the track rather than hanging off the end.
 */
export type Meter = { realPct: number; fakePct: number; minPct: number; labelPct: number; hasMin: boolean };
export function meter(m: ApiMatch): Meter | null {
  const cap = capacity(m);
  if (cap == null || cap <= 0) return null;
  const realPct = Math.max(0, Math.min(100, (realCount(m) / cap) * 100));
  const fakePct = Math.max(0, Math.min(100 - realPct, (fakeCount(m) / cap) * 100));
  const minPct = Math.max(0, Math.min(100, (n(m.minPlayerCount) / cap) * 100));
  /* A MATCH WITH NO MINIMUM DRAWS NO NOTCH AND NO LABEL.
   *
   * `minPlayerCount: 0` means no minimum is set — the match cannot be short of anything. Two of
   * the thirteen matches on the board today are like that (18316 cap 36, 18391 cap 14). Drawing a
   * notch at 0% claims a threshold that does not exist, and "min 0" reads as a real setting rather
   * than an absent one.
   *
   * IT ALSO RESOLVES A GENUINE CONFLICT between two requirements. The label is clamped into
   * 12–88% so it cannot hang off the end of the track, and it is supposed to sit within 1px of the
   * notch it describes. At min 0 those cannot both hold: the notch is at 0% and the clamp puts the
   * label at 12%. Not drawing either is the only answer that keeps both true for every mark that
   * is actually rendered — and it is the more honest one. */
  const hasMin = n(m.minPlayerCount) > 0;
  return { realPct, fakePct, minPct, labelPct: Math.max(12, Math.min(88, minPct)), hasMin };
}

/**
 * THE BUCKET HALF OF THE FILTER. The city half is `inCities`, and the two COMPOSE — the board
 * applies city first and then this, so "Austin + In play" is Austin matches in play and nothing
 * else. Neither ever widens the other.
 *
 * `all` and `fill` are display-only tiles and pass everything; a tile that looked like a filter
 * and did not filter would be a control that does nothing, which this estate does not ship — so
 * the board does not make them clickable-as-filters in the first place. This returning `true` is
 * the second half of that statement, not a substitute for it.
 */
export function passesStrip(m: ApiMatch, now: number, key: StripKey | null): boolean {
  if (key == null || key === "all" || key === "fill") return true;
  if (key === "risk") return atRisk(m, now);
  const b = dayBucket(m, now);
  return key === "soon" ? b === "soon" : key === "live" ? b === "live" : true;
}


/* ── WHEN A BANNER IS AN INTERRUPT AND WHEN IT IS NOISE ────────────────────────────────────────
 * A banner interrupts. On tomorrow's board nine of them stacked up, every one 19-20 hours from its
 * auto-cancel, and they pushed the match table off the screen. Nine interrupts about tomorrow is
 * not urgency, it is a wall.
 *
 * THE DEFAULT VIEW SHOWS A BANNER FOR ONE CASE ONLY: today, and the decision point has arrived.
 * Everything else that is short is a ROW, and the Needs attention tile is how you ask for the list.
 */

/**
 * THE ONE CONDITION UNDER WHICH A DEADLINE IS SURFACED AT ALL — chip, banner, tooltip, anywhere.
 *
 * IT USED TO BE "auto-cancel is armed", and that turned a warning into wallpaper: on a real board
 * most rows are armed, so most rows carried a countdown, including matches 25 players OVER their
 * minimum that were never going to cancel. When most rows carry the warning, the ones that matter
 * stop standing out.
 *
 * A DEADLINE IS ONLY A DEADLINE IF THE MATCH WOULD ACTUALLY MISS IT. Short on REAL players (fakes
 * do not count toward the minimum — proven on staging), and armed. A match with no minimum can
 * never be short, so it never shows one.
 *
 * IT IS A LIVE CONDITION, NOT A DECISION. If real players drop back below the minimum the chip
 * returns; if they rise above it, it goes. Nothing is latched.
 *
 * EVERY SURFACE ROUTES THROUGH THIS so the chip and the banner cannot disagree — a match with no
 * chip must never appear as a banner, and that is true by construction rather than by review.
 */
export const showsDeadline = (m: ApiMatch, now: number): boolean =>
  atRisk(m, now) && autoCancels(m) && !isMade(m);

/**
 * THE BACKEND HAS MARKED THIS MATCH MADE (1.93: holdRules with holdState ON). Read as sent, never worked out.
 *
 * A MADE MATCH IS NOT JUDGED ON ITS CURRENT MINIMUM. At its deadline the backend counts it against the LOWER of
 * the current minimum and the minimum it was made at (backend hold-clock.service.ts checkMadeMatchAtDeadline;
 * a minimum raised after it was made never cancels it). The minimum it was made at is not in any answer the
 * Clubhouse gets, so "real players are under the minimum on screen" does not say a made match will cancel, and
 * no deadline is shown for one. It CAN still cancel if players left below the minimum it was made at: the row
 * cannot say so until the API sends that number (docs/matchday-api-facts.md, "One number and a switch").
 * A row with no holdState (today's rules, or a list that does not send it) is never read as made.
 */
export const isMade = (m: ApiMatch): boolean => m.holdRules === true && m.holdState === "ON";

/** Minutes before the auto-cancel deadline at which a short match earns a banner unasked. */
export const BANNER_LEAD_MINUTES = 90;

/**
 * True when a match should interrupt: it is TODAY, it is short on real players, it actually
 * auto-cancels, and its deadline is inside BANNER_LEAD_MINUTES.
 *
 * `isToday` is passed rather than derived, because the board can be looking at any date and the
 * "now" it reasons about is the wall clock, not the date in the picker. A short match on a future
 * board never qualifies however short it is - there is nothing to decide yet.
 */
export function bannerUrgent(m: ApiMatch, now: number, isToday: boolean): boolean {
  if (!isToday) return false;
  /* THE SAME PREDICATE THE CHIP USES. The banner is a STRICT SUBSET of the chip: everything that
   * banners also chips, so "no chip but a banner" is not a state this can produce. */
  if (!showsDeadline(m, now)) return false;
  return minsToDeadline(m, now) <= BANNER_LEAD_MINUTES;
}

/* defaultBanners() AND DEFAULT_BANNER_CAP WERE HERE AND ARE GONE, with the default view's banners.
 *
 * THE DEFAULT VIEW DREW THE SAME MATCH TWICE: a red card at the top of the page and a row for it in
 * the table below, in two visual languages, with two different sets of controls. Capping the cards
 * at three did not fix that — it only decided how many of the duplicates to show — and the "+N more
 * need attention" line under them was a third way to say what the Needs attention tile already
 * said, in the same numeral.
 *
 * BANNERS NOW RENDER IN NEEDS ATTENTION AND NOWHERE ELSE, where the card replaces the row rather
 * than joining it. So there is no cap to apply and no remainder to offer: the filter shows all of
 * them. bannerUrgent() stays — riskSubtitle() reads it, and it is what decides whether a city chip
 * goes red. */

/**
 * THE NEEDS ATTENTION TILE'S SUBTITLE.
 *
 * "9 short of the minimum" describes a problem. On tomorrow's board it describes a day that has
 * not sold yet, which is not the same thing and reads as an emergency that is not one.
 */
export function riskSubtitle(ms: readonly ApiMatch[], now: number, isToday: boolean): string {
  const risky = ms.filter((m) => atRisk(m, now));
  if (risky.length === 0) return "nothing at risk";
  if (!isToday) return "not yet at minimum";
  const urgent = risky.filter((m) => bannerUrgent(m, now, isToday));
  if (urgent.length === 0) return `${risky.length} still fillable`;
  const soonest = urgent.slice().sort((a, b) => minsToDeadline(a, now) - minsToDeadline(b, now))[0];
  const rest = risky.length - urgent.length;
  const head = `${urgent.length} auto-cancel${urgent.length === 1 ? "s" : ""} in ${fmtDur(Math.max(0, minsToDeadline(soonest, now)))}`;
  return rest > 0 ? `${head} · ${rest} still fillable` : head;
}
