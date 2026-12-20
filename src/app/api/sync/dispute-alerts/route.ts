// POST (and GET, for Vercel cron) /api/sync/dispute-alerts: the daily "3 days left and not staged" email (vercel.json, 14:00 UTC = 8 AM
// Central). Cron only: Bearer CRON_SECRET. One Stripe list read (the page's own, fresh). See src/lib/disputeAlerts.ts.
import { timingSafeEqual } from "node:crypto";
import { runDisputeAlerts } from "@/lib/disputeAlerts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function same(a: string, b: string) { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); }

export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET;
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/, "").trim();
  if (!secret || !token || !same(token, secret)) return Response.json({ error: "unauthorized" }, { status: 401 });
  try {
    const run = await runDisputeAlerts();
    return Response.json(run, { status: run.error ? 500 : 200 });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message.slice(0, 200) : "failed" }, { status: 500 });
  }
}

// Vercel cron sends GET (scripts/cron-verb-test.ts); POST stays the entry point for a hand run with the secret.
export const GET = POST;
