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
import { unstable_cache } from "next/cache";
import { isUsAccount, stripeAccountOf } from "./cityAccount";
import { cityNameFor } from "./cityScope";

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

/* ── A CITY OUTSIDE THE US: ONLY CODES LIMITED TO ITS OWN FIELDS (Ryan, 2027-01-02) ──────────────────────────────
 * For the Warsaw operator a code exists only when it is SPECIFIC_FIELDS and EVERY field on it is in Warsaw: in the list,
 * a search, the detail, the redeemed counts, the pickers and what they can create. This replaces, for that account only,
 * the earlier ruling that a confined account could make a code for any city. US city managers keep the rule above.
 * The city's fields are MatchDay's own list (GET /admin/fields), so a new field counts before its first match. */
export const PROMO_OWN_FIELDS = "You can only see and create codes limited to your own city's fields.";
export const ownFieldsOnly = (city: string | null | undefined): city is string => !!city && !isUsAccount(stripeAccountOf(null, city));

type Get = { get: <T>(path: string) => Promise<T> };
type ApiField = { id: number; city?: { name?: string } };
export async function cityFieldIds(api: Get, city: string): Promise<Set<number>> {
  const r = await api.get<ApiField[] | { data?: ApiField[] }>("/admin/fields");
  const name = cityNameFor(city);
  return new Set((Array.isArray(r) ? r : r.data ?? []).filter((f) => !!name && f.city?.name?.trim() === name).map((f) => Number(f.id)));
}
export const onlyOnFields = (fieldIds: readonly number[], own: ReadonlySet<number>): boolean => fieldIds.length > 0 && fieldIds.every((f) => own.has(f));

/* A code's fields come only from its detail. One read per code, kept until the code changes (its updatedAt is in the key);
 * the last answer also stays in memory for the redeemed counts, which are asked by id alone. */
const known = new Map<number, number[]>();
async function readFields(api: Get, id: number): Promise<number[]> {
  const r = await api.get<Rec>(`/admin/promocodes/${id}`);
  const d = (r && typeof r === "object" && "data" in r ? (r as { data: Rec }).data : r) ?? {};
  return d.targetMatchType === "SPECIFIC_FIELDS" ? promoScopeIds(d).fieldIds : [];
}
async function fieldsOfCode(api: Get, id: number, stamp: string | null): Promise<number[]> {
  let asked = false;
  const read = () => { asked = true; return readFields(api, id); };
  let out: number[];
  if (!stamp) out = known.get(id) ?? await read();
  else try { out = await unstable_cache(read, ["promo-fields-v1", String(id), stamp], { revalidate: false })(); }
    catch (e) { if (asked) throw e; out = await read(); } // no cache outside a Next request
  known.set(id, out);
  return out;
}
/** The ids, among these codes, that are limited to `city`'s own fields. One read at a time; the first error stops it. A code
 *  that ended before `since` cannot be one and is not read. */
export async function ownFieldCodes(api: Get, city: string, rows: readonly { id: number; targetMatchType?: unknown; endDateUtc?: string; updatedAt?: string }[], since: string | null): Promise<Set<number>> {
  const ask = rows.filter((r) => (r.targetMatchType === undefined || r.targetMatchType === "SPECIFIC_FIELDS") && !(since && r.endDateUtc && r.endDateUtc < since));
  const out = new Set<number>();
  if (!ask.length) return out;
  const own = await cityFieldIds(api, city);
  for (const r of ask) if (onlyOnFields(await fieldsOfCode(api, r.id, r.updatedAt ?? null), own)) out.add(r.id);
  return out;
}
/** The day of the city's first match in our copy: no code of its own can have ended before it. Null (unreadable) skips nothing. */
export async function cityFirstMatch(sb: SupabaseClient, city: string): Promise<string | null> {
  const { data } = await sb.from("mdapi_matches").select("start_date").eq("city_identifier", city).is("deleted_at", null).order("start_date").limit(1);
  return (data?.[0] as { start_date?: string } | undefined)?.start_date?.slice(0, 10) ?? null;
}
/** What a create is refused for, or null. */
export async function ownFieldsCreateRefusal(api: Get, city: string, which: string, fieldIds: readonly number[]): Promise<string | null> {
  if (which !== "SPECIFIC_FIELDS") return `A code from your account has to be limited to ${cityNameFor(city)} fields. Choose Specific fields.`;
  return onlyOnFields(fieldIds, await cityFieldIds(api, city)) ? null : `Every field on the code has to be in ${cityNameFor(city)}.`;
}
