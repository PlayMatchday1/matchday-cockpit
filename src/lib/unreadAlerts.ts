import "server-only"; // no-op under --conditions=react-server
/* ALERTS THAT ARE NOT CHATS, STILL OPEN AND NOT READ, per person (Ryan, 2027-01-01).
 *
 * iOS takes ALL of an app's notifications off the lock screen when a push sets its badge to 0. The badge counts
 * chats, so a chat being closed could take an unread live match alert, hosting complaint or bot question with it.
 * So a 0 is held back from a person while one of those is unread, and goes out once it is read or closed.
 *
 * WHAT WAS SENT is app_push_log, by the subject each kind is logged under:
 *   live:<alert>:<n>                 a live match alert and its repeats   open until the alert is closed
 *   hosting:<match>                  a hosting complaint                  open until a person replies or the chat closes
 *   <chat>:bot-question              a bot question                       open until it is answered, expired or not needed
 *   <question>:bot-question:again    its reminder                         the same
 * READ is the person opening the chat after that push: a repeat sent after they looked is unread again.
 *
 * WHEN IT CANNOT BE TOLD, IT IS UNREAD. A row that is gone counts as open, a push whose chat is not known counts as
 * not read, and a read that fails holds everybody's 0. A number too high for a while is better than a lost alert. */

import type { SupabaseClient } from "@supabase/supabase-js";

type Row = Record<string, unknown>;
const PAGE = 1000, IDS = 100;
const str = (v: unknown) => String(v ?? "");

/** The hosting push's log reason names its chat, since its subject is the match. */
export const hostingChatNote = (threadId: string) => ` · chat ${threadId}`;
const hostingChatOf = (reason: unknown) => / · chat (\S+)/.exec(str(reason))?.[1] ?? null;

/** PURE. What a logged push was about, or null for any other kind. */
export type SentAlert = { kind: "live" | "hosting" | "question" | "question-chat"; id: string };
export function sentAlertOf(subject: string): SentAlert | null {
  let m = /^live:(.+):\d+$/.exec(subject); if (m) return { kind: "live", id: m[1] };
  m = /^hosting:(.+)$/.exec(subject); if (m) return { kind: "hosting", id: m[1] };
  m = /^(.+):bot-question:again$/.exec(subject); if (m) return { kind: "question", id: m[1] };
  m = /^(.+):bot-question$/.exec(subject); return m ? { kind: "question-chat", id: m[1] } : null;
}

