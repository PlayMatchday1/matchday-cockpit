// POST /api/sync/stripe — pull charges from the Stripe API and commit
// them to fin_revenue. Two auth modes:
//
//   Manual: browser sends Authorization: Bearer <user_session_token>
//     from the upload page button. Per-request authenticated Supabase
//     client with that token; RLS evaluates as the calling user.
//
//   Cron: Vercel cron sends Authorization: Bearer ${CRON_SECRET}.
//     Route validates the secret with constant-time comparison and
//     uses the Supabase service role for DB writes (bypasses RLS,
//     since cron has no user identity).
//
// Every attempt — success or failure — writes a row to fin_sync_log
// with started_at + counts (or error_message). The sync-log row is
// inserted at the start so crashed syncs still leave a trace.

import { timingSafeEqual } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { commitStripe } from "@/lib/financeImport";
import { syncStripeCharges, stripeClassifierProbe } from "@/lib/stripeSync";
import { refreshGrowthViews } from "@/lib/growthViews";
import { syncLogWritable } from "@/lib/syncLogging";
import { refuseUnlessAdmin } from "@/lib/adminSession";

// Bumped from 60s to 300s on 2026-05-14 after a Jan 1-7 backfill
// click via the new date-range UI hit Vercel's function-timeout
// wall mid-pagination — 7-day historical windows pull ~7× more
// charges than the default daily catch-up. 300s matches the budget
// /api/sync/matches uses for the same reason; daily catch-up still
// finishes in 3-13s well under the new ceiling.
export const maxDuration = 300;
export const runtime = "nodejs";

type RequestBody = {
  since?: string;
  until?: string;
  // Read-only gate. When true, compute the restated rollups and RETURN the diff
  // (total net + net per venue×type×category) WITHOUT deleting or inserting
  // anything. Defaults false — so the nightly cron (which sends no body) and
  // every existing caller take the exact same commit path as before. The flag
  // is read once, below, and guards ONLY the commitStripe call.
  dryRun?: boolean;
  // Read-only classifier probe (see below). Never writes — no fin_sync_log row,
  // no fin_revenue change. Compares the shipped classifier against the
  // subscription-invoice rule across a window.
  classifierProbe?: boolean;
  sample?: number;
};
type TriggeredBy = "manual" | "cron";

