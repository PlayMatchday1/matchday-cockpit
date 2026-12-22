// THE SERVER SIDE OF capabilities.ts — resolve the session, then ask the SAME `can()` the panel asks.
//
// This replaces authenticateAdmin on every route that is not the User access screen. The difference
// is the whole point of the change: authenticateAdmin refused a non-admin BEFORE it looked at any
// flag, so a ticked box could never grant anything. Here the capability decides, and is_admin is
// just another way to hold a page.
//
// WHAT IT STILL RETURNS: the service-role client, because these routes write tables that RLS locks.
// The gate in front of it is what changed, not the client behind it.

import { type SupabaseClient } from "@supabase/supabase-js";
import { resolveSessionUser, type AppUserRow } from "./adminAuth";
import { can, denial, type Capability } from "./capabilities";
import { confinedCity, assertConfinedRoute } from "./cityConfinement";
import { isOpsAdmin, isOpsLead } from "./opsLead";

export type CapAuthResult =
  | {
      ok: true; supabase: SupabaseClient; appUserId: string; email: string; row: AppUserRow;
      isAdmin: boolean;
      /** An admin or an Ops lead (opsLead.ts). WHAT AN OPS ROUTE ASKS for "admins only"; isAdmin is is_admin alone. */
      isOpsAdmin: boolean;
      // null = unconfined. Non-null means the route MUST verify the resource's city before acting.
      confinedCity: string | null;
      // The write grants, derived from the same predicate the panels use.
      canEditMatches: boolean; canManagePlayers: boolean; canManagePromos: boolean;
      canEditCredits: boolean; canSendMessages: boolean;
    }
  | { ok: false; status: number; error: string };

/** authenticateCapability, and an Ops lead (opsLead.ts) passes whatever `cap` is. FOR AN OPS PAGE'S CONTROL THAT
 *  ASKS A BOX OUTSIDE OPS: the Fields page's venue billing asks Finance (Ryan, 2026-12-22). An Ops lead is never
 *  city-confined, so the route allowlist below does not come into it. */
export function authenticateCapabilityOrOpsLead(req: Request, cap: Capability): Promise<CapAuthResult> {
  return authenticateCapability(req, cap, true);
}

export async function authenticateCapability(req: Request, cap: Capability, orOpsLead = false): Promise<CapAuthResult> {
  const r = await resolveSessionUser(req);
  if (!r.ok) return r;
  if (!can(r.row, cap, r.email) && !(orOpsLead && isOpsLead(r.row))) {
    return { ok: false, status: 403, error: denial(r.row, cap, r.email) ?? "Not permitted." };
  }
  // THE SAME ALLOWLIST. "matchops" and "chats" gate seventeen routes outside the six pages —
  // /community/*, /manager-pay/* (the ledger this account must never touch), /partner-dashboards/*,
  // /veo/codes/*, /inventory/*, /match-promotion. The capability opens them; this closes them.
  const route = assertConfinedRoute(r.row, req.url);
  if (!route.ok) return route;
  return {
    ok: true,
    supabase: r.supabase,
    appUserId: r.row.id as string,
    email: r.email,
    row: r.row,
    // THE CITY SCOPE, carried on the WRITE gate too. Every route that acts on a match id must be
    // able to re-check the city before acting, whichever gate admitted it — a boundary that holds
    // on reads and not on writes is not a boundary.
    confinedCity: confinedCity(r.row),
    isAdmin: r.row.is_admin === true,
    isOpsAdmin: isOpsAdmin(r.row),
    canEditMatches: can(r.row, "editMatches", r.email),
    canManagePlayers: can(r.row, "managePlayers", r.email),
    canManagePromos: can(r.row, "managePromos", r.email),
    canEditCredits: can(r.row, "editCredits", r.email),
    canSendMessages: can(r.row, "sendMessages", r.email),
  };
}
