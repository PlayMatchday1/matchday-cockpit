import "server-only"; // no-op under --conditions=react-server
// LIVE MATCH ALERTS, the server half (migration 0296). Two passes, both run by the auto-send tick every
// minute, both safe to run late or twice:
//
//   findLiveReports   reads the last 15 minutes of player messages, and records one report per message
//                     that describes a live match problem from a player holding a spot in a match that is
//                     live now. The report's unique message id is the claim: a repeat is a no-op.
//   runLiveAlerts     for each open alert, the ONE step that is due (liveMatchAlert.nextAlertAction):
//                     a push, a close, or nothing. alert.push_count is the claim on a push.
//
// The match comes from our copy (mdapi_match_players, mdapi_matches), never from the production API: a
// spot booked since the copy's last sync is not found, and that message goes down the ordinary path.
// Before 0296 is applied every read here fails on a missing table and the pass says so and does nothing.

import type { SupabaseClient } from "@supabase/supabase-js";
import { sendAppPush, PUSH_TEST_ONLY_EMAILS } from "./appPush";
import { PUSH_LAUNCH_ISO } from "./appPushHumanRules";
import { humanSource } from "./crmNeedsHuman";
import {
  alertPushText, emergencyRoute, firstNameOf, HOSTING_WITHIN_MS, liveAudienceOf, liveKindOf, liveMatchFor, nextAlertAction, openedPushText, ryanCopiesOf, wallTime, RYAN_EMAIL,
  type AlertStaff, type LiveKind, type LiveMatch, type RyanCopies, type SentPush,
} from "./liveMatchAlert";

const SCAN_MS = 15 * 60e3;
const missingTable = (msg: string) => /crm_live_alert/.test(msg);

type Deps = { now: number; onlyEmails?: readonly string[] | null; launchMs?: number };
export type LivePassResult = { skipped?: string; reports?: number; alerts?: number; pushes?: number; closed?: number };

/** A player's matches that could be live now, from our copy. WAITING and cancelled rows are not spots. */
export async function playerLiveMatches(sb: SupabaseClient, playerId: number, now: number): Promise<LiveMatch[]> {
  const regs = await sb.from("mdapi_match_players").select("match_api_id, is_cancelled, paid_status").eq("user_id", playerId).is("deleted_at", null);
  if (regs.error) throw new Error(regs.error.message);
  const ids = [...new Set((regs.data ?? []).filter((r) => r.is_cancelled !== true && r.paid_status !== "WAITING").map((r) => Number(r.match_api_id)).filter(Number.isFinite))];
  if (!ids.length) return [];
  const out: LiveMatch[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const ms = await sb.from("mdapi_matches").select("api_id, field_title, city_identifier, start_date, start_date_utc, end_date_utc, is_cancelled")
      .in("api_id", ids.slice(i, i + 200))
      .gte("start_date_utc", new Date(now - 8 * 3600e3).toISOString()).lte("start_date_utc", new Date(now + 3 * 3600e3).toISOString());
    if (ms.error) throw new Error(ms.error.message);
    for (const m of ms.data ?? []) {
      const start = Date.parse(String(m.start_date_utc));
      const end = Date.parse(String(m.end_date_utc ?? ""));
      out.push({
        matchId: Number(m.api_id), fieldTitle: (m.field_title as string | null) ?? null, cityCode: (m.city_identifier as string | null) ?? null,
        startsAtMs: start, endsAtMs: Number.isFinite(end) && end > start ? end : start + 3600e3,
        startWall: wallTime(m.start_date as string | null), cancelled: m.is_cancelled === true,
      });
    }
  }
  return out;
}