function parseDateParam(v: string | undefined): Date | null {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Constant-time comparison of two strings of arbitrary length. Avoids
// timing oracles on the cron secret check.
function constantTimeMatch(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

async function defaultSince(supabase: SupabaseClient): Promise<Date> {
  const { data, error } = await supabase
    .from("fin_revenue")
    .select("date")
    .eq("source", "Stripe")
    .order("date", { ascending: false })
    .limit(1)
    .maybeSingle<{ date: string }>();
  if (error || !data?.date) {
    const fallback = new Date();
    fallback.setUTCDate(fallback.getUTCDate() - 30);
    return fallback;
  }
  return new Date(`${data.date}T00:00:00Z`);
}

export async function POST(req: Request) {
  const startedAt = Date.now();
  const startedAtIso = new Date(startedAt).toISOString();

  // --- Auth: bearer token, dual-mode ---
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
  // Service-role-keyed client used ONLY by syncStripeCharges for the
  // mdapi_users read that builds the email→city fallback map.
  // mdapi_users RLS blocks the authenticated user role even for
  // admin sessions, so without this the fallback silently returns
  // zero rows. mdapi_subscriptions has more permissive RLS so the
  // primary lookup + every other write stays on `supabase`. In cron
  // mode this is the same as supabase (both service-role); in manual
  // mode it's a separate client.
  let serviceClient: SupabaseClient;

  if (cronSecret && constantTimeMatch(token, cronSecret)) {
    // Cron mode — service role bypasses RLS for the writes the cron
    // user has no authenticated identity to satisfy.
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
    serviceClient = supabase;
  } else {
    // Manual mode — validate the token resolves to a user, then use
    // it for the per-request authenticated client. RLS evaluates as
    // the calling user.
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
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (!serviceKey) {
      return Response.json(
        { error: "SUPABASE_SERVICE_ROLE_KEY is not set (required for membership city fallback)" },
        { status: 500 },
      );
    }
    serviceClient = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }

  // --- Read-only classifier probe: branch BEFORE any write (no fin_sync_log
  // row, no Stripe commit). Query-param or body flag; window from body/query. ---
  {
    const url = new URL(req.url);
    let pb: RequestBody = {};
    try { pb = (await req.clone().json()) as RequestBody; } catch { /* empty body ok */ }
    if (pb.classifierProbe === true || url.searchParams.get("classifierProbe") === "1") {
      const pSince = parseDateParam(pb.since) ?? parseDateParam(url.searchParams.get("since") ?? undefined) ?? new Date("2023-01-01T00:00:00Z");
      const pUntil = parseDateParam(pb.until) ?? parseDateParam(url.searchParams.get("until") ?? undefined) ?? new Date();
      const sample = Number(pb.sample ?? url.searchParams.get("sample") ?? 0) || 0;
      const probe = await stripeClassifierProbe({ since: pSince, until: pUntil, sample });
      return Response.json({ classifierProbe: true, triggeredBy, ...probe, durationMs: Date.now() - startedAt });
    }
  }

  // --- Insert fin_sync_log row at the start so a crash leaves a trace (production only: syncLogWritable) ---
  const logWritable = syncLogWritable();
  const { data: logInsert, error: logErr } = logWritable
    ? await supabase.from("fin_sync_log").insert({ source: "stripe-api", triggered_by: triggeredBy, started_at: startedAtIso }).select("id").single()
    : { data: { id: "" }, error: null };
  if (logErr || !logInsert) {
    return Response.json(
      { error: `Failed to create sync log row: ${logErr?.message ?? "unknown"}` },
      { status: 500 },
    );
  }
  const logId = logInsert.id as string;

  // Helper: stamp a final state on the log row. Failure to update
  // the log itself is non-fatal — the API response is the
  // authoritative result either way.
  async function finalizeLog(patch: Record<string, unknown>) {
    if (!logWritable) return;
    const { error } = await supabase
      .from("fin_sync_log")
      .update({ completed_at: new Date().toISOString(), ...patch })
      .eq("id", logId);
    if (error) console.warn("fin_sync_log update failed:", error.message);
  }

  // --- Parse window ---
  let body: RequestBody = {};
  try {
    body = (await req.json()) as RequestBody;
  } catch {
    // Empty body is fine — defaults will fill in. Cron sends none.
  }
  const since = parseDateParam(body.since) ?? (await defaultSince(supabase));
  const until = parseDateParam(body.until) ?? new Date();

  if (since > until) {
    await finalizeLog({ error_message: "since must be on or before until" });
    return Response.json(
      { error: "since must be on or before until" },
      { status: 400 },
    );
  }

  // Read the dry-run flag ONCE. Body flag or ?dryRun=1. Defaults false, so the
  // cron path (no body, no query) is byte-identical to before this existed.
  const dryRun =
    body.dryRun === true ||
    new URL(req.url).searchParams.get("dryRun") === "1";

  // --- Sync + commit ---
  try {
    const sync = await syncStripeCharges(supabase, { since, until }, serviceClient);

    // DRY RUN — compute the diff against what's stored and return it. No DELETE,
    // no insert. This is the ONLY place dryRun changes behaviour.
    if (dryRun) {
      const sinceYmd = since.toISOString().slice(0, 10);
      const untilYmd = until.toISOString().slice(0, 10);
      const { data: stored } = await supabase
        .from("fin_revenue")
        .select("venue, type, net, date")
        .eq("source", "Stripe")
        .gte("date", sinceYmd)
        .lte("date", untilYmd);
      const storedNet = (stored ?? []).reduce((s, r) => s + Number(r.net ?? 0), 0);
      const restatedNet = sync.rows.reduce((s, r) => s + (Number(r.gross ?? 0) - Number(r.fees ?? 0)), 0);
      // per venue×type: stored vs restated (category summed out, since stored has none)
      const vt = new Map<string, { stored: number; restated: number }>();
      for (const r of stored ?? []) {
        const k = `${r.venue ?? ""}|${r.type}`;
        (vt.get(k) ?? vt.set(k, { stored: 0, restated: 0 }).get(k)!).stored += Number(r.net ?? 0);
      }
      for (const r of sync.categoryNet) {
        const k = `${r.venue}|${r.type}`;
        (vt.get(k) ?? vt.set(k, { stored: 0, restated: 0 }).get(k)!).restated += r.net;
      }
      const perVenueType = [...vt.entries()]
        .map(([k, v]) => ({ key: k, stored: +v.stored.toFixed(2), restated: +v.restated.toFixed(2), delta: +(v.restated - v.stored).toFixed(2) }))
        .filter((d) => Math.abs(d.delta) > 0.005)
        .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
      // Advisory prefix so a dry-run shows as advisory, not a FAILED sync, on the
      // SyncCard (isSyncAdvisory matches a leading "ADVISORY").
      await finalizeLog({ rows_imported: 0, error_message: "ADVISORY (dry-run) — no write, gate check only" });
      return Response.json({
        dryRun: true,
        since: since.toISOString(),
        until: until.toISOString(),
        storedNet: +storedNet.toFixed(2),
        restatedNet: +restatedNet.toFixed(2),
        deltaNet: +(restatedNet - storedNet).toFixed(2),
        pct: storedNet ? +(((restatedNet - storedNet) / storedNet) * 100).toFixed(4) : 0,
        restatedRows: sync.rows.length,
        totalCharges: sync.totalCharges,
        paidRows: sync.paidRows,
        matchPayments: sync.matchPayments,
        membershipPayments: sync.membershipPayments,
        strikePayments: sync.strikePayments,
        privateRentalPayments: sync.privateRentalPayments,
        unclassifiedPayments: sync.unclassifiedPayments,
        dppCityFromMatchId: sync.dppCityFromMatchId,
        earliestCharge: sync.earliestDate,
        latestCharge: sync.latestDate,
        matchNamePresent: sync.matchNamePresent,
        cityIdentifierPresent: sync.cityIdentifierPresent,
        matchNameAbsentByType: sync.matchNameAbsentByType,
        earliestDppDate: sync.earliestDppDate,
        earliestCityIdentifierDate: sync.earliestCityIdentifierDate,
        matchNameByMonth: sync.matchNameByMonth,
        categoryNet: sync.categoryNet
          .map((r) => ({ ...r, net: +r.net.toFixed(2) }))
          .sort((a, b) => Math.abs(b.net) - Math.abs(a.net)),
        perVenueType,
        unresolvedVenues: sync.unresolvedVenues.map((u) => ({ ...u, net: +u.net.toFixed(2) })),
        durationMs: Date.now() - startedAt,
      });
    }

    let rowsReplaced = 0;
    let commitNote: string | undefined;

    // Cron: commit even if 0 rows so the log row records a successful
    // empty run. Manual: also commits empty (early-return inside
    // commitStripe handles row.length === 0 with note + count=0).
    if (sync.rows.length > 0 && sync.earliestDate && sync.latestDate) {
      const result = await commitStripe(
        {
          rows: sync.rows,
          earliestDate: sync.earliestDate,
          latestDate: sync.latestDate,
        },
        supabase,
      );
      rowsReplaced = result.rowsReplaced ?? 0;
      commitNote = result.note;
      await refreshGrowthViews(supabase);
    }

    const chargesSkipped = sync.skippedNonPaid + sync.skippedNonUsd;
    // Loud unresolved-venue surface: a non-fatal advisory (sync still OK) so an
    // onboarded-but-unmapped venue shows on the SyncCard instead of leaking
    // cityless revenue silently. Shape mirrors the Master Schedule exception list.
    let advisory: string | undefined;
    if (sync.unresolvedVenues.length > 0) {
      const totNet = sync.unresolvedVenues.reduce((s, u) => s + u.net, 0);
      const top = sync.unresolvedVenues
        .slice(0, 5)
        .map((u) => `${u.venue} ($${u.net.toFixed(2)})`)
        .join(", ");
      advisory = `ADVISORY (sync OK) — ${sync.unresolvedVenues.length} unrecognised venue${sync.unresolvedVenues.length === 1 ? "" : "s"}, $${totNet.toFixed(2)} unattributed: ${top}`;
    }
    await finalizeLog({
      rows_imported: sync.rows.length,
      rows_replaced: rowsReplaced,
      charges_fetched: sync.totalCharges,
      charges_succeeded: sync.paidRows,
      charges_skipped: chargesSkipped,
      ...(advisory ? { error_message: advisory } : {}),
    });

    return Response.json({
      logId,
      triggeredBy,
      since: since.toISOString(),
      until: until.toISOString(),
      totalCharges: sync.totalCharges,
      paidRows: sync.paidRows,
      skippedNonPaid: sync.skippedNonPaid,
      skippedNonUsd: sync.skippedNonUsd,
      rowsImported: sync.rows.length,
      rowsReplaced,
      earliestDate: sync.earliestDate,
      latestDate: sync.latestDate,
      membershipPayments: sync.membershipPayments,
      matchPayments: sync.matchPayments,
      strikePayments: sync.strikePayments,
      matchNamePresent: sync.matchNamePresent,
      cityIdentifierPresent: sync.cityIdentifierPresent,
      unresolvedVenues: sync.unresolvedVenues,
      advisory: advisory ?? null,
      unmatchedEmails: sync.unmatchedEmails,
      unmatchedCityCodes: sync.unmatchedCityCodes,
      durationMs: Date.now() - startedAt,
      note: commitNote,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await finalizeLog({ error_message: msg });
    return Response.json(
      { logId, error: msg, durationMs: Date.now() - startedAt },
      { status: 500 },
    );
  }
}
