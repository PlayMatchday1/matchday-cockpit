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
import { subsBlockState, type SubsSource, type SubsLogRow } from "./subsBlockedRules";

export * from "./subsBlockedRules";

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
