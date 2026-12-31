// Phase 23 Step 2 Part C — CANCEL a match. This fires the SINGLE endpoint Retool fires:
// PATCH /admin/matches/{id}/cancel. A read-only audit of the Retool prod export proved cancel is one
// PATCH with no separate credit or notification call (there is no credit/notify endpoint or non-MatchDay
// host anywhere in it) — the CREDIT (wallet credit, not a card charge reversal) and the SMS to every
// signed-up player are SERVER-SIDE effects of this one call. So calling it alone reproduces Retool
// exactly; it does NOT cancel-without-crediting.
//
// GET  = a LIVE preview: { name, count, total, alreadyCancelled } read at confirm time (never a stale
//        render), so the confirmation states real numbers.
// REASON (Ryan, 2026-11-01): every Clubhouse cancel carries one of the six staff reasons (Other with a
// note; Not enough players since 2026-11-06, stored as "players" like the auto-cancels), checked BEFORE
// anything is sent. It is written to change_log with the cancel, and to
// match_cancel_reasons only AFTER the re-read says the cancel landed, so a reason never exists for a
// match that was not cancelled. If that write fails the response says so (reasonSaved: false); it is
// not retried.
//
// POST = execute: requires the typed match NAME to match the LIVE name (re-checked server-side), fires
//        once (writes never retry), recordWrite'd WITHOUT any player identity, then re-reads and reports
//        LANDED / NOT APPLIED from match.isCancelled — not the status code.

import { randomUUID } from "node:crypto";
import { authenticateCapability } from "@/lib/capabilityAuth";
import { authenticateMatchOpsRead, assertMatchInScope } from "@/lib/matchOpsAuth"; // GET preview is a Match Ops READ (Part D round 2); POST stays admin + EDIT MATCHES
import { apiGet, apiWrite, AmbiguousWriteError, WriteFailedError, DeniedFieldError, DeniedEndpointError, ProductionWriteBoltedError, StageHostGuardError, StageConfigError, NotAuthorizedError, type MatchdayEnv } from "@/lib/matchdayStageApi";
import { rosterRowIsFake, rosterRowCancelled, type RosterRow } from "@/lib/gamedayModel";
import { appCancelFigures, cancelCreditCents, type MoneyRosterRow } from "@/lib/creditsModel";
import { recordWrite, supabaseLogStore } from "@/lib/changeLog";
import { refreshMatchMirror } from "@/lib/mirrorWriteThrough";
import { REASON_LABEL, reasonProblem, surfaceOf, type StaffReason } from "@/lib/cancelReasons";
import { sameMatchName } from "@/lib/matchName";
import { matchdayMessage } from "@/lib/matchdayMessage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const isEnv = (x: string): x is MatchdayEnv => x === "staging" || x === "production";

// The people a cancellation credits + texts: real signed-up players (not fakes, not already cancelled).
function creditView(match: Record<string, unknown>, playersRaw: unknown[]) {
  const players = (playersRaw ?? []) as RosterRow[];
  const count = players.filter((p) => !rosterRowIsFake(p) && !rosterRowCancelled(p)).length;
  /* THE DOLLARS ARE WHAT THOSE PLAYERS REALLY PAID (creditsModel.ts cancelCreditCents), the sum MatchDay's
   * cancel credits, not players x the match's price. Null when the roster does not carry the amounts; the
   * screens then show the number of players alone. `app` is the same facts in the shape the staff app on
   * phones can print truthfully (creditsModel.ts appCancelFigures); only its own route reads it. */
  const perPlayer = Number(match.registrationPrice) || 0;
  return { name: (match.name as string) ?? "", count, perPlayerCents: perPlayer, totalCents: cancelCreditCents(players as MoneyRosterRow[]), alreadyCancelled: match.isCancelled === true, app: appCancelFigures(players as MoneyRosterRow[]) };
}

async function readLive(env: MatchdayEnv, id: string) {
  const [match, playersRaw] = await Promise.all([
    apiGet<Record<string, unknown>>(env, `/admin/matches/${id}`),
    apiGet<unknown[] | { data?: unknown[] }>(env, `/admin/matches/${id}/players`).catch(() => []),
  ]);
  const players = Array.isArray(playersRaw) ? playersRaw : (playersRaw?.data ?? []);
  return { match, players };
}

