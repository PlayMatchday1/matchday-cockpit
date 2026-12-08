// PLAYER PROFILES (Ryan, 2026-12-06): what players picked on their Player Card, by account city.
//
//   GET ?active=1                                  the summary: all cities in scope, then each city
//   GET ?active=1&rows=<metric>&city=<code>&value=  the rows behind one number (an info box)
//
// WHO: Player Lifecycle access, or a city manager. SCOPE comes from the SESSION, never the request:
// a confined account (every city manager is one) gets its own city and nothing else; ?city= may only
// agree with it, and anything else is a 403, as /api/reviews does. A confined city that is not one of
// ours (Warsaw), or one that does not resolve, is refused.
//
// Reads only our database copy (playerProfilesLoad.ts). The rows carry id, name and city plus what
// was picked: no email or phone. Kept 5 minutes per scope; the data changes once a night.

import { resolveSessionUser } from "@/lib/adminAuth";
import { can } from "@/lib/capabilities";
import { cityManagerGate } from "@/lib/cityManagerAuth";
import { assertConfinedRoute, confinedCity, isConfined } from "@/lib/cityConfinement";
import { CITY_ABBR_TO_COCKPIT } from "@/lib/cityMap";
import { loadProfiles, PROFILE_CITY_CODES, ACTIVE_DAYS, type ProfilesData } from "@/lib/playerProfilesLoad";
import { summarize, selectRows, formatLabel, type Metric, type ProfilePlayer } from "@/lib/playerProfiles";
import { nationName } from "@/lib/nations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const TTL_MS = 5 * 60_000;
const cache = new Map<string, { at: number; data: ProfilesData }>();
const METRICS: readonly Metric[] = ["players", "formatAnswered", "format", "nationPicked", "nation", "clubPicked", "noClub", "club"];

export async function GET(req: Request) {
  const sess = await resolveSessionUser(req);
  if (!sess.ok) return Response.json({ error: sess.error }, { status: sess.status });
  const route = assertConfinedRoute(sess.row, req.url);
  if (!route.ok) return Response.json({ error: route.error }, { status: route.status });
  const cm = cityManagerGate(sess.row, sess.email);
  if (!can(sess.row, "lifecycle", sess.email) && !cm.ok) {
    return Response.json({ error: "Player Profiles needs Player Lifecycle access." }, { status: 403 });
  }

  // THE SCOPE. Confined: its own city, or nothing when that city is not one of ours. Otherwise all.
  const scope = isConfined(sess.row) ? (confinedCity(sess.row) ?? "") : null;
  if (scope !== null && !PROFILE_CITY_CODES.includes(scope)) {
    return Response.json({ error: "Player Profiles covers our own cities, and your account's city is not one of them." }, { status: 403 });
  }
  const q = new URL(req.url).searchParams;
  const asked = q.get("city");
  if (asked && asked !== "all") {
    if (!PROFILE_CITY_CODES.includes(asked)) return Response.json({ error: `${JSON.stringify(asked)} is not one of our cities.` }, { status: 400 });
    if (scope !== null && asked !== scope) return Response.json({ error: `You are scoped to ${scope}. This account cannot read ${asked}.` }, { status: 403 });
  }
  if (asked === "all" && scope !== null) return Response.json({ error: `You are scoped to ${scope}.` }, { status: 403 });

  const key = scope ?? "*";
  let hit = cache.get(key);
  if (!hit || Date.now() - hit.at > TTL_MS) {
    try {
      hit = { at: Date.now(), data: await loadProfiles(sess.supabase, scope) };
    } catch (e) {
      return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
    }
    cache.set(key, hit);
  }
  const d = hit.data;
  const active = q.get("active") === "1";
  const base = active ? d.players.filter((p) => p.active) : d.players;
  const clubName = (id: number) => d.clubNames.get(id) ?? `Club ${id}`;
  const cityCodes = scope ? [scope] : [...PROFILE_CITY_CODES];
  const meta = {
    ready: d.ready, scope, active, activeDays: ACTIVE_DAYS, activeCutoff: d.activeCutoff,
    cardsReadAt: d.cardsReadAt, playedAsOf: d.playedAsOf, excluded: d.excluded,
  };
  if (!d.ready) return Response.json({ ...meta, total: null, cities: [] });

  const rowsMetric = q.get("rows");
  if (rowsMetric) {
    if (!METRICS.includes(rowsMetric as Metric)) return Response.json({ error: `Unknown rows ${JSON.stringify(rowsMetric)}.` }, { status: 400 });
    const inCity = asked && asked !== "all" ? base.filter((p) => p.city === asked) : base;
    const rows = selectRows(inCity, rowsMetric as Metric, q.get("value")).map((p) => describe(p, clubName));
    return Response.json({ ...meta, rows });
  }

  return Response.json({
    ...meta,
    total: summarize(base, clubName),
    cities: cityCodes.map((c) => ({ code: c, label: CITY_ABBR_TO_COCKPIT[c], ...summarize(base.filter((p) => p.city === c), clubName) })),
  });
}

/** One info-box row: who, where, and what they picked, in words. */
function describe(p: ProfilePlayer, clubName: (id: number) => string) {
  return {
    id: p.id, name: p.name, city: CITY_ABBR_TO_COCKPIT[p.city] ?? p.city,
    formats: p.formats.map(formatLabel).join(", ") || "None picked",
    nation: p.nation ? nationName(p.nation) : "",
    club: p.clubId !== null ? clubName(p.clubId) : p.noClub ? "No club" : "",
  };
}
