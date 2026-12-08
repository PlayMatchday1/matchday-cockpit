// Shared "run a sync function with start/end fin_sync_log rows"
// helper. Used by /api/sync/cron (all three sources) and by the
// per-source manual endpoints (/api/sync/reviews, /api/sync/subscriptions).
//
// /api/sync/stripe keeps its own inline logging code — same pattern,
// just not extracted yet. Don't-touch-what-works applies.
//
// The helper inserts a fin_sync_log row at start (so a crash mid-sync
// still leaves a "started but never completed" trace), runs the sync
// function, and stamps the row with results or error_message.
// Returns a discriminated union so callers can build a typed response
// without re-throwing.

import type { SupabaseClient } from "@supabase/supabase-js";

export type TriggeredBy = "manual" | "cron";

export type SourceName =
  | "stripe-api"
  | "mdapi-reviews"
  | "mdapi-subscriptions"
  | "mdapi-subscriptions-current"
  | "mdapi-promocodes"
  | "mdapi-matches"
  | "mdapi-users"
  // The DAILY FULL re-sync, distinct from the incremental walk above. Separate because it touches
  // ~30,700 rows to the walk's ~150 and exists to catch EDITS the walk cannot see. Added to the DB
  // CHECK by migration 0149 — runWithLog will not run the sync at all until that is applied.
  | "mdapi-users-full"
  | "mdapi-users-lens-snapshot"
  // The club list for the Player Profiles page, nightly at 08:40 UTC. Added to the DB CHECK by 0279.
  | "mdapi-clubs"
  // Meta ad spend, daily. Added to the DB CHECK by migration 0151 — runWithLog will not run the
  // sync at all until that is applied, and the route 503s saying so rather than reporting success.
  | "meta-ad-spend"
  // playmatchday.com form submissions. Added to the DB CHECK by migration 0153 — runWithLog will
  // not run the sync at all until that is applied, and the route 503s saying so.
  | "wp-submissions"
  | "membership-snapshots"
  | "membership-prices"
  | "manager-pay-recompute"
  | "firstmatch-ledger"
  | "telnyx-sms"
  | "play-installs"
  | "app-store-installs"
  | "google-calendar"
  // fin_txn, the per-balance-transaction ledger. TWO NAMES ON PURPOSE: 'stripe-txn' is the
  // RECURRING sync (hourly over 3 days, daily over 60, and the Sync now button) and is what the
  // "Last synced" label reads; 'stripe-txn-backfill' is the one-off historical walk, month by
  // month. Sharing one name would make a finished back-fill look like a fresh sync. Added to the
  // DB CHECK by 0196 and 0197 — runWithLog will not run either until those are applied, and the
  // insert fails CLOSED (ok:false, no throw), so the sync would otherwise write every row and
  // never appear in Recent Syncs.
  | "stripe-txn"
  | "stripe-txn-backfill"
  // The Acquisition page's Google syncs (lib/acqGoogleSync). Added to the DB CHECK by 0203.
  | "gsc-pages"
  | "ga4-web"
  | "ga4-app"
  // The Acquisition page's Apple App Downloads files (lib/ascAnalytics). In the DB CHECK since 0203.
  | "asc-analytics"
  // Stripe customers and paid membership invoices (lib/stripePeopleSync). In the DB CHECK since 0236.
  | "stripe-customers"
  | "stripe-member-invoices"
  // Stripe's end date per CANCELED membership (lib/stripeSubEnds syncSubEnds). In the DB CHECK since 0261.
  | "stripe-sub-ends"
  // Unpaid membership invoices (lib/stripePeopleSync syncUnpaidInvoices). In the DB CHECK since 0262.
  | "stripe-member-unpaid-invoices"
  // Churn page totals (0264): refresh_churn_player_field, nightly.
  | "churn-player-field";

// fin_sync_log columns the orchestrator/manual routes write on
// success. Stripe-specific columns (charges_*) stay null for mdapi
// syncs.
//
// error_message is included here (not just on the throw path) so a step
// that SUCCEEDS but ran in a degraded/less-complete mode can surface a
// visible advisory in Recent Syncs without failing the run. The cron's
// anyFailed gate keys off ok (the throw/catch), never error_message, so
// an advisory on a completed row does not flip the HTTP status.
export type LogPatch = Partial<{
  rows_imported: number;
  rows_replaced: number;
  rows_soft_deleted: number;
  charges_fetched: number;
  charges_succeeded: number;
  charges_skipped: number;
  error_message: string;
  /** Migration 0230: MatchDay requests the run made, and which kind of run it was. (run_mode, not
   *  "mode": mode() is a Postgres aggregate, and a filter on a missing "mode" column resolved to it.) */
  api_calls: number;
  run_mode: string;
}>;

