"use client";

// Generic sync card for mdapi sources (mdapi_reviews,
// mdapi_subscriptions). Renders title, description, last-synced
// freshness from fin_sync_log, and a "Sync now" button.
//
// NOT used for Stripe — StripeApiSyncCard in StripeUploader.tsx has a
// Stripe-specific success-result block (charges fetched/skipped/etc.)
// that doesn't generalize. Visual styling here matches that card by
// convention but no shared code.

import { useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { isSyncAdvisory } from "@/lib/syncAdvisory";

type Source =
  | "mdapi-reviews"
  | "mdapi-subscriptions"
  | "mdapi-promocodes"
  | "mdapi-matches"
  | "mdapi-users"
  | "mdapi-users-lens-snapshot"
  | "membership-snapshots"
  | "play-installs"
  | "app-store-installs"
  | "google-calendar"
  | "firstmatch-ledger"
  | "manager-pay-recompute"
  | "membership-prices"
  | "telnyx-sms";

type LastSyncRow = {
  completed_at: string;
  started_at?: string;
  rows_imported: number | null;
  error_message: string | null;
};

type SyncResponseOk = {
  triggeredBy: "manual" | "cron";
  durationMs: number;
  ok: true;
  // unmappedCities is populated only by mdapi-users (raw city names
  // returned by the API that didn't normalize). Other sources leave
  // it undefined.
  result: {
    upserted?: number;
    fetched?: number;
    unmappedCities?: string[];
  };
};
type SyncResponseErr = {
  triggeredBy?: "manual" | "cron";
  durationMs?: number;
  ok: false;
  error: string;
};
/** A run started in the background (Sync now on Members, 2026-12-01): the card follows its log row. */
type SyncResponseBg = { ok: true; background: true; logId: string | null; expectedCalls: number | null; durationMs: number; triggeredBy: "manual" };
type SyncResponse = SyncResponseOk | SyncResponseErr | SyncResponseBg;
type Progress = { startedAt: number; calls: number | null; expected: number | null };
const POLL_MS = 4000;
const GIVE_UP_MS = 6 * 60_000;
const mmss = (ms: number) => { const t = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };

type Props = {
  title: string;
  description: string;
  source: Source;
  endpoint: string;
  // Optional helper text shown alongside the button, e.g. "~60 seconds".
  estimatedDuration?: string;
  // Set when a manual sync must not run: the button is disabled and this says why.
  disabledReason?: string;
};

function timeAgo(iso: string): string {
  const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

export default function SyncCard({
  title,
  description,
  source,
  endpoint,
  estimatedDuration,
  disabledReason,
}: Props) {
  const [lastSync, setLastSync] = useState<LastSyncRow | null>(null);
  const [lastSyncLoading, setLastSyncLoading] = useState(true);
  /* A NEWER RUN THAT NEVER FINISHED (2026-12-01). Sync now on Members was killed at Vercel's 120-second
   * limit: its log row has no completed_at, so the line above kept showing the 10:40 run's message as
   * if it were the latest. The newest row by start time is read too; when it is newer than the last
   * completed one and unfinished, the line says it is running or was cut off, and the older result is
   * labelled as the run before it. */
  const [newer, setNewer] = useState<{ started_at: string } | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SyncResponseOk | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [, setTick] = useState(0);
  useEffect(() => { if (!progress) return; const t = setInterval(() => setTick((n) => n + 1), 1000); return () => clearInterval(t); }, [progress]);

  /* FOLLOW A BACKGROUND RUN on its log row until it completes, fails or is plainly cut off. */
  async function follow(logId: string | null, expected: number | null) {
    const t0 = Date.now();
    setProgress({ startedAt: t0, calls: 0, expected });
    for (;;) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      const q = logId
        ? supabase.from("fin_sync_log").select("id, started_at, completed_at, api_calls, rows_imported, error_message").eq("id", logId).maybeSingle()
        : supabase.from("fin_sync_log").select("id, started_at, completed_at, api_calls, rows_imported, error_message").eq("source", source)
            .order("started_at", { ascending: false }).limit(1).maybeSingle();
      const { data, error: e } = await q;
      if (e) { setProgress(null); throw new Error(`Could not read the sync's progress: ${e.message}`); }
      const row = data as { id: string; started_at: string; completed_at: string | null; api_calls: number | null; rows_imported: number | null; error_message: string | null } | null;
      if (row && !logId) logId = row.id;
      const startedAt = row ? Date.parse(row.started_at) : t0;
      if (row?.completed_at) {
        setProgress(null);
        if (row.error_message && !isSyncAdvisory(row.error_message)) throw new Error(row.error_message);
        setResult({ ok: true, triggeredBy: "manual", durationMs: Date.parse(row.completed_at) - startedAt, result: { upserted: row.rows_imported ?? undefined } });
        return;
      }
      if (Date.now() - startedAt > GIVE_UP_MS) {
        setProgress(null);
        throw new Error("The sync started and never finished: it ran past its time limit and was stopped. Nothing after the cut-off was saved.");
      }
      setProgress({ startedAt, calls: row?.api_calls ?? 0, expected });
    }
  }

  // Fetch the most recent COMPLETED log row for this source. Skips
  // rows that are still running (completed_at IS NULL) so the
  // freshness display reflects actual data state, not transient
  // in-flight attempts.
  async function refreshLastSync() {
    setLastSyncLoading(true);
    const { data } = await supabase
      .from("fin_sync_log")
      .select("completed_at, started_at, rows_imported, error_message")
      .eq("source", source)
      .not("completed_at", "is", null)
      .order("completed_at", { ascending: false })
      .limit(1)
      .maybeSingle<LastSyncRow>();
    setLastSync(data ?? null);
    const top = await supabase.from("fin_sync_log").select("started_at, completed_at, error_message").eq("source", source)
      .order("started_at", { ascending: false }).limit(1).maybeSingle<{ started_at: string; completed_at: string | null; error_message: string | null }>();
    const t = top.data;
    setNewer(t && !t.completed_at && !t.error_message && (!data || t.started_at > (data.started_at ?? data.completed_at)) ? { started_at: t.started_at } : null);
    setLastSyncLoading(false);
  }

  useEffect(() => {
    refreshLastSync();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source]);

  async function handleSync() {
    setError(null);
    setResult(null);
    setSyncing(true);
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const token = sessionData.session?.access_token;
      if (!token) throw new Error("No active session — please sign in again.");

      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({}),
      });
      /* READ THE BODY AS TEXT FIRST. A function the platform kills (timeout, crash) answers with Vercel's
       * own plain-text page, "An error occurred...", and res.json() turned that into "Unexpected token 'A'"
       * (2026-12-01). Say what actually happened instead. */
      const text = await res.text();
      let json: SyncResponse | null = null;
      try { json = JSON.parse(text) as SyncResponse; } catch { json = null; }
      if (!json) {
        const what = res.status === 504
          ? "Sync now ran past its time limit and was stopped by Vercel (HTTP 504). Nothing after the cut-off was saved."
          : `Sync failed (HTTP ${res.status}): ${text.replace(/\s+/g, " ").trim().slice(0, 200) || "empty response"}`;
        throw new Error(what);
      }
      if (json.ok && "background" in json && json.background) {
        await follow(json.logId, json.expectedCalls);
        await refreshLastSync();
        window.dispatchEvent(new CustomEvent("fin-sync-log:refresh"));
        return;
      }
      if (!res.ok || !json.ok) {
        const msg =
          (!json.ok && "error" in json && json.error) ||
          `Sync failed (HTTP ${res.status})`;
        throw new Error(msg);
      }
      setResult(json as SyncResponseOk);
      await refreshLastSync();
      // The global RecentSyncsCard (in StripeUploader) listens for
      // this event so it can re-pull fin_sync_log without a hard
      // page refresh.
      window.dispatchEvent(new CustomEvent("fin-sync-log:refresh"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      await refreshLastSync();
    } finally {
      setSyncing(false);
    }
  }

  return (
    <section className="rounded-2xl border-[1.5px] border-cream-line bg-white p-5 shadow-md shadow-deep-green/10">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-base font-bold text-deep-green">{title}</h3>
          <p className="mt-1 text-xs text-deep-green/65">{description}</p>
          <p className="mt-1 text-[11px] text-deep-green/50">
            {newer && !lastSyncLoading ? (
              <span className="block text-coral">
                {Date.now() - Date.parse(newer.started_at) < 6 * 60_000
                  ? <>Sync running · started {timeAgo(newer.started_at)}</>
                  : <>Last sync CUT OFF · started {timeAgo(newer.started_at)} and never finished (it ran past its time limit)</>}
              </span>
            ) : null}
            {newer && !lastSyncLoading ? <span className="text-deep-green/45">Run before that: </span> : null}
            <FreshnessLine
              loading={lastSyncLoading}
              row={lastSync}
              estimatedDuration={estimatedDuration}
            />
          </p>
        </div>
        <button
          type="button"
          onClick={handleSync}
          disabled={syncing || !!disabledReason}
          title={disabledReason}
          className="rounded-md bg-mint px-4 py-2 text-sm font-bold text-deep-green transition hover:bg-mint-hover disabled:cursor-not-allowed disabled:opacity-50"
        >
          {syncing ? "Syncing…" : "Sync now"}
        </button>
      </div>

      {progress && (
        <div className="mt-3 rounded-md border border-cream-line bg-cream-soft/40 px-3 py-2 text-xs text-deep-green" data-testid="sync-progress">
          <b>Running</b> · {mmss(Date.now() - progress.startedAt)}
          {progress.calls != null ? ` · ${progress.calls}${progress.expected ? ` of about ${progress.expected}` : ""} requests` : ""}
          <span className="text-deep-green/55"> · you can leave this page; the sync keeps going</span>
        </div>
      )}

      {disabledReason && (
        <p className="mt-2 text-[11px] text-deep-green/55">{disabledReason}</p>
      )}

      {error && (
        <div className="mt-3 rounded-md border border-coral/40 bg-coral-soft px-3 py-2 text-xs text-coral">
          {error}
        </div>
      )}

      {result && result.ok && (
        <div className="mt-3 rounded-md border border-cream-line bg-cream-soft/40 p-3 text-xs text-deep-green">
          <div className="font-bold">
            {result.result?.upserted == null ? (
              <>✓ Refresh complete</>
            ) : (
              <>✓ Synced {result.result.upserted.toLocaleString()} rows</>
            )}
            <span className="font-normal text-deep-green/55">
              {" "}
              ({(result.durationMs / 1000).toFixed(1)}s)
            </span>
          </div>
        </div>
      )}

      {/* Unmapped-city warning. mdapi-users surfaces raw API city names
          that didn't normalize; an empty array means every city in the
          sync round-tripped to a canonical short code. A non-empty
          array means CITY_MAP in src/lib/cityNormalization.ts is
          missing entries — those users will bucket as null in the
          Cities → Users sub-tab until added. */}
      {result &&
        result.ok &&
        result.result?.unmappedCities &&
        result.result.unmappedCities.length > 0 && (
          <div className="mt-3 rounded-md border border-coral/40 bg-coral-soft p-3 text-xs text-coral">
            <div className="font-bold">
              ⚠ {result.result.unmappedCities.length} unmapped{" "}
              {result.result.unmappedCities.length === 1 ? "city" : "cities"}
            </div>
            <div className="mt-1 font-mono text-coral/85">
              {result.result.unmappedCities.join(", ")}
            </div>
            <div className="mt-1 text-coral/70">
              Add to CITY_MAP in src/lib/cityNormalization.ts so these
              users bucket correctly on the Users sub-tab.
            </div>
          </div>
        )}
    </section>
  );
}

