// GET /api/admin/disputes/[id]/record?kind=signup&page=1: one page of a generated record, as PNG, for the page's
// preview. Admins only. Built from our data for this dispute alone; never cached by the browser.
import { authenticateOpsAdmin } from "@/lib/adminAuth";
import { recordPages } from "@/lib/disputePacket";
import type { RecordKind } from "@/lib/disputeRecords";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const KINDS: RecordKind[] = ["timeline", "signup", "cancel", "usage", "booking", "payments", "chats"];

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateOpsAdmin(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { id } = await ctx.params;
  if (!/^(dp|du)_[A-Za-z0-9]+$/.test(id)) return Response.json({ error: "not a dispute id" }, { status: 400 });
  const u = new URL(req.url);
  const kind = u.searchParams.get("kind") as RecordKind;
  const page = Math.max(1, Number(u.searchParams.get("page") ?? 1) || 1);
  if (!KINDS.includes(kind)) return Response.json({ error: "unknown record" }, { status: 400 });
  try {
    const pages = await recordPages(id, kind);
    if (!pages || !pages[page - 1]) return Response.json({ error: "No such record for this dispute." }, { status: 404 });
    return new Response(new Uint8Array(pages[page - 1]), { headers: { "Content-Type": "image/png", "Cache-Control": "private, no-store", "X-Pages": String(pages.length) } });
  } catch (e) {
    return Response.json({ error: `The record could not be drawn: ${e instanceof Error ? e.message.slice(0, 200) : "error"}` }, { status: 502 });
  }
}