/* A FAILED RUN STILL COUNTS ITS REQUESTS. A sync that throws can attach the columns it knows
 * (api_calls, mode) to the error with this; runWithLog writes them beside error_message. */
export function withLogPatch<E>(e: E, patch: LogPatch): E {
  if (e && typeof e === "object") (e as { logPatch?: LogPatch }).logPatch = patch;
  return e;
}

/* PRODUCTION WRITES THE SYNC LOG; A LOCAL RUN DOES NOT (Ryan, 2026-11-02). A sync run from a laptop
 * (next dev, a tsx script) reads and writes the same database as production, and its failures (no
 * MatchDay login locally, say) landed in fin_sync_log as false production failures on the Data page.
 * Off Vercel, nothing writes fin_sync_log unless the run sets SYNC_LOG_LOCAL=1 on purpose (a backfill
 * that should leave a record). Every writer checks this. */
export const syncLogWritable = (): boolean => process.env.VERCEL === "1" || process.env.SYNC_LOG_LOCAL === "1";

export type RunResult<T> =
  | { ok: true; result: T }
  | { ok: false; error: string };

export async function runWithLog<T>(
  source: SourceName,
  triggeredBy: TriggeredBy,
  supabase: SupabaseClient,
  fn: (sb: SupabaseClient) => Promise<T>,
  toLogPatch: (result: T) => LogPatch,
  /** Called with the log row's id once it exists (a background run reports progress on it). */
  onLogRow?: (logId: string) => void,
): Promise<RunResult<T>> {
  if (!syncLogWritable()) {
    try {
      const result = await fn(supabase);
      console.info(`[sync-log] ${source}: local run, not logged (set SYNC_LOG_LOCAL=1 to log)`);
      return { ok: true, result };
    } catch (e) {
      const msg = `${e instanceof Error ? e.constructor.name : typeof e}: ${e instanceof Error ? e.message : String(e)}`;
      console.info(`[sync-log] ${source}: local run failed, not logged: ${msg}`);
      return { ok: false, error: msg };
    }
  }
  // Insert log row at start so a crash mid-sync still leaves a trace
  // (started_at set, completed_at + error_message stay null).
  const { data: logInsert, error: logErr } = await supabase
    .from("fin_sync_log")
    .insert({
      source,
      triggered_by: triggeredBy,
      started_at: new Date().toISOString(),
    })
    .select("id")
    .single();
  if (logErr || !logInsert) {
    return {
      ok: false,
      error: `Failed to create sync log row for ${source}: ${logErr?.message ?? "unknown"}`,
    };
  }
  const logId = logInsert.id as string;
  onLogRow?.(logId);

  // THE COMPLETION STAMP IS IN A `finally`. Previously it lived on both the happy path and the
  // catch, which is the same thing only while every exit goes through one of those two — a future
  // early `return` inside the try would have left a started-but-never-completed row that reads
  // identically to a crash. A row that never completes is indistinguishable from a step that ran
  // clean, and that ambiguity is what let a frozen sync sit unnoticed for eight days.
  let outcome: "ok" | "failed" = "failed";
  let patch: LogPatch = {};
  let out: RunResult<T>;
  try {
    const result = await fn(supabase);
    patch = toLogPatch(result);
    outcome = "ok";
    out = { ok: true, result };
  } catch (e) {
    // The error CLASS as well as the message — "TypeError: x is not a function" tells you where to
    // look; the message alone often does not. NEVER a token or credential: the message is whatever
    // the sync lib threw, and those libs throw sanitized text by contract (see calendarSync).
    const cls = e instanceof Error ? e.constructor.name : typeof e;
    const msg = e instanceof Error ? e.message : String(e);
    const carried = e && typeof e === "object" ? (e as { logPatch?: LogPatch }).logPatch : undefined;
    patch = { ...(carried ?? {}), error_message: `${cls}: ${msg}`.slice(0, 500) };
    out = { ok: false, error: `${cls}: ${msg}` };
  } finally {
    const { error: updateErr } = await supabase
      .from("fin_sync_log")
      .update({ completed_at: new Date().toISOString(), ...patch })
      .eq("id", logId);
    if (updateErr) {
      // Non-fatal either way: the sync's own outcome is not changed by a logging failure.
      console.warn(`fin_sync_log ${outcome}-update failed for ${source}/${logId}:`, updateErr.message);
    }
  }
  return out!;
}
