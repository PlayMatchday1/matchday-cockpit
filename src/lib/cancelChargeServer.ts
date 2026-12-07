import "server-only"; // no-op under --conditions=react-server
// The reads behind /api/finance/cancel-charges (GET) and /api/admin/finance/cancel-charge (POST):
// why each cancelled match was cancelled, and any one-off saying what the field did (0280).
// The rule is in cancelCharge.ts; this only gathers what it needs.

import type { SupabaseClient } from "@supabase/supabase-js";
import { scheduleCancelReasons } from "./scheduleCancelReasons";
import type { CancelChargeInfo, MatchChargeOverride } from "./cancelCharge";

const CHUNK = 200;
export const CHARGE_TABLE = "fin_match_charge_overrides";

export type OverrideRow = { match_api_id: number; charged: boolean; reason: string; set_by_email: string; updated_at: string };
export const toOverride = (r: OverrideRow): MatchChargeOverride => ({ charged: r.charged === true, reason: r.reason, by: r.set_by_email, at: r.updated_at });
/** PostgREST's "no such table": the database has not run 0280 yet. */
export const tableMissing = (e: { code?: string; message?: string }) => e.code === "PGRST205" || e.code === "42P01" || /fin_match_charge_overrides/.test(e.message ?? "") && /not find|does not exist/.test(e.message ?? "");

export type Cancelled = { apiId: number; startDateUtc: string | null; players: number | null; fakePlayers: number | null; minPlayers: number | null };

export async function reasonsFor(sb: SupabaseClient, cancelled: Cancelled[]): Promise<{ charges: Record<string, CancelChargeInfo>; overridesAvailable: boolean }> {
  const reasons = await scheduleCancelReasons(sb, cancelled);
  const overrides = new Map<number, MatchChargeOverride>();
  let overridesAvailable = true;
  const ids = cancelled.map((m) => m.apiId);
  for (let i = 0; i < ids.length && overridesAvailable; i += CHUNK) {
    const r = await sb.from(CHARGE_TABLE).select("*").in("match_api_id", ids.slice(i, i + CHUNK));
    if (r.error) {
      if (tableMissing(r.error)) { overridesAvailable = false; break; }
      throw new Error(`${CHARGE_TABLE}: ${r.error.message}`);
    }
    for (const row of (r.data ?? []) as OverrideRow[]) overrides.set(Number(row.match_api_id), toOverride(row));
  }
  const charges: Record<string, CancelChargeInfo> = {};
  for (const m of cancelled) {
    const c = reasons.get(m.apiId);
    charges[String(m.apiId)] = { reason: c?.reason ?? "unknown", stored: c?.stored ?? false, note: c?.note ?? null, override: overrides.get(m.apiId) ?? null };
  }
  return { charges, overridesAvailable };
}

export const CANCELLED_COLS = "api_id, start_date_utc, player_count, fake_player_count, min_player_count";
export const toCancelled = (r: Record<string, unknown>): Cancelled => ({
  apiId: Number(r.api_id), startDateUtc: (r.start_date_utc as string | null) ?? null,
  players: (r.player_count as number | null) ?? null, fakePlayers: (r.fake_player_count as number | null) ?? null,
  minPlayers: (r.min_player_count as number | null) ?? null,
});

