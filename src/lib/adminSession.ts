// SYNC AND ADMIN ROUTES: CRON OR AN ADMIN, NOTHING ELSE (Ryan, 2026-11-02).
//
// These routes verified the bearer was a real Supabase session and stopped there, so any signed-in
// account (the review account included) could start a sync or write. Each still accepts CRON_SECRET
// first; a session must now also be an app_users admin, read fresh with the service role.
//
// GET: the routes Vercel cron calls keep a GET alias, because Vercel cron only sends GET. That alias
// now answers the cron secret alone (cronOnlyGet); people use POST.

import { createClient } from "@supabase/supabase-js";
import { timingSafeEqual } from "node:crypto";
import { isOpsLead } from "./opsLead";
import { CONFINED_ERROR, isConfined } from "./cityConfinement";
import { applyViewAs } from "./viewAs";

const same = (a: string, b: string) => { const ab = Buffer.from(a), bb = Buffer.from(b); return ab.length === bb.length && timingSafeEqual(ab, bb); };
const bearer = (req: Request) => (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();

/** Null when the verified session's email is an app_users admin; otherwise the refusal to return. */
export async function refuseUnlessAdmin(email: string | null | undefined): Promise<Response | null> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim(), key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) return Response.json({ ok: false, error: "Supabase env not configured" }, { status: 500 });
  if (!email) return Response.json({ ok: false, error: "Admins only." }, { status: 403 });
  const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  // select("*"), the adminAuth precedent: a column that does not exist yet reads as undefined.
  const row = await sb.from("app_users").select("*").ilike("email", email).maybeSingle();
  if (row.error) return Response.json({ ok: false, error: "Staff lookup failed." }, { status: 503 });
  if (row.data?.is_admin !== true || row.data?.is_service_account === true) return Response.json({ ok: false, error: "Admins only." }, { status: 403 });
  return null;
}

/** MANAGER PAY CHANGES (Ryan, 2026-11-07): null when the verified session's email is an admin, or has
 *  the Manager pay box ticked (can_change_manager_pay, 0260); otherwise the refusal to return. The
 *  same row check as refuseUnlessAdmin with that one more way in, and nothing else changed. */
export async function refuseUnlessPayChanger(email: string | null | undefined): Promise<Response | null> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim(), key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) return Response.json({ ok: false, error: "Supabase env not configured" }, { status: 500 });
  if (!email) return Response.json({ ok: false, error: "Admins only." }, { status: 403 });
  const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const row = await sb.from("app_users").select("*").ilike("email", email).maybeSingle();
  if (row.error) return Response.json({ ok: false, error: "Staff lookup failed." }, { status: 503 });
  if (row.data?.is_service_account === true) return Response.json({ ok: false, error: "Admins only." }, { status: 403 });
  if (row.data?.is_admin === true || row.data?.can_change_manager_pay === true || isOpsLead(row.data)) return null; // an Ops lead: opsLead.ts
  return Response.json({ ok: false, error: "Additional pay needs an admin or the Manager pay box on User access." }, { status: 403 });
}

/** The staff member a verified session belongs to: any staff member, not a service account. While viewing as somebody
 *  (viewAs.ts) it is that person, and a write or a bad View as is refused. `companyWide`: the route's figures are not
 *  cut by city, so an account held to one city is refused, as assertConfinedRoute does on the routes that use it. */
export async function staffCaller(req: Request, email: string | null | undefined, opts: { companyWide?: boolean } = {}):
  Promise<{ refusal: Response } | { refusal: null; email: string; row: Record<string, unknown> }> {
  const no = (error: string, status: number) => ({ refusal: Response.json({ ok: false, error }, { status }) });
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim(), key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) return no("Supabase env not configured", 500);
  if (!email) return no("Not a cockpit user", 403);
  const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const row = await sb.from("app_users").select("*").ilike("email", email).maybeSingle();
  if (row.error) return no("Staff lookup failed.", 503);
  if (!row.data || row.data.is_service_account === true) return no("Not a cockpit user", 403);
  const va = await applyViewAs(req, sb, row.data as Record<string, unknown>, email.toLowerCase());
  if (!va.ok) return no(va.error, va.status);
  if (opts.companyWide && isConfined(va.row)) return no(CONFINED_ERROR, 403);
  return { refusal: null, email: va.email, row: va.row };
}

/** The GET alias for Vercel cron: the cron secret only; anyone else is told to use POST. */
export function cronOnlyGet(post: (req: Request) => Promise<Response>) {
  return async (req: Request): Promise<Response> => {
    const secret = process.env.CRON_SECRET;
    const token = bearer(req);
    if (!(secret && token && same(token, secret))) return Response.json({ ok: false, error: "GET is for the scheduled run only; use POST." }, { status: 405, headers: { Allow: "POST" } });
    return post(req);
  };
}
