// GET /api/covers/fields/{fieldId}/map: the field's map image, walking steps, the preview's venue and FIELD badge, and
// whether this account may edit them here (canEdit: EDIT MATCHES, and a city manager only on their own city's fields;
// another city's field answers read-only, so the page hides its controls).
// PUT /api/covers/fields/{fieldId}/map { mapSteps: [{ title, detail }] }: replaces the whole list; [] clears it (sent
// as null). Sent as PUT /admin/fields/{id} { mapSteps } (backend-193 1200ac45). One write, never retried, logged, and
// LANDED only when a read-back of the field shows the same steps. A refusal about one step names it (step).
import { coversGate, coverWrite, idParam, scopeField } from "@/lib/fieldCoversServer";
import { fieldOne, readFieldMap } from "@/lib/fieldMapServer";
import { MAP_STEPS_MAX, mapStepsOf, refusedStep, sameSteps, type MapStep } from "@/lib/fieldMapSteps";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const NO_EDIT = "Changing the field map needs EDIT MATCHES.";
const OTHER_CITY = "This field is in another city: only its city's manager or an admin can change it.";

export async function GET(req: Request, ctx: { params: Promise<{ fieldId: string }> }) {
  const g = await coversGate(req, false);
  if (!g.ok) return g.res;
  const fieldId = idParam((await ctx.params).fieldId);
  if (!fieldId) return Response.json({ error: "A numeric field id is required." }, { status: 400 });
  const outOfScope = (await scopeField(g.ctx, fieldId)) !== null;
  try {
    const m = await readFieldMap(g.ctx, fieldId);
    const canEdit = g.ctx.canEdit && !outOfScope;
    return Response.json({ ...m, canEdit, noEditReason: canEdit ? null : outOfScope ? OTHER_CITY : NO_EDIT });
  } catch (e) {
    return Response.json({ error: `Couldn't read field ${fieldId}: ${e instanceof Error ? e.message : String(e)}` }, { status: 502 });
  }
}

export async function PUT(req: Request, ctx: { params: Promise<{ fieldId: string }> }) {
  const g = await coversGate(req, true);
  if (!g.ok) return g.res;
  const fieldId = idParam((await ctx.params).fieldId);
  if (!fieldId) return Response.json({ error: "A numeric field id is required." }, { status: 400 });
  { const refused = await scopeField(g.ctx, fieldId); if (refused) return refused; }
  const body = (await req.json().catch(() => null)) as { mapSteps?: unknown } | null;
  const raw = body?.mapSteps;
  if (!(raw === null || Array.isArray(raw))) return Response.json({ error: "mapSteps must be a list of steps, or null." }, { status: 400 });
  if (Array.isArray(raw) && raw.length > MAP_STEPS_MAX) return Response.json({ error: `A field map can have at most ${MAP_STEPS_MAX} steps.` }, { status: 400 });
  // Only { title, detail } go upstream: anything else on a step is dropped here, not forwarded.
  const steps: MapStep[] | null = !raw || raw.length === 0 ? null : raw.map((s) => {
    const o = (typeof s === "object" && s !== null ? s : {}) as { title?: unknown; detail?: unknown };
    return { title: typeof o.title === "string" ? o.title : "", detail: typeof o.detail === "string" ? o.detail : null };
  });
  // What the backend stores (trimmed, empty detail null), which the read-back must equal.
  const expected = steps?.map((s) => ({ title: s.title.trim(), detail: s.detail?.trim() || null })) ?? null;

  const w = await coverWrite(g.ctx, {
    what: "map steps", method: "PUT", path: `/admin/fields/${fieldId}`, body: { mapSteps: steps },
    // Ids and counts only: the step text is staff-written directions, but the log keeps to what changed, not copies.
    logBody: { field_id: fieldId, map_steps_count: steps?.length ?? 0 },
    readBack: () => fieldOne(g.ctx, fieldId),
    landed: (after) => "mapSteps" in after && sameSteps(mapStepsOf(after.mapSteps), expected),
  });
  const saved = w.after && "mapSteps" in w.after ? mapStepsOf(w.after.mapSteps) : undefined;
  return Response.json({
    verdict: w.verdict, error: w.error ?? null, errorCode: w.errorCode ?? null,
    step: w.verdict === "FAILED" ? refusedStep(w.errorData, w.error) : null,
    steps: saved === undefined ? undefined : saved, logRecorded: w.logRecorded,
  }, { status: w.verdict === "LANDED" ? 200 : w.verdict === "FAILED" ? 400 : 502 });
}
