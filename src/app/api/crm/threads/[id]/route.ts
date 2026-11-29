// GET /api/crm/threads/[id] — chat-pane data for a single thread.
//
// Returns the thread row, all messages chronological asc, signed
// media URLs, the current assignee, and the latest inbound timestamp
// (for the WhatsApp 24-hour window check in the composer).
//
// Player + recent/upcoming matches + historical-account count moved
// to a separate /context endpoint so the chat pane can render
// without waiting on those heavier queries. ContextPane fetches
// /context lazily only when it becomes visible.
//
// Auth: dual-mode bearer via src/lib/crmAuth.
//
// Response:
//   {
//     thread:    {...},
//     messages:  [...],   // signed_media_url minted per row
//     assignee:  { id, email, full_name } | null,
//     latest_inbound_at: string | null,
//     attention: { section, reason, hold_until, entered_at } | null,
//   }
//
// ATTENTION is this thread's Needs a human / Auto-sending section (src/lib/crmAttention), worked out
// by the same loadAttention the inbox list and the badge use, for the staff app's note at the top of
// a conversation. Null when nothing is owed, or when it could not be read (logged).

import { assertThreadInScope } from "@/lib/crmScope";
import { authenticateCrm } from "@/lib/crmAuth";
import { getSignedMediaUrl } from "@/lib/crmMedia";
import { isAwaitingReply } from "@/lib/awaitingReply";
import { loadAttention } from "@/lib/crmAttentionLoad";
import { reviewMasked } from "@/lib/reviewAccount";

export const runtime = "nodejs";
export const maxDuration = 10;

type RouteCtx = { params: Promise<{ id: string }> };

