import "server-only";
// STOP THE BOT'S PENDING REPLY (Ryan, 2026-11-29). A reply in its hold is cancelled when a person presses
// Stop, starts typing in the chat, sends their own reply (text, media or template) or assigns the chat.
// Only a draft still `holding` moves: one already `sending` can't be called back, and that is reported.

import type { SupabaseClient } from "@supabase/supabase-js";

export type CancelWhy = "stop" | "typing" | "sent" | "assigned";
const WHY: Record<CancelWhy, string> = {
  stop: "Stopped", typing: "Stopped when a person started typing", sent: "Stopped because a person replied", assigned: "Stopped because the chat was assigned",
};
export const cancelWhy = (v: unknown): CancelWhy => (v === "typing" || v === "sent" || v === "assigned" ? v : "stop");

/** True when a holding reply was cancelled; false when there was none. Throws on a database error. */
export async function cancelPendingBotReply(sb: SupabaseClient, threadId: string, by: { email: string | null; appUserId: string | null }, why: CancelWhy): Promise<boolean> {
  const r = await sb.from("crm_ai_drafts")
    .update({ hold_status: "cancelled", hold_note: `${WHY[why]} (${by.email ?? "staff"}).`, hold_cancelled_by_user_id: by.appUserId })
    .eq("thread_id", threadId).eq("hold_status", "holding").select("id");
  if (r.error) throw new Error(r.error.message);
  return (r.data ?? []).length > 0;
}

/** The chat's pending bot reply, if any: holding (can be stopped) or sending (too late). */
export async function pendingBotReply(sb: SupabaseClient, threadId: string): Promise<{ status: "holding" | "sending"; hold_until: string | null } | null> {
  const r = await sb.from("crm_ai_drafts").select("hold_status, hold_until").eq("thread_id", threadId).in("hold_status", ["holding", "sending"]).order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (r.error) throw new Error(r.error.message);
  return r.data ? { status: r.data.hold_status as "holding" | "sending", hold_until: (r.data.hold_until as string | null) ?? null } : null;
}
