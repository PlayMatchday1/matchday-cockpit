// POST /api/growth/locations/test-fields/impact: what fields at these pins would add. READ ONLY,
// Supabase only, never MatchDay. Body { pins: [{ key, lat, lng }], membersFor? }, saved pins and
// unsaved ones alike. The model is src/lib/testFieldImpact.ts; the answer is counts only, never a
// player row. `membersFor` is the key of the ONE pin whose player ids an admin gets (the selected pin).
//
// HUNDREDS OF PINS (2026-12-29). This route refused more than 25 pins, counted across every city, and
// the page sends every saved pin, so the 26th saved pin turned every number off for everyone. The cap
// was guarding two real costs, and both are gone:
//   LAST PLAY came from the live roster rows of everyone within 15 mi of a pin (fetchPlayHistory,
//   200 ids a request, one after another): 6 s for 25 pins, and a few hundred pins cover whole cities.
//   It now comes from the hourly precompute the map itself uses (locations_play_stats, playStats.ts);
//   the live read is only the fallback when that table is empty.
//   EVERY PIN CARRIED ITS PLAYER LIST: 830 KB for 25 pins, so about 135 pins reached Vercel's 4.5 MB
//   response limit. Only `membersFor` carries one now.
// MAX_PINS is what is left: a bound on the work (pins x bubbles), not a product limit. Raise it with a
// measurement, not on its own.

import { authenticateCapability } from "@/lib/capabilityAuth";
import { selectAll } from "@/lib/supabasePagination";
import { activeFields } from "@/lib/locationsMap";
import { fetchFieldSnapshots, fetchLatestCities, fetchVenueLinks } from "@/lib/locationsData";
import { groupIntoUnits } from "@/lib/venueUnits";
import { fetchPlayHistory } from "@/lib/playHistory";
import { fetchPlayStatsRaw } from "@/lib/playStats";
import { playersNearPins, testFieldBubbles, testFieldImpact, type PinPoint, type TestPlayerRow } from "@/lib/testFieldImpact";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_PINS = 3000;

export async function POST(req: Request) {
  const auth = await authenticateCapability(req, "growth");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const sb = auth.supabase;

  let body: { pins?: unknown; membersFor?: unknown };
  try { body = await req.json(); } catch { return Response.json({ error: "Body is not JSON." }, { status: 400 }); }
  const raw = Array.isArray(body.pins) ? body.pins : [];
  if (raw.length > MAX_PINS) return Response.json({ error: `At most ${MAX_PINS.toLocaleString("en-US")} test pins at a time.` }, { status: 400 });
  const membersFor = auth.isAdmin && typeof body.membersFor === "string" && body.membersFor ? body.membersFor : null;
  const pins: PinPoint[] = [];
  for (const p of raw as Record<string, unknown>[]) {
    const lat = Number(p?.lat), lng = Number(p?.lng), key = String(p?.key ?? "");
    if (!key || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return Response.json({ error: "Each pin needs a key and a valid lat and lng." }, { status: 400 });
    }
    pins.push({ key, lat, lng });
  }

  try {
    const now = new Date();
    const [players, snaps, latest, links, stats] = await Promise.all([
      selectAll<TestPlayerRow>(() => sb.from("player_area_seen")
        .select("player_id,zip,area_source,lat,lng,verdict,verdict_city_id")
        .eq("has_area", true).eq("is_internal", false).order("player_id")),
      fetchFieldSnapshots(sb, now),
      fetchLatestCities(sb),
      fetchVenueLinks(sb),
      fetchPlayStatsRaw(sb),
    ]);
    const { fields } = activeFields(snaps, latest.cities);
    const venues = groupIntoUnits(fields, links);
    const { bubbles, leftOutByCity, markets } = testFieldBubbles({ players, cities: latest.cities, venues });
    /* LAST PLAY: the stored per-field latest start (StatCell[2]), as of the hourly refresh, which is the
     * instant the map's own "last played" is as of. Live roster rows only when nothing is stored yet. */
    const lastPlayMs = new Map<number, number>();
    if (stats) {
      for (const r of stats.rows) {
        let last = -Infinity;
        for (const c of r.plays) if (c[2] > last) last = c[2];
        if (last > -Infinity) lastPlayMs.set(Number(r.player_id), last);
      }
    } else {
      const near = playersNearPins(bubbles, pins);
      const history = near.length ? await fetchPlayHistory(sb, near, new Set(fields.map((f) => f.id)), now) : null;
      for (const [id, plays] of history?.playsByPlayer ?? []) if (plays.length) lastPlayMs.set(id, Math.max(...plays.map((p) => p.ms)));
    }
    // membersFor is null for anyone but an admin, so player ids near a pin reach nobody else.
    const impact = testFieldImpact({ bubbles, leftOutByCity, markets, cities: latest.cities, venues, pins, lastPlayMs, nowMs: now.getTime(), membersFor });
    return Response.json({ ...impact, citiesAsOf: latest.asOf }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}
