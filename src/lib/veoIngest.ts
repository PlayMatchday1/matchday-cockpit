/* VEO INGEST, SERVER SIDE (Ryan, 2026-12-30): look a film up on Veo, decide it, post it or file it.
 *
 * One function, decideAndAct, is used by the inbound email route and by the lookup retry job, so the
 * two can never disagree about what a film does. The rules themselves are pure and live in
 * veoCamera.ts (camera) and veo.ts (title); this file is only IO.
 *
 * WHAT MUST HOLD HERE
 *   - While veo_settings.camera_matching is off, a film is decided by its title exactly as it was before
 *     this file existed. The camera decision is still worked out and stored, and never acted on.
 *   - A film goes into a given match chat at most once: veo_recording_posts (recording, match) is claimed
 *     before the post, and the Firestore doc ids are keyed on the recording, so a replay writes nothing.
 *   - A film that is already posted, assigned or done is never re-decided. decideAndAct is only ever
 *     called for a freshly claimed row, a post_failed retry, or a row the retry job has claimed out of
 *     veo_pending; rows from before migration 0291 have no lookup status and the job never selects them.
 *   - Veo's match endpoint is their website's own, not an API. Every failure of it ends in title matching
 *     or review, never in a lost film, and a run of failures sends ONE alert. */

import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  classifyVeo,
  parseVeoSubject,
  processingDateFromSlug,
  resolveMatchDates,
  resolveVeoCodeScored,
  type VeoCandidateRow,
  type VeoFieldCode,
} from "./veo";
import {
  allowedCities,
  decideByCamera,
  ingestPath,
  titleMayPostIn,
  nextLookupHealth,
  parseVeoRecord,
  venueKeys,
  type CameraDecision,
  type FieldPlace,
  type LookupOutcome,
  type VeoCamera,
  type VeoRecord,
  type WindowMatch,
} from "./veoCamera";
import { getVeoCodesMap } from "./veoCodes";
import { chatAlreadyHasFilm, loadVenueCandidates, postVeoLinkToMatch } from "./veoPost";
import { sendAppPush } from "./appPush";

/** Lookups per film before giving up on Veo and using the title: the one on arrival plus five retries. */
export const VEO_MAX_LOOKUPS = 6;
/** Failed lookups in a row before the one alert goes out. */
export const VEO_ALERT_STREAK = 5;
const VEO_ALERT_EMAIL = "rmancuso@playmatchday.com";
const WINDOW_PAD_MS = 3 * 3600_000;

// ───────────────────────────── Veo's match record ─────────────────────────────

export type LookupResult = { outcome: LookupOutcome; record: VeoRecord | null; detail: string };

/** One GET, no retry, bounded by `timeoutMs`. Never throws. */
export async function fetchVeoRecord(slug: string, timeoutMs: number, fetchImpl: typeof fetch = fetch): Promise<LookupResult> {
  try {
    const res = await fetchImpl(`https://app.veo.co/api/app/matches/${encodeURIComponent(slug)}/`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual",
      cache: "no-store",
    });
    if (res.status === 404) return { outcome: "not_found", record: null, detail: "Veo has no record for this link (404)" };
    if (res.status === 401 || res.status === 403) return { outcome: "login", record: null, detail: `Veo asked for a login (${res.status})` };
    if (!res.ok) return { outcome: "failed", record: null, detail: `Veo answered ${res.status}` };
    if (!(res.headers.get("content-type") ?? "").includes("json")) return { outcome: "failed", record: null, detail: "Veo answered with a page, not data" };
    const record = parseVeoRecord(await res.json());
    if (!record) return { outcome: "failed", record: null, detail: "Veo's record has no start and end yet" };
    return { outcome: "ok", record, detail: "ok" };
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    return { outcome: "failed", record: null, detail: name === "TimeoutError" || name === "AbortError" ? `Veo did not answer in ${Math.round(timeoutMs / 1000)}s` : "Veo could not be reached" };
  }
}

// ───────────────────────────── settings and cameras ─────────────────────────────

