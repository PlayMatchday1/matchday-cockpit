// Sync GET /admin/clubs → mdapi_clubs (0279). Server-only. NIGHT PASS, 08:40 UTC (nightPass.ts).
//
// The club list a player picks the club they support from (1.91 Player Card). The Player Profiles
// page needs it only for names: mdapi_users.club_id is the backend's clubs.id.
//
// THE ENDPOINT, from the backend's clubs.service adminList and a production read on 2026-12-06:
//   - Admins only. Response { items, totalItems }; 560 clubs that day.
//   - page from 1, limit at most 50 (the DTO's @Max(50)), ordered by name. Hidden clubs included.
// ~12 requests a night, paced (one a second, no retries, the first error stops the run; the retry
// is the next night's run).
//
// ROWS ARE NEVER DELETED. A club missing from the list keeps its last row, so a player who still
// points at it keeps a name. The list is ordered by name with no stable key, so a club added or
// renamed between two page reads can shift a row across pages; the next night's read corrects it.

import type { SupabaseClient } from "@supabase/supabase-js";
import { getPacedClient, type PacedClient } from "./matchdayApi";

export const CLUBS_PAGE_LIMIT = 50;
/** A runaway guard: the walk stops after this many pages whatever totalItems says. */
const MAX_PAGES = 100;

type ApiClub = {
  id?: unknown; name?: unknown; shortName?: unknown; country?: unknown; countryCode?: unknown;
  league?: unknown; isActive?: unknown;
};

export type ClubRow = {
  id: number; name: string; short_name: string | null; country: string | null; country_code: string | null;
  league: string | null; is_active: boolean; synced_at: string;
};

export type ClubsSyncResult = { totalItems: number; pages: number; upserted: number; skipped: number; apiCalls: number };

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

export function mapClub(c: ApiClub, syncedAt: string): ClubRow | null {
  const name = str(c.name);
  if (typeof c.id !== "number" || !Number.isInteger(c.id) || !name) return null;
  return {
    id: c.id, name, short_name: str(c.shortName), country: str(c.country), country_code: str(c.countryCode),
    league: str(c.league), is_active: c.isActive !== false, synced_at: syncedAt,
  };
}

export async function syncMdapiClubs(sb: SupabaseClient, deps: { client?: PacedClient } = {}): Promise<ClubsSyncResult> {
  const client = deps.client ?? getPacedClient();
  const syncedAt = new Date().toISOString();
  const byId = new Map<number, ClubRow>();
  let totalItems = 0, pages = 0, skipped = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await client.get<{ items?: unknown; totalItems?: unknown }>("/admin/clubs", { page, limit: CLUBS_PAGE_LIMIT });
    if (!Array.isArray(res?.items) || typeof res.totalItems !== "number") {
      throw new Error(`/admin/clubs page ${page} is not { items, totalItems }`);
    }
    pages++;
    if (page === 1) totalItems = res.totalItems;
    for (const c of res.items as ApiClub[]) {
      const row = mapClub(c, syncedAt);
      if (row) byId.set(row.id, row); else skipped++;
    }
    if (res.items.length < CLUBS_PAGE_LIMIT || page * CLUBS_PAGE_LIMIT >= totalItems) break;
  }
  if (totalItems > 0 && byId.size === 0) throw new Error(`/admin/clubs reported ${totalItems} clubs and none could be read`);
  const rows = [...byId.values()];
  for (let i = 0; i < rows.length; i += 200) {
    const { error } = await sb.from("mdapi_clubs").upsert(rows.slice(i, i + 200), { onConflict: "id" });
    if (error) throw new Error(`mdapi_clubs upsert: ${error.message}`);
  }
  return { totalItems, pages, upserted: rows.length, skipped, apiCalls: client.calls };
}
