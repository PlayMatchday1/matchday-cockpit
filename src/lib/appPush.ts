// STAFF APP PUSH NOTIFICATIONS through the Expo push service (Ryan, 2026-10-30). Two events only:
//
//   player_chat     a player message that makes a Player Chats thread wait on a reply. Recipients:
//                   staff who can read Player Chats, scoped by THE LISTING'S RULE (crmScope): an
//                   unconfined account gets every thread, a confined account only threads assigned
//                   to someone in its city, and an unassigned thread reaches unconfined staff only.
//   match_at_risk   a match below its minimum 60 minutes before its auto-cancel time, once per
//                   match. Recipients: staff with Match Ops in the staff app (appAccess), scoped to
//                   the match's city (cityAllowed).
//
// Rules for both: never the person who caused the event; each staff member's own switch
// (app_push_prefs, no row = on); the admin kill switch per event (app_push_switches); every push
// logged in app_push_log with its Expo ticket, then its receipt; a token Expo reports as
// DeviceNotRegistered is deleted.
//
// The rules are pure and exported, so scripts/app-push-test.ts asserts them offline.

import type { SupabaseClient } from "@supabase/supabase-js";
import { confinedCity } from "./cityConfinement";
import { cityNameFor } from "./cityScope";
import { appAccess, cityAllowed } from "./appModel";
import { loadNeedsHuman, badgeCounts, openedSince, type BadgeStaff } from "./crmNeedsHuman";
import { withOpsLead } from "./opsLead";

export type PushEvent = "player_chat" | "match_at_risk" | "sync_stale";
/* sync_stale (migration 0247) is an alert to Ryan alone from the sync watchdog (lib/syncWatchdog.ts):
 * no personal switch column, only the admin kill switch. */
const PREF_COLUMN: Record<PushEvent, "player_chats" | "matches_at_risk" | null> = { player_chat: "player_chats", match_at_risk: "matches_at_risk", sync_stale: null };

/* A TEST-ONLY GATE: when set, real pushes reach these accounts and nobody else. It held every push to
 * Ryan while testing; lifted once build 2 was Ready (Ryan, 2026-10-30). */
export const PUSH_TEST_ONLY_EMAILS: readonly string[] | null = null;

export type StaffRow = {
  id: string; email: string;
  is_admin?: boolean | null; can_access_chats?: boolean | null; can_access_matchops?: boolean | null;
  is_city_manager?: boolean | null; is_service_account?: boolean | null; city_identifier?: string | null;
};

const notService = (u: StaffRow) => u.is_service_account !== true;

/** PURE. Player chat: who can read Player Chats AND whose listing scope holds this thread. */
export function chatRecipients(staff: StaffRow[], assigneeId: string | null): string[] {
  const assignee = assigneeId ? staff.find((u) => u.id === assigneeId) ?? null : null;
  return staff.filter(notService).filter((u) => {
    if (!(u.is_admin === true || u.can_access_chats === true)) return false;
    const city = confinedCity(u);
    const raw = typeof u.city_identifier === "string" ? u.city_identifier.trim() : "";
    if (!raw) return true;                       // unconfined: every thread
    if (!city || !assignee) return false;        // confined to an unknown city, or unassigned: never
    return assignee.city_identifier === city;    // the listing: assigned to someone in this city
  }).map((u) => u.id);
}

/** PURE. Match at risk: staff-app Match Ops access, and the match's city in scope. */
export function matchRecipients(staff: StaffRow[], liveCityName: string | null): string[] {
  return staff.filter(notService).filter((u) => {
    const a = appAccess(u, confinedCity(u));
    if (!a.canReadMatches) return false;
    return cityAllowed(a, a.scopeCity ? cityNameFor(a.scopeCity) : null, liveCityName);
  }).map((u) => u.id);
}

