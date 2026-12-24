// POST /api/crm/threads/[id]/bot-handback — hand a chat back to the bot (Ryan, 2026-12-10).
//
// Once a person has replied in a chat the bot stays out of it: no draft, no reply, no escalation line
// (staffOwnsChat). Marking the chat done ends that, and so does this: the bot answers the player's next
// message, and the one waiting now if there is one, as if no person had replied before this moment.
//
// The record is a change_log row at botHandbackPath(threadId), which the tick reads (aiDraftAutoRun). No
// column, so no migration. Nothing is sent to the player and the thread is not otherwise changed.
//
// Permissions: any chat operator (is_admin OR can_access_chats) from an attributable session, in scope.

import { randomUUID } from "node:crypto";
import { authenticateCrm } from "@/lib/crmAuth";
import { assertThreadInScope } from "@/lib/crmScope";
import { recordWrite, supabaseLogStore } from "@/lib/changeLog";
import { botHandbackPath } from "@/lib/botHandback";

export const runtime = "nodejs";
export const maxDuration = 10;

const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type RouteCtx = { params: Promise<{ id: string }> };

export async function POST(req: Request, ctx: RouteCtx) {
  const auth = await authenticateCrm(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { appUserId, isOpsAdmin, canAccessChats } = auth;
  if (!isOpsAdmin && !canAccessChats) return Response.json({ error: "Chat operator access required" }, { status: 403 });
  if (!appUserId) return Response.json({ error: "Operator session required" }, { status: 403 });

  const { id: threadId } = await ctx.params;
  if (!threadId || !UUID_RX.test(threadId)) return Response.json({ error: "Invalid thread id" }, { status: 400 });
  const scope = await assertThreadInScope(auth, threadId);
  if (!scope.ok) return Response.json({ error: scope.error }, { status: scope.status });

  const at = new Date().toISOString();
  const r = await recordWrite(
    {
      env: "production", source: "crm-bot-handback", actorName: auth.email ?? appUserId, actorEmail: auth.email ?? null, saveId: randomUUID(),
      matchId: null, matchName: null, method: "POST", path: botHandbackPath(threadId), body: { thread_id: threadId }, keys: [], label: (k) => k,
      applied: () => true, changes: [{ key: "bot", field: "Bot", before: "A person has this chat", after: "Handed back to the bot" }],
    },
    { readResource: async () => ({}), write: async () => ({}), now: () => at },
    supabaseLogStore(),
  );
  // The row IS the hand-back, and the log store doesn't report an insert error: read it back. Not there, nothing changed.
  const back = r.logged
    ? await auth.supabase.from("change_log").select("created_at").eq("endpoint", botHandbackPath(threadId)).gte("created_at", new Date(Date.parse(at) - 60e3).toISOString()).limit(1).maybeSingle()
    : null;
  if (!back || back.error || !back.data) return Response.json({ error: "The hand-back couldn't be saved, so the bot still stays out of this chat." }, { status: 500 });
  return Response.json({ ok: true, at: back.data.created_at });
}
