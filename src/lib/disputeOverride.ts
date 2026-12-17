import "server-only";
// A staff decision to fight a dispute whatever the checks say (Ryan, 2026-12-17, yazan: "The page says Weak, but I
// want to fight it"). Kept in change_log, like staged drafts (disputeStaged): one row per decision, the latest one
// for a dispute decides, and a "clear" row removes it. No migration: change_log already records who and when.
// The reason is staff's own note, never a player's message.
import { randomUUID } from "node:crypto";
import { makeServerClient } from "@/lib/supabaseServer";
import type { VerdictOverride } from "@/lib/disputesModel";

export const OVERRIDE_SOURCE = "Disputes · verdict override";

/** Map of dispute id to its standing override. Throws on a read error. */
export async function overrideState(ids: string[]): Promise<Map<string, VerdictOverride>> {
  const out = new Map<string, VerdictOverride>();
  if (!ids.length) return out;
  const { data, error } = await makeServerClient().from("change_log")
    .select("endpoint, created_at, actor_name, request_body")
    .eq("source", OVERRIDE_SOURCE).eq("outcome", "landed")
    .in("endpoint", ids.map((id) => `stripe:disputes/${id}`))
    .order("created_at", { ascending: false }).limit(1000);
  if (error) throw new Error(`change_log read failed: ${error.message}`);
  const seen = new Set<string>();
  for (const r of data ?? []) {
    const id = String(r.endpoint).replace("stripe:disputes/", "");
    if (seen.has(id)) continue;
    seen.add(id);
    const b = (r.request_body ?? {}) as { advice?: unknown; reason?: unknown };
    if (b.advice !== "fight") continue;
    out.set(id, { advice: "fight", by: (r.actor_name as string | null) ?? "staff", at: r.created_at as string, reason: typeof b.reason === "string" && b.reason ? b.reason : null });
  }
  return out;
}

/** Record a decision ("fight") or clear it. Returns false when the row was not written. */
export async function setOverride(id: string, advice: "fight" | "clear", reason: string | null, actor: { name: string; email: string }): Promise<boolean> {
  const { error } = await makeServerClient().from("change_log").insert({
    save_id: randomUUID(), actor_name: actor.name, actor_email: actor.email, source: OVERRIDE_SOURCE, env: "production",
    match_id: null, match_name: null, method: "OVERRIDE", endpoint: `stripe:disputes/${id}`,
    request_body: { disputeId: id, advice, reason: reason ? reason.slice(0, 500) : null }, outcome: "landed", server_said: null,
    changes: [{ key: "advice", field: "Advice", before: advice === "fight" ? "computed" : "Fight (staff decision)", after: advice === "fight" ? "Fight (staff decision)" : "computed" }],
  });
  return !error;
}
