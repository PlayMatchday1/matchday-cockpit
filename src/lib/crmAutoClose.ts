import "server-only"; // no-op under --conditions=react-server
// AUTO-CLOSE, THE RUN (Ryan, 2026-12-11). The rule is crmAutoCloseModel.ts; this reads, closes and logs.
//
// WHICH CHATS ARE LOOKED AT: open chats whose last message is over 48 hours old. "Waiting" is decided by
// the inbox's own code, the same two steps the list route takes: isAwaitingReply, then loadAttention's
// section. A chat in Needs you or Auto-sending is never touched.
//
// THE CLOSE: one UPDATE over the chosen ids, guarded on status = open AND last_message_at still older
// than the cut, so a player who writes between the read and the write keeps the chat open. Each closed
// chat gets a crm_thread_status_log row: action "close" (so support metrics split episodes on it and the
// bot treats it as done, exactly as a person's Mark done), no person, reason "auto-closed". One
// change_log row per run names every chat it closed. A player who writes again reopens the chat through
// the inbound webhooks' auto_reopen, unchanged.
//
// NO RETRY. A failed run is the next run.

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { isAwaitingReply } from "@/lib/awaitingReply";
import { loadAttention } from "@/lib/crmAttentionLoad";
import { AUTO_CLOSE_QUIET_MS, AUTO_CLOSE_REASON, autoCloseVerdict, type AutoCloseMsg } from "@/lib/crmAutoCloseModel";

export const AUTO_CLOSE_ACTOR = "Auto-close";
export const AUTO_CLOSE_SOURCE = "crm-auto-close";
export const AUTO_CLOSE_ENDPOINT = "/api/crm/auto-close";
const CHUNK = 100;
const chunks = <T,>(xs: readonly T[]) => Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) => xs.slice(i * CHUNK, (i + 1) * CHUNK));

type ThreadRow = {
  id: string; status: "open" | "closed"; last_message_at: string; last_message_preview: string | null;
  last_message_direction: "inbound" | "outbound" | null; no_reply_needed_at: string | null;
};

export type AutoCloseResult = {
  dryRun: boolean;
  /** Open chats older than 48 hours that were looked at. */
  looked: number;
  closedIds: string[];
  /** Why the rest stayed open. */
  kept: Record<string, number>;
  /** The Waiting tab's count after the run (open minus awaiting, as the tab counts it). */
  waitingAfter: number | null;
  logged: boolean;
};

