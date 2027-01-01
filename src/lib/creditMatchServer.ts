import "server-only"; // no-op under --conditions=react-server
// THE LIVE HALF OF "A BOT CREDIT IS FOR ONE MATCH" (src/lib/creditMatch.ts has the rules). READ ONLY.
//
// liveCreditRefusal runs right before a credit is written, for the bot's own send and the staff button alike.
// It is ONE request to MatchDay (that match's roster, GET /admin/matches/{id}/players, the same read the roster
// panel makes) plus our own database. Nothing is retried: a read that fails is a refusal, and a person checks.
import type { SupabaseClient } from "@supabase/supabase-js";
import { apiGet } from "@/lib/matchdayStageApi";
import { FULL_EDITOR_ENV } from "@/lib/matchEnv";
import type { StoredAction } from "@/lib/aiDraftRun";
import { bookingFor, creditWriteRefusal, BOOKING_UNREADABLE, type Booking, type RosterRow } from "@/lib/creditMatch";

const ENV = FULL_EDITOR_ENV;
type LiveRow = RosterRow & { canceledAt?: string | null };
const LOCKED = ["applying", "landed", "unknown"];

/** Matches this player was already credited for by a draft's credit (the bot's, or staff pressing the button). */
export async function creditedMatchIds(sb: SupabaseClient, playerId: number, exceptDraftId?: string): Promise<Set<number>> {
  let q = sb.from("crm_ai_drafts").select("id, action").eq("action->>kind", "credit").eq("action->>player_id", String(playerId)).in("action_status", LOCKED);
  if (exceptDraftId) q = q.neq("id", exceptDraftId);
  const r = await q;
  if (r.error) throw new Error(r.error.message);
  const out = new Set<number>();
  for (const d of r.data ?? []) { const id = Number((d.action as { match_id?: unknown } | null)?.match_id); if (Number.isInteger(id) && id > 0) out.add(id); }
  return out;
}

/** Was a credit added to this account by hand (change_log, production, landed, balance went up) after `sinceIso`? */
export async function creditAddedSince(sb: SupabaseClient, playerId: number, sinceIso: string): Promise<boolean> {
  const r = await sb.from("change_log").select("outcome, changes, created_at").eq("endpoint", `/admin/players/${playerId}/profile`).eq("env", "production").gt("created_at", sinceIso);
  if (r.error) throw new Error(r.error.message);
  return (r.data ?? []).some((row) => row.outcome === "landed" && ((row.changes as { key: string; before: unknown; after: unknown }[] | null) ?? [])
    .some((c) => c.key === "creditAmount" && Number(c.after) > Number(c.before)));
}

/** Why this credit must not be written now, or null. Never throws: anything unreadable is a refusal. */
export async function liveCreditRefusal(sb: SupabaseClient, action: StoredAction, draftId: string, now: number = Date.now()): Promise<string | null> {
  const matchId = action.match_id ?? null;
  if (matchId == null) return creditWriteRefusal({ matchId: null, booking: null, startUtc: null, cutShort: false, creditedBefore: null, creditSinceCancel: null, now });
  try {
    const [roster, match, cut, credited] = await Promise.all([
      apiGet<LiveRow[] | { data?: LiveRow[] }>(ENV, `/admin/matches/${matchId}/players`),
      sb.from("mdapi_matches").select("start_date_utc").eq("api_id", matchId).maybeSingle(),
      sb.from("match_cut_short").select("match_id").eq("env", "production").eq("match_id", matchId).limit(1),
      creditedMatchIds(sb, action.player_id, draftId),
    ]);
    if (match.error || cut.error) return BOOKING_UNREADABLE;
    const rows = Array.isArray(roster) ? roster : Array.isArray(roster?.data) ? roster.data : null;
    if (!rows) return BOOKING_UNREADABLE;
    const booking: Booking = bookingFor(rows, action.player_id);
    const startUtc = (match.data?.start_date_utc as string | null) ?? null;
    // "Since": the player's own cancel of this match, or kickoff when they kept their spot.
    const cancels = rows.filter((r) => Number(r.userId) === action.player_id && r.isCancelled === true && r.canceledAt).map((r) => Date.parse(String(r.canceledAt))).filter(Number.isFinite);
    const since = cancels.length ? new Date(Math.min(...cancels)).toISOString() : startUtc;
    const creditSinceCancel = since ? await creditAddedSince(sb, action.player_id, since) : null;
    return creditWriteRefusal({ matchId, booking, startUtc, cutShort: (cut.data ?? []).length > 0, creditedBefore: credited.has(matchId), creditSinceCancel, now });
  } catch (e) {
    console.error("[ai-draft] credit preflight unreadable", e instanceof Error ? e.name : "unknown");
    return BOOKING_UNREADABLE;
  }
}
