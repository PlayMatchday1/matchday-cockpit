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
