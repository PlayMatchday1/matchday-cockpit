/* A BLOCKED SUBSCRIPTIONS SYNC NEVER FAILS SILENTLY (Ryan, 2026-12-01).
 *
 * On 2026-12-01 the safety check (lib/subsBreaker.ts) refused every subscriptions run from 06:02 UTC on,
 * and nothing said so: Members by City kept showing "As of Dec 1, 05:47 UTC" over 85 members Stripe had
 * already ended, and the watchdog only speaks after 2 days without a clean run. Now:
 *   THE PAGE  Members by City reads the recent log rows for both subscriptions sources and, while the
 *             latest run of either was refused by the safety check, shows "Sync blocked since [time]:
 *             [reason]" (subsBlockState below, the one rule).
 *   THE PUSH  to Ryan (event sync_stale, the "Stopped syncs" switch), on the first refused run and once a
 *             day after while it stays refused. Sent from both subscriptions job routes right after the
 *             run is logged, and from the hourly watchdog as a backstop. One push per source, episode
 *             and day: the subject carries all three and app_push_log is checked first. */
import type { SupabaseClient } from "@supabase/supabase-js";
import { sendAppPush } from "./appPush";
import { isBlockedMessage, SYNC_BLOCKED_PREFIX } from "./subsBreaker";

export const SUBS_SOURCES = ["mdapi-subscriptions", "mdapi-subscriptions-current"] as const;
export type SubsSource = (typeof SUBS_SOURCES)[number];
export type SubsLogRow = { source: string; started_at: string; completed_at: string | null; error_message: string | null };
export type BlockState = { source: SubsSource; since: string; latest: string; reason: string; runs: number };

/** The reason as a person reads it: the safety check's own sentence, without the error class. */
export function blockReason(message: string): string {
  const m = message.replace(/^Error:\s*/, "");
  const i = m.indexOf(SYNC_BLOCKED_PREFIX);
  if (i >= 0) return m.slice(i + SYNC_BLOCKED_PREFIX.length).replace(/\s*\(blockedActiveOverwrites[^)]*\)\s*$/, "");
  const old = /would collapse (\d+) → (\d+) \((\d+)% drop/.exec(m);
  return old ? `members would drop ${old[1]} to ${old[2]} (${old[3]}%), over the 20% limit. Nothing was written.` : m.slice(0, 200);
}

/** Pure. rows: recent fin_sync_log rows, any order. Finished runs only; a run still going says nothing. */
export function subsBlockState(rows: SubsLogRow[], source: SubsSource): BlockState | null {
  const done = rows.filter((r) => r.source === source && (r.completed_at || r.error_message))
    .sort((a, b) => b.started_at.localeCompare(a.started_at));
  if (!done.length || !isBlockedMessage(done[0].error_message)) return null;
  let k = 0;
  while (k + 1 < done.length && isBlockedMessage(done[k + 1].error_message)) k++;
  return { source, since: done[k].started_at, latest: done[0].started_at, reason: blockReason(String(done[0].error_message)), runs: k + 1 };
}

/* WHAT THE PAGE SAYS (2026-12-01, after a Sync now was killed at Vercel's 120-second limit and the page kept
 * showing the 10:40 block above it). The NEWEST run of a source decides, finished or not: an unfinished run
 * older than CUT_OFF_AFTER_MS was cut off by the platform (the watchdog only stamps cron rows, so a manual one
 * stays open forever). A newer run of any outcome replaces the old line; only a blocked newest run is a block. */
export const CUT_OFF_AFTER_MS = 6 * 60_000; // past the longest route limit (300s)
export type SyncProblem =
  | ({ kind: "blocked" } & BlockState)
  | { kind: "failed"; source: SubsSource; at: string; reason: string }
  | { kind: "cut_off"; source: SubsSource; at: string; reason: string };

export function subsSyncProblem(rows: SubsLogRow[], source: SubsSource, nowMs = Date.now()): SyncProblem | null {
  const mine = rows.filter((r) => r.source === source).sort((a, b) => b.started_at.localeCompare(a.started_at));
  const settled = mine.filter((r) => r.completed_at || r.error_message || nowMs - Date.parse(r.started_at) > CUT_OFF_AFTER_MS);
  const top = settled[0];
  if (!top) return null;
  if (!top.completed_at && !top.error_message) {
    return { kind: "cut_off", source, at: top.started_at, reason: "it started and never finished; the platform stopped it at its time limit. Nothing was written." };
  }
  if (isBlockedMessage(top.error_message)) {
    const b = subsBlockState(settled.filter((r) => r.completed_at || r.error_message), source);
    return b ? { kind: "blocked", ...b } : null;
  }
  if (top.error_message && !top.error_message.startsWith("ADVISORY")) {
    return { kind: "failed", source, at: top.started_at, reason: top.error_message.replace(/^Error:\s*/, "").slice(0, 240) };
  }
  return null;
}

const LABEL: Record<SubsSource, string> = { "mdapi-subscriptions": "Nightly membership sync", "mdapi-subscriptions-current": "15-minute membership sync" };
const ALERT_EMAIL = "rmancuso@playmatchday.com";
const central = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** Never throws: an alert must never break the run that triggered it. */
export async function alertIfSubsBlocked(sb: SupabaseClient, source: SubsSource, now = new Date()): Promise<Record<string, unknown>> {
  try {
    const q = await sb.from("fin_sync_log").select("source, started_at, completed_at, error_message").eq("source", source)
      .order("started_at", { ascending: false }).limit(200);
    if (q.error) return { sent: false, why: `log read failed: ${q.error.message}` };
    const st = subsBlockState((q.data ?? []) as SubsLogRow[], source);
    if (!st) return { sent: false, why: "not blocked" };
    const day = now.toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
    const subject = `sync-blocked:${source}:${st.since}:${day}`;
    const seen = await sb.from("app_push_log").select("id").eq("event", "sync_stale").eq("subject", subject).limit(1);
    if (seen.error) return { sent: false, why: `push log read failed: ${seen.error.message}` };
    if (seen.data?.length) return { sent: false, why: "already sent for this block today" };
    const me = await sb.from("app_users").select("id").eq("email", ALERT_EMAIL).maybeSingle();
    if (me.error || !me.data) return { sent: false, why: me.error?.message ?? "no app user for the alert email" };
    const r = await sendAppPush(sb, {
      event: "sync_stale", subject, recipientIds: [String(me.data.id)],
      title: `${LABEL[source]} blocked`,
      body: `Since ${central(st.since)}: ${st.reason}`.slice(0, 220),
      data: { kind: "sync_blocked", source }, reason: `Safety check refused ${st.runs} run(s) of ${source}`,
    });
    return { sent: !r.skipped && r.ok > 0, result: r };
  } catch (e) {
    return { sent: false, why: e instanceof Error ? e.message : String(e) };
  }
}
