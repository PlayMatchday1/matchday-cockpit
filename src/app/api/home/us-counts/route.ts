// GET /api/home/us-counts: Home's four figures (lib/homeUsCounts). Totals, never names.
import { authenticateCapability } from "@/lib/capabilityAuth";
import { fetchActiveFields, fetchActiveMembers, fetchMonthlyPlayers, fetchRevenueGross } from "@/lib/homeUsCounts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(req: Request) {
  const auth = await authenticateCapability(req, "home");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const [monthlyPlayers, activeFields, revenueGross, activeMembers] = await Promise.all([fetchMonthlyPlayers(auth.supabase), fetchActiveFields(auth.supabase), fetchRevenueGross(auth.supabase), fetchActiveMembers(auth.supabase)]);
  return Response.json({ monthlyPlayers, activeFields, revenueGross, activeMembers }, { headers: { "Cache-Control": "no-store" } });
}
