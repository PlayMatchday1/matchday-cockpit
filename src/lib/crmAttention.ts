// WHICH SECTION A THREAD BELONGS IN — pure, shared by the inbox list, the nav badge and the tick, so the
// three can't disagree. NEEDS A HUMAN is the default: a player who is waiting is never in neither section.
// A thread only leaves it because a hold is running, or because someone replied.

export const STRIKE_DISPUTE_NOTE = "Strike dispute: check with the match manager";
/** The agent told the player the team will confirm something (a field rental with every detail). */
export const TEAM_FOLLOW_UP_NOTE = "Team follow-up: the agent said the team will confirm";

export type AttentionDraft = {
  id: string; thread_id: string; based_on_message_id: string; created_at: string; outcome: string; error: string | null;
  decision: string | null; decision_reason: string | null; decision_shadow: boolean | null;
  hold_status: string | null; hold_note: string | null; hold_until: string | null; action_status: string | null;
  staff_notes: string | null; action: { kind: string; amount_cents: number | null } | null;
};

/** error: the reason is a failure (a draft, a send or an action failed). Red is kept for these. */
/** section "none" (2026-11-29): the player only said thanks, ok or sent an emoji since our last message.
 *  Nothing is owed, so it isn't Needs a person, isn't pushed and isn't counted. */
export type Attention = { section: "human" | "auto_sending" | "none"; reason: string | null; hold_until: string | null; error?: boolean };

// ── thanks, ok, emoji: not a handoff (Ryan, 2026-11-29) ────────────────────────────────────────
// 13 of 91 handoffs in the two weeks to Nov 29 were only this ("Okay thanks", "Gotcha thanks", "👌🏼",
// "Sounds good thanks for your understanding as well"). "yes", "no" and "sure" are NOT here: they can
// answer a question we asked.
const ACK_WORDS = new Set([
  "ok", "okay", "okey", "k", "kk", "okk", "thanks", "thank", "you", "u", "thx", "ty", "tysm", "gracias", "thnx", "thanx",
  "so", "much", "very", "a", "lot", "again", "for", "your", "the", "help", "understanding", "as", "well", "too",
  "got", "it", "gotcha", "cool", "great", "perfect", "awesome", "nice", "sounds", "good", "will", "do", "alright", "aight", "all", "right",
  "no", "worries", "problem", "np", "i", "appreciate", "appreciated", "oh", "ah", "ahh", "ohh", "damn", "dang", "bet", "word", "lol", "haha", "sweet", "amazing", "much", "muchas",
]);
// "no" is in the word list only for "no worries" / "no problem": a lone "no" is not an ack (see isAckText).
export function isAckText(body: string | null | undefined, mediaKind?: string | null): boolean {
  if (mediaKind === "reaction") return true;
  if (mediaKind) return false; // an image, a voice note: someone has to look
  const t = (body ?? "").trim();
  // A question, or anything with a digit in it (a phone number, a time, a match), is never an ack.
  if (!t || t.includes("?") || /\d/.test(t)) return false;
  // An SMS reaction ("Liked “…”", "Reacted 👍 to your message") is an ack.
  if (/^(?:liked|loved|laughed at|emphasized|reacted\b[^\n]{0,12}\bto)\s/i.test(t)) return true;
  const words = t.toLowerCase().replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}️‍]/gu, " ").replace(/[^\p{L}\s']/gu, " ").replace(/'/g, "").split(/\s+/).filter(Boolean);
  if (words.length === 0) return true; // emoji or punctuation only
  if (words.length > 8) return false;
  if (words.length === 1 && (words[0] === "no" || words[0] === "you" || words[0] === "u")) return false;
  return words.every((w) => ACK_WORDS.has(w));
}
/** Every message the player sent since our last real message is an ack, and there is at least one. */
export const ackOnly = (pending: readonly { body: string | null; media_kind: string | null }[]) => pending.length > 0 && pending.every((m) => isAckText(m.body, m.media_kind));
export const ACK_REASON = "Only a thanks or an ok, nothing owed";
export const BOT_QUESTION_WAIT = "Waiting for Ryan's answer to a bot question";
export const NO_DRAFT_YET = "No draft yet";
const usd = (c: number | null) => `$${((c ?? 0) / 100).toFixed(2)}`;
const FAILED_ACTION = new Set(["failed", "not_applied", "unknown"]);

