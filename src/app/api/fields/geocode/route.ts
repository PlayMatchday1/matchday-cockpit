// GET /api/fields/geocode?q=<address>: up to five address results for the field form's Address
// search on /match-ops/fields. Match Ops read permission. Never MatchDay.
//
// SIBLING OF /api/growth/locations/geocode, which stays as it is (Growth permission, zip lookup).
// Same provider: OpenStreetMap's Nominatim, no key, US only. Its usage policy allows at most one
// request a second, an identifying User-Agent and no search-as-you-type. So: the form calls this
// only on Enter or the Search button, this makes exactly ONE Nominatim request per call, spaces calls
// a second apart per server instance, and never retries. Results are shaped by src/lib/fieldAddress.

import { authenticateMatchOpsRead } from "@/lib/matchOpsAuth";
import { toFieldHit, type FieldGeocodeHit, type OsmAddress } from "@/lib/fieldAddress";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NOMINATIM = "https://nominatim.openstreetmap.org/search";
const UA = "MatchDay-Clubhouse/1.0 (internal ops tool; playmatchday.com)";
let lastCallMs = 0;

export async function GET(req: Request) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const q = (new URL(req.url).searchParams.get("q") ?? "").trim().slice(0, 200);
  if (q.length < 3) return Response.json({ error: "Type at least 3 characters of the address." }, { status: 400 });

  const wait = lastCallMs + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCallMs = Date.now();
  const url = new URL(NOMINATIM);
  url.searchParams.set("q", q);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("addressdetails", "1");
  url.searchParams.set("countrycodes", "us");
  url.searchParams.set("limit", "5");
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "en-US" }, signal: AbortSignal.timeout(8000), cache: "no-store" });
    if (!res.ok) return Response.json({ error: `The address search answered HTTP ${res.status}. Try again in a moment, or type the fields by hand.` }, { status: 502 });
    const rows = (await res.json()) as { display_name?: string; lat?: string; lon?: string; address?: OsmAddress }[];
    const hits: FieldGeocodeHit[] = rows.flatMap((r) => { const h = toFieldHit(r); return h ? [h] : []; }).slice(0, 5);
    return Response.json({ hits });
  } catch (e) {
    return Response.json({ error: `The address search did not answer (${e instanceof Error ? e.message : String(e)}). Type the fields by hand.` }, { status: 502 });
  }
}
