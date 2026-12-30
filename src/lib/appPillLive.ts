import "server-only";
/* THE PLAYER LIST FOR ONE DAY, read for the Gameday Ops pill (src/lib/appPill.ts).
 *
 * WHY THIS READ EXISTS. The admin match list does not carry `holdSummary`, the state the app's lists draw from.
 * The player list does. So the day's player list is read ONCE PER LOAD OF THE DAY, a list at a time: never one
 * request per row.
 *
 * HOW MANY REQUESTS. One, for every city, when the API account has no home city. `GET /matches` fills in the
 * caller's home city when no cityId is sent (matches.controller.ts getMatches), so if rows the board has are
 * missing from that answer, each city still missing is asked for once by id. So at most one request plus one per
 * city on the day (and a second page past 100 matches). Nothing is read on a day with no match still to come.
 *
 * ONE AT A TIME, NO RETRY, THE FIRST ERROR STOPS IT. A failed read is not a failed board: the rows come back with
 * no pill and `error` says why. */
import { apiGet, type MatchdayEnv } from "@/lib/matchdayStageApi";
import { pickAppRow, type AppRow } from "@/lib/appPill";

const LIMIT = 100, MAX_PAGES = 5;
/** What the routes hand over: a match the board will draw, still to come, with its city's API id. */
export type Wanted = { id: number; cityId: number | null };

async function readList(env: MatchdayEnv, date: string, cityId: number | null, into: Map<number, AppRow>) {
  let seen = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await apiGet<{ data?: unknown[]; totalItems?: number }>(env, `/matches`, {
      fromDate: date, toDate: date, page, limit: LIMIT, ...(cityId != null ? { cityId } : {}),
    });
    const rows = Array.isArray(res) ? (res as unknown[]) : (res.data ?? []);
    for (const raw of rows) { const p = pickAppRow(raw); if (p) into.set(p.id, p.row); }
    const total = Array.isArray(res) ? rows.length : (res.totalItems ?? rows.length);
    // By the answer's own total, not by the page size asked for: an API that caps `limit` lower still gets paged.
    seen += rows.length;
    if (rows.length === 0 || seen >= total) break;
  }
}

export async function readAppRows(env: MatchdayEnv, date: string, wanted: Wanted[]): Promise<{ rows: Map<number, AppRow>; error: string | null; requests: number }> {
  const rows = new Map<number, AppRow>();
  if (wanted.length === 0) return { rows, error: null, requests: 0 };
  let requests = 0;
  try {
    requests++; await readList(env, date, null, rows);
    const cities = [...new Set(wanted.filter((w) => !rows.has(w.id) && w.cityId != null).map((w) => w.cityId as number))];
    for (const cityId of cities) { requests++; await readList(env, date, cityId, rows); }
    return { rows, error: null, requests };
  } catch (e) {
    return { rows, error: `What players see could not be read from MatchDay (${e instanceof Error ? e.message.slice(0, 160) : String(e)}).`, requests };
  }
}