function FreshnessLine({
  loading,
  row,
  estimatedDuration,
}: {
  loading: boolean;
  row: LastSyncRow | null;
  estimatedDuration?: string;
}) {
  if (loading) return <span>Loading…</span>;
  if (!row) {
    return (
      <span>
        Never synced{estimatedDuration ? ` · ${estimatedDuration} sync` : ""}
      </span>
    );
  }
  const ago = timeAgo(row.completed_at);
  if (row.error_message) {
    // An "ADVISORY (sync OK)" message means the run completed but with a
    // known limitation (e.g. mdapi-users createdAt-incremental mode).
    // Render amber with the full note, not a red failure.
    if (isSyncAdvisory(row.error_message)) {
      return (
        <span title={row.completed_at} className="text-deep-green/70">
          <span className="mr-1 rounded bg-gold-soft px-1.5 py-0.5 font-semibold text-deep-green ring-1 ring-inset ring-gold/50">
            Advisory
          </span>
          Last sync completed with advisory · {ago} · {row.error_message}
        </span>
      );
    }
    return (
      <span title={row.completed_at} className="text-coral">
        Last sync FAILED · {ago} · {row.error_message}
      </span>
    );
  }
  const rowsText =
    row.rows_imported != null
      ? ` · ${row.rows_imported.toLocaleString()} rows`
      : "";
  return (
    <span title={row.completed_at}>
      Last synced: {ago}
      {rowsText}
      {estimatedDuration ? ` · ${estimatedDuration} sync` : ""}
    </span>
  );
}
