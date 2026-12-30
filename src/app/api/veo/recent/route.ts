/* GET /api/veo/recent?limit=&filter= — every film that has arrived, newest arrival first. READ ONLY.
 *
 * THE PAGE'S OTHER AXIS. The day view is indexed by the day a match was PLAYED; this is the same
 * recordings ordered by when the FILM ARRIVED. A film that lands today for last Tuesday is
 * invisible on a page organised by Tuesday unless you already knew to go back and look.
 *
 * CITY CONFINEMENT APPLIES, and a new route is exactly where that gets forgotten. veo_recordings
 * carries no city, so the scope is resolved through what the recording points at:
 *
 *   1. a matched recording is scoped by ITS MATCH's city_identifier — the same column, and the same
 *      value, the day route filters on;
 *   2. an unmatched one is scoped by the venue its CODE resolves to (veo_codes.city, mapped back to
 *      a city identifier), because that is the only placement it has;
 *   3. one that resolves to neither is visible ONLY to unconfined accounts. You cannot confine what
 *      you cannot place, and showing it to everyone would leak a recording a confined operator has
 *      no business seeing.
 *
 * A consequence worth stating rather than discovering: no veo_codes row names a Warsaw field, so a
 * Warsaw operator sees an EMPTY list here. That is correct — no recording can arrive for a field no
 * code names — and the page's own note about uncoded camera matches is where that gets explained.
 */

import { authenticateCrm } from "@/lib/crmAuth";
import { CITY_CODE_TO_DISPLAY } from "@/lib/scheduleReconcile";
import { fetchVeoCodeRows } from "@/lib/veoCodes";
import { resolveVeoCodeScored } from "@/lib/veo";
import { veoCodeRowsToMap } from "@/lib/veoCodes";
import { recentState, tabOf, type RecentState, type RecentTab } from "@/lib/veoRecent";
import { timezoneFor } from "@/lib/cityTimezones";
import { CAMERA_REASON_LABEL, type CameraDecision } from "@/lib/veoCamera";
import { cameraLabel, cityName, clockIn } from "@/lib/veoAutomationText";
import { cameraDecisionsFor } from "@/lib/veoShadow";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 30;
/* HOW FAR BACK THE COUNTS ARE HONEST. Every row is scanned so the tab counts are exact; this is the
 * ceiling on that, and the payload reports `truncated` when it is hit rather than printing a total
 * that is quietly a window. */
const SCAN_CAP = 4000;

export type RecentRow = {
  id: string;
  recordingId: string;
  subject: string | null;
  videoUrl: string | null;
  receivedAt: string | null;
  state: RecentState;
  queueReason: string | null;
  score: number | null;
  candidateApiIds: number[];
  parsedCode: string | null;
  parsedMatchDate: string | null;
  parsedTimeMinutes: number | null;
  /* THE SLUG, so the page can re-read the title. A title carries a month and a day but never a
   * year; the year comes from the processing date in the slug, exactly as it does at ingest. */
  slug: string;
  /** Where it could be placed — via its match, else via its code. Null when neither resolves. */
  city: string | null;
  /** The match it went into, when it went into one. */
  match: { apiId: number; name: string; venue: string | null; city: string | null; day: string | null } | null;
  /** The camera that filmed it (its serial, else a short ID), from Veo's record. Null when there is none. */
  camera: string | null;
  /** When the recording started, in the camera's city: "Dec 29, 9:12 PM". */
  cameraStart: string | null;
  /** That start's local calendar day, YYYY-MM-DD, so Assign opens on the right day for an untitled film. */
  cameraDay: string | null;
  /** What camera matching makes of a film still waiting: the match to confirm in one tap, or the likely ones. */
  suggest: { action: "post" | "review"; reason: string; movedTo: string | null; matches: { apiId: number; label: string }[] } | null;
};

