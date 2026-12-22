// GET /api/crm/bot-questions/count — unanswered bot questions, for the Bot Questions nav badge. 0 before
// 0277 is applied, and 0 for anyone who can't see the page (the badge hides at 0).
import { authenticateCrm } from "@/lib/crmAuth";

export async function GET(req: Request) {
  const auth = await authenticateCrm(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  if (!auth.isOpsAdmin && !auth.canTeachBot) return Response.json({ count: 0 });
  const r = await auth.supabase.from("crm_bot_questions").select("id", { count: "exact", head: true }).in("status", ["open", "escalated"]).is("answered_at", null);
  if (r.error) return Response.json({ error: r.error.message }, { status: 500 });
  return Response.json({ count: r.count ?? 0 });
}
