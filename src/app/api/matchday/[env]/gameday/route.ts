// Gameday Ops — the LIVE day board read (Phase 15). Reads matches straight from the
// MatchDay API for one wall-clock day, never the synced Supabase mirror: a stale
// board on a match night is worse than none. Env is in the PATH and passed to the
// guarded client per call (production reads are allowed; the host allowlist still
// applies). GET only — edits go through the existing /matches/{id} PUT.
//
// The API has no city filter worth using here (we need every city for the chips and
// their counts) and no other date filter: the working params are fromDate/toDate
// (YYYY-MM-DD, bounding the WALL-CLOCK date — exactly the operator's "day"),
// sortColumn/sortDirection, page/limit. We over-fetch nothing and page to the end.

import { pathEnv, LOCAL_CONFINED_REFUSAL, type PathEnv } from "@/lib/localMode";
import { authenticateMatchOpsRead } from "@/lib/matchOpsAuth";
import { cityNameFor } from "@/lib/cityScope";
import { apiGet, StageHostGuardError, StageConfigError, type MatchdayEnv } from "@/lib/matchdayStageApi";
// The row shape is SHARED with /api/city/gameday — same board, same rows. See gamedayApiShape.
import { fetchVenueMaxPlayers, trimMatch, withVenueMaxPlayers, type Raw } from "@/lib/gamedayApiShape";
import { readAppRows } from "@/lib/appPillLive";
import { withSpots } from "@/lib/gamedaySpots";
import { loadDiscountPrices } from "@/lib/matchDiscountServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

// "local" only while local mode is on (src/lib/localMode.ts pathEnv); staging/production unchanged.
const isEnv = (x: string): x is PathEnv => pathEnv(x) !== null;
const PAGE_LIMIT = 100;

export async function GET(req: Request, ctx: { params: Promise<{ env: string }> }) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { env } = await ctx.params;
  if (!isEnv(env)) return Response.json({ error: `unknown environment ${JSON.stringify(env)}` }, { status: 400 });
  const date = new URL(req.url).searchParams.get("date");
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return Response.json({ error: "date=YYYY-MM-DD required" }, { status: 400 });

  try {
    const out: Raw[] = [];
    for (let page = 1; page <= 20; page++) { // 20*100 = 2000 hard ceiling; a single day is never near it
      const res = await apiGet<{ data?: Raw[]; totalItems?: number }>(env, `/admin/matches`, {
        fromDate: date, toDate: date, page, limit: PAGE_LIMIT, sortColumn: "startDate", sortDirection: "asc",
      });
      const rows = Array.isArray(res) ? (res as Raw[]) : (res.data ?? []);
      out.push(...rows);
      const total = Array.isArray(res) ? rows.length : (res.totalItems ?? rows.length);
      if (rows.length < PAGE_LIMIT || out.length >= total) break;
    }
    /* ── POST-FETCH BY NECESSITY, AND WHAT COMPENSATES ──────────────────────────────────────────
     * THE RULE EVERYWHERE ELSE is: push the scope into the query, never discard rows afterwards,
     * because a fetch-then-filter leaks through counts and pagination totals. THIS ROUTE CANNOT
     * OBEY IT. It has no SQL — it pages the MatchDay ADMIN API, and that API exposes no city
     * parameter (see the header comment). There is no .eq() to reach for.
     *
     * SO THE REASON FOR THE RULE IS ANSWERED TWO OTHER WAYS:
     *
     *   1. NO COUNT IS EVER TAKEN FROM THE RESPONSE. The filter runs here, on the server, before
     *      serialization, and `matches` is the only array this endpoint returns. Anything the page
     *      shows as "N matches" counts THIS array — the filtered one. The upstream totalItems is
     *      used solely to decide when to stop paging and never reaches the client.
     *   2. FILTERING A LIST IS NOT AUTHORISATION. A match id can be typed, bookmarked or guessed,
     *      so every route that ACTS on one re-checks the city server-side before acting —
     *      assertMatchInScope, on the read gate AND the write gate. Shortening a menu is not a
     *      permission; that check is.
     *
     * The row's city NAME is what survives trimMatch, so the identifier is resolved to a name once
     * via cityScope — the same list that maps WAW to "Warsaw" for Reviews. */
    let matches = out.map(trimMatch);
    if (auth.confinedCity) {
      const want = cityNameFor(auth.confinedCity);
      matches = matches.filter((m) => (m.field?.city?.name ?? null) === want);
    }
    /* THE FIELD'S OWN CAPACITY, ATTACHED LAST. After the confinement filter above, deliberately:
     * this read decorates the matches that survived the scope and can never add one back. */
    /* LOCAL MODE: both decorations read production Supabase keyed by field and match ids, and the seed's ids
     * collide with real ones. Skipped, and the spot tiles say why (spotsError), rather than showing real numbers
     * against fake matches. Confined accounts never use local mode. */
    if (env === "local") {
      if (auth.confinedCity) return Response.json({ error: LOCAL_CONFINED_REFUSAL }, { status: 403 });
      return Response.json({ date, env, matches, spotsError: "Spot breakdown and field capacity read production Supabase; off in local mode." });
    }
    const decorated = withVenueMaxPlayers(matches, await fetchVenueMaxPlayers(auth.supabase));
    /* WHO HOLDS EACH SPOT (paid / member / promo), from the rosters these same list rows carry —
     * counts only; the roster is not sent. Also after the scope. See src/lib/gamedaySpots.ts. */
    const { matches: withCounts, spotsError } = await withSpots(auth.supabase, decorated, out, (ids) => loadDiscountPrices(ids, env));
    /* WHAT PLAYERS SEE (the APP pill): the player list's own rows for the matches still to come among the ones this
     * answer already holds, read once for the day after the scope, never per row (src/lib/appPillLive.ts). */
    const nowMs = Date.now();
    const wanted = withCounts.filter((m) => !m.isCancelled && Date.parse(m.startDateUtc) > nowMs).map((m) => ({ id: m.id, cityId: m.field?.city?.id ?? null }));
    const app = await readAppRows(env, date, wanted);
    const want = new Set(wanted.map((w) => w.id));
    const withApp = withCounts.map((m) => (want.has(m.id) && app.rows.has(m.id) ? { ...m, app: app.rows.get(m.id) } : m));
    return Response.json({ date, env, matches: withApp, spotsError, appError: app.error, appRequests: app.requests });
  } catch (e) {
    if (e instanceof StageHostGuardError) return Response.json({ error: e.message }, { status: 500 });
    if (e instanceof StageConfigError) return Response.json({ error: e.message }, { status: 500 });
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
