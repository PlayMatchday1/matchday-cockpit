// GET|POST /api/sync/matches/hourly: the hourly roster pass (vercel.json, minute 40, every hour but 08 and
// 11 UTC). CRON_SECRET only. Added 2026-12-02 (Ryan) because the "hourly" GitHub Actions run of
// /api/sync/matches was firing once to three times a day, so Lapsed Spots and every roster page showed
// bookings that production had dropped hours earlier (lib/mdapiMatchesSync.ts hourlyRosterWindow).
//
// WHAT IT READS: the match list and EVERY roster for yesterday through four days ahead
// (hourlyRosterWindow), through the paced client (one request a second, no retries, the first error
// stops the run, the bulk lane of the MatchDay gate). About 120 requests. Bookings the API no longer returns leave our copy in the same
// run (removePlayersGone). Matches further out keep the 11:10 UTC run and the night pass.
//
// IT STANDS DOWN in the night pass hour (08 UTC, which reads every roster) and when another
// mdapi-matches run started in the last 20 minutes (the GitHub job still fires at random times and
// this token cannot change that workflow), so two runs never read the same rosters back to back.

import { cronClient, syncJob } from "@/lib/syncJob";
import { hourlyRosterWindow, logReviewsFromRosters, matchesLogPatch, syncMdapiMatches } from "@/lib/mdapiMatchesSync";
import { inNightPassHour, NIGHT_PASS_SKIP } from "@/lib/nightPass";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const RECENT_RUN_MS = 20 * 60_000;

export async function POST(req: Request) {
  const c = cronClient(req);
  if (c instanceof Response) return c;
  if (inNightPassHour()) return Response.json({ ok: true, skipped: NIGHT_PASS_SKIP });

  const since = new Date(Date.now() - RECENT_RUN_MS).toISOString();
  const recent = await c.supabase.from("fin_sync_log").select("started_at, run_mode")
    .eq("source", "mdapi-matches").gte("started_at", since).order("started_at", { ascending: false }).limit(1);
  if (recent.error) return Response.json({ ok: false, error: `fin_sync_log: ${recent.error.message}` }, { status: 500 });
  const last = recent.data?.[0];
  if (last) return Response.json({ ok: true, skipped: `Another rosters run (${last.run_mode ?? "unlabelled"}) started at ${last.started_at}.` });

  const job = syncJob(c.supabase, "cron", maxDuration * 1000);
  const start = new Date().toISOString();
  const matches = await job.step("mdapi-matches",
    (sb) => syncMdapiMatches(sb, { ...hourlyRosterWindow(), rosters: "all", mode: "hourly" }), matchesLogPatch);
  if (matches.ok) await logReviewsFromRosters(c.supabase, "cron", start, matches.result);
  return Response.json({ ok: matches.ok, ms: job.elapsedMs(), notRun: job.notRun, results: { matches: matches.ok ? { ok: true } : matches } }, { status: matches.ok ? 200 : 500 });
}

// Vercel cron issues a GET; POST is the entry point, GET its alias (scripts/cron-verb-test.ts).
export const GET = POST;
