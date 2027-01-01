import "server-only"; // no-op under --conditions=react-server
// TEACHING THE BOT: the two questions only a model can answer (Ryan, 2026-12-30).
//
//   findConflicts   does a new saved answer contradict a saved answer or the playbook? Ryan is shown both
//                   before anything is saved.
//   sortQuestions   which new bot question asks the same thing as one already open (unsure is never
//                   merged), and which is about one match only (it expires when that match is over).
//
// The same model, host guard and no-retry rule as the drafts (aiDraftDeps.callModel). Nothing about a
// player goes in: bot questions are scrubbed of names, phones and emails when they are written.

import Anthropic from "@anthropic-ai/sdk";
import { AI_DRAFT_MODEL, ANTHROPIC_HOST, assertAnthropicHost } from "./aiDraftModel";

/** The JSON of a structured reply: only from a reply that finished (end_turn), and only its last text block.
 *  Throws otherwise (schema_enforcement_failed, max_tokens, refusal): both callers treat a throw as "no answer",
 *  so nothing is merged and a save is not blocked on a half-read reply. */
export function jsonFromReply<T>(res: { stop_reason?: string | null; content: readonly { type: string; text?: string | null }[] }): T {
  if (res.stop_reason && res.stop_reason !== "end_turn") throw new Error(`The model stopped with ${res.stop_reason}.`);
  for (let i = res.content.length - 1; i >= 0; i--) { const b = res.content[i]; if (b.type === "text" && b.text && b.text.trim()) return JSON.parse(b.text) as T; }
  throw new Error("The model returned no text.");
}

async function askJson<T>(apiKey: string, system: string, user: string, schema: Record<string, unknown>, maxTokens: number): Promise<T> {
  const client = new Anthropic({ apiKey, baseURL: `https://${ANTHROPIC_HOST}`, maxRetries: 0, timeout: 50_000 });
  assertAnthropicHost(client.baseURL);
  const res = await client.messages.create({
    model: AI_DRAFT_MODEL, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }],
    output_config: { effort: "medium", format: { type: "json_schema", schema } },
  } as unknown as Parameters<typeof client.messages.create>[0]) as { stop_reason?: string | null; content: { type: string; text?: string }[] };
  return jsonFromReply<T>(res);
}

export type Conflict = { source: "saved" | "playbook"; saved_answer_id: string | null; says: string; why: string };

const CONFLICT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["conflicts"],
  properties: {
    conflicts: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["source", "saved_answer_id", "says", "why"],
        properties: {
          source: { type: "string", enum: ["saved", "playbook"] },
          saved_answer_id: { type: ["string", "null"] },
          says: { type: "string" },
          why: { type: "string" },
        },
      },
    },
  },
} as const;

/** Conflicts only: a saved answer or a playbook line that tells the bot something the new answer contradicts.
 *  The same thing said twice, or a new answer that adds detail, is not a conflict. */
export async function findConflicts(apiKey: string, a: { question: string; answer: string; saved: readonly { id: string; question: string; answer: string }[]; playbook: string }): Promise<Conflict[]> {
  const out = await askJson<{ conflicts: Conflict[] }>(
    apiKey,
    "You check a support bot's knowledge for contradictions. You are given the bot's PLAYBOOK, its SAVED ANSWERS, and one NEW ANSWER about to be saved. List every place where the playbook or a saved answer tells the bot something that CONTRADICTS the new answer: following both would give a player two different answers. Do not list agreement, overlap, or a new answer that only adds detail. For a saved answer, source is \"saved\" and saved_answer_id is its id. For the playbook, source is \"playbook\", saved_answer_id is null. says is the exact conflicting sentence or sentences, copied word for word, at most 300 characters. why is one short plain sentence, no dashes. If nothing contradicts it, return an empty list.",
    `PLAYBOOK:\n${a.playbook}\n\nSAVED ANSWERS:\n${JSON.stringify(a.saved, null, 2)}\n\nNEW ANSWER:\n${JSON.stringify({ question: a.question, answer: a.answer }, null, 2)}`,
    CONFLICT_SCHEMA as unknown as Record<string, unknown>, 1500,
  );
  const ids = new Set(a.saved.map((s) => s.id));
  return (out.conflicts ?? []).flatMap((c): Conflict[] => {
    if (!c || typeof c.says !== "string" || !c.says.trim()) return [];
    const says = c.says.trim().slice(0, 400), why = String(c.why ?? "").trim().slice(0, 240);
    // A saved answer the model names must be one it was given: a made-up id is dropped, never shown.
    if (c.source === "saved") return c.saved_answer_id && ids.has(c.saved_answer_id) ? [{ source: "saved", saved_answer_id: c.saved_answer_id, says, why }] : [];
    return [{ source: "playbook", saved_answer_id: null, says, why }];
  });
}

const SORT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["same_as", "one_match_ids"],
  properties: {
    same_as: { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "same_as_id"], properties: { id: { type: "string" }, same_as_id: { type: ["string", "null"] } } } },
    one_match_ids: { type: "array", items: { type: "string" } },
  },
} as const;

export type Sorted = { sameAs: { id: string; same_as_id: string | null }[]; oneMatchIds: string[] };

export async function sortQuestions(apiKey: string, open: readonly { id: string; question: string; is_new: boolean }[]): Promise<Sorted> {
  const out = await askJson<{ same_as: { id: string; same_as_id: string | null }[]; one_match_ids: string[] }>(
    apiKey,
    "You sort questions a support bot asked its owner. Each has an id, the question, and is_new. For every question with is_new true, give same_as_id: the id of ANOTHER question in the list that asks for the SAME fact or policy, so that one answer from the owner would settle both. Be strict: the same topic is not enough, and two questions about different matches, fields, dates or situations are not the same. If you are not sure, same_as_id is null. Never point a question at itself. Then list in one_match_ids every is_new question that is only about what is happening at ONE specific match on one date (is tonight's match running, where is the host, are the lights coming on) and will not matter once that match is over. A question about a rule, a price, how the app works or what to tell players in general is never in that list.",
    JSON.stringify(open, null, 2),
    SORT_SCHEMA as unknown as Record<string, unknown>, 2000,
  );
  const ids = new Set(open.map((o) => o.id)), fresh = new Set(open.filter((o) => o.is_new).map((o) => o.id));
  return {
    sameAs: (out.same_as ?? []).filter((s) => fresh.has(s.id) && (s.same_as_id == null || ids.has(s.same_as_id))),
    oneMatchIds: (out.one_match_ids ?? []).filter((id) => fresh.has(id)),
  };
}