async function inParts(ids: readonly string[], read: (part: string[]) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<Row[]> {
  const out: Row[] = [], all = [...new Set(ids)];
  for (let i = 0; i < all.length; i += IDS) {
    const r = await read(all.slice(i, i + IDS));
    if (r.error) throw new Error(r.error.message);
    out.push(...((r.data ?? []) as Row[]));
  }
  return out;
}

/** Each person's unread open alerts, as the chats they are on ("" when the chat is not known). Empty: none. */
export async function unreadAlerts(sb: SupabaseClient, userIds: readonly string[]): Promise<Map<string, Set<string>>> {
  const out = new Map(userIds.map((id) => [id, new Set<string>()]));
  if (!userIds.length) return out;
  // The latest push of each alert to each person: having read since that one is having read them all.
  const latest = new Map<string, { user: string; alert: SentAlert; at: number; chat: string | null }>();
  for (const like of ["live:%", "hosting:%", "%:bot-question%"]) {
    for (let from = 0; ; from += PAGE) {
      const r = await sb.from("app_push_log").select("id, app_user_id, subject, reason, created_at").in("app_user_id", [...userIds]).eq("ticket_status", "ok").eq("dry_run", false)
        .like("subject", like).order("id", { ascending: true }).range(from, from + PAGE - 1);
      if (r.error) throw new Error(r.error.message);
      for (const x of r.data ?? []) {
        const alert = sentAlertOf(str(x.subject)); if (!alert) continue;
        const key = `${x.app_user_id}|${alert.kind}|${alert.id}`, at = Date.parse(str(x.created_at));
        if (!latest.has(key) || at > latest.get(key)!.at) latest.set(key, { user: str(x.app_user_id), alert, at, chat: hostingChatOf(x.reason) });
      }
      if ((r.data ?? []).length < PAGE) break;
    }
  }
  const sent = [...latest.values()];
  if (!sent.length) return out;
  const idsOf = (k: SentAlert["kind"]) => sent.filter((s) => s.alert.kind === k).map((s) => s.alert.id);
  const hostingChats = sent.flatMap((s) => (s.alert.kind === "hosting" && s.chat ? [s.chat] : []));
  const q = "id, thread_id, status, answered_at";
  const [alerts, reports, byId, byChat, chats, replies] = await Promise.all([
    inParts(idsOf("live"), (p) => sb.from("crm_live_alerts").select("id, closed_at").in("id", p)),
    inParts(idsOf("live"), (p) => sb.from("crm_live_alert_reports").select("alert_id, thread_id").in("alert_id", p)),
    inParts(idsOf("question"), (p) => sb.from("crm_bot_questions").select(q).in("id", p)),
    inParts(idsOf("question-chat"), (p) => sb.from("crm_bot_questions").select(q).in("thread_id", p)),
    inParts(hostingChats, (p) => sb.from("crm_threads").select("id, status").in("id", p)),
    inParts(hostingChats, (p) => sb.from("crm_messages").select("thread_id, sent_at").in("thread_id", p).eq("direction", "outbound").not("sent_by_user_id", "is", null).order("sent_at", { ascending: false }).limit(PAGE)),
  ]);
  const settled = (x: Row) => !["open", "escalated"].includes(str(x.status)) || x.answered_at != null;
  /** Its chats while it is open, or null once it is closed. */
  const openOn = (s: (typeof sent)[number]): string[] | null => {
    const { kind, id } = s.alert;
    if (kind === "live") return alerts.some((a) => str(a.id) === id && a.closed_at != null) ? null : reports.filter((r) => str(r.alert_id) === id).map((r) => str(r.thread_id));
    if (kind === "question") { const x = byId.find((b) => str(b.id) === id); return x && settled(x) ? null : x ? [str(x.thread_id)] : []; }
    if (kind === "question-chat") { const xs = byChat.filter((b) => str(b.thread_id) === id); return xs.length && xs.every(settled) ? null : [id]; }
    if (!s.chat) return [];
    const done = chats.some((c) => str(c.id) === s.chat && c.status === "closed") || replies.some((m) => str(m.thread_id) === s.chat && Date.parse(str(m.sent_at)) >= s.at);
    return done ? null : [s.chat];
  };
  const open = sent.flatMap((s) => { const on = openOn(s); return on ? [{ ...s, on }] : []; });
  const reads = await inParts(open.flatMap((s) => s.on), (p) => sb.from("crm_thread_reads").select("user_id, thread_id, last_read_at").in("user_id", [...userIds]).in("thread_id", p).limit(PAGE));
  const readAt = new Map(reads.map((r) => [`${r.user_id}|${r.thread_id}`, Date.parse(str(r.last_read_at))]));
  for (const s of open) {
    if (s.on.some((t) => (readAt.get(`${s.user}|${t}`) ?? 0) >= s.at)) continue;
    for (const t of s.on.length ? s.on : [""]) out.get(s.user)?.add(t);
  }
  return out;
}

/** The people whose number must not be set to 0 now. Never throws: if it cannot be told, that is all of them. */
export async function zeroHeld(sb: SupabaseClient, userIds: readonly string[]): Promise<Set<string>> {
  if (!userIds.length) return new Set();
  try {
    // An alert being sent this moment is claimed before it is logged, so it would not be seen below: hold everyone.
    const live = await sb.from("crm_live_alerts").select("id, push_count, pushes").is("closed_at", null);
    if (live.error && !/crm_live_alert/.test(live.error.message)) throw new Error(live.error.message); // before 0296 there are none
    if ((live.data ?? []).some((a) => Number(a.push_count ?? 0) > ((a.pushes as unknown[] | null) ?? []).length)) return new Set(userIds);
    const unread = await unreadAlerts(sb, userIds);
    return new Set(userIds.filter((id) => unread.get(id)!.size > 0));
  } catch (e) {
    console.error(`[app-push] open alerts unreadable, no 0 is sent: ${e instanceof Error ? e.message : String(e)}`);
    return new Set(userIds);
  }
}
