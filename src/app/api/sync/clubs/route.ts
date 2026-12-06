// GET /api/sync/clubs — night pass, 08:10 UTC: the club list from /admin/clubs into mdapi_clubs
// (syncMdapiClubs, mdapiClubsSync.ts). ~12 paced requests. CRON ONLY. Stands down while the night's
// full player pass is still reading, so only one full read talks to MatchDay at a time. Logged as
// 'mdapi-clubs' (0279 added it to fin_sync_log's CHECK).

import { timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { isLive, type RunRow } from "@/lib/playerAreaSync";
import { syncMdapiClubs } from "@/lib/mdapiClubsSync";
import { runWithLog } from "@/lib/syncLogging";

export const maxDuration = 120;
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function constantTimeMatch(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export async function GET(req: Request) {
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/, "").trim();
  const cronSecret = process.env.CRON_SECRET;
  if (!(token && cronSecret && constantTimeMatch(token, cronSecret))) return Response.json({ error: "Not allowed." }, { status: 401 });
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim(), key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) return Response.json({ error: "Supabase env not configured" }, { status: 500 });
  const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

  const open = await sb.from("player_area_sync_runs").select("finished_at,heartbeat_at,started_at").is("finished_at", null).eq("kind", "full");
  if (open.error) return Response.json({ ok: false, error: open.error.message }, { status: 500 });
  const busy = ((open.data ?? []) as Pick<RunRow, "finished_at" | "heartbeat_at" | "started_at">[]).some((r) => isLive(r, Date.now()));
  const r = await runWithLog("mdapi-clubs", "cron", sb, async (client) => {
    if (busy) throw new Error("Stood down: the night's full player pass is still running.");
    return syncMdapiClubs(client);
  }, (res) => ({ rows_imported: res.upserted, api_calls: res.apiCalls, run_mode: "full" }));
  return Response.json(r, { status: r.ok ? 200 : 500 });
}
export const POST = GET;
