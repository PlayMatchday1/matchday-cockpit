// GET /api/admin/disputes/[id]/stripe: what Stripe holds on this dispute right now (status, every evidence field
// filled, and each file's name and size). A fresh read, one call at a time, no retries. Admins only; opened by a
// click on the page, never by a list.
import { authenticateAdmin } from "@/lib/adminAuth";
import { readStripeDispute, readHeldFiles } from "@/lib/disputeStage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateAdmin(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { id } = await ctx.params;
  if (!/^(dp|du)_[A-Za-z0-9]+$/.test(id)) return Response.json({ error: "not a dispute id" }, { status: 400 });
  try {
    const now = await readStripeDispute(id, true);
    const files = await readHeldFiles(now.evidence);
    return Response.json({ readback: now, files }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return Response.json({ error: `Stripe could not be read: ${e instanceof Error ? e.message.slice(0, 200) : "error"}` }, { status: 502 });
  }
}
