// POST /api/admin/disputes/[id]/claim {date: "YYYY-MM-DD", channel, note?}: "Cardholder says they cancelled on".
// Staff read it off the bank's claim PDF in Stripe when the dispute opens; we keep it because Stripe deletes the
// bank's documents later (table dispute_claims, migration 0285). Admins only. Read back, then change-logged (the
// date and channel only; the note can carry a player's words and is not logged). Open again even after the
// dispute is view only: a bank that comes back can change its claim.
import { authenticateOpsAdmin } from "@/lib/adminAuth";
import { makeServerClient } from "@/lib/supabaseServer";
import { forgetDetail, readClaim } from "@/lib/disputesServer";
import { CLAIM_CHANNELS } from "@/lib/disputesModel";
import { logFileEvent, actorName } from "@/lib/disputeFilesServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateOpsAdmin(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { id } = await ctx.params;
  if (!/^(dp|du)_[A-Za-z0-9]+$/.test(id)) return Response.json({ error: "not a dispute id" }, { status: 400 });
  const b = (await req.json().catch(() => null)) as { date?: unknown; channel?: unknown; note?: unknown } | null;
  const date = typeof b?.date === "string" ? b.date : "";
  const channel = typeof b?.channel === "string" ? b.channel : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T12:00:00Z`))) return Response.json({ error: "Enter the date the bank's claim gives." }, { status: 400 });
  if (date > new Date().toISOString().slice(0, 10)) return Response.json({ error: "That date is in the future." }, { status: 400 });
  if (!CLAIM_CHANNELS[channel]) return Response.json({ error: "Pick how they say they cancelled." }, { status: 400 });
  const note = typeof b?.note === "string" && b.note.trim() ? b.note.trim().slice(0, 500) : null;
  const sb = makeServerClient();
  const before = await readClaim(id);
  const { error } = await sb.from("dispute_claims").upsert({ dispute_id: id, claimed_cancel_date: date, channel, note, set_by: auth.appUserId, set_at: new Date().toISOString() });
  if (error) return Response.json({ outcome: "failed", error: /dispute_claims/.test(error.message) ? "Saving the claim is off until migration 0285 is applied." : error.message }, { status: 500 });
  const after = await readClaim(id);
  const landed = !!after && after.date === date && after.channel === channel && (after.note ?? null) === note;
  forgetDetail(id);
  const logged = landed ? await logFileEvent(sb, { email: auth.email, name: await actorName(sb, auth.appUserId, auth.email), source: "Disputes · claimed cancel date",
    method: before ? "PATCH" : "POST", endpoint: `stripe:disputes/${id}/claim`, body: { disputeId: id, date, channel },
    field: "Cardholder says they cancelled on", before: before ? `${before.date} (${before.channel})` : null, after: `${date} (${channel})` }) : false;
  return Response.json({ outcome: landed ? "landed" : "notapplied", logged, claim: after }, { status: landed ? 200 : 500 });
}