export async function runAutoClose(sb: SupabaseClient, opts: { dryRun?: boolean; nowMs?: number } = {}): Promise<AutoCloseResult> {
  const now = opts.nowMs ?? Date.now();
  const cutIso = new Date(now - AUTO_CLOSE_QUIET_MS).toISOString();
  const dryRun = opts.dryRun === true;

  const threads: ThreadRow[] = [];
  for (let from = 0; ; from += 1000) {
    const r = await sb.from("crm_threads")
      .select("id, status, last_message_at, last_message_preview, last_message_direction, no_reply_needed_at")
      .eq("status", "open").lt("last_message_at", cutIso).order("id", { ascending: true }).range(from, from + 999);
    if (r.error) throw new Error(`threads read: ${r.error.message}`);
    threads.push(...((r.data ?? []) as ThreadRow[]));
    if ((r.data ?? []).length < 1000) break;
  }

  const kept: Record<string, number> = {};
  const keep = (why: string) => { kept[why] = (kept[why] ?? 0) + 1; };
  const chosen: string[] = [];

  if (threads.length > 0) {
    const rows = threads.map((t) => ({ id: t.id, awaiting: isAwaitingReply(t), last_message_at: t.last_message_at }));
    // Throws on a read error: a run that can't tell Waiting from Needs you closes nothing.
    const attention = await loadAttention(sb, rows);
    const ids = threads.map((t) => t.id);
    const starred = new Set<string>();
    const msgs = new Map<string, AutoCloseMsg[]>();
    for (const part of chunks(ids)) {
      const f = await sb.from("crm_thread_follow_ups").select("thread_id").in("thread_id", part);
      if (f.error) throw new Error(`stars read: ${f.error.message}`);
      for (const x of f.data ?? []) starred.add(x.thread_id as string);
      for (let from = 0; ; from += 1000) {
        const m = await sb.from("crm_messages").select("thread_id, direction, sent_at, body, media_kind, is_auto_reply").in("thread_id", part)
          .order("sent_at", { ascending: true }).order("id", { ascending: true }).range(from, from + 999);
        if (m.error) throw new Error(`messages read: ${m.error.message}`);
        for (const x of (m.data ?? []) as (AutoCloseMsg & { thread_id: string })[]) (msgs.get(x.thread_id) ?? msgs.set(x.thread_id, []).get(x.thread_id)!).push(x);
        if ((m.data ?? []).length < 1000) break;
      }
    }
    for (const r of rows) {
      const a = attention.get(r.id);
      const section = a ? a.section : r.awaiting ? "human" : "none";
      const t = threads.find((x) => x.id === r.id)!;
      const v = autoCloseVerdict({ waiting: section === "none", starred: starred.has(r.id), lastMessageAt: t.last_message_at, messages: msgs.get(r.id) ?? [], nowMs: now });
      if (v.close) chosen.push(r.id); else keep(v.why);
    }
  }

  let closedIds: string[] = [];
  let logged = true;
  if (!dryRun && chosen.length > 0) {
    for (const part of chunks(chosen)) {
      const nowIso = new Date(now).toISOString();
      const upd = await sb.from("crm_threads").update({ status: "closed", closed_at: nowIso, closed_by_user_id: null })
        .in("id", part).eq("status", "open").lt("last_message_at", cutIso).select("id");
      if (upd.error) { console.error("[crm:auto-close] close failed", upd.error.message); break; }
      const done = (upd.data ?? []).map((x) => x.id as string);
      closedIds.push(...done);
      for (const id of part) if (!done.includes(id)) keep("changed_before_close");
      if (done.length) {
        const ins = await sb.from("crm_thread_status_log").insert(done.map((id) => ({ thread_id: id, action: "close", performed_by_user_id: null, performed_at: nowIso, reason: AUTO_CLOSE_REASON })));
        if (ins.error) { logged = false; console.error(`[crm:auto-close] AUDIT GAP: status log insert failed for ${done.length} chats`, ins.error.message); }
      }
    }
    closedIds = [...new Set(closedIds)];
    if (closedIds.length) {
      const cl = await sb.from("change_log").insert({
        save_id: randomUUID(), actor_name: AUTO_CLOSE_ACTOR, actor_email: null, source: AUTO_CLOSE_SOURCE, env: "production",
        match_id: null, match_name: `${closedIds.length} ${closedIds.length === 1 ? "chat" : "chats"} auto-closed`,
        method: "POST", endpoint: AUTO_CLOSE_ENDPOINT,
        request_body: { thread_ids: closedIds, rule: "Waiting, last word ours or only an acknowledgement, 48 hours quiet" },
        outcome: chosen.length === closedIds.length ? "landed" : "notapplied",
        server_said: chosen.length === closedIds.length ? null : `${chosen.length - closedIds.length} of ${chosen.length} changed before the close and stayed open`,
        changes: [{ key: "status", field: "Chat status", before: "open", after: "closed" }],
      });
      if (cl.error) { logged = false; console.error("[crm:auto-close] change_log insert failed (the closes landed)", cl.error.message); }
    }
  }

  return { dryRun, looked: threads.length, closedIds: dryRun ? chosen : closedIds, kept, waitingAfter: await waitingCount(sb).catch(() => null), logged };
}

/** The Waiting tab's count, as the list route's counts give it: open minus awaiting. */
async function waitingCount(sb: SupabaseClient): Promise<number> {
  const open = await sb.from("crm_threads").select("id", { count: "exact", head: true }).eq("status", "open");
  if (open.error || open.count == null) throw new Error("count");
  const cand: ThreadRow[] = [];
  for (let from = 0; ; from += 1000) {
    const r = await sb.from("crm_threads").select("id, status, last_message_at, last_message_preview, last_message_direction, no_reply_needed_at")
      .eq("status", "open").eq("last_message_direction", "inbound").order("id").range(from, from + 999);
    if (r.error) throw new Error("count");
    cand.push(...((r.data ?? []) as ThreadRow[]));
    if ((r.data ?? []).length < 1000) break;
  }
  return Math.max(0, open.count - cand.filter((t) => isAwaitingReply(t)).length);
}