/** PURE. Never the person who caused it; then the test-only gate. */
export function finalRecipients(ids: string[], staff: StaffRow[], causedBy: string | null, testOnly: readonly string[] | null = PUSH_TEST_ONLY_EMAILS): string[] {
  const allowed = testOnly ? new Set(staff.filter((u) => testOnly.includes(u.email.toLowerCase())).map((u) => u.id)) : null;
  return [...new Set(ids)].filter((id) => id !== causedBy && (!allowed || allowed.has(id)));
}

/** PURE. "Jordan: Do you know what fields are open on Saturd" (first 80 characters). */
export function chatPushText(firstName: string | null, body: string): { title: string; body: string } {
  const text = body.replace(/\s+/g, " ").trim();
  return { title: "Player chat", body: `${firstName?.trim() || "Player"}: ${text.slice(0, 80)}` };
}

/** PURE. "Bob Jones Park Field 6 · 8:00 PM · 3 short". */
export function matchRiskText(name: string, wallStart: string, short: number): { title: string; body: string } {
  return { title: "Match at risk", body: `${name.trim()} · ${wallClockOf(wallStart)} · ${short} short` };
}

/** "8:00 PM" from the API's wall-clock startDate ("2026-10-30T20:00:00.000Z" reads as local 8 PM). */
export function wallClockOf(startDate: string): string {
  const m = /T(\d{2}):(\d{2})/.exec(startDate);
  if (!m) return "";
  const h = Number(m[1]);
  return `${h % 12 || 12}:${m[2]} ${h < 12 ? "AM" : "PM"}`;
}

export type RiskRow = { isCancelled: boolean; autoCanceled: boolean; autoCanceledMinutes: number | null; startDateUtc: string; cushion: number; capacity: number | null };

/** PURE. Below its minimum, and inside the hour before its auto-cancel time (not yet past it). */
export function atRiskNow(m: RiskRow, nowMs: number): boolean {
  if (m.isCancelled || !m.autoCanceled || m.capacity == null || !(m.cushion < 0)) return false;
  const start = Date.parse(m.startDateUtc);
  if (!Number.isFinite(start)) return false;
  const cancelAt = start - (m.autoCanceledMinutes ?? 0) * 60_000;
  return nowMs >= cancelAt - 60 * 60_000 && nowMs < cancelAt;
}

/** The badge for each recipient: the Needs a human count their Chats screen shows (crmNeedsHuman, the
 *  same source as /api/crm/threads/awaiting-count). Null when it cannot be read exactly: no badge is
 *  sent then, so the icon keeps the number it had. */
export async function badgesFor(sb: SupabaseClient, ids: string[]): Promise<Map<string, number> | null> {
  try {
    const staff = await sb.from("app_users").select("*").in("id", ids);
    if (staff.error) return null;
    const human = await loadNeedsHuman(sb);
    if (!human.exact) return null;
    // A chat a person has opened since the player last wrote is off their own badge (crmNeedsHuman).
    const opened = await openedSince(sb, human.threads, ids);
    return badgeCounts((staff.data ?? []).map((r) => withOpsLead(r as Record<string, unknown>)) as unknown as BadgeStaff[], human.threads, ids, opened);
  } catch { return null; }
}

/* THE BADGE EACH PERSON'S PHONE WAS LAST SENT (app_push_badges, migration 0289). Every push carries the
 * badge, and syncAppBadges sends a silent badge-only push when a person's count is no longer the number
 * on their icon: a chat answered or closed lowers it, and it clears to 0 when nothing needs a human.
 * Before 0289 is applied the table read fails and the sync does nothing. */
async function rememberBadges(sb: SupabaseClient, badges: Map<string, number>, ids: string[]): Promise<void> {
  const rows = ids.filter((id) => badges.has(id)).map((id) => ({ app_user_id: id, badge: badges.get(id)!, sent_at: new Date().toISOString() }));
  if (!rows.length) return;
  const up = await sb.from("app_push_badges").upsert(rows, { onConflict: "app_user_id" });
  if (up.error && !/app_push_badges/.test(up.error.message)) console.error(`[app-push] badge record failed: ${up.error.message}`);
}