/** The alert for a match, made if there is none. Null before 0296. */
async function alertFor(sb: SupabaseClient, m: LiveMatch, kind: LiveKind, nowMs: number): Promise<string | null> {
  const row = { env: "production", match_id: m.matchId, field_title: m.fieldTitle, city_code: m.cityCode, starts_at: new Date(m.startsAtMs).toISOString(), ends_at: new Date(m.endsAtMs).toISOString(), start_wall: m.startWall, kind };
  const ins = await sb.from("crm_live_alerts").insert(row).select("id").maybeSingle();
  if (!ins.error && ins.data) return ins.data.id as string;
  if (ins.error && ins.error.code !== "23505") throw new Error(ins.error.message);
  const cur = await sb.from("crm_live_alerts").select("id, closed_at").eq("env", "production").eq("match_id", m.matchId).maybeSingle();
  if (cur.error) throw new Error(cur.error.message);
  if (!cur.data) return null;
  // A NEW MESSAGE ON A CLOSED ITEM OPENS IT AGAIN, as a new item (Ryan, 2026-12-31): the match is still live
  // (this is only reached for a live match), so it starts over: nothing sent yet, nothing opened, not handled.
  if (cur.data.closed_at) {
    const re = await sb.from("crm_live_alerts").update({ closed_at: null, closed_reason: null, pushes: [], created_at: new Date(nowMs).toISOString(), kind }).eq("id", cur.data.id);
    if (re.error) throw new Error(re.error.message);
  }
  return cur.data.id as string;
}

export async function findLiveReports(sb: SupabaseClient, d: Deps): Promise<LivePassResult> {
  // Nothing from before launch is ever filed, so applying 0296 later cannot page anyone about an old night.
  const since = new Date(Math.max(d.now - SCAN_MS, d.launchMs ?? Date.parse(PUSH_LAUNCH_ISO))).toISOString();
  const m = await sb.from("crm_messages").select("id, thread_id, body, sent_at").eq("direction", "inbound").gte("sent_at", since).order("sent_at", { ascending: true }).limit(1000);
  if (m.error) throw new Error(m.error.message);
  const hits = ((m.data ?? []) as { id: string; thread_id: string; body: string | null; sent_at: string }[])
    .map((x) => ({ ...x, kind: liveKindOf(x.body ?? "") })).filter((x): x is typeof x & { kind: LiveKind } => x.kind != null);
  if (!hits.length) return { reports: 0 };
  const seen = await sb.from("crm_live_alert_reports").select("message_id").in("message_id", hits.map((h) => h.id));
  if (seen.error) return missingTable(seen.error.message) ? { skipped: "migration 0296 is not applied" } : Promise.reject(new Error(seen.error.message));
  const done = new Set((seen.data ?? []).map((r) => r.message_id as string));
  const todo = hits.filter((h) => !done.has(h.id));
  if (!todo.length) return { reports: 0 };
  const th = await sb.from("crm_threads").select("id, player_id").in("id", [...new Set(todo.map((h) => h.thread_id))]);
  if (th.error) throw new Error(th.error.message);
  const playerOf = new Map((th.data ?? []).map((t) => [t.id as string, (t.player_id as number | null) ?? null]));
  const matchesOf = new Map<number, LiveMatch[]>();
  let reports = 0;
  for (const h of todo) {
    const pid = playerOf.get(h.thread_id);
    if (pid == null) continue; // an unlinked chat: we can't say which match, so it takes the ordinary path
    if (!matchesOf.has(pid)) matchesOf.set(pid, await playerLiveMatches(sb, pid, d.now));
    // The window is judged at the moment the player wrote, so a tick that runs late still files it.
    const match = liveMatchFor(matchesOf.get(pid)!, Date.parse(h.sent_at));
    if (!match) continue;
    const alertId = await alertFor(sb, match, h.kind, d.now);
    if (!alertId) continue;
    const ins = await sb.from("crm_live_alert_reports").insert({ alert_id: alertId, thread_id: h.thread_id, message_id: h.id, kind: h.kind });
    if (ins.error) { if (ins.error.code === "23505") continue; throw new Error(ins.error.message); }
    reports++;
  }
  return { reports };
}

