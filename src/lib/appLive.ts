import "server-only";
// THE STAFF APP'S LIVE READS. Every function here calls the MatchDay API in the request that needs
// it, through the guarded client. No mdapi_* mirror is read anywhere in this file.
//
// Clubhouse-owned tables are read where the app needs them: match_checkin_marks (marks are stored
// only here) and fin_venues / fin_venue_fields (the field's own capacity, via the board's helper).

import { type SupabaseClient } from "@supabase/supabase-js";
import { apiGet, type MatchdayEnv } from "./matchdayStageApi";
import { trimMatch, type Raw } from "./gamedayApiShape";
import { attention, capacity, matchGroup, realCount, rosterRowCounts, rosterRowIsFake, vsMinDelta, type ApiMatch, type RosterRow } from "./gamedayModel";
import { RUNG_KEYS, spotsLeftNow, type Ladder } from "./fakeLadder";
import { hasCameraEmoji } from "./veo";
import { perTeamCapacity } from "./checkinModel";
import { checkinOpen, mapLimit, summarizeCheckin, type CheckinSummary, type Mark } from "./appModel";
import { unstable_cache, revalidateTag } from "next/cache";
import { todayTag } from "./appTodayCache";

export const isEnv = (x: string): x is MatchdayEnv => x === "staging" || x === "production";
const PAGE_LIMIT = 100;
const num = (v: unknown) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

/** Every match on one wall-clock day, every city, paged to the end. Same call the board makes. */
export async function fetchDayLive(env: MatchdayEnv, date: string): Promise<Raw[]> {
  const out: Raw[] = [];
  for (let page = 1; page <= 20; page++) {
    const res = await apiGet<{ data?: Raw[]; totalItems?: number }>(env, `/admin/matches`, {
      fromDate: date, toDate: date, page, limit: PAGE_LIMIT, sortColumn: "startDate", sortDirection: "asc",
    });
    const rows = Array.isArray(res) ? (res as Raw[]) : (res.data ?? []);
    out.push(...rows);
    const total = Array.isArray(res) ? rows.length : (res.totalItems ?? rows.length);
    if (rows.length < PAGE_LIMIT || out.length >= total) break;
  }
  return out;
}

type PlayerRaw = RosterRow & {
  id?: number; userId?: number; team?: number; playerNumber?: number; userType?: string | null;
  user?: { firstName?: string; lastName?: string; isFakePlayer?: boolean; phoneNumber?: string | null };
  starRating?: number | null; tagsRating?: unknown; comment?: string | null; updatedAtRating?: string | null;
};

export async function fetchPlayersLive(env: MatchdayEnv, matchId: number | string): Promise<PlayerRaw[]> {
  const r = await apiGet<PlayerRaw[] | { data?: PlayerRaw[] }>(env, `/admin/matches/${matchId}/players`);
  return Array.isArray(r) ? r : (r.data ?? []);
}

/** The players a roster lists and _count.players counts: not cancelled, not refunded, not WAITING. */
export const countedPlayers = (rows: PlayerRaw[]) => rows.filter((p) => rosterRowCounts(p));
const realIds = (rows: PlayerRaw[]) => countedPlayers(rows).filter((p) => !rosterRowIsFake(p)).map((p) => Number(p.userId));

/**
 * MARKS ARE PRODUCTION-ONLY. match_checkin_marks is keyed on match_id alone, and the check-in route
 * that writes it only ever writes production ids. Staging ids share the number space, so reading
 * marks for a staging match would return a production match's marks. Staging gets none.
 */
export async function fetchMarks(sb: SupabaseClient, env: MatchdayEnv, matchIds: number[]): Promise<Map<number, Mark[]> | null> {
  if (env !== "production" || matchIds.length === 0) return env === "production" ? new Map() : null;
  const { data, error } = await sb.from("match_checkin_marks")
    .select("match_id,player_id,status,marked_at").in("match_id", matchIds);
  if (error) throw new Error(`check-in marks could not be read: ${error.message}`);
  const out = new Map<number, Mark[]>();
  for (const r of data ?? []) {
    const id = Number(r.match_id);
    out.set(id, [...(out.get(id) ?? []), { player_id: Number(r.player_id), status: String(r.status), marked_at: (r.marked_at as string) ?? null }]);
  }
  return out;
}

export type AppTodayRow = ReturnType<typeof todayRow>;

/**
 * One Today row. `m` is the board's own trimmed row, so every derived number (real, cushion,
 * attention, group, spots left) comes from the SAME gamedayModel / fakeLadder functions the desktop
 * board calls. `raw` is the untrimmed API row, read only for the two fields trimMatch drops and the
 * card needs: the field's cover photo and the manager's avatar.
 */
