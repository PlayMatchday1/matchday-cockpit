import "server-only"; // no-op under --conditions=react-server
// NEEDS A HUMAN, COUNTED IN ONE PLACE (Ryan, 2026-12-22). The Chats badge on the desktop rail, the
// "Needs a human" count on the staff app's Chats screen (both through /api/crm/threads/awaiting-count)
// and the number on the staff app's icon (the push payload and the badge sync, src/lib/appPush) all read
// this, so they cannot drift. Before this the icon counted every waiting chat by the old assignee rule:
// chats the bot was handling, a thanks or an ok, and chats waiting on a bot question were all in it.
//
// The rule: open threads whose last message is the player's and are owed a reply (isAwaitingReply), plus
// strike holding replies owed a person, kept only when their section is "human" (crmAttention through
// loadAttention). A person's count is those threads in their scope: every city for an unconfined account,
// only threads whose city_code is their city for a confined one (crmScope).
//
// ONE PERSON'S NUMBER (Ryan, 2027-01-01) is waitingOn, below: those threads less the ones that person has opened
// since the player last wrote. The staff app's icon (every push, the badge sync, and the app itself when it opens)
// and the red numbers inside the app (GET /api/app/badge) are its length, so they cannot differ. The desktop rail
// and the list under "Needs a human" stay the whole queue: an opened chat still needs somebody's reply.

import type { SupabaseClient } from "@supabase/supabase-js";
import { isAwaitingReply } from "./awaitingReply";
import { loadAttention, strikeHoldingThreadIds } from "./crmAttentionLoad";
import { confinedCity, isConfined, type ConfinableRow } from "./cityConfinement";
import { withOpsLead } from "./opsLead";
import { unreadAlerts } from "./unreadAlerts";

/** last_message_at: when the player last wrote, for "has this person opened it since". Absent = not known. */
export type HumanThread = { id: string; city_code: string | null; last_message_at?: string | null };
/** exact false: the sections could not be read, so `threads` is everyone waiting (never a false zero). */
export type NeedsHuman = { threads: HumanThread[]; exact: boolean };

const PAGE = 1000;
/** Ids go in the address of a read, so a long list is asked for in parts. */
const IDS = 100;
const parts = <T,>(xs: readonly T[], n = IDS): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, (i + 1) * n));

/** Every thread in Needs a human right now, in every city. Throws when the threads cannot be read. */
export async function loadNeedsHuman(sb: SupabaseClient, now: number = Date.now()): Promise<NeedsHuman> {
  type Row = HumanThread & { last_message_preview: string | null; last_message_at: string | null; no_reply_needed_at: string | null };
  const rows: Row[] = [];
  for (let from = 0; from < 20000; from += PAGE) {
    const r = await sb.from("crm_threads").select("id, city_code, last_message_preview, last_message_at, no_reply_needed_at")
      .eq("status", "open").eq("last_message_direction", "inbound").order("id").range(from, from + PAGE - 1);
    if (r.error) throw new Error(r.error.message);
    rows.push(...((r.data ?? []) as Row[]));
    if ((r.data ?? []).length < PAGE) break;
  }
  const waiting = rows.filter((r) => isAwaitingReply({ ...r, status: "open", last_message_direction: "inbound" }));
  try {
    const heldIds = await strikeHoldingThreadIds(sb, now);
    const heldRows: (HumanThread & { last_message_at: string })[] = [];
    for (const part of parts(heldIds)) {
      const held = await sb.from("crm_threads").select("id, city_code, last_message_at").in("id", part).eq("status", "open").eq("last_message_direction", "outbound");
      if (held.error) throw new Error(held.error.message);
      heldRows.push(...((held.data ?? []) as (HumanThread & { last_message_at: string })[]));
    }
    const attention = await loadAttention(sb, [
      ...waiting.map((r) => ({ id: r.id, awaiting: true, last_message_at: r.last_message_at ?? "" })),
      ...heldRows.map((r) => ({ id: r.id, awaiting: false, last_message_at: r.last_message_at })),
    ]);
    const all: HumanThread[] = [...waiting, ...heldRows].map((r) => ({ id: r.id, city_code: r.city_code ?? null, last_message_at: r.last_message_at ?? null }));
    return { threads: all.filter((t) => attention.get(t.id)?.section === "human"), exact: true };
  } catch (e) {
    console.error("[needs-human] sections unreadable, counting everyone waiting", e);
    return { threads: waiting.map((r) => ({ id: r.id, city_code: r.city_code ?? null, last_message_at: r.last_message_at ?? null })), exact: false };
  }
}

/** PURE. The count in one scope: null is every city, a city is only threads carrying that city. */
export function needsHumanCount(threads: readonly HumanThread[], scopeCity: string | null): number {
  return scopeCity ? threads.filter((t) => t.city_code === scopeCity).length : threads.length;
}

export type BadgeStaff = ConfinableRow & { id: string; is_admin?: boolean | null; can_access_chats?: boolean | null; is_service_account?: boolean | null };

/** PURE. THE CHATS WAITING ON ONE PERSON: every number the staff app shows them is the length of this. No Player
 *  Chats, a service account or a city that cannot be resolved: none.
 *  OPENING A CHAT CLEARS IT FOR THAT PERSON ONLY (Ryan, 2026-12-31): a chat they have opened since the player's
 *  latest message is off THEIR count and nobody else's. `opened` holds "userId|threadId" for those. A new message
 *  from the player puts it back. A reply, a close or a hand back to the bot takes it off everybody's (loadNeedsHuman).
 *  Assigning a chat to somebody does not: it is still unanswered, and the later pushes still go out for it. */
