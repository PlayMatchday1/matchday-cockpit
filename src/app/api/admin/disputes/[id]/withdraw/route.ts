// POST /api/admin/disputes/[id]/withdraw: "Withdraw draft". Clears, in Stripe, every evidence field our latest
// staging sent (one write, submit false, no retries), change-logged, then read back. Admins only. Refused when
// nothing is staged or the dispute is view only.
import { authenticateOpsAdmin } from "@/lib/adminAuth";
import { withdrawDraft } from "@/lib/disputeStage";
import { stagedState } from "@/lib/disputeStaged";
import { makeServerClient } from "@/lib/supabaseServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateOpsAdmin(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { id } = await ctx.params;
  if (!/^(dp|du)_[A-Za-z0-9]+$/.test(id)) return Response.json({ error: "not a dispute id" }, { status: 400 });
  let staged;
  try { staged = (await stagedState([id])).get(id); }
  catch (e) { return Response.json({ outcome: "failed", error: e instanceof Error ? e.message : "change_log read failed" }, { status: 500 }); }
  if (!staged) return Response.json({ outcome: "failed", error: "No staged draft from the Clubhouse on this dispute. Nothing was sent." }, { status: 409 });
  const { data } = await makeServerClient().from("app_users").select("full_name").eq("id", auth.appUserId).maybeSingle();
  const res = await withdrawDraft(id, staged, { name: (data?.full_name as string | null) || auth.email, email: auth.email });
  const status = res.outcome === "landed" ? 200 : res.outcome === "unknown" ? 502 : res.cleared.length ? 502 : 409;
  return Response.json(res, { status, headers: { "Cache-Control": "no-store" } });
}
