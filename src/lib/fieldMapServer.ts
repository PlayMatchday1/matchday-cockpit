import "server-only";
// FIELD MAP AND WALKING STEPS, the server half (1.93, local backend only until 1.93 ships). Client half:
// src/lib/fieldMapSteps.ts. Every call goes to the covers backend (coversGate's target), as the cover photos do.
//
//   read     GET /fields/:id: map (URL or null), mapSteps, abbr, title, city.timeZone.name
//   badge    the field's next upcoming match: GET /admin/matches?fieldId=&isCancelled=false, startDate ascending;
//            its fieldNumber, or null (the preview then shows "FIELD" alone)
//   steps    PUT /admin/fields/:id { mapSteps } (backend-193 1200ac45)
//   image    POST /files (entityContent extraCover, which attaches nothing) then PUT /admin/fields/:id/map/image
//            { fileKey } (backend-193 field-covers.controller.ts replaceMap, admin only: the Clubhouse writes as its
//            admin account and confines city managers itself, scopeField)
import { coversGet, type CoversCtx } from "@/lib/fieldCoversServer";
import { mapStepsOf, type MapStep } from "@/lib/fieldMapSteps";

export type FieldMapRead = {
  /** false when the backend sends no mapSteps key at all (not a 1.93 backend): the section is not shown */
  available: boolean;
  map: string | null;
  steps: MapStep[] | null;
  venue: string;
  /** The next upcoming match's fieldNumber as the API sends it (a string, "12", on the 1.93 backend), or null */
  fieldNumber: string | null;
};

export const fieldOne = (ctx: CoversCtx, fieldId: number) => coversGet<Record<string, unknown>>(ctx, `/fields/${fieldId}`);

export function mapOf(f: Record<string, unknown>): string | null {
  return typeof f.map === "string" && f.map ? f.map : null;
}

/** "YYYY-MM-DD HH:MM" now, on the wall clock of `timeZone`; compared with a match startDate's own wall clock (CLAUDE.md:
 *  startDate is LOCAL WALL CLOCK despite its Z, so it is read off the string, never through a Date). */
function wallNow(timeZone: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
const wallOf = (startDate: string) => startDate.slice(0, 16).replace("T", " ");

async function nextFieldNumber(ctx: CoversCtx, fieldId: number, timeZone: string): Promise<string | null> {
  try {
    const raw = await coversGet<{ data?: Record<string, unknown>[] }>(ctx, "/admin/matches",
      { fieldId, isCancelled: false, sortColumn: "startDate", sortDirection: "asc", limit: 20 });
    const now = wallNow(timeZone);
    const next = (raw.data ?? []).find((m) => typeof m.startDate === "string" && wallOf(m.startDate) >= now);
    const n = next?.fieldNumber;
    // A string on 3093 ("12"); a number is taken too. Anything else, or empty, is no badge number.
    return (typeof n === "string" && n.trim()) ? n.trim() : typeof n === "number" && Number.isFinite(n) ? String(n) : null;
  } catch (e) {
    console.warn(`[field-map] field ${fieldId}: next match not read: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

export async function readFieldMap(ctx: CoversCtx, fieldId: number): Promise<FieldMapRead> {
  const f = await fieldOne(ctx, fieldId);
  const city = f.city as { timeZone?: { name?: unknown } } | undefined;
  const tz = typeof city?.timeZone?.name === "string" ? city.timeZone.name : "America/Chicago";
  const venue = (typeof f.abbr === "string" && f.abbr.trim()) || (typeof f.title === "string" ? f.title : "") || `Field ${fieldId}`;
  return { available: "mapSteps" in f, map: mapOf(f), steps: mapStepsOf(f.mapSteps), venue, fieldNumber: await nextFieldNumber(ctx, fieldId, tz) };
}
