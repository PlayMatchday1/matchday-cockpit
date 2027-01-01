import "server-only"; // no-op under --conditions=react-server
// THE AUTO-SEND TICK, every minute (/api/crm/auto-send/tick, cron only). In order:
//
//   1. If auto-send isn't live, cancel any hold still waiting.
//   2. A send that never finished stops blocking its thread and goes to a person.
//   3. Holds that have ended: stop, or apply the action and send (src/lib/aiDraftAuto.ts).
//   4. The kill switch.
//   5. Draft threads whose latest inbound is 30 seconds to 15 minutes old with no draft yet, so a burst
//      of texts gets one reply. The 15 minutes bounds the scan: a greeting stores no row, so it would
//      otherwise be looked at every minute forever. Anything missed falls back to the card.
//
// Shadow, the shipped state, runs 4 and 5 with the decision stored and nothing sent or written.

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { runDraft, type StoredAction } from "@/lib/aiDraftRun";
import { draftDataDeps } from "@/lib/aiDraftDeps";
import { FULL_EDITOR_ENV } from "@/lib/matchEnv";
import {
  badAutoSendReplies, decideAutoSend, decisionConfig, draftEligibility, isAutoSendLive, isStaffReply, KILL_MAX_BAD,
  handoffPlan, withFlag, isHandoffLine, ESCALATED_FLAG, staffOwnsChat, botQuestionReason,
  type AutoSendConfig, type DraftMsg, type DecisionResult,
} from "@/lib/aiDraftModel";
import { whatsappWindowExpired } from "@/lib/crmWindow";
import { processHold, type HoldRow } from "@/lib/aiDraftAuto";
import { tickSeesDrafts, type PriorDraft } from "@/lib/aiDraftPolicy";
import {
  applyDraftAction, guestCodeApiBody, staffConfirmedMembership, writeStatusFrom, AUTO_SEND_ACTOR, AUTO_SEND_SOURCE, type ActionDraft,
} from "@/lib/aiDraftAction";
import { createPromoWrite } from "@/lib/promoWrite";
import { liveGuestMembership, loadGuestPassFacts } from "@/lib/guestPassLoad";
import { decideGuestPass } from "@/lib/guestPass";
import { applyCreditAdjustment } from "@/lib/creditWrite";
import { liveCreditRefusal } from "@/lib/creditMatchServer";
import { recordWrite, supabaseLogStore } from "@/lib/changeLog";
import { sendPushNotificationToMany, type StoredSubscription } from "@/lib/webPush";
import { isAwaitingReply } from "@/lib/awaitingReply";
import { humanPushDue, humanPushPath, HUMAN_PUSH_WITHIN_MS } from "@/lib/crmAttention";
import { notifyAppNeedsHuman } from "@/lib/appPushHuman";
import { syncAppBadges } from "@/lib/appPush";
import { humanSource } from "@/lib/crmNeedsHuman";
import { loadAttention, strikeHoldingThreadIds } from "@/lib/crmAttentionLoad";
import { escalateAtMs, questionToSave, applySameAs, canExpire, type GroupRow } from "@/lib/botQuestions";
import { sortQuestions } from "@/lib/botTeach";
import { playerLiveMatches } from "@/lib/liveMatchAlertServer";
import { isWithinBusinessHours } from "@/lib/businessHours";
import { botHandbackPath } from "@/lib/botHandback";
import { writeThreadStatusLog } from "@/lib/crmThreadStatus";
import { finalRecipients, sendAppPush, logPushSkip, PUSH_TEST_ONLY_EMAILS, type StaffRow } from "@/lib/appPush";
import { arrivedAfterLaunch, PUSH_LAUNCH_ISO } from "@/lib/appPushHumanRules";
import { POST as sendPOST } from "@/app/api/crm/send/route";
import { LIVE_PLAYER_LINE, withOwner, ownerNameOf, chatRoute, botQuestionRoute, BOT_QUESTION_AGAIN_MS } from "@/lib/liveMatchAlert";
import { findLiveReports, runLiveAlerts, isLiveReported, loadAlertStaff, loadPushSettings } from "@/lib/liveMatchAlertServer";
import { pendingSinceOurs } from "@/lib/crmAutoCloseModel";

const ENV = FULL_EDITOR_ENV;
// WAIT FOR THE PLAYER TO FINISH (Ryan, 2026-12-10): 90 seconds of quiet after their LATEST message, so every new
// message restarts the wait; a message during the hold cancels it too (holdStopReason). Over 14 days to
// 2026-12-10, 30 of 91 gaps inside a run of messages were over 30 seconds and 13 were over 90.
export const DRAFT_AFTER_MS = 90e3;
const DRAFT_WITHIN_MS = 15 * 60e3;
const MAX_DRAFTS_PER_TICK = 5;
const STUCK_SENDING_MS = 10 * 60e3;
const KILL_NOTIFY_EMAIL = "rmancuso@playmatchday.com";
// "*": off_categories (0263) is read when it exists, and its absence is not an error.
const CONFIG_COLS = "*";
const HOLD_COLS = "id, thread_id, based_on_message_id, created_at, hold_until, draft_text, decision, action";
const MSG_COLS = "id, direction, body, sent_at, is_auto_reply, media_kind, template_name, sent_by_user_id, auto_sent_draft_id";

async function readConfig(sb: SupabaseClient): Promise<AutoSendConfig> {
  const r = await sb.from("crm_auto_send_config").select(CONFIG_COLS).maybeSingle();
  if (r.error || !r.data) throw new Error(r.error?.message ?? "crm_auto_send_config has no row");
  return r.data as AutoSendConfig;
}

export async function cancelAllHolds(sb: SupabaseClient, note: string): Promise<void> {
  const r = await sb.from("crm_ai_drafts").update({ hold_status: "cancelled", hold_note: note }).eq("hold_status", "holding");
  if (r.error) throw new Error(r.error.message);
}