export type VeoSettings = { autoPost: boolean; cameraMatching: boolean; loaded: boolean };

/** A failed read answers "as before this existed": title posting on, camera matching off. */
export async function loadVeoSettings(sb: SupabaseClient): Promise<VeoSettings> {
  const q = await sb.from("veo_settings").select("auto_post, camera_matching").eq("id", 1).maybeSingle();
  if (q.error || !q.data) {
    if (q.error) console.error("[veo:settings] read failed, using title matching", q.error.message);
    return { autoPost: true, cameraMatching: false, loaded: false };
  }
  return { autoPost: q.data.auto_post !== false, cameraMatching: q.data.camera_matching === true, loaded: true };
}

type CameraRow = { camera_id: string; serial: string | null; cities: string[] | null; usual_field_ids: number[] | null; auto_post: boolean | null; last_film_at: string | null };
export const cameraFromRow = (r: CameraRow): VeoCamera => ({
  cameraId: r.camera_id, serial: r.serial ?? null, cities: r.cities ?? [], usualFieldIds: (r.usual_field_ids ?? []).map(Number), autoPost: r.auto_post === true,
});

/** The camera's row, created on first sight with no city and auto-post off. Null only when the table cannot be read. */
export async function getOrCreateCamera(sb: SupabaseClient, cameraId: string, filmStartMs: number): Promise<VeoCamera | null> {
  const iso = new Date(filmStartMs).toISOString();
  const sel = await sb.from("veo_cameras").select("camera_id, serial, cities, usual_field_ids, auto_post, last_film_at").eq("camera_id", cameraId).maybeSingle();
  if (sel.error) { console.error("[veo:camera] read failed", sel.error.message); return null; }
  if (sel.data) {
    const row = sel.data as CameraRow;
    if (!row.last_film_at || row.last_film_at < iso) await sb.from("veo_cameras").update({ last_film_at: iso }).eq("camera_id", cameraId);
    return cameraFromRow(row);
  }
  const ins = await sb.from("veo_cameras").insert({ camera_id: cameraId, first_seen_at: iso, last_film_at: iso }).select("camera_id, serial, cities, usual_field_ids, auto_post, last_film_at").maybeSingle();
  if (ins.error && ins.error.code !== "23505") { console.error("[veo:camera] insert failed", ins.error.message); return null; }
  if (ins.data) return cameraFromRow(ins.data as CameraRow);
  const again = await sb.from("veo_cameras").select("camera_id, serial, cities, usual_field_ids, auto_post, last_film_at").eq("camera_id", cameraId).maybeSingle();
  return again.data ? cameraFromRow(again.data as CameraRow) : null;
}

// ───────────────────────────── the Veo club, a check on the camera's city ─────────────────────────────

/** The cities a Veo club is in (veo_clubs.cities), or null when the club is unknown or the table cannot be
 *  read. A club seen for the first time is recorded with no cities, so it shows up to be set. */
export async function clubCitiesFor(sb: SupabaseClient, slug: string | null | undefined, title: string | null | undefined): Promise<string[] | null> {
  if (!slug) return null;
  const q = await sb.from("veo_clubs").select("cities").eq("slug", slug).maybeSingle();
  if (q.error) { console.error("[veo:club] read failed", q.error.message); return null; }
  if (!q.data) {
    const ins = await sb.from("veo_clubs").insert({ slug, title: title ?? slug });
    if (ins.error && ins.error.code !== "23505") console.error("[veo:club] insert failed", ins.error.message);
    return null;
  }
  const cities = ((q.data.cities ?? []) as string[]).filter(Boolean);
  return cities.length ? cities : null;
}

// ───────────────────────────── matches near a recording, with venues ─────────────────────────────

export type MatchRow = {
  api_id: number; field_id: number | null; field_title: string | null; field_address: string | null; field_zipcode: string | null;
  city_identifier: string | null; name: string | null; start_date: string | null; start_date_utc: string | null; end_date_utc: string | null;
  is_cancelled: boolean | null; lat: unknown; lng: unknown;
};
export const MATCH_COLS = "api_id, field_id, field_title, field_address, field_zipcode, city_identifier, name, start_date, start_date_utc, end_date_utc, is_cancelled, lat:raw->field->lat, lng:raw->field->lng";
const num = (v: unknown): number | null => { const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN; return Number.isFinite(n) ? n : null; };

