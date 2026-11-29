// POST /api/crm/threads/[id]/auto-send/cancel — stop the hold on this thread. Anyone with chats access
// in scope may stop a send. Only a row still `holding` moves: one already sending can't be called back.
import { authenticateCrm } from "@/lib/crmAuth";
import { assertThreadInScope } from "@/lib/crmScope";
import { cancelPendingBotReply, cancelWhy } from "@/lib/autoSendCancel";

export const runtime = "nodejs";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateCrm(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { id: threadId } = await ctx.params;
  const scope = await assertThreadInScope(auth, threadId);
  if (!scope.ok) return Response.json({ error: scope.error }, { status: scope.status });
  // { why: "stop" | "typing" } from the chat's Stop line or a person starting to type (2026-11-29).
  const body = (await req.json().catch(() => ({}))) as { why?: unknown };
  let cancelled: boolean;
  try {
    cancelled = await cancelPendingBotReply(auth.supabase, threadId, { email: auth.email ?? null, appUserId: auth.appUserId }, cancelWhy(body.why));
  } catch {
    return Response.json({ error: "Couldn't cancel." }, { status: 500 });
  }
  if (!cancelled) return Response.json({ cancelled: false, error: "It had already gone, or was already cancelled." }, { status: 409 });
  return Response.json({ cancelled: true });
}
