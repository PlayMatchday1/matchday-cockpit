// GET /api/crm/threads/awaiting-count — the count of NEEDS A HUMAN (src/lib/crmAttention), for the chat
// rail badge. A thread with a hold running isn't owed a person yet, so it isn't counted; a strike holding
// reply was answered and is. The inbox section reads the same rule.
//
// The waiting population before that:
//
// This is the SAME population the inbox list route reports as counts.awaiting
// (src/app/api/crm/threads/route.ts): open threads whose last message is
// inbound, minus acknowledgments / operator-dismissed ones — via the shared
// isAwaitingReply rule, the single source of truth. Kept as its own tiny
// endpoint so the rail (rendered on every Match Ops page) can poll a cheap
// count without fetching the whole inbox.
//
// Fails safe: on any error it returns 0 so the badge simply disappears rather
// than the page breaking. Auth: admin/chats via authenticateCrm.

import { authenticateCrm } from "@/lib/crmAuth";
import { crmScopeCity } from "@/lib/crmScope";
import { loadNeedsHuman, needsHumanCount } from "@/lib/crmNeedsHuman";
import { reviewMasked } from "@/lib/reviewAccount";

export const runtime = "nodejs";
export const maxDuration = 10;

async function getRoute(req: Request) {
  const auth = await authenticateCrm(req);
  if (!auth.ok) {
    return Response.json({ error: auth.error }, { status: auth.status });
  }
  // The red badge counts only the caller's scope: a number for threads it cannot open is a leak.
  // THE COUNT ITSELF is src/lib/crmNeedsHuman, the one the staff app's icon badge reads too.
  try {
    const { threads } = await loadNeedsHuman(auth.supabase);
    return Response.json({ count: needsHumanCount(threads, crmScopeCity(auth)) }, { status: 200 });
  } catch (e) {
    console.error("[crm:awaiting-count] threw", e);
    return Response.json({ count: 0 }, { status: 200 });
  }
}

export const GET = reviewMasked(getRoute);
