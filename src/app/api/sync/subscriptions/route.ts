// POST /api/sync/subscriptions — manual trigger for the
// mdapi_subscriptions sync. Backs the SyncCard "Sync now" button on
// /data → Members section.
//
// Same dual-mode auth pattern as /api/sync/reviews. RLS allows
// authenticated INSERT/UPDATE on mdapi_subscriptions per migration
// 0014, so the session client can upsert without falling back to
// service role.

import { timingSafeEqual } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { syncMdapiSubscriptions } from "@/lib/mdapiSubscriptionsSync";
import { runWithLog, type TriggeredBy } from "@/lib/syncLogging";
import { refuseUnlessAdmin } from "@/lib/adminSession";
import { after } from "next/server";

/* SYNC NOW RUNS IN THE BACKGROUND (Ryan, 2026-12-01). The full walk reads MatchDay at one request a
 * second (~82 requests) and was killed at the old 120-second limit (15:08 UTC Dec 1, nothing written).
 * Now a person's Sync now starts the run with after() and answers at once (202) with the log row's id
 * and the last full walk's request count; the run reports its request count on that row every 5
 * requests, and the card polls it. 300 seconds, the nightly route's limit. A second Sync now while one
 * is running is refused (409). The cron-secret path still waits for the result, as before. */
export const maxDuration = 300;
const RUNNING_FOR_MS = 6 * 60_000;
export const runtime = "nodejs";

function constantTimeMatch(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export async function POST(req: Request) {
  const startedAt = Date.now();

  // --- Auth: bearer, dual-mode ---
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

  if (triggeredBy === "manual") {
    const top = await supabase.from("fin_sync_log").select("id, started_at, completed_at, error_message")
      .eq("source", "mdapi-subscriptions").order("started_at", { ascending: false }).limit(1).maybeSingle();
    if (top.error) return Response.json({ ok: false, error: `Could not read the sync log: ${top.error.message}` }, { status: 500 });
    const t = top.data;
    if (t && !t.completed_at && !t.error_message && Date.now() - Date.parse(String(t.started_at)) < RUNNING_FOR_MS) {
      return Response.json({ ok: false, error: "A full membership sync is already running.", logId: t.id }, { status: 409 });
    }
    const last = await supabase.from("fin_sync_log").select("api_calls").eq("source", "mdapi-subscriptions")
      .not("completed_at", "is", null).is("error_message", null).not("api_calls", "is", null)
      .order("started_at", { ascending: false }).limit(1).maybeSingle();
    let logId: string | null = null;
    let resolveId: (id: string | null) => void = () => {};
    const idReady = new Promise<string | null>((res) => { resolveId = res; });
    const sb = supabase;
    after(async () => {
      const r = await runWithLog("mdapi-subscriptions", "manual", sb,
        (c) => syncMdapiSubscriptions(c, { onProgress: async (n) => {
          if (!logId) return;
          await sb.from("fin_sync_log").update({ api_calls: n }).eq("id", logId).is("completed_at", null);
        } }),
        (res) => ({ rows_imported: res.upserted, api_calls: res.apiCalls }),
        (id) => { logId = id; resolveId(id); });
      resolveId(logId);
      console.log(`[sync-now] mdapi-subscriptions ${r.ok ? "ok" : `failed: ${r.error.slice(0, 300)}`}`);
    });
    // The log row is the first thing the run writes; wait for its id (or 10s) so the card can follow it.
    const id = await Promise.race([idReady, new Promise<null>((res) => setTimeout(() => res(null), 10_000))]);
    return Response.json({
      ok: true, background: true, triggeredBy, durationMs: Date.now() - startedAt, logId: id,
      expectedCalls: (last.data?.api_calls as number | null | undefined) ?? null,
    }, { status: 202 });
  }

  // --- Run with logging (the cron-secret path waits for the result) ---
  const result = await runWithLog(
    "mdapi-subscriptions",
    triggeredBy,
    supabase,
    syncMdapiSubscriptions,
    (r) => ({ rows_imported: r.upserted, api_calls: r.apiCalls }),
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