/** PURE. Who needs a badge-only push: a registered device, and a count that is not the one last sent. */
export function badgesToSync(counts: Map<string, number>, lastSent: Map<string, number>): { id: string; badge: number }[] {
  return [...counts].filter(([id, n]) => lastSent.get(id) !== n).map(([id, badge]) => ({ id, badge }));
}

/** Run every minute from the auto-send tick. Silent: no title, no body, no sound. Not a notification, so
 *  it ignores the personal and admin push switches. Never throws. */
export async function syncAppBadges(sb: SupabaseClient): Promise<{ sent: number; skipped?: string }> {
  try {
    const toks = await sb.from("app_push_tokens").select("token, app_user_id");
    if (toks.error) return { sent: 0, skipped: `token read failed: ${toks.error.message}` };
    const rows = (toks.data ?? []) as { token: string; app_user_id: string }[];
    const ids = [...new Set(rows.map((r) => r.app_user_id))];
    if (!ids.length) return { sent: 0, skipped: "no registered devices" };
    const last = await sb.from("app_push_badges").select("app_user_id, badge").in("app_user_id", ids);
    if (last.error) return { sent: 0, skipped: `app_push_badges unreadable: ${last.error.message}` };
    const counts = await badgesFor(sb, ids);
    if (!counts) return { sent: 0, skipped: "count unreadable" };
    const due = badgesToSync(counts, new Map((last.data ?? []).map((r) => [String(r.app_user_id), Number(r.badge)])));
    if (!due.length) return { sent: 0 };
    const want = new Map(due.map((d) => [d.id, d.badge]));
    const messages = rows.filter((r) => want.has(r.app_user_id)).map((r) => ({ to: r.token, badge: want.get(r.app_user_id) }));
    for (let i = 0; i < messages.length; i += 100) {
      const r = await fetch(EXPO_SEND, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(messages.slice(i, i + 100)), signal: AbortSignal.timeout(5000) });
      if (!r.ok) return { sent: 0, skipped: `Expo HTTP ${r.status}` };
    }
    await rememberBadges(sb, want, [...want.keys()]);
    console.log(`[app-push] badge sync: ${due.length} people, ${messages.length} devices`);
    return { sent: messages.length };
  } catch (e) {
    console.error(`[app-push] badge sync failed: ${e instanceof Error ? e.message : String(e)}`);
    return { sent: 0, skipped: "failed" };
  }
}

/* ── SENDING ─────────────────────────────────────────────────────────────────────────────────── */

const EXPO_SEND = "https://exp.host/--/api/v2/push/send";
const EXPO_RECEIPTS = "https://exp.host/--/api/v2/push/getReceipts";

type Ticket = { status: "ok"; id: string } | { status: "error"; message?: string; details?: { error?: string } };

let logHasToken: boolean | null = null;
/** Whether app_push_log has the token column (needed to act on a receipt's DeviceNotRegistered). */
async function tokenColumn(sb: SupabaseClient): Promise<boolean> {
  if (logHasToken === null) logHasToken = !(await sb.from("app_push_log").select("token").limit(1)).error;
  return logHasToken;
}

let logHasReason: boolean | null = null;
/** Whether app_push_log has 0245's outcome and reason columns. */
async function reasonColumns(sb: SupabaseClient): Promise<boolean> {
  if (logHasReason === null) logHasReason = !(await sb.from("app_push_log").select("outcome, reason").limit(1)).error;
  return logHasReason;
}

/** A push that was considered and not sent, with why: one log row with no recipient and no ticket.
 *  Needs 0245's columns; without them it is only a console line. */
export async function logPushSkip(sb: SupabaseClient, event: PushEvent, subject: string, reason: string): Promise<void> {
  console.log(`[app-push] ${event} subject=${subject} SKIPPED ${reason}`);
  if (!(await reasonColumns(sb))) return;
  const ins = await sb.from("app_push_log").insert({ event, subject, dry_run: false, outcome: "skipped", reason: reason.slice(0, 300) });
  if (ins.error) console.error(`[app-push] skip log insert failed: ${ins.error.message}`);
}

