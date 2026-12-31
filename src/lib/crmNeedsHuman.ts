import "server-only"; // no-op under --conditions=react-server
// NEEDS A HUMAN, COUNTED IN ONE PLACE (Ryan, 2026-12-22). The Chats badge on the desktop rail, the
// "Needs a human" count on the staff app's Chats screen (both through /api/crm/threads/awaiting-count)
// and the number on the staff app's icon (the push payload and the badge sync, src/lib/appPush) all read
// this, so they cannot drift. Before this the icon counted every waiting chat by the old assignee rule:
// chats the bot was handling, a thanks or an ok, and chats waiting on a bot question were all in it.
//
// The rule: open threads whose last message is the player's and are owed a reply (isAwaitingReply), plus
// strike holding replies owed a person, kept only when their section is "human" (crmAttention through
// loadAttention). A person's count is those threads in their scope: every city for an unconfined account,
// only threads whose city_code is their city for a confined one (crmScope).

import type { SupabaseClient } from "@supabase/supabase-js";
import { isAwaitingReply } from "./awaitingReply";
import { loadAttention, strikeHoldingThreadIds } from "./crmAttentionLoad";
import { confinedCity, isConfined, type ConfinableRow } from "./cityConfinement";

/** last_message_at: when the player last wrote, for "has this person opened it since". Absent = not known. */
export type HumanThread = { id: string; city_code: string | null; last_message_at?: string | null };
/** exact false: the sections could not be read, so `threads` is everyone waiting (never a false zero). */
export type NeedsHuman = { threads: HumanThread[]; exact: boolean };

const PAGE = 1000;

/** Every thread in Needs a human right now, in every city. Throws when the threads cannot be read. */
export async function loadNeedsHuman(sb: SupabaseClient, now: number = Date.now()): Promise<NeedsHuman> {
  type Row = HumanThread & { last_message_preview: string | null; last_message_at: string | null; no_reply_needed_at: string | null };
  const rows: Row[] = [];
  for (let from = 0; from < 20000; from += PAGE) {
    const r = await sb.from("crm_threads").select("id, city_code, last_message_preview, last_message_at, no_reply_needed_at")
      .eq("status", "open").eq("last_message_direction", "inbound").order("id").range(from, from + PAGE - 1);
    if (r.error) throw new Error(r.error.message);
    rows.push(...((r.data ?? []) as Row[]));
    if ((r.data ?? []).length < PAGE) break;
  }
  const waiting = rows.filter((r) => isAwaitingReply({ ...r, status: "open", last_message_direction: "inbound" }));
  try {
    const heldIds = await strikeHoldingThreadIds(sb, now);
    const held = heldIds.length ? await sb.from("crm_threads").select("id, city_code, last_message_at").in("id", heldIds).eq("status", "open").eq("last_message_direction", "outbound") : null;
    if (held?.error) throw new Error(held.error.message);
    const heldRows = (held?.data ?? []) as (HumanThread & { last_message_at: string })[];
    const attention = await loadAttention(sb, [
      ...waiting.map((r) => ({ id: r.id, awaiting: true, last_message_at: r.last_message_at ?? "" })),
      ...heldRows.map((r) => ({ id: r.id, awaiting: false, last_message_at: r.last_message_at })),
    ]);
    const all: HumanThread[] = [...waiting, ...heldRows].map((r) => ({ id: r.id, city_code: r.city_code ?? null, last_message_at: r.last_message_at ?? null }));
    return { threads: all.filter((t) => attention.get(t.id)?.section === "human"), exact: true };
  } catch (e) {
    console.error("[needs-human] sections unreadable, counting everyone waiting", e);
    return { threads: waiting.map((r) => ({ id: r.id, city_code: r.city_code ?? null, last_message_at: r.last_message_at ?? null })), exact: false };
  }
}

/** PURE. The count in one scope: null is every city, a city is only threads carrying that city. */
export function needsHumanCount(threads: readonly HumanThread[], scopeCity: string | null): number {
  return scopeCity ? threads.filter((t) => t.city_code === scopeCity).length : threads.length;
}

export type BadgeStaff = ConfinableRow & { id: string; is_admin?: boolean | null; can_access_chats?: boolean | null; is_service_account?: boolean | null };

/** PURE. Each person's icon badge: the count their Chats screen shows. No Player Chats, a service account
 *  or a city that cannot be resolved: 0. */
/** OPENING A CHAT CLEARS IT FOR THAT PERSON ONLY (Ryan, 2026-12-31): a chat they have opened since the player's
 *  latest message is off THEIR icon and nobody else's. `opened` holds "userId|threadId" for those. The count on
 *  the Chats screen is unchanged: the chat still needs a person. A new message from the player puts it back. */
export function badgeCounts(staff: readonly BadgeStaff[], threads: readonly HumanThread[], ids: readonly string[], opened: ReadonlySet<string> = new Set()): Map<string, number> {
  const out = new Map<string, number>();
  for (const id of ids) {
    const u = staff.find((s) => s.id === id);
    const reads = !!u && u.is_service_account !== true && (u.is_admin === true || u.can_access_chats === true);
    const city = u ? confinedCity(u) : null;
    out.set(id, !reads || (isConfined(u) && !city) ? 0 : needsHumanCount(threads.filter((t) => !opened.has(`${id}|${t.id}`)), city));
  }
  return out;
}
/** Which of these people have opened which Needs a human chat since its player last wrote. */
export async function openedSince(sb: SupabaseClient, threads: readonly HumanThread[], ids: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!threads.length || !ids.length) return out;
  const last = new Map(threads.map((t) => [t.id, t.last_message_at ?? null]));
  const r = await sb.from("crm_thread_reads").select("thread_id, user_id, last_read_at").in("user_id", [...ids]).in("thread_id", threads.map((t) => t.id));
  if (r.error) throw new Error(r.error.message);
  for (const x of r.data ?? []) {
    const at = last.get(String(x.thread_id));
    if (at && Date.parse(String(x.last_read_at)) >= Date.parse(at)) out.add(`${x.user_id}|${x.thread_id}`);
  }
  return out;
}
