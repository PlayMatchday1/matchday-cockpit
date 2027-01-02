// Player Lookup — live Stripe payments (Phase 18). READ ONLY, NEVER cached. A separate
// endpoint from the profile so it is an independent live call per profile view and can
// fail on its own without blanking the rest of the page. MATCH OPS READ-gated as of Part D
// round 2 — support answers "why was I charged twice", and cannot do that blind; reuses
// STRIPE_SECRET_KEY server-side via stripePayments — the key is never in the response,
// never logged, never in an error string.

import { paymentsStripeAccount } from "@/lib/membershipRouteCommon";
import { OTHER_ACCOUNT, PAYMENTS_NOT_CHECKABLE, isUsAccount } from "@/lib/cityAccount";
import { authenticateMatchOpsRead } from "@/lib/matchOpsAuth"; // Part D round 2 — a Match Ops READ (was is_admin)
import { fetchPlayerPayments, StripeConfigError, StripeUnreachableError } from "@/lib/stripePayments";
import { apiGet } from "@/lib/matchdayStageApi";
import { makeServerClient } from "@/lib/supabaseServer";
import { hasPlayedInCity } from "@/lib/playerCityScope";
import { playerCityAllowed, CONFINED_CITY_ERROR } from "@/lib/cityConfinement";
import { cityNameFor } from "@/lib/cityScope";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const isEnv = (x: string): boolean => x === "staging" || x === "production";

export async function GET(req: Request, ctx: { params: Promise<{ env: string }> }) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { env } = await ctx.params;
  if (!isEnv(env)) return Response.json({ error: `unknown environment ${JSON.stringify(env)}` }, { status: 400 });

  const url = new URL(req.url);
  const email = url.searchParams.get("email");
  const userId = url.searchParams.get("id"); // the MatchDay player id, for the metadata.userId route
  if (!email && !userId) return Response.json({ error: "email or id required" }, { status: 400 });

  /* THE CITY BOUNDARY (2026-12-10). This answered any player's Stripe payments by id or email, for
   * a city-confined account too (Warsaw, and now every city manager). A confined account must name
   * the player by id, and the player must be in its city by the same union the profile uses (home
   * city, or a match played there). An email alone cannot be placed in a city, so it is refused. */
  if (auth.confined) {
    if (!auth.confinedCity || !userId || !/^\d+$/.test(userId)) return Response.json({ error: CONFINED_CITY_ERROR }, { status: 403 });
    try {
      const p = await apiGet<Record<string, unknown>>(env as "staging" | "production", `/admin/players/${userId}`);
      const played = env === "production" ? await hasPlayedInCity(makeServerClient(), cityNameFor(auth.confinedCity) ?? "", Number(userId)) : false;
      if (!playerCityAllowed(auth.confinedCity, p, played)) return Response.json({ error: CONFINED_CITY_ERROR }, { status: 403 });
    } catch {
      return Response.json({ error: CONFINED_CITY_ERROR }, { status: 403 });
    }
  }

  /* US STRIPE IS NEVER ASKED ABOUT A PLAYER ON ANOTHER ACCOUNT (Ryan, 2027-01-01). It would answer "no
   * customer", which reads as "never paid". The player is found by id, or by email when that is all we got. */
  try {
    if (!isUsAccount(await paymentsStripeAccount(makeServerClient(), env as "staging" | "production", userId, email))) {
      return Response.json({ ok: false, kind: OTHER_ACCOUNT, error: PAYMENTS_NOT_CHECKABLE, email }, { headers: { "cache-control": "no-store" } });
    }
  } catch (e) {
    console.error(`[payments] account unknown: ${e instanceof Error ? e.message.slice(0, 160) : "unknown"}`);
    return Response.json({ ok: false, error: "Could not read which Stripe account this player's city is on, so payments were not read.", kind: "unreachable" }, { status: 502 });
  }

  try {
    const result = await fetchPlayerPayments(email, userId);
    // no-store on top of dynamic — belt and suspenders against any cache of live money state
    return new Response(JSON.stringify({ ok: true, ...result, email }), {
      status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  } catch (e) {
    if (e instanceof StripeConfigError) {
      console.error("[payments] Stripe key not configured"); // no value, no key
      return Response.json({ ok: false, error: "Stripe is not configured on the server. Payments cannot be read right now.", kind: "config" }, { status: 500 });
    }
    if (e instanceof StripeUnreachableError) {
      console.error(`[payments] Stripe unreachable: ${e.message}`);
      return Response.json({ ok: false, error: `Stripe is unreachable right now: ${e.message}`, kind: "unreachable" }, { status: 502 });
    }
    console.error(`[payments] error: ${e instanceof Error ? e.message.slice(0, 160) : "unknown"}`);
    return Response.json({ ok: false, error: "Could not read payments.", kind: "unreachable" }, { status: 502 });
  }
}
