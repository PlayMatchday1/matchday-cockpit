// Staff app: TODAY. One call returns the day's matches for the cities this account may see, each
// with its check-in summary, so the list never makes a request per row.
//
// LIVE, ALL OF IT. The matches are the MatchDay admin list for the wall-clock day, the same call the
// Gameday Ops board makes. The summaries read each open match's roster live. The only Supabase
// reads are Clubhouse-owned: check-in marks, and the field capacity join the board also uses.
//
// THE SCOPE IS APPLIED HERE, BEFORE ANYTHING IS DERIVED. The API has no city parameter, so other
// cities' rows arrive in this handler; they are dropped before a summary is computed or a byte is
// serialised. Nothing in the response counts a row the caller cannot see.

import { authenticateApp, readRefusal } from "@/lib/appAuth";
import { cityAllowed, CHECKIN_OPENS_MINUTES, LATE_AFTER_MINUTES } from "@/lib/appModel";
import { fetchDayLive, isEnv, summariesLive, todayRow } from "@/lib/appLive";
import { fetchVenueMaxPlayers, trimMatch, withVenueMaxPlayers } from "@/lib/gamedayApiShape";
import { StageConfigError, StageHostGuardError, type MatchdayEnv } from "@/lib/matchdayStageApi";
import { reviewMasked } from "@/lib/reviewAccount";
import { revalidateTag, unstable_cache } from "next/cache";
import { TODAY_MAX_AGE_MS, TODAY_TTL_S, todayScopeTag, todayTag } from "@/lib/appTodayCache";
import { readAppRows } from "@/lib/appPillLive";
import { appCard, waitlistCountMissing } from "@/lib/appPill";
import { sheetManagers } from "@/lib/appSheet";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;
/** The player list's city lists in flight at once: the same six the check-in roster reads use. */
const APP_LISTS_IN_FLIGHT = 6;

async function getRoute(req: Request, ctx: { params: Promise<{ env: string }> }) {
  const auth = await authenticateApp(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const refused = readRefusal(auth);
  if (refused) return Response.json({ error: refused.error }, { status: refused.status });
  const { env } = await ctx.params;
  if (!isEnv(env)) return Response.json({ error: `unknown environment ${JSON.stringify(env)}` }, { status: 400 });
  const date = new URL(req.url).searchParams.get("date");
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return Response.json({ error: "date=YYYY-MM-DD required" }, { status: 400 });

  /* CACHED 15 SECONDS PER CITY SCOPE AND DAY (Ryan, 2026-11-02; src/lib/appTodayCache.ts). The key is
   * exactly what cityAllowed reads, so an answer never crosses scopes; reviewMasked still masks per
   * request. A staff app write to a match expires every day's copy, and an answer older than 20 s is
   * read again before it is served (the cache alone would serve a stale copy however old). */
  const scope = auth.confined ? `c:${auth.scopeCity ?? ""}` : "all";
  const authed = auth, envName = env;
  try {
    const read = () => unstable_cache(() => liveDay(), ["app-today-v2", env, date, scope], { revalidate: TODAY_TTL_S, tags: [todayTag(env), todayScopeTag(env, date, scope)] })();
    let body = await read();
    if (Date.now() - Date.parse(body.fetchedAt) > TODAY_MAX_AGE_MS) {
      revalidateTag(todayScopeTag(env, date, scope), { expire: 0 });
      body = await read();
    }
    return Response.json(body);
  } catch (e) {
    if (e instanceof StageHostGuardError || e instanceof StageConfigError) return Response.json({ error: e.message }, { status: 500 });
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }

  async function liveDay() {
    // The checks above hold here; TypeScript does not carry them into this function.
    const auth = authed as Extract<typeof authed, { ok: true }>;
    const env = envName as MatchdayEnv;
    const raw = await fetchDayLive(env, date!);
    const scoped = raw.map(trimMatch).filter((m) => cityAllowed(auth, auth.scopeCityName, m.field.city.name));
    const now = Date.now();
    /* WHAT PLAYERS SEE (the app pill and the waitlist tag on a Still to come card; src/lib/appPill.ts). The
     * player list's own rows for the day, read as the board reads them: once for the day, after the scope, never
     * per match (src/lib/appPillLive.ts). STARTED HERE AND AWAITED BELOW, so it runs beside the field capacity and
     * check-in reads this answer already waits for, not after them, with the cities' lists asked for together. It never throws: a failed read is `appError`
     * and the cards simply carry no pill. Only matches that survived the scope are asked for or given a row. */
    const wanted = scoped.filter((m) => !m.isCancelled && Date.parse(m.startDateUtc) > now).map((m) => ({ id: m.id, cityId: m.field?.city?.id ?? null }));
    const appRead = readAppRows(env, date!, wanted, { sideBySide: APP_LISTS_IN_FLIGHT });
    const decorated = withVenueMaxPlayers(scoped, await fetchVenueMaxPlayers(auth.supabase));
    const summaries = await summariesLive(env, auth.supabase, decorated, now);
    const app = await appRead;
    const want = new Set(wanted.map((w) => w.id));
    const appRowOf = (id: number) => (want.has(id) ? app.rows.get(id) ?? null : null);
    // The untrimmed rows, by id, for the cover photo and manager avatar trimMatch leaves out. Only
    // rows that survived the scope above are ever looked up here.
    const rawById = new Map(raw.map((r) => [Number(r.id), r]));
    const matches = decorated
      .slice()
      .sort((a, b) => Date.parse(a.startDateUtc) - Date.parse(b.startDateUtc))
      .map((m) => {
        const raw0 = rawById.get(m.id);
        // The match sheet's manager rows (src/lib/appSheet.ts), from the list row already in hand: no request.
        const row = { ...todayRow(m, raw0, summaries.get(m.id) ?? null, now), ...(raw0 ? { managers: sheetManagers(raw0) } : {}) };
        const ar = appRowOf(m.id);
        // The words, not the numbers: the board's own functions decide them here. No row, no key.
        return ar ? { ...row, app: appCard(ar) } : row;
      });
    return {
      date, env, fetchedAt: new Date(now).toISOString(),
      scope: { confined: auth.confined, city: auth.scopeCity, cityName: auth.scopeCityName },
      checkinOpensMinutes: CHECKIN_OPENS_MINUTES, lateAfterMinutes: LATE_AFTER_MINUTES,
      checkinAvailable: env === "production",
      /* `appError`: the player list could not be read, so no card has a pill or a tag. `waitlistMissing`: cards
       * whose row came back with no waitlist count (never drawn as a zero). An older app ignores all three. */
      appError: app.error, appRequests: app.requests,
      waitlistMissing: waitlistCountMissing(wanted.map((w) => app.rows.get(w.id))),
      matches,
    };
  }
}

export const GET = reviewMasked(getRoute);
