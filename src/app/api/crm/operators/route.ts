// GET /api/crm/operators — list of operators eligible for thread
// assignment. Populates the assignment dropdown in the conversation
// header. Eligible = app_users with is_admin = true OR
// can_access_chats = true, so a chats-only customer-service operator
// can be assigned threads without holding any admin surface. The
// write-side assign route validates the same OR on the target.
//
// Cached once per page load on the client; cheap to refetch on demand
// (≤10 rows expected for the foreseeable future).
//
// Auth: dual-mode bearer via src/lib/crmAuth.
//
// Response: { operators: Array<{ id, email, full_name }> }

import { worksWith } from "@/lib/cityConfinement";
import { isOpsAdmin } from "@/lib/opsLead";
import { authenticateCrm } from "@/lib/crmAuth";
import { reviewMasked } from "@/lib/reviewAccount";

export const runtime = "nodejs";
export const maxDuration = 10;

async function getRoute(req: Request) {
  const auth = await authenticateCrm(req);
  if (!auth.ok) {
    return Response.json({ error: auth.error }, { status: auth.status });
  }
  const { supabase } = auth;

  const res = await supabase
    .from("app_users")
    .select("*") // filtered below, not in the query: an Ops lead (opsLead.ts) is read off the row, and its column may not exist yet
    .order("full_name", { ascending: true, nullsFirst: false });
  if (res.error) {
    console.error("[crm:operators] db error", res.error);
    return Response.json({ error: "DB error" }, { status: 500 });
  }

  const operators = ((res.data ?? []) as Record<string, unknown>[])
    .filter((u) => isOpsAdmin(u) || u.can_access_chats === true)
    // An account held to one city is offered its own city's people and those with no city, never another city's.
    .filter((u) => !auth.confinedCity || worksWith(u, auth.confinedCity))
    .map((u) => ({ id: u.id, email: u.email, full_name: u.full_name }));
  return Response.json({ operators }, { status: 200 });
}

export const GET = reviewMasked(getRoute);
