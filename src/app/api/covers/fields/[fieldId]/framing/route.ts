// PUT /api/covers/fields/{fieldId}/framing: save where a cover photo sits in one app placement, or reset all three.
//   body { coverId: number | null, coverFraming: { row | card | fieldCard: { x, y } } | null }
//   coverId null is the field's Default cover; a number is one of the field's named covers.
// Sent as PUT /admin/fields/{fieldId}/covers/default/framing or PUT /admin/field-covers/{coverId}/framing with
// { coverFraming } (src/lib/coverFraming.ts says what the backend takes). The gate is every cover route's
// (coversGate): EDIT MATCHES, and a city manager only on their own city's fields. One write, never retried, logged,
// and LANDED only when the covers list read back shows the framing sent.
import { coversGate, coversGet, coverWrite, idParam, scopeField, upstreamMessage } from "@/lib/fieldCoversServer";
import type { FieldCovers } from "@/lib/fieldCovers";
import { framingBodyProblem, framingErrorLine, framingLanded, type CoverFraming } from "@/lib/coverFraming";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

type Framed = { coverFraming?: CoverFraming | null };
const framingIn = (list: Record<string, unknown>, coverId: number | null): CoverFraming | null | undefined => {
  const l = list as FieldCovers & { default?: Framed; covers?: (Framed & { id: number })[] };
  return coverId === null ? l.default?.coverFraming : l.covers?.find((c) => c.id === coverId)?.coverFraming;
};

export async function PUT(req: Request, ctx: { params: Promise<{ fieldId: string }> }) {
  const g = await coversGate(req, true);
  if (!g.ok) return g.res;
  const fieldId = idParam((await ctx.params).fieldId);
  if (!fieldId) return Response.json({ error: "A numeric field id is required." }, { status: 400 });
  const body = (await req.json().catch(() => null)) as { coverId?: unknown; coverFraming?: unknown } | null;
  if (!body || !("coverFraming" in body)) return Response.json({ error: "coverFraming is required (null resets it)." }, { status: 400 });
  const coverId = body.coverId === null || body.coverId === undefined ? null : idParam(String(body.coverId));
  if (body.coverId != null && !coverId) return Response.json({ error: "coverId must be a numeric cover id, or null for the Default." }, { status: 400 });
  // The city check is on the field; a named cover is then refused below unless it is one of this field's covers
  // (together the same check scopeCover makes).
  { const refused = await scopeField(g.ctx, fieldId); if (refused) return refused; }
  const problem = framingBodyProblem(body.coverFraming);
  if (problem) return Response.json({ error: problem }, { status: 400 });
  const sent = body.coverFraming as CoverFraming | null;

  // The cover must be on this field, so the read-back below is looking at the right thing.
  let current: Record<string, unknown>;
  try { current = await coversGet<Record<string, unknown>>(g.ctx, `/admin/fields/${fieldId}/covers`); }
  catch (e) { return Response.json({ error: upstreamMessage(e) }, { status: 502 }); }
  if (coverId !== null && !((current as FieldCovers).covers ?? []).some((c) => c.id === coverId)) {
    return Response.json({ error: `Cover ${coverId} is not one of this field's covers.` }, { status: 400 });
  }

  const path = coverId === null ? `/admin/fields/${fieldId}/covers/default/framing` : `/admin/field-covers/${coverId}/framing`;
  const w = await coverWrite(g.ctx, {
    what: sent === null ? "framing reset" : "framing", method: "PUT", path, body: { coverFraming: sent },
    logBody: { field_id: fieldId, cover_id: coverId, cover_framing: sent },
    readBack: () => coversGet<Record<string, unknown>>(g.ctx, `/admin/fields/${fieldId}/covers`),
    landed: (after) => framingLanded(framingIn(after, coverId), sent),
  });
  const error = w.verdict === "FAILED" ? framingErrorLine(w.errorCode, w.errorData, w.error ?? null) : (w.error ?? null);
  return Response.json({ verdict: w.verdict, error, errorCode: w.errorCode ?? null, covers: w.after ?? null, logRecorded: w.logRecorded },
    { status: w.verdict === "LANDED" ? 200 : w.verdict === "FAILED" ? 400 : 502 });
}
