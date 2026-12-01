/* GET /api/membership/ended — memberships whose Stripe end date has passed (lib/endedGuard), for pages that
 * read the mirror in the browser (Members by City). mdapi_subscription_stripe_end is service-role only
 * (0261), so the browser cannot read it; this returns only membership ids and their end. No name, email,
 * phone or amount. Gated on the membership capability, like /api/membership/past-due. Read-only. */
import { authenticateCapability } from "@/lib/capabilityAuth";
import { makeServerClient } from "@/lib/supabaseServer";
import { loadPastEnds } from "@/lib/endedGuard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const auth = await authenticateCapability(req, "membership");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  try {
    const ends = await loadPastEnds(makeServerClient());
    const items = [...ends.entries()].map(([membershipId, endedAt]) => ({ membershipId, endedAt }));
    return Response.json({ items }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
