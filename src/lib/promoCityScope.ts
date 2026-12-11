import "server-only";
/* PROMO CODES FOR A CITY MANAGER: READ ONLY, THEIR CITY (Ryan, 2026-12-10).
 *
 * A code carries no city. What ties one to a place is its scope, and only two scopes do:
 *   SPECIFIC_FIELDS: GET /admin/promocodes/{id} -> fieldPromocodes[].fieldId
 *   SPECIFIC_MATCHES: GET /admin/promocodes/{id} -> matchPromocodes[].matchId (and .match.fieldId)
 * (Read 2026-12-10 on codes 21235 and 11990 through /api/promos/detail; docs/matchday-api-facts.md.)
 * Every other scope (ALL_MATCHES, TIME_PERIOD, TOTAL_USAGE) works in every city, so it works in
 * theirs and is shown.
 *
 * A LIMITED CODE IS IN THE CITY when one of its fields or matches is, judged on the mirror
 * (mdapi_matches: field_id and api_id to city_identifier). A field or match the mirror cannot place
 * is not in the city: deny by default, never widen on a failed lookup.
 *
 * The list endpoint does not return a code's scope, so a list cannot be scoped without a detail
 * read per limited code (39 live ones on 2026-12-10). Browsing therefore leaves limited codes out
 * and says how many; a code SEARCH checks up to LIMITED_CHECKS of them, one read each, in turn. */
import type { SupabaseClient } from "@supabase/supabase-js";

export const LIMITED_SCOPES = new Set(["SPECIFIC_FIELDS", "SPECIFIC_MATCHES"]);
export const LIMITED_CHECKS = 8;
export const isLimitedPromo = (targetMatchType: unknown) => LIMITED_SCOPES.has(String(targetMatchType ?? ""));

type Rec = Record<string, unknown>;
export function promoScopeIds(detail: Rec): { fieldIds: number[]; matchIds: number[] } {
  const arr = (v: unknown) => (Array.isArray(v) ? (v as Rec[]) : []);
  const fieldIds = arr(detail.fieldPromocodes).map((x) => Number(x.fieldId)).filter((n) => Number.isInteger(n) && n > 0);
  const matchRows = arr(detail.matchPromocodes);
  const matchIds = matchRows.map((x) => Number(x.matchId)).filter((n) => Number.isInteger(n) && n > 0);
  for (const x of matchRows) {
    const f = Number((x.match as Rec | undefined)?.fieldId);
    if (Number.isInteger(f) && f > 0) fieldIds.push(f);
  }
  return { fieldIds: [...new Set(fieldIds)], matchIds: [...new Set(matchIds)] };
}

/** Is this code (its detail payload) usable in `city`? Unlimited scopes: yes. Limited: one of its fields or matches is there. */
export async function promoInCity(sb: SupabaseClient, detail: Rec, city: string): Promise<boolean> {
  if (!isLimitedPromo(detail.targetMatchType)) return true;
  const { fieldIds, matchIds } = promoScopeIds(detail);
  if (matchIds.length) {
    const { data, error } = await sb.from("mdapi_matches").select("api_id").in("api_id", matchIds.slice(0, 500)).eq("city_identifier", city).limit(1);
    if (!error && (data ?? []).length) return true;
  }
  if (fieldIds.length) {
    const { data, error } = await sb.from("mdapi_matches").select("field_id").in("field_id", fieldIds.slice(0, 500)).eq("city_identifier", city).limit(1);
    if (!error && (data ?? []).length) return true;
  }
  return false;
}
