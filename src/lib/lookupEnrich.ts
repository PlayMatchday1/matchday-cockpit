import { MATCH_ACCOUNT_SELECT, stripeAccountOf } from "@/lib/cityAccount";
import "server-only";

/* PLAYER LOOKUP 2.0: THE READS THE API'S PLAYER RECORD CANNOT ANSWER (2026-12-09).
 *
 * All read-only, all against our own database, run after buildProfile so the chat pane's path is
 * unchanged. Each one fails soft: an error costs its own line on the page, never the profile.
 *
 *   where       field, city and manager per match, from mdapi_matches (refreshed hourly).
 *   promoCode   the code's name per booking, from mdapi_promocodes.
 *   chatThread  the player's Player Chats thread, by account id or phone. Threads only exist once a
 *               player has texted us; Clubhouse cannot start one.
 *   lastCredit  the newest LANDED credit change made through Clubhouse, from change_log. The log's
 *               read gate is admin, so the REASON is returned to admins only; everyone who can see
 *               the profile gets the amount, who and when.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { HistoryRow, MatchWhere } from "@/lib/matchHistory";
import { normalizePhone } from "@/lib/phone";

export type LastCredit = { at: string; deltaCents: number | null; afterCents: number | null; by: string | null; reason: string | null };

export async function enrichProfile<T extends HistoryRow>(sb: SupabaseClient, a: {
  playerId: number; phone: string | null; isAdmin: boolean; matches: T[];
}): Promise<{ matches: T[]; chatThreadId: string | null; lastCredit: LastCredit | null; notes: string[] }> {
  const notes: string[] = [];
  const matchIds = [...new Set(a.matches.map((m) => m.matchId).filter((x): x is number => x != null))];
  const promoIds = [...new Set(a.matches.map((m) => m.promocodeId).filter((x): x is number => x != null))];

  const [ms, ps, thread, credit] = await Promise.all([
    matchIds.length
      ? sb.from("mdapi_matches").select(`api_id, city_name, manager_first_name, manager_last_name, second_manager_id, field_title, ${MATCH_ACCOUNT_SELECT}`).in("api_id", matchIds)
      : Promise.resolve({ data: [], error: null }),
    promoIds.length
      ? sb.from("mdapi_promocodes").select("api_id, code").in("api_id", promoIds)
      : Promise.resolve({ data: [], error: null }),
    findThread(sb, a.playerId, a.phone),
    findLastCredit(sb, a.playerId, a.isAdmin),
  ]);

  const where = new Map<number, MatchWhere>();
  if (ms.error) notes.push("Field and manager could not be read.");
  for (const m of (ms.data ?? []) as unknown as Record<string, unknown>[]) {
    const mgr = [m.manager_first_name, m.manager_last_name].map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean).join(" ");
    where.set(m.api_id as number, {
      field: (m.field_title as string | null) ?? null,
      city: (m.city_name as string | null) ?? null,
      account: stripeAccountOf(m.city_account, m.city_name as string | null),
      manager: mgr || null,
      coManaged: m.second_manager_id != null,
    });
  }
  const codes = new Map<number, string>();
  if (ps.error) notes.push("Promo code names could not be read.");
  for (const p of (ps.data ?? []) as { api_id: number; code: string | null }[]) if (p.code) codes.set(p.api_id, p.code);

  const matches = a.matches.map((m) => ({
    ...m,
    where: m.matchId != null ? where.get(m.matchId) ?? null : null,
    promoCode: m.promocodeId != null ? codes.get(m.promocodeId) ?? null : null,
  }));
  return { matches, chatThreadId: thread, lastCredit: credit, notes };
}

async function findThread(sb: SupabaseClient, playerId: number, phone: string | null): Promise<string | null> {
  try {
    const e164 = normalizePhone(phone);
    const q = sb.from("crm_threads").select("id, last_message_at, created_at")
      .or(`player_id.eq.${playerId}${e164 ? `,phone_number.eq."${e164}"` : ""}`)
      .order("last_message_at", { ascending: false, nullsFirst: false }).limit(1);
    const { data, error } = await q;
    if (error) return null;
    return (data?.[0]?.id as string | undefined) ?? null;
  } catch { return null; }
}

async function findLastCredit(sb: SupabaseClient, playerId: number, isAdmin: boolean): Promise<LastCredit | null> {
  try {
    const { data, error } = await sb.from("change_log")
      .select("created_at, actor_name, actor_email, changes")
      .eq("endpoint", `/admin/players/${playerId}/profile`)
      .eq("outcome", "landed")
      .not("request_body->creditAmount", "is", null)
      .order("created_at", { ascending: false }).limit(1);
    if (error || !data?.length) return null;
    const r = data[0] as { created_at: string; actor_name: string | null; actor_email: string | null; changes: { key: string; before: unknown; after: unknown }[] | null };
    const ch = Array.isArray(r.changes) ? r.changes : [];
    const bal = ch.find((c) => c.key === "creditAmount");
    const before = typeof bal?.before === "number" ? bal.before : null;
    const after = typeof bal?.after === "number" ? bal.after : null;
    const reason = ch.find((c) => c.key === "reason");
    // actor_name is sometimes the email; show the staff member's name when we have one.
    let by = r.actor_name;
    const email = r.actor_email ?? (by && by.includes("@") ? by : null);
    if (email) {
      const u = await sb.from("app_users").select("full_name").eq("email", email).maybeSingle();
      const full = (u.data?.full_name as string | undefined)?.trim();
      if (full) by = full;
    }
    return {
      at: r.created_at,
      deltaCents: before != null && after != null ? after - before : null,
      afterCents: after,
      by,
      reason: isAdmin && typeof reason?.after === "string" ? reason.after : null,
    };
  } catch { return null; }
}
