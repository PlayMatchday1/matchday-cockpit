// POST /api/community/communities   { city_code, name }
//
// Add a community (Automated posts, WhatsApp links tab). It is created OFF and with no invite link, so
// adding one can never start posting anything; the link and the switch are set afterwards in Edit.
// A city that has never had a community (Warsaw) gets its city row here too. Same gate as the other
// community routes.

import { authenticateCapability } from "@/lib/capabilityAuth";
import { CITY_CODE_TO_DISPLAY } from "@/lib/scheduleReconcile";

export const runtime = "nodejs";
export const maxDuration = 15;

export async function POST(req: Request) {
  const auth = await authenticateCapability(req, "matchops");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });

  const body = (await req.json().catch(() => null)) as { city_code?: unknown; name?: unknown } | null;
  const cityCode = typeof body?.city_code === "string" ? body.city_code.trim().toUpperCase() : "";
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!cityCode || !(cityCode in CITY_CODE_TO_DISPLAY)) return Response.json({ error: "Pick a city from the list." }, { status: 400 });
  if (!name || name.length > 60) return Response.json({ error: "Give the community a name (60 characters at most)." }, { status: 400 });

  const link = await auth.supabase.from("city_community_links").select("city_code").eq("city_code", cityCode).maybeSingle();
  if (link.error) return Response.json({ error: "DB error" }, { status: 500 });
  if (!link.data) {
    const insCity = await auth.supabase.from("city_community_links").insert({ city_code: cityCode, display_name: CITY_CODE_TO_DISPLAY[cityCode], active: false });
    if (insCity.error && insCity.error.code !== "23505") {
      console.error("[community:add] city insert failed", insCity.error);
      return Response.json({ error: "DB error" }, { status: 500 });
    }
  }
  const ins = await auth.supabase.from("city_communities").insert({ city_code: cityCode, name, active: false }).select("id").maybeSingle();
  if (ins.error?.code === "23505") return Response.json({ error: "That city already has a community with this name." }, { status: 409 });
  if (ins.error || !ins.data) {
    console.error("[community:add] insert failed", ins.error);
    return Response.json({ error: "DB error" }, { status: 500 });
  }
  console.log(`[community:add] ${cityCode} "${name}" id=${ins.data.id} by=${auth.appUserId}`);
  return Response.json({ ok: true, id: ins.data.id }, { status: 201 });
}
