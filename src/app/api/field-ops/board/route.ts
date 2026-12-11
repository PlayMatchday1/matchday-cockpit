/* FIELD OPS BOARD: everything the Field Ops page draws, in one read, scoped on the server.
 *
 *   GET -> { me, scopeCity, canEditFields, venues, roster, links, matches, marks, ends, owners, staff }
 *
 * WHY A ROUTE (Ryan, 2026-12-10: city managers run ops for their own city, scoped on the server).
 * The page used to read fin_venues, city_managers, fin_venue_fields, mdapi_matches and
 * mdapi_match_players straight from the browser under RLS, which can only say "all of it" or
 * "none of it". This route reads them with the service role after the Field Ops gate and, for a
 * city-confined account (a city manager included), keeps only the fields whose city resolves to the
 * session's city BEFORE anything else is read, so another city's fields, matches and attendance
 * never leave the server. An admin or an unconfined operator gets exactly what the page read before.
 *
 * NO MONEY. fin_venues carries rates and costs; none of those columns is selected here.
 *
 * WHO: authenticateMatchOpsRead. A city manager is let through by CITY_MANAGER_MATCH_ROUTES
 * (cityManagerMatchAccess.ts) and is then an ordinary confined account.
 */

import { authenticateMatchOpsRead } from "@/lib/matchOpsAuth";
import { makeServerClient } from "@/lib/supabaseServer";
import { cityToAbbr } from "@/lib/cityMap";
import { buildWeeks, UPCOMING_DAYS, DAY_MS } from "@/lib/fieldsOps";
import { staffOptions, staffName } from "@/lib/fieldOwners";
import { canEditFieldRecords } from "@/lib/fieldOpsWriteRules";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const VENUE_COLS = "id, venue_name, city, contact_name, contact_number, min_players, max_players, schedule_url, neighborhood";
const END_COLS = "id, schedule_end_date, schedule_indefinite, schedule_end_updated_by, schedule_end_updated_at";
const json = (body: unknown, status = 200) => Response.json(body, { status });
const missing = (msg: string | undefined, what: RegExp) => !!msg && what.test(msg) && /(does not exist|schema cache|could not find|column)/i.test(msg);

type Venue = { id: number; venue_name: string; city: string };

