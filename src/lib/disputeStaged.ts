import "server-only";
// Is a dispute's draft staged right now? Read from change_log, the only record of our Stripe writes: the latest
// LANDED row among "stage in Stripe" and "withdraw draft" for the dispute decides. Used by the list (the Staged
// tag), the packet panel (the deadline line and Withdraw), and the 3-day alert ("not yet staged").
import { makeServerClient } from "@/lib/supabaseServer";

export const STAGE_SOURCE = "Disputes · stage in Stripe";
export const WITHDRAW_SOURCE = "Disputes · withdraw draft";

export type Staged = { at: string; by: string | null; fields: string[]; replaced: string[] };

/** Map of dispute id to its staged draft, for those whose latest landed write is a staging. Throws on a read error. */
export async function stagedState(ids: string[]): Promise<Map<string, Staged>> {
  const out = new Map<string, Staged>();
  if (!ids.length) return out;
  const { data, error } = await makeServerClient().from("change_log")
    .select("endpoint, source, created_at, actor_name, request_body")
    .in("source", [STAGE_SOURCE, WITHDRAW_SOURCE]).eq("outcome", "landed")
    .in("endpoint", ids.map((id) => `stripe:disputes/${id}`))
    .order("created_at", { ascending: false }).limit(1000);
  if (error) throw new Error(`change_log read failed: ${error.message}`);
  const seen = new Set<string>();
  for (const r of data ?? []) {
    const id = String(r.endpoint).replace("stripe:disputes/", "");
    if (seen.has(id)) continue;
    seen.add(id);
    if (r.source !== STAGE_SOURCE) continue;
    const b = (r.request_body ?? {}) as { fields?: unknown; replaced?: unknown };
    out.set(id, {
      at: r.created_at as string, by: (r.actor_name as string | null) ?? null,
      fields: Array.isArray(b.fields) ? b.fields.map(String) : [],
      replaced: Array.isArray(b.replaced) ? b.replaced.map(String) : [],
    });
  }
  return out;
}
