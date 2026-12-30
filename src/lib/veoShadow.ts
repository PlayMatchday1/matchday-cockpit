/* WHAT CAMERA MATCHING WOULD DO with films already stored (Ryan, 2026-12-30). READ-ONLY: it never posts
 * and never writes. Used by the Veo review page (the suggested match on a waiting film that arrived
 * before camera decisions were stored) and by the preview list on Automated posts.
 *
 * Four reads for the whole batch, not four per film: the matches across the batch's span, the cameras,
 * the films those cameras had placed in the 30 days before, and the code map. The span is capped at
 * SHADOW_SPAN_DAYS back from the newest film; older films in the batch get no decision. */

import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { decideByCamera, type CameraDecision, type VeoCamera, type VeoRecord, type WindowMatch } from "./veoCamera";
import { getVeoCodesMap } from "./veoCodes";
import { cameraFromRow, MATCH_COLS, toWindowMatch, venueMap, type MatchRow } from "./veoIngest";

export const SHADOW_SPAN_DAYS = 21;
const PAD = 3 * 3600_000;

export type ShadowFilm = { id: string; subject: string; cameraId: string | null; startIso: string | null; endIso: string | null; durationS: number | null; startEstimated: boolean; clubSlug?: string | null };
export type ShadowMatch = { apiId: number; fieldTitle: string | null; city: string | null; startUtc: string; name: string | null };
export type ShadowResult = { decision: CameraDecision; camera: VeoCamera | null };

export async function cameraDecisionsFor(sb: SupabaseClient, films: readonly ShadowFilm[]): Promise<{ byFilm: Map<string, ShadowResult>; matches: Map<number, ShadowMatch> }> {
  const byFilm = new Map<string, ShadowResult>();
  const matchesOut = new Map<number, ShadowMatch>();
  const usable = films.filter((f) => f.cameraId && f.startIso && f.endIso).map((f) => ({ f, startMs: Date.parse(f.startIso!), endMs: Date.parse(f.endIso!) })).filter((x) => Number.isFinite(x.startMs) && x.endMs > x.startMs);
  if (!usable.length) return { byFilm, matches: matchesOut };
  const newest = Math.max(...usable.map((x) => x.endMs));
  const inSpan = usable.filter((x) => x.startMs >= newest - SHADOW_SPAN_DAYS * 86400_000);
  const lo = Math.min(...inSpan.map((x) => x.startMs)), hi = newest;
  const cameraIds = [...new Set(inSpan.map((x) => x.f.cameraId!))];

  const [winQ, camQ, placedQ, codes] = await Promise.all([
    sb.from("mdapi_matches").select(MATCH_COLS).is("deleted_at", null).gte("start_date_utc", new Date(lo - PAD).toISOString()).lte("start_date_utc", new Date(hi + PAD).toISOString()).limit(5000),
    sb.from("veo_cameras").select("camera_id, serial, cities, usual_field_ids, auto_post, last_film_at").in("camera_id", cameraIds),
    sb.from("veo_recordings").select("veo_camera_id, veo_start, matched_api_id").in("veo_camera_id", cameraIds).eq("status", "posted").not("matched_api_id", "is", null)
      .gte("veo_start", new Date(lo - 30 * 86400_000).toISOString()).limit(2000),
    getVeoCodesMap(sb),
  ]);
  const clubQ = await sb.from("veo_clubs").select("slug, cities");
  if (clubQ.error) console.error("[veo:shadow] veo_clubs read failed; no club check", clubQ.error.message);
  const clubs = new Map((clubQ.data ?? []).map((c) => [String(c.slug), ((c.cities ?? []) as string[]).filter(Boolean)]));
  for (const q of [winQ, camQ, placedQ]) if (q.error) throw new Error(`veo shadow read failed: ${q.error.message}`);
  const rows = (winQ.data ?? []) as unknown as MatchRow[];
  const placedIds = [...new Set((placedQ.data ?? []).map((p) => Number(p.matched_api_id)))];
  let placedRows: MatchRow[] = [];
  if (placedIds.length) {
    const ms = await sb.from("mdapi_matches").select(MATCH_COLS).in("api_id", placedIds);
    if (ms.error) throw new Error(`veo shadow read failed: ${ms.error.message}`);
    placedRows = (ms.data ?? []) as unknown as MatchRow[];
  }
  const venues = await venueMap(sb, [...rows, ...placedRows]);
  const all = rows.map((r) => toWindowMatch(r, venues)).filter((m): m is WindowMatch => !!m);
  for (const r of rows) if (r.start_date_utc) matchesOut.set(Number(r.api_id), { apiId: Number(r.api_id), fieldTitle: r.field_title, city: r.city_identifier, startUtc: r.start_date_utc, name: r.name });
  const placedField = new Map(placedRows.map((m) => [Number(m.api_id), m.field_id == null ? null : Number(m.field_id)]));
  const placedCity = new Map(placedRows.map((m) => [Number(m.api_id), m.city_identifier]));
  const cams = new Map((camQ.data ?? []).map((c) => [String(c.camera_id), cameraFromRow(c as Parameters<typeof cameraFromRow>[0])]));

  for (const { f, startMs, endMs } of inSpan) {
    const record: VeoRecord = { cameraId: f.cameraId, startMs, endMs, durationS: f.durationS, startEstimated: f.startEstimated, title: null };
    const near = all.filter((m) => m.startMs >= startMs - PAD && m.startMs <= endMs + PAD);
    const camera = cams.get(f.cameraId!) ?? null;
    const recentVenues = (placedQ.data ?? [])
      // only films placed in the camera's own city count toward its usual venue (see loadCameraContext)
      .filter((p) => !camera?.cities.length || camera.cities.includes(String(placedCity.get(Number(p.matched_api_id)))))
      .filter((p) => p.veo_camera_id === f.cameraId && p.veo_start && Date.parse(String(p.veo_start)) < startMs && Date.parse(String(p.veo_start)) >= startMs - 30 * 86400_000)
      .map((p) => { const fid = placedField.get(Number(p.matched_api_id)); return fid != null ? venues.get(fid) ?? null : null; })
      .filter((v): v is string => !!v);
    const clubCities = f.clubSlug ? clubs.get(f.clubSlug) ?? null : null;
    byFilm.set(f.id, { decision: decideByCamera({ subject: f.subject, record, camera, matches: near, codes: codes.map, recentVenues, clubCities: clubCities?.length ? clubCities : null }), camera });
  }
  return { byFilm, matches: matchesOut };
}
