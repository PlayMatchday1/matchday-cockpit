// GET /api/admin/disputes/[id]/stripe: what Stripe holds on this dispute right now (status, every evidence field
// filled, and each file's name and size). A fresh read, one call at a time, no retries. Admins only; opened by a
// click on the page, never by a list.
import { authenticateOpsAdmin } from "@/lib/adminAuth";
import { readStripeDispute, readHeldFiles } from "@/lib/disputeStage";
import { logDisputeEvent } from "@/lib/disputesServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateOpsAdmin(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { id } = await ctx.params;
  if (!/^(dp|du)_[A-Za-z0-9]+$/.test(id)) return Response.json({ error: "not a dispute id" }, { status: 400 });
  // ?file=<file id>: the file's contents as Stripe holds it, for checking that Stripe has what we sent. Only a file
  // this dispute's evidence points at; one read, no retries.
  const fileId = new URL(req.url).searchParams.get("file");
  if (fileId) {
    if (!/^file_[A-Za-z0-9]+$/.test(fileId)) return Response.json({ error: "not a file id" }, { status: 400 });
    try {
      const now = await readStripeDispute(id, true);
      if (!Object.values(now.evidence).includes(fileId)) return Response.json({ error: "This dispute's evidence does not hold that file." }, { status: 404 });
      const key = process.env.STRIPE_SECRET_KEY?.trim();
      if (!key) return Response.json({ error: "Stripe is not configured on this server." }, { status: 503 });
      const r = await fetch(`https://files.stripe.com/v1/files/${fileId}/contents`, { headers: { Authorization: `Bearer ${key}` } });
      if (!r.ok) return Response.json({ error: `Stripe answered ${r.status} for the file.` }, { status: 502 });
      await logDisputeEvent("DOWNLOAD", id, auth.email);
      return new Response(Buffer.from(await r.arrayBuffer()), { headers: { "Content-Type": r.headers.get("content-type") ?? "application/octet-stream",
        "Content-Disposition": `attachment; filename="${fileId}.pdf"`, "Cache-Control": "no-store" } });
    } catch (e) {
      return Response.json({ error: `Stripe could not be read: ${e instanceof Error ? e.message.slice(0, 200) : "error"}` }, { status: 502 });
    }
  }
  try {
    const now = await readStripeDispute(id, true);
    const files = await readHeldFiles(now.evidence);
    return Response.json({ readback: now, files }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return Response.json({ error: `Stripe could not be read: ${e instanceof Error ? e.message.slice(0, 200) : "error"}` }, { status: 502 });
  }
}
