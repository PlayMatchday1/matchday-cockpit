// /api/view-as: the website's admin-only "View as" (Ryan, 2027-01-02). The staff app's rules (src/lib/viewAs.ts), with the
// token in a cookie no script can read instead of a header, so a refresh and every tab keep it.
//
//   GET ?people=1       who an admin can view as (the menu under the admin's name)
//   GET                 while viewing: the viewed person's row, which the pages draw themselves from
//   POST   { targetId } start: logged in change_log first, then the cookies are set
//   DELETE { reason }   stop: exit | expired | signout. Logged, then the cookies are cleared
//
// Two cookies: clubhouse_view_as is the token (HttpOnly); clubhouse_viewing is only what the pink bar reads (a label and
// the end time) and decides nothing. They outlive the View as on purpose: an ended one refuses every request until it is
// stopped, and never falls back to the admin's own access by running out.
import { resolveSessionUser } from "@/lib/adminAuth";
import { makeServerClient } from "@/lib/supabaseServer";
import { claimsOf, issueViewAs, viewAsToken, VIEW_AS_COOKIE, VIEW_AS_WEB_TTL_MS } from "@/lib/viewAs";
import { describe, labelOf, logViewAs, realAdmin, str, viewAsPeople, type Row } from "@/lib/viewAsStart";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const FROM = { source: "Clubhouse · View as", endpoint: "/api/view-as" };
const KEEP_S = 30 * 24 * 3600;
const no = (error: string, status: number) => Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });

function withCookies(req: Request, body: unknown, token: string, mark: string, maxAge: number): Response {
  const res = Response.json(body, { headers: { "Cache-Control": "no-store" } });
  const at = `; Path=/; Max-Age=${maxAge}; SameSite=Lax${new URL(req.url).protocol === "https:" ? "; Secure" : ""}`;
  res.headers.append("Set-Cookie", `${VIEW_AS_COOKIE}=${encodeURIComponent(token)}${at}; HttpOnly`);
  res.headers.append("Set-Cookie", `clubhouse_viewing=${encodeURIComponent(mark)}${at}`);
  return res;
}

export async function GET(req: Request) {
  if (new URL(req.url).searchParams.get("people") === "1") {
    const a = await realAdmin(req);
    if (!a.ok) return no(a.error, a.status);
    const q = await viewAsPeople(a);
    return "error" in q ? no(q.error, 500) : Response.json(q, { headers: { "Cache-Control": "no-store" } });
  }
  const r = await resolveSessionUser(req);
  if (!r.ok) return no(r.error, r.status);
  if (!r.viewAs) return no("You are not viewing as anyone.", 409);
  return Response.json({ viewing: describe(r.row), expiresAt: r.viewAs.expiresAt, appUser: r.row }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: Request) {
  const a = await realAdmin(req);
  if (!a.ok) return no(a.error, a.status);
  if (viewAsToken(req)) return no("Exit the current View as first.", 409);
  const targetId = str(((await req.json().catch(() => null)) as { targetId?: unknown } | null)?.targetId);
  if (!targetId) return no("targetId is required", 400);
  if (targetId === String(a.row.id)) return no("That is your own account.", 400);
  const t = await a.supabase.from("app_users").select("*").eq("id", targetId).maybeSingle();
  if (t.error) return no(t.error.message, 500);
  if (!t.data || t.data.is_service_account === true || !str(t.data.email)) return no("No such Clubhouse user.", 404);
  const now = Date.now(), until = now + VIEW_AS_WEB_TTL_MS;
  const token = issueViewAs(String(a.row.id), targetId, now, VIEW_AS_WEB_TTL_MS);
  if (!token) return no("View as is not configured on the server.", 500);
  const viewing = describe(t.data as Row);
  // Logged BEFORE the cookie is handed over: a View as that is not in change_log does not start.
  try {
    await logViewAs(a, "POST", "production", { viewAs: viewing.label, targetId }, [
      { key: "viewAs", field: "View as", before: null, after: `${viewing.label} · ${viewing.role}` }], now, FROM);
  } catch (e) { return no(`View as was not started: change_log refused it (${e instanceof Error ? e.message : String(e)}).`, 500); }
  return withCookies(req, { viewing, expiresAt: until, appUser: t.data }, token, JSON.stringify({ label: viewing.label, until, started: now }), KEEP_S);
}

/** ON THE TOKEN'S OWN SIGNATURE, not the sign-in: the stop must work, and be logged, after a sign out. It can only take
 *  a View as away, and only from the browser that sent it. */
export async function DELETE(req: Request) {
  const token = viewAsToken(req);
  const clear = (body: unknown) => withCookies(req, body, "", "", 0);
  const c = token ? claimsOf(token) : null;
  if (!c) return clear({ stopped: true });
  const body = (await req.json().catch(() => null)) as { reason?: unknown } | null;
  const now = Date.now();
  const reason = now > c.e || body?.reason === "expired" ? "expired" : body?.reason === "signout" ? "signout" : "exit";
  const sb = makeServerClient();
  const both = await sb.from("app_users").select("*").in("id", [c.a, c.t]);
  const admin = (both.data as Row[] | null)?.find((r) => String(r.id) === c.a), target = (both.data as Row[] | null)?.find((r) => String(r.id) === c.t);
  const label = target ? labelOf(target).label : c.t;
  const minutes = Math.max(0, Math.round((Math.min(now, c.e) - c.s) / 60_000));
  try {
    await logViewAs({ row: admin ?? { id: c.a }, email: str(admin?.email) ?? c.a, supabase: sb }, "DELETE", "production",
      { viewAs: label, targetId: c.t, reason, startedAt: new Date(c.s).toISOString() },
      [{ key: "viewAs", field: "View as", before: label, after: `ended (${reason === "exit" ? "Exit" : reason === "signout" ? "signed out" : "2 hours up"}) after ${minutes} min` }], now, FROM);
  } catch (e) { return no(`The stop was not logged, so View as is still on: ${e instanceof Error ? e.message : String(e)}`, 500); }
  return clear({ stopped: true, viewAs: label, minutes });
}
