// ROW CROP: what part of a field's Default cover shows in the app's 1.93 THIS WEEK rows.
//
// The number is the field's coverFocusY (fields.cover_focus_y, backend-193 260e71e6): how far down the photo the
// band that matters is centred, 0 top to 1 bottom; null is centred (0.5). Default cover only: an extra cover has
// no focus point (backend-193 match-cover.ts withChosenCover sends null for one).
//
// THE APP'S OWN RULE, copied, not re-derived: frontend-193 src/v193/home/bandCrop.ts (commit 8c8f445e) and the
// row in ThisWeekSlate.tsx (72 high, radius 16, the gradient below). The photo is scaled to the row's width (or to
// its height if it is too wide to cover it), and the 72-high window is centred on the focus point, never leaving a
// gap at the top or bottom.

export const ROW_WIDTH = 372;
export const ROW_HEIGHT = 72;
export const ROW_RADIUS = 16;
export const DEFAULT_FOCUS_Y = 0.5;
/** ThisWeekSlate.tsx: start {x:0,y:0}, end {x:1,y:0}, locations 0 / 0.5 / 1. */
export const ROW_GRADIENT =
  "linear-gradient(90deg, rgba(0, 26, 18, 0.85) 0%, rgba(0, 26, 18, 0.55) 50%, rgba(0, 26, 18, 0.35) 100%)";

export type Size = { width: number; height: number };
export type Crop = { width: number; height: number; left: number; top: number };

/** The API's number, or centred when it is missing or out of range (bandCrop.ts focusYOf). */
export const focusYOf = (value: number | null | undefined): number =>
  typeof value === "number" && value >= 0 && value <= 1 ? value : DEFAULT_FOCUS_Y;

/** bandCrop.ts, unchanged: where the photo sits inside a box of `box` size. */
export function bandCrop(box: Size, photo: Size, focusY: number | null | undefined = DEFAULT_FOCUS_Y): Crop | null {
  if (!(box.width > 0 && box.height > 0 && photo.width > 0 && photo.height > 0)) return null;
  const byWidth = box.width / photo.width;
  const scale = photo.height * byWidth >= box.height ? byWidth : box.height / photo.height;
  const width = photo.width * scale;
  const height = photo.height * scale;
  const centre = focusYOf(focusY) * height;
  const top = Math.min(0, Math.max(box.height - height, box.height / 2 - centre));
  return { width, height, left: (box.width - width) / 2, top };
}

/** The row's window drawn on the photo as shown in the editor (`shown`: the photo's size on screen), in the same
 *  pixels: the inverse of bandCrop for a row scaled to the photo's width. */
export function windowOnPhoto(shown: Size, focusY: number | null | undefined): { top: number; height: number; width: number; left: number } | null {
  const row = { width: ROW_WIDTH, height: ROW_HEIGHT };
  const c = bandCrop(row, shown, focusY);
  if (!c) return null;
  const k = shown.width / c.width; // screen pixels per row-crop pixel
  return { top: -c.top * k, height: row.height * k, width: row.width * k, left: -c.left * k };
}

/** Dragging the window: its centre, as a fraction of the photo's height, rounded to 3 places. */
export function focusFromWindowTop(top: number, windowHeight: number, photoHeight: number): number {
  if (!(photoHeight > 0)) return DEFAULT_FOCUS_Y;
  const t = Math.min(Math.max(top, 0), Math.max(0, photoHeight - windowHeight));
  const y = (t + windowHeight / 2) / photoHeight;
  return Math.round(Math.min(1, Math.max(0, y)) * 1000) / 1000;
}

/* SAVING: PUT /admin/fields/:id { coverFocusY }, the field update the API already had (backend-193 f47b9a9f,
 * update-field.dto.ts; confirmed in the code 2026-12-16, local 1.93 only, NOT on production). A Prisma partial
 * update (fields.repository.ts update), so the one key changes one column. null resets to centered; a number on a
 * field with no Default cover is refused (400 FIELD_COVER_FOCUS_NO_COVER). The backend guard is
 * CityManagerOrAdminAuthGuard; the Clubhouse writes as its one service account and checks a city manager's city
 * itself first (fieldCoversServer.scopeField). Null here would disable Save with COVER_FOCUS_NOT_READY. */
export const COVER_FOCUS_WRITE: { method: "PUT" | "PATCH"; path: (fieldId: number) => string } | null =
  { method: "PUT", path: (fieldId) => `/admin/fields/${fieldId}` };
export const COVER_FOCUS_NOT_READY = "Saving waits on the backend: it has no route that saves the row crop yet.";
