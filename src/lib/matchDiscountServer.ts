import "server-only"; // no-op under --conditions=react-server (the scripts)
import type { SupabaseClient } from "@supabase/supabase-js";
import { makeServerClient } from "@/lib/supabaseServer";
import { DISCOUNTED_PRICE_KEY, NORMAL_PRICE_KEY, discountPricesFromLog } from "@/lib/matchDiscount";

/* THE DISCOUNTED PRICES A MATCH HAS HAD, from our own change_log (matchDiscount.ts discountPricesFromLog says
 * why this is the only record). The client must be the SERVICE client: change_log has no read policy, on
 * purpose. Landed PUTs only, one environment (the mirror and every page that asks hold production ids), and
 * only rows whose changes name one of the two discount keys, so before the backend has discounts this reads
 * no rows at all.
 *
 * A FAILED READ IS SAID, NOT RETURNED AS "NONE": `error` is set and the map is empty, and the caller judges
 * every booking as it did before discounts. Never throws. */
export type DiscountPrices = { byMatch: Map<number, number[]>; error: string | null };
export async function readDiscountPrices(sb: SupabaseClient, matchIds: readonly number[], env = "production"): Promise<DiscountPrices> {
  const ids = [...new Set(matchIds.filter((n) => Number.isFinite(n)))];
  if (ids.length === 0) return { byMatch: new Map(), error: null };
  try {
    const rows: { match_id: unknown; changes: unknown }[] = [];
    for (let i = 0; i < ids.length; i += 200) {
      const part = ids.slice(i, i + 200);
      for (const key of [DISCOUNTED_PRICE_KEY, NORMAL_PRICE_KEY]) {
        const r = await sb.from("change_log").select("match_id, changes")
          .eq("env", env).eq("outcome", "landed").eq("method", "PUT").in("match_id", part)
          .contains("changes", JSON.stringify([{ key }])).limit(1000);
        if (r.error) return { byMatch: new Map(), error: `change_log: ${r.error.message}` };
        rows.push(...((r.data ?? []) as { match_id: unknown; changes: unknown }[]));
      }
    }
    return { byMatch: discountPricesFromLog(rows), error: null };
  } catch (e) {
    return { byMatch: new Map(), error: e instanceof Error ? e.message : String(e) };
  }
}

/** The same read with its own service client, for callers that hold a user's client (the Gameday routes). */
export async function loadDiscountPrices(matchIds: readonly number[], env = "production"): Promise<DiscountPrices> {
  try { return await readDiscountPrices(makeServerClient(), matchIds, env); }
  catch (e) { return { byMatch: new Map(), error: e instanceof Error ? e.message : String(e) }; }
}
