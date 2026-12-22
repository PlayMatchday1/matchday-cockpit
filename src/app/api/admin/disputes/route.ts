// GET /api/admin/disputes: every Stripe dispute (US account) from the last year, matched to members, with the
// page's top cards. Admins only. Read only; cached in disputesServer (3 minutes, one read in flight).
// The list carries the cardholder's name, email and card last 4 as Stripe shows them, and our email (Ryan,
// 2026-12-17: staff find the person in Stripe fast). IP and device appear only in /api/admin/disputes/[id].
import { authenticateOpsAdmin } from "@/lib/adminAuth";
import { listDisputes, DisputesReadError } from "@/lib/disputesServer";
import { StripeConfigError } from "@/lib/stripePayments";
import { isUrgent, type DisputeRow } from "@/lib/disputesModel";
import { stagedState } from "@/lib/disputeStaged";
import { overrideState } from "@/lib/disputeOverride";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const DAY = 86_400_000;

export async function GET(req: Request) {
  const auth = await authenticateOpsAdmin(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const fresh = new URL(req.url).searchParams.get("fresh") === "1";
  try {
    const { rows, readAt } = await listDisputes({ fresh });
    // The Staged tag: our latest landed write on an open dispute is a staging. A failed read shows no tags.
    const open = rows.filter((r) => r.bucket === "needs_response");
    const staged = await stagedState(open.map((r) => r.id)).catch(() => new Map());
    for (const r of open) { const st = staged.get(r.id); if (st) r.stagedAt = st.at; }
    const overrides = await overrideState(open.map((r) => r.id)).catch(() => new Map());
    for (const r of open) r.override = overrides.get(r.id) ?? null;
    const since90 = Date.now() - 90 * DAY;
    const byDue = (a: DisputeRow, b: DisputeRow) => (a.dueBy ?? "9").localeCompare(b.dueBy ?? "9") || b.createdAt.localeCompare(a.createdAt);
    const needs = rows.filter((r) => r.bucket === "needs_response").sort(byDue);
    const review = rows.filter((r) => r.bucket === "under_review").sort(byDue);
    const closed = rows.filter((r) => r.bucket === "closed" && new Date(r.createdAt).getTime() >= since90)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const sum = (xs: DisputeRow[]) => xs.reduce((s, r) => s + r.amountCents, 0);
    const won = closed.filter((r) => r.status === "won");
    const lost = closed.filter((r) => r.status === "lost");
    return Response.json({
      readAt,
      tabs: { needs_response: needs, under_review: review, closed },
      cards: {
        needsResponse: needs.length,
        nextDueBy: needs.find((r) => r.dueBy)?.dueBy ?? null,
        urgent: needs.filter((r) => isUrgent(r)).length,
        underReview: review.length,
        won90: { count: won.length, cents: sum(won) },
        lost90: { count: lost.length, cents: sum(lost) },
        // Lost disputes on deleted accounts over the whole list (one year): how often a deleted account costs us.
        lostDeleted365: (() => { const xs = rows.filter((r) => r.status === "lost" && r.member?.deleted); return { count: xs.length, cents: sum(xs), lostAll: rows.filter((r) => r.status === "lost").length }; })(),
      },
    });
  } catch (e) {
    if (e instanceof StripeConfigError) return Response.json({ error: "Stripe is not configured on this server." }, { status: 503 });
    const msg = e instanceof DisputesReadError ? e.message : "The dispute list could not be read.";
    return Response.json({ error: msg }, { status: 502 });
  }
}
