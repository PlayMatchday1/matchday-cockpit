/* FIELD MAP WALKING STEPS (1.93, local backend only until 1.93 ships). Client-safe.
 *
 * The backend's rules, read from ~/Code/backend-193 1200ac45 apps/api/src/core/fields/map-steps.ts:
 *   field.mapSteps   [{ title, detail | null }] in order, or null when there are none (GET fields/:id, GET admin/fields)
 *   write            PUT admin/fields/:id { mapSteps }: the whole list is replaced; null or [] clears it
 *   limits           6 steps; title required, 60 characters; detail optional, 60 characters. Counted per character as
 *                    a person counts them (Array.from: an emoji is one), AFTER trimming; an empty detail is stored null
 *   refusals         400 MAP_STEPS_INVALID, MAP_STEPS_TOO_MANY, MAP_STEP_TITLE_REQUIRED, MAP_STEP_TITLE_TOO_LONG,
 *                    MAP_STEP_DETAIL_TOO_LONG; one about a step says "Step 2: ..." with errorData { step: 2 }
 * The checks here mirror those so the page can put a problem on its step before anything is sent; the backend stays
 * the authority and its refusal is shown on the step it names. */

export type MapStep = { title: string; detail: string | null };
export type DraftStep = { key: string; title: string; detail: string };

export const MAP_STEPS_MAX = 6;
export const MAP_STEP_TEXT_MAX = 60;

/** Characters as the backend counts them: after trimming, an emoji is one. */
export const stepChars = (text: string): number => Array.from(text.trim()).length;

/** The body the backend stores: trimmed, an empty detail as null, [] for no steps (the route sends null for it). */
export function stepsForSave(draft: DraftStep[]): MapStep[] {
  return draft.map((s) => ({ title: s.title.trim(), detail: s.detail.trim() || null }));
}

/** The first problem per step (1-based step number), before sending. Empty = can be sent. */
export function stepProblems(draft: DraftStep[]): Map<number, string> {
  const out = new Map<number, string>();
  draft.forEach((s, i) => {
    if (!s.title.trim()) out.set(i + 1, "Every step needs a title.");
    else if (stepChars(s.title) > MAP_STEP_TEXT_MAX) out.set(i + 1, `The title is ${stepChars(s.title)} characters; the most is ${MAP_STEP_TEXT_MAX}.`);
    else if (stepChars(s.detail) > MAP_STEP_TEXT_MAX) out.set(i + 1, `The detail is ${stepChars(s.detail)} characters; the most is ${MAP_STEP_TEXT_MAX}.`);
  });
  return out;
}

/** The step a backend refusal is about: errorData.step, else the "Step N:" its message starts with. */
export function refusedStep(errorData: unknown, message: string | null | undefined): number | null {
  const d = (errorData as { step?: unknown } | null | undefined)?.step;
  if (typeof d === "number" && Number.isInteger(d) && d > 0) return d;
  const m = /^Step (\d+):/.exec(message ?? "");
  return m ? Number(m[1]) : null;
}

/** Same steps, same order, same text. Both sides normalised: null and [] are the same "no steps". */
export function sameSteps(a: MapStep[] | null | undefined, b: MapStep[] | null | undefined): boolean {
  const x = a ?? [], y = b ?? [];
  return x.length === y.length && x.every((s, i) => s.title === y[i].title && (s.detail ?? null) === (y[i].detail ?? null));
}

/** The API's field.mapSteps, defensively: anything that is not a list of { title } is no steps. */
export function mapStepsOf(raw: unknown): MapStep[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const steps = raw
    .filter((s): s is Record<string, unknown> => typeof s === "object" && s !== null && typeof (s as { title?: unknown }).title === "string")
    .map((s) => ({ title: s.title as string, detail: typeof s.detail === "string" && s.detail ? s.detail : null }));
  return steps.length ? steps : null;
}
