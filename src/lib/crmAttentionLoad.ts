import "server-only"; // no-op under --conditions=react-server
// THE DATA BEHIND attentionFor: each thread's latest inbound and the draft made for that exact message.

import type { SupabaseClient } from "@supabase/supabase-js";
import { attentionFor, isStrikeHolding, ackOnly, ACK_REASON, BOT_QUESTION_WAIT, type Attention, type AttentionDraft } from "@/lib/crmAttention";
import { overdueAtMs } from "@/lib/awaitingReply";

const STRIKE_WINDOW_MS = 14 * 86400e3;
const CHUNK = 100;
const chunks = <T,>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) => xs.slice(i * CHUNK, (i + 1) * CHUNK));

/** wait_started_at: the first player message after the last message a person on staff sent (bot replies and
 *  the escalation line don't end a wait). overdue_at: when that wait goes overdue (awaitingReply). */
export type LoadedAttention = Attention & {
  inbound_id: string | null; entered_at: string; wait_started_at: string | null; overdue_at: string | null;
  /** The draft's first staff note, its escalated flag, and an eligible membership refund still to press. */
  staff_note: string | null; escalated: boolean; refund: { draft_id: string; amount_cents: number | null } | null;
};
type Msg = { thread_id: string; direction: "inbound" | "outbound"; sent_at: string; media_kind: string | null; body: string | null; sent_by_user_id: string | null; is_auto_reply: boolean | null };

// Throws on a read error, so a caller can't mistake "couldn't read" for "No draft yet".
export async function loadAttention(sb: SupabaseClient, threads: readonly { id: string; awaiting: boolean; last_message_at: string }[]): Promise<Map<string, LoadedAttention>> {
  const out = new Map<string, LoadedAttention>();
  if (threads.length === 0) return out;
  const latestInbound = new Map<string, { id: string; sent_at: string }>();
  const drafts = new Map<string, AttentionDraft>();
  const byThread = new Map<string, Msg[]>();
  const ids = threads.map((t) => t.id);
  for (const part of chunks(ids)) {
    // PAGED: a read stops at 1,000 rows, and a cut-off read would hide a thread's latest messages.
    const rows: (Msg & { id: string })[] = [];
    for (let from = 0; ; from += 1000) {
      const m = await sb.from("crm_messages").select("id, thread_id, direction, sent_at, media_kind, body, sent_by_user_id, is_auto_reply").in("thread_id", part)
        .order("sent_at", { ascending: true }).order("id", { ascending: true }).range(from, from + 999);
      if (m.error) throw new Error(m.error.message);
      rows.push(...((m.data ?? []) as (Msg & { id: string })[]));
      if ((m.data ?? []).length < 1000) break;
    }
    for (const r of rows) {
      (byThread.get(r.thread_id) ?? byThread.set(r.thread_id, []).get(r.thread_id)!).push(r);
      if (r.direction === "inbound" && r.media_kind !== "reaction") latestInbound.set(r.thread_id, { id: r.id, sent_at: r.sent_at });
    }
    const d = await sb.from("crm_ai_drafts")
      .select("id, thread_id, based_on_message_id, created_at, outcome, error, decision, decision_reason, decision_shadow, hold_status, hold_note, hold_until, action_status, staff_notes, action")
      .in("thread_id", part).neq("outcome", "superseded").order("created_at", { ascending: true });
    if (d.error) throw new Error(d.error.message);
    for (const r of (d.data ?? []) as AttentionDraft[]) if (latestInbound.get(r.thread_id)?.id === r.based_on_message_id) drafts.set(r.thread_id, r);
  }
  // OPEN BOT QUESTIONS (0277): the chat waits on Ryan, not on Needs a person, until it escalates. A failed
  // read (the table isn't there before 0277) leaves the attention as it was.
  const asking = new Set<string>();
  for (const part of chunks(ids)) {
    const q = await sb.from("crm_bot_questions").select("thread_id").eq("status", "open").in("thread_id", part);
    if (q.error) break;
    for (const r of q.data ?? []) asking.add(r.thread_id as string);
  }
  const held = [...drafts.values()].filter(isStrikeHolding);
  const replied = new Set<string>();
  for (const part of chunks(held.map((d) => d.thread_id))) {
    const r = await sb.from("crm_messages").select("thread_id, sent_at").eq("direction", "outbound").not("sent_by_user_id", "is", null).in("thread_id", part);
    if (r.error) throw new Error(r.error.message);
    for (const d of held) if ((r.data ?? []).some((m) => m.thread_id === d.thread_id && (m.sent_at as string) > d.created_at)) replied.add(d.thread_id);
  }
  for (const t of threads) {
    const draft = drafts.get(t.id) ?? null;
    let a = attentionFor({ awaiting: t.awaiting, draft, humanRepliedSinceDraft: replied.has(t.id) });
    const inbound = latestInbound.get(t.id) ?? null;
    const msgs = byThread.get(t.id) ?? [];
    // THANKS AND OK AREN'T A HANDOFF (2026-11-29), unless the chat was handed to a person and is still owed.
    if (a?.section === "human" && !(draft && isStrikeHolding(draft)) && ackOnly(pendingSinceOurs(msgs))) a = { section: "none", reason: ACK_REASON, hold_until: null };
    if (a?.section === "human" && !(draft && isStrikeHolding(draft)) && asking.has(t.id)) a = { section: "none", reason: BOT_QUESTION_WAIT, hold_until: null };
    const waitStart = waitStartedAt(msgs);
    if (a) out.set(t.id, {
      ...a, inbound_id: inbound?.id ?? null, entered_at: inbound?.sent_at ?? t.last_message_at,
      wait_started_at: waitStart, overdue_at: waitStart && a.section === "human" ? new Date(overdueAtMs(Date.parse(waitStart))).toISOString() : null,
      staff_note: firstNote(draft?.staff_notes ?? null), escalated: /^\[flags: [^\]]*\bescalated\b/.test(draft?.staff_notes ?? ""),
      refund: draft && draft.outcome === "pending" && !draft.action_status && draft.action?.kind === "refund_membership" ? { draft_id: draft.id, amount_cents: draft.action.amount_cents } : null,
    });
  }
  return out;
}

