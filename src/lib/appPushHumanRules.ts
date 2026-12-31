// The pure rules of the staff app's Needs a human push (appPushHuman.ts), apart so they run in tests.

import { NO_DRAFT_YET, type Attention } from "./crmAttention";
import { cityPushRecipients } from "./aiDraftPolicy";

/** The tick drafts a thread 30 s after its last player message (aiDraftAutoRun DRAFT_AFTER_MS); two more
 *  ticks of grace before "No draft yet" is taken as final. */
export const DRAFT_SETTLE_MS = 30e3 + 120e3;

export type WaitMsg = { direction: "inbound" | "outbound"; sent_at: string; sent_by_user_id: string | null; media_kind: string | null };

/** When this wait began: the first player message after the last message a person on staff sent. Bot
 *  replies, auto-sent drafts and a strike holding reply carry no sender, so they do not end a wait.
 *  A reaction is not a message (loadAttention skips it too). Null: nothing from the player since. */
export function waitStartOf(msgs: WaitMsg[]): string | null {
  let lastStaff = -1;
  msgs.forEach((m, i) => { if (m.direction === "outbound" && m.sent_by_user_id) lastStaff = i; });
  const first = msgs.slice(lastStaff + 1).find((m) => m.direction === "inbound" && m.media_kind !== "reaction");
  return first?.sent_at ?? null;
}

/** Needs a human, and settled: any reason but "No draft yet", or "No draft yet" once no draft is coming. */
export function settledHuman(a: Attention & { entered_at: string }, now: number, hasModelKey: boolean): boolean {
  if (a.section !== "human") return false;
  if (a.reason !== NO_DRAFT_YET) return true;
  return !hasModelKey || now - Date.parse(a.entered_at) >= DRAFT_SETTLE_MS;
}

type Staff = { id: string; is_admin?: boolean | null; can_access_chats?: boolean | null; is_service_account?: boolean | null; city_identifier?: string | null };

/** The first push. The assignee; with nobody assigned, the thread's city's chat staff when the city has
 *  any (2026-11-02), otherwise every unconfined chat staff member (admin or Player Chats, not a service
 *  account). A confined account only ever sees its own city's threads (crmScope), so it is only pushed
 *  those. Admins join after ESCALATE_AFTER_MS with no staff reply: escalationRecipients. */
export function humanRecipients(staff: Staff[], assigneeId: string | null, cityCode: string | null = null): string[] {
  return cityPushRecipients(staff, { assigneeId, cityCode }, "first");
}
export function escalationRecipients(staff: Staff[], assigneeId: string | null, cityCode: string | null): string[] {
  return cityPushRecipients(staff, { assigneeId, cityCode }, "escalate");
}
export const escalationPath = (inboundMessageId: string) => `/crm/human-push/${inboundMessageId}/escalate`;

/** "Bryan O. · ATX · Category other always goes to a person." An unlinked thread is named by the last
 *  four digits of its number; a missing city is left out. */
export function humanPushText(player: { first_name: string | null; last_name: string | null; preferable_city_normalized: string | null } | null, phone: string, reason: string): { title: string; body: string } {
  const first = player?.first_name?.trim() ?? "", last = player?.last_name?.trim() ?? "";
  const name = first || last ? (last ? `${first} ${last[0].toUpperCase()}.`.trim() : first) : `Number ending ${phone.replace(/\D/g, "").slice(-4)}`;
  const city = player?.preferable_city_normalized?.trim() || null;
  // A reason can be a raw model error (measured: a 400 body of several hundred characters); the
  // notification keeps its first 120 characters and the thread note shows it whole.
  const r = reason.replace(/\s+/g, " ").trim();
  const shown = r.length > 120 ? `${r.slice(0, 119).trimEnd()}…` : r;
  return { title: "Needs a person", body: [name, city, shown].filter(Boolean).join(" · ") };
}