// The reason goes first in the notes, where the card already shows them. At most 3 bullets, as always.
async function routeToHuman(sb: SupabaseClient, id: string, reason: string): Promise<void> {
  const cur = await sb.from("crm_ai_drafts").select("staff_notes").eq("id", id).maybeSingle();
  const notes = (cur.data?.staff_notes as string | null) ?? "";
  const flags = notes.match(/^\[flags: [^\]]*\]/)?.[0] ?? "";
  const bullets = notes.replace(/^\[flags: [^\]]*\]\s*/, "").split(/\n+/).filter(Boolean).slice(0, 2);
  const staff_notes = [flags, `- ${reason}`, ...bullets].filter(Boolean).join("\n");
  const r = await sb.from("crm_ai_drafts").update({ decision: "human", decision_reason: reason, staff_notes }).eq("id", id);
  if (r.error) console.error("[auto-send] route to human failed", r.error.message);
}

// SPAM IS MARKED DONE (Ryan, 2026-12-10): the same change Mark done makes (status, closed_at, the status log),
// by the bot, with no person (closed_by_user_id null), and into change_log. Only an open chat is closed, so a
// person who reopened it in the meantime wins. True when the chat is now closed.
export const SPAM_CLOSE_REASON = "Spam: marked done by the bot";
async function closeAsSpam(sb: SupabaseClient, threadId: string): Promise<boolean> {
  const at = new Date().toISOString();
  const read = async () => {
    const r = await sb.from("crm_threads").select("status, closed_at").eq("id", threadId).maybeSingle();
    if (r.error) throw new Error(r.error.message);
    return (r.data ?? {}) as Record<string, unknown>;
  };
  const res = await recordWrite(
    {
      env: "production", source: "crm-bot-spam", actorName: AUTO_SEND_ACTOR, actorEmail: AUTO_SEND_ACTOR, saveId: randomUUID(),
      matchId: null, matchName: null, method: "POST", path: `/api/crm/threads/${threadId}/status`, body: { thread_id: threadId, action: "close", reason: SPAM_CLOSE_REASON },
      keys: [], label: (k) => k, applied: (b, after) => b.status === "open" && after.status === "closed",
      changes: [{ key: "status", field: "Status", before: "Open", after: "Done (spam)" }],
    },
    {
      readResource: read,
      write: async () => {
        const u = await sb.from("crm_threads").update({ status: "closed", closed_at: at, closed_by_user_id: null }).eq("id", threadId).eq("status", "open");
        if (u.error) throw new Error(u.error.message);
      },
      now: () => at,
    },
    supabaseLogStore(),
  ).catch(() => null);
  if (!res || res.error || res.outcome !== "landed") return false;
  await writeThreadStatusLog(sb, { threadId, action: "close", performedByUserId: null, reason: SPAM_CLOSE_REASON });
  return true;
}

// The draft becomes the escalation line: no action (a hold that sends it must never move money), the
// flag first in the notes, the reason in the notes too. True when the row now carries the line.
async function escalateDraft(sb: SupabaseClient, id: string, why: string, line: string): Promise<boolean> {
  const cur = await sb.from("crm_ai_drafts").select("staff_notes").eq("id", id).maybeSingle();
  if (cur.error) return false;
  const notes = (cur.data?.staff_notes as string | null) ?? "";
  const r = await sb.from("crm_ai_drafts").update({
    draft_text: line, action: null, reply_without_action: null,
    decision: "auto_send", decision_reason: `Escalated: ${why}`, staff_notes: withFlag(notes, ESCALATED_FLAG),
    // A failed draft becomes a pending one carrying the line (the send route only sends a pending draft).
    outcome: "pending", error: null,
  }).eq("id", id).in("outcome", ["pending", "failed"]).select("id");
  return !r.error && (r.data ?? []).length === 1;
}

async function applyAutoAction(sb: SupabaseClient, d: HoldRow) {
  return applyDraftAction({
    threadId: d.thread_id,
    reasonPrefix: "Auto:",
    async loadDraft() {
      const r = await sb.from("crm_ai_drafts").select("id, thread_id, outcome, draft_text, action, action_status").eq("id", d.id).maybeSingle();
      if (r.error) throw new Error(r.error.message);
      return (r.data as ActionDraft | null) ?? null;
    },
    async threadPlayerId() {
      const r = await sb.from("crm_threads").select("player_id").eq("id", d.thread_id).maybeSingle();
      if (r.error) throw new Error(r.error.message);
      return (r.data?.player_id as number | null) ?? null;
    },
    // Nobody is looking: a membership refund is never automatic, whatever else lets it through.
    rightsRefusal: async (kind) => (kind === "refund_membership" ? "A membership refund is never automatic." : null),
    // A CREDIT (Ryan, 2026-12-31): the player's booking on that match re-read LIVE now. Still booked, booked
    // again, already credited, or a read that fails: no credit, and the chat goes to a person.
    creditPreflight: (action) => liveCreditRefusal(sb, action, d.id),
    // A GUEST CODE (Ryan 2026-11-08): every fact re-read now, the membership LIVE from MatchDay (one GET),
    // and the code made only if the answer is still "create". Anything else stops it before the write.
    async guestPreflight(playerId) {
      const [mem, t, m] = await Promise.all([
        liveGuestMembership(ENV, playerId),
        sb.from("crm_threads").select("phone_number").eq("id", d.thread_id).maybeSingle(),
        sb.from("crm_messages").select(MSG_COLS).eq("thread_id", d.thread_id).order("sent_at", { ascending: false }).limit(60),
      ]);
      if (mem == null || t.error || m.error) return { ok: false, error: "Guest passes: the membership or the thread couldn't be re-read, so no code was made." };
      const facts = await loadGuestPassFacts(sb, {
        playerId, threadPhone: (t.data?.phone_number as string | null) ?? null, accountConfirmed: true, now: Date.now(),
        membership: mem === "none" ? null : mem,
        staffConfirmed: staffConfirmedMembership(((m.data ?? []) as DraftMsg[]).filter(isStaffReply).map((x) => x.body ?? "")),
      });
      const a = decideGuestPass(facts);
      return a.kind === "create" ? { ok: true, code: a.code } : { ok: false, error: a.kind === "person" ? a.reason : `Guest passes: the check now says ${a.kind}, so no code was made.` };
    },
    async claim() {
      const r = await sb.from("crm_ai_drafts").update({ action_status: "applying", action_at: new Date().toISOString() }).eq("id", d.id).eq("outcome", "pending").is("action_status", null).select("id");
      if (r.error) throw new Error(r.error.message);
      return (r.data ?? []).length === 1;
    },
    async writeCredit({ playerId, deltaCents, expectedBeforeCents, reason }) {
      const r = await applyCreditAdjustment({
        env: ENV, playerId: String(playerId), deltaCents, expectedBeforeCents, reason, source: AUTO_SEND_SOURCE,
        actor: { email: AUTO_SEND_ACTOR, userId: AUTO_SEND_ACTOR },
      });
      return { status: writeStatusFrom(r.status, r.json), error: typeof r.json.error === "string" ? r.json.error : undefined };
    },
    // The same POST /admin/promocodes body the Promo Codes form sends (start the next whole minute, a year
    // long, PERCENT 100, 3 uses in total), through the same logged write.
    async writeGuestCode(code) {
      const r = await createPromoWrite({
        env: ENV, code, body: guestCodeApiBody(code, Date.now()), changeAfter: `${code} · 100% · 3 uses · guest passes`, source: AUTO_SEND_SOURCE, saveId: randomUUID(),
        actor: { canEditMatches: false, canManagePromos: true, email: AUTO_SEND_ACTOR, userId: AUTO_SEND_ACTOR },
      });
      return { status: writeStatusFrom(r.status, r.json), error: typeof r.json.error === "string" ? r.json.error : undefined };
    },
    async finish(status, draftText) {
      const r = await sb.from("crm_ai_drafts").update({ action_status: status, ...(draftText ? { draft_text: draftText } : {}) }).eq("id", d.id);
      if (r.error) throw new Error(r.error.message);
    },
  });
}

