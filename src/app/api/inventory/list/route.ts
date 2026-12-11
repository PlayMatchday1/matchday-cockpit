/* INVENTORY LIST (2026-12-10): the submissions the Inventory page shows, read on the server.
 *
 * The page used to read inventory_submissions from the browser, where the only policy is "any
 * signed-in user reads every row". A city-confined account (a city manager included, Ryan
 * 2026-12-10) now gets only the rows whose city resolves to the session's city; everyone else gets
 * every row, as before. Same gate as the page's edit routes: Match Ops. */

import { authenticateCapability } from "@/lib/capabilityAuth";
import { cityToAbbr } from "@/lib/cityMap";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const COLS = "id, submitted_at, name, city, white, green, orange, blue, black, red, balls, needs";

export async function GET(req: Request) {
  const auth = await authenticateCapability(req, "matchops");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const confined = !!auth.row.city_identifier && String(auth.row.city_identifier).trim() !== "";
  if (confined && !auth.confinedCity) return Response.json({ error: "Your account's city is not one the Clubhouse recognises." }, { status: 403 });
  const { data, error } = await auth.supabase.from("inventory_submissions").select(COLS).order("submitted_at", { ascending: false }).limit(5000);
  if (error) return Response.json({ error: `Could not read inventory: ${error.message}` }, { status: 500 });
  const rows = (data ?? []) as { city: string }[];
  return Response.json({ rows: confined ? rows.filter((r) => cityToAbbr(r.city) === auth.confinedCity) : rows });
}
