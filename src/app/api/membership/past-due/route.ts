/* GET /api/membership/past-due — Stripe's failed renewals, for pages that read the mirror in the browser
 * (Members by City). stripe_member_unpaid_invoices is service-role only (0262), so the browser cannot read
 * it; this returns only what the rule needs per membership id (lib/pastDue): no name, email, phone or
 * amount. Gated on the membership capability, like /api/membership/members. Read-only. */
import { authenticateCapability } from "@/lib/capabilityAuth";
import { makeServerClient } from "@/lib/supabaseServer";
import { loadPastDue } from "@/lib/pastDueData";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const auth = await authenticateCapability(req, "membership");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  try {
    const { map, syncedAt } = await loadPastDue(makeServerClient());
    const items = [...map.entries()].map(([membershipId, p]) => ({ membershipId, state: p.state, stripeStatus: p.stripeStatus }));
    return Response.json({ syncedAt, items }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