/** Every field we know a place for: the hourly Locations copy (coordinates) plus the rows in hand
 *  (coordinates and address off the match itself). Keyed over ALL of them so a venue's key is the same
 *  from one call to the next. */
export async function venueMap(sb: SupabaseClient, rows: readonly MatchRow[]): Promise<Map<number, string>> {
  const places = new Map<number, FieldPlace>();
  const known = await sb.from("locations_played_fields").select("field_id, lat, lng");
  if (known.error) console.error("[veo:venues] locations_played_fields read failed; grouping from the matches in hand only", known.error.message);
  for (const f of known.data ?? []) places.set(Number(f.field_id), { fieldId: Number(f.field_id), lat: num(f.lat), lng: num(f.lng), address: null, zip: null });
  for (const r of rows) {
    if (r.field_id == null) continue;
    const id = Number(r.field_id), had = places.get(id);
    places.set(id, { fieldId: id, lat: had?.lat ?? num(r.lat), lng: had?.lng ?? num(r.lng), address: r.field_address ?? had?.address ?? null, zip: r.field_zipcode ?? had?.zip ?? null });
  }
  return venueKeys([...places.values()]);
}

export const toWindowMatch = (r: MatchRow, venues: Map<number, string>): WindowMatch | null => {
  const s = r.start_date_utc ? Date.parse(r.start_date_utc) : NaN, e = r.end_date_utc ? Date.parse(r.end_date_utc) : NaN;
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  const fieldId = r.field_id == null ? null : Number(r.field_id);
  return { apiId: Number(r.api_id), fieldId, fieldTitle: r.field_title, city: r.city_identifier, name: r.name, startMs: s, endMs: e, startWall: r.start_date,
    isCancelled: r.is_cancelled === true, venue: (fieldId != null ? venues.get(fieldId) : null) ?? `f${fieldId ?? r.api_id}` };
};

/** Live matches in every city from 3 hours before the recording to 3 hours after, and the venue of every
 *  film this camera had placed in the 30 days before it. One read each; from our copy, never the API. */
export async function loadCameraContext(sb: SupabaseClient, record: VeoRecord, cameraId: string | null, cameraCities: readonly string[] = []): Promise<{ matches: WindowMatch[]; recentVenues: string[] }> {
  const win = await sb.from("mdapi_matches").select(MATCH_COLS).is("deleted_at", null)
    .gte("start_date_utc", new Date(record.startMs - WINDOW_PAD_MS).toISOString())
    .lte("start_date_utc", new Date(record.endMs + WINDOW_PAD_MS).toISOString());
  if (win.error) throw new Error(`mdapi_matches window read failed: ${win.error.message}`);
  const rows = (win.data ?? []) as unknown as MatchRow[];

  let placedRows: MatchRow[] = [];
  if (cameraId) {
    const films = await sb.from("veo_recordings").select("matched_api_id").eq("veo_camera_id", cameraId).eq("status", "posted")
      .not("matched_api_id", "is", null).lt("veo_start", new Date(record.startMs).toISOString())
      .gte("veo_start", new Date(record.startMs - 30 * 86400_000).toISOString());
    if (films.error) throw new Error(`recent films read failed: ${films.error.message}`);
    const apiIds = [...new Set((films.data ?? []).map((f) => Number(f.matched_api_id)))];
    if (apiIds.length) {
      const ms = await sb.from("mdapi_matches").select(MATCH_COLS).in("api_id", apiIds);
      if (ms.error) throw new Error(`recent matches read failed: ${ms.error.message}`);
      const byId = new Map(((ms.data ?? []) as unknown as MatchRow[]).map((m) => [Number(m.api_id), m]));
      // one entry per FILM, so a venue filmed ten times counts ten times
      /* ONLY FILMS PLACED IN THE CAMERA'S OWN CITY COUNT. 3d6b had two films posted into San Antonio by a
       * misread title; counting those would call Soccer Central the usual venue of an Oklahoma City camera. */
      placedRows = (films.data ?? []).map((f) => byId.get(Number(f.matched_api_id))).filter((m): m is MatchRow => !!m)
        .filter((m) => cameraCities.length === 0 || (m.city_identifier != null && cameraCities.includes(m.city_identifier)));
    }
  }
  const venues = await venueMap(sb, [...rows, ...placedRows]);
  return {
    matches: rows.map((r) => toWindowMatch(r, venues)).filter((m): m is WindowMatch => !!m),
    recentVenues: placedRows.map((r) => (r.field_id != null ? venues.get(Number(r.field_id)) : null)).filter((v): v is string => !!v),
  };
}