// The one path to a player with nobody at the keyboard: the send route, which checks the shape itself.
async function sendAuto(d: HoldRow, text: string): Promise<{ ok: boolean; error?: string }> {
  const res = await sendPOST(new Request("https://clubhouse.internal/api/crm/send", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.CRON_SECRET ?? ""}`, "content-type": "application/json" },
    body: JSON.stringify({ thread_id: d.thread_id, body: text, draft_id: d.id, auto_send: true }),
  }));
  if (res.ok) return { ok: true };
  const j = (await res.json().catch(() => ({}))) as { error?: unknown; send_error?: unknown };
  return { ok: false, error: String(j.send_error ?? j.error ?? `HTTP ${res.status}`).slice(0, 200) };
}

async function runDueHolds(sb: SupabaseClient, now: number): Promise<Record<string, number>> {
  const due = await sb.from("crm_ai_drafts").select(HOLD_COLS).eq("hold_status", "holding").lte("hold_until", new Date(now).toISOString()).limit(10);
  if (due.error) throw new Error(due.error.message);
  const tally: Record<string, number> = {};
  for (const d of (due.data ?? []) as (HoldRow & { action: StoredAction | null })[]) {
    const outcome = await processHold(d, {
      now: () => now,
      config: () => readConfig(sb),
      async thread(threadId) {
        const [t, m] = await Promise.all([
          sb.from("crm_threads").select("channel").eq("id", threadId).maybeSingle(),
          sb.from("crm_messages").select(MSG_COLS).eq("thread_id", threadId).order("sent_at", { ascending: false }).limit(60),
        ]);
        if (t.error || m.error) throw new Error(t.error?.message ?? m.error?.message);
        return { channel: (t.data?.channel as string) ?? "sms", msgs: ((m.data ?? []) as DraftMsg[]).reverse() };
      },
      async moveHold(id, from, to, note) {
        const r = await sb.from("crm_ai_drafts").update({ hold_status: to, ...(note ? { hold_note: note } : {}) }).eq("id", id).eq("hold_status", from).select("id");
        if (r.error) throw new Error(r.error.message);
        return (r.data ?? []).length === 1;
      },
      routeToHuman: (id, reason) => routeToHuman(sb, id, reason),
      applyAction: (row) => applyAutoAction(sb, row),
      send: sendAuto,
    }).catch(async (e: unknown) => {
      const msg = e instanceof Error ? e.message.slice(0, 200) : "unknown error";
      console.error("[auto-send] hold failed", d.id, msg);
      const note = `Auto-send stopped on an error, check the thread: ${msg}`;
      await sb.from("crm_ai_drafts").update({ hold_status: "failed", hold_note: note }).eq("id", d.id).in("hold_status", ["holding", "sending"]);
      await routeToHuman(sb, d.id, note);
      return "failed" as const;
    });
    tally[outcome] = (tally[outcome] ?? 0) + 1;
  }
  return tally;
}

async function sweepStuckSends(sb: SupabaseClient, now: number): Promise<void> {
  const stuck = await sb.from("crm_ai_drafts").select("id").eq("hold_status", "sending").lte("hold_until", new Date(now - STUCK_SENDING_MS).toISOString());
  for (const s of stuck.data ?? []) {
    const note = "A send never finished. It may or may not have gone out, check the thread.";
    await sb.from("crm_ai_drafts").update({ hold_status: "failed", hold_note: note }).eq("id", s.id).eq("hold_status", "sending");
    await routeToHuman(sb, s.id as string, note);
  }
}

// More than 3 auto-sends in an hour drew a complaint-shaped reply: stop, cancel the rest, say why, tell Ryan.
async function checkKillSwitch(sb: SupabaseClient, now: number): Promise<boolean> {
  const since = new Date(now - 3600e3).toISOString();
  const sent = await sb.from("crm_messages").select("thread_id, sent_at, auto_sent_draft_id, body").not("auto_sent_draft_id", "is", null).gte("sent_at", since);
  if (sent.error) throw new Error(sent.error.message);
  // THE ESCALATION LINE DOESN'T COUNT: a player answering it with "refund" or "no" is answering the problem
  // a person now owns, not saying the bot was wrong. Counting it would trip the switch on a busy night.
  const sentRows = ((sent.data ?? []) as { thread_id: string; sent_at: string; auto_sent_draft_id: string; body: string | null }[])
    .filter((r) => !isHandoffLine(r.body));
  if (sentRows.length <= KILL_MAX_BAD) return false;
  // Each auto-send's category decides whether "refund" counts (killReplyRx). A failed read counts every
  // word, the stricter reading.
  const cats = await sb.from("crm_ai_drafts").select("id, category").in("id", [...new Set(sentRows.map((r) => r.auto_sent_draft_id))]);
  const catById = new Map((cats.error ? [] : cats.data ?? []).map((d) => [d.id as string, (d.category as string | null) ?? null]));
  const rows = sentRows.map((r) => ({ thread_id: r.thread_id, sent_at: r.sent_at, category: catById.get(r.auto_sent_draft_id) ?? null }));
  const inbound = await sb.from("crm_messages").select("thread_id, sent_at, body").eq("direction", "inbound").in("thread_id", [...new Set(rows.map((r) => r.thread_id))]).gte("sent_at", since);
  if (inbound.error) throw new Error(inbound.error.message);
  const bad = badAutoSendReplies(rows, (inbound.data ?? []) as { thread_id: string; sent_at: string; body: string | null }[], now);
  if (bad <= KILL_MAX_BAD) return false;

  const reason = `Stopped automatically: ${bad} auto-sent replies in the last hour got a reply like "wrong", "no" or "refund" within 30 minutes.`;
  const at = new Date(now).toISOString();
  await recordWrite(
    {
      env: "production", source: "crm-auto-send", actorName: AUTO_SEND_ACTOR, actorEmail: null, saveId: randomUUID(), matchId: null, matchName: null,
      method: "PATCH", path: "/api/crm/auto-send/config", body: { enabled: false, reason: "kill switch", bad_replies: bad }, keys: [], label: (k) => k,
      applied: (_b, a) => a.enabled === false,
      changes: [{ key: "enabled", field: "Auto-send", before: "on", after: reason }],
    },
    {
      readResource: async () => ((await sb.from("crm_auto_send_config").select("enabled").maybeSingle()).data ?? {}) as Record<string, unknown>,
      write: async () => sb.from("crm_auto_send_config").update({ enabled: false, disabled_reason: reason, disabled_at: at, updated_at: at, updated_by_user_id: null }).eq("id", true),
      now: () => at,
    },
    supabaseLogStore(),
  );
  await cancelAllHolds(sb, reason);
  console.error(`[auto-send] kill switch tripped: ${reason}`);

  const u = await sb.from("app_users").select("id").ilike("email", KILL_NOTIFY_EMAIL).maybeSingle();
  const subs = u.data ? await sb.from("push_subscriptions").select("user_id, endpoint, p256dh, auth").eq("user_id", u.data.id) : null;
  if (subs?.data?.length) {
    await sendPushNotificationToMany(subs.data as StoredSubscription[], {
      title: "Auto-send stopped", body: reason, tag: "auto-send-kill", data: { route: "/match-ops/player-chats/auto-send-review" },
    }).catch((e: unknown) => console.error("[auto-send] push failed", e instanceof Error ? e.message : e));
  }
  return true;
}

// ONE PUSH PER THREAD PER INBOUND, 10 minutes after it landed in NEEDS A HUMAN with nothing sent. To the
// assignee, or all chat staff when unassigned. The marker is a change_log row keyed on the inbound id,
// written before the push, so a failed push isn't sent twice either.
async function notifyNeedsHuman(sb: SupabaseClient, now: number): Promise<number> {
  const COLS = "id, assigned_to_user_id, last_message_at, last_message_preview, last_message_direction, no_reply_needed_at, status, city_code";
  const open = await sb.from("crm_threads").select(COLS).eq("status", "open").eq("last_message_direction", "inbound").gte("last_message_at", new Date(now - HUMAN_PUSH_WITHIN_MS).toISOString());
  if (open.error) throw new Error(open.error.message);
  const rows = [...(open.data ?? [])] as { id: string; assigned_to_user_id: string | null; last_message_at: string; last_message_preview: string | null; last_message_direction: "inbound" | "outbound"; no_reply_needed_at: string | null; status: "open" | "closed"; city_code: string | null }[];
  const held = await strikeHoldingThreadIds(sb, now);
  const heldRows = held.length ? await sb.from("crm_threads").select(COLS).in("id", held).eq("status", "open").eq("last_message_direction", "outbound") : null;
  if (heldRows?.error) throw new Error(heldRows.error.message);
  rows.push(...((heldRows?.data ?? []) as typeof rows));
  const attention = await loadAttention(sb, rows.map((t) => ({ id: t.id, last_message_at: t.last_message_at, awaiting: isAwaitingReply(t) })));
  let sent = 0;
  for (const t of rows) {
    const a = attention.get(t.id);
    if (a?.section !== "human" || !a.inbound_id || !humanPushDue(Date.parse(a.entered_at), now)) continue;
    if (!arrivedAfterLaunch(a.entered_at)) continue; // nothing old pushes (appPushHumanRules)
    const path = humanPushPath(a.inbound_id);
    const seen = await sb.from("change_log").select("id").eq("endpoint", path).limit(1);
    if (seen.error) throw new Error(seen.error.message);
    if ((seen.data ?? []).length) continue;
    const at = new Date(now).toISOString();
    const logged = await recordWrite(
      {
        env: "production", source: "crm-human-push", actorName: "auto-send", actorEmail: null, saveId: randomUUID(), matchId: null, matchName: null,
        method: "POST", path, body: { thread_id: t.id, to: t.assigned_to_user_id ? "assignee" : "all chat staff" }, keys: [], label: (k) => k, applied: () => true,
        changes: [{ key: "push", field: "Needs a human push", before: "", after: a.reason ?? "" }],
      },
      { readResource: async () => ({}), write: async () => ({}), now: () => at },
      supabaseLogStore(),
    );
    if (!logged.logged) { console.error("[auto-send] push marker not written, not pushing", t.id); continue; }
    // The same people as the staff app's first push (Ryan, 2026-12-31): the assignee, else Deonna, with Ryan
    // copied unless he turned that off. City managers are not pushed an ordinary chat.
    const people = await loadAlertStaff(sb);
    const route = chatRoute(people, t.assigned_to_user_id, (await loadPushSettings(sb)).copies.chat);
    const recipients = route.to;
    const subs = recipients.length ? await sb.from("push_subscriptions").select("user_id, endpoint, p256dh, auth").in("user_id", recipients) : null;
    if (subs?.data?.length) {
      await sendPushNotificationToMany(subs.data as StoredSubscription[], {
        title: withOwner(ownerNameOf(route), "Needs a human"), body: a.reason ?? "A player is waiting.", tag: `human-${t.id}`,
        data: { thread_id: t.id, route: `/match-ops/player-chats?threadId=${encodeURIComponent(t.id)}` },
      }).catch((e: unknown) => console.error("[auto-send] push failed", e instanceof Error ? e.message : e));
      sent++;
    }
  }
  return sent;
}

// WHEN A PERSON LAST LET GO OF THE CHAT (Ryan, 2026-12-10): it was marked done (the latest close in
// crm_thread_status_log) or handed back to the bot (a change_log row at botHandbackPath). A failed read is
// treated as never: the bot then stays quiet wherever staff have replied, the cautious way round.
async function threadMarks(sb: SupabaseClient, threadId: string): Promise<{ doneAt: number | null; handbackAt: number | null }> {
  const [done, back] = await Promise.all([
    sb.from("crm_thread_status_log").select("performed_at").eq("thread_id", threadId).eq("action", "close").order("performed_at", { ascending: false }).limit(1).maybeSingle(),
    sb.from("change_log").select("created_at").eq("endpoint", botHandbackPath(threadId)).eq("outcome", "landed").order("created_at", { ascending: false }).limit(1).maybeSingle(),
  ]);
  const t = (x: unknown) => (typeof x === "string" && Number.isFinite(Date.parse(x)) ? Date.parse(x) : null);
  return { doneAt: done.error ? null : t(done.data?.performed_at), handbackAt: back.error ? null : t(back.data?.created_at) };
}

async function draftOneThread(sb: SupabaseClient, threadId: string, channel: string, now: number, apiKey: string, config: AutoSendConfig): Promise<string> {
  const deps = draftDataDeps({ supabase: sb, threadId, requestedBy: null, confinedCity: null, apiKey });
  const msgs = await deps.loadMessages();
  const elig = draftEligibility(msgs, channel, now);
  if (!elig.ok) return "skipped";
  // A PERSON HAS THIS CHAT: the bot stays out of it entirely, no draft and no line (Ryan, 2026-12-10).
  const staffOwns = staffOwnsChat(msgs, await threadMarks(sb, threadId));
  if (staffOwns) return "staff_owns";
  const any = await sb.from("crm_ai_drafts").select("requested_by_user_id, created_at, outcome").eq("based_on_message_id", elig.basedOn.id);
  if (any.error) throw new Error(any.error.message);
  const seen = tickSeesDrafts((any.data ?? []) as PriorDraft[], now);
  if (seen !== "draft") return seen;

  const live = isAutoSendLive(config);
  const effective = decisionConfig(config);
  const night = !isWithinBusinessHours(now);
  // A LIVE MATCH PROBLEM (Ryan, 2026-12-30): one of the player's unanswered messages was filed as a live
  // report (liveMatchAlertServer). The team is alerted by push; the player is told only that, once, and
  // nothing becomes a bot question.
  const liveReported = await isLiveReported(sb, pendingSinceOurs(msgs).map((m) => m.id).filter((x): x is string => typeof x === "string"));
  const store = async (id: string, d: DecisionResult) => {
    const r = await sb.from("crm_ai_drafts").update({ decision: d.decision, decision_reason: d.reason, decision_shadow: !live }).eq("id", id);
    if (r.error) throw new Error(r.error.message);
  };
  const lastInboundOf = (all: readonly DraftMsg[]) => [...all].reverse().find((m) => m.direction === "inbound");
  const hold = async (draftId: string) => {
    const h = await sb.from("crm_ai_drafts").update({ hold_status: "holding", hold_until: new Date(now + config.hold_minutes * 60e3).toISOString() }).eq("id", draftId);
    // One hold per thread (partial unique index). A second one waits for a person.
    if (h.error) await routeToHuman(sb, draftId, "Another auto-send is already waiting on this thread.");
  };

  // ONE RETRY (Ryan, 2026-12-10): a reply that failed a check is written once more with the reason, rather
  // than handing the player the escalation line. What still can't go out goes quietly to Bot Questions.
  const attempt = async (repairNote: string | null, regenerate: boolean): Promise<{ status: string; retry: string | null }> => {
    let decided = false;
    let retry: string | null = null;
    const result = await runDraft({
      ...deps, threadId, requestedBy: null, regenerate, now: () => now, hasKey: true, repairNote,
      async afterDraft({ draftId, output, context, msgs: all, linkMiss, guestPass, receipts }) {
        decided = true;
        const lastInbound = lastInboundOf(all);
        const windowClosed = whatsappWindowExpired(channel, lastInbound?.sent_at ?? null, now);
        const d = decideAutoSend(output, { context, guestPass, receipts, msgs: all, linkMiss, windowClosed, staffOwns }, effective);
        await store(draftId, d);
        if (!live) return;
        if (liveReported) {
          const why = "Live match problem: the team was alerted by push.";
          // Said once: a second message about the same problem gets no second line.
          const said = all.some((m) => m.direction === "outbound" && (m.body ?? "").trim() === LIVE_PLAYER_LINE && Date.parse(m.sent_at) > now - 6 * 3600e3);
          if (said || windowClosed || staffOwns) { await routeToHuman(sb, draftId, why); return; }
          const set = await escalateDraft(sb, draftId, why, LIVE_PLAYER_LINE);
          if (!set) { await routeToHuman(sb, draftId, `${why} (the line to the player couldn't be set up, nothing was sent)`); return; }
          await hold(draftId);
          return;
        }
        // A BOT QUESTION STILL ANSWERS: the question goes to Bot Questions for review whatever happens to the reply.
        const recordQuestion = (why: string) => lastInbound ? openBotQuestion(sb, {
          threadId, draftId, basedOnMessageId: lastInbound.id, now,
          question: output.bot_question?.question || why.replace(/^Bot question:\s*/, ""),
          bestGuess: output.bot_question?.best_guess || output.reply || null,
          checked: output.bot_question?.checked || null,
        }).catch((e: unknown) => console.error("[auto-send] bot question not recorded", e instanceof Error ? e.message.slice(0, 160) : e)) : Promise.resolve();
        if (d.decision !== "human") {
          if (output.next_step === "bot_question") await recordQuestion(botQuestionReason(output.bot_question ?? null));
          await hold(draftId);
          return;
        }
        const plan = handoffPlan(output, d, { windowClosed, staffOwns, night, agentOff: !!config.off_categories?.includes(output.category) });
        if (plan?.kind === "escalate") {
          // ESCALATE, ONLY FOR RYAN'S FIVE: the draft becomes the fixed line (the night line in closed hours), with
          // no action, and goes out through the same hold and send as any auto-send.
          const esc = await escalateDraft(sb, draftId, plan.why, plan.line);
          if (!esc) { await routeToHuman(sb, draftId, `${plan.why} (the escalation line couldn't be set up, nothing was sent)`); return; }
          await hold(draftId);
          return;
        }
        if (plan?.kind === "spam") {
          // SPAM (Ryan, 2026-12-10): nothing goes out, and the chat is marked done like a person's Mark done.
          await routeToHuman(sb, draftId, plan.why);
          const closed = await closeAsSpam(sb, threadId);
          if (!closed) console.error(`[auto-send] spam chat ${threadId} not marked done`);
          return;
        }
        if (plan?.kind === "bot_question" && repairNote == null && output.next_step !== "bot_question") {
          retry = d.reason; // the check that stopped it; written again below
          await routeToHuman(sb, draftId, `${d.reason} (writing it again)`);
          return;
        }
        if (plan?.kind === "bot_question") await recordQuestion(plan.why);
        await routeToHuman(sb, draftId, plan?.why ?? d.reason);
      },
    });
    if (result.status === "failed" && result.draft_id && !decided) {
      const reason = `The draft failed a check: ${result.message}`;
      await store(result.draft_id, { decision: "human", reason });
      if (live && repairNote == null) retry = reason;
      else if (live) {
        // STILL NO SENDABLE ANSWER after the retry: nothing goes to the player (no escalation line), the chat goes
        // to a person and the question to Bot Questions.
        const lastIn = lastInboundOf(msgs);
        if (lastIn) await openBotQuestion(sb, { threadId, draftId: result.draft_id, basedOnMessageId: lastIn.id, now, question: `The bot couldn't write an answer it could send (${result.message})`, bestGuess: null, checked: null })
          .catch((e: unknown) => console.error("[auto-send] bot question not recorded", e instanceof Error ? e.message.slice(0, 160) : e));
        await routeToHuman(sb, result.draft_id, reason);
      }
    }
    return { status: result.status, retry };
  };

  const first = await attempt(null, (any.data ?? []).length > 0);
  if (!first.retry) return first.status;
  const second = await attempt(first.retry, true);
  return `retried_${second.status}`;
}