/** Staff as the alert order needs them: a real device (not a simulator's token) and their own switch. */
export async function loadAlertStaff(sb: SupabaseClient): Promise<AlertStaff[]> {
  const [u, t, p] = await Promise.all([
    sb.from("app_users").select("*"),
    sb.from("app_push_tokens").select("app_user_id, build_type"),
    sb.from("app_push_prefs").select("app_user_id, player_chats"),
  ]);
  if (u.error || t.error || p.error) throw new Error(u.error?.message ?? t.error?.message ?? p.error?.message);
  const device = new Set((t.data ?? []).filter((x) => !/^simulator/.test(String(x.build_type ?? ""))).map((x) => String(x.app_user_id)));
  const off = new Set((p.data ?? []).filter((x) => x.player_chats === false).map((x) => String(x.app_user_id)));
  return ((u.data ?? []) as Record<string, unknown>[]).map((r) => ({
    id: String(r.id), email: String(r.email ?? ""), full_name: (r.full_name as string | null) ?? null,
    is_city_manager: r.is_city_manager === true, is_service_account: r.is_service_account === true,
    city_identifier: (r.city_identifier as string | null) ?? null,
    hasDevice: device.has(String(r.id)), notificationsOn: !off.has(String(r.id)),
  }));
}

type AlertRow = { id: string; match_id: number; field_title: string | null; city_code: string | null; ends_at: string; start_wall: string; kind: LiveKind; created_at: string; push_count: number; pushes: (Partial<SentPush> & { at: string })[] | null };

/** The live alert setting and Ryan's copies, read together. A failed read is Ryan only with every copy on. */
export async function loadPushSettings(sb: SupabaseClient): Promise<{ ryanOnly: boolean; copies: RyanCopies }> {
  const cfg = await sb.from("crm_auto_send_config").select("*").maybeSingle();
  const row = (cfg.error ? null : cfg.data) as Record<string, unknown> | null;
  return { ryanOnly: liveAudienceOf(row?.live_alert_audience) === "ryan", copies: ryanCopiesOf(row) };
}

