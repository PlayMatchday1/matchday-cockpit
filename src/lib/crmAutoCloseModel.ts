// AUTO-CLOSE, THE RULE (Ryan, 2026-12-11). Pure, so scripts/crm-auto-close-test.ts asserts it inside the gate.
//
// A chat on the Waiting tab closes itself when BOTH hold:
//   1. the last word is ours, or everything the player sent since our last real message is only an
//      acknowledgement (ok, okay, thanks, thank you, got it, an emoji, a reaction), judged by the
//      inbox's own isAckText through ackOnly, so auto-close and the Needs you / Waiting split never
//      disagree about what "only an acknowledgement" means;
//   2. nobody has written for 48 hours: no message of any kind, ours, theirs, a reaction or an
//      out-of-hours auto-reply, in the last 48 hours.
// An out-of-hours auto-reply is not "ours" for rule 1 (it answered nothing), the same way the inbox
// treats it. A starred chat ("follow up") is never auto-closed: someone said they would come back to it.
//
// TIME MODEL: message and thread timestamps are TRUE instants, compared as epoch ms. No wall clock here.

import { ackOnly } from "@/lib/crmAttention";

export const AUTO_CLOSE_QUIET_MS = 48 * 3600e3;
/** The reason written on the crm_thread_status_log close row; the Done tab reads it back. */
export const AUTO_CLOSE_REASON = "auto-closed";

export type AutoCloseMsg = {
  direction: "inbound" | "outbound";
  sent_at: string;
  body: string | null;
  media_kind: string | null;
  is_auto_reply: boolean | null;
};

/** What the player sent since our last real message (an out-of-hours auto-reply isn't one). The inbox's
 *  attention (crmAttentionLoad.ts) uses this same function. Messages oldest first. */
export function pendingSinceOurs<M extends { direction: string; is_auto_reply?: boolean | null }>(msgs: readonly M[]): M[] {
  const out: M[] = [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.direction === "outbound") { if (m.is_auto_reply === true) continue; break; }
    out.unshift(m);
  }
  return out;
}

export type AutoCloseVerdict =
  | { close: true; why: "ours" | "ack" }
  | { close: false; why: "not_waiting" | "starred" | "recent" | "no_messages" | "player_owed" };

/** One chat. `waiting` is the inbox's own answer (open, and the attention section is none). */
export function autoCloseVerdict(input: {
  waiting: boolean; starred: boolean; lastMessageAt: string; messages: readonly AutoCloseMsg[]; nowMs: number;
}): AutoCloseVerdict {
  if (!input.waiting) return { close: false, why: "not_waiting" };
  if (input.starred) return { close: false, why: "starred" };
  const msgs = input.messages;
  if (msgs.length === 0) return { close: false, why: "no_messages" };
  const latest = Math.max(Date.parse(input.lastMessageAt), ...msgs.map((m) => Date.parse(m.sent_at)));
  // An unreadable time is treated as recent: never close on data we can't read.
  if (!Number.isFinite(latest) || input.nowMs - latest < AUTO_CLOSE_QUIET_MS) return { close: false, why: "recent" };
  const pending = pendingSinceOurs(msgs);
  if (pending.length === 0) {
    // Nothing from the player since our last real message. If there is none at all (only auto-replies),
    // nobody on our side has spoken: not ours.
    const ours = msgs.some((m) => m.direction === "outbound" && m.is_auto_reply !== true);
    return ours ? { close: true, why: "ours" } : { close: false, why: "player_owed" };
  }
  return ackOnly(pending) ? { close: true, why: "ack" } : { close: false, why: "player_owed" };
}
