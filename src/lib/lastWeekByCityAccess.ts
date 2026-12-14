// LAST WEEK BY CITY: who sees which city, and the Notes table (0283). Shared by the two routes.
import { cityNameFor } from "./cityScope";

export const NOTES_TABLE = "city_week_notes";

/** The city a confined account may see, as the report keys it (mdapi city_name, e.g. "Dallas / Fort Worth"),
 *  or null for an unconfined account (every city). undefined = confined to a value nobody can resolve: nothing. */
export function lwScopeOf(auth: { confined: boolean; confinedCity: string | null }): string | null | undefined {
  if (!auth.confined) return null;
  return cityNameFor(auth.confinedCity) ?? undefined;
}

/** PostgREST's "no such table": 0283 is not applied yet. */
export const notesTableMissing = (e: { code?: string; message?: string }) =>
  e.code === "PGRST205" || e.code === "42P01" || (/city_week_notes/.test(e.message ?? "") && /not find|does not exist/.test(e.message ?? ""));
