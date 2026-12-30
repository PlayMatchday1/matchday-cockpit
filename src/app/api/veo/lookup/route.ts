/* GET or POST /api/veo/lookup — the Veo lookup retry job (Ryan, 2026-12-30). Scheduled every 10 minutes.
 *
 * A film whose Veo record was not ready when its email arrived is marked veo_lookup_status = 'pending'.
 * This job looks those up again, a few at a time:
 *
 *   - ONE AT A TIME with a 1.5 second pause, each bounded at 8 seconds, at most 10 films and 100 seconds
 *     a run. A busy night (many films, Veo slow) spreads across runs instead of timing one out.
 *   - THE FIRST FAILURE STOPS THE RUN. Veo being down is one fact, not ten; the next run tries again.
 *   - A film is tried VEO_MAX_LOOKUPS times in all, then decided by its title.
 *   - Only a film that is WAITING ON VEO (queued, veo_pending) is decided here, and it is claimed first so
 *     two overlapping runs cannot both decide it. Any other pending film (it already posted or queued on
 *     its title while camera matching is off) only has its Veo record and its camera decision stored.
 *   - Films from before migration 0291 have no lookup status and are never selected.
 *
 * Cron secret only, on both verbs: the schedule calls GET, which is an alias of POST (cronOnlyGet). */

import { timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { decideByCamera } from "@/lib/veoCamera";
import { getVeoCodesMap } from "@/lib/veoCodes";
import { cronOnlyGet } from "@/lib/adminSession";
import { clubCitiesFor, decideAndAct, fetchVeoRecord, getOrCreateCamera, loadCameraContext, recordLookupHealth, VEO_MAX_LOOKUPS } from "@/lib/veoIngest";

export const runtime = "nodejs";
export const maxDuration = 120;

const BATCH = 10;
const PAUSE_MS = 1500;
const BUDGET_MS = 100_000;

const same = (a: string, b: string) => { const ab = Buffer.from(a), bb = Buffer.from(b); return ab.length === bb.length && timingSafeEqual(ab, bb); };

export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET;
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!(secret && token && same(token, secret))) return Response.json({ ok: false, error: "Scheduled run only." }, { status: 401 });
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim(), key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) return Response.json({ ok: false, error: "Not configured" }, { status: 500 });
  const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

  const started = Date.now();
  const q = await sb.from("veo_recordings")
    .select("id, recording_id, match_path_slug, email_subject, video_url, status, queue_reason, veo_lookup_attempts")
    .eq("veo_lookup_status", "pending").order("created_at", { ascending: true }).limit(BATCH);
  if (q.error) {
    console.error("[veo:lookup] read failed", q.error.message);
    return Response.json({ ok: false, error: "DB error" }, { status: 500 });
  }

  const report = { pending: q.data?.length ?? 0, looked: 0, decided: 0, stored: 0, stoppedOn: null as string | null };
  for (const r of q.data ?? []) {
    if (Date.now() - started > BUDGET_MS) { report.stoppedOn = "time budget"; break; }
    if (report.looked > 0) await new Promise((res) => setTimeout(res, PAUSE_MS));
    const attempts = Number(r.veo_lookup_attempts ?? 0) + 1;
    const lookup = await fetchVeoRecord(String(r.match_path_slug), 8000);
    report.looked++;
    await recordLookupHealth(sb, lookup.outcome !== "failed", lookup.detail);

    const waiting = r.status === "queued" && r.queue_reason === "veo_pending";
    if (waiting) {
      // Claim it: only one run may decide a waiting film.
      const claim = await sb.from("veo_recordings").update({ queue_reason: "veo_deciding" }).eq("id", r.id).eq("status", "queued").eq("queue_reason", "veo_pending").select("id").maybeSingle();
      if (claim.data) {
        await decideAndAct(sb, { id: String(r.id), recordingId: String(r.recording_id), slug: String(r.match_path_slug), subject: String(r.email_subject), videoUrl: String(r.video_url) }, lookup, attempts);
        report.decided++;
      }
    } else {
      // Already handled on its title. Store what Veo said and what the camera would have done. Never posts.
      const now = new Date().toISOString();
      const rec = lookup.outcome === "ok" ? lookup.record : null;
      let cameraDecision = null;
      if (rec?.cameraId) {
        try {
          const camera = await getOrCreateCamera(sb, rec.cameraId, rec.startMs);
          const ctx = await loadCameraContext(sb, rec, rec.cameraId, camera?.cities ?? []);
          cameraDecision = decideByCamera({ subject: String(r.email_subject), record: rec, camera, matches: ctx.matches, codes: (await getVeoCodesMap(sb)).map, recentVenues: ctx.recentVenues,
            clubCities: await clubCitiesFor(sb, rec.clubSlug, rec.clubTitle) });
        } catch (e) { console.error(`[veo:lookup] camera decision failed for ${r.recording_id}`, e); }
      }
      const status = lookup.outcome === "ok" ? "ok" : lookup.outcome === "not_found" ? "not_found" : lookup.outcome === "login" ? "login" : attempts >= VEO_MAX_LOOKUPS ? "gave_up" : "pending";
      await sb.from("veo_recordings").update({
        veo_lookup_status: status, veo_lookup_attempts: attempts, veo_lookup_at: now, camera_decision: cameraDecision, updated_at: now,
        ...(rec ? { veo_camera_id: rec.cameraId, veo_start: new Date(rec.startMs).toISOString(), veo_end: new Date(rec.endMs).toISOString(), veo_duration_s: rec.durationS, veo_start_estimated: rec.startEstimated,
          veo_club_slug: rec.clubSlug ?? null, veo_club_title: rec.clubTitle ?? null } : {}),
      }).eq("id", r.id);
      report.stored++;
    }
    if (lookup.outcome === "failed") { report.stoppedOn = lookup.detail; break; }
  }
  console.log(`[veo:lookup] ${JSON.stringify(report)}`);
  return Response.json({ ok: true, ...report }, { status: 200 });
}

export const GET = cronOnlyGet(POST);