// ───────────────────────────── posting, once per chat ─────────────────────────────

export type PostMethod = "title" | "camera" | "staff";

/** Post a film into one match chat unless it is already there. Claims (recording, match) first; a claim
 *  that already exists means "already posted" and nothing is sent. A failed post releases the claim and throws. */
export async function postFilmOnce(
  sb: SupabaseClient,
  a: { recordingId: string; apiId: number; videoUrl: string; method: PostMethod; userId: string | null },
  /** The sender. Injected only by the guard suite; everything else uses the real one. */
  send: typeof postVeoLinkToMatch = postVeoLinkToMatch,
  /** Reads the chat for a copy a person already pasted. Injected only by the guard suite. */
  inChat: (chatId: string, recordingId: string) => Promise<boolean> = chatAlreadyHasFilm,
): Promise<{ posted: boolean; urlMessageId: string | null; byHand?: boolean }> {
  /* A PERSON MAY ALREADY HAVE PASTED THIS FILM INTO THE CHAT. That is "already posted" as far as the players
   * are concerned, so nothing is sent; the pair is recorded so it is never tried again. The read throws if
   * it fails, and then nothing is sent either. */
  if (await inChat(String(a.apiId), a.recordingId)) {
    const rec = await sb.from("veo_recording_posts").insert({ recording_id: a.recordingId, match_api_id: a.apiId, method: "staff", posted_by_user_id: a.userId });
    if (rec.error && rec.error.code !== "23505") console.error(`[veo:post] could not record the by-hand copy of ${a.recordingId} in ${a.apiId}`, rec.error.message);
    console.log(`[veo:post] ${a.recordingId} is already in chat ${a.apiId}, pasted by a person; nothing sent`);
    return { posted: false, urlMessageId: null, byHand: true };
  }
  const claim = await sb.from("veo_recording_posts").insert({ recording_id: a.recordingId, match_api_id: a.apiId, method: a.method, posted_by_user_id: a.userId });
  if (claim.error?.code === "23505") return { posted: false, urlMessageId: null };
  /* ANY OTHER CLAIM ERROR DOES NOT STOP THE POST. The Firestore doc ids are keyed on the recording, so the
   * same film cannot land twice in one chat even without the claim; refusing here would turn a database
   * blip into a film that never posts. It is logged, loudly. */
  if (claim.error) console.error(`[veo:post] claim failed for ${a.recordingId} -> ${a.apiId}; posting on the doc-id guard alone`, claim.error.message);
  try {
    const r = await send({ supabase: sb, recordingId: a.recordingId, apiId: a.apiId, videoUrl: a.videoUrl, sentByUserId: a.userId });
    return { posted: true, urlMessageId: r.urlMessageId };
  } catch (e) {
    if (!claim.error) await sb.from("veo_recording_posts").delete().eq("recording_id", a.recordingId).eq("match_api_id", a.apiId);
    throw e;
  }
}

// ───────────────────────────── lookup health: one alert, not one per film ─────────────────────────────

/** Never throws. Counts lookups that failed in a row; at VEO_ALERT_STREAK sends one push and does not
 *  send another until a lookup has worked again or a day has passed. */