export function todayRow(m: ReturnType<typeof trimMatch> & { venueMaxPlayers?: number | null }, raw: Raw | undefined, checkin: CheckinSummary | null, nowMs: number) {
  const teamCount = m.teams.length;
  const fakes = m._count.fakePlayers ?? 0;
  const rf = (raw?.field ?? {}) as Record<string, unknown>;
  const rm = (raw?.manager ?? null) as Record<string, unknown> | null;
  const ladder: Ladder = Object.fromEntries(RUNG_KEYS.map((k) => [k, Number((m as Record<string, unknown>)[k] ?? 0)]));
  const hoursToKickoff = (Date.parse(m.startDateUtc) - nowMs) / 3_600_000;
  // The board receives this same trimmed row as JSON and reads it as ApiMatch; the cast says so here.
  const am = m as unknown as ApiMatch;
  return {
    id: m.id, name: m.name,
    startDate: m.startDate, startDateUtc: m.startDateUtc, endDateUtc: m.endDateUtc,
    cityName: m.field.city.name, tzAbbr: m.field.city.timeZone.abbr, fieldTitle: m.field.title,
    coverUrl: typeof rf.cover === "string" && rf.cover.trim() ? rf.cover : null,
    filmed: hasCameraEmoji(m.name),
    teamCount,
    perTeam: perTeamCapacity({ teamCount, maxTeamSize2Team: m.maxTeamSize2Team, maxTeamSize4Team: m.maxTeamSize4Team, maxPlayerCount: m.maxPlayerCount }),
    booked: realCount(am), fakes,
    capacity: capacity(am),
    minPlayerCount: m.minPlayerCount ?? 0,
    cushion: vsMinDelta(am),
    isCancelled: m.isCancelled,
    autoCanceled: m.autoCanceled, autoCanceledMinutes: m.autoCanceledMinutes,
    registrationPrice: m.registrationPrice,
    // The normal price while a discount is on, else null; absent where the API has no discounts (matchDiscount.ts).
    ...("normalPrice" in m ? { normalPrice: m.normalPrice } : {}),
    // The end in the match's own wall clock ("ENDS 8:00 PM"), and two settings the Match screen lists.
    endDate: typeof raw?.endDate === "string" ? raw.endDate : null,
    category: m.category, isAutoBump: m.isAutoBump,
    // 1.93 rules, only where the API says so: the one kind of match that can be waiting for its minimum.
    ...(typeof m.holdRules === "boolean" ? { holdRules: m.holdRules } : {}),
    ladder, spotsLeft: spotsLeftNow(ladder, hoursToKickoff),
    group: matchGroup(am, nowMs),
    attention: attention(am, nowMs),
    manager: m.manager ? [m.manager.firstName, m.manager.lastName].filter(Boolean).join(" ").trim() || null : null,
    managerFirstName: m.manager?.firstName?.trim() || null,
    managerAvatar: rm && typeof rm.avatar === "string" && rm.avatar.trim() ? rm.avatar : null,
    checkin,
    /* THE RATING from the list row itself (trimMatch keeps it). Count says whether one exists:
     * starRating is 0, not null, before anyone rates. */
    rating: (m.starRatingCount ?? 0) > 0 ? { avg: m.starRating, count: m.starRatingCount } : null,
  };
}

/**
 * Check-in summaries for the matches whose check-in is open, ONE live roster read each, at most six
 * in flight. Matches not yet open, and cancelled ones, cost nothing. A roster read that fails leaves
 * that match's summary null rather than failing the list.
 */
/* FINISHED MATCHES' ROSTERS MAY BE A FEW MINUTES OLD (Ryan, 2026-11-18, the MatchDay gate). Today
 * read one roster per started match on every live read, and by evening that is every match of the
 * day, every 20 seconds, per city scope. A match more than ROSTER_SETTLED_AFTER_END_MIN past its end
 * has its roster's player ids cached for FINISHED_ROSTER_MAX_AGE_MS, shared by every instance, tagged
 * with Today's tag so any staff app write expires it. Check-in in progress, about to kick off, or
 * under way stays a live read. The MARKS are never cached: they come from Supabase on every read, so
 * a manager's late tap still shows at once. Production only (staging has no marks). */
export const ROSTER_SETTLED_AFTER_END_MIN = 15;
export const FINISHED_ROSTER_MAX_AGE_MS = 5 * 60_000;
export const rosterSettled = (endDateUtc: string | null | undefined, nowMs: number): boolean => {
  const end = endDateUtc ? Date.parse(endDateUtc) : NaN;
  return Number.isFinite(end) && nowMs > end + ROSTER_SETTLED_AFTER_END_MIN * 60_000;
};
const settledTag = (env: string, id: number) => `app-roster-settled:${env}:${id}`;

