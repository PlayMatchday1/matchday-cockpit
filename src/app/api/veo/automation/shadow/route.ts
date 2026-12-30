// GET /api/veo/automation/shadow?since=YYYY-MM-DD
//
// What camera matching would do with every film received since that day. READ-ONLY: nothing is posted
// and nothing is written (lib/veoShadow.ts). Each film is worked out again with the cameras, clubs and
// rules as they are NOW, so a corrected camera city shows at once; the decision stored on arrival is used
// only for a film that cannot be worked out again.
// Admins and Ops leads.

import { authenticateCapability } from "@/lib/capabilityAuth";
import { timezoneFor } from "@/lib/cityTimezones";
import { CAMERA_REASON_LABEL, type CameraDecision } from "@/lib/veoCamera";
import { cameraLabel, clockIn } from "@/lib/veoAutomationText";
import { cameraDecisionsFor } from "@/lib/veoShadow";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(req: Request) {
  const auth = await authenticateCapability(req, "matchops");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  if (!auth.isOpsAdmin) return Response.json({ error: "Admins and Ops leads only." }, { status: 403 });
  const since = new URL(req.url).searchParams.get("since") ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) return Response.json({ error: "since=YYYY-MM-DD required" }, { status: 400 });

  try {
    const q = await auth.supabase.from("veo_recordings")
      .select("id, email_subject, status, queue_reason, matched_api_id, received_at, veo_camera_id, veo_start, veo_end, veo_duration_s, veo_start_estimated, veo_lookup_status, camera_decision, decided_by, veo_club_slug, veo_club_title")
      .gte("received_at", `${since}T00:00:00Z`).order("received_at", { ascending: true }).limit(500);
    if (q.error) throw new Error(q.error.message);
    const films = q.data ?? [];
    const computed = await cameraDecisionsFor(auth.supabase, films.map((f) => ({
      id: String(f.id), subject: String(f.email_subject), cameraId: f.veo_camera_id ?? null, startIso: f.veo_start ?? null, endIso: f.veo_end ?? null,
      durationS: f.veo_duration_s ?? null, startEstimated: f.veo_start_estimated === true, clubSlug: f.veo_club_slug ?? null,
    })));
    const rows = films.map((f) => {
      const c = computed.byFilm.get(String(f.id));
      // Worked out again with today's cameras, clubs and rules; the stored decision only when it cannot be.
      const d = c?.decision ?? (f.camera_decision as CameraDecision | null) ?? null;
      const tz = timezoneFor(c?.camera?.cities[0]) ?? "America/Chicago";
      const names = (ids: number[]) => ids.map((id) => { const m = computed.matches.get(id); return m ? `${m.fieldTitle ?? "Match"} ${clockIn(Date.parse(m.startUtc), timezoneFor(m.city) ?? "America/Chicago", true)} (${id})` : `Match ${id}`; });
      return {
        film: String(f.email_subject).replace(/\s+is ready to watch.*$/i, ""),
        camera: f.veo_camera_id ? cameraLabel(c?.camera?.serial ?? null, String(f.veo_camera_id)) : "No Veo record",
        start: f.veo_start ? `${clockIn(Date.parse(String(f.veo_start)), tz, true)}${f.veo_start_estimated ? " (estimated)" : ""}` : null,
        wouldDo: !d ? "title" : d.action,
        match: !d ? [] : names(d.action === "post" ? d.apiIds : d.candidates),
        reason: !d ? "No Veo record, so the title decides" : CAMERA_REASON_LABEL[d.reason],
        why: d?.why ?? [],
        club: f.veo_club_title ?? f.veo_club_slug ?? null,
        today: { status: f.status, reason: f.queue_reason, matchedApiId: f.matched_api_id, decidedBy: f.decided_by },
        stored: f.camera_decision != null,
      };
    });
    return Response.json({ since, count: rows.length, rows }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[veo:shadow] failed", e);
    return Response.json({ error: "Could not work out the preview." }, { status: 500 });
  }
}
