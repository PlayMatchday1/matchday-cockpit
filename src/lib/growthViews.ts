// Server-side reads over the growth_* materialized views (migration 0096). No
// full-table fetch, no keyset over participation rows, no in-process cache of raw
// rows — Postgres does the aggregation, these just shape the rows for the cards.
// The abbr→display city map (CITY_CODE_TO_DISPLAY) and canonicalVenueName stay in
// Node, their single source of truth.

import type { SupabaseClient } from "@supabase/supabase-js";
import { CITY_CODE_TO_DISPLAY } from "./scheduleReconcile";
import { canonicalVenueName } from "./venueResolver";
import { isPaidMemberSubscription } from "./membershipStats";
import { loadOffUs, usCells, usProfile, type CohortCell, type OffUs } from "./usScope";
import type { ProfileRow } from "./growthFromViews";

const UNKNOWN_CITY = "Unknown city";
export function cityDisplay(abbr: string | null): string {
  if (!abbr) return UNKNOWN_CITY;
  return CITY_CODE_TO_DISPLAY[abbr] ?? abbr;
}
export function cityAbbrFromDisplay(display: string): string | null {
  if (display === "All cities" || display === "Network (all cities)") return null;
  for (const [abbr, name] of Object.entries(CITY_CODE_TO_DISPLAY)) if (name === display) return abbr;
  return display; // already an abbr / unmapped
}
export function fieldDisplay(title: string | null, id: number | null): string {
  return canonicalVenueName(title ?? "") || (id != null ? `Field ${id}` : "Unknown field");
}

async function selectAllRange<T>(
  q: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const out: T[] = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await q(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if (!data || data.length < PAGE) break;
  }
  return out;
}

export type CohortMatrixPayload = {
  cohortMonths: string[];
  nowMonth: string;
  cities: string[]; // display names, for the filters
  city: string; // which city this payload is for ("all" or an abbr's display)
  cells: { month: string; age: number; players: number }[]; // ages 0..12
  generatedAt: string;
};

/* EVERY COHORT CELL, US ONLY (lib/usScope). The view is added up already, so the people who are not in a US count
 * (and the off-US months of one who is) are read from their profiles and taken back off it. */
export const PROFILE = "user_id, first_match_date, first_match_month, first_match_city, first_match_field_title, first_match_field_id, last_match_date, last_match_city, last_match_field_title, last_match_field_id, matches_played, city_counts, ev";
async function usCohorts(sb: SupabaseClient): Promise<{ cells: CohortCell[]; off: OffUs; touched: ProfileRow[] }> {
  const cells = await selectAllRange<CohortCell>((from, to) => sb.from("growth_cohort_matrix").select("first_match_month, age, city, players")
    .order("first_match_month").order("age").order("city").range(from, to));
  const off = await loadOffUs(sb, cells.map((c) => c.city ?? ""));
  const touched = new Map<number, ProfileRow>();
  const ids = [...off.players];
  for (let i = 0; i < ids.length; i += 300) {
    const { data, error } = await sb.from("growth_player_profile").select(PROFILE).in("user_id", ids.slice(i, i + 300));
    if (error) throw new Error(error.message);
    for (const p of (data ?? []) as unknown as ProfileRow[]) touched.set(p.user_id, p);
  }
  for (const c of off.cities) for (const p of await selectAllRange<ProfileRow>((from, to) => sb.from("growth_player_profile").select(PROFILE)
    .not(`city_counts->>${c}`, "is", null).order("user_id").range(from, to) as unknown as PromiseLike<{ data: ProfileRow[] | null; error: { message: string } | null }>)) touched.set(p.user_id, p);
  return { cells: usCells(cells, [...touched.values()], off), off, touched: [...touched.values()] };
}

// The cohort/curve payload for one city (or all-cities when cityAbbr is null).
export async function fetchCohortMatrix(sb: SupabaseClient, cityAbbr: string | null): Promise<CohortMatrixPayload> {
  const nowMonth = new Date().toISOString().slice(0, 7);
  // The all-cities rollup is stored as city IS NULL; a specific city as city = abbr.
  // ALL ages (not capped at 12): the retention CURVE runs 0..(months since first
  // match), well past 12. The cohort TABLE still caps at 12 client-side.
  const { cells } = await usCohorts(sb);
  const rows = cells.filter((c) => c.city === cityAbbr);
  const cities = [...new Set(cells.filter((c) => c.city != null && c.age === 0).map((c) => cityDisplay(c.city)))].sort((a, b) => a.localeCompare(b));
  return {
    cohortMonths: [...new Set(rows.map((r) => r.first_match_month))].sort(),
    nowMonth,
    cities,
    city: cityAbbr == null ? "all" : cityDisplay(cityAbbr),
    cells: rows.map((r) => ({ month: r.first_match_month, age: r.age, players: r.players })),
    generatedAt: new Date().toISOString(),
  };
}

