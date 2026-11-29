// BOT QUESTIONS (Player Chats bot, part 3, Ryan 2026-11-29). The pure half: no Supabase, no clock unless
// passed in, safe in a client component, asserted in scripts/ai-draft-test.ts.
//
// When the bot doesn't know a fact or a policy it asks Ryan (crm_bot_questions, migration 0277) and sends
// the player nothing. Ryan answers in the chat itself: his reply goes to the player, and with "Save as the
// bot's answer" ticked it also becomes a saved answer (crm_bot_answers) that every later draft reads.
// Nobody by escalate_at: the escalation line goes out and the chat moves to Needs a person.
//
// TIME MODEL: true instants. escalate_at is the overdue rule (awaitingReply.overdueAtMs, America/Chicago).

import { overdueAtMs } from "@/lib/awaitingReply";
import { sanitizeDraft, scrubPii } from "@/lib/aiDraftModel";

export type BotQuestionStatus = "open" | "answered" | "escalated";
export type BotQuestionRow = {
  id: string; thread_id: string; draft_id: string | null; based_on_message_id: string;
  question: string; best_guess: string | null; checked: string | null; status: BotQuestionStatus;
  escalate_at: string; created_at: string; answered_at: string | null; answered_by_user_id: string | null;
  sent_message_id: string | null; saved_answer_id: string | null; escalated_at: string | null; escalation_note: string | null;
};
export type SavedAnswer = { id: string; question: string; answer: string; created_at: string; updated_at: string; source_question_id: string | null };

/** When an unanswered question escalates: 30 minutes from 9 AM to 9 PM Central, else 10 AM. */
export const escalateAtMs = (createdMs: number) => overdueAtMs(createdMs);

// THE CHAT BANNER, in Ryan's words. A question that already ends in "?" doesn't get a second stop.
export function questionBanner(question: string): string {
  const q = question.trim().replace(/[.!]+$/, "");
  return `The bot needs your answer: ${q}${/[?]$/.test(q) ? "" : "."} Reply to the player below. Tick Save so the bot knows next time.`;
}
export const SAVE_TICK_LABEL = "Save as the bot's answer";

/** "Escalates in 18 min" / "Escalates at 10:00 AM" / "Escalated". */
export function escalatesText(q: Pick<BotQuestionRow, "status" | "escalate_at">, nowMs: number): string {
  if (q.status === "escalated") return "Escalated";
  if (q.status === "answered") return "";
  const at = Date.parse(q.escalate_at);
  if (!Number.isFinite(at)) return "";
  const min = Math.ceil((at - nowMs) / 60e3);
  if (min <= 0) return "Escalating now";
  if (min <= 90) return `Escalates in ${min} min`;
  return `Escalates at ${new Date(at).toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" })}`;
}

/** The second line of an answered row: "Saved", "Sent, not saved", "Escalated, not answered". */
export function answeredLabel(q: Pick<BotQuestionRow, "status" | "saved_answer_id">): string {
  if (q.saved_answer_id) return "Saved";
  if (q.status === "answered") return "Sent, not saved";
  if (q.status === "escalated") return "Escalated, not answered";
  return "";
}

// WHAT IS SAVED. Ryan's reply as sent, cleaned: no dashes (house rule), no email or phone, trimmed to the
// column's limit. A leading "Hey Dana," is cut so another player's draft isn't handed her name.
export function answerToSave(sentText: string): string {
  const noGreeting = sentText.trim().replace(/^(?:[Hh]ey|[Hh]i|[Hh]ello|[Hh]ola)\s+[\p{Lu}][\p{L}'-]*[,!.]?\s+/u, "");
  const t = sanitizeDraft(scrubPii(noGreeting));
  return (t.charAt(0).toUpperCase() + t.slice(1)).slice(0, 2000);
}
export const questionToSave = (q: string) => sanitizeDraft(scrubPii(q.trim())).slice(0, 400);

// SAVED ANSWERS AS THE BOT READS THEM: newest first, at most SAVED_LIMIT and SAVED_MAX_CHARS, so a long
// list can't crowd out the playbook. Each is a question and Ryan's answer.
export const SAVED_LIMIT = 80;
export const SAVED_MAX_CHARS = 16000;
export function savedAnswersForModel(rows: readonly Pick<SavedAnswer, "question" | "answer">[]): { question: string; answer: string }[] {
  const out: { question: string; answer: string }[] = [];
  let used = 0;
  for (const r of rows.slice(0, SAVED_LIMIT)) {
    const item = { question: r.question.trim(), answer: r.answer.trim() };
    used += item.question.length + item.answer.length;
    if (used > SAVED_MAX_CHARS) break;
    out.push(item);
  }
  return out;
}

// THE WEEKLY STRIP (frames 22234:44 and 22237:44): the last 7 days against the 7 before.
export type WeekCounts = { answeredByBot: number; askedYou: number; escalated: number };
export type WeekStrip = { now: WeekCounts; last: WeekCounts };
export function weekStrip(args: {
  autoSent: readonly { sent_at: string; isHandoffLine: boolean }[];
  questions: readonly { created_at: string }[];
  nowMs: number;
}): WeekStrip {
  const W = 7 * 86400e3;
  const inWeek = (iso: string, k: 0 | 1) => { const t = Date.parse(iso); return t > args.nowMs - (k + 1) * W && t <= args.nowMs - k * W; };
  const count = (k: 0 | 1): WeekCounts => ({
    answeredByBot: args.autoSent.filter((m) => !m.isHandoffLine && inWeek(m.sent_at, k)).length,
    askedYou: args.questions.filter((q) => inWeek(q.created_at, k)).length,
    escalated: args.autoSent.filter((m) => m.isHandoffLine && inWeek(m.sent_at, k)).length,
  });
  return { now: count(0), last: count(1) };
}
/** "Escalations ▼ from 11 last week" / "▲ from 2" / "same as last week". */
export function escalationTrend(s: WeekStrip): string {
  const a = s.now.escalated, b = s.last.escalated;
  return a === b ? "Escalations same as last week" : `Escalations ${a < b ? "▼" : "▲"} from ${b} last week`;
}
