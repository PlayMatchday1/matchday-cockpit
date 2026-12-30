/* THE VEO FILMS TAB of Automated posts (Ryan, 2026-12-30): what the cameras table and the last films
 * table show. Server-only reads; the wording helpers are pure and exported for the guard. */

import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { CITY_CODE_TO_DISPLAY } from "./scheduleReconcile";
import { timezoneFor } from "./cityTimezones";
import { CAMERA_REASON_LABEL, cityFromClub, suggestCity, venueKeys, type CameraDecision, type CameraReason, type FieldPlace, type WindowMatch } from "./veoCamera";
import { cameraLabel, cityName, clockIn, filmStatus, type FilmStatus } from "./veoAutomationText";

export * from "./veoAutomationText";

export type CameraView = {
  cameraId: string; label: string; serial: string | null; cities: string[]; cityLabel: string | null;
  usualFieldIds: number[]; fieldLabel: string; isNew: boolean; suggestedCity: string | null;
  lastFilmAt: string | null; lastFilmLabel: string; autoPost: boolean;
};
export type FilmView = {
  id: string; title: string; videoUrl: string; cameraSays: string; match: string; status: FilmStatus;
};
export type FieldOption = { fieldId: number; title: string; city: string };
export type VeoAutomationPayload = {
  settings: { autoPost: boolean; cameraMatching: boolean; lookupFailStreak: number; lookupLastError: string | null };
  cameras: CameraView[];
  films: FilmView[];
  needsPick: number;
  cityOptions: { code: string; name: string }[];
  fieldOptions: FieldOption[];
  /** The Veo clubs seen so far and the cities each is checked against. Empty cities = the club says nothing. */
  clubs: { slug: string; title: string; cities: string[] }[];
};

type M = { api_id: number; field_id: number | null; field_title: string | null; city_identifier: string | null; name: string | null; start_date: string | null; start_date_utc: string | null; end_date_utc: string | null; is_cancelled: boolean | null; lat: unknown; lng: unknown; field_address: string | null; field_zipcode: string | null };
const MCOLS = "api_id, field_id, field_title, field_address, field_zipcode, city_identifier, name, start_date, start_date_utc, end_date_utc, is_cancelled, lat:raw->field->lat, lng:raw->field->lng";
const num = (v: unknown): number | null => { const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN; return Number.isFinite(n) ? n : null; };

