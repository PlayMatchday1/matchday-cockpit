// GET and PUT /api/matchday/{env}/matches/{id}/players-needed
//
// SPOTS TO MAKE, NOW (Ryan, 2026-12-26; backend-193 docs/1.93-plan.md section 27, e9f14ba5, staging v993).
// While a 1.93 match waits for its minimum, staff set how many more players the match shows as needed, and
// the backend adds and drops fake players to keep "N more to play" there. This route is the Clubhouse's side of:
//
//   GET admin/matches/:id/players-needed
//     { matchId, ladder: { fakeNeeded36h, ... }, markInForce, neededNow, waitingForMinimum, minPlayers,
//       realPlayers, fakePlayers, fakeLimit, shown: { counted, moreToPlay } }
//     markInForce is null further out than 36 hours; fakeLimit and shown are null once the match is on.
//   PUT admin/matches/:id/players-needed-now  { "needed": 3 }
//     sets the step in force and every later step, then fixes the roster at once. Answers the same shape plus
//     marksWritten, added, removed. `needed` must be in the body; 0 or a body without it answers 400.
//
// AN API WITHOUT THE ROUTE (production until the backend ships there) answers 404 to the GET. That is not an
// error for a screen: it comes back as { present: false } and the screen shows no control.
//
// THE PUT IS ONE WRITE, NEVER RETRIED, through recordWrite into change_log. LANDED is the re-read's neededNow
// being the number sent. A refusal comes back in MatchDay's own words.
import { randomUUID } from "node:crypto";
import { pathEnv, type PathEnv } from "@/lib/localMode";
import { authenticateCapability } from "@/lib/capabilityAuth";
import { authenticateMatchOpsRead, assertMatchInScope } from "@/lib/matchOpsAuth";
import {
  apiGet, apiWrite, AmbiguousWriteError, WriteFailedError, DeniedFieldError, DeniedEndpointError,
  ProductionWriteBoltedError, StageHostGuardError, StageConfigError, NotAuthorizedError,
} from "@/lib/matchdayStageApi";
import { recordWrite, supabaseLogStore } from "@/lib/changeLog";
import { matchdayMessage } from "@/lib/matchdayMessage";
import { neededLanded, neededStored, pickPlayersNeeded } from "@/lib/playersNeeded";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const isEnv = (x: string): x is PathEnv => pathEnv(x) !== null;

export async function GET(req: Request, ctx: { params: Promise<{ env: string; id: string }> }) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { env, id } = await ctx.params;
  {
    const scope = await assertMatchInScope(auth.supabase, auth.confinedCity, id, env);
    if (!scope.ok) return Response.json({ error: scope.error }, { status: scope.status });
  }
  if (!isEnv(env)) return Response.json({ error: `unknown environment ${JSON.stringify(env)}` }, { status: 400 });
  if (!/^\d+$/.test(id)) return Response.json({ error: "Match id must be numeric" }, { status: 400 });
  try {
    const raw = await apiGet<Record<string, unknown>>(env, `/admin/matches/${id}/players-needed`);
    const picked = pickPlayersNeeded(raw);
    return Response.json(picked ? { present: true, ...picked } : { present: false }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    // No such route on this API yet: nothing to show, and not a failure.
    if (e instanceof WriteFailedError && e.status === 404) return Response.json({ present: false }, { headers: { "Cache-Control": "no-store" } });
    return errToResponse(e);
  }
}

