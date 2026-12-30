// PATCH /api/veo/automation/cameras/[id]   { serial?, cities?, usual_field_ids?, auto_post? }
//
// One camera's settings. Admins and Ops leads. The answer is the row as it reads back, so the page shows
// what was stored and not what was sent.

import { authenticateCapability } from "@/lib/capabilityAuth";
import { CITY_CODE_TO_DISPLAY } from "@/lib/scheduleReconcile";
import { normalizeSerial } from "@/lib/veoAutomationText";

export const runtime = "nodejs";
export const maxDuration = 15;

type Ctx = { params: Promise<{ id: string }> };
const CAMERA_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function PATCH(req: Request, ctx: Ctx) {
  const auth = await authenticateCapability(req, "matchops");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  if (!auth.isOpsAdmin) return Response.json({ error: "Admins and Ops leads only." }, { status: 403 });
  const { id } = await ctx.params;
  if (!CAMERA_ID.test(id)) return Response.json({ error: "Not a camera." }, { status: 400 });

  const body = (await req.json().catch(() => null)) as { serial?: unknown; cities?: unknown; usual_field_ids?: unknown; auto_post?: unknown } | null;
  if (!body) return Response.json({ error: "Body must be JSON." }, { status: 400 });
  const patch: Record<string, unknown> = {};

  if (body.serial !== undefined) {
    if (body.serial === null || body.serial === "") patch.serial = null;
    else {
      const s = typeof body.serial === "string" ? normalizeSerial(body.serial) : null;
      if (!s) return Response.json({ error: "A serial looks like VC3-133090." }, { status: 400 });
      patch.serial = s;
    }
  }
  if (body.cities !== undefined) {
    if (!Array.isArray(body.cities) || body.cities.some((c) => typeof c !== "string" || !(c in CITY_CODE_TO_DISPLAY))) return Response.json({ error: "Pick a city from the list." }, { status: 400 });
    patch.cities = [...new Set(body.cities as string[])];
  }
  if (body.usual_field_ids !== undefined) {
    if (!Array.isArray(body.usual_field_ids) || body.usual_field_ids.some((f) => !Number.isInteger(f) || (f as number) <= 0)) return Response.json({ error: "Pick a field from the list." }, { status: 400 });
    patch.usual_field_ids = [...new Set(body.usual_field_ids as number[])];
  }
  if (body.auto_post !== undefined) {
    if (typeof body.auto_post !== "boolean") return Response.json({ error: "auto_post is on or off." }, { status: 400 });
    patch.auto_post = body.auto_post;
  }
  if (!Object.keys(patch).length) return Response.json({ error: "Nothing to change." }, { status: 400 });

  const cur = await auth.supabase.from("veo_cameras").select("cities").eq("camera_id", id).maybeSingle();
  if (cur.error) return Response.json({ error: "Could not read the camera." }, { status: 500 });
  if (!cur.data) return Response.json({ error: "No such camera." }, { status: 404 });
  // A camera with no city never auto-posts, so its switch cannot be turned on until it has one.
  const citiesAfter = (patch.cities as string[] | undefined) ?? ((cur.data.cities ?? []) as string[]);
  if (patch.auto_post === true && citiesAfter.length === 0) return Response.json({ error: "Pick a city first." }, { status: 400 });
  if (patch.cities && (patch.cities as string[]).length === 0) patch.auto_post = false;

  const upd = await auth.supabase.from("veo_cameras").update({ ...patch, updated_at: new Date().toISOString(), updated_by: auth.appUserId }).eq("camera_id", id)
    .select("camera_id, serial, cities, usual_field_ids, auto_post").maybeSingle();
  if (upd.error || !upd.data) {
    console.error("[veo:camera] update failed", upd.error);
    return Response.json({ error: "Could not save." }, { status: 500 });
  }
  console.log(`[veo:camera] ${id} ${JSON.stringify(patch)} by ${auth.appUserId}`);
  return Response.json({ ok: true, camera: upd.data }, { status: 200 });
}
