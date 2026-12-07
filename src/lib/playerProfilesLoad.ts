// PLAYER PROFILES, the load: our database copy only (mdapi_users, mdapi_clubs, churn_player_field,
// growth_person_link, player_area_sync_runs). No MatchDay API request. Server-only.
//
// READY means the backend sends the card fields AND a complete full player pass has written them:
// some row carries preferred_match_formats and was synced inside the last complete full pass's
// window. Before that the page shows "Waiting on backend data" and no number. The second half
// matters: on the day the backend change lands, the hourly signup sync fills only the newest
// signups, and counting those alone would look like a working page with tiny numbers.
//
// FRESHNESS: card picks arrive with the 3 AM Central full pass (an edit is a day old at most);
// "played" is Churn's nightly rebuild. Both times are returned and shown in the info boxes.

import type { SupabaseClient } from "@supabase/supabase-js";
import { CITY_ABBR_TO_COCKPIT } from "./cityMap";
import { todayBusinessDate } from "./goalPace";
import type { ProfilePlayer } from "./playerProfiles";

/** Our cities, by code, the order the page shows them (alphabetical by name, cityOrder.ts). */
export const PROFILE_CITY_CODES: readonly string[] = Object.keys(CITY_ABBR_TO_COCKPIT)
  .sort((a, b) => CITY_ABBR_TO_COCKPIT[a].localeCompare(CITY_ABBR_TO_COCKPIT[b]));
export const ACTIVE_DAYS = 90;

/** @matchday.com and @playmatchday.com: staff and fake players, never counted. */
export const isExcludedEmail = (email: string | null | undefined) => /@(play)?matchday\.com$/i.test((email ?? "").trim());

export type ProfilesData = {
  ready: boolean;
  players: ProfilePlayer[];       // the base, every city in scope; `active` set
  clubNames: Map<number, string>;
  cardsReadAt: string | null;     // the last complete full pass that wrote card fields (finished_at)
  playedAsOf: string | null;      // churn_player_field.refreshed_at
  activeCutoff: string;           // YYYY-MM-DD, Central
  excluded: { staffEmail: number; fakeFlag: number; notRead: number };
};

type UserRow = {
  id: number; first_name: string | null; last_name: string | null; email: string | null;
  preferable_city_normalized: string | null; is_fake_player: boolean | null; nation_code: string | null;
  club_id: number | null; no_club: boolean | null; preferred_match_formats: string[] | null; synced_at: string | null;
};

async function allRows<T>(make: () => { range: (a: number, b: number) => PromiseLike<{ data: unknown; error: { message: string } | null }> }, what: string): Promise<T[]> {
  const out: T[] = [];
  for (let f = 0; ; f += 1000) {
    const { data, error } = await make().range(f, f + 999);
    if (error) throw new Error(`${what}: ${error.message}`);
    const rows = (data ?? []) as T[];
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

/** YYYY-MM-DD minus n days (calendar arithmetic, no time zone). */
export function minusDays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

/** `scope` null = every one of our cities; a code = that city only (a city manager's). */
export async function loadProfiles(sb: SupabaseClient, scope: string | null, now = new Date()): Promise<ProfilesData> {
  const cities = scope ? PROFILE_CITY_CODES.filter((c) => c === scope) : [...PROFILE_CITY_CODES];
  const activeCutoff = minusDays(todayBusinessDate(now), ACTIVE_DAYS);
  const empty: ProfilesData = { ready: false, players: [], clubNames: new Map(), cardsReadAt: null, playedAsOf: null, activeCutoff, excluded: { staffEmail: 0, fakeFlag: 0, notRead: 0 } };
  if (cities.length === 0) return empty;

  const pass = await sb.from("player_area_sync_runs").select("started_at,finished_at")
    .eq("kind", "full").eq("complete", true).not("finished_at", "is", null)
    .order("started_at", { ascending: false }).limit(1).maybeSingle<{ started_at: string; finished_at: string }>();
  if (pass.error) throw new Error(`player_area_sync_runs: ${pass.error.message}`);

  if (!pass.data) return empty;
  // One count first, so a page waiting on the backend costs one query, not a read of every player.
  const probe = await sb.from("mdapi_users").select("id", { count: "exact", head: true })
    .in("preferable_city_normalized", cities).not("preferred_match_formats", "is", null)
    .gte("synced_at", pass.data.started_at).lte("synced_at", pass.data.finished_at);
  if (probe.error) throw new Error(`mdapi_users: ${probe.error.message}`);
  if (!probe.count) return empty;
  return { ...(await loadBase(sb, cities, activeCutoff)), ready: true, cardsReadAt: pass.data.finished_at };
}

/** The ready branch's reads, on their own so they can be run while the backend still sends nothing. */
export async function loadBase(sb: SupabaseClient, cities: readonly string[], activeCutoff: string):
  Promise<Omit<ProfilesData, "ready" | "cardsReadAt">> {
  const cols = "id,first_name,last_name,email,preferable_city_normalized,is_fake_player,nation_code,club_id,no_club,preferred_match_formats,synced_at";
  const [users, unread] = await Promise.all([
    allRows<UserRow>(() => sb.from("mdapi_users").select(cols)
      .in("preferable_city_normalized", [...cities]).not("preferred_match_formats", "is", null).order("id"), "mdapi_users"),
    allRows<Pick<UserRow, "email" | "is_fake_player">>(() => sb.from("mdapi_users").select("email,is_fake_player")
      .in("preferable_city_normalized", [...cities]).is("preferred_match_formats", null).order("id"), "mdapi_users unread"),
  ]);

  const [links, played, clubs] = await Promise.all([
    allRows<{ account_id: number; person_id: number }>(() => sb.from("growth_person_link").select("account_id,person_id").order("account_id"), "growth_person_link"),
    allRows<{ person_id: number; refreshed_at: string }>(() => sb.from("churn_player_field").select("person_id,refreshed_at")
      .gte("last_played", activeCutoff).order("person_id").order("venue_key"), "churn_player_field"),
    allRows<{ id: number; name: string; short_name: string | null }>(() => sb.from("mdapi_clubs").select("id,name,short_name").order("id"), "mdapi_clubs"),
  ]);
  const personOf = new Map(links.map((l) => [l.account_id, l.person_id]));
  const activePersons = new Set(played.map((r) => r.person_id));
  const playedAsOf = played.reduce<string | null>((m, r) => (m === null || r.refreshed_at > m ? r.refreshed_at : m), null);

  const excluded = { staffEmail: 0, fakeFlag: 0, notRead: 0 };
  const players: ProfilePlayer[] = [];
  // Unread rows are counted under the same order of exclusions, so each account lands in one bucket.
  for (const u of unread) {
    if (isExcludedEmail(u.email)) excluded.staffEmail++;
    else if (u.is_fake_player === true) excluded.fakeFlag++;
    else excluded.notRead++;
  }
  for (const u of users) {
    if (isExcludedEmail(u.email)) { excluded.staffEmail++; continue; }
    if (u.is_fake_player === true) { excluded.fakeFlag++; continue; }
    if (u.preferred_match_formats === null) { excluded.notRead++; continue; }
    players.push({
      id: u.id,
      name: [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || `Player ${u.id}`,
      city: u.preferable_city_normalized as string,
      formats: u.preferred_match_formats,
      nation: u.nation_code,
      clubId: u.club_id,
      noClub: u.no_club === true,
      active: activePersons.has(personOf.get(u.id) ?? u.id),
    });
  }
  return { players, activeCutoff, playedAsOf, excluded, clubNames: new Map(clubs.map((c) => [c.id, c.name])) };
}
