/* GET /api/finance/cancel-charges?from=YYYY-MM-DD&to=YYYY-MM-DD
 *   ->  { charges: { [matchId]: CancelChargeInfo }, overridesAvailable, count }
 *
 * Which cancelled matches a field charges for (Ryan, 2026-12-07). The Finance loader
 * (useFinanceData) calls this beside its two mdapi_matches reads, over the same wall-clock window
 * and the same filters (cancelled, not deleted). It answers, per cancelled match, why it was
 * cancelled (scheduleCancelReasons: the saved reason first, then the worked-out one, the same rule
 * the Master Schedule tile and Health use) and whether a one-off says what the field did
 * (fin_match_charge_overrides, 0280). The rule itself lives in src/lib/cancelCharge.ts. It is a
 * server route because the browser cannot read match_cancel_reasons or change_log.
 *
 * ANY SIGNED-IN CLUBHOUSE USER, because the loader runs on pages non-admins open (Slate Review,
 * Manager Pay). A CONFINED account gets an empty answer: Finance is outside its boundary and this
 * read is not scoped to a city, so nothing crosses and its loader still completes.
 *
 * LOUD ON THE REASONS, QUIET ON A MISSING 0280. If the reasons cannot be read this returns 502 and
 * the Finance load fails: a cost page that quietly charged every cancel, or none, would be a wrong
 * number with nothing on the page saying so. A database that has not run 0280 yet is different: the
 * rule still works, there are simply no one-offs, and `overridesAvailable: false` disables the toggle.
 *
 * The write is POST /api/admin/finance/cancel-charge. */

import { resolveSessionUser } from "@/lib/adminAuth";
import { isConfined } from "@/lib/cityConfinement";
import { CANCELLED_COLS, reasonsFor, toCancelled, type Cancelled } from "@/lib/cancelChargeServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 140; // a quarter plus the loader's 14 days either side

export async function GET(req: Request) {
  const auth = await resolveSessionUser(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  if (isConfined(auth.row)) return Response.json({ charges: {}, overridesAvailable: false, count: 0 }, { headers: { "Cache-Control": "no-store" } });
  const url = new URL(req.url);
  const from = url.searchParams.get("from") ?? "", to = url.searchParams.get("to") ?? "";
  if (!ISO.test(from) || !ISO.test(to) || to < from) return Response.json({ error: "from and to are required as YYYY-MM-DD" }, { status: 400 });
  const span = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
  if (span > MAX_DAYS) return Response.json({ error: `Range is ${span + 1} days; the most this will load is ${MAX_DAYS + 1}.` }, { status: 400 });
  try {
    const sb = auth.supabase;
    const cancelled: Cancelled[] = [];
    for (let at = 0; ; at += 1000) {
      // The same window and filters as useFinanceData's cancelled read. start_date is wall clock
      // stamped Z, so these bounds are calendar days on the pitch, not instants.
      const { data, error } = await sb.from("mdapi_matches").select(CANCELLED_COLS)
        .eq("is_cancelled", true).is("deleted_at", null)
        .gte("start_date", `${from}T00:00:00Z`).lte("start_date", `${to}T23:59:59Z`)
        .order("api_id").range(at, at + 999);
      if (error) throw new Error(`mdapi_matches: ${error.message}`);
      for (const r of data ?? []) cancelled.push(toCancelled(r as Record<string, unknown>));
      if ((data ?? []).length < 1000) break;
    }
    const out = await reasonsFor(sb, cancelled);
    return Response.json({ ...out, count: cancelled.length }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}

