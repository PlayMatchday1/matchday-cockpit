// GET /api/home/us-counts: Home's Monthly players and Active fields, US only (lib/homeUsCounts). Counts, never names.
import { authenticateCapability } from "@/lib/capabilityAuth";
import { fetchActiveFields, fetchMonthlyPlayers } from "@/lib/homeUsCounts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(req: Request) {
  const auth = await authenticateCapability(req, "home");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const [monthlyPlayers, activeFields] = await Promise.all([fetchMonthlyPlayers(auth.supabase), fetchActiveFields(auth.supabase)]);
  return Response.json({ monthlyPlayers, activeFields }, { headers: { "Cache-Control": "no-store" } });
}
