// POST /api/sync/snapshots — manual trigger for the membership
// snapshot refresh. Backs the SyncCard "Sync now" button on /data →
// Membership Snapshots section.
//
// Recomputes members_monthly_snapshots from the current
// mdapi_subscriptions + mdapi_match_players state. Useful when you
// need fresh snapshots without waiting for the next cron run (e.g.,
// after a spot-fix to the underlying data, or to re-run after a
// data quality investigation).
//
// Auth: same dual-mode pattern as /api/sync/reviews and /api/sync/cron.
//   Manual: Bearer <user-session-token>. Session client; the
//           members_monthly_snapshots table allows authenticated
//           INSERT/UPDATE.
//   Cron:   Bearer ${CRON_SECRET}. Service-role client. Cron path
//           isn't used today (orchestrator hits /api/sync/cron).

import { timingSafeEqual } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { refreshMembershipSnapshots } from "@/lib/membershipSnapshots";
import { refreshMembershipPriceSnapshots } from "@/lib/membershipPriceSnapshots";
import { runWithLog, type TriggeredBy } from "@/lib/syncLogging";
import { refuseUnlessAdmin } from "@/lib/adminSession";

// Snapshot refresh is fast (~5s) — reads ~38k mdapi_subscriptions
// rows + the joined match data, computes monthly buckets, upserts
// 1-2 rows. 60s is plenty.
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

  // Membership price snapshot — per-city MAX(active price), insert-
  // on-change. Runs first so the operator hitting "Sync now" right
  // after a fresh subscription sync also seeds price baselines for
  // any city that doesn't have one yet. Logged separately so the
  // Recent Syncs row count reflects price-change events written.
  const priceResult = await runWithLog(
    "membership-prices",
    triggeredBy,
    supabase,
    refreshMembershipPriceSnapshots,
    (r) => ({ rows_imported: r.changesInserted }),
  );

  const result = await runWithLog(
    "membership-snapshots",
    triggeredBy,
    supabase,
    async (sb) => {
      return refreshMembershipSnapshots({ client: sb, sourceFileName: "manual" });
    },
    // rows_imported = months written; rows_replaced = months the
    // regression guard refused (visible in fin_sync_log).
    (r) => ({
      rows_imported: r.writtenMonths.length,
      rows_replaced: r.guardedMonths.length,
    }),
  );

  const anyFailed = !priceResult.ok || !result.ok;

  return Response.json(
    {
      triggeredBy,
      durationMs: Date.now() - startedAt,
      membership_prices: priceResult,
      membership_snapshots: result,
    },
    { status: anyFailed ? 500 : 200 },
  );
}
