// GET /api/admin/users/list: every Clubhouse account, for the User access screen. Admins only, on the server.
import { authenticateAdmin } from "@/lib/adminAuth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const a = await authenticateAdmin(req);
  if (!a.ok) return Response.json({ error: a.error }, { status: a.status });
  const q = await a.supabase.from("app_users").select("*");
  if (q.error) return Response.json({ error: q.error.message }, { status: 500 });
  return Response.json({ users: q.data }, { headers: { "Cache-Control": "no-store" } });
}