async function rosterIds(env: MatchdayEnv, m: { id: number; endDateUtc?: string | null }, nowMs: number): Promise<number[]> {
  if (env !== "production" || !rosterSettled(m.endDateUtc, nowMs)) return realIds(await fetchPlayersLive(env, m.id));
  const read = () => unstable_cache(async () => ({ ids: realIds(await fetchPlayersLive(env, m.id)), at: Date.now() }),
    ["app-roster-settled-v1", env, String(m.id)], { revalidate: FINISHED_ROSTER_MAX_AGE_MS / 1000, tags: [todayTag(env), settledTag(env, m.id)] })();
  let c = await read();
  // The data cache serves a stale copy however old while it refreshes; older than the limit is read again first.
  if (Date.now() - c.at > FINISHED_ROSTER_MAX_AGE_MS) {
    revalidateTag(settledTag(env, m.id), { expire: 0 });
    c = await read();
  }
  return c.ids;
}

export async function summariesLive(
  env: MatchdayEnv, sb: SupabaseClient, matches: { id: number; startDateUtc: string; endDateUtc?: string | null; isCancelled: boolean }[], nowMs: number,
): Promise<Map<number, CheckinSummary | null>> {
  const open = matches.filter((m) => !m.isCancelled && checkinOpen(Date.parse(m.startDateUtc), nowMs));
  const out = new Map<number, CheckinSummary | null>();
  const marks = await fetchMarks(sb, env, open.map((m) => m.id));
  if (!marks) return out; // staging: no marks exist, so no summary is honest
  await mapLimit(open, 6, async (m) => {
    try {
      const ids = await rosterIds(env, m, nowMs);
      out.set(m.id, summarizeCheckin(ids, marks.get(m.id) ?? [], Date.parse(m.startDateUtc)));
    } catch { out.set(m.id, null); }
  });
  return out;
}

/** One match's check-in summary from its live roster and its marks (Clubhouse-owned, production). */
export function checkinFor(rows: PlayerRaw[], marks: Mark[], kickoffUtcMs: number): CheckinSummary {
  return summarizeCheckin(realIds(rows), marks, kickoffUtcMs);
}

/** The roster as the app shows it. Phone is display-only, as on the desktop panel. */
export function rosterOut(rows: PlayerRaw[], marks: Mark[] | null) {
  const byPlayer = new Map((marks ?? []).map((k) => [Number(k.player_id), k]));
  return countedPlayers(rows).map((p) => {
    const mk = byPlayer.get(Number(p.userId));
    return {
      userMatchId: num(p.id), playerId: num(p.userId),
      name: [p.user?.firstName, p.user?.lastName].filter(Boolean).join(" ").trim() || `Player ${p.userId}`,
      team: num(p.team), bib: num(p.playerNumber),
      userType: typeof p.userType === "string" ? p.userType : null,
      fake: rosterRowIsFake(p),
      phone: typeof p.user?.phoneNumber === "string" && p.user.phoneNumber.trim() !== "" ? p.user.phoneNumber : null,
      checkin: mk ? { status: mk.status, markedAt: mk.marked_at } : null,
    };
  });
}

/**
 * THE REVIEWS ON A LIVE ROSTER. A review is a roster row with a starRating, exactly the rule
 * reviewFromRoster (mdapiMatchesSync.ts) uses for mdapi_reviews. The reviewer is first name and last
 * initial, plus their player id for the profile link; nothing else about them leaves this function.
 * Newest first.
 */
export const LOW_RATING_MAX = 3;
const tagLabel = (t: string) => { const s = t.trim().toLowerCase().replace(/_/g, " "); return s.charAt(0).toUpperCase() + s.slice(1); };
export function reviewsOut(rows: PlayerRaw[]) {
  return rows
    .filter((p) => p.starRating != null && Number.isFinite(Number(p.starRating)))
    .map((p) => {
      const first = p.user?.firstName?.trim() ?? "";
      const last = p.user?.lastName?.trim() ?? "";
      const tags = Array.isArray(p.tagsRating) ? p.tagsRating.filter((t): t is string => typeof t === "string" && t.trim() !== "").map(tagLabel) : [];
      return {
        id: num(p.id),
        // The reviewer's player id, so the app can open their profile (Ryan, 2026-10-31). The
        // profile itself is read through Player Lookup, which applies its own city boundary.
        playerId: num(p.userId),
        name: [first, last ? `${last.charAt(0).toUpperCase()}.` : ""].filter(Boolean).join(" ") || "Player",
        stars: Number(p.starRating),
        tags,
        comment: typeof p.comment === "string" && p.comment.trim() !== "" ? p.comment.trim() : null,
        ratedAt: typeof p.updatedAtRating === "string" ? p.updatedAtRating : null,
      };
    })
    .sort((a, b) => (b.ratedAt ? Date.parse(b.ratedAt) : 0) - (a.ratedAt ? Date.parse(a.ratedAt) : 0));
}