export type SendResult = { event: PushEvent; skipped?: string; recipients: number; tokens: number; ok: number; errors: number; removed: number };

/**
 * Sends one notification to the given staff. Filters by the kill switch (unless a dry run), each
 * person's switch, and their tokens; logs every ticket; deletes a token at once when its ticket says
 * DeviceNotRegistered. Never throws: a push must never break the path that triggered it.
 */
export async function sendAppPush(sb: SupabaseClient, args: {
  event: PushEvent; subject: string; recipientIds: string[]; title: string; body: string;
  data: Record<string, unknown>; dryRun?: boolean;
  /** Why this push went out, logged on each row (needs 0245's columns; left off before it). */
  reason?: string;
}): Promise<SendResult> {
  const res: SendResult = { event: args.event, recipients: 0, tokens: 0, ok: 0, errors: 0, removed: 0 };
  try {
    if (!args.dryRun) {
      const sw = await sb.from("app_push_switches").select("enabled").eq("event", args.event).maybeSingle();
      if (sw.error) return { ...res, skipped: `switch read failed: ${sw.error.message}` };
      if (sw.data && sw.data.enabled === false) return { ...res, skipped: "turned off by an admin" };
    }
    if (args.recipientIds.length === 0) return { ...res, skipped: "no recipients" };
    const col = PREF_COLUMN[args.event];
    const off = new Set<string>();
    if (col) {
      const prefs = await sb.from("app_push_prefs").select(`app_user_id, ${col}`).in("app_user_id", args.recipientIds);
      if (prefs.error) return { ...res, skipped: `prefs read failed: ${prefs.error.message}` };
      for (const p of prefs.data ?? []) if ((p as Record<string, unknown>)[col] === false) off.add(String((p as Record<string, unknown>).app_user_id));
    }
    const ids = args.recipientIds.filter((id) => !off.has(id));
    res.recipients = ids.length;
    if (ids.length === 0) return { ...res, skipped: "everyone has this switched off" };
    const toks = await sb.from("app_push_tokens").select("token, app_user_id").in("app_user_id", ids);
    if (toks.error) return { ...res, skipped: `token read failed: ${toks.error.message}` };
    const rows = (toks.data ?? []) as { token: string; app_user_id: string }[];
    res.tokens = rows.length;
    if (rows.length === 0) return { ...res, skipped: "no registered devices" };
    const withToken = await tokenColumn(sb);
    const withReason = await reasonColumns(sb);
    const badges = await badgesFor(sb, ids);

    for (let i = 0; i < rows.length; i += 100) {
      const batch = rows.slice(i, i + 100);
      // Shown and heard (Ryan, 2026-10-30): default sound, high priority, interruption level active, and
      // the recipient's own waiting chat count as the badge.
      const messages = batch.map((r) => ({
        to: r.token, title: args.title, body: args.body, data: args.data,
        sound: "default", priority: "high", interruptionLevel: "active",
        ...(badges?.has(r.app_user_id) ? { badge: badges.get(r.app_user_id) } : {}),
      }));
      let tickets: Ticket[] = [];
      try {
        const r = await fetch(EXPO_SEND, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(messages), signal: AbortSignal.timeout(5000) });
        const j = (await r.json().catch(() => ({}))) as { data?: Ticket[]; errors?: { message?: string }[] };
        tickets = Array.isArray(j.data) ? j.data : batch.map(() => ({ status: "error", message: j.errors?.[0]?.message ?? `HTTP ${r.status}` }) as Ticket);
      } catch (e) {
        tickets = batch.map(() => ({ status: "error", message: e instanceof Error ? e.message : String(e) }) as Ticket);
      }
      const logRows = batch.map((r, k) => {
        const t = tickets[k] ?? ({ status: "error", message: "no ticket" } as Ticket);
        const dead = t.status === "error" && t.details?.error === "DeviceNotRegistered";
        if (t.status === "ok") res.ok++; else res.errors++;
        return {
          event: args.event, app_user_id: r.app_user_id, subject: args.subject, dry_run: !!args.dryRun,
          ticket_id: t.status === "ok" ? t.id : null, ticket_status: t.status,
          ticket_error: t.status === "error" ? [t.details?.error, t.message].filter(Boolean).join(": ").slice(0, 300) : null,
          token_removed: dead, ...(withToken ? { token: r.token } : {}),
          ...(withReason ? { outcome: "sent", reason: args.reason ?? null } : {}),
          _dead: dead ? r.token : null,
        };
      });
      for (const l of logRows) if (l._dead) { await sb.from("app_push_tokens").delete().eq("token", l._dead); res.removed++; }
      const ins = await sb.from("app_push_log").insert(logRows.map(({ _dead, ...rest }) => { void _dead; return rest; }));
      if (ins.error) console.error(`[app-push] log insert failed: ${ins.error.message}`);
    }
    if (badges && !args.dryRun) await rememberBadges(sb, badges, ids);
    console.log(`[app-push] ${args.event} subject=${args.subject}${args.dryRun ? " DRY RUN" : ""} recipients=${res.recipients} tokens=${res.tokens} ok=${res.ok} errors=${res.errors} removed=${res.removed}`);
  } catch (e) {
    console.error(`[app-push] ${args.event} failed: ${e instanceof Error ? e.message : String(e)}`);
    return { ...res, skipped: "failed" };
  }
  return res;
}