// ── nothing old may send a push (Ryan, 2026-12-31) ─────────────────────────────────────────────
// The day an open bot question stopped hiding chats, nine chats came back into Needs a person at once, some
// two weeks old. They, and any other backlog, come back silently: a chat pushes only when its latest player
// message arrived after launch. A player on an old chat who writes again is a new message, and does push.
// Moved forward with the routing rules of 2026-12-31 (who gets which push): nothing from before THEM pushes either.
export const PUSH_LAUNCH_ISO = "2026-12-31T20:20:00.000Z";
export function arrivedAfterLaunch(latestPlayerMessageIso: string | null | undefined, launchMs: number = Date.parse(PUSH_LAUNCH_ISO)): boolean {
  const t = Date.parse(latestPlayerMessageIso ?? "");
  return Number.isFinite(t) && t >= launchMs;
}

// ── Ryan's handoff pushes (2026-11-29) ─────────────────────────────────────────────────────────
// City staff keep the first push. Ryan also gets it directly for every real handoff (thanks and ok aren't
// one: crmAttentionLoad). When the wait goes overdue (awaitingReply.overdueAtMs) Ryan and the admins are
// pushed, then Ryan alone every 2 hours until a person replies, for up to OVERDUE_PUSH_FOR_MS.
export const RYAN_PUSH_EMAIL = "rmancuso@playmatchday.com";
export const OVERDUE_REPEAT_MS = 2 * 3600e3;
export const OVERDUE_PUSH_FOR_MS = 72 * 3600e3;
export function withRyan(ids: readonly string[], staff: readonly { id: string; email?: string | null; is_service_account?: boolean | null }[]): string[] {
  const ryan = staff.find((u) => (u.email ?? "").toLowerCase() === RYAN_PUSH_EMAIL && u.is_service_account !== true);
  return [...new Set([...ids, ...(ryan ? [ryan.id] : [])])];
}
/** Which overdue push is due: 0 at the overdue time, then 1, 2... every 2 hours. Null before it. */
export function overdueStep(overdueAtMs: number, now: number): number | null {
  if (!Number.isFinite(overdueAtMs) || now < overdueAtMs) return null;
  return Math.floor((now - overdueAtMs) / OVERDUE_REPEAT_MS);
}
export const overduePath = (inboundMessageId: string, step: number) => `/crm/human-push/${inboundMessageId}/overdue/${step}`;
/** "42 min", "3h 10m", "2 days". */
export function waitedText(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60e3));
  if (min < 60) return `${min} min`;
  if (min < 48 * 60) { const h = Math.floor(min / 60), m = min % 60; return m ? `${h}h ${m}m` : `${h}h`; }
  return `${Math.floor(min / 1440)} days`;
}
/** Frame 22234:339: "Overdue · Marco Ruiz, Houston" / "Lost wallet at ATH Pearland. Waiting 42 min for a person." */
export function overduePushText(player: { first_name: string | null; last_name: string | null; preferable_city_normalized: string | null } | null, phone: string, reason: string, waitedMs: number): { title: string; body: string } {
  const name = [player?.first_name?.trim(), player?.last_name?.trim()].filter(Boolean).join(" ") || `Number ending ${phone.replace(/\D/g, "").slice(-4)}`;
  const city = player?.preferable_city_normalized?.trim();
  const r = reason.replace(/\s+/g, " ").trim().replace(/[.!]+$/, "");
  const shown = r.length > 100 ? `${r.slice(0, 99).trimEnd()}…` : r;
  return { title: `Overdue · ${name}${city ? `, ${city}` : ""}`, body: `${shown}. Waiting ${waitedText(waitedMs)} for a person.` };
}

/** Who an overdue push goes to (Ryan, 2026-11-29). Assigned: the assignee and Ryan, every step. Unassigned:
 *  Ryan and the unconfined admins at the overdue time, then Ryan alone every 2 hours. */
export function overdueRecipients(staff: readonly { id: string; email?: string | null; is_service_account?: boolean | null }[], assigneeId: string | null, step: number, admins: readonly string[]): string[] {
  if (assigneeId && staff.some((u) => u.id === assigneeId && u.is_service_account !== true)) return withRyan([assigneeId], staff);
  return withRyan(step === 0 ? admins : [], staff);
}
