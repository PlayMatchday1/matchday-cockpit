// STARTING, STOPPING AND LISTING A VIEW AS: what /api/app/view-as (the staff app) and /api/view-as (the website) share.
// See viewAs.ts for how one is honoured. Every call is checked on the REAL signed-in row: an unconfined admin, or a 403.
import { randomUUID } from "node:crypto";
import { resolveSessionUser } from "./adminAuth";
import { type SupabaseClient } from "@supabase/supabase-js";
import { confinedCity } from "./cityConfinement";
import { cityNameFor } from "./cityScope";
import { appAccess } from "./appModel";
import { canViewAs, VIEW_AS_ADMINS_ONLY } from "./viewAs";

export type Row = Record<string, unknown>;

export const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const nameOf = (r: Row) => str(r.full_name) ?? str(r.email) ?? String(r.id);
const ROLE: Record<string, string> = { operator: "Operations", confined: "Operations, one city", city_manager: "City manager", none: "No Match Ops access" };

/** "Garrett Suits (Austin)"; an unconfined account has no city in brackets. */
export function labelOf(r: Row): { name: string; city: string | null; label: string } {
  const raw = str(r.city_identifier);
  const city = raw ? cityNameFor(confinedCity(r)) ?? raw : null;
  const name = nameOf(r);
  return { name, city, label: city ? `${name} (${city})` : name };
}

export function describe(r: Row) {
  const l = labelOf(r);
  const a = appAccess(r, confinedCity(r));
  return {
    id: String(r.id), name: l.name, email: str(r.email), city: l.city, label: l.label,
    role: r.is_admin === true ? "Admin" : ROLE[a.tier], tier: a.tier,
  };
}

export async function realAdmin(req: Request) {
  const r = await resolveSessionUser(req, { ignoreViewAs: true });
  if (!r.ok) return r;
  if (!canViewAs(r.row)) return { ok: false as const, status: 403, error: VIEW_AS_ADMINS_ONLY };
  return r;
}

/** Everyone an admin can view as, by name. */
export async function viewAsPeople(a: { supabase: SupabaseClient; row: Row }): Promise<{ users: ReturnType<typeof describe>[] } | { error: string }> {
  const q = await a.supabase.from("app_users").select("*");
  if (q.error) return { error: q.error.message };
  return { users: (q.data as Row[])
    .filter((r) => r.is_service_account !== true && String(r.id) !== String(a.row.id) && str(r.email))
    .map(describe)
    .sort((x, y) => x.name.localeCompare(y.name)) };
}

export async function logViewAs(
  a: { row: Row; email: string; supabase: SupabaseClient }, method: string, env: string, body: Record<string, unknown>,
  changes: { key: string; field: string; before: unknown; after: unknown }[], now: number,
  from: { source: string; endpoint: string },
) {
  // A direct insert (not recordWrite: there is no MatchDay write to read back, and the shared store
  // drops insert errors). An error is thrown so the caller refuses rather than run an unlogged View as.
  const w = await a.supabase.from("change_log").insert({
    save_id: randomUUID(), created_at: new Date(now).toISOString(), actor_name: nameOf(a.row), actor_email: a.email,
    source: from.source, env, match_id: null, match_name: null, method, endpoint: from.endpoint,
    request_body: body, outcome: "landed", server_said: null, changes,
  });
  if (w.error) throw new Error(w.error.message);
}