// Open threads that answered with a strike holding reply: outbound-last, so no inbound-last scan finds them.
// Also a field rental the agent handed to the team (flag team_follow_up), the same way.
export async function strikeHoldingThreadIds(sb: SupabaseClient, now: number): Promise<string[]> {
  const ids = new Set<string>();
  for (const flag of ["strike_dispute", "team_follow_up", "escalated"]) {
    const r = await sb.from("crm_ai_drafts").select("thread_id").eq("hold_status", "sent").like("staff_notes", `[flags:%${flag}%`)
      .gte("created_at", new Date(now - STRIKE_WINDOW_MS).toISOString());
    if (r.error) throw new Error(r.error.message);
    for (const x of r.data ?? []) ids.add(x.thread_id as string);
  }
  return [...ids];
}

// What the player sent since our last real message (an out-of-hours auto-reply isn't one).
function pendingSinceOurs(msgs: readonly Msg[]): Msg[] {
  const out: Msg[] = [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.direction === "outbound") { if (m.is_auto_reply === true) continue; break; }
    out.unshift(m);
  }
  return out;
}
// The first player message (not a reaction) after the last one a person on staff sent.
function waitStartedAt(msgs: readonly Msg[]): string | null {
  let last = -1;
  msgs.forEach((m, i) => { if (m.direction === "outbound" && m.sent_by_user_id) last = i; });
  return msgs.slice(last + 1).find((m) => m.direction === "inbound" && m.media_kind !== "reaction")?.sent_at ?? null;
}

// The first bullet of staff_notes ("[flags: …]\n- note\n- note"), for the grey Staff only line.
function firstNote(notes: string | null): string | null {
  const line = (notes ?? "").replace(/^\[flags: [^\]]*\]\s*/, "").split(/\n+/).map((l) => l.replace(/^- /, "").trim()).find(Boolean);
  return line ? line.slice(0, 240) : null;
}
