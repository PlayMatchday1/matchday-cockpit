// GET   /api/veo/automation   the Veo films tab of Automated posts: switches, cameras, last films.
// PATCH /api/veo/automation   { auto_post?: boolean, camera_matching?: boolean }
//
// Admins and Ops leads. The page is AdminGuard ops, and this path is not on the city-confined allowlist,
// so a city manager is refused here as well as bounced there.

import { authenticateCapability } from "@/lib/capabilityAuth";
import { loadVeoAutomation } from "@/lib/veoAutomation";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function GET(req: Request) {
  const auth = await authenticateCapability(req, "matchops");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  if (!auth.isOpsAdmin) return Response.json({ error: "Admins and Ops leads only." }, { status: 403 });
  try {
    return Response.json(await loadVeoAutomation(auth.supabase), { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[veo:automation] load failed", e);
    return Response.json({ error: "Could not load the Veo films tab." }, { status: 500 });
  }
}

export async function PATCH(req: Request) {
  const auth = await authenticateCapability(req, "matchops");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  if (!auth.isOpsAdmin) return Response.json({ error: "Admins and Ops leads only." }, { status: 403 });
  const body = (await req.json().catch(() => null)) as { auto_post?: unknown; camera_matching?: unknown } | null;
  const patch: Record<string, unknown> = {};
  if (typeof body?.auto_post === "boolean") patch.auto_post = body.auto_post;
  if (typeof body?.camera_matching === "boolean") patch.camera_matching = body.camera_matching;
  if (!Object.keys(patch).length) return Response.json({ error: "Nothing to change." }, { status: 400 });
  const upd = await auth.supabase.from("veo_settings").update({ ...patch, updated_at: new Date().toISOString(), updated_by: auth.appUserId }).eq("id", 1).select("auto_post, camera_matching").maybeSingle();
  if (upd.error || !upd.data) {
    console.error("[veo:automation] settings update failed", upd.error);
    return Response.json({ error: "Could not save." }, { status: 500 });
  }
  console.log(`[veo:automation] settings ${JSON.stringify(patch)} by ${auth.appUserId}`);
  return Response.json({ ok: true, autoPost: upd.data.auto_post === true, cameraMatching: upd.data.camera_matching === true }, { status: 200 });
}
