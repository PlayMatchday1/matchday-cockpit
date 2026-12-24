// GET /api/admin/disputes/[id]: one dispute with its evidence. Admins only. The ONLY route that carries the
// saved IP address and user agent (for the detail panel and the copied packet). Every call is a VIEW row
// in change_log (who, which dispute; never the evidence). Evidence is read for this dispute alone.
import { authenticateOpsAdmin } from "@/lib/adminAuth";
import { disputeDetail, logDisputeEvent, DisputesReadError } from "@/lib/disputesServer";
import { readScreens } from "@/lib/disputePacket";
import { alertState } from "@/lib/disputeAlerts";
import { screenPlan } from "@/lib/disputePacketModel";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateOpsAdmin(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { id } = await ctx.params;
  if (!/^(dp|du)_[A-Za-z0-9]+$/.test(id)) return Response.json({ error: "not a dispute id" }, { status: 400 });
  const logged = await logDisputeEvent("VIEW", id, auth.email);
  try {
    const d = await disputeDetail(id);
    if (!d) return Response.json({ error: "No such dispute in the last year.", logged }, { status: 404 });
    // The app-screen lines of the checklist: the same rule as the packet (screenPlan), our table only, no Stripe read.
    const lib = await readScreens().catch(() => null);
    const screenNotes = screenPlan(d.evidence, d.row.isMembershipCharge, lib?.screens ?? [], !!lib?.enabled).notes;
    const alert = await alertState(id).catch(() => null);
    return Response.json({ ...d, screenNotes, alert, logged }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    const msg = e instanceof DisputesReadError ? e.message : "The dispute could not be read.";
    return Response.json({ error: msg, logged }, { status: 502 });
  }
}
