// Server-only IO for the Veo auto-poster: post a video link into a match's
// Firestore thread (+ audit row), and load candidate mdapi matches for a
// venue on a date. Kept apart from src/lib/veo.ts so that file stays pure and
// unit-testable; everything here touches Firestore / Supabase.

import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { matchLocalStart, veoMessageText, type VeoCandidateRow } from "@/lib/veo";
import { postMessagePairBatch } from "@/lib/messagePairPost";
import { firestore } from "@/lib/firebaseAdmin";

export type PostResult = { copyMessageId: string; urlMessageId: string };

// Post the film into Chats/{chatId}/messages as TWO messages (copy line, then
// the bare video URL) via the shared atomic batch writer. Deterministic doc
// ids keyed on the recording make it idempotent; a full replay is a no-op. On
// a real Firestore failure the batch wrote NOTHING and this throws, so the
// caller leaves the recording NOT 'posted' (queued as post_failed) for retry.
export async function postVeoLinkToMatch(args: {
  supabase: SupabaseClient;
  recordingId: string;
  apiId: number;
  videoUrl: string;
  sentByUserId: string | null;
}): Promise<PostResult> {
  const { supabase, recordingId, apiId, videoUrl, sentByUserId } = args;
  const { copyMessageId, urlMessageId } = await postMessagePairBatch({
    supabase,
    chatId: String(apiId),
    copyDocId: `veo-${recordingId}-copy`,
    urlDocId: `veo-${recordingId}-url`,
    copyText: veoMessageText(),
    urlText: videoUrl,
    sentByUserId,
    auditTag: "veo:post",
  });
  return { copyMessageId, urlMessageId };
}

/* IS THIS FILM ALREADY IN THE CHAT, PUT THERE BY A PERSON? (Ryan, 2026-12-30.)
 *
 * The deterministic doc ids and veo_recording_posts only know what THIS system sent. Managers also paste
 * the Veo link into the match chat themselves, and on 2026-12-30 that cost 14 chats a second copy of a film
 * a manager had already posted by hand. So before any send, the chat itself is read: any message that is
 * not one of ours and whose text carries the recording id (the last segment of every Veo link, with or
 * without a trailing slash) means the film is already there.
 *
 * One read of one chat's messages. A FAILED READ THROWS: not knowing is not permission to
 * post, and the caller files the film as a failed post to retry. */
export async function chatAlreadyHasFilm(chatId: string, recordingId: string): Promise<boolean> {
  // No orderBy: an ordered read silently drops documents that lack the ordering field, and a message
  // written by the app is exactly the kind that might. A match chat is far below this ceiling.
  const snap = await firestore().collection("Chats").doc(chatId).collection("messages").limit(1500).get();
  return filmIsInMessages(snap.docs.map((d) => ({ id: d.id, text: (d.data() as { text?: unknown }).text })), recordingId);
}

/** Pure half of the check above, for the guard suite. */
export function filmIsInMessages(messages: readonly { id: string; text: unknown }[], recordingId: string): boolean {
  if (!recordingId) return false;
  const ours = new Set([`veo-${recordingId}-copy`, `veo-${recordingId}-url`]);
  return messages.some((m) => !ours.has(m.id) && typeof m.text === "string" && m.text.includes(recordingId));
}

// Load the candidate mdapi rows for a venue on a local date: resolve the
// venue's field_ids via fin_venue_fields, then pull that day's non-deleted
// matches. Date filtering uses start_date (venue-local wall clock at UTC
// offset), so the day's rows fall in [date 00:00Z, date 23:59:59Z]. The pure
// selectVeoMatches() then applies the ±window and re-checks the local date.
export async function loadVenueCandidates(
  supabase: SupabaseClient,
  finVenueId: number,
  matchDate: string,
): Promise<VeoCandidateRow[]> {
  const vf = await supabase
    .from("fin_venue_fields")
    .select("mdapi_field_id")
    .eq("fin_venue_id", finVenueId);
  if (vf.error) throw new Error(`fin_venue_fields query failed: ${vf.error.message}`);
  const fieldIds = (vf.data ?? []).map((r) => r.mdapi_field_id as number);
  if (fieldIds.length === 0) return [];

  const dayStart = `${matchDate}T00:00:00Z`;
  const dayEnd = `${matchDate}T23:59:59Z`;
  const m = await supabase
    .from("mdapi_matches")
    .select("api_id, field_id, start_date, is_cancelled")
    .in("field_id", fieldIds)
    .is("deleted_at", null)
    .gte("start_date", dayStart)
    .lte("start_date", dayEnd);
  if (m.error) throw new Error(`mdapi_matches query failed: ${m.error.message}`);
  return (m.data ?? []) as VeoCandidateRow[];
}

// Convenience: a match's local date + minutes for building an assign-time
// candidate label. Re-exported so route handlers don't reach into veo.ts for
// this one helper.
export { matchLocalStart };