export async function GET(req: Request) {
  const auth = await authenticateCrm(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });

  const url = new URL(req.url);
  const limit = Math.min(MAX_LIMIT, Math.max(1, Number(url.searchParams.get("limit")) || DEFAULT_LIMIT));
  /* THE TAB IS A PRESENTATION FILTER over the five states, applied strictly AFTER the session
   * scope below — the same rule `city` already follows, and a new parameter is exactly where that
   * gets forgotten. It can only ever narrow what confinement already allowed. */
  const tab: RecentTab = url.searchParams.get("tab") === "done" ? "done" : "needs";
  /* A PRESENTATION FILTER, AND NOT THE BOUNDARY. The page's city control narrows what an operator
   * is looking at; confinement decides what they are ALLOWED to look at. They are different things
   * that would collapse into one if the scope were ever taken from this parameter, so it is applied
   * strictly AFTER the session scope below and can only ever narrow further. */
  const cityWanted = url.searchParams.get("city");

  try {
    /* SCAN, THEN SCOPE, THEN COUNT, THEN SLICE — in that order, and it matters.
     *
     * The city a recording belongs to is not a column on veo_recordings; it is behind its match or
     * its code. So it cannot be filtered in SQL, and taking `limit` rows first and dropping the
     * out-of-city ones afterwards would hand a confined operator a short list and call it the most
     * recent 30.
     *
     * THE TAB COUNTS COME OUT OF THE SAME SCOPED ARRAY THE ROWS DO. That is the whole point of
     * counting here rather than with a second COUNT query: a separate query would have to
     * re-implement the match-and-code city resolution below, and the first time the two drifted a
     * confined operator would be shown a number that does not match their own list. Same array,
     * same loop, so they cannot disagree.
     *
     * ONE SCAN, NOT AN OVER-FETCH HEURISTIC. The columns are small and the table is small (219
     * rows on 2026-09-07); SCAN_CAP is the stated ceiling, and `truncated` below says plainly when
     * the counts are over a window rather than the whole table rather than quietly rounding down. */
    let q = auth.supabase
      .from("veo_recordings")
      .select("id, recording_id, match_path_slug, email_subject, video_url, received_at, status, queue_reason, matched_api_id, candidate_api_ids, match_score, flagged, posted_by_user_id, parsed_code, parsed_match_date, parsed_time_minutes, veo_camera_id, veo_start, veo_end, veo_duration_s, veo_start_estimated, camera_decision, veo_club_slug")
      .order("received_at", { ascending: false })
      .limit(SCAN_CAP);
    const { data, error } = await q;
    if (error) throw new Error(`veo recent: ${error.message}`);
    const raw = data ?? [];

    // The matches these went into, for the name, the venue and the day.
    const apiIds = [...new Set(raw.map((r) => r.matched_api_id as number | null).filter((x): x is number => x != null))];
    const matchById = new Map<number, { apiId: number; name: string; venue: string | null; city: string | null; day: string | null }>();
    if (apiIds.length) {
      const { data: ms } = await auth.supabase
        .from("mdapi_matches")
        .select("api_id, name, field_title, city_identifier, start_date")
        .in("api_id", apiIds);
      for (const m of ms ?? []) {
        matchById.set(m.api_id as number, {
          apiId: m.api_id as number,
          name: (m.name as string | null) ?? `Match ${m.api_id}`,
          venue: (m.field_title as string | null) ?? null,
          city: (m.city_identifier as string | null) ?? null,
          // start_date is a WALL CLOCK; its first ten characters are the match's own local day,
          // which is exactly what the lag subtracts from. No Date is constructed here.
          day: m.start_date ? String(m.start_date).slice(0, 10) : null,
        });
      }
    }

    /* CODE → CITY, RESOLVED THE WAY THE MATCHER RESOLVES IT. An exact map lookup was not enough:
     * `parsed_code` holds what the TITLE said, and the matcher reaches a venue through the fuzzy
     * tiers — "SCISS" is not a veo_codes key, it resolves to SCI by appearing inside "Scissortail
     * Park". Scoping on the exact key left every fuzzily-matched recording unplaced, which for a
     * confined operator means invisible. The scope has to agree with the resolver that placed it. */
    const codeRows = await fetchVeoCodeRows(auth.supabase).catch(() => []);
    const codeMap = veoCodeRowsToMap(codeRows);
    const displayToCode = new Map(Object.entries(CITY_CODE_TO_DISPLAY).map(([code, display]) => [display, code]));
    const cityOfCode = (parsed: string | null): string | null => {
      const field = resolveVeoCodeScored(parsed, codeMap).field;
      return field ? displayToCode.get(field.city) ?? null : null;
    };

    /* EVERY ROW THIS OPERATOR MAY SEE, in arrival order, before any tab is applied. */
    const scoped: RecentRow[] = [];
    const rawById = new Map(raw.map((r) => [r.id as string, r]));
    for (const r of raw) {
      const match = r.matched_api_id != null ? matchById.get(r.matched_api_id as number) ?? null : null;
      const viaMatch = match?.city ?? null;
      const viaCode = cityOfCode(r.parsed_code as string | null);
      const cityCode = viaMatch ?? viaCode;
      // THE SESSION SCOPE FIRST. Unplaceable rows are for unconfined accounts only.
      if (auth.confinedCity && cityCode !== auth.confinedCity) continue;
      /* THEN the operator's own filter, which can only narrow. A row with no placeable city stays
       * visible under "All cities" and is hidden by a specific one — it cannot be claimed for a
       * city nothing links it to. */
      if (cityWanted && (cityCode == null || (CITY_CODE_TO_DISPLAY[cityCode] ?? cityCode) !== cityWanted)) continue;
      scoped.push({
        id: r.id as string,
        recordingId: r.recording_id as string,
        subject: (r.email_subject as string | null) ?? null,
        videoUrl: (r.video_url as string | null) ?? null,
        receivedAt: (r.received_at as string | null) ?? null,
        state: recentState({
          status: (r.status as "posted" | "queued" | "dismissed" | null) ?? "queued",
          flagged: r.flagged === true,
          postedByUserId: (r.posted_by_user_id as string | null) ?? null,
        }),
        queueReason: (r.queue_reason as string | null) ?? null,
        score: typeof r.match_score === "number" ? r.match_score : null,
        candidateApiIds: Array.isArray(r.candidate_api_ids) ? (r.candidate_api_ids as unknown[]).map(Number) : [],
        parsedCode: (r.parsed_code as string | null) ?? null,
        parsedMatchDate: (r.parsed_match_date as string | null) ?? null,
        parsedTimeMinutes: typeof r.parsed_time_minutes === "number" ? r.parsed_time_minutes : null,
        slug: (r.match_path_slug as string) ?? "",
        city: cityCode ? (CITY_CODE_TO_DISPLAY[cityCode] ?? cityCode) : null,
        match,
        camera: null, cameraStart: null, cameraDay: null, suggest: null, // filled for the page's rows below
      });
    }

    // THE COUNTS, off the scoped array — see the note above the scan.
    const counts = { needs: 0, done: 0 };
    for (const r of scoped) counts[tabOf(r.state)]++;

    // THEN the tab, and only then the page.
    const inTab = scoped.filter((r) => tabOf(r.state) === tab);
    const rows = inTab.slice(0, limit);

    /* THE CAMERA, THE START AND THE SUGGESTED MATCH, for the rows on this page only, AFTER the scope.
     * A film that arrived since camera decisions were stored carries its own; an older waiting film has
     * it worked out here, read-only (lib/veoShadow.ts). A CONFINED OPERATOR IS OFFERED ONLY MATCHES IN
     * THEIR OWN CITY: the suggestion is filtered on the match's city, the same boundary as the rows.
     * A failure here costs the suggestion, never the list. */
    try {
      const cams = await auth.supabase.from("veo_cameras").select("camera_id, serial, cities");
      const camBy = new Map((cams.data ?? []).map((c) => [String(c.camera_id), c]));
      const waiting = rows.filter((r) => r.state === "queued");
      const computed = await cameraDecisionsFor(auth.supabase, waiting.map((r) => {
        const x = rawById.get(r.id)!;
        return { id: r.id, subject: r.subject ?? "", cameraId: (x.veo_camera_id as string | null) ?? null, startIso: (x.veo_start as string | null) ?? null, endIso: (x.veo_end as string | null) ?? null,
          durationS: (x.veo_duration_s as number | null) ?? null, startEstimated: x.veo_start_estimated === true, clubSlug: (x.veo_club_slug as string | null) ?? null };
      }));
      const decisions = new Map<string, CameraDecision>();
      for (const r of waiting) {
        // Today's cameras, clubs and rules first, so a corrected camera shows at once; the stored one as a fallback.
        const d = computed.byFilm.get(r.id)?.decision ?? (rawById.get(r.id)?.camera_decision as CameraDecision | null) ?? null;
        if (d) decisions.set(r.id, d);
      }
      const ids = [...new Set([...decisions.values()].flatMap((d) => (d.action === "post" ? d.apiIds : d.candidates)))];
      const sm = new Map<number, { field_title: string | null; city_identifier: string | null; start_date_utc: string | null }>();
      if (ids.length) {
        const ms = await auth.supabase.from("mdapi_matches").select("api_id, field_title, city_identifier, start_date_utc").in("api_id", ids);
        for (const m of ms.data ?? []) sm.set(Number(m.api_id), m);
      }
      for (const r of rows) {
        const x = rawById.get(r.id)!;
        const cam = x.veo_camera_id ? camBy.get(String(x.veo_camera_id)) : null;
        const tz = timezoneFor(((cam?.cities ?? []) as string[])[0]) ?? "America/Chicago";
        if (x.veo_camera_id) r.camera = cameraLabel((cam?.serial as string | null) ?? null, String(x.veo_camera_id));
        if (x.veo_start) {
          const ms = Date.parse(String(x.veo_start));
          r.cameraStart = `${clockIn(ms, tz, true)}${x.veo_start_estimated === true ? " (estimated)" : ""}`;
          r.cameraDay = new Date(ms).toLocaleDateString("en-CA", { timeZone: tz });
        }
        const d = decisions.get(r.id);
        if (!d) continue;
        const matches = (d.action === "post" ? d.apiIds : d.candidates)
          .map((id) => ({ id, m: sm.get(id) }))
          .filter((y) => y.m && (!auth.confinedCity || y.m.city_identifier === auth.confinedCity))
          .map((y) => ({ apiId: y.id, label: `${y.m!.field_title ?? "Match"} · ${clockIn(Date.parse(String(y.m!.start_date_utc)), timezoneFor(y.m!.city_identifier) ?? "America/Chicago", false)}` }));
        // A post that lost a match to the city filter is no longer a whole answer: offer it as likely, not as one tap.
        const whole = d.action === "post" && matches.length === d.apiIds.length;
        r.suggest = { action: whole ? "post" : "review", reason: CAMERA_REASON_LABEL[d.reason], movedTo: d.movedTo ? cityName(d.movedTo) : null, matches };
      }
    } catch (e) {
      console.error("[veo:recent] camera suggestions failed", e);
    }

    return Response.json({
      rows,
      limit,
      tab,
      counts,
      /* `more` now knows the answer exactly, because the whole scoped list is in hand: there are
       * further rows IN THIS TAB that this page did not return. It is no longer a guess about the
       * tail of an over-fetch. */
      more: inTab.length > rows.length,
      /* TRUE ONLY IF THE SCAN CEILING WAS HIT, in which case the counts are over a window. Said
       * out loud rather than left for someone to discover in a number that is slightly wrong. */
      truncated: raw.length >= SCAN_CAP,
      confinedCity: auth.confinedCity ?? null,
    }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    console.error("[veo:recent]", e);
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
