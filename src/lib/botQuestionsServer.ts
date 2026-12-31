import "server-only";
// BOT QUESTIONS, the server half (0277). Every write goes through recordWrite into change_log, with ids and
// lengths only: a saved answer is a message a player was sent, and a message body is never logged.

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { recordWrite, supabaseLogStore } from "@/lib/changeLog";

export const BOT_ANSWERS_SOURCE = "bot-answers";

/** One logged Supabase write. True when the read-back says it landed. */
export async function loggedWrite(sb: SupabaseClient, a: {
  actorEmail: string | null; path: string; method: string; field: string; summary: string;
  body: Record<string, unknown>; read: () => Promise<Record<string, unknown>>; write: () => Promise<unknown>;
  landed: (after: Record<string, unknown>) => boolean;
}): Promise<{ landed: boolean; error?: string }> {
  const r = await recordWrite(
    {
      env: "production", source: BOT_ANSWERS_SOURCE, actorName: a.actorEmail ?? "unknown", actorEmail: a.actorEmail, saveId: randomUUID(),
      matchId: null, matchName: null, method: a.method, path: a.path, body: a.body, keys: [], label: (k) => k,
      applied: (_b, after) => a.landed(after),
      changes: [{ key: "bot", field: a.field, before: "", after: a.summary }],
    },
    { readResource: a.read, write: a.write, now: () => new Date().toISOString() },
    supabaseLogStore(),
  );
  return { landed: r.outcome === "landed", error: r.error?.message };
}

/** Throws a Supabase error so recordWrite records FAILED rather than a quiet no-op. */
export const must = <T extends { error: { message: string } | null }>(r: T): T => { if (r.error) throw new Error(r.error.message); return r; };
export const sbRow = async (sb: SupabaseClient, table: string, id: string): Promise<Record<string, unknown>> =>
  ((await sb.from(table).select("*").eq("id", id).maybeSingle()).data ?? {}) as Record<string, unknown>;

// THE CONFLICT CHECK (Ryan, 2026-12-30): a new or edited saved answer against the other saved answers and
// the playbook. conflicts carries both sides: what the new answer is up against, word for word. failed is
// set when the check could not run (no key, the model call failed): the caller shows that and asks, it
// never treats "couldn't check" as "no conflict".
import { loadPlaybook } from "@/lib/aiDraftPlaybook";
import { findConflicts } from "@/lib/botTeach";

export type ShownConflict = { source: "saved" | "playbook"; saved_answer_id: string | null; saved_question: string | null; says: string; why: string };
export async function savedConflicts(sb: SupabaseClient, a: { question: string; answer: string; exceptId: string | null }): Promise<{ conflicts: ShownConflict[]; failed: string | null }> {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) return { conflicts: [], failed: "The conflict check couldn't run: no model key is set." };
  try {
    const saved = await sb.from("crm_bot_answers").select("id, question, answer").is("deleted_at", null).order("updated_at", { ascending: false }).limit(200);
    if (saved.error) throw new Error(saved.error.message);
    const others = ((saved.data ?? []) as { id: string; question: string; answer: string }[]).filter((s) => s.id !== a.exceptId);
    const found = await findConflicts(apiKey, { question: a.question, answer: a.answer, saved: others, playbook: loadPlaybook().text });
    return {
      failed: null,
      conflicts: found.map((c) => {
        const s = c.saved_answer_id ? others.find((o) => o.id === c.saved_answer_id) : null;
        // A saved answer is shown whole, as it is stored, not as the model quoted it.
        return { source: c.source, saved_answer_id: c.saved_answer_id, saved_question: s?.question ?? null, says: s?.answer ?? c.says, why: c.why };
      }),
    };
  } catch (e) {
    return { conflicts: [], failed: `The conflict check couldn't run: ${e instanceof Error ? e.message.slice(0, 160) : "unknown error"}` };
  }
}
