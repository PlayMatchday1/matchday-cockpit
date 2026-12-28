// A FIELDS PAGE SAVE REACHES THE LOCATIONS PAGE AT ONCE (Ryan, 2026-12-28), SERVER-ONLY, Supabase only.
//
// Locations reads a field's position from our stored copy of its matches (mdapi_matches.raw.field), which
// the match sync rewrites at :40 past each hour. Dresden Park's fix landed at 19:47 UTC, five minutes after
// a sync finished, so the map kept calling it missing. After a location save LANDS, the PUT route calls
// this with the row it just read back from MatchDay; no further MatchDay request is made.
//
// WHAT IT WRITES: lat, lng, cityId and updatedAt inside raw.field, on the field's newest matches, and the
// field's row in locations_played_fields, whose refreshed_at also tells every server instance to drop its
// kept map inputs (locationsInputs freshnessKey). Nothing else: a renamed field waits for the sync.
//
// THE SYNC WINS A TIE. Each match row is written only if its synced_at is still the one read here, so a
// sync running at the same moment is never overwritten with an older match.

import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

export type FieldLocation = { id: number; title: string; lat: number | null; lng: number | null; cityId: number | null; updatedAt?: string | null };
export type CopyResult = { ok: true; matches: number; skipped: number } | { ok: false; error: string };

/** The saved keys that move a field on the map. */
export const LOCATION_KEYS = ["lat", "lng", "cityId"] as const;
export const touchesLocation = (keys: string[]) => keys.some((k) => (LOCATION_KEYS as readonly string[]).includes(k));

/** The stored match with its field moved; everything else as it was. Null when it holds no field object. */
export function withFieldLocation(raw: unknown, f: FieldLocation): Record<string, unknown> | null {
  const r = raw as { field?: unknown } | null;
  if (!r || typeof r !== "object" || !r.field || typeof r.field !== "object") return null;
  return { ...r, field: { ...r.field, lat: f.lat, lng: f.lng, cityId: f.cityId, ...(f.updatedAt ? { updatedAt: f.updatedAt } : {}) } };
}

/** Readers take the newest copy of a field, so its newest matches are enough. Covers the 60-day window. */
const NEWEST = 300;
const AT_ONCE = 10;

export async function copyFieldLocation(sb: SupabaseClient, f: FieldLocation): Promise<CopyResult> {
  try {
    const { data, error } = await sb.from("mdapi_matches").select("api_id,synced_at,raw")
      .eq("field_id", f.id).is("deleted_at", null)
      .order("start_date", { ascending: false }).order("api_id", { ascending: false }).limit(NEWEST);
    if (error) throw new Error(`mdapi_matches read: ${error.message}`);
    const rows = (data ?? []) as { api_id: number; synced_at: string; raw: unknown }[];
    let matches = 0, skipped = 0;
    for (let i = 0; i < rows.length; i += AT_ONCE) {
      const done = await Promise.all(rows.slice(i, i + AT_ONCE).map(async (r) => {
        const raw = withFieldLocation(r.raw, f);
        if (!raw) return 0;
        const u = await sb.from("mdapi_matches").update({ raw }).eq("api_id", r.api_id).eq("synced_at", r.synced_at).select("api_id");
        if (u.error) throw new Error(`mdapi_matches update: ${u.error.message}`);
        return u.data?.length ?? 0;
      }));
      for (const n of done) if (n) matches++; else skipped++;
    }
    // Last, so an instance that sees the new refreshed_at also sees the new match rows.
    if (rows.length > 0) {
      const p = await sb.from("locations_played_fields").upsert(
        { field_id: f.id, title: f.title, city_id: f.cityId, lat: f.lat, lng: f.lng, refreshed_at: new Date().toISOString() },
        { onConflict: "field_id" });
      if (p.error) throw new Error(`locations_played_fields upsert: ${p.error.message}`);
    }
    return { ok: true, matches, skipped };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message.slice(0, 200) : "write failed" };
  }
}
