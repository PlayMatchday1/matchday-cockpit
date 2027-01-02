/* READING A CITY'S STRIPE ACCOUNT FROM OUR OWN COPY (the rule itself is lib/cityAccount). Server-only.
 * A city's newest match carries the city's own setting, so each code is one small read and MatchDay is not asked. */
import type { SupabaseClient } from "@supabase/supabase-js";
import { MATCH_ACCOUNT_SELECT, isUsAccount, rowAccount, type CityAccountRow } from "./cityAccount";
import { paymentsStripeAccount } from "./membershipRouteCommon";

/** The account a city code bills on. Throws when it can't be read. */
export async function cityCodeAccount(sb: SupabaseClient, code: string): Promise<number> {
  const r = await sb.from("mdapi_matches").select(`city_identifier, ${MATCH_ACCOUNT_SELECT}`).eq("city_identifier", code)
    .order("start_date_utc", { ascending: false }).limit(1).maybeSingle();
  if (r.error) throw new Error(`city ${code}: ${r.error.message}`);
  return rowAccount((r.data ?? { city_identifier: code }) as unknown as CityAccountRow);
}

/** Which of these city codes are off the US account. Throws rather than calling an unread city US. */
export async function offUsCityCodes(sb: SupabaseClient, codes: Iterable<string>): Promise<Set<string>> {
  const all = [...new Set(codes)].filter(Boolean);
  const accounts = await Promise.all(all.map((c) => cityCodeAccount(sb, c)));
  return new Set(all.filter((_, i) => !isUsAccount(accounts[i])));
}

/** The account a chat is about: the linked player's (the membership they hold, else their home city), else the chat's city. */
export async function threadStripeAccount(sb: SupabaseClient, env: "staging" | "production", threadId: string): Promise<number> {
  const t = await sb.from("crm_threads").select("player_id, city_code").eq("id", threadId).maybeSingle();
  if (t.error) throw new Error(t.error.message);
  if (t.data?.player_id != null) return paymentsStripeAccount(sb, env, String(t.data.player_id), null);
  return t.data?.city_code ? cityCodeAccount(sb, t.data.city_code as string) : rowAccount({});
}