export async function runLiveAlerts(sb: SupabaseClient, d: Deps): Promise<LivePassResult> {
  const open = await sb.from("crm_live_alerts").select("id, match_id, field_title, city_code, ends_at, start_wall, kind, created_at, push_count, pushes").is("closed_at", null).limit(200);
  if (open.error) return missingTable(open.error.message) ? { skipped: "migration 0296 is not applied" } : Promise.reject(new Error(open.error.message));
  const alerts = (open.data ?? []) as AlertRow[];
  const out: LivePassResult = { alerts: alerts.length, pushes: 0, closed: 0 };
  if (!alerts.length) return out;
  const staff = await loadAlertStaff(sb);
  const { ryanOnly, copies } = await loadPushSettings(sb);
  const ryanId = staff.find((s) => s.email.toLowerCase() === RYAN_EMAIL && s.is_service_account !== true)?.id ?? null;
  const nameOf = new Map(staff.map((s) => [s.id, firstNameOf(s)]));
  const gate = d.onlyEmails === undefined ? PUSH_TEST_ONLY_EMAILS : d.onlyEmails;
  const allowed = gate ? new Set(staff.filter((s) => gate.includes(s.email.toLowerCase())).map((s) => s.id)) : null;
  const keep = (ids: string[]) => (allowed ? ids.filter((id) => allowed.has(id)) : ids);

  const human = humanSource(sb); // one read of the queue for every alert's badges
  for (const a of alerts) {
    const rep = await sb.from("crm_live_alert_reports").select("thread_id, message_id, created_at").eq("alert_id", a.id).order("created_at", { ascending: true });
    if (rep.error) throw new Error(rep.error.message);
    const reports = (rep.data ?? []) as { thread_id: string; message_id: string; created_at: string }[];
    const threadIds = [...new Set(reports.map((r) => r.thread_id))];
    if (!threadIds.length) continue;
    const sinceIso = a.created_at;
    const [reads, replies, closes] = await Promise.all([
      sb.from("crm_thread_reads").select("user_id, last_read_at").in("thread_id", threadIds).gt("last_read_at", sinceIso).order("last_read_at", { ascending: false }).limit(1),
      sb.from("crm_messages").select("id").in("thread_id", threadIds).eq("direction", "outbound").not("sent_by_user_id", "is", null).gt("sent_at", sinceIso).limit(1),
      sb.from("crm_thread_status_log").select("id").in("thread_id", threadIds).eq("action", "close").not("performed_by_user_id", "is", null).gt("performed_at", sinceIso).limit(1),
    ]);
    if (reads.error || replies.error || closes.error) throw new Error(reads.error?.message ?? replies.error?.message ?? closes.error?.message);
    const read = reads.data?.[0];
    // Rows written before 2026-12-31 carry no kind: each was an alert push.
    const pushes: SentPush[] = (a.pushes ?? []).map((p) => ({ kind: p.kind === "opened" ? "opened" : "alert", at: p.at, to: p.to ?? [], names: p.names ?? [], ok: p.ok !== false }));
    const act = nextAlertAction({
      endsAtMs: Date.parse(a.ends_at), pushes,
      lastOpen: read ? { atMs: Date.parse(read.last_read_at as string), userId: String(read.user_id), firstName: nameOf.get(String(read.user_id)) ?? "Someone" } : null,
      handled: (replies.data ?? []).length > 0 || (closes.data ?? []).length > 0,
    }, d.now);

    if (act.do === "close") {
      const c = await sb.from("crm_live_alerts").update({ closed_at: new Date(d.now).toISOString(), closed_reason: act.reason }).eq("id", a.id).is("closed_at", null);
      if (c.error) throw new Error(c.error.message);
      out.closed!++;
      continue;
    }
    if (act.do === "wait") continue;
    // THE CLAIM: only the tick that moves push_count on sends this step.
    const claim = await sb.from("crm_live_alerts").update({ push_count: a.push_count + 1 }).eq("id", a.id).eq("push_count", a.push_count).is("closed_at", null).select("id");
    if (claim.error) throw new Error(claim.error.message);
    if ((claim.data ?? []).length !== 1) continue;

    const route = emergencyRoute(staff, a.city_code, copies.live);
    const latest = reports[reports.length - 1];
    const subject = `live:${a.id}:${a.push_count + 1}`;
    const data = { kind: "player_chat", threadId: latest.thread_id, matchId: a.match_id, liveAlertId: a.id };
    let text: { title: string; body: string }, to: string[], reason: string;
    if (act.do === "opened") {
      // The others are told once who has it. The opener is not told what they just did.
      text = openedPushText({ owners: route.owners, kind: a.kind, fieldTitle: a.field_title, openerFirstName: act.by.firstName, openedAtMs: act.by.atMs });
      to = route.to.filter((id) => id !== act.by.userId);
      reason = `Live match alert: opened, match ${a.match_id}`;
    } else {
      // What the latest player said, read from the message itself and never stored again.
      const [msg, th] = await Promise.all([
        sb.from("crm_messages").select("body").eq("id", latest.message_id).maybeSingle(),
        sb.from("crm_threads").select("player_id").eq("id", latest.thread_id).maybeSingle(),
      ]);
      let playerFirst: string | null = null;
      if (th.data?.player_id != null) {
        const p = await sb.from("mdapi_users").select("first_name").eq("id", th.data.player_id).maybeSingle();
        playerFirst = (p.data?.first_name as string | null)?.trim() || null;
      }
      text = alertPushText({
        owners: route.owners, kind: a.kind, fieldTitle: a.field_title, startWall: a.start_wall,
        said: msg.data?.body ? { firstName: playerFirst, text: String(msg.data.body) } : null, players: threadIds.length, note: act.note,
      });
      to = route.to;
      reason = `Live match alert: ${a.kind} at match ${a.match_id}, push ${a.push_count + 1}`;
    }
    // Ryan only: the same words, the owner's name still first, to Ryan's phone and nobody else's.
    const recipients = keep(ryanOnly ? (ryanId ? [ryanId] : []) : to);
    const r = recipients.length ? await sendAppPush(sb, { event: "player_chat", subject, recipientIds: recipients, ...text, reason: ryanOnly ? `${reason} (Ryan only)` : reason, data, human }) : null;
    const sent: SentPush = { kind: act.do === "opened" ? "opened" : "alert", at: new Date(d.now).toISOString(), to, names: route.owners.map((o) => o.firstName), ok: !!r && r.ok > 0 };
    const w = await sb.from("crm_live_alerts").update({ pushes: [...pushes, sent] }).eq("id", a.id);
    if (w.error) throw new Error(w.error.message);
    out.pushes!++;
  }
  return out;
}