export async function GET(req: Request, ctx: { params: Promise<{ env: string; id: string }> }) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { env, id } = await ctx.params;

  // THE BOUNDARY ON THE ID ITSELF — filtering a list is not authorisation. See assertMatchInScope.
  {
    const scope = await assertMatchInScope(auth.supabase, auth.confinedCity, id, env);
    if (!scope.ok) return Response.json({ error: scope.error }, { status: scope.status });
  }
  if (!isEnv(env)) return Response.json({ error: `unknown environment ${JSON.stringify(env)}` }, { status: 400 });
  if (!/^\d+$/.test(id)) return Response.json({ error: "Match id must be numeric" }, { status: 400 });
  try {
    const { match, players } = await readLive(env, id);
    return Response.json(creditView(match, players));
  } catch (e) { return errToResponse(e); }
}

export async function POST(req: Request, ctx: { params: Promise<{ env: string; id: string }> }) {
  const auth = await authenticateCapability(req, "editMatches");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { env, id } = await ctx.params;

  // THE SAME BOUNDARY ON THE WRITE PATH. A confined account must not act on a match it was never
  // shown — and the list it was shown is a post-fetch filter, not a permission.
  {
    const scope = await assertMatchInScope(auth.supabase, auth.confinedCity, id, env);
    if (!scope.ok) return Response.json({ error: scope.error }, { status: scope.status });
  }
  if (!isEnv(env)) return Response.json({ error: `unknown environment ${JSON.stringify(env)}` }, { status: 400 });
  if (!/^\d+$/.test(id)) return Response.json({ error: "Match id must be numeric" }, { status: 400 });
  const body = (await req.json().catch(() => null)) as { confirmName?: string; saveId?: string; source?: string; reason?: string; note?: string } | null;
  const confirmName = (body?.confirmName ?? "").trim();
  if (!confirmName) return Response.json({ error: "Type the match name to confirm the cancellation." }, { status: 400 });
  const problem = reasonProblem(body?.reason, body?.note);
  if (problem) return Response.json({ error: problem, reasonRequired: true }, { status: 400 });
  const reason = body!.reason as StaffReason;
  const note = (body?.note ?? "").trim() || null;
  const source = body?.source || "Match panel · cancel";

  if (!auth.canEditMatches) {
    console.warn(`[edit-matches] 403: ${auth.email} attempted CANCEL match ${id} without EDIT MATCHES`);
    return Response.json({ error: "You have read-only Match Ops access. EDIT MATCHES is required to cancel a match." }, { status: 403 });
  }

  // Read LIVE and re-check the typed name against the CURRENT name (never a stale client render). A
  // mismatch cancels NOTHING; an already-cancelled match is a no-op the operator should see as such.
  let live: { match: Record<string, unknown>; players: unknown[] };
  try { live = await readLive(env, id); } catch (e) { return errToResponse(e); }
  const view = creditView(live.match, live.players);
  if (view.alreadyCancelled) return Response.json({ error: "This match is already cancelled.", ...view }, { status: 409 });
  /* TRIMMED AND CASE-INSENSITIVE (matchName.ts). This guard exists to catch a match RENAMED between the
   * preview and the press; a leading space in the stored name (" One Touch", Atlanta, 2026-11) is not a
   * rename, and it blocked every cancel of those matches. */
  if (!sameMatchName(confirmName, view.name)) return Response.json({ error: `The typed name doesn't match. Type the match name exactly: "${view.name.trim()}".`, nameMismatch: true }, { status: 400 });

  const actor = { canEditMatches: auth.canEditMatches, email: auth.email, userId: auth.appUserId };
  try {
    let cached = live.match; let reads = 0;
    const { outcome, error, logged } = await recordWrite(
      {
        env, source, actorName: auth.email, actorEmail: auth.email,
        saveId: body?.saveId || randomUUID(), matchId: Number(id), matchName: view.name,
        method: "PATCH", path: `/admin/matches/${id}/cancel`,
        // NEVER a player identity in the log — only the counts a reviewer needs.
        body: { credited_players: view.count, credit_total_cents: view.totalCents, reason, note },
        keys: [], label: (k) => k,
        changes: [
          { key: "cancel", field: "Cancel match", before: "active", after: view.totalCents == null ? `cancelled — ${view.count} player(s) credited` : `cancelled — ${view.count} player(s) credited ${view.totalCents}¢` },
          { key: "reason", field: "Cancel reason", before: "", after: note ? `${REASON_LABEL[reason]}: ${note}` : REASON_LABEL[reason] },
        ],
        applied: (_b, a) => (a.match as Record<string, unknown> | undefined)?.isCancelled === true,
      },
      {
        readResource: async () => { if (reads++ === 0) return { match: cached }; cached = await apiGet<Record<string, unknown>>(env, `/admin/matches/${id}`); return { match: cached }; },
        write: () => apiWrite(env, "PATCH", `/admin/matches/${id}/cancel`, {}, actor),
        now: () => new Date().toISOString(),
      },
      supabaseLogStore(),
    );
    if (error) return errToResponse(error);
    // A 2xx is not proof — re-read and classify from match state.
    const after = await apiGet<Record<string, unknown>>(env, `/admin/matches/${id}`).catch(() => null);
    const landed = after?.isCancelled === true;
    /* WRITE THE CANCEL THROUGH TO THE MIRROR — the shared helper, not a second path. Every
     * Clubhouse screen that shows a schedule reads mdapi_matches, which one daily cron refreshes,
     * so without this the match stays on the Master Schedule for up to ~24 hours after a cancel
     * that demonstrably landed. refreshMatchMirror is production-only, landed-only, and takes the
     * value from THIS re-read; a mirror hiccup cannot turn a landed cancel into a reported
     * failure. */
    if (landed && after) await refreshMatchMirror(auth.supabase, env, Number(id), ["isCancelled"], after, "landed");
    // THE REASON, only once the cancel is known to have landed. Never retried.
    let reasonSaved = false, reasonError: string | null = null;
    if (landed) {
      const ins = await auth.supabase.from("match_cancel_reasons").upsert({
        env, match_id: Number(id), reason, note, surface: surfaceOf(source),
        set_by_app_user_id: auth.appUserId, set_by_email: auth.email,
      }, { onConflict: "env,match_id" });
      reasonSaved = !ins.error;
      if (ins.error) {
        /* A CHECK VIOLATION ON "players" means migration 0255 (which admits it) is not applied yet; said
         * in those words rather than as a bare constraint name. The cancel itself has landed. */
        reasonError = reason === "players" && /check|violates/i.test(ins.error.message)
          ? `the database does not accept "Not enough players" yet (apply migration 0255_match_cancel_reasons_players): ${ins.error.message}`
          : ins.error.message;
        console.error(`[cancel] reason not saved for ${env} match ${id}: ${ins.error.message}`);
      }
    }
    return Response.json({
      ok: true, outcome, logRecorded: logged, landed, reason, reasonSaved, reasonError,
      status: landed ? "LANDED" : "NOT APPLIED",
      count: view.count, totalCents: view.totalCents, name: view.name, app: view.app,
    });
  } catch (e) { return errToResponse(e); }
}

function errToResponse(e: unknown): Response {
  if (e instanceof NotAuthorizedError) return Response.json({ error: e.message }, { status: 403 });
  if (e instanceof AmbiguousWriteError) return Response.json({ error: e.message, ambiguous: true }, { status: 502 });
  if (e instanceof ProductionWriteBoltedError) return Response.json({ error: `Production writes are bolted: ${e.message}` }, { status: 503 });
  if (e instanceof DeniedEndpointError) return Response.json({ error: e.message }, { status: 403 });
  if (e instanceof DeniedFieldError) return Response.json({ error: e.message }, { status: 400 });
  if (e instanceof StageHostGuardError) return Response.json({ error: e.message }, { status: 500 });
  // matchdayMessage: MatchDay's own words, for a screen to show (the staff app does). `error` is unchanged.
  if (e instanceof WriteFailedError) return Response.json({ error: e.message, matchdayMessage: matchdayMessage(e.bodySnippet) }, { status: e.status >= 400 && e.status < 600 ? e.status : 400 });
  if (e instanceof StageConfigError) return Response.json({ error: e.message }, { status: 500 });
  return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
}
