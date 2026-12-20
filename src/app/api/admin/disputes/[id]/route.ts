// GET /api/admin/disputes/[id]: one dispute with its evidence. Admins only. The ONLY route that carries the
// saved IP address and user agent (for the detail panel and the copied packet). Every call is a VIEW row
// in change_log (who, which dispute; never the evidence). Evidence is read for this dispute alone.
import { authenticateAdmin } from "@/lib/adminAuth";
import { disputeDetail, logDisputeEvent, DisputesReadError } from "@/lib/disputesServer";
import { readScreens } from "@/lib/disputePacket";
import { alertState } from "@/lib/disputeAlerts";
import { screenFor } from "@/lib/disputePacketModel";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateAdmin(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { id } = await ctx.params;
  if (!/^(dp|du)_[A-Za-z0-9]+$/.test(id)) return Response.json({ error: "not a dispute id" }, { status: 400 });
  const logged = await logDisputeEvent("VIEW", id, auth.email);
  try {
    const d = await disputeDetail(id);
    if (!d) return Response.json({ error: "No such dispute in the last year.", logged }, { status: 404 });
    // The app-screen lines of the checklist: exact terms version only (our table, no Stripe read).
    const screenNotes: { kind: "signup" | "cancel"; found: boolean; text: string }[] = [];
    const ev = d.evidence;
    if (ev?.terms || ev?.cancel) {
      const lib = await readScreens().catch(() => null);
      const note = (kind: "signup" | "cancel", tv: string | null, app: string | null) => {
        if (!lib || !lib.enabled) return screenNotes.push({ kind, found: false, text: "The app screen library is not set up yet (migration 0284)." });
        const m = screenFor(lib.screens, kind, tv, app);
        screenNotes.push({ kind, found: !!m.screen, text: m.screen ? `On file for terms version ${m.screen.termsVersion}` : m.why });
      };
      if (ev.terms) note("signup", ev.terms.termsVersion, ev.terms.appVersion);
      if (ev.cancel) note("cancel", ev.terms?.termsVersion ?? null, ev.cancel.appVersion);
    }
    const alert = await alertState(id).catch(() => null);
    return Response.json({ ...d, screenNotes, alert, logged }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    const msg = e instanceof DisputesReadError ? e.message : "The dispute could not be read.";
    return Response.json({ error: msg, logged }, { status: 502 });
  }
}