async function getRoute(req: Request, ctx: RouteCtx) {
  const auth = await authenticateCrm(req);
  if (!auth.ok) {
    return Response.json({ error: auth.error }, { status: auth.status });
  }
  const { supabase } = auth;

  const { id: threadId } = await ctx.params;
  {
    // THE CITY BOUNDARY: a confined caller may only touch a thread inside its scope (crmScope).
    const scope = await assertThreadInScope(auth, threadId);
    if (!scope.ok) return Response.json({ error: scope.error }, { status: scope.status });
  }
  if (!threadId) {
    return Response.json({ error: "id required" }, { status: 400 });
  }

  const threadRes = await supabase
    .from("crm_threads")
    .select(
      "id, phone_number, player_id, match_ambiguous, last_message_at, last_message_preview, last_message_direction, created_at, assigned_to_user_id, assigned_at, channel, status, closed_at, closed_by_user_id, no_reply_needed_at, city_code, city_source",
    )
    .eq("id", threadId)
    .maybeSingle();
  if (threadRes.error) {
    console.error("[crm:threads.detail] db error", threadRes.error);
    return Response.json({ error: "DB error" }, { status: 500 });
  }
  if (!threadRes.data) {
    return Response.json({ error: "Thread not found" }, { status: 404 });
  }
  const threadRow = threadRes.data;

  /* THE LINKED PLAYER, for the conversation header (2026-10-11). This route never returned one, so
   * the header fell back to the phone number and an "Unknown" city on EVERY freshly opened chat,
   * linked or not — only the inbox list route read mdapi_users. The same columns the list reads,
   * plus `email`, which the header shows under the phone. Email is read HERE, for the one open
   * conversation, and deliberately NOT in the list route: that would ship every listed player's
   * address to the browser to show one. A failed read leaves `player: null` (phone + "Unknown"),
   * logged, rather than failing the whole conversation. */
  let player: {
    id: number; first_name: string | null; last_name: string | null;
    preferable_city_normalized: string | null; is_member: boolean | null; email: string | null;
  } | null = null;
  if (typeof threadRow.player_id === "number") {
    const playerRes = await supabase
      .from("mdapi_users")
      .select("id, first_name, last_name, preferable_city_normalized, is_member, email")
      .eq("id", threadRow.player_id)
      .maybeSingle();
    if (playerRes.error) console.error("[crm:threads.detail] player lookup error", playerRes.error);
    else player = playerRes.data ?? null;
  }
  const thread = { ...threadRow, player };

  // Current assignee (Phase 1).
  let assignee: { id: string; email: string; full_name: string | null } | null =
    null;
  if (thread.assigned_to_user_id) {
    const a = await supabase
      .from("app_users")
      .select("id, email, full_name")
      .eq("id", thread.assigned_to_user_id)
      .maybeSingle();
    if (!a.error && a.data) {
      assignee = a.data as {
        id: string;
        email: string;
        full_name: string | null;
      };
    }
  }

  const messagesRes = await supabase
    .from("crm_messages")
    .select(
      "id, thread_id, direction, body, sent_at, sent_by_user_id, telnyx_message_id, external_message_id, segment_count, channel, delivery_status, delivery_status_updated_at, media_url, media_mime_type, media_filename, media_size_bytes, media_kind, reaction_target_wamid, is_auto_reply, template_name, auto_sent_draft_id",
    )
    .eq("thread_id", threadId)
    .order("sent_at", { ascending: true });
  if (messagesRes.error) {
    console.error(
      "[crm:threads.detail] messages query error",
      messagesRes.error,
    );
    return Response.json({ error: "DB error" }, { status: 500 });
  }

  // sender_email for outbound rows so the UI can label bubbles.
  const senderIds = Array.from(
    new Set(
      (messagesRes.data ?? [])
        .map((m) => m.sent_by_user_id)
        .filter((x): x is string => typeof x === "string"),
    ),
  );
  const sendersById = new Map<string, { email: string; full_name: string | null }>();
  if (senderIds.length > 0) {
    const senders = await supabase
      .from("app_users")
      .select("id, email, full_name")
      .in("id", senderIds);
    if (!senders.error && senders.data) {
      for (const s of senders.data as {
        id: string;
        email: string;
        full_name: string | null;
      }[]) {
        sendersById.set(s.id, { email: s.email, full_name: s.full_name });
      }
    }
  }
  // Mint signed URLs for any media-bearing rows in parallel. The raw
  // media_url (Storage path) is stripped from the response — clients
  // only need the time-limited signed URL.
  const rawMessages = messagesRes.data ?? [];
  const signedUrls = await Promise.all(
    rawMessages.map((m) =>
      typeof m.media_url === "string" && m.media_url.length > 0
        ? getSignedMediaUrl(supabase, m.media_url)
        : Promise.resolve(null),
    ),
  );
  const messages = rawMessages.map((m, i) => {
    const { media_url: _omit, ...rest } = m;
    return {
      ...rest,
      sender:
        typeof m.sent_by_user_id === "string"
          ? sendersById.get(m.sent_by_user_id) ?? null
          : null,
      signed_media_url: signedUrls[i],
    };
  });

  // Latest inbound message timestamp — used client-side to enforce
  // the WhatsApp 24-hour session window (compose disabled past it).
  // Derived from the already-loaded messages so no extra query.
  let latest_inbound_at: string | null = null;
  for (let i = (messagesRes.data?.length ?? 0) - 1; i >= 0; i--) {
    const m = messagesRes.data![i];
    if (m.direction === "inbound" && typeof m.sent_at === "string") {
      latest_inbound_at = m.sent_at;
      break;
    }
  }

  let attention: {
    section: string; reason: string | null; hold_until: string | null; entered_at: string;
    wait_started_at: string | null; overdue_at: string | null; staff_note: string | null; escalated: boolean;
    refund: { draft_id: string; amount_cents: number | null } | null;
    /** Pushes sent for this wait (2026-11-29): when, and whether the viewer was one of the people pushed. */
    pushes: { at: string; to_you: boolean; others: number }[];
  } | null = null;
  try {
    const awaiting = isAwaitingReply({
      status: threadRow.status as "open" | "closed",
      last_message_direction: (threadRow.last_message_direction as "inbound" | "outbound" | null) ?? null,
      last_message_preview: threadRow.last_message_preview as string | null,
      last_message_at: threadRow.last_message_at as string | null,
      no_reply_needed_at: threadRow.no_reply_needed_at as string | null,
    });
    const a = (await loadAttention(supabase, [{ id: threadId, awaiting, last_message_at: (threadRow.last_message_at as string) ?? "" }])).get(threadId);
    if (a) {
      const pushes: { at: string; to_you: boolean; others: number }[] = [];
      if (a.section === "human" && a.wait_started_at) {
        const pl = await supabase.from("app_push_log").select("created_at, app_user_id, subject")
          .like("subject", `${threadId}%`).eq("outcome", "sent").gte("created_at", a.wait_started_at).order("created_at", { ascending: true }).limit(200);
        if (pl.error) console.error("[crm:threads.detail] push log read error", pl.error.message);
        const bySubject = new Map<string, { at: string; ids: Set<string> }>();
        for (const r of pl.data ?? []) {
          const k = r.subject as string;
          const g = bySubject.get(k) ?? { at: r.created_at as string, ids: new Set<string>() };
          if (r.app_user_id) g.ids.add(r.app_user_id as string);
          bySubject.set(k, g);
        }
        for (const g of bySubject.values()) pushes.push({ at: g.at, to_you: !!auth.appUserId && g.ids.has(auth.appUserId), others: [...g.ids].filter((x) => x !== auth.appUserId).length });
      }
      attention = {
        section: a.section, reason: a.reason, hold_until: a.hold_until, entered_at: a.entered_at,
        wait_started_at: a.wait_started_at, overdue_at: a.overdue_at, staff_note: a.staff_note, escalated: a.escalated, refund: a.refund, pushes,
      };
    }
  } catch (e) {
    console.error("[crm:threads.detail] attention lookup error", e);
  }

  // THE CHAT'S BOT QUESTION (0277): open, or escalated with no answer yet. A failed read (before 0277 is
  // applied) shows no question rather than failing the chat.
  type ChatQ = { id: string; question: string; best_guess: string | null; status: "open" | "escalated"; escalate_at: string };
  let bot_question: ChatQ | null = null;
  {
    const q = await supabase.from("crm_bot_questions").select("id, question, best_guess, status, escalate_at")
      .eq("thread_id", threadId).in("status", ["open", "escalated"]).is("answered_at", null).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (!q.error && q.data) bot_question = q.data as ChatQ;
  }

  return Response.json(
    {
      thread,
      messages,
      assignee,
      latest_inbound_at,
      attention,
      bot_question,
      can_teach_bot: auth.canTeachBot === true,
    },
    { status: 200 },
  );
}

export const GET = reviewMasked(getRoute);