export function waitingOn(u: BadgeStaff | null | undefined, threads: readonly HumanThread[], opened: ReadonlySet<string> = new Set()): HumanThread[] {
  if (!u || u.is_service_account === true || !(u.is_admin === true || u.can_access_chats === true)) return [];
  const city = confinedCity(u);
  if (isConfined(u) && !city) return [];
  return threads.filter((t) => (!city || t.city_code === city) && !opened.has(`${u.id}|${t.id}`));
}
/** PURE. Each person's icon badge: how many chats are waiting on them. */
export function badgeCounts(staff: readonly BadgeStaff[], threads: readonly HumanThread[], ids: readonly string[], opened: ReadonlySet<string> = new Set()): Map<string, number> {
  return new Map(ids.map((id) => [id, waitingOn(staff.find((s) => s.id === id), threads, opened).length]));
}
/** Which of these people have opened which Needs a human chat since its player last wrote. */
export async function openedSince(sb: SupabaseClient, threads: readonly HumanThread[], ids: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!threads.length || !ids.length) return out;
  const last = new Map(threads.map((t) => [t.id, t.last_message_at ?? null]));
  // In parts small enough that people times chats stays under the 1,000 rows one read returns.
  for (const part of parts(threads.map((t) => t.id), Math.max(1, Math.min(IDS, Math.floor(PAGE / ids.length))))) {
    const r = await sb.from("crm_thread_reads").select("thread_id, user_id, last_read_at").in("user_id", [...ids]).in("thread_id", part);
    if (r.error) throw new Error(r.error.message);
    for (const x of r.data ?? []) {
      const at = last.get(String(x.thread_id));
      if (at && Date.parse(String(x.last_read_at)) >= Date.parse(at)) out.add(`${x.user_id}|${x.thread_id}`);
    }
  }
  return out;
}

/* THE QUEUE, READ ONCE AND SHARED. Every push carries a badge, so a burst used to read the whole queue once per
 * push. One minute's pushes and the badge sync after them share one of these instead. Never kept between ticks. */
export type HumanSource = () => Promise<NeedsHuman>;
export function humanSource(sb: SupabaseClient): HumanSource {
  let once: Promise<NeedsHuman> | null = null;
  return () => (once ??= loadNeedsHuman(sb));
}

/** The chats waiting on each of these people now, in three reads whoever and however many they are. Null when the
 *  sections could not be read exactly: no number is better than a wrong one. Throws when a read fails. */
export async function waitingFor(sb: SupabaseClient, ids: readonly string[], source: HumanSource = humanSource(sb)): Promise<Map<string, HumanThread[]> | null> {
  const staff = await sb.from("app_users").select("*").in("id", [...ids]);
  if (staff.error) throw new Error(staff.error.message);
  const human = await source();
  if (!human.exact) return null;
  const opened = await openedSince(sb, human.threads, ids);
  const byId = new Map((staff.data ?? []).map((r) => { const u = withOpsLead(r as Record<string, unknown>) as unknown as BadgeStaff; return [String(u.id), u] as const; }));
  return new Map(ids.map((id) => [id, waitingOn(byId.get(id), human.threads, opened)]));
}

/* WHICH OF THESE DELIVERED NOTIFICATIONS ARE DONE for this person, by chat: answered, closed, or opened by them
 * since the player last wrote. NOT done while the chat is waiting on them, nor while a live match alert or a bot
 * question on it is still open and they have not opened the chat since it was raised: those have their own pushes
 * on the same chat, which may not itself be waiting. Nor while an alert pushed to them is open and unread since its
 * latest push (unreadAlerts). */
export async function doneThreads(sb: SupabaseClient, userId: string, asked: readonly string[], waitingIds: ReadonlySet<string>): Promise<string[]> {
  const rest = [...new Set(asked)].filter((id) => !waitingIds.has(id));
  if (!rest.length) return [];
  const raised = new Map<string, number>();
  const raise = (id: string, at: unknown) => raised.set(id, Math.max(raised.get(id) ?? 0, Date.parse(String(at)) || 0));
  const [unread, reads, questions, alerts] = await Promise.all([
    unreadAlerts(sb, [userId]).then((u) => u.get(userId)!),
    sb.from("crm_thread_reads").select("thread_id, last_read_at").eq("user_id", userId).in("thread_id", rest),
    sb.from("crm_bot_questions").select("thread_id, created_at").in("status", ["open", "escalated"]).is("answered_at", null).in("thread_id", rest),
    sb.from("crm_live_alert_reports").select("thread_id, alert_id, created_at").in("thread_id", rest),
  ]);
  if (reads.error || questions.error) throw new Error(reads.error?.message ?? questions.error?.message);
  for (const q of questions.data ?? []) raise(String(q.thread_id), q.created_at);
  // Before 0296 the alert tables are not there: no alert can be open.
  if (alerts.error && !/crm_live_alert/.test(alerts.error.message)) throw new Error(alerts.error.message);
  const alertIds = [...new Set((alerts.data ?? []).map((a) => String(a.alert_id)))];
  if (!alerts.error && alertIds.length) {
    const open = await sb.from("crm_live_alerts").select("id").in("id", alertIds).is("closed_at", null);
    if (open.error) throw new Error(open.error.message);
    const isOpen = new Set((open.data ?? []).map((a) => String(a.id)));
    for (const a of alerts.data ?? []) if (isOpen.has(String(a.alert_id))) raise(String(a.thread_id), a.created_at);
  }
  const readAt = new Map((reads.data ?? []).map((r) => [String(r.thread_id), Date.parse(String(r.last_read_at))]));
  return rest.filter((id) => !unread.has(id) && (!raised.has(id) || (readAt.get(id) ?? 0) >= raised.get(id)!));
}
