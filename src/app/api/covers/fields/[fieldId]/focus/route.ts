// PUT /api/covers/fields/{fieldId}/focus — save the Default cover's row crop: { coverFocusY: 0..1 | null }
// (null = back to centered). The gate is every cover route's (coversGate): EDIT MATCHES, and a city manager only on
// their own city's fields (scopeField).
//
// Sent as PUT /admin/fields/{id} { coverFocusY } (COVER_FOCUS_WRITE, src/lib/coverRowCrop.ts; local 1.93 backend
// only). One write, never retried, logged, and LANDED only when a read-back of the field shows the new number.
import { coversGate, coverWrite, idParam, scopeField } from "@/lib/fieldCoversServer";
import { fieldRow } from "@/lib/coverFocusServer";
import { COVER_FOCUS_NOT_READY, COVER_FOCUS_WRITE } from "@/lib/coverRowCrop";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function PUT(req: Request, ctx: { params: Promise<{ fieldId: string }> }) {
  const g = await coversGate(req, true);
  if (!g.ok) return g.res;
  const fieldId = idParam((await ctx.params).fieldId);
  if (!fieldId) return Response.json({ error: "A numeric field id is required." }, { status: 400 });
  { const refused = await scopeField(g.ctx, fieldId); if (refused) return refused; }
  const body = (await req.json().catch(() => null)) as { coverFocusY?: unknown } | null;
  const v = body?.coverFocusY;
  if (!(v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1))) {
    return Response.json({ error: "coverFocusY must be a number from 0 to 1, or null for centered." }, { status: 400 });
  }
  const value = v === null ? null : Math.round(v * 1000) / 1000;
  if (!COVER_FOCUS_WRITE) return Response.json({ verdict: "FAILED", error: COVER_FOCUS_NOT_READY, notReady: true }, { status: 501 });

  const read = async () => (await fieldRow(g.ctx, fieldId)) ?? {};
  const w = await coverWrite(g.ctx, {
    what: "row crop", method: COVER_FOCUS_WRITE.method, path: COVER_FOCUS_WRITE.path(fieldId), body: { coverFocusY: value },
    logBody: { field_id: fieldId, cover_focus_y: value },
    readBack: read,
    landed: (after) => "coverFocusY" in after && (after.coverFocusY ?? null) === value,
  });
  const after = w.after && "coverFocusY" in w.after ? (w.after.coverFocusY as number | null) : undefined;
  return Response.json({ verdict: w.verdict, error: w.error ?? null, coverFocus: after === undefined ? null : { value: after }, logRecorded: w.logRecorded },
    { status: w.verdict === "LANDED" ? 200 : w.verdict === "FAILED" ? 400 : 502 });
}
