// Promo Codes — DETAIL (Phase 18b). Read-only, PRODUCTION, gated on MANAGE_PROMOS. This is the
// promo itself; REDEEMED comes from our copy (lib/promoRedemptions), not MatchDay's usageCount. Called once when a row is opened. Also serves the
// "all-digits search = look up by ID" path (GET /admin/promocodes/{id}).
import { authenticateMatchOpsRead } from "@/lib/matchOpsAuth"; // Part D round 2 — a Match Ops READ (was is_admin + MANAGE PROMOS)
import { getMatchdayApiClient, MatchdayApiError } from "@/lib/matchdayApi";
import { toPromoUsers, type PromoRow } from "@/lib/promoModel";
import { createClient } from "@supabase/supabase-js";
import { statsFor, type RedemptionStats } from "@/lib/promoRedemptions";
import { cityFieldIds, onlyOnFields, ownFieldsOnly, promoInCity, promoScopeIds, PROMO_OWN_FIELDS } from "@/lib/promoCityScope";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

type Detail = PromoRow & { usageCount?: number };

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });

  const { id } = await ctx.params;
  if (!/^\d+$/.test(id)) return Response.json({ error: "numeric id required" }, { status: 400 });

  try {
    const client = getMatchdayApiClient();
    const r = await client.get<Detail>(`/admin/promocodes/${id}`);
    const d = (r && typeof r === "object" && "data" in r ? (r as { data: Detail }).data : r) ?? null;
    if (!d || typeof d !== "object") return Response.json({ error: "not found" }, { status: 404 });
    // MATCHDAY'S usageCount IS DROPPED (Ryan, 2026-10-04): it matched no set of bookings. REDEEMED
    // is our copy's standing bookings on played matches — lib/promoRedemptions, the one rule. A failed
    // read is reported as such, never as 0.
    // THE LINKED PLAYERS ARE TRIMMED (2026-12-05): userPromocodes carries each player's whole record
    // (address, location, credit). Only id, name, email and phone go to the browser (toPromoUsers).
    /* A CITY-CONFINED CALLER (a city manager, 2026-12-10): a field- or match-limited code outside its
     * city is refused, and the players linked to a SPECIFIC_USERS code (names, emails, phones, from
     * any city) are not sent, only how many there are. promoCityScope.ts. */
    if (auth.confined && ownFieldsOnly(auth.confinedCity)
        && !(d.targetMatchType === "SPECIFIC_FIELDS" && onlyOnFields(promoScopeIds(d as unknown as Record<string, unknown>).fieldIds, await cityFieldIds(client, auth.confinedCity)))) {
      return Response.json({ error: PROMO_OWN_FIELDS }, { status: 403 });
    }
    if (auth.confined && !ownFieldsOnly(auth.confinedCity)) {
      const sbUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim(), sbKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
      if (!auth.confinedCity || !sbUrl || !sbKey
          || !(await promoInCity(createClient(sbUrl, sbKey, { auth: { persistSession: false } }), d as unknown as Record<string, unknown>, auth.confinedCity))) {
        return Response.json({ error: "That code is limited to fields or matches outside your city." }, { status: 403 });
      }
    }
    const { usageCount: _drop, userPromocodes, ...rest } = d as Detail & { userPromocodes?: unknown }; void _drop;
    const linked = toPromoUsers(userPromocodes);
    const promo = auth.confined ? { ...rest, users: [], usersHidden: linked.length } : { ...rest, users: linked };
    let redeemed: RedemptionStats | null = null, redeemedError: string | null = null;
    try {
      const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim(), key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
      if (!url || !key) throw new Error("Supabase env not configured");
      redeemed = (await statsFor(createClient(url, key, { auth: { persistSession: false } }), [Number(id)])).get(Number(id)) ?? null;
    } catch (e) { redeemedError = e instanceof Error ? e.message : String(e); }
    return Response.json({ promo, redeemed, redeemedError, nowIso: new Date().toISOString() });
  } catch (e) {
    if (e instanceof MatchdayApiError && e.status === 404) return Response.json({ error: "not found" }, { status: 404 });
    const msg = e instanceof MatchdayApiError ? `promo detail HTTP ${e.status}` : e instanceof Error ? e.message : String(e);
    return Response.json({ error: msg }, { status: 502 });
  }
}
