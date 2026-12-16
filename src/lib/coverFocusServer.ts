import "server-only";
// THE ROW CROP'S SAVED VALUE (coverFocusY), read for the covers routes. Client-safe half: src/lib/coverRowCrop.ts.
//
// The covers list (GET /admin/fields/:id/covers) does not carry it; the field does (backend-193 260e71e6,
// FieldForResponseDto.coverFocusY), and the only field read the API has is the list GET /admin/fields. PRESENT OR
// ABSENT: a backend without the column sends no key, and then the answer has no coverFocus and the control is not
// shown. A failed read is also absent (the covers themselves still load), and logged.
import { coversGet, type CoversCtx } from "@/lib/fieldCoversServer";

export type CoverFocusRead = { coverFocus?: { value: number | null } };

export async function fieldRow(ctx: CoversCtx, fieldId: number): Promise<Record<string, unknown> | null> {
  const raw = await coversGet<unknown>(ctx, "/admin/fields");
  const arr = (Array.isArray(raw) ? raw : ((raw as { data?: unknown[] })?.data ?? [])) as Record<string, unknown>[];
  return arr.find((x) => Number(x.id) === fieldId) ?? null;
}

export async function readCoverFocus(ctx: CoversCtx, fieldId: number): Promise<CoverFocusRead> {
  try {
    const f = await fieldRow(ctx, fieldId);
    if (!f || !("coverFocusY" in f)) return {};
    const v = f.coverFocusY;
    return { coverFocus: { value: typeof v === "number" && Number.isFinite(v) ? v : null } };
  } catch (e) {
    console.warn(`[field-covers] field ${fieldId}: coverFocusY not read: ${e instanceof Error ? e.message : String(e)}`);
    return {};
  }
}
