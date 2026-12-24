// POST /api/crm/threads/[id]/status — close or reopen one conversation.
//
// Body: { action: "close" | "reopen", reason?: string }
//   close  → status='closed', closed_at=now(), closed_by=viewer
//            audit row action='close'
//   reopen → status='open',   closed_at=null,  closed_by=null
//            audit row action='reopen'
//
// Bulk close and undo-close (the post-close toast) go through
// /api/crm/threads/bulk-status instead.
//
// Permissions: any chat operator — is_admin OR can_access_chats — may
// close or reopen (customer-service operators run the full ticket
// workflow, not just view). The cron path has no attributable operator
// and is rejected — close/reopen must always name a human actor.
//
// Two writes are sequential, not transactional: UPDATE crm_threads
// then INSERT crm_thread_status_log. A failed audit insert is logged
// loudly but does not fail the response (see writeThreadStatusLog).
//
// Response: { thread: <updated row> }

import { assertThreadInScope } from "@/lib/crmScope";
import { authenticateCrm } from "@/lib/crmAuth";
import { writeThreadStatusLog } from "@/lib/crmThreadStatus";

export const runtime = "nodejs";
export const maxDuration = 10;

const UUID_RX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const THREAD_COLS =
  "id, phone_number, player_id, match_ambiguous, last_message_at, last_message_preview, created_at, assigned_to_user_id, assigned_at, channel, status, closed_at, closed_by_user_id";

type RouteCtx = { params: Promise<{ id: string }> };

export async function POST(req: Request, ctx: RouteCtx) {
  const auth = await authenticateCrm(req);
  if (!auth.ok) {
    return Response.json({ error: auth.error }, { status: auth.status });
  }
  const { supabase, appUserId, isOpsAdmin, canAccessChats } = auth;

  // Chat operators only (is_admin OR can_access_chats), and only from
  // an attributable operator session — the cron path carries no human
  // actor for the audit row.
  if (!isOpsAdmin && !canAccessChats) {
    return Response.json(
      { error: "Chat operator access required" },
      { status: 403 },
    );
  }
  if (!appUserId) {
    return Response.json(
      { error: "Operator session required" },
      { status: 403 },
    );
  }

  const { id: threadId } = await ctx.params;
  {
    // THE CITY BOUNDARY: a confined caller may only touch a thread inside its scope (crmScope).
    const scope = await assertThreadInScope(auth, threadId);
    if (!scope.ok) return Response.json({ error: scope.error }, { status: scope.status });
  }
  if (!threadId || !UUID_RX.test(threadId)) {
    return Response.json({ error: "Invalid thread id" }, { status: 400 });
  }

  const body = (await req.json().catch(() => null)) as
    | { action?: unknown; reason?: unknown }
    | null;
  const action = body?.action;
  if (action !== "close" && action !== "reopen") {
    return Response.json(
      { error: 'Body must be { action: "close" | "reopen" }' },
      { status: 400 },
    );
  }
  const reason =
    typeof body?.reason === "string" ? body.reason.trim() || null : null;

  const cur = await supabase
    .from("crm_threads")
    .select("id, status")
    .eq("id", threadId)
    .maybeSingle();
  if (cur.error) {
    console.error("[crm:status] read failed", cur.error);
    return Response.json({ error: "DB error" }, { status: 500 });
  }
  if (!cur.data) {
    return Response.json({ error: "Thread not found" }, { status: 404 });
  }
  const curStatus = (cur.data.status as string | null) ?? "open";
  const targetStatus = action === "close" ? "closed" : "open";

  // Idempotent no-op: already in the requested state. Return the
  // current row without writing an audit entry.
  if (curStatus === targetStatus) {
    const row = await supabase
      .from("crm_threads")
      .select(THREAD_COLS)
      .eq("id", threadId)
      .single();
    return Response.json({ thread: row.data, noop: true }, { status: 200 });
  }

  const nowIso = new Date().toISOString();
  const patch =
    action === "close"
      ? { status: "closed", closed_at: nowIso, closed_by_user_id: appUserId }
      : { status: "open", closed_at: null, closed_by_user_id: null };

  const upd = await supabase
    .from("crm_threads")
    .update(patch)
    .eq("id", threadId)
    .select(THREAD_COLS)
    .single();
  if (upd.error || !upd.data) {
    console.error("[crm:status] update failed", upd.error);
    return Response.json({ error: "DB error" }, { status: 500 });
  }

  await writeThreadStatusLog(supabase, {
    threadId,
    action,
    performedByUserId: appUserId,
    reason,
  });

  console.log(`[crm:status] thread=${threadId} ${action} by=${appUserId}`);

  return Response.json({ thread: upd.data }, { status: 200 });
}