export async function runAutoSendTick(sb: SupabaseClient): Promise<Record<string, unknown>> {
  const now = Date.now();
  const out: Record<string, unknown> = {};
  let config = await readConfig(sb);
  out.live = isAutoSendLive(config);
  out.shadow = config.shadow;

  if (!isAutoSendLive(config)) await cancelAllHolds(sb, "Auto-send is off.");
  await sweepStuckSends(sb, now);
  // BOT QUESTIONS: mark the ones a person answered in the chat. Isolated:
  // before 0277 is applied the table isn't there, and that must never stop the tick.
  out.bot_questions = await processBotQuestions(sb).catch((e: unknown) => {
    console.error("[auto-send] bot questions failed", e instanceof Error ? e.message.slice(0, 200) : e);
    return "error";
  });
  if (isAutoSendLive(config)) {
    if (await checkKillSwitch(sb, now)) {
      out.killed = true;
      config = await readConfig(sb);
    } else {
      out.holds = await runDueHolds(sb, now);
    }
  }

  // LIVE MATCH ALERTS: file new reports, then take the one step each open alert is due. Isolated: before 0296
  // the tables aren't there, and neither that nor a failed push may stop the tick.
  out.live = await findLiveReports(sb, { now }).then(async (found) => ({ found, alerts: await runLiveAlerts(sb, { now }) })).catch((e: unknown) => {
    console.error("[auto-send] live match alerts failed", e instanceof Error ? e.message.slice(0, 200) : e);
    return "error";
  });

  out.pushed = await notifyNeedsHuman(sb, now).catch((e: unknown) => {
    console.error("[auto-send] needs-human push failed", e instanceof Error ? e.message.slice(0, 200) : e);
    return "error";
  });

  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  /* THE STAFF APP'S PUSH runs LAST, after this tick's drafts, so a thread its draft just sent to a
   * person pushes now rather than a minute later (appPushHuman). Isolated: it never fails the tick. */
  const appPush = async () => {
    const human = humanSource(sb); // the pushes and the badge sync count from one read of the queue
    const r = await notifyAppNeedsHuman(sb, Date.now(), { hasModelKey: !!apiKey, human }).catch((e: unknown) => {
      console.error("[auto-send] app needs-human push failed", e instanceof Error ? e.message.slice(0, 200) : e);
      return null;
    });
    // The icon badge follows the Needs a human count down as well as up (appPush.syncAppBadges).
    const sync = await syncAppBadges(sb, human);
    if (sync.skipped && sync.skipped !== "no registered devices") console.log(`[auto-send] badge sync skipped: ${sync.skipped}`);
    if (!r) return "error";
    const tally: Record<string, number> = {};
    for (const x of r) tally[x.action] = (tally[x.action] ?? 0) + 1;
    return tally;
  };
  if (!apiKey) return { ...out, drafts: "no key", app_push: await appPush() };
  const threads = await sb.from("crm_threads").select("id, channel")
    .eq("status", "open").eq("last_message_direction", "inbound")
    .gte("last_message_at", new Date(now - DRAFT_WITHIN_MS).toISOString())
    .lte("last_message_at", new Date(now - DRAFT_AFTER_MS).toISOString())
    .order("last_message_at", { ascending: true }).limit(MAX_DRAFTS_PER_TICK * 3);
  if (threads.error) throw new Error(threads.error.message);
  const settled = await Promise.allSettled(((threads.data ?? []) as { id: string; channel: string }[]).slice(0, MAX_DRAFTS_PER_TICK).map((t) => draftOneThread(sb, t.id, t.channel ?? "sms", now, apiKey, config)));
  const tally: Record<string, number> = {};
  for (const s of settled) {
    const k = s.status === "fulfilled" ? s.value : "error";
    tally[k] = (tally[k] ?? 0) + 1;
    if (s.status === "rejected") console.error("[auto-send] draft failed", s.reason instanceof Error ? s.reason.message.slice(0, 200) : s.reason);
  }
  out.drafts = tally;
  out.app_push = await appPush();
  return out;
}

