// GET /api/crm/bot-questions?tab=open|answered|saved|expired — the Bot Questions page (Figma 23785:45, 0277, 0296).
//
//   open      unanswered questions, oldest first. Questions that ask the same thing share a group_id and
//             come back with it, so the page draws one row for the group.
//   answered  questions that were answered or closed as not needed, newest first
//   saved     the bot's saved answers, newest first
//   expired   questions about one match that is over. Kept, never deleted.
//
// Each open question says whether its player can be sent a message now (WhatsApp's 24 hour window).
//
// Admins and anyone who can teach the bot. The player's words are read from crm_messages, never copied.

import type { SupabaseClient } from "@supabase/supabase-js";
import { authenticateCrm } from "@/lib/crmAuth";
import { isHandoffLine } from "@/lib/aiDraftModel";
import { weekStrip } from "@/lib/botQuestions";
import { whatsappWindowExpired } from "@/lib/crmWindow";

const Q_COLS_OLD = "id, thread_id, draft_id, based_on_message_id, question, best_guess, checked, status, escalate_at, created_at, answered_at, answered_by_user_id, sent_message_id, saved_answer_id, escalated_at, escalation_note";
// 0296's columns. Before it is applied a read naming them fails, and the read is made again without them.
const Q_COLS = `${Q_COLS_OLD}, group_id, match_id, match_ends_at, closed_at`;
type Sel = { data: Record<string, unknown>[] | null; error: { message: string } | null };
async function questions(run: (cols: string) => PromiseLike<Sel>): Promise<Sel & { migrated: boolean }> {
  const a = await run(Q_COLS);
  if (!a.error) return { ...a, migrated: true };
  if (!/group_id|match_id|match_ends_at|closed_at/.test(a.error.message)) return { ...a, migrated: false };
  return { ...(await run(Q_COLS_OLD)), migrated: false };
}