export async function recordLookupHealth(sb: SupabaseClient, ok: boolean, detail: string, now = new Date()): Promise<void> {
  try {
    const cur = await sb.from("veo_settings").select("lookup_fail_streak, lookup_alert_sent_at").eq("id", 1).maybeSingle();
    if (cur.error || !cur.data) return;
    const next = nextLookupHealth(
      { failStreak: Number(cur.data.lookup_fail_streak ?? 0), alertSentAtMs: cur.data.lookup_alert_sent_at ? Date.parse(cur.data.lookup_alert_sent_at) : null },
      ok, now.getTime(), VEO_ALERT_STREAK,
    );
    await sb.from("veo_settings").update({
      lookup_fail_streak: next.failStreak,
      lookup_alert_sent_at: next.alertSentAtMs == null ? null : new Date(next.alertSentAtMs).toISOString(),
      ...(ok ? { lookup_last_ok_at: now.toISOString(), lookup_last_error: null } : { lookup_last_error: detail.slice(0, 300) }),
    }).eq("id", 1);
    if (!next.alert) return;
    const streak = next.failStreak;
    const me = await sb.from("app_users").select("id").eq("email", VEO_ALERT_EMAIL).maybeSingle();
    if (me.error || !me.data) return;
    await sendAppPush(sb, {
      event: "sync_stale", subject: `veo-lookup-down:${now.toISOString().slice(0, 10)}`, recipientIds: [String(me.data.id)],
      title: "Veo film lookups are failing", data: { kind: "veo_lookup_down" },
      body: `The last ${streak} lookups of a film's camera and start time failed (${detail}). New films are being matched by their title instead, so some will wait in review. Open a Veo film link to check Veo is up; if it is, the lookup address may have changed and needs a fix.`,
    });
  } catch (e) {
    console.error("[veo:health] failed", e);
  }
}

// ───────────────────────────── the title decision, as it has always been ─────────────────────────────

async function buildTitleLoader(sb: SupabaseClient, subject: string, slug: string, codes: Record<string, VeoFieldCode>): Promise<(finVenueId: number, matchDate: string) => VeoCandidateRow[]> {
  const empty = () => [] as VeoCandidateRow[];
  const parsed = parseVeoSubject(subject);
  if (!parsed.ok) return empty;
  // Must resolve the SAME way classifyVeo does, or a fuzzily-read code ("ATH K") pre-loads no candidates.
  const venue = resolveVeoCodeScored(parsed.value.code, codes).field;
  if (!venue) return empty;
  const dates = resolveMatchDates(parsed.value, processingDateFromSlug(slug));
  const byDate = new Map<string, VeoCandidateRow[]>();
  for (const d of dates) byDate.set(d, await loadVenueCandidates(sb, venue.finVenueId, d));
  return (_finVenueId, matchDate) => byDate.get(matchDate) ?? [];
}

// ───────────────────────────── decide and act ─────────────────────────────

export type IngestRow = { id: string; recordingId: string; slug: string; subject: string; videoUrl: string };
export type IngestOutcome = { status: "posted" | "queued"; queue_reason?: string; matched_api_ids?: number[]; path: "title" | "camera" | "review" | "wait" };

/** Store the Veo record on the film. Leaves the lookup status to the caller. */
function recordFields(lookup: LookupResult, attempts: number, nowIso: string) {
  const r = lookup.record;
  return {
    veo_lookup_attempts: attempts, veo_lookup_at: nowIso,
    ...(r ? { veo_camera_id: r.cameraId, veo_start: new Date(r.startMs).toISOString(), veo_end: new Date(r.endMs).toISOString(), veo_duration_s: r.durationS, veo_start_estimated: r.startEstimated,
      veo_club_slug: r.clubSlug ?? null, veo_club_title: r.clubTitle ?? null } : {}),
  };
}

