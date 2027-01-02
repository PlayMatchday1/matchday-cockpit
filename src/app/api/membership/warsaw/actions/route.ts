// EVERY CHANGE THE WARSAW VIEW MAKES: the gate here, the writes in lib/warsawActions.ts (logged, never retried).
// THE RIGHT is can_edit_warsaw_members, read fresh on every request.
import { authenticateWarsaw } from "@/lib/warsawMembersAuth";
import { runWarsawAction, type WarsawActionBody } from "@/lib/warsawActions";
import { supabaseLogStore } from "@/lib/changeLog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(req: Request) {
  const auth = await authenticateWarsaw(req, "edit");
  if (!auth.ok) { console.warn(`[warsaw members] ${auth.status} on a change: ${auth.error}`); return Response.json({ error: auth.error }, { status: auth.status }); }
  return runWarsawAction(auth, (await req.json().catch(() => null)) as WarsawActionBody | null, supabaseLogStore());
}