/** Chats covered by an open live alert: the ordinary Needs a person push stays quiet for them, so ten
 *  players writing about one match are one alert and not ten pushes. Empty before 0296. */
export async function liveAlertThreadIds(sb: SupabaseClient): Promise<Set<string>> {
  const open = await sb.from("crm_live_alerts").select("id").is("closed_at", null).limit(200);
  if (open.error || !(open.data ?? []).length) return new Set();
  const r = await sb.from("crm_live_alert_reports").select("thread_id").in("alert_id", (open.data ?? []).map((x) => x.id as string));
  return new Set(r.error ? [] : (r.data ?? []).map((x) => x.thread_id as string));
}

/** Whether one of these player messages was filed as a live report. False before 0296. */
export async function isLiveReported(sb: SupabaseClient, messageIds: readonly string[]): Promise<boolean> {
  if (!messageIds.length) return false;
  const r = await sb.from("crm_live_alert_reports").select("id").in("message_id", [...messageIds]).limit(1);
  return !r.error && (r.data ?? []).length > 0;
}

/** The match a hosting complaint is about: the latest one the player held a spot in that has ended, within
 *  72 hours before they wrote, not cancelled and NOT marked cut short (a marked match is credited, not an
 *  item for a person). Null when there is none. From our copy. */
export async function recentPlayedMatch(sb: SupabaseClient, playerId: number, writtenAtMs: number): Promise<LiveMatch | null> {
  const regs = await sb.from("mdapi_match_players").select("match_api_id, is_cancelled, paid_status").eq("user_id", playerId).is("deleted_at", null);
  if (regs.error) throw new Error(regs.error.message);
  const ids = [...new Set((regs.data ?? []).filter((r) => r.is_cancelled !== true && r.paid_status !== "WAITING").map((r) => Number(r.match_api_id)).filter(Number.isFinite))];
  if (!ids.length) return null;
  const found: LiveMatch[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const ms = await sb.from("mdapi_matches").select("api_id, field_title, city_identifier, start_date, start_date_utc, end_date_utc, is_cancelled")
      .in("api_id", ids.slice(i, i + 200)).gte("start_date_utc", new Date(writtenAtMs - HOSTING_WITHIN_MS - 3 * 3600e3).toISOString()).lte("start_date_utc", new Date(writtenAtMs).toISOString());
    if (ms.error) throw new Error(ms.error.message);
    for (const m of ms.data ?? []) {
      const start = Date.parse(String(m.start_date_utc)), end = Date.parse(String(m.end_date_utc ?? ""));
      const endsAtMs = Number.isFinite(end) && end > start ? end : start + 3600e3;
      if (m.is_cancelled === true || endsAtMs > writtenAtMs || writtenAtMs - endsAtMs > HOSTING_WITHIN_MS) continue;
      found.push({ matchId: Number(m.api_id), fieldTitle: (m.field_title as string | null) ?? null, cityCode: (m.city_identifier as string | null) ?? null, startsAtMs: start, endsAtMs, startWall: wallTime(m.start_date as string | null), cancelled: false });
    }
  }
  const latest = found.sort((a, b) => b.endsAtMs - a.endsAtMs)[0] ?? null;
  if (!latest) return null;
  const cut = await sb.from("match_cut_short").select("match_id").eq("env", "production").eq("match_id", latest.matchId).limit(1);
  if (cut.error) throw new Error(cut.error.message);
  return (cut.data ?? []).length ? null : latest;
}