export async function GET(req: Request) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return json({ error: auth.error }, auth.status);
  if (auth.confined && !auth.confinedCity) return json({ error: "Your account's city is not one the Clubhouse recognises. Ask an admin to fix it." }, 403);
  const scope = auth.confined ? auth.confinedCity : null;
  const sb = makeServerClient();
  const fail = (what: string, e: { message: string }) => json({ error: `Could not read ${what}: ${e.message}` }, 500);

  const vRes = await sb.from("fin_venues").select(VENUE_COLS).eq("is_active", true).order("id");
  if (vRes.error) return fail("the fields", vRes.error);
  const venues = ((vRes.data ?? []) as Venue[]).filter((v) => !scope || cityToAbbr(v.city) === scope);
  const venueIds = venues.map((v) => Number(v.id));
  const cities = [...new Set(venues.map((v) => v.city))];

  const [cmRes, linkRes, endRes, markRes, ownRes, userRes, meRes] = await Promise.all([
    cities.length ? sb.from("city_managers").select("city, manager_name, manager_phone").in("city", cities) : Promise.resolve({ data: [], error: null }),
    venueIds.length ? sb.from("fin_venue_fields").select("fin_venue_id, mdapi_field_id, field_title_at_link").in("fin_venue_id", venueIds) : Promise.resolve({ data: [], error: null }),
    venueIds.length ? sb.from("fin_venues").select(END_COLS).in("id", venueIds) : Promise.resolve({ data: [], error: null }),
    venueIds.length ? sb.from("venue_schedule_marks").select("venue_id, marked_at, marked_by").in("venue_id", venueIds) : Promise.resolve({ data: [], error: null }),
    venueIds.length ? sb.from("venue_owners").select("venue_id, owner_user_id, assigned_by, assigned_at").in("venue_id", venueIds) : Promise.resolve({ data: [], error: null }),
    sb.from("app_users").select("id, email, full_name, is_service_account"),
    sb.from("app_users").select("id, is_admin, is_city_manager").eq("id", auth.appUserId).maybeSingle(),
  ]);
  if (cmRes.error) return fail("the city managers", cmRes.error);
  if (linkRes.error) return fail("the field links", linkRes.error);
  if (userRes.error) return fail("the staff list", userRes.error);
  if (meRes.error) return fail("your account", meRes.error);
  const endsEnabled = !endRes.error;
  if (endRes.error && !missing(endRes.error.message, /schedule_end|schedule_indefinite/i)) return fail("the schedule end dates", endRes.error);
  const marksEnabled = !markRes.error;
  if (markRes.error && !missing(markRes.error.message, /venue_schedule_marks/i)) return fail("the No document marks", markRes.error);
  const ownersEnabled = !ownRes.error;
  if (ownRes.error && !missing(ownRes.error.message, /venue_owners/i)) return fail("the owners", ownRes.error);

  const users = (userRes.data ?? []) as { id: string; email: string; full_name: string | null; is_service_account: boolean | null }[];
  const nameOf = new Map(users.map((u) => [String(u.id), staffName(u)]));

  // ── matches in the window, for this scope's fields only ──
  const links = (linkRes.data ?? []) as { fin_venue_id: number; mdapi_field_id: number }[];
  const fieldIds = [...new Set(links.map((l) => Number(l.mdapi_field_id)))];
  const now = Date.now();
  const weeks = buildWeeks(now);
  const windowStart = new Date(weeks[0].aMs).toISOString();
  const windowEnd = new Date(now + UPCOMING_DAYS * DAY_MS).toISOString();
  type M = { api_id: number; field_id: number; start_date_utc: string | null; start_date: string | null; field_address: string | null; is_cancelled: boolean };
  const matches: M[] = [];
  for (let i = 0; i < fieldIds.length; i += 200) {
    const chunk = fieldIds.slice(i, i + 200);
    for (let from = 0; ; from += 1000) {
      const r = await sb.from("mdapi_matches")
        .select("api_id, field_id, start_date_utc, start_date, field_address, is_cancelled")
        .in("field_id", chunk).gte("start_date_utc", windowStart).lte("start_date_utc", windowEnd)
        .is("deleted_at", null).order("api_id").range(from, from + 999); // paged: a unique sort
      if (r.error) return fail("the matches", r.error);
      const page = (r.data ?? []) as M[];
      matches.push(...page);
      if (page.length < 1000) break;
    }
  }
  // valid participation per live match (non-fake, non-cancelled, PLAYER)
  const liveIds = matches.filter((m) => !m.is_cancelled).map((m) => m.api_id);
  const count = new Map<number, number>();
  for (let i = 0; i < liveIds.length; i += 120) {
    const chunk = liveIds.slice(i, i + 120);
    for (let from = 0; ; from += 1000) {
      const r = await sb.from("mdapi_match_players").select("match_api_id")
        .in("match_api_id", chunk).eq("user_type", "PLAYER").eq("is_cancelled", false).eq("user_is_fake_player", false)
        .order("api_id").range(from, from + 999);
      if (r.error) return fail("the attendance", r.error);
      const page = (r.data ?? []) as { match_api_id: number }[];
      for (const p of page) count.set(p.match_api_id, (count.get(p.match_api_id) ?? 0) + 1);
      if (page.length < 1000) break;
    }
  }

  const me = meRes.data as { id: string; is_admin: boolean | null; is_city_manager: boolean | null } | null;
  return json({
    me: auth.appUserId,
    scopeCity: scope,
    canEditFields: canEditFieldRecords({ isAdmin: me?.is_admin === true, isCityManager: me?.is_city_manager === true }),
    nowMs: now,
    venues,
    roster: cmRes.data ?? [],
    links,
    matches: matches.map((m) => ({ ...m, count: m.is_cancelled ? 0 : count.get(m.api_id) ?? 0 })),
    endsEnabled,
    ends: endsEnabled ? ((endRes.data ?? []) as { id: number; schedule_end_date: string | null; schedule_indefinite: boolean | null; schedule_end_updated_by: string | null; schedule_end_updated_at: string | null }[]).map((r) => ({
      venueId: Number(r.id), endDate: r.schedule_end_date ?? null, indefinite: !!r.schedule_indefinite,
      by: r.schedule_end_updated_by ? nameOf.get(String(r.schedule_end_updated_by)) ?? "Unknown" : null,
      on: r.schedule_end_updated_at ? String(r.schedule_end_updated_at).slice(0, 10) : null,
    })) : [],
    marksEnabled,
    marks: marksEnabled ? ((markRes.data ?? []) as { venue_id: number; marked_at: string; marked_by: string }[]).map((r) => ({
      venueId: Number(r.venue_id), byId: String(r.marked_by), by: nameOf.get(String(r.marked_by)) ?? "Unknown", on: String(r.marked_at).slice(0, 10),
    })) : [],
    ownersEnabled,
    owners: ownersEnabled ? ((ownRes.data ?? []) as { venue_id: number; owner_user_id: string; assigned_by: string | null; assigned_at: string }[]).map((r) => ({
      venueId: Number(r.venue_id), ownerId: String(r.owner_user_id),
      by: r.assigned_by ? nameOf.get(String(r.assigned_by)) ?? "Unknown" : null, on: String(r.assigned_at).slice(0, 10),
    })) : [],
    staff: staffOptions(users),
  });
}
