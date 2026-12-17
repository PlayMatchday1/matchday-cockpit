// PUT /api/covers/fields/{fieldId}/map/image: replace the field's map image, multipart { file }. Uploaded as the
// covers are (uploadCoverImage: the 256-colour guard, the host guard, one PUT of the bytes), then registered with
// PUT /admin/fields/{id}/map/image { fileKey } (backend-193 replaceMap). LANDED only when the field reads back with
// a map URL ending in that fileKey. Same gate as every cover route.
import { coversGate, coverWrite, fileFrom, idParam, scopeField, uploadCoverImage } from "@/lib/fieldCoversServer";
import { fieldOne, mapOf } from "@/lib/fieldMapServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function PUT(req: Request, ctx: { params: Promise<{ fieldId: string }> }) {
  const g = await coversGate(req, true);
  if (!g.ok) return g.res;
  const fieldId = idParam((await ctx.params).fieldId);
  if (!fieldId) return Response.json({ error: "A numeric field id is required." }, { status: 400 });
  { const refused = await scopeField(g.ctx, fieldId); if (refused) return refused; }
  const f = await fileFrom(req);
  if (!f.ok) return f.res;
  const up = await uploadCoverImage(g.ctx, fieldId, "extraCover", f.file);
  if (!up.ok) return Response.json({ verdict: up.verdict, error: up.error }, { status: up.verdict === "FAILED" ? 400 : 502 });
  const w = await coverWrite(g.ctx, {
    what: "replace map", method: "PUT", path: `/admin/fields/${fieldId}/map/image`, body: { fileKey: up.fileKey },
    logBody: { field_id: fieldId, file_key: up.fileKey },
    readBack: () => fieldOne(g.ctx, fieldId),
    landed: (after) => (mapOf(after) ?? "").endsWith(up.fileKey),
  });
  return Response.json({ verdict: w.verdict, error: w.error ?? null, map: w.after ? mapOf(w.after) : null, logRecorded: w.logRecorded },
    { status: w.verdict === "LANDED" ? 200 : w.verdict === "FAILED" ? 400 : 502 });
}
