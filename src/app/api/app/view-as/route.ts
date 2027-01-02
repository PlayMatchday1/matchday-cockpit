// /api/app/view-as: the staff app's admin-only "View as" (Ryan, 2026-11-06). See src/lib/viewAs.ts
// for how a View as is honoured; this route only starts, stops and lists.
//
//   GET                           the Clubhouse users an admin can view as (the Me screen's picker)
//   POST   { targetId, env }      start: logs it in change_log, answers { token, viewing }
//   DELETE { reason, env }        stop, with the token in X-Clubhouse-View-As: logs it in change_log
//
// Every call is checked on the REAL signed-in row (resolveSessionUser with ignoreViewAs): an
// unconfined admin, or a 403. A non-admin is refused here and at every other route that sees the
// header.

import { reviewMasked } from "@/lib/reviewAccount";
import { claimsForStop, issueViewAs, VIEW_AS_HEADER, VIEW_AS_INVALID } from "@/lib/viewAs";
import { describe, labelOf, logViewAs, realAdmin, str, viewAsPeople, type Row } from "@/lib/viewAsStart";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const FROM = { source: "Staff app · View as", endpoint: "/api/app/view-as" };

const envOf = (v: unknown) => (v === "staging" ? "staging" : "production");

async function getRoute(req: Request) {
  const a = await realAdmin(req);
  if (!a.ok) return Response.json({ error: a.error }, { status: a.status });
  const q = await viewAsPeople(a);
  if ("error" in q) return Response.json({ error: q.error }, { status: 500 });
  return Response.json(q, { headers: { "Cache-Control": "no-store" } });
}

// The review account is never an admin, so this answers it 403; wrapped like every app GET.
export const GET = reviewMasked(getRoute);

export async function POST(req: Request) {
  const a = await realAdmin(req);
  if (!a.ok) return Response.json({ error: a.error }, { status: a.status });
  // Starting one while another is on would hide the first one's stop. Exit first.
  if (req.headers.get(VIEW_AS_HEADER)) return Response.json({ error: "Exit the current View as first." }, { status: 409 });
  const body = (await req.json().catch(() => null)) as { targetId?: unknown; env?: unknown } | null;
  const targetId = str(body?.targetId);
  if (!targetId) return Response.json({ error: "targetId is required" }, { status: 400 });
  if (targetId === String(a.row.id)) return Response.json({ error: "That is your own account." }, { status: 400 });
  const t = await a.supabase.from("app_users").select("*").eq("id", targetId).maybeSingle();
  if (t.error) return Response.json({ error: t.error.message }, { status: 500 });
  if (!t.data || t.data.is_service_account === true || !str(t.data.email)) return Response.json({ error: "No such Clubhouse user." }, { status: 404 });
  const now = Date.now();
  const token = issueViewAs(String(a.row.id), targetId, now);
  if (!token) return Response.json({ error: "View as is not configured on the server." }, { status: 500 });
  const viewing = describe(t.data as Row);
  // The start is logged BEFORE the token is handed over: a View as that is not in change_log
  // does not start.
  try {
    await logViewAs(a, "POST", envOf(body?.env), { viewAs: viewing.label, targetId }, [
      { key: "viewAs", field: "View as", before: null, after: `${viewing.label} · ${viewing.role}` },
    ], now, FROM);
  } catch (e) {
    return Response.json({ error: `View as was not started: change_log refused it (${e instanceof Error ? e.message : String(e)}).` }, { status: 500 });
  }
  return Response.json({ token, viewing, startedAt: new Date(now).toISOString() });
}

export async function DELETE(req: Request) {
  const a = await realAdmin(req);
  if (!a.ok) return Response.json({ error: a.error }, { status: a.status });
  const token = req.headers.get(VIEW_AS_HEADER)?.trim() ?? "";
  const c = token ? claimsForStop(token, String(a.row.id)) : null;
  if (!c) return Response.json({ error: VIEW_AS_INVALID }, { status: 403 });
  const body = (await req.json().catch(() => null)) as { reason?: unknown; env?: unknown } | null;
  const reason = body?.reason === "relaunch" ? "relaunch" : body?.reason === "expired" ? "expired" : "exit";
  const t = await a.supabase.from("app_users").select("*").eq("id", c.t).maybeSingle();
  const label = t.data ? labelOf(t.data as Row).label : c.t;
  const now = Date.now();
  const minutes = Math.max(0, Math.round((now - c.s) / 60_000));
  try {
    await logViewAs(a, "DELETE", envOf(body?.env), { viewAs: label, targetId: c.t, reason, startedAt: new Date(c.s).toISOString() }, [
      { key: "viewAs", field: "View as", before: label, after: `ended (${reason === "exit" ? "Exit" : reason === "relaunch" ? "app relaunched" : "4 hours up"}) after ${minutes} min` },
    ], now, FROM);
  } catch (e) {
    return Response.json({ error: `The stop was not logged: ${e instanceof Error ? e.message : String(e)}` }, { status: 500 });
  }
  return Response.json({ stopped: true, viewAs: label, minutes });
}
