// POST /api/auth/signed-in: "last login" on User access. The browser used to write this itself, which row security refuses
// without an error, so it was never saved. It takes no input: only the caller's own row, only this column, only now.
import { resolveSessionUser } from "@/lib/adminAuth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const r = await resolveSessionUser(req); // a View as is refused here and in the proxy
  if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
  const w = await r.supabase.from("app_users").update({ last_login_at: new Date().toISOString() }).eq("id", r.row.id as string);
  return w.error ? Response.json({ error: w.error.message }, { status: 500 }) : Response.json({ ok: true });
}
