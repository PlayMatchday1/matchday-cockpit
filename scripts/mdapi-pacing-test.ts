// Offline suite: scripts/run-suites.mjs runs it with NODE_OPTIONS=--conditions=react-server. Set the same to run it by hand.
/* THE GUARDS ON HOW CLUBHOUSE READS THE PRODUCTION MATCHDAY API (2026-10-21).
 *
 * Production went down at 2:05 PM Central on 2026-10-21 (Heroku R15) under Clubhouse's bulk reads.
 * Every scheduled sync now goes through getPacedClient: one request a second, no retries, and the
 * first error stops the run. This suite pins that on COMPUTED behaviour, with a fake transport and a
 * fake Supabase, so nothing here talks to MatchDay or to the database:
 *   - the paced client: the gap, maxRetries 0, the stop after one failure, the 404 exception
 *   - a forced 503 stops the incremental location sync after ONE request, and writes no player
 *   - a forced 503 on the first roster stops the matches sync: the second roster is never asked for
 *   - the incremental filter is checked, not trusted (a totalItems the size of every player stops it)
 *   - which rosters the hourly matches run re-reads; reviews derived from rosters
 *   - the night pass's match-window quarters cover the window with no gap
 *   - Download players from our copy: an unconfirmed row goes out blank, a scrubbed one blank, and
 *     there is no "Verified by" column */
import { getPacedClient, MatchdayApiError, PacedClientStopped, type MatchdayApiClient } from "@/lib/matchdayApi";
import { runIncremental, INCREMENTAL_MAX } from "@/lib/playerAreaSync";
import { syncMdapiMatches, rostersToRefresh, reviewFromRoster, type StoredSignals } from "@/lib/mdapiMatchesSync";
import { windowSlice, MATCH_SLICES } from "@/lib/nightPass";
import { buildSignupRows, signupCsv, SIGNUP_COLUMNS, type MirrorUser } from "@/lib/signupExport";
import type { SupabaseClient } from "@supabase/supabase-js";

let pass = 0, fail = 0;
const ok = (n: string) => { pass++; console.log(`  ok  ${n}`); };
const bad = (n: string, d = "") => { fail++; console.log(`  XX  ${n} ${d}`); };
const is = (n: string, got: unknown, want: unknown) =>
  (JSON.stringify(got) === JSON.stringify(want) ? ok(n) : bad(n, `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`));
const yes = (n: string, c: boolean, d = "") => (c ? ok(n) : bad(n, d));

/* A fake transport: answers from a script, records every call and the options it was given. */
type Call = { path: string; query?: Record<string, string | number>; opts?: { maxRetries?: number } };
function fakeBase(answer: (c: Call, i: number) => unknown): MatchdayApiClient & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async get<T>(path: string, query?: Record<string, string | number>, opts?: { maxRetries?: number }): Promise<T> {
      const c = { path, query, opts }; calls.push(c);
      const a = answer(c, calls.length - 1);
      if (a instanceof Error) throw a;
      return a as T;
    },
  };
}
const err503 = () => new MatchdayApiError(503, "Service Unavailable", "<html>Application Error</html>", "https://api/x");
const err404 = () => new MatchdayApiError(404, "Not Found", "{}", "https://api/x");

/* A fake clock for the pace: sleep advances it. */
function clock() {
  let t = 1_000_000; const slept: number[] = [];
  return { now: () => t, sleep: async (ms: number) => { slept.push(ms); t += ms; }, slept, tick: (ms: number) => { t += ms; } };
}

/* A fake Supabase: every chain method returns the chain; awaiting it answers from `reply`. Writes are
 * recorded per table, so a suite can say "no player was written". */
