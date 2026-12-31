// BOT QUESTIONS (Player Chats bot, part 3, Ryan 2026-11-29). The pure half: no Supabase, no clock unless
// passed in, safe in a client component, asserted in scripts/ai-draft-test.ts.
//
// When the bot doesn't know a fact or a policy it asks Ryan (crm_bot_questions, migration 0277) and sends
// the player nothing. Ryan answers in the chat itself: his reply goes to the player, and with "Save as the
// bot's answer" ticked it also becomes a saved answer (crm_bot_answers) that every later draft reads.
// Since 2026-12-10 the bot ANSWERS with its best grounded reply as well, and nothing escalates on a timer:
// escalate_at is still written (the column is NOT NULL) and nothing acts on it.
//
// TIME MODEL: true instants. escalate_at is the overdue rule (awaitingReply.overdueAtMs, America/Chicago).

import { overdueAtMs } from "@/lib/awaitingReply";
import { sanitizeDraft, scrubPii } from "@/lib/aiDraftModel";

export type BotQuestionStatus = "open" | "answered" | "escalated" | "not_needed" | "expired";
export type BotQuestionRow = {
  id: string; thread_id: string; draft_id: string | null; based_on_message_id: string;
  question: string; best_guess: string | null; checked: string | null; status: BotQuestionStatus;
  escalate_at: string; created_at: string; answered_at: string | null; answered_by_user_id: string | null;
  sent_message_id: string | null; saved_answer_id: string | null; escalated_at: string | null; escalation_note: string | null;
};
export type SavedAnswer = { id: string; question: string; answer: string; created_at: string; updated_at: string; source_question_id: string | null };

/** When an unanswered question escalates: 30 minutes from 9 AM to 9 PM Central, else 10 AM. */
export const escalateAtMs = (createdMs: number) => overdueAtMs(createdMs);

// THE CHAT BANNER. A question that already ends in "?" doesn't get a second stop. Since 2026-12-10 the bot has
// already answered with its best guess, so the banner asks for a check, not a reply.
export function questionBanner(question: string): string {
  const q = question.trim().replace(/[.!]+$/, "");
  return `The bot answered with its best guess and wants this checked: ${q}${/[?]$/.test(q) ? "" : "."} Reply below if it needs correcting. Tick Save so the bot knows next time.`;
}
export const SAVE_TICK_LABEL = "Save as the bot's answer";

/** "Escalated" for a question from before 2026-12-10, when an unanswered one escalated; otherwise nothing:
 *  questions no longer escalate on a timer. */
export function escalatesText(q: Pick<BotQuestionRow, "status" | "escalate_at">, _nowMs: number): string {
  if (q.status === "escalated") return "Escalated";
  return "";
}

/** The second line of a closed row: "Saved", "Sent, not saved", "Answered, not saved", "Not needed", "Expired",
 *  "Escalated, not answered". An answer from the Bot Questions page that was not sent to the player carries a
 *  null sent_message_id; one from the chat always has the message. */
export function answeredLabel(q: Pick<BotQuestionRow, "status" | "saved_answer_id"> & { sent_message_id?: string | null }): string {
  if (q.saved_answer_id) return "Saved";
  if (q.status === "not_needed") return "Not needed";
  if (q.status === "expired") return "Expired";
  if (q.status === "answered") return q.sent_message_id === null ? "Answered, not saved" : "Sent, not saved";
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

// ── answering on the Bot Questions page (Ryan, 2026-12-30; Figma 23785:45) ──────────────────────────

export const REMEMBER_LABEL = "Remember for next time";
export const SEND_LABEL = "Also send to the player";
export const WINDOW_CLOSED_WHY = "WhatsApp's 24 hour window is closed, so this can't be sent.";

/** Whether "Also send to the player" can be ticked, and the line under it when it can't, or can only partly. */
export function sendOption(players: readonly { can_send: boolean }[]): { enabled: boolean; note: string | null } {
  const can = players.filter((p) => p.can_send).length;
  if (can === 0) return { enabled: false, note: players.length > 1 ? "WhatsApp's 24 hour window is closed for all of these players, so this can't be sent." : WINDOW_CLOSED_WHY };
  if (can < players.length) return { enabled: true, note: `It can go to ${can} of ${players.length} players. WhatsApp's 24 hour window is closed for the other${players.length - can === 1 ? "" : "s"}.` };
  return { enabled: true, note: null };
}

/** "Asked by 3 players" for a group; nothing for one player (the row shows their name instead). */
export const askedByText = (n: number) => (n > 1 ? `Asked by ${n} players` : "");

// GROUPS. Questions that ask the same thing share a group_id: the id of the group's first question. The
// model says which NEW question is the same as which open one; this is the bookkeeping, and it only ever
// joins what it was told to join. Unsure is no entry, and no entry is never merged.
export type GroupRow = { id: string; group_id: string | null; created_at: string };
export function applySameAs(rows: readonly GroupRow[], sameAs: readonly { id: string; same_as_id: string | null }[]): Map<string, string> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const parent = new Map<string, string>();
  const find = (x: string): string => { const p = parent.get(x) ?? x; if (p === x) return x; const r = find(p); parent.set(x, r); return r; };
  // What is already grouped stays together.
  for (const r of rows) if (r.group_id && byId.has(r.group_id)) parent.set(find(r.id), find(r.group_id));
  for (const s of sameAs) {
    if (!s.same_as_id || s.id === s.same_as_id || !byId.has(s.id) || !byId.has(s.same_as_id)) continue;
    parent.set(find(s.id), find(s.same_as_id));
  }
  const members = new Map<string, GroupRow[]>();
  for (const r of rows) { const k = find(r.id); members.set(k, [...(members.get(k) ?? []), r]); }
  const out = new Map<string, string>();
  for (const g of members.values()) {
    if (g.length < 2) continue;
    // An existing group id wins, so a group never changes its name; else the oldest question's id.
    const key = g.find((r) => r.group_id)?.group_id ?? [...g].sort((a, b) => a.created_at.localeCompare(b.created_at))[0].id;
    for (const r of g) if (r.group_id !== key) out.set(r.id, key);
  }
  return out;
}

/** QUESTIONS ABOUT ONE MATCH EXPIRE when that match is over. Never one asked before this shipped: Ryan is
 *  answering those 23 himself (2026-12-30). */
export const EXPIRY_STARTS_ISO = "2026-12-31T06:00:00.000Z";
export const canExpire = (createdAtIso: string) => createdAtIso >= EXPIRY_STARTS_ISO;

/** WHAT A RESOLVE REQUEST ASKS FOR. A player is messaged ONLY when send_to_player is exactly true: a missing
 *  key, "true", 1 or anything else sends nothing. remember is on unless it is exactly false. */
export type ResolvePlan = { action: "not_needed" } | { action: "answer"; text: string; remember: boolean; send: boolean; confirm: boolean };
export function resolveRequest(body: unknown): ResolvePlan | { error: string } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (b.action === "not_needed") return { action: "not_needed" };
  if (b.action !== "answer") return { error: "Say what to do: answer or not_needed." };
  const text = typeof b.text === "string" ? b.text.trim() : "";
  if (!text) return { error: "Write an answer first." };
  if (text.length > 2000) return { error: "That answer is over 2,000 characters." };
  return { action: "answer", text, remember: b.remember !== false, send: b.send_to_player === true, confirm: b.confirm === true };
}
