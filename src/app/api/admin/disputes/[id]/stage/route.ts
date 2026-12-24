// POST /api/admin/disputes/[id]/stage {hash, toggles}: "Stage in Stripe". Uploads the packet's files (purpose
// dispute_evidence) and fills the evidence fields with submit: false. NEVER submits. One staging per click, no
// retries, change-logged (who, which dispute, which fields, file count), and the dispute is read back after: the
// answer shows what Stripe actually holds, not what the write returned. Admins only.
//
// The hash is the plan the person reviewed. If the packet has changed since (a file added, a record toggled, our
// data moved), nothing is sent and the page asks them to review again.
import { authenticateOpsAdmin } from "@/lib/adminAuth";
import { buildPacket } from "@/lib/disputePacket";
import { stageInStripe } from "@/lib/disputeStage";
import { makeServerClient } from "@/lib/supabaseServer";
import { verdictOf, adviceOf } from "@/lib/disputesModel";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 180;

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateOpsAdmin(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { id } = await ctx.params;
  if (!/^(dp|du)_[A-Za-z0-9]+$/.test(id)) return Response.json({ error: "not a dispute id" }, { status: 400 });
  const body = (await req.json().catch(() => null)) as { hash?: unknown; toggles?: unknown; notFightConfirmed?: unknown } | null;
  if (!body || typeof body.hash !== "string") return Response.json({ error: "The reviewed plan is required." }, { status: 400 });
  const toggles: Record<string, boolean> = {};
  if (body.toggles && typeof body.toggles === "object") for (const [k, v] of Object.entries(body.toggles as Record<string, unknown>)) if (/^record:[a-z]+$/.test(k) && typeof v === "boolean") toggles[k] = v;

  const pk = await buildPacket(id, toggles);
  if (!pk) return Response.json({ error: "No such dispute in the last year." }, { status: 404 });
  if (pk.hash !== body.hash) return Response.json({ outcome: "failed", error: "The packet changed since you reviewed it. Nothing was sent. Review the summary again." }, { status: 409 });
  if (pk.totals.over.length) return Response.json({ outcome: "failed", error: `Over Stripe's limits. Nothing was sent. ${pk.totals.over.join(" ")}` }, { status: 400 });

  // Staged evidence goes out at the deadline on its own (all open disputes are prefer_manual), so staging is for
  // disputes we fight. Anything else needs the second confirm (Ryan, 2026-12-16), and the change log says so.
  const v = verdictOf(pk.detail.row, pk.detail.evidence, pk.detail.matchFee);
  const advice = adviceOf(pk.detail.row, v);
  const notFightConfirmed = body.notFightConfirmed === true;
  if (advice.action !== "fight" && !notFightConfirmed) return Response.json({ outcome: "failed", error: `The verdict is ${v.label} (${advice.label}). Nothing was sent. Confirm a second time to stage anyway.` }, { status: 409 });
  const { data } = await makeServerClient().from("app_users").select("full_name").eq("id", auth.appUserId).maybeSingle();
  const res = await stageInStripe(pk, { name: (data?.full_name as string | null) || auth.email, email: auth.email }, { label: `${v.label} · ${advice.label}`, notFightConfirmed: advice.action !== "fight" && notFightConfirmed });
  const status = res.outcome === "landed" ? 200 : res.outcome === "unknown" ? 502 : res.sent.length ? 502 : 409;
  return Response.json(res, { status, headers: { "Cache-Control": "no-store" } });
}