// ── bot questions (Ryan, 2026-11-29) ─────────────────────────────────────────────────────────────

type OpenArgs = { threadId: string; draftId: string; basedOnMessageId: string; now: number; question: string; bestGuess: string | null; checked: string | null };
// EVERY QUESTION IS RECORDED (Ryan, 2026-12-30): a chat can hold several open questions, one per player
// message (0296). Before 0296 the old one-per-chat index still refuses the second: that is logged as an
// error with the chat, never swallowed.
async function openBotQuestion(sb: SupabaseClient, a: OpenArgs): Promise<void> {
  const dup = await sb.from("crm_bot_questions").select("id").eq("based_on_message_id", a.basedOnMessageId).eq("status", "open").limit(1);
  if (!dup.error && (dup.data ?? []).length) return; // this player message already has its question
  const ins = await sb.from("crm_bot_questions").insert({
    thread_id: a.threadId, draft_id: a.draftId, based_on_message_id: a.basedOnMessageId,
    question: questionToSave(a.question) || "The bot didn't know how to answer this.",
    best_guess: a.bestGuess ? questionToSave(a.bestGuess).slice(0, 600) : null,
    checked: a.checked ? questionToSave(a.checked) : null,
    escalate_at: new Date(escalateAtMs(a.now)).toISOString(),
  }).select("id, question").maybeSingle();
  if (ins.error) {
    if (ins.error.code === "23505") {
      console.error(`[auto-send] a second bot question on chat ${a.threadId} was refused by the old one-per-chat index: apply migration 0296`);
      return;
    }
    throw new Error(ins.error.message);
  }
  await pushBotQuestion(sb, a.threadId, (ins.data?.question as string) ?? a.question);
}