/** Reads Expo receipts for tickets older than a minute and not yet checked; acts on DeviceNotRegistered. */
export async function sweepReceipts(sb: SupabaseClient): Promise<{ checked: number; ok: number; errors: number; removed: number; pending: number }> {
  const out = { checked: 0, ok: 0, errors: 0, removed: 0, pending: 0 };
  const withToken = await tokenColumn(sb);
  const q = await sb.from("app_push_log").select(withToken ? "id, ticket_id, created_at, token" : "id, ticket_id, created_at")
    .eq("ticket_status", "ok").is("receipt_checked_at", null).lt("created_at", new Date(Date.now() - 60_000).toISOString()).limit(1000);
  if (q.error || !q.data?.length) return out;
  const rows = q.data as unknown as { id: number; ticket_id: string; created_at: string; token?: string }[];
  const r = await fetch(EXPO_RECEIPTS, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ ids: rows.map((x) => x.ticket_id) }), signal: AbortSignal.timeout(8000) });
  const j = (await r.json().catch(() => ({}))) as { data?: Record<string, { status: "ok" | "error"; message?: string; details?: { error?: string } }> };
  const now = new Date().toISOString();
  for (const row of rows) {
    const rc = j.data?.[row.ticket_id];
    // No receipt after a day means Expo will never have one; record that rather than ask forever.
    if (!rc) {
      if (Date.now() - Date.parse(row.created_at) > 24 * 3_600_000) await sb.from("app_push_log").update({ receipt_checked_at: now, receipt_status: "error", receipt_error: "no receipt from Expo within 24 hours" }).eq("id", row.id);
      else out.pending++;
      continue;
    }
    out.checked++;
    const dead = rc.status === "error" && rc.details?.error === "DeviceNotRegistered";
    if (rc.status === "ok") out.ok++; else out.errors++;
    if (dead && row.token) { await sb.from("app_push_tokens").delete().eq("token", row.token); out.removed++; }
    await sb.from("app_push_log").update({
      receipt_checked_at: now, receipt_status: rc.status,
      receipt_error: rc.status === "error" ? [rc.details?.error, rc.message].filter(Boolean).join(": ").slice(0, 300) : null,
      ...(dead && row.token ? { token_removed: true } : {}),
    }).eq("id", row.id);
  }
  return out;
}