// The strike holding reply answered the player and resolved nothing, so the thread stays with a person
// until one of them replies.
// So does the escalation line (2026-11-29): the bot handed the chat to a person, who still owes the reply.
export const isStrikeHolding = (d: AttentionDraft | null) =>
  d?.hold_status === "sent" && /^\[flags: [^\]]*\b(?:strike_dispute|team_follow_up|escalated)\b/.test(d.staff_notes ?? "");
const heldReason = (d: AttentionDraft) =>
  /^\[flags: [^\]]*\bescalated\b/.test(d.staff_notes ?? "") ? d.decision_reason ?? "Escalated"
    : /^\[flags: [^\]]*\bstrike_dispute\b/.test(d.staff_notes ?? "") ? STRIKE_DISPUTE_NOTE : TEAM_FOLLOW_UP_NOTE;

export function attentionFor(a: { awaiting: boolean; draft: AttentionDraft | null; humanRepliedSinceDraft: boolean }): Attention | null {
  const d = a.draft;
  const human = (reason: string, error = false): Attention => ({ section: "human", reason, hold_until: null, ...(error ? { error: true } : {}) });
  if (d && isStrikeHolding(d) && !a.humanRepliedSinceDraft) return human(heldReason(d));
  if (!a.awaiting) return null;
  if (!d) return human(NO_DRAFT_YET);
  if (d.hold_status === "holding" || d.hold_status === "sending") return { section: "auto_sending", reason: null, hold_until: d.hold_until };
  if (d.outcome === "failed") return human(d.error ?? "The draft failed.", true);
  if (FAILED_ACTION.has(d.action_status ?? "")) return human(d.hold_note ?? "The action failed.", true);
  if (d.hold_status === "failed") return human(d.hold_note ?? "The auto-send failed.", true);
  if (d.hold_status === "cancelled") return human(d.hold_note ?? "The auto-send was cancelled.");
  if (d.outcome === "discarded") return human("Draft discarded");
  if (d.decision === "human") return human(d.decision_reason ?? "Needs a person");
  if (d.decision && d.decision_shadow) {
    return human(d.action?.kind === "credit" ? `Would credit ${usd(d.action.amount_cents)}, auto-send is off`
      : d.action ? "Would issue a guest code, auto-send is off" : "Would auto-send, auto-send is off");
  }
  if (d.decision) return human("Auto-send didn't start");
  return human("Draft ready");
}

// The list row carries the section it was given and the message it was worked out for. A newer message
// makes that out of date until the next load, and a player is waiting, so it reads "No draft yet".
export type RowAttention = Attention & { as_of: string; wait_started_at?: string | null; overdue_at?: string | null };
export type OwedAttention = Attention & { section: "human" | "auto_sending" };
export function rowAttention(t: { awaiting: boolean; last_message_at: string; attention?: RowAttention | null }): OwedAttention | null {
  if (t.attention && t.attention.as_of === t.last_message_at) return t.attention.section === "none" ? null : (t.attention as OwedAttention);
  return t.awaiting ? { section: "human", reason: NO_DRAFT_YET, hold_until: null } : null;
}

// One push, once a thread has waited 10 minutes. The 2 hours keeps a deploy or an outage from paging
// everyone about yesterday's threads.
export const HUMAN_PUSH_AFTER_MS = 10 * 60e3;
export const HUMAN_PUSH_WITHIN_MS = 2 * 3600e3;
export const humanPushDue = (enteredAtMs: number, now: number) => now - enteredAtMs >= HUMAN_PUSH_AFTER_MS && now - enteredAtMs <= HUMAN_PUSH_WITHIN_MS;
export const humanPushPath = (inboundMessageId: string) => `/crm/human-push/${inboundMessageId}`;