export async function loadVeoAutomation(sb: SupabaseClient): Promise<VeoAutomationPayload> {
  const since30 = new Date(Date.now() - 30 * 86400_000).toISOString();
  const since45 = new Date(Date.now() - 45 * 86400_000).toISOString();
  const [settingsQ, camsQ, filmsQ, queuedQ, recentQ, fieldsQ] = await Promise.all([
    sb.from("veo_settings").select("auto_post, camera_matching, lookup_fail_streak, lookup_last_error").eq("id", 1).maybeSingle(),
    sb.from("veo_cameras").select("camera_id, serial, cities, usual_field_ids, auto_post, last_film_at").order("last_film_at", { ascending: false, nullsFirst: false }),
    sb.from("veo_recordings").select("id, recording_id, email_subject, video_url, status, queue_reason, matched_api_id, candidate_api_ids, veo_camera_id, veo_start, veo_end, camera_decision, done_reason, received_at")
      .order("received_at", { ascending: false }).limit(12),
    sb.from("veo_recordings").select("id", { count: "exact", head: true }).eq("status", "queued"),
    sb.from("veo_recordings").select("veo_camera_id, veo_start, veo_end, matched_api_id, status, veo_club_slug").not("veo_camera_id", "is", null).gte("veo_start", since30).limit(1000),
    sb.from("mdapi_matches").select("field_id, field_title, city_identifier").is("deleted_at", null).gte("start_date_utc", since45).limit(5000),
  ]);
  for (const q of [settingsQ, camsQ, filmsQ, queuedQ, recentQ, fieldsQ]) if (q.error) throw new Error(`veo automation read failed: ${q.error.message}`);

  // field directory for the override picker and for labels
  const fieldTitle = new Map<number, { title: string; city: string }>();
  for (const f of fieldsQ.data ?? []) if (f.field_id != null && !fieldTitle.has(Number(f.field_id))) fieldTitle.set(Number(f.field_id), { title: String(f.field_title ?? `Field ${f.field_id}`), city: String(f.city_identifier ?? "") });
  const fieldOptions: FieldOption[] = [...fieldTitle.entries()].map(([fieldId, v]) => ({ fieldId, title: v.title, city: v.city })).sort((a, b) => a.city.localeCompare(b.city) || a.title.localeCompare(b.title));

  // every match a listed or recent film points at
  const films = filmsQ.data ?? [];
  const posts = films.length ? await sb.from("veo_recording_posts").select("recording_id, match_api_id").in("recording_id", films.map((f) => String(f.recording_id))) : { data: [], error: null };
  if (posts.error) throw new Error(`veo posts read failed: ${posts.error.message}`);
  const postsBy = new Map<string, number[]>();
  for (const p of posts.data ?? []) (postsBy.get(String(p.recording_id)) ?? postsBy.set(String(p.recording_id), []).get(String(p.recording_id))!).push(Number(p.match_api_id));
  const wanted = new Set<number>();
  for (const f of films) {
    if (f.matched_api_id != null) wanted.add(Number(f.matched_api_id));
    for (const id of postsBy.get(String(f.recording_id)) ?? []) wanted.add(id);
    for (const id of ((f.camera_decision as CameraDecision | null)?.candidates ?? [])) wanted.add(id);
  }
  const recent = recentQ.data ?? [];
  for (const r of recent) if (r.status === "posted" && r.matched_api_id != null) wanted.add(Number(r.matched_api_id));
  const matchById = new Map<number, M>();
  if (wanted.size) {
    const ms = await sb.from("mdapi_matches").select(MCOLS).in("api_id", [...wanted]);
    if (ms.error) throw new Error(`veo matches read failed: ${ms.error.message}`);
    for (const m of (ms.data ?? []) as unknown as M[]) matchById.set(Number(m.api_id), m);
  }

  // venues, over every field in hand
  const places = new Map<number, FieldPlace>();
  const known = await sb.from("locations_played_fields").select("field_id, lat, lng");
  for (const f of known.data ?? []) places.set(Number(f.field_id), { fieldId: Number(f.field_id), lat: num(f.lat), lng: num(f.lng), address: null, zip: null });
  for (const m of matchById.values()) if (m.field_id != null) { const id = Number(m.field_id), had = places.get(id); places.set(id, { fieldId: id, lat: had?.lat ?? num(m.lat), lng: had?.lng ?? num(m.lng), address: m.field_address, zip: m.field_zipcode }); }
  const venues = venueKeys([...places.values()]);
  const venueTitle = new Map<string, string>();
  for (const [fid, v] of venues) { const t = fieldTitle.get(fid)?.title; if (t && (!venueTitle.has(v) || t.length < venueTitle.get(v)!.length)) venueTitle.set(v, t); }

  // a new camera's suggested city: matches around its recent films
  const newCams = (camsQ.data ?? []).filter((c) => !(c.cities ?? []).length);
  const suggestion = new Map<string, string | null>();
  const clubsQ = newCams.length ? await sb.from("veo_clubs").select("slug, cities") : { data: [] as { slug: string; cities: string[] | null }[] };
  const clubCity = new Map((clubsQ.data ?? []).map((c) => [String(c.slug), cityFromClub(((c.cities ?? []) as string[]).filter(Boolean))]));
  for (const c of newCams) {
    /* THE VEO CLUB FIRST (Ryan, 2026-12-30): a club in exactly one city is the suggestion. Where its past
     * films fit is the fallback, because posts and titles can carry the mistake the club does not. Either
     * way it is only a suggestion; a person confirms it before the camera posts anything. */
    const latest = recent.filter((r) => r.veo_camera_id === c.camera_id && r.veo_club_slug).sort((a, b) => String(b.veo_start).localeCompare(String(a.veo_start)))[0];
    const fromClub = latest ? clubCity.get(String(latest.veo_club_slug)) ?? null : null;
    if (fromClub) { suggestion.set(c.camera_id, fromClub); continue; }
    const mine = recent.filter((r) => r.veo_camera_id === c.camera_id && r.veo_start && r.veo_end).map((r) => ({ startMs: Date.parse(String(r.veo_start)), endMs: Date.parse(String(r.veo_end)) }));
    if (mine.length < 3) { suggestion.set(c.camera_id, null); continue; }
    const lo = new Date(Math.min(...mine.map((x) => x.startMs)) - 3 * 3600_000).toISOString(), hi = new Date(Math.max(...mine.map((x) => x.endMs)) + 3 * 3600_000).toISOString();
    const ms = await sb.from("mdapi_matches").select(MCOLS).is("deleted_at", null).gte("start_date_utc", lo).lte("start_date_utc", hi).limit(5000);
    const wm: WindowMatch[] = ((ms.data ?? []) as unknown as M[]).map((m) => ({ apiId: Number(m.api_id), fieldId: m.field_id == null ? null : Number(m.field_id), fieldTitle: m.field_title, city: m.city_identifier, name: m.name,
      startMs: Date.parse(String(m.start_date_utc)), endMs: Date.parse(String(m.end_date_utc)), startWall: m.start_date, isCancelled: m.is_cancelled === true, venue: `f${m.field_id}` }));
    suggestion.set(c.camera_id, suggestCity(mine, wm));
  }

  const cameras: CameraView[] = (camsQ.data ?? []).map((c) => {
    const cities = (c.cities ?? []) as string[];
    const override = ((c.usual_field_ids ?? []) as number[]).map(Number);
    const placed = recent.filter((r) => r.veo_camera_id === c.camera_id && r.status === "posted" && r.matched_api_id != null)
      .map((r) => matchById.get(Number(r.matched_api_id)))
      // only films placed in the camera's own city count toward its usual venue
      .filter((m) => !!m && (cities.length === 0 || (m.city_identifier != null && cities.includes(m.city_identifier))))
      .map((m) => (m?.field_id != null ? venues.get(Number(m.field_id)) ?? null : null)).filter((v): v is string => !!v);
    const derived = placed.length > 0 && placed.every((v) => v === placed[0]) ? placed[0] : null;
    const cityLabel = cities.length ? cities.map(cityName).join(" and ") : null;
    let fieldLabel: string;
    if (!cities.length) fieldLabel = "New camera";
    else if (override.length) fieldLabel = fieldTitle.get(override[0])?.title ?? `Field ${override[0]}`;
    else if (derived) fieldLabel = venueTitle.get(derived) ?? "One venue";
    else fieldLabel = `Any ${cityLabel} field`;
    const tz = timezoneFor(cities[0]) ?? "America/Chicago";
    return {
      cameraId: c.camera_id, label: cameraLabel(c.serial, c.camera_id), serial: c.serial ?? null, cities, cityLabel, usualFieldIds: override, fieldLabel,
      isNew: !cities.length, suggestedCity: suggestion.get(c.camera_id) ?? null,
      lastFilmAt: c.last_film_at ?? null, lastFilmLabel: c.last_film_at ? clockIn(Date.parse(c.last_film_at), tz, true) : "No films yet", autoPost: c.auto_post === true,
    };
  });
  const camById = new Map(cameras.map((c) => [c.cameraId, c]));

  const filmViews: FilmView[] = films.map((f) => {
    const cam = f.veo_camera_id ? camById.get(String(f.veo_camera_id)) : undefined;
    const tz = timezoneFor(cam?.cities[0]) ?? "America/Chicago";
    const postedIds = [...new Set([...(postsBy.get(String(f.recording_id)) ?? []), ...(f.status === "posted" && f.matched_api_id != null ? [Number(f.matched_api_id)] : [])])];
    const d = f.camera_decision as CameraDecision | null;
    const startMs = f.veo_start ? Date.parse(String(f.veo_start)) : null, endMs = f.veo_end ? Date.parse(String(f.veo_end)) : null;
    const twoMatches = postedIds.length > 1 || (d?.action === "post" && d.apiIds.length > 1 && d.reason === "back_to_back");
    const cameraSays = !f.veo_camera_id || startMs == null ? "No Veo record"
      : `${cam?.label ?? cameraLabel(null, String(f.veo_camera_id))} · ${clockIn(startMs, tz, false)}${twoMatches && endMs != null ? ` to ${clockIn(endMs, tz, false)}` : ""}`;
    const describe = (ids: number[]) => {
      const ms = ids.map((id) => matchById.get(id)).filter((m): m is M => !!m).sort((a, b) => String(a.start_date_utc).localeCompare(String(b.start_date_utc)));
      if (!ms.length) return "";
      const venue = new Set(ms.map((m) => m.field_title)).size === 1 ? String(ms[0].field_title ?? "") : ms.map((m) => m.field_title).join(", ");
      return `${venue} · ${ms.map((m) => clockIn(Date.parse(String(m.start_date_utc)), timezoneFor(m.city_identifier) ?? "America/Chicago", false)).join(" and ")}`;
    };
    let match: string;
    if (f.status === "posted") match = describe(postedIds) || `Match ${f.matched_api_id}`;
    else if (f.status === "dismissed") match = f.done_reason === "not_posted_older_film" ? "Older film, never posted" : "Marked done, not posted";
    else if (d && d.candidates.length > 1 && (d.reason === "several_matches" || d.reason === "two_cities_needs_title")) match = `${d.candidates.length} ${cam?.cityLabel ?? ""} matches fit`.replace(/\s+/g, " ");
    else if (d && d.action === "post") match = describe(d.apiIds);
    else if (d) match = CAMERA_REASON_LABEL[d.reason as CameraReason] ?? "Needs a pick";
    else match = "Needs a pick";
    return { id: String(f.id), title: String(f.email_subject).replace(/\s+is ready to watch.*$/i, ""), videoUrl: String(f.video_url), cameraSays, match, status: filmStatus(String(f.status), postedIds.length) };
  });

  const clubsAll = await sb.from("veo_clubs").select("slug, title, cities").order("title");
  if (clubsAll.error) console.error("[veo:automation] veo_clubs read failed", clubsAll.error.message);
  return {
    clubs: (clubsAll.data ?? []).map((c) => ({ slug: String(c.slug), title: String(c.title), cities: ((c.cities ?? []) as string[]).filter(Boolean) })),
    settings: { autoPost: settingsQ.data?.auto_post !== false, cameraMatching: settingsQ.data?.camera_matching === true, lookupFailStreak: Number(settingsQ.data?.lookup_fail_streak ?? 0), lookupLastError: settingsQ.data?.lookup_last_error ?? null },
    cameras, films: filmViews, needsPick: queuedQ.count ?? 0,
    cityOptions: Object.entries(CITY_CODE_TO_DISPLAY).map(([code, name]) => ({ code, name: name === "OKC" ? "Oklahoma City" : name })).sort((a, b) => a.name.localeCompare(b.name)),
    fieldOptions,
  };
}