export async function GET(req: Request) {
  const auth = await authenticateCrm(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  if (!auth.isOpsAdmin && !auth.canTeachBot) return Response.json({ error: "Bot Questions is for admins" }, { status: 403 });
  const sb = auth.supabase;
  const tab = new URL(req.url).searchParams.get("tab") ?? "open";
  const now = Date.now();

  const [openQ, answeredCount, savedCount, expiredCount] = await Promise.all([
    questions((cols) => sb.from("crm_bot_questions").select(cols).in("status", ["open", "escalated"]).is("answered_at", null).order("created_at", { ascending: true }).limit(200) as unknown as PromiseLike<Sel>),
    sb.from("crm_bot_questions").select("id", { count: "exact", head: true }).in("status", ["answered", "not_needed"]),
    sb.from("crm_bot_answers").select("id", { count: "exact", head: true }).is("deleted_at", null),
    sb.from("crm_bot_questions").select("id", { count: "exact", head: true }).eq("status", "expired"),
  ]);
  if (openQ.error) return Response.json({ error: openQ.error.message, not_ready: /crm_bot_questions/.test(openQ.error.message) }, { status: 500 });

  let rows: Record<string, unknown>[] = [];
  if (tab === "saved") {
    const s = await sb.from("crm_bot_answers").select("id, question, answer, created_at, updated_at, source_question_id").is("deleted_at", null).order("updated_at", { ascending: false }).limit(500);
    if (s.error) return Response.json({ error: s.error.message }, { status: 500 });
    rows = s.data ?? [];
  } else {
    let qs = (openQ.data ?? []) as Record<string, unknown>[];
    if (tab === "answered") {
      const a = await questions((cols) => sb.from("crm_bot_questions").select(cols).in("status", ["answered", "not_needed"]).order("answered_at", { ascending: false, nullsFirst: false }).limit(100) as unknown as PromiseLike<Sel>);
      if (a.error) return Response.json({ error: a.error.message }, { status: 500 });
      qs = a.data ?? [];
    } else if (tab === "expired") {
      const a = await questions((cols) => sb.from("crm_bot_questions").select(cols).eq("status", "expired").order("created_at", { ascending: false }).limit(100) as unknown as PromiseLike<Sel>);
      if (a.error) return Response.json({ error: a.error.message }, { status: 500 });
      qs = a.data ?? [];
    }
    rows = await enrich(sb, qs, now);
  }

  // THE WEEKLY STRIP: the last 7 days against the 7 before.
  const since = new Date(now - 14 * 86400e3).toISOString();
  const [auto, asked] = await Promise.all([
    sb.from("crm_messages").select("sent_at, body").not("auto_sent_draft_id", "is", null).gte("sent_at", since).limit(5000),
    sb.from("crm_bot_questions").select("created_at").gte("created_at", since).limit(5000),
  ]);
  const week = auto.error || asked.error ? null : weekStrip({
    autoSent: (auto.data ?? []).map((m) => ({ sent_at: m.sent_at as string, isHandoffLine: isHandoffLine(m.body as string | null) })),
    questions: (asked.data ?? []) as { created_at: string }[], nowMs: now,
  });

  return Response.json({
    tab, can_teach_bot: auth.canTeachBot === true, can_send: auth.canSendMessages === true, week,
    // False until 0296 is applied: "Not needed", groups and the expired list need it, and the page says so.
    migrated: openQ.migrated,
    counts: { open: (openQ.data ?? []).length, answered: answeredCount.count ?? 0, saved: savedCount.count ?? 0, expired: expiredCount.error ? 0 : expiredCount.count ?? 0 },
    rows,
  });
}

// Each question with who asked (name, city, member), what they said, and what was sent back.
async function enrich(sb: SupabaseClient, qs: Record<string, unknown>[], now: number) {
  if (!qs.length) return [];
  const threadIds = [...new Set(qs.map((q) => q.thread_id as string))];
  const msgIds = [...new Set(qs.flatMap((q) => [q.based_on_message_id, q.sent_message_id]).filter((x): x is string => typeof x === "string"))];
  const [t, m] = await Promise.all([
    sb.from("crm_threads").select("id, player_id, city_code, phone_number, channel").in("id", threadIds),
    sb.from("crm_messages").select("id, body").in("id", msgIds),
  ]);
  const playerIds = [...new Set((t.data ?? []).map((x) => x.player_id).filter((x): x is number => typeof x === "number"))];
  const p = playerIds.length ? await sb.from("mdapi_users").select("id, first_name, last_name, is_member").in("id", playerIds) : { data: [] as Record<string, unknown>[] };
  // The latest player message on each chat decides WhatsApp's 24 hour window (a text has no window).
  const lastIn = new Map<string, string>();
  const wa = (t.data ?? []).filter((x) => x.channel === "whatsapp").map((x) => x.id as string);
  for (const id of wa) {
    const li = await sb.from("crm_messages").select("sent_at").eq("thread_id", id).eq("direction", "inbound").order("sent_at", { ascending: false }).limit(1).maybeSingle();
    if (!li.error && li.data) lastIn.set(id, li.data.sent_at as string);
  }
  const thread = new Map((t.data ?? []).map((x) => [x.id as string, x]));
  const body = new Map((m.data ?? []).map((x) => [x.id as string, (x.body as string | null) ?? ""]));
  const player = new Map(((p.data ?? []) as Record<string, unknown>[]).map((x) => [x.id as number, x]));
  return qs.map((q) => {
    const th = thread.get(q.thread_id as string);
    const pl = th?.player_id != null ? player.get(th.player_id as number) : undefined;
    const name = [pl?.first_name, pl?.last_name].map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean).join(" ")
      || `Number ending ${String(th?.phone_number ?? "").replace(/\D/g, "").slice(-4)}`;
    return {
      ...q, player_name: name, city_code: (th?.city_code as string | null) ?? null, is_member: pl?.is_member === true,
      channel: (th?.channel as string | null) ?? "sms",
      can_send: !whatsappWindowExpired((th?.channel as string | null) ?? "sms", lastIn.get(q.thread_id as string) ?? null, now),
      player_said: body.get(q.based_on_message_id as string) ?? null,
      sent_text: q.sent_message_id ? body.get(q.sent_message_id as string) ?? null : null,
    };
  });
}