// THE PUSH (frame 22234:339): "Bot question · Dana Kim, Houston" / "Can a guest use the free first match?
// Tap to answer." To Ryan only, through the same staff app push (his own switch, the kill switch).
// Ryan and Deonna (Ryan, 2026-12-31). `again`: the question is still open 3 hours on, and Ryan alone is reminded.
export async function pushBotQuestion(sb: SupabaseClient, threadId: string, question: string, again = false, questionId: string = threadId): Promise<void> {
  const [people, t] = await Promise.all([loadAlertStaff(sb), sb.from("crm_threads").select("player_id, phone_number").eq("id", threadId).maybeSingle()]);
  if (t.error) throw new Error(t.error.message);
  const rows = people.map((u) => ({ id: u.id, email: u.email })) as StaffRow[];
  const ids = finalRecipients(botQuestionRoute(people, again).to, rows, null, PUSH_TEST_ONLY_EMAILS);
  let name = `Number ending ${String(t.data?.phone_number ?? "").replace(/\D/g, "").slice(-4)}`, city = "";
  if (t.data?.player_id != null) {
    const p = await sb.from("mdapi_users").select("first_name, last_name, preferable_city_normalized").eq("id", t.data.player_id).maybeSingle();
    const full = [p.data?.first_name, p.data?.last_name].map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean).join(" ");
    if (full) name = full;
    city = (p.data?.preferable_city_normalized as string | null)?.trim() ?? "";
  }
  const q = question.trim();
  const subject = again ? `${questionId}:bot-question:again` : `${threadId}:bot-question`;
  const sent = await sendAppPush(sb, {
    event: "player_chat", subject, recipientIds: ids,
    title: `Ryan: bot question${again ? " still open" : ""} · ${name}${city ? `, ${city}` : ""}`, body: `${q}${/[?.!]$/.test(q) ? "" : "."} ${again ? "Open for 3 hours. Tap to answer." : "Tap to answer."}`,
    reason: `Bot question${again ? ", still open after 3 hours" : ""}: ${q.slice(0, 120)}`, data: { kind: "player_chat", threadId },
  });
  // A reminder that reached no device is still recorded, so it is not tried again every minute.
  if (again && sent.skipped) await logPushSkip(sb, "player_chat", subject, sent.skipped);
}

