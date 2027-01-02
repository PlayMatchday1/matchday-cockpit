// POST /api/sync/promocodes — manual trigger for the mdapi_promocodes
// sync. Backs the SyncCard "Sync now" button on /data → Promocodes
// section.
//
// Auth: same dual-mode pattern as /api/sync/reviews and /api/sync/cron.
//   Manual: Bearer <user-session-token>. Session client; RLS allows
//           authenticated INSERT/UPDATE on mdapi_promocodes (migration
//           0017).
//   Cron:   Bearer ${CRON_SECRET}. Service-role client. Cron path
//           isn't used today (orchestrator hits /api/sync/cron) but
//           kept for parity.

import { timingSafeEqual } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { syncMdapiPromocodes } from "@/lib/mdapiPromocodesSync";
import { runWithLog, type TriggeredBy } from "@/lib/syncLogging";
import { refuseUnlessAdmin } from "@/lib/adminSession";

// ~6k rows in ~2s typical. 60s is plenty.
export const maxDuration = 60;
export const runtime = "nodejs";

function constantTimeMatch(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export async function POST(req: Request) {
  const startedAt = Date.now();

  const auth = req.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) {
    return Response.json(
      { error: "Missing Authorization header" },
      { status: 401 },
    );
  }
  const token = auth.slice("Bearer ".length).trim();
  if (!token) {
    return Response.json({ error: "Empty bearer token" }, { status: 401 });
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim();
  if (!supabaseUrl || !supabaseKey) {
    return Response.json(
      { error: "Supabase env not configured" },
      { status: 500 },
    );
  }

  const cronSecret = process.env.CRON_SECRET;
  let triggeredBy: TriggeredBy;
  let supabase: SupabaseClient;

  if (cronSecret && constantTimeMatch(token, cronSecret)) {
    triggeredBy = "cron";
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (!serviceKey) {
      return Response.json(
        { error: "SUPABASE_SERVICE_ROLE_KEY is not set" },
        { status: 500 },
      );
    }
    supabase = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  } else {
    triggeredBy = "manual";
    supabase = createClient(supabaseUrl, supabaseKey, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: userErr } =
      await supabase.auth.getUser(token);
    if (userErr || !userData?.user) {
      return Response.json({ error: "Invalid session" }, { status: 401 });
    }
    const adminRefusal = await refuseUnlessAdmin(userData.user.email);
    if (adminRefusal) return adminRefusal;
    // An admin asked; the server saves. The person's own sign-in has no right to write these tables (2027-01-02).
    supabase = createClient(supabaseUrl, process.env.SUPABASE_SERVICE_ROLE_KEY!.trim(), { auth: { persistSession: false, autoRefreshToken: false } });
  }

  const result = await runWithLog(
    "mdapi-promocodes",
    triggeredBy,
    supabase,
    syncMdapiPromocodes,
    (r) => ({ rows_imported: r.upserted }),
  );

  return Response.json(
    {
      triggeredBy,
      durationMs: Date.now() - startedAt,
      ...result,
    },
    { status: result.ok ? 200 : 500 },
  );
}
