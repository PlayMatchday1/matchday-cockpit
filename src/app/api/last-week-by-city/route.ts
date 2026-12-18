// LAST WEEK BY CITY, THE READ (Ryan, 2026-12-14): /match-ops/slate-review (Slate Review).
//
// GET ?week=YYYY-MM-DD (a Monday) -> the week's report (lastWeekByCity.ts, the script's numbers) and the
// week's Notes (city_week_notes, 0283). Read only. Our Supabase copies, plus ONE MatchDay read per report
// build: GET /admin/offers/page, for the Free column's offer names and the Notes' offer lines (2026-12-17).
//
// ACCESS: the Match Ops gate, as Slate Review always had. A city manager (a confined account) gets their own
// city's card only, Money by Field included, and only their city's note. The report is built for all cities
// once and cached; the city filter is applied here, after the cache, on the server, so another city's rows
// never reach the browser.
//
// CACHED PER WEEK (unstable_cache, one hour, served stale while it rebuilds). ?fresh=1 drops the week's
// entry first (the page's Rebuild link). Notes are never cached.

import { revalidateTag, unstable_cache } from "next/cache";
import { authenticateMatchOpsRead } from "@/lib/matchOpsAuth";
import { makeServerClient } from "@/lib/supabaseServer";
import { lwScopeOf, notesTableMissing, NOTES_TABLE } from "@/lib/lastWeekByCityAccess";
import { buildLastWeekByCity } from "@/lib/lastWeekByCity";
import { readPage } from "@/lib/offersServer";
import { toOfferLite, type OfferLite } from "@/lib/slateFree";
import { dowOfYmd, type LwNote, type LwReport } from "@/lib/lastWeekByCityView";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const tag = (week: string) => `last-week-by-city:${week}`;

/** The Offers campaigns, one GET /admin/offers/page per report build (cached with the report). A failed read
 *  is not retried; the report says so instead of naming offers. */
async function readOffers(): Promise<{ offers: OfferLite[] | null; offersError: string | null }> {
  try {
    const { campaigns } = await readPage();
    return { offers: campaigns.map(toOfferLite), offersError: null };
  } catch (e) {
    return { offers: null, offersError: e instanceof Error ? e.message : String(e) };
  }
}

const cachedReport = (week: string) => unstable_cache(
  async () => {
    const o = await readOffers();
    const report = await buildLastWeekByCity(makeServerClient(), week, o);
    return { ...report, offersError: o.offersError };
  },
  ["last-week-by-city-v5", week],
  { revalidate: 3600, tags: [tag(week)] },
)();

export async function GET(req: Request) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const url = new URL(req.url);
  const week = (url.searchParams.get("week") ?? "").trim();
  if (!YMD.test(week) || dowOfYmd(week) !== 1) return Response.json({ error: "week must be a Monday, YYYY-MM-DD" }, { status: 400 });
  const scope = lwScopeOf(auth);
  if (scope === undefined) return Response.json({ error: "This account is confined to a city Clubhouse does not recognise." }, { status: 403 });

  if (url.searchParams.get("fresh") === "1") revalidateTag(tag(week), { expire: 0 });
  let report: LwReport;
  try {
    report = await cachedReport(week);
  } catch (e) {
    return Response.json({ error: `The report could not be built: ${e instanceof Error ? e.message : String(e)}` }, { status: 500 });
  }
  if (scope) {
    report = {
      ...report,
      cities: report.cities.filter((c) => c.key === scope),
      money: report.money.filter((m) => m.key === scope),
      log: [], // the console report names every city
    };
  }

  const sb = makeServerClient();
  let q = sb.from(NOTES_TABLE).select("city, week_start, body, updated_by, updated_at").eq("week_start", week);
  if (scope) q = q.eq("city", scope);
  const { data, error } = await q;
  let notesAvailable = true;
  let notes: LwNote[] = [];
  if (error) {
    if (!notesTableMissing(error)) return Response.json({ error: `Notes: ${error.message}` }, { status: 500 });
    notesAvailable = false;
  } else {
    notes = (data ?? []).map((r) => ({ city: String(r.city), weekStart: String(r.week_start).slice(0, 10), body: String(r.body), updatedBy: String(r.updated_by), updatedAt: String(r.updated_at) }));
  }
  return Response.json({ report, notes, notesAvailable, scope });
}
