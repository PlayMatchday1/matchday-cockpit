// GET  /api/admin/disputes/[id]/packet?t=<toggles json>  the packet plan for the open dispute: every item in Stripe
//      field order, the totals against Stripe's limits, the app-screen notes, what Stripe holds now and what
//      staging would change, and the plan hash Stage must echo. No bytes. Admins only.
// POST /api/admin/disputes/[id]/packet {toggles}          "Download packet (PDF)": one PDF, everything in field
//      order. Logged as a DOWNLOAD row (who, which dispute; never the contents).
//
// Reads Stripe once for the dispute (cached 30 s) and, through buildPacket, the charge and invoices for the payment
// record (cached 3 min). Evidence is built for this dispute only.
import { authenticateOpsAdmin } from "@/lib/adminAuth";
import { buildPacket } from "@/lib/disputePacket";
import { packetPdf } from "@/lib/disputePacket";
import { readStripeDispute, planDiff } from "@/lib/disputeStage";
import { logDisputeEvent } from "@/lib/disputesServer";
import { lockOf } from "@/lib/disputePacketModel";
import { verdictOf, adviceOf } from "@/lib/disputesModel";
import { stagedState } from "@/lib/disputeStaged";
import { StripeConfigError } from "@/lib/stripePayments";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const ID = /^(dp|du)_[A-Za-z0-9]+$/;
function togglesOf(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (raw && typeof raw === "object") for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (/^record:[a-z]+$/.test(k) && typeof v === "boolean") out[k] = v;
  return out;
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateOpsAdmin(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { id } = await ctx.params;
  if (!ID.test(id)) return Response.json({ error: "not a dispute id" }, { status: 400 });
  let toggles: Record<string, boolean> = {};
  try { toggles = togglesOf(JSON.parse(new URL(req.url).searchParams.get("t") ?? "{}")); } catch { /* none */ }
  try {
    const pk = await buildPacket(id, toggles);
    if (!pk) return Response.json({ error: "No such dispute in the last year." }, { status: 404 });
    // ?file=<evidence field>: that field's PDF exactly as Stage in Stripe would upload it, with the plan hash, so
    // what staff look at is what Stripe gets. Read only; logged as a download.
    const fileField = new URL(req.url).searchParams.get("file");
    if (fileField) {
      const f = pk.files.find((x) => x.field === fileField);
      if (!f) return Response.json({ error: "That field has no file in this packet." }, { status: 404 });
      const logged = await logDisputeEvent("DOWNLOAD", id, auth.email);
      return new Response(Buffer.from(f.pdf), { headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${f.field}.pdf"`,
        "X-Plan-Hash": pk.hash, "X-Pages": String(f.pages), "X-Logged": String(logged), "Cache-Control": "no-store" } });
    }
    let staged = null, stagedErr: string | null = null;
    try { staged = (await stagedState([id])).get(id) ?? null; } catch (e) { stagedErr = e instanceof Error ? e.message : "change_log read failed"; }
    let stripeNow = null, diff = null, stripeErr: string | null = null;
    try { stripeNow = await readStripeDispute(id); diff = planDiff(stripeNow, pk, staged?.fields ?? []); }
    catch (e) { stripeErr = e instanceof Error ? e.message.slice(0, 200) : "Stripe read failed"; }
    const lock = stripeNow ? lockOf(stripeNow) : { locked: true as const, why: "Stripe could not be read, so staging is off." };
    const v = verdictOf(pk.detail.row, pk.detail.evidence, pk.detail.matchFee);
    const advice = adviceOf(pk.detail.row, v);
    return Response.json({
      hash: pk.hash, items: pk.items, itemErrors: pk.itemErrors,
      files: pk.files.map(({ field, items, pages, bytes }) => ({ field, items, pages, bytes })),
      text: pk.text, totals: pk.totals, level: pk.level, screenNotes: pk.screenNotes,
      uploadsEnabled: pk.uploadsEnabled, screensEnabled: pk.screensEnabled,
      uploads: pk.uploads.map(({ storagePath: _s, ...u }) => u),
      stripe: stripeNow ? { status: stripeNow.status, dueBy: stripeNow.dueBy, submissionCount: stripeNow.submissionCount, hasEvidence: stripeNow.hasEvidence,
        fields: Object.keys(stripeNow.evidence), submissionMethod: stripeNow.submissionMethod } : null,
      stripeErr, diff, lock,
      verdict: { label: v.label, tone: v.tone, action: advice.action, advice: advice.label }, staged, stagedErr,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (e instanceof StripeConfigError) return Response.json({ error: "Stripe is not configured on this server." }, { status: 503 });
    return Response.json({ error: `The packet could not be built: ${e instanceof Error ? e.message.slice(0, 200) : "error"}` }, { status: 502 });
  }
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateOpsAdmin(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { id } = await ctx.params;
  if (!ID.test(id)) return Response.json({ error: "not a dispute id" }, { status: 400 });
  const body = (await req.json().catch(() => ({}))) as { toggles?: unknown };
  try {
    const pk = await buildPacket(id, togglesOf(body.toggles));
    if (!pk) return Response.json({ error: "No such dispute in the last year." }, { status: 404 });
    const pdf = await packetPdf(pk);
    if (pdf.length > 4_400_000) return Response.json({ error: `The PDF is ${(pdf.length / 1e6).toFixed(1)} MB, over what this page can send. Remove a large file and try again.` }, { status: 413 });
    const logged = await logDisputeEvent("DOWNLOAD", id, auth.email);
    return new Response(Buffer.from(pdf), { headers: {
      "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="dispute-${id}-packet.pdf"`,
      "Cache-Control": "no-store", "X-Logged": logged ? "1" : "0",
    } });
  } catch (e) {
    return Response.json({ error: `The PDF could not be built: ${e instanceof Error ? e.message.slice(0, 200) : "error"}` }, { status: 502 });
  }
}
