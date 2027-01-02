// GET /api/matchops/cancel-history?from=YYYY-MM-DD&to=YYYY-MM-DD[&city=Dallas]: what ran and what was cancelled, per slot,
// with spot counts and no person. For Match Promotion's n of 4 chips and Slate Review's Cancel patterns. Our copy only.
// A one-city account gets its own city whatever it asks for; naming another city is refused.
import { authenticateMatchOpsRead } from "@/lib/matchOpsAuth";
import { assertScope, CONFINED_ERROR } from "@/lib/cityConfinement";
import { packHistory } from "@/lib/cancelHistory";
import { cityToAbbr } from "@/lib/cityMap";
import { fetchJoinedMatchPlayers } from "@/lib/mdapiMatchesRead";
import { makeServerClient } from "@/lib/supabaseServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const YMD = /^\d{4}-\d{2}-\d{2}$/, MAX_DAYS = 130;

export async function GET(req: Request) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const q = new URL(req.url).searchParams, from = q.get("from") ?? "", to = q.get("to") ?? "", named = q.get("city");
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
  if (!YMD.test(from) || !YMD.test(to) || !(days >= 0 && days <= MAX_DAYS)) return Response.json({ error: `from and to must be dates at most ${MAX_DAYS} days apart` }, { status: 400 });
  const asked = named ? cityToAbbr(named) ?? named : null;
  const confined = auth.confined;
  if (confined && !auth.confinedCity) return Response.json({ error: CONFINED_ERROR }, { status: 403 });
  const scope = assertScope(auth.confinedCity ?? null, asked, confined);
  if (!scope.ok) return Response.json({ error: scope.error }, { status: scope.status });
  try {
    const sb = makeServerClient();
    const [data, al] = await Promise.all([
      fetchJoinedMatchPlayers(sb, { fromDate: from, toDate: to, cityIdentifier: (confined ? auth.confinedCity : asked) ?? undefined }),
      sb.from("fin_venue_aliases").select("alias, canonical_venue"),
    ]);
    if (al.error) throw new Error(al.error.message);
    const aliases = (al.data ?? []).map((a) => [String(a.alias ?? "").trim(), String(a.canonical_venue ?? "").trim()]).filter(([a, c]) => a && c);
    return Response.json({ slots: packHistory(data), aliases }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[matchops/cancel-history]", e);
    return Response.json({ error: "Cancel history did not load." }, { status: 500 });
  }
}