type Op = { table: string; op: string; payload?: unknown; filters: string[]; args: unknown[][] };
function fakeDb(reply: (o: Op) => { data: unknown; error: null | { message: string } }) {
  const writes: Op[] = [];
  const db = {
    writes,
    from(table: string) {
      const o: Op = { table, op: "select", filters: [], args: [] };
      const chain: Record<string, unknown> = {};
      const self = new Proxy(chain, {
        get(_t, k: string) {
          if (k === "then") {
            return (res: (v: unknown) => void, rej: (e: unknown) => void) => {
              if (o.op !== "select") writes.push(o);
              try { res(reply(o)); } catch (e) { rej(e); }
            };
          }
          return (...args: unknown[]) => {
            if (["insert", "upsert", "update", "delete"].includes(k)) { o.op = k; o.payload = args[0]; }
            else if (k !== "select") o.filters.push(`${k}:${JSON.stringify(args[0])}`);
            if (k !== "select") o.args.push([k, ...args]);
            return self;
          };
        },
      });
      return self;
    },
  };
  return db as unknown as SupabaseClient & { writes: Op[] };
}

async function main() {
  console.log("\n— the paced client —");
  {
    const c = clock();
    const base = fakeBase(() => ({ ok: true }));
    const pc = getPacedClient({ base, sleep: c.sleep, now: c.now });
    await pc.get("/a"); c.tick(200); await pc.get("/b"); await pc.get("/c");
    is("CONTROL: three requests reach the transport", base.calls.length, 3);
    is("…and are counted", pc.calls, 3);
    is("each request waits until a second after the previous one ended", c.slept, [800, 1000]);
    yes("every request asks for NO retries", base.calls.every((x) => x.opts?.maxRetries === 0), JSON.stringify(base.calls.map((x) => x.opts)));
  }
  {
    const c = clock();
    const base = fakeBase((_c, i) => (i === 0 ? err503() : { ok: true }));
    const pc = getPacedClient({ base, sleep: c.sleep, now: c.now });
    let first: unknown = null, second: unknown = null;
    try { await pc.get("/a"); } catch (e) { first = e; }
    try { await pc.get("/b"); } catch (e) { second = e; }
    yes("a 503 is thrown to the caller", first instanceof MatchdayApiError && first.status === 503);
    yes("the next get() is refused without a request", second instanceof PacedClientStopped, String(second));
    is("…so the transport saw ONE request", base.calls.length, 1);
    yes("…and the client says what stopped it", pc.stoppedBy instanceof MatchdayApiError);
  }
  {
    const c = clock();
    const base = fakeBase((_c, i) => (i === 0 ? err404() : { ok: true }));
    const pc = getPacedClient({ base, sleep: c.sleep, now: c.now, stopsOn: (e) => !(e instanceof MatchdayApiError && e.status === 404) });
    try { await pc.get("/gone"); } catch { /* expected */ }
    await pc.get("/next");
    is("with stopsOn, a 404 does not stop the client (the unlisted re-read)", base.calls.length, 2);
  }

  console.log("\n— the incremental location sync: a forced 503 —");
  const CITIES = [{ id: 1, name: "Austin", abbr: "AUS", lat: 30.27, lng: -97.74, radiusMiles: 100 }];
  const GEOMETRY = { cities: CITIES, markets: new Set([1]), geom: "test" };
  const runsReply = (o: Op) => {
    if (o.table === "player_area_sync_runs" && o.op === "insert") return { data: { id: 99 }, error: null };
    if (o.table === "player_area_sync_runs" && o.filters.some((f) => f.startsWith("is:"))) return { data: [], error: null };
    if (o.table === "player_area_sync_runs" && o.filters.some((f) => f.includes('"kind"'))) return { data: { cities: CITIES }, error: null };
    if (o.table === "player_area_sync_runs") return { data: { id: 48, started_at: "2026-10-21T17:10:05Z" }, error: null };
    return { data: [], error: null };
  };
  {
    const db = fakeDb(runsReply);
    const base = fakeBase(() => err503());
    const r = await runIncremental(db, "cron", { client: getPacedClient({ base, sleep: async () => {} }), geometry: GEOMETRY, now: new Date("2026-10-21T20:35:00Z") });
    is("the transport saw ONE request", base.calls.length, 1);
    yes("…and it was the incremental filter, 200 a page", base.calls[0]?.path === "/admin/players" && base.calls[0]?.query?.limit === 200 && "locationUpdatedSince" in (base.calls[0]?.query ?? {}), JSON.stringify(base.calls[0]));
    is("the since is the last good run's START minus one hour", base.calls[0]?.query?.locationUpdatedSince, "2026-10-21T16:10:05.000Z");
    yes("the run reports failure with the 503 in it", !r.ok && /503/.test(r.error ?? ""), JSON.stringify(r));
    is("no player row was written", db.writes.filter((w) => w.table === "player_area_seen").length, 0);
    const fin = db.writes.find((w) => w.table === "player_area_sync_runs" && w.op === "update");
    is("the run row is closed as failed, one request counted", fin ? [(fin.payload as { ok: boolean }).ok, (fin.payload as { api_calls: number }).api_calls] : null, [false, 1]);
  }
  {
    /* THE POSITIVE CONTROL for the "no player written" above: the same fake, a page that answers. */
    const db = fakeDb(runsReply);
    const page = { totalItems: 2, data: [
      { id: 7, email: "a@example.com", createdAt: "2026-01-01T00:00:00Z", areaSource: "zip", zipCode: "78701", currentLat: 30.27, currentLng: -97.74 },
      { id: 8, email: "b@example.com", createdAt: "2026-01-01T00:00:00Z", areaSource: "none" },
    ] };
    const base = fakeBase(() => page);
    const r = await runIncremental(db, "cron", { client: getPacedClient({ base, sleep: async () => {} }), geometry: GEOMETRY, now: new Date("2026-10-21T20:35:00Z") });
    yes("CONTROL: an answering page completes the run", r.ok, JSON.stringify(r));
    is("CONTROL: …in ONE request (2 players fit on a page of 200)", base.calls.length, 1);
    const ins = db.writes.find((w) => w.table === "player_area_seen" && w.op === "upsert");
    is("CONTROL: …and the player with an area IS written", ins ? (ins.payload as { player_id: number }[]).map((x) => x.player_id) : null, [7]);
  }
  {
    const db = fakeDb(runsReply);
    const base = fakeBase(() => ({ totalItems: 36277, data: [] }));
    const r = await runIncremental(db, "cron", { client: getPacedClient({ base, sleep: async () => {} }), geometry: GEOMETRY, now: new Date("2026-10-21T20:35:00Z") });
    yes(`a totalItems over ${INCREMENTAL_MAX} reads as an ignored filter and stops the run`, !r.ok && /filter looks ignored/.test(r.error ?? ""), JSON.stringify(r));
    is("…with nothing written", db.writes.filter((w) => w.table === "player_area_seen").length, 0);
  }

  console.log("\n— the matches sync: a forced 503 on the first roster —");
  {
    const db = fakeDb(() => ({ data: [], error: null }));
    const list = { totalItems: 2, data: [
      { id: 501, fieldId: 9, startDate: "2026-10-22T19:00:00.000Z", field: { title: "F", city: { abbr: "AUS", name: "Austin" } } },
      { id: 502, fieldId: 9, startDate: "2026-10-23T19:00:00.000Z", field: { title: "F", city: { abbr: "AUS", name: "Austin" } } },
    ] };
    const base = fakeBase((c) => (c.path === "/admin/matches" ? list : err503()));
    let thrown: unknown = null;
    try {
      await syncMdapiMatches(db, { fromDate: "2026-10-07", toDate: "2026-12-21", rosters: "all", mode: "full-1", client: getPacedClient({ base, sleep: async () => {} }) });
    } catch (e) { thrown = e; }
    is("the transport saw the list and ONE roster", base.calls.map((c) => c.path), ["/admin/matches", "/admin/matches/501/players"]);
    yes("…and the run fails, carrying its request count for the log", thrown instanceof Error && (thrown as { logPatch?: { api_calls?: number } }).logPatch?.api_calls === 2, String(thrown));
    is("no tombstone was written (an unread roster is not an empty one)", db.writes.filter((w) => w.op === "update").length, 0);
    is("CONTROL: the match rows it did read were written", db.writes.filter((w) => w.table === "mdapi_matches" && w.op === "upsert").length, 1);
  }

  console.log("\n— the player tombstone judges only rosters this run read (2026-11-02) —");
  {
    /* THE INCIDENT. A matchesOnly run (Veo live counts) carried a window, read no roster, and the
     * player tombstone soft-deleted every player row in that window. The DB below answers a prior
     * clean run, so the pass is NOT stopped by its cooldown guards: absence here is the fix. */
    const prior = { data: [{ started_at: "2026-10-20T00:00:00Z", rows_imported: 1 }], error: null };
    const reply = (o: Op) => {
      if (o.table === "fin_sync_log" && o.op === "select") return prior;
      if (o.table === "mdapi_matches" && o.op === "select") return { data: [{ api_id: 501 }, { api_id: 502 }, { api_id: 503 }], error: null };
      if (o.op === "update") return { data: [{ api_id: 1 }], error: null };
      return { data: [], error: null };
    };
    const list = { totalItems: 2, data: [
      { id: 501, fieldId: 9, startDate: "2026-11-02T19:00:00.000Z", field: { title: "F", city: { abbr: "AUS", name: "Austin" } } },
      { id: 502, fieldId: 9, startDate: "2026-11-03T19:00:00.000Z", field: { title: "F", city: { abbr: "AUS", name: "Austin" } } },
    ] };
    const playerUpdates = (db: { writes: Op[] }) => db.writes.filter((w) => w.table === "mdapi_match_players" && w.op === "update");
    // SELECTOR PATH EDIT (2026-12-02): the pass now marks one roster per update, filtered with
    // eq("match_api_id", id) where it used to send in("match_api_id", [...]). Reads either shape.
    const tombIds = (db: { writes: Op[] }) => playerUpdates(db).flatMap((w) => w.args.filter((a) => (a[0] === "in" || a[0] === "eq") && a[1] === "match_api_id").flatMap((a) => (Array.isArray(a[2]) ? a[2] : [a[2]]) as number[])).sort();

    const dbOnly = fakeDb(reply);
    const baseOnly = fakeBase((c) => (c.path === "/admin/matches" ? list : err503()));
    await syncMdapiMatches(dbOnly, { fromDate: "2026-11-02", toDate: "2026-11-30", matchesOnly: true, client: getPacedClient({ base: baseOnly, sleep: async () => {} }) });
    is("matchesOnly: no roster was requested", baseOnly.calls.filter((c) => c.path.endsWith("/players")).length, 0);
    is("matchesOnly: NO player row is tombstoned", playerUpdates(dbOnly).length, 0);
    is("CONTROL: matchesOnly still wrote its match rows", dbOnly.writes.filter((w) => w.table === "mdapi_matches" && w.op === "upsert").length, 1);

    /* THE POSITIVE CONTROL: the same DB and the same prior run, rosters read. The pass DOES run, so
     * the zero above is the gate and not a fake that cannot tombstone. 503 is in the mirror's window
     * but the API did not list it, so its roster was never read and it must not be judged. */
    const dbAll = fakeDb(reply);
    const roster = (id: number) => [{ id: id * 10, userId: id, paidStatus: "PAID", user: { firstName: "A", lastName: "B", email: "a@x.com" } }];
    const baseAll = fakeBase((c) => (c.path === "/admin/matches" ? list : c.path === "/admin/matches/501/players" ? roster(501) : roster(502)));
    await syncMdapiMatches(dbAll, { fromDate: "2026-11-02", toDate: "2026-11-30", rosters: "all", client: getPacedClient({ base: baseAll, sleep: async () => {} }) });
    is("CONTROL: rosters read, the tombstone runs", playerUpdates(dbAll).length > 0, true);
    is("…over exactly the rosters it read (503, unread, is not judged)", tombIds(dbAll), [501, 502]);
    const up = dbAll.writes.find((w) => w.table === "mdapi_match_players" && w.op === "upsert");
    const rows = (up?.payload ?? []) as { api_id: number; deleted_at?: unknown }[];
    is("every player row the API returned is written with deleted_at null (resurrection)", rows.map((r) => [r.api_id, Object.prototype.hasOwnProperty.call(r, "deleted_at") ? r.deleted_at : "MISSING"]), [[5010, null], [5020, null]]);
  }

  console.log("\n— a booking the API no longer returns leaves our copy on the run that reads its roster (2026-12-02) —");
  {
    /* THE INCIDENT. The backend deletes a removed booking's row; the roster stops returning it. Our copy
     * kept such rows for a day or two (night pass only, two-run cooldown), and Lapsed Spots offered
     * five of them for removal on 2026-12-02 ("User has not joined this match"). Now every roster a run
     * reads marks gone exactly the rows it did not return, on every run mode, the hourly one included. */
    const reply = (o: Op) => (o.op === "update" ? { data: [{ api_id: 1 }], error: null } : { data: [], error: null });
    const m = (id: number, players: number) => ({ id, fieldId: 9, startDate: "2026-12-03T19:00:00.000Z", _count: { players }, field: { title: "F", city: { abbr: "AUS", name: "Austin" } } });
    const list = { totalItems: 4, data: [m(701, 2), m(702, 5), m(703, 0), m(704, 1)] };
    const row = (id: number, userId: number) => ({ id, userId, paidStatus: "FREE", user: { firstName: "A", lastName: "B", email: "a@x.com" } });
    const db = fakeDb(reply);
    const base = fakeBase((c) =>
      c.path === "/admin/matches" ? list
      : c.path === "/admin/matches/701/players" ? [row(7011, 1), row(7012, 2)]
      : c.path === "/admin/matches/702/players" ? []
      : c.path === "/admin/matches/703/players" ? []
      : [{ id: 7041 }]); // 704: a row with no numeric userId is not written, and is not gone either
    await syncMdapiMatches(db, { fromDate: "2026-12-01", toDate: "2026-12-09", rosters: "all", mode: "hourly", client: getPacedClient({ base, sleep: async () => {} }) });
    const ups = db.writes.filter((w) => w.table === "mdapi_match_players" && w.op === "update");
    const forMatch = (id: number) => ups.filter((w) => w.args.some((a) => a[0] === "eq" && a[1] === "match_api_id" && a[2] === id));
    const notIn = (w: Op | undefined) => w?.args.find((a) => a[0] === "not" && a[1] === "api_id")?.[3] ?? null;
    is("CONTROL: the roster that came back with rows is judged", forMatch(701).length, 1);
    is("…and only the rows it did NOT return are marked gone", notIn(forMatch(701)[0]), "(7011,7012)");
    yes("…live rows only, written before this run began", (() => { const w = forMatch(701)[0]; return !!w && w.args.some((a) => a[0] === "is" && a[1] === "deleted_at" && a[2] === null) && w.args.some((a) => a[0] === "lt" && a[1] === "synced_at"); })());
    is("…marking sets deleted_at, nothing else", Object.keys((forMatch(701)[0]?.payload ?? {}) as object), ["deleted_at"]);
    is("an EMPTY roster the list counts 5 players on is NOT judged", forMatch(702).length, 0);
    is("an empty roster the list counts 0 players on IS judged: every row of it is gone", [forMatch(703).length, notIn(forMatch(703)[0])], [1, null]);
    is("a returned row that is not written (no numeric userId) is still not gone", notIn(forMatch(704)[0]), "(7041)");
    is("the run counts what it marked (one row per update in this fake)", ups.length, 3);
  }
  {
    /* A STOPPED RUN judges the rosters it read in full before the stop, and only those. */
    const reply = (o: Op) => (o.op === "update" ? { data: [], error: null } : { data: [], error: null });
    const m = (id: number) => ({ id, fieldId: 9, startDate: "2026-12-03T19:00:00.000Z", _count: { players: 1 }, field: { title: "F", city: { abbr: "AUS", name: "Austin" } } });
    const db = fakeDb(reply);
    const base = fakeBase((c) => (c.path === "/admin/matches" ? { totalItems: 2, data: [m(801), m(802)] } : c.path === "/admin/matches/801/players" ? [{ id: 8011, userId: 1, paidStatus: "PAID" }] : err503()));
    let thrown: unknown = null;
    try { await syncMdapiMatches(db, { fromDate: "2026-12-01", toDate: "2026-12-09", rosters: "all", mode: "hourly", client: getPacedClient({ base, sleep: async () => {} }) }); } catch (e) { thrown = e; }
    yes("the run still fails on the 503", thrown instanceof Error);
    const judged = db.writes.filter((w) => w.table === "mdapi_match_players" && w.op === "update").flatMap((w) => w.args.filter((a) => a[0] === "eq" && a[1] === "match_api_id").map((a) => a[2]));
    is("…having judged the roster it read (801) and not the one that failed (802)", judged, [801]);
    is("…and no MATCH row is tombstoned on a stopped run", db.writes.filter((w) => w.table === "mdapi_matches" && w.op === "update").length, 0);
  }

  console.log("\n— a run the platform kills halfway leaves nothing half-written, and the next run repairs it (2026-12-03) —");
  {
    /* A KILL IS NOT A THROW. Vercel ends the function at 300 s wherever it is awaiting, so nothing after
     * that await runs: no catch, no finally. Simulated by an await that never settles, then abandoning
     * the run. The order that makes a kill safe: every roster is read into memory first; only then are
     * rows written, each batch one PostgREST statement (all of it or none of it); only after every write
     * are removed bookings marked. A write the kill interrupts is recorded here as attempted: in Postgres
     * that one statement either committed whole or not at all. */
    const never = () => new Promise<never>(() => {});
    const abandon = async (p: Promise<unknown>) => { await Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, 50))]); };
    const m = (id: number) => ({ id, fieldId: 9, startDate: "2026-12-03T19:00:00.000Z", _count: { players: 250 }, field: { title: "F", city: { abbr: "AUS", name: "Austin" } } });
    const list = { totalItems: 3, data: [m(901), m(902), m(903)] };
    const roster = (mid: number) => Array.from({ length: 250 }, (_, i) => ({ id: mid * 1000 + i, userId: i + 1, paidStatus: "PAID" }));
    const players = (db: { writes: Op[] }) => db.writes.filter((w) => w.table === "mdapi_match_players");
    const opts = { fromDate: "2026-12-01", toDate: "2026-12-09", rosters: "all" as const, mode: "hourly" };

    // KILLED WHILE READING ROSTERS (the third roster never answers).
    const dbA = fakeDb(() => ({ data: [], error: null }));
    const baseA = fakeBase((c) => (c.path === "/admin/matches" ? list : c.path === "/admin/matches/903/players" ? never() : roster(Number(c.path.split("/")[3]))));
    await abandon(syncMdapiMatches(dbA, { ...opts, client: getPacedClient({ base: baseA, sleep: async () => {} }) }));
    is("killed mid-read: two rosters were read, the third was in flight", baseA.calls.map((c) => c.path), ["/admin/matches", "/admin/matches/901/players", "/admin/matches/902/players", "/admin/matches/903/players"]);
    is("…and NO roster row was written or marked gone (rows are written only after every read)", players(dbA).length, 0);
    is("CONTROL: the match list it had read in full was written", dbA.writes.filter((w) => w.table === "mdapi_matches" && w.op === "upsert").length, 1);

    // KILLED BETWEEN ROW BATCHES (750 rows: the second batch of 500 never answers).
    let upserts = 0;
    const dbB = fakeDb((o) => (o.table === "mdapi_match_players" && o.op === "upsert" && ++upserts === 2 ? (never() as never) : { data: [], error: null }));
    const baseB = fakeBase((c) => (c.path === "/admin/matches" ? list : roster(Number(c.path.split("/")[3]))));
    await abandon(syncMdapiMatches(dbB, { ...opts, client: getPacedClient({ base: baseB, sleep: async () => {} }) }));
    const upB = players(dbB).filter((w) => w.op === "upsert").map((w) => (w.payload as unknown[]).length);
    is("killed mid-write: batch 1 (500 rows) written, batch 2 (250) attempted and never answered", upB, [500, 250]);
    is("…and NOTHING was marked gone (that pass runs only after every row is written)", players(dbB).filter((w) => w.op === "update").length, 0);

    // THE NEXT RUN, same rosters, nothing in its way.
    const dbC = fakeDb((o) => (o.op === "update" ? { data: [], error: null } : { data: [], error: null }));
    const baseC = fakeBase((c) => (c.path === "/admin/matches" ? list : roster(Number(c.path.split("/")[3]))));
    const r = await syncMdapiMatches(dbC, { ...opts, client: getPacedClient({ base: baseC, sleep: async () => {} }) });
    is("the next run reads every roster in the window again", r.rostersRead, 3);
    is("…writes every row (500 + 250), the ones the killed run never wrote included", players(dbC).filter((w) => w.op === "upsert").map((w) => (w.payload as unknown[]).length), [500, 250]);
    is("…and runs the removed-booking pass on every roster it read", players(dbC).filter((w) => w.op === "update").flatMap((w) => w.args.filter((a) => a[0] === "eq" && a[1] === "match_api_id").map((a) => a[2])), [901, 902, 903]);
  }

  console.log("\n— which rosters the hourly run re-reads —");
  {
    const now = new Date("2026-10-21T20:00:00Z");
    const row = (id: number, day: string, extra: Record<string, unknown> = {}) => ({
      api_id: id, start_date: `${day}T19:00:00.000Z`, player_count: 10, fake_player_count: 0, guest_count: 0, is_cancelled: false,
      end_date: `${day}T20:00:00.000Z`, max_player_count: 16, star_rating: 4.5, star_rating_count: 3, updated_at: "2026-10-01T00:00:00.000Z", ...extra,
    });
    const stored = (r: ReturnType<typeof row>, extra: Partial<StoredSignals> = {}): StoredSignals =>
      ({ ...r, start_date: r.start_date.replace(".000Z", "+00:00"), star_rating: "4.50", deleted_at: null, ...extra });
    const far = row(1, "2026-11-20"), farChanged = row(2, "2026-11-20", { player_count: 11 }), soon = row(3, "2026-10-23"),
      lately = row(4, "2026-10-19"), fresh = row(5, "2026-11-25"), revived = row(6, "2026-11-26"), reviewed = row(7, "2026-10-10", { star_rating_count: 4 });
    const st = new Map<number, StoredSignals>([
      [1, stored(far)], [2, stored(row(2, "2026-11-20"))], [3, stored(soon)], [4, stored(lately)],
      [6, stored(revived, { deleted_at: "2026-10-20T00:00:00Z" })], [7, stored(row(7, "2026-10-10"))],
    ]);
    const pick = rostersToRefresh([far, farChanged, soon, lately, fresh, revived, reviewed], st, now);
    is("recent (−2 to +3 days), new, revived and changed are picked; an unchanged far match is not", [...pick].sort(), [2, 3, 4, 5, 6, 7]);
    yes("CONTROL: the unchanged far match compares equal across the stored shapes (+00:00, \"4.50\")", !pick.has(1));
  }
  {
    const m = { manager_first_name: "Jo", manager_last_name: "M", start_date: "2026-10-19T19:00:00.000Z", field_title: "Scissortail Park", city_name: "Oklahoma City" };
    const rv = reviewFromRoster({ id: 340133, userId: 84344, user: { firstName: "A", lastName: "B", email: "a@x.com", phoneNumber: "+1" }, starRating: 5, tagsRating: [], comment: null, updatedAtRating: "2026-10-21T18:25:25.885Z" } as never, m, "now");
    is("a rated roster row becomes a review with the same id, and empty tags read as null", rv && [rv.api_id, rv.user_id, rv.star_rating, rv.tags_rating, rv.field_title], [340133, 84344, 5, null, "Scissortail Park"]);
    is("an unrated roster row is not a review", reviewFromRoster({ id: 1, starRating: null } as never, m, "now"), null);
  }

  console.log("\n— the night pass's match-window quarters —");
  {
    const win = { fromDate: "2026-10-07", toDate: "2026-12-20" };
    const q = Array.from({ length: MATCH_SLICES }, (_, i) => windowSlice(win, i + 1));
    is("the first quarter starts the window, the last ends it", [q[0].fromDate, q[MATCH_SLICES - 1].toDate], [win.fromDate, win.toDate]);
    yes("each quarter starts on the day the one before it ends (one day of overlap, no gap)", q.every((s, i) => i === 0 || s.fromDate === q[i - 1].toDate), JSON.stringify(q));
    // DENSITY SLICES (2026-11-18): quarter 1 held ~470 rosters and never finished in 300 s. Every slice
    // but the last spans at most 7 days plus the overlap day; the last takes the sparse rest.
    const span = (x: { fromDate: string; toDate: string }) => (Date.parse(x.toDate) - Date.parse(x.fromDate)) / 86_400_000 + 1;
    is("slices 1..4 span 8 days each (7 + the overlap day), the last the rest", q.map(span), [8, 8, 8, 8, span(q[4])]);
    yes("...and there are five", q.length === 5, String(q.length));
  }

  console.log("\n— Download players, from our copy —");
  {
    const acct = (id: number) => ({ account_id: id, completed_sign_up_at: "2026-10-15T18:00:00Z", declared_city_raw: "Austin" });
    const u = (id: number, synced: string, extra: Partial<MirrorUser> = {}): MirrorUser =>
      ({ id, email: `p${id}@example.com`, first_name: "Pat", last_name: "Lee", phone_number: "+15125550100", raw: { selfRatingValue: 3 }, synced_at: synced, ...extra });
    const since = "2026-10-22T08:00:00Z";
    const mirror = new Map([
      [1, u(1, "2026-10-22T08:03:00Z")],
      [2, u(2, "2026-10-19T09:01:00Z")],
      [3, u(3, "2026-10-22T08:03:00Z", { first_name: "Deleted", last_name: "Account", email: "del_" + "a".repeat(40) + "@playmatchday.com", phone_number: null })],
    ]);
    const rows = buildSignupRows([acct(1), acct(2), acct(3), acct(4)], mirror, since);
    const by = new Map(rows.map((r) => [r.id, r]));
    is("CONTROL: a row confirmed since the last full refresh keeps its contact", [by.get(1)?.email, by.get(1)?.phone, by.get(1)?.deleted], ["p1@example.com", "+15125550100", "no"]);
    is("a row the API has not confirmed since then goes out blank, Deleted unknown", [by.get(2)?.firstName, by.get(2)?.email, by.get(2)?.phone, by.get(2)?.deleted], ["", "", "", "unknown"]);
    is("a scrubbed account: blank contact, Deleted yes", [by.get(3)?.email, by.get(3)?.phone, by.get(3)?.deleted], ["", "", "yes"]);
    is("an account with no row in our copy: blank, Deleted unknown", [by.get(4)?.email, by.get(4)?.deleted], ["", "unknown"]);
    yes("there is no Verified by column", !(SIGNUP_COLUMNS as readonly string[]).includes("Verified by"));
    const header = signupCsv(rows).replace(/^﻿/, "").split("\r\n")[0].split(",");
    is("…and every line has as many cells as the header", signupCsv(rows).replace(/^﻿/, "").trim().split("\r\n").map((l) => l.split(",").length), Array(5).fill(header.length));
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (pass === 0) { console.log("ZERO ASSERTIONS — that is a failure, not a pass"); process.exit(1); }
  process.exit(fail ? 1 : 0);
}
void main().catch((e) => { console.log(`  XX  the suite threw: ${e instanceof Error ? e.stack : String(e)}`); process.exit(1); });
