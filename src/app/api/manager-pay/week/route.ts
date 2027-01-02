// GET /api/manager-pay/week?week=YYYY-MM-DD
//
// The ADMIN/STAFF view of one week. Thin wrapper around managerPayCompute.ts
// (shared with the cron recompute) plus the arrival estimate + override.
//
// Auth: a valid session is REQUIRED (401 without one). This route no longer
// serves anonymous callers — the public, read-only surface is the purpose-built
// /api/manager-pay/shared endpoint (token-authed, whitelisted fields). Keeping a
// "public flag" branch here is exactly the drift hazard we moved away from.
//
// A valid session → isAdmin:true (emails populated). CRON_SECRET is still accepted
// for the recompute/self-check path.

import { timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { computeManagerPayForWeek, ISO_DATE_RX, mondayOf } from "@/lib/managerPayCompute";
import { getArrivalInfo } from "@/lib/managerPayArrival";
import { staffCaller } from "@/lib/adminSession";
import { isConfined, confinedCity, type ConfinableRow } from "@/lib/cityConfinement";
import { scopeWeekToCity } from "@/lib/appManagerPayScope";

export const runtime = "nodejs";
export const maxDuration = 30;

function constantTimeMatch(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// Require a valid caller: CRON_SECRET, or a real Supabase session. 401 otherwise
// — no anonymous access.
async function requireSession(req: Request): Promise<{ ok: true; email: string | null } | { ok: false; status: number; error: string }> {
  const auth = req.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return { ok: false, status: 401, error: "Missing Authorization header" };
  const token = auth.slice("Bearer ".length).trim();
  if (!token) return { ok: false, status: 401, error: "Empty bearer token" };

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim();
  if (!supabaseUrl || !supabaseKey) return { ok: false, status: 500, error: "Supabase env not configured" };

  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && constantTimeMatch(token, cronSecret)) return { ok: true, email: null };

  const sessionClient = createClient(supabaseUrl, supabaseKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await sessionClient.auth.getUser(token);
  if (error || !data?.user) return { ok: false, status: 401, error: "Invalid session" };
  const staff = await staffCaller(req, data.user.email);
  if (staff.refusal) return { ok: false, status: staff.refusal.status, error: ((await staff.refusal.json()) as { error: string }).error };
  return { ok: true, email: staff.email };
}

export async function GET(req: Request) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!supabaseUrl || !serviceKey) {
    return Response.json({ error: "Supabase env not configured" }, { status: 500 });
  }

  const gate = await requireSession(req);
  if (!gate.ok) return Response.json({ error: gate.error }, { status: gate.status });

  const url = new URL(req.url);
  const weekParam = url.searchParams.get("week");
  if (!weekParam || !ISO_DATE_RX.test(weekParam)) {
    return Response.json({ error: "Missing or malformed ?week=YYYY-MM-DD" }, { status: 400 });
  }
  /* ANY DAY IN THE WEEK, SNAPPED TO ITS MONDAY — the same contract fetchVeoWeek has, so a date
   * picker can point at this without doing arithmetic of its own. A MONDAY IS UNCHANGED: mondayOf
   * of a Monday is that Monday, so every existing caller and every existing URL behaves exactly as
   * before. Only the set of inputs that are ACCEPTED widened.
   *
   * A BAD DATE STILL 400s. ISO_DATE_RX checks the shape, not the calendar, so "2026-13-45" gets
   * this far; mondayOf returns null for it and it is refused here, deliberately, rather than by
   * the accident of NaN !== 1 that used to catch it. */
  const weekStart = mondayOf(weekParam);
  if (!weekStart) {
    return Response.json({ error: "?week is not a real date (YYYY-MM-DD)" }, { status: 400 });
  }

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  try {
    /* OTHER CITIES' PAY STAYS OTHER CITIES' (2026-12-10). This route only checked for a staff row, so a
     * city-confined account (a city manager included) could read every city's week here; the staff
     * app trimmed it afterwards. A confined caller now gets its own city only, by the same
     * scopeWeekToCity the staff app uses (running it twice changes nothing), and an account confined
     * to a city the Clubhouse cannot resolve gets nothing. The cron caller is unchanged. */
    let scope: string | null = null;
    if (gate.email) {
      const { data: me } = await supabase.from("app_users").select("*").ilike("email", gate.email.replace(/[%_\\]/g, "\\$&")).maybeSingle();
      if (me && isConfined(me as ConfinableRow)) {
        scope = confinedCity(me as ConfinableRow);
        if (!scope) return Response.json({ error: "Your account's city is not one the Clubhouse recognises." }, { status: 403 });
      }
    }
    const full = await computeManagerPayForWeek(supabase, weekStart, { isAdmin: true });
    const payload = scope ? scopeWeekToCity(full, scope) : full;
    const arrival = await getArrivalInfo(supabase, weekStart);
    return Response.json({
      ...payload,
      payRun: arrival.payRun,
      estimatedArrival: arrival.estimatedArrival,
      effectiveArrival: arrival.effectiveArrival,
      arrivalError: arrival.arrivalError,
      arrivalOverride: arrival.override,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return Response.json({ error: msg }, { status: 500 });
  }
}