// ── what a chat shows (Figma 22233:44, Ryan 2026-11-29) ────────────────────────────────────────
export type DetailAttention = {
  section: "human" | "auto_sending" | "none"; reason: string | null; hold_until: string | null; entered_at: string;
  wait_started_at: string | null; overdue_at: string | null; staff_note: string | null; escalated: boolean;
  refund: { draft_id: string; amount_cents: number | null } | null;
  pushes: { at: string; to_you: boolean; others: number }[];
};
/** The chat's unanswered bot question (open, or escalated and not yet answered). */
export type ChatBotQuestion = { id: string; question: string; best_guess: string | null; status: "open" | "escalated"; escalate_at: string };

/** The small grey line under the player chips, or null. Only on a chat that's owed a reply. */
export function staffOnlyLine(a: Pick<DetailAttention, "section" | "reason" | "staff_note" | "escalated"> | null | undefined): string | null {
  if (!a || a.section !== "human") return null;
  const note = a.staff_note?.trim().replace(/[.!]+$/, "") || null;
  if (a.escalated) return `Staff only: Escalated because it needs a person${note ? ` (${note})` : ""}. The bot did not promise anything.`;
  if (a.reason?.startsWith("Bot question")) { const r = a.reason.trim().replace(/[.!]+$/, ""); return `Staff only: ${r}${r.endsWith("?") ? "" : "."} Nothing was sent to the player.`; }
  return note ? `Staff only: ${note}.` : null;
}

const chiTime = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" }).replace(/\s?[AP]M$/, "");
const minutesText = (ms: number) => {
  const min = Math.max(0, Math.round(ms / 60e3));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60), m = min % 60;
  return h < 48 ? (m ? `${h}h ${m}m` : `${h}h`) : `${Math.floor(h / 24)} days`;
};
const joinAnd = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** The red OVERDUE banner on the chat, or null when it isn't overdue. */
export function overdueBanner(a: Pick<DetailAttention, "section" | "wait_started_at" | "overdue_at" | "pushes"> | null | undefined, nowMs: number): { waiting: string; detail: string } | null {
  if (!a || a.section !== "human" || !a.wait_started_at || !a.overdue_at) return null;
  const start = Date.parse(a.wait_started_at), due = Date.parse(a.overdue_at);
  if (!Number.isFinite(start) || !Number.isFinite(due) || nowMs < due) return null;
  const rule = due - start === 30 * 60e3 ? "Overdue after 30 min" : `Overdue at ${new Date(due).toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" })}`;
  const you = a.pushes.some((p) => p.to_you), others = Math.max(0, ...a.pushes.map((p) => p.others));
  const who = you && others ? `you and ${others} other${others === 1 ? "" : "s"} were` : you ? "you were" : others ? `${others} ${others === 1 ? "person was" : "people were"}` : "";
  const pushed = who && a.pushes.length ? ` · ${who} pushed at ${joinAnd(a.pushes.slice(-3).map((p) => chiTime(Date.parse(p.at))))}` : " · nobody was pushed";
  return { waiting: `Needs a person · waiting ${minutesText(nowMs - start)}`, detail: `${rule}${pushed}` };
}

/** Mark done on a chat still owed a reply asks first (Ryan, 2026-11-29). The messages on screen count too:
 *  a person who replied a moment ago (the attention was read before it) gets no warning. */
export function markDoneWarning(
  a: Pick<DetailAttention, "section" | "wait_started_at"> | null | undefined,
  messages: readonly { direction: string; sent_at: string; sent_by_user_id?: string | null }[] = [],
): string | null {
  if (a?.section !== "human") return null;
  const since = a.wait_started_at ? Date.parse(a.wait_started_at) : -Infinity;
  if (messages.some((m) => m.direction === "outbound" && !!m.sent_by_user_id && Date.parse(m.sent_at) >= since)) return null;
  return "This player never got a reply from a person. Mark done anyway?";
}