export async function PUT(req: Request, ctx: { params: Promise<{ env: string; id: string }> }) {
  const auth = await authenticateCapability(req, "editMatches");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { env, id } = await ctx.params;
  {
    const scope = await assertMatchInScope(auth.supabase, auth.confinedCity, id, env);
    if (!scope.ok) return Response.json({ error: scope.error }, { status: scope.status });
  }
  if (!isEnv(env)) return Response.json({ error: `unknown environment ${JSON.stringify(env)}` }, { status: 400 });
  if (!/^\d+$/.test(id)) return Response.json({ error: "Match id must be numeric" }, { status: 400 });

  const b = (await req.json().catch(() => null)) as { needed?: unknown; saveId?: string; source?: string; matchName?: string } | null;
  // `needed` is ALWAYS in the body sent on. A whole number of 1 or more: this screen has no way to ask for none.
  const needed = b?.needed;
  if (typeof needed !== "number" || !Number.isInteger(needed) || needed < 1) {
    return Response.json({ error: "needed must be a whole number of 1 or more. Nothing was sent.", outcome: "failed" }, { status: 400 });
  }
  const actor = { canEditMatches: auth.canEditMatches, email: auth.email, userId: auth.appUserId };
  const read = () => apiGet<Record<string, unknown>>(env, `/admin/matches/${id}/players-needed`);

  try {
    const before = pickPlayersNeeded(await read());
    if (!before) return Response.json({ error: "This MatchDay API did not answer with a players-needed reading for this match. Nothing was sent.", outcome: "failed" }, { status: 409 });
    if (!before.waitingForMinimum) {
      return Response.json({ error: "This match is no longer waiting for its minimum, so there is nothing to make. Nothing was sent.", outcome: "failed", ...before }, { status: 409 });
    }
    const { result, error, outcome, logged } = await recordWrite(
      {
        env, source: b?.source || "Gameday Ops · spots to make", actorName: auth.email, actorEmail: auth.email,
        saveId: b?.saveId || randomUUID(), matchId: Number(id), matchName: b?.matchName ?? null,
        method: "PUT", path: `/admin/matches/${id}/players-needed-now`, body: { needed }, keys: [], label: (k) => k,
        changes: [{ key: "neededNow", field: "Spots to make now", before: before.neededNow, after: needed }],
        // What MatchDay stored, not only the step in force: with none in force the steps are where it landed.
        applied: (_b, after) => neededLanded(after, needed),
      },
      {
        readResource: read,
        write: () => apiWrite(env, "PUT", `/admin/matches/${id}/players-needed-now`, { needed }, actor),
        now: () => new Date().toISOString(),
      },
      supabaseLogStore(),
    );
    if (error) return errToResponse(error);
    const afterRaw = await read().catch(() => null);
    const after = pickPlayersNeeded(afterRaw);
    const answer = (result ?? {}) as Record<string, unknown>;
    return Response.json({
      ok: true, outcome, logRecorded: logged, sent: needed, stored: neededStored(afterRaw),
      added: typeof answer.added === "number" ? answer.added : null,
      removed: typeof answer.removed === "number" ? answer.removed : null,
      ...(after ? { present: true, ...after } : { present: false }),
    });
  } catch (e) {
    return errToResponse(e);
  }
}

function errToResponse(e: unknown): Response {
  if (e instanceof NotAuthorizedError) return Response.json({ error: e.message, outcome: "failed" }, { status: 403 });
  // AMBIGUOUS is its own fact: the write may have landed. It must never read as a clean failure.
  if (e instanceof AmbiguousWriteError) return Response.json({ error: e.message, ambiguous: true, outcome: "unknown" }, { status: 502 });
  if (e instanceof ProductionWriteBoltedError) return Response.json({ error: e.message, outcome: "failed" }, { status: 503 });
  if (e instanceof DeniedEndpointError) return Response.json({ error: e.message, outcome: "failed" }, { status: 403 });
  if (e instanceof DeniedFieldError) return Response.json({ error: e.message, outcome: "failed" }, { status: 400 });
  if (e instanceof StageHostGuardError) return Response.json({ error: e.message, outcome: "failed" }, { status: 500 });
  if (e instanceof WriteFailedError) {
    const said = matchdayMessage(e.bodySnippet);
    return Response.json({ error: said ?? e.message, matchdayMessage: said, outcome: "failed" }, { status: e.status >= 400 && e.status < 600 ? e.status : 400 });
  }
  if (e instanceof StageConfigError) return Response.json({ error: e.message, outcome: "failed" }, { status: 500 });
  return Response.json({ error: e instanceof Error ? e.message : String(e), outcome: "unknown" }, { status: 500 });
}
