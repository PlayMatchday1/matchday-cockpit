// GET /api/crm/threads/[id]/auto-send/status — the chat's pending bot reply, for the "Bot replying in 0:45 ·
// Stop" line in Player Chats 2.0 and the staff app. { pending: null } when there is none.
import { authenticateCrm } from "@/lib/crmAuth";
import { assertThreadInScope } from "@/lib/crmScope";
import { pendingBotReply } from "@/lib/autoSendCancel";
import { reviewMasked } from "@/lib/reviewAccount";

export const runtime = "nodejs";

async function getRoute(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateCrm(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { id: threadId } = await ctx.params;
  const scope = await assertThreadInScope(auth, threadId);
  if (!scope.ok) return Response.json({ error: scope.error }, { status: scope.status });
  try {
    return Response.json({ pending: await pendingBotReply(auth.supabase, threadId) });
  } catch {
    return Response.json({ error: "Couldn't read the pending reply." }, { status: 500 });
  }
}

// Masked for the App Review account like every GET it can reach (scripts/review-account-test.ts).
export const GET = reviewMasked(getRoute);
