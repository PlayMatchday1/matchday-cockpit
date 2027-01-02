/* WHO AND WHAT IS IN A US COUNT (Ryan, 2027-01-02), DECIDED ONCE. A city on its own Stripe account (Warsaw) is
 * left out of every US count, for every month. Each thing is judged by its own city (lib/cityAccount has the setting):
 *   a match, a field, a spot   the city the match is in
 *   a registration             the city the player declared
 *   a player who played        the player's own city, and the match they played is in a US city
 * The own city is the declared one, MatchDay's preferableCity. Every player who has played has one (19,096 of 19,096,
 * 2027-01-02). Both halves of the last rule matter for five people today: three Warsaw players who have only played
 * in the US, and two US players who have only played in Warsaw. Asking both keeps the city rows adding up to the total.
 * New York and El Paso are on the US account and stay in. */
import type { SupabaseClient } from "@supabase/supabase-js";
import { HOME_ACCOUNT_SELECT, isUsRow, type CityAccountRow } from "./cityAccount";
import { offUsCityCodes } from "./cityAccountLoad";
import { cityNameFor } from "./cityScope";
import type { ProfileRow } from "./growthFromViews";

export type OffUs = { players: ReadonlySet<number>; cities: ReadonlySet<string> };
/** For the Warsaw account's own screens, which show Warsaw: nothing is left out. */
export const NOTHING_LEFT_OUT: OffUs = { players: new Set(), cities: new Set() };

/** Every player whose own city is off the US account: 446 on 2027-01-02. Asked by city code, which is indexed; asking by
 *  the setting inside `raw` opens every player's stored record and timed out when several pages asked at once. Warsaw is
 *  always asked for; a new city on its own account once it has a match. */
export async function offUsPlayers(sb: SupabaseClient, cities: Iterable<string>): Promise<Set<number>> {
  const codes = [...new Set([...cities, "WAW"])];
  const out = new Set<number>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("mdapi_users").select(`id, preferable_city_normalized, ${HOME_ACCOUNT_SELECT}`)
      .in("preferable_city_normalized", codes).order("id").range(from, from + 999);
    if (error) throw new Error(`players outside the US: ${error.message}`);
    const rows = (data ?? []) as unknown as (CityAccountRow & { id: number })[];
    for (const r of rows) if (!isUsRow(r)) out.add(Number(r.id));
    if (rows.length < 1000) return out;
  }
}
export async function loadOffUs(sb: SupabaseClient, cityCodes: Iterable<string>): Promise<OffUs> {
  const cities = await offUsCityCodes(sb, new Set([...cityCodes, "WAW"])); // Warsaw is always asked about, whatever the caller lists
  const players = await offUsPlayers(sb, cities);
  return { players, cities };
}

const cityOfEv = (e: string) => e.split("|")[1];
/** The profile as a US count sees it: null for a player who is not in one, and only the US play of one who is. */
export function usProfile(p: ProfileRow, off: OffUs): ProfileRow | null {
  if (off.players.has(p.user_id)) return null;
  const ev = (p.ev ?? []).filter((e) => !off.cities.has(cityOfEv(e)));
  if (ev.length === (p.ev ?? []).length) return p;
  if (!ev.length) return null;
  const city_counts = Object.fromEntries(Object.entries(p.city_counts ?? {}).filter(([c]) => !off.cities.has(c)));
  const byMonth = [...ev].sort(), at = (e: string) => { const [month, city, title, id] = e.split("|"); return { month, city: city || null, title: title || null, id: id ? Number(id) : null }; };
  const a = at(byMonth[0]), z = at(byMonth[byMonth.length - 1]);
  // The view keeps days only for the first and last match ever. If one of those was off the US, the month is what is known.
  return {
    ...p, ev, city_counts, matches_played: Object.values(city_counts).reduce((n, x) => n + x, 0),
    ...(off.cities.has(p.first_match_city ?? "") ? { first_match_month: a.month, first_match_date: `${a.month}-01`, first_match_city: a.city, first_match_field_title: a.title, first_match_field_id: a.id } : {}),
    ...(off.cities.has(p.last_match_city ?? "") ? { last_match_date: `${z.month}-01`, last_match_city: z.city, last_match_field_title: z.title, last_match_field_id: z.id } : {}),
  };
}
export const usProfiles = (rows: readonly ProfileRow[], off: OffUs): ProfileRow[] => rows.flatMap((p) => usProfile(p, off) ?? []);

/* ── RETENTION. The cohort view is already added up, so the people who leave are taken back off it. ───────── */
export type CohortCell = { first_match_month: string; age: number; city: string | null; players: number };
const index = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7));
/** One person's cells: one per month they played, in their first match's city. */
export function cellsOf(p: ProfileRow): { month: string; age: number; city: string | null }[] {
  return [...new Set((p.ev ?? []).map((e) => e.split("|")[0]))].map((m) => ({ month: p.first_match_month, age: index(m) - index(p.first_match_month), city: p.first_match_city }));
}
/** `touched`: the full profile of everyone whose US profile differs from it. */
export function usCells(cells: readonly CohortCell[], touched: readonly ProfileRow[], off: OffUs): CohortCell[] {
  const delta = new Map<string, number>(), key = (m: string, a: number, c: string | null) => `${m}|${a}|${c ?? ""}`;
  const put = (p: ProfileRow, by: number) => { for (const c of cellsOf(p)) for (const city of [c.city, null]) { const k = key(c.month, c.age, city); delta.set(k, (delta.get(k) ?? 0) + by); } };
  for (const p of touched) { put(p, -1); const us = usProfile(p, off); if (us) put(us, 1); }
  // A US player whose first match was in Warsaw starts in a later month here, which may have no row yet.
  const have = new Set(cells.map((c) => key(c.first_match_month, c.age, c.city)));
  const fresh = [...delta].filter(([k, n]) => n > 0 && !have.has(k)).map(([k]) => { const [m, a, city] = k.split("|"); return { first_match_month: m, age: Number(a), city: city || null, players: 0 }; });
  return [...cells, ...fresh].filter((c) => c.city == null || !off.cities.has(c.city))
    .map((c) => ({ ...c, players: c.players + (delta.get(key(c.first_match_month, c.age, c.city)) ?? 0) })).filter((c) => c.players > 0);
}

/* ── SIGN-UPS. A registration is judged by the city the player declared. The daily view carries the name ("Warsaw"). ─── */
export const offUsNames = (off: OffUs): ReadonlySet<string> => new Set([...off.cities].map((c) => (cityNameFor(c) ?? c).toLowerCase()));
export const usDeclared = (declared: string | null | undefined, names: ReadonlySet<string>): boolean => !names.has((declared ?? "").trim().toLowerCase());