// One cohort split across cities (the city-detail drill-down), ages 0..12.
export async function fetchCohortCities(sb: SupabaseClient, cohort: string) {
  const { cells } = await usCohorts(sb);
  return {
    cohort,
    nowMonth: new Date().toISOString().slice(0, 7),
    rows: cells.filter((r) => r.first_match_month === cohort && r.age <= 12).map((r) => ({ age: r.age, city: r.city == null ? null : cityDisplay(r.city), players: r.players })),
  };
}

// Drill-down: cohort roster (age 0) / churned players (age >= 1) — SQL set
// subtraction via the growth_cohort_players function. cityAbbr null = all cities.
export async function fetchCohortPlayers(sb: SupabaseClient, cohort: string, age: number, cityAbbr: string | null) {
  type Row = { user_id: number; first_match_city: string | null; first_match_field_title: string | null; first_match_field_id: number | null; last_match_date: string; matches_played: number };
  // PAGED (2027-01-02): one call stops at 1,000 rows, and December 2026's cohort is 1,066.
  const data = await selectAllRange<Row>((from, to) => sb.rpc("growth_cohort_players", { p_cohort: cohort, p_age: age, p_city: cityAbbr })
    .order("last_match_date", { ascending: false }).order("user_id").range(from, to) as unknown as PromiseLike<{ data: Row[] | null; error: { message: string } | null }>);
  const { off, touched } = await usCohorts(sb);
  const gone = new Set(touched.filter((p) => !usProfile(p, off)).map((p) => p.user_id));
  return data.filter((r) => !gone.has(r.user_id) && !off.cities.has(r.first_match_city ?? "")).map((r) => ({
    u: r.user_id,
    city: cityDisplay(r.first_match_city),
    field: fieldDisplay(r.first_match_field_title, r.first_match_field_id),
    last: r.last_match_date,
    matches: r.matches_played,
  }));
}

// Potential-churn list over growth_player_profile. Ranked by MATCHES PLAYED desc
// (days-inactive breaks ties) — the point is finding deeply-involved players who
// stopped, not whoever's oldest. Two time bounds form a WINDOW on last_match_date:
//   floor "inactive for N days"  ⇔ last_match_date <= today − N   (the ceiling of recency)
//   ceiling "last played after D" ⇔ last_match_date >= D          (optional; default none)
// so the kept set is D <= last_match_date <= (today − N). If D is more recent than
// (today − N) the window is empty — the route surfaces that rather than a blank table.
// The Churn list moved to churn_player_field (0264) on 2026-11-09: src/lib/churnModel.ts + churnLoad.ts.

// Best-effort refresh of the growth_* materialized views (rpc → refresh_growth_views).
// Non-fatal: a refresh failure must not fail the backfill/commit that triggered it.
export async function refreshGrowthViews(sb: SupabaseClient): Promise<void> {
  try {
    const { error } = await sb.rpc("refresh_growth_views");
    if (error) console.warn("[growth] refresh_growth_views failed:", error.message);
  } catch (e) {
    console.warn("[growth] refresh_growth_views threw:", e instanceof Error ? e.message : String(e));
  }
}

/* THE PLAYER FINDER'S PRECOMPUTED SET (migration 0147), refreshed on the same trigger and with the
 * same posture as the growth views: best-effort, never fails the sync. It lives beside them rather
 * than in its own module because it is the same decision — a set built from the mirror has to be
 * rebuilt when the mirror moves, or the page serves a fast, confident, wrong answer.
 *
 * IF THIS DOES NOT RUN, THE PAGE SAYS SO. player_finder_freshness() compares the set's stamp to
 * the newest mdapi_matches.synced_at, and the finder prints "stale" rather than showing counts
 * that look current. That is the whole reason a warning here is enough and a throw is not. */
export async function refreshPlayerFinderViews(sb: SupabaseClient): Promise<void> {
  try {
    const { error } = await sb.rpc("refresh_player_finder_views");
    if (error) console.warn("[finder] refresh_player_finder_views failed:", error.message);
  } catch (e) {
    console.warn("[finder] refresh_player_finder_views threw:", e instanceof Error ? e.message : String(e));
  }
}
