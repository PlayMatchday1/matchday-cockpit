// COVER FRAMING: where each cover photo sits in the app's three placements (Ryan, 2026-12-20; Figma "Clubhouse ·
// field cover framing (Dec 20)", 23198:2984). Client-safe; the route is /api/covers/fields/{fieldId}/framing.
//
// THE BACKEND (1.93, on staging v945, read from its /api-docs-json 2026-12-20, SetCoverFramingDto):
//   coverFraming = { row, card, fieldCard }, each a focus point { x, y } from 0 to 100 (50/50 is centered).
//   Read on GET admin/fields/:fieldId/covers (default.coverFraming, covers[].coverFraming) and on
//   GET admin/matches/:matchId/cover (coverFraming, options[].coverFraming).
//   Saved with PUT admin/fields/:fieldId/covers/default/framing (the Default) or PUT admin/field-covers/:coverId/framing
//   (a named cover), body { coverFraming }. A placement left out stays as it is; coverFraming null puts all three
//   back to centered. Refusals: COVER_FRAMING_OUT_OF_RANGE, COVER_FRAMING_INVALID (errorData { placement }),
//   COVER_FRAMING_NO_COVER. Replacing a cover's photo clears its framing on the backend.
//
// THE CROP RULE, DECIDED (Ryan, 2026-12-20), the same for all three placements, and the app is to match it: scale the
// photo to cover the frame, then center it on the focus point (x, y as percentages of the photo), clamped so the photo
// never moves past its own edges (focusCrop below). The old THIS WEEK row crop (bandCrop.ts, src/lib/coverRowCrop.ts)
// is this rule with x fixed at the centre.
// No zoom. Sizes: the row 372 x 72 (ThisWeekSlate.tsx, radius 16, its gradient), the Home card 300 x 170 (Figma),
// the field card 180 x 190 (FieldSection.tsx CARD, radius 18).

import { ROW_GRADIENT } from "./coverRowCrop";

export type FramingKey = "row" | "card" | "fieldCard";
export type FocusPoint = { x: number; y: number };
export type CoverFraming = Partial<Record<FramingKey, FocusPoint | null>>;

export const PLACEMENTS: readonly { key: FramingKey; label: string; width: number; height: number; radius: number; gradient?: string }[] = [
  { key: "row", label: "This week row", width: 372, height: 72, radius: 16, gradient: ROW_GRADIENT },
  { key: "card", label: "Home card", width: 300, height: 170, radius: 18 },
  { key: "fieldCard", label: "Field card", width: 180, height: 190, radius: 18 },
];
export const FRAMING_KEYS: readonly FramingKey[] = PLACEMENTS.map((p) => p.key);
export const CENTRE: FocusPoint = { x: 50, y: 50 };

const inRange = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;

/** The point a placement shows: the saved one, or centered when it is missing or not a valid point. */
export function pointOf(framing: CoverFraming | null | undefined, key: FramingKey): FocusPoint {
  const p = framing?.[key];
  return p && inRange(p.x) && inRange(p.y) ? { x: p.x, y: p.y } : CENTRE;
}
export const isCentred = (p: FocusPoint) => p.x === 50 && p.y === 50;
export const allCentred = (framing: CoverFraming | null | undefined) => FRAMING_KEYS.every((k) => isCentred(pointOf(framing, k)));
export const samePoint = (a: FocusPoint, b: FocusPoint) => a.x === b.x && a.y === b.y;

export type Size = { width: number; height: number };
export type Crop = { width: number; height: number; left: number; top: number };

/** Where the photo sits inside the box: cover fit, the focus point at the box's centre, clamped to the photo. */
export function focusCrop(box: Size, photo: Size, p: FocusPoint): Crop | null {
  if (!(box.width > 0 && box.height > 0 && photo.width > 0 && photo.height > 0)) return null;
  const scale = Math.max(box.width / photo.width, box.height / photo.height);
  const width = photo.width * scale;
  const height = photo.height * scale;
  const left = Math.min(0, Math.max(box.width - width, box.width / 2 - (p.x / 100) * width));
  const top = Math.min(0, Math.max(box.height - height, box.height / 2 - (p.y / 100) * height));
  return { width, height, left, top };
}

const round1 = (v: number) => Math.round(Math.min(100, Math.max(0, v)) * 10) / 10;

/** Dragging the photo by (dx, dy) box pixels from where it sat at `start`: the new focus point. An axis with no
 *  room to move (the photo exactly fills it) keeps its value, since it changes nothing there. One decimal place. */
export function pointAfterDrag(box: Size, photo: Size, start: FocusPoint, dx: number, dy: number): FocusPoint {
  const c = focusCrop(box, photo, start);
  if (!c) return start;
  const left = Math.min(0, Math.max(box.width - c.width, c.left + dx));
  const top = Math.min(0, Math.max(box.height - c.height, c.top + dy));
  const x = c.width - box.width < 0.5 ? start.x : round1(((box.width / 2 - left) / c.width) * 100);
  const y = c.height - box.height < 0.5 ? start.y : round1(((box.height / 2 - top) / c.height) * 100);
  return { x, y };
}

/** The request body for one placement, or for Reset framing (null: all three centered). */
export function framingBody(key: FramingKey | null, p?: FocusPoint): { coverFraming: CoverFraming | null } {
  return key === null ? { coverFraming: null } : { coverFraming: { [key]: { x: round1(p!.x), y: round1(p!.y) } } };
}

/** The route's own check of a body, before anything is sent. Null = fine. */
export function framingBodyProblem(v: unknown): string | null {
  if (v === null) return null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return "coverFraming must be an object, or null to reset.";
  const keys = Object.keys(v);
  if (keys.length === 0) return "coverFraming names no placement.";
  for (const k of keys) {
    if (!(FRAMING_KEYS as readonly string[]).includes(k)) return `"${k}" is not a placement (row, card or fieldCard).`;
    const p = (v as Record<string, unknown>)[k];
    if (p === null) continue;
    const q = p as { x?: unknown; y?: unknown };
    if (!p || typeof p !== "object" || !inRange(q.x) || !inRange(q.y)) return `${labelOf(k as FramingKey)}: x and y must be numbers from 0 to 100.`;
  }
  return null;
}

export const labelOf = (k: FramingKey) => PLACEMENTS.find((p) => p.key === k)?.label ?? k;

/** Did the read-back take what was sent? `before` is the cover's framing before the write. */
export function framingLanded(after: CoverFraming | null | undefined, sent: CoverFraming | null): boolean {
  if (sent === null) return allCentred(after);
  return (Object.keys(sent) as FramingKey[]).every((k) => samePoint(pointOf(after, k), sent[k] ?? CENTRE));
}

/** The backend's refusals in plain English. */
export function framingErrorLine(code: string | null | undefined, data: unknown, fallback: string | null): string {
  const placement = (data as { placement?: unknown } | null)?.placement;
  const where = typeof placement === "string" && (FRAMING_KEYS as readonly string[]).includes(placement) ? ` (${labelOf(placement as FramingKey)})` : "";
  switch (code) {
    case "COVER_FRAMING_OUT_OF_RANGE": return `That framing is outside the photo${where}: each position must be from 0 to 100. Nothing changed.`;
    case "COVER_FRAMING_INVALID": return `MatchDay did not accept that framing${where}: it was not a position it understands. Nothing changed.`;
    case "COVER_FRAMING_NO_COVER": return "This cover has no photo yet, so there is nothing to frame. Add a photo first.";
    default: return fallback ?? "The framing was not saved.";
  }
}
