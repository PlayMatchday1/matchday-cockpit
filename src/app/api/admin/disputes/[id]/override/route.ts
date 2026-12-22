// POST /api/admin/disputes/[id]/override {advice: "fight" | "clear", reason?}: staff decide to fight a dispute
// whatever the checks say, or take that back (Ryan, 2026-12-17). Admins only. One change_log row per decision, read
// back before answering. Writes nothing to Stripe.
import { authenticateOpsAdmin } from "@/lib/adminAuth";
import { makeServerClient } from "@/lib/supabaseServer";
import { overrideState, setOverride } from "@/lib/disputeOverride";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateOpsAdmin(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { id } = await ctx.params;
  if (!/^(dp|du)_[A-Za-z0-9]+$/.test(id)) return Response.json({ error: "not a dispute id" }, { status: 400 });
  const body = (await req.json().catch(() => null)) as { advice?: unknown; reason?: unknown } | null;
  const advice = body?.advice === "fight" ? "fight" : body?.advice === "clear" ? "clear" : null;
  if (!advice) return Response.json({ error: "advice must be fight or clear" }, { status: 400 });
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if (advice === "fight" && !reason) return Response.json({ error: "Say why, in a line: it goes in the change log." }, { status: 400 });
  const { data } = await makeServerClient().from("app_users").select("full_name").eq("id", auth.appUserId).maybeSingle();
  const ok = await setOverride(id, advice, reason || null, { name: (data?.full_name as string | null) || auth.email, email: auth.email });
  if (!ok) return Response.json({ outcome: "failed", error: "The decision was not saved." }, { status: 502 });
  const now = (await overrideState([id])).get(id) ?? null;
  const landed = advice === "fight" ? !!now : !now;
  return Response.json({ outcome: landed ? "landed" : "unknown", override: now }, { status: landed ? 200 : 502 });
}