// EVERY TICK: a question a person has replied to is marked answered (not saved: only the tick box saves).
// NO ESCALATION ON A TIMER (Ryan, 2026-12-10): the bot already answered with its best grounded reply, and the
// question waits in Bot Questions for review however long it takes.
async function processBotQuestions(sb: SupabaseClient): Promise<Record<string, number>> {
  const tally: Record<string, number> = {};
  const open = await sb.from("crm_bot_questions").select("id, thread_id, created_at").in("status", ["open", "escalated"]).is("answered_at", null).limit(200);
  if (open.error) throw new Error(open.error.message);
  for (const q of (open.data ?? []) as { id: string; thread_id: string; created_at: string }[]) {
    const reply = await sb.from("crm_messages").select("id, sent_by_user_id, sent_at").eq("thread_id", q.thread_id).eq("direction", "outbound")
      .not("sent_by_user_id", "is", null).gt("sent_at", q.created_at).order("sent_at", { ascending: true }).limit(1).maybeSingle();
    if (reply.error) throw new Error(reply.error.message);
    if (!reply.data) continue;
    const u = await sb.from("crm_bot_questions").update({ status: "answered", answered_at: reply.data.sent_at, answered_by_user_id: reply.data.sent_by_user_id, sent_message_id: reply.data.id })
      .eq("id", q.id).is("answered_at", null);
    if (u.error) throw new Error(u.error.message);
    tally.answered_in_chat = (tally.answered_in_chat ?? 0) + 1;
  }
  const now = Date.now();
  // STILL OPEN AFTER 3 HOURS: Ryan is pushed once more (Ryan, 2026-12-31). Never for a question from before
  // launch, and once per question: the push log under its subject is the record.
  for (const q of await stillOpenAfter3h(sb, now)) {
    await pushBotQuestion(sb, q.thread_id, q.question, true, q.id).catch((e: unknown) => console.error("[auto-send] bot question reminder failed", e instanceof Error ? e.message.slice(0, 160) : e));
    tally.reminded = (tally.reminded ?? 0) + 1;
  }
  // 0296 from here on. Before it is applied these reads fail on a missing column and the pass stops quietly.
  // EXPIRED: a question about one match, once that match is over. Kept, listed apart, never deleted.
  const exp = await sb.from("crm_bot_questions").update({ status: "expired", closed_at: new Date(now).toISOString() }).eq("status", "open").not("match_ends_at", "is", null).lt("match_ends_at", new Date(now).toISOString()).select("id");
  if (exp.error) return tally;
  if ((exp.data ?? []).length) tally.expired = (exp.data ?? []).length;

  // SORT THE NEW ONES: which asks the same thing as one already open, and which is about one match only.
  const all = await sb.from("crm_bot_questions").select("id, thread_id, question, group_id, group_checked_at, created_at").eq("status", "open").order("created_at", { ascending: true }).limit(120);
  if (all.error) return tally;
  const rows = (all.data ?? []) as (GroupRow & { thread_id: string; question: string; group_checked_at: string | null })[];
  const fresh = rows.filter((r) => !r.group_checked_at).slice(0, 40);
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (!fresh.length || !apiKey) return tally;
  const freshIds = new Set(fresh.map((r) => r.id));
  // Stamped FIRST, so a model call that fails is not made again every minute. Unsorted is ungrouped: never merged.
  const stamp = await sb.from("crm_bot_questions").update({ group_checked_at: new Date(now).toISOString() }).in("id", [...freshIds]);
  if (stamp.error) throw new Error(stamp.error.message);
  const sorted = await sortQuestions(apiKey, rows.map((r) => ({ id: r.id, question: r.question, is_new: freshIds.has(r.id) })));
  for (const [id, groupId] of applySameAs(rows, sorted.sameAs)) {
    const u = await sb.from("crm_bot_questions").update({ group_id: groupId }).eq("id", id).eq("status", "open");
    if (u.error) throw new Error(u.error.message);
    tally.grouped = (tally.grouped ?? 0) + 1;
  }
  for (const id of sorted.oneMatchIds) {
    const q = rows.find((r) => r.id === id);
    if (!q || !canExpire(q.created_at)) continue;
    // The match it is about: the one the player holds a spot in around the time they asked. None found: a day.
    const asked = Date.parse(q.created_at);
    let endsAt = asked + 24 * 3600e3, matchId: number | null = null;
    const t = await sb.from("crm_threads").select("player_id").eq("id", q.thread_id).maybeSingle();
    if (t.data?.player_id != null) {
      const near = (await playerLiveMatches(sb, t.data.player_id as number, asked).catch(() => [])).filter((m) => !m.cancelled).sort((a, b) => Math.abs(a.startsAtMs - asked) - Math.abs(b.startsAtMs - asked))[0];
      if (near) { endsAt = near.endsAtMs; matchId = near.matchId; }
    }
    const u = await sb.from("crm_bot_questions").update({ match_id: matchId, match_ends_at: new Date(endsAt).toISOString() }).eq("id", id).eq("status", "open");
    if (u.error) throw new Error(u.error.message);
    tally.one_match = (tally.one_match ?? 0) + 1;
  }
  return tally;
}

/** Open bot questions asked after launch, at least 3 hours ago, that Ryan has not been reminded of yet. */
export async function stillOpenAfter3h(sb: SupabaseClient, now: number, launchMs: number = Date.parse(PUSH_LAUNCH_ISO)): Promise<{ id: string; thread_id: string; question: string }[]> {
  const r = await sb.from("crm_bot_questions").select("id, thread_id, question, created_at").eq("status", "open")
    .gte("created_at", new Date(launchMs).toISOString()).lte("created_at", new Date(now - BOT_QUESTION_AGAIN_MS).toISOString()).limit(50);
  if (r.error) throw new Error(r.error.message);
  const out: { id: string; thread_id: string; question: string }[] = [];
  for (const q of (r.data ?? []) as { id: string; thread_id: string; question: string }[]) {
    const seen = await sb.from("app_push_log").select("id").eq("subject", `${q.id}:bot-question:again`).limit(1);
    if (seen.error) throw new Error(seen.error.message);
    if (!(seen.data ?? []).length) out.push(q);
  }
  return out;
}