export async function decideAndAct(sb: SupabaseClient, row: IngestRow, lookup: LookupResult, attempts: number): Promise<IngestOutcome> {
  const now = new Date().toISOString();
  const settings = await loadVeoSettings(sb);
  const record = lookup.outcome === "ok" ? lookup.record : null;

  // The camera decision is worked out whenever there is a record, and stored whether or not it may act.
  let camera: VeoCamera | null = null;
  let cameraDecision: CameraDecision | null = null;
  let codes: Record<string, VeoFieldCode> | null = null;
  let codesAuthoritative = true;
  const loadCodes = async () => { if (!codes) { const c = await getVeoCodesMap(sb); codes = c.map; codesAuthoritative = c.authoritative; } return codes; };
  let clubCities: string[] | null = null;
  if (record) clubCities = await clubCitiesFor(sb, record.clubSlug, record.clubTitle);
  if (record?.cameraId) {
    try {
      camera = await getOrCreateCamera(sb, record.cameraId, record.startMs);
      const ctx = await loadCameraContext(sb, record, record.cameraId, camera?.cities ?? []);
      cameraDecision = decideByCamera({ subject: row.subject, record, camera, matches: ctx.matches, codes: await loadCodes(), recentVenues: ctx.recentVenues, clubCities });
    } catch (e) {
      /* The camera side could not be worked out (a database read failed). That is not Veo's fault and not
       * a reason to hold the film: fall through with no camera decision, which lands on the title. */
      console.error(`[veo:ingest] camera decision failed for ${row.recordingId}`, e);
      cameraDecision = null;
    }
  }

  let path = ingestPath({ autoPost: settings.autoPost, cameraMatching: settings.cameraMatching, lookup: lookup.outcome, record, camera, attempts, maxAttempts: VEO_MAX_LOOKUPS });
  if (path === "camera" && !cameraDecision) path = "title";

  const lookupStatus =
    lookup.outcome === "ok" ? "ok" : lookup.outcome === "not_found" ? "not_found" : lookup.outcome === "login" ? "login" : attempts >= VEO_MAX_LOOKUPS ? "gave_up" : "pending";
  const base = { ...recordFields(lookup, attempts, now), veo_lookup_status: lookupStatus, camera_decision: cameraDecision, updated_at: now };

  if (path === "wait") {
    await sb.from("veo_recordings").update({ ...base, status: "queued", queue_reason: "veo_pending" }).eq("id", row.id);
    return { status: "queued", queue_reason: "veo_pending", path };
  }

  if (path === "review") {
    const reason = cameraDecision?.reason === "new_camera" || !camera || camera.cities.length === 0 ? "new_camera" : "camera_off";
    await sb.from("veo_recordings").update({ ...base, status: "queued", queue_reason: reason, candidate_api_ids: cameraDecision?.candidates.length ? cameraDecision.candidates : null }).eq("id", row.id);
    return { status: "queued", queue_reason: reason, path };
  }

  if (path === "camera") {
    const d = cameraDecision!;
    if (d.action === "post" && settings.autoPost) {
      const done: number[] = [];
      let urlId: string | null = null;
      try {
        for (const apiId of d.apiIds) {
          const r = await postFilmOnce(sb, { recordingId: row.recordingId, apiId, videoUrl: row.videoUrl, method: "camera", userId: null });
          done.push(apiId);
          urlId = r.urlMessageId ?? urlId;
        }
      } catch (e) {
        console.error(`[veo:ingest] camera post failed recording=${row.recordingId}`, e);
        if (done.length === 0) {
          await sb.from("veo_recordings").update({ ...base, status: "queued", queue_reason: "post_failed", flagged: false, candidate_api_ids: d.apiIds }).eq("id", row.id);
          return { status: "queued", queue_reason: "post_failed", path };
        }
        // one of two went out: the film IS posted; the other chat is listed for a person to add
      }
      const missed = d.apiIds.filter((x) => !done.includes(x));
      await sb.from("veo_recordings").update({
        ...base, status: "posted", queue_reason: null, matched_api_id: done[0], candidate_api_ids: missed.length ? missed : null,
        firestore_message_id: urlId, posted_at: now, decided_by: "camera", flagged: false,
      }).eq("id", row.id);
      console.log(`[veo:ingest] camera posted recording=${row.recordingId} -> ${done.join(",")}`);
      return { status: "posted", matched_api_ids: done, path };
    }
    const reason = d.action === "post" ? "auto_post_off" : d.reason;
    await sb.from("veo_recordings").update({ ...base, status: "queued", queue_reason: reason, candidate_api_ids: d.candidates.length ? d.candidates : null }).eq("id", row.id);
    return { status: "queued", queue_reason: reason, path };
  }

  // ── TITLE. The decision is classifyVeo's, unchanged; only the post goes through the once-per-chat guard. ──
  const codeMap = await loadCodes();
  const loadCandidates = await buildTitleLoader(sb, row.subject, row.slug, codeMap);
  const decision = classifyVeo({ subject: row.subject, slug: row.slug, loadCandidates, codes: codeMap, codesAuthoritative });
  const parsedFields = {
    parsed_code: decision.code,
    parsed_match_date: decision.matchDate,
    parsed_time_minutes: decision.timeMinutes,
    parsed_time_label: decision.timeLabel,
    match_score: decision.score?.total ?? null,
    score_parts: decision.score ?? null,
    flagged: decision.action === "post" && decision.flagged,
  };

  /* THE TITLE MAY NOT POST INTO ANOTHER CITY (Ryan, 2026-12-30). When Veo's record gives a city, through the
   * camera or the club, a title that resolves to a match somewhere else is a review item, never a post.
   * This holds whether camera matching is on or off: 3d6b's Oklahoma City films were being posted into San
   * Antonio chats by title alone. With no record there is no city to check and the title decides as before. */
  const allowed = allowedCities(camera, clubCities);
  let otherCity = false;
  if (decision.action === "post" && allowed != null) {
    const m = await sb.from("mdapi_matches").select("city_identifier").eq("api_id", decision.apiId).maybeSingle();
    // A failed read does not get the benefit of the doubt: the city could not be confirmed, so it does not post.
    otherCity = m.error != null || !titleMayPostIn((m.data?.city_identifier as string | null) ?? null, allowed);
  }
  if (decision.action === "post" && otherCity) {
    await sb.from("veo_recordings").update({ ...base, ...parsedFields, flagged: false, status: "queued", queue_reason: "title_other_city",
      candidate_api_ids: cameraDecision?.candidates.length ? cameraDecision.candidates : [decision.apiId] }).eq("id", row.id);
    console.log(`[veo:ingest] title match ${decision.apiId} is outside ${JSON.stringify(allowed)}; queued recording=${row.recordingId}`);
    return { status: "queued", queue_reason: "title_other_city", path };
  }

  if (decision.action === "post" && settings.autoPost) {
    try {
      const posted = await postFilmOnce(sb, { recordingId: row.recordingId, apiId: decision.apiId, videoUrl: row.videoUrl, method: "title", userId: null });
      await sb.from("veo_recordings").update({
        ...base, ...parsedFields, status: "posted", queue_reason: null, matched_api_id: decision.apiId, candidate_api_ids: null,
        firestore_message_id: posted.urlMessageId, posted_at: now, decided_by: "title",
      }).eq("id", row.id);
      console.log(`[veo:ingest] title posted recording=${row.recordingId} -> match=${decision.apiId}`);
      return { status: "posted", matched_api_ids: [decision.apiId], path };
    } catch (err) {
      console.error(`[veo:ingest] title post failed recording=${row.recordingId}`, err);
      await sb.from("veo_recordings").update({ ...base, ...parsedFields, status: "queued", queue_reason: "post_failed", flagged: false, candidate_api_ids: [decision.apiId] }).eq("id", row.id);
      return { status: "queued", queue_reason: "post_failed", path };
    }
  }

  const reason = decision.action === "post" ? "auto_post_off" : decision.reason;
  const cands = decision.action === "post" ? [decision.apiId] : decision.candidateApiIds;
  await sb.from("veo_recordings").update({ ...base, ...parsedFields, flagged: false, status: "queued", queue_reason: reason, candidate_api_ids: cands.length ? cands : null }).eq("id", row.id);
  console.log(`[veo:ingest] queued recording=${row.recordingId} reason=${reason}`);
  return { status: "queued", queue_reason: reason, path };
}
