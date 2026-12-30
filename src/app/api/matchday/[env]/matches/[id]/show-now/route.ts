// PUT /api/matchday/{env}/matches/{id}/show-now   body { on: boolean }
//
// WHAT PLAYERS SEE on a waiting match: the "Players see" switch in Gameday Ops, Adjust (the backend calls it
// SHOW NOW; Ryan, 2026-12-29; backend docs/1.93-show-now.md, 4b075a44, on production in 2cddbd75).
// A 1.93 match still waiting for its minimum is shown to players as a made match: GAME ON, "N spots left", its
// fake players counted. The rules underneath do not change. This route is the Clubhouse's side of:
//
//   PUT admin/matches/:id/show-now  { "on": true | false }
//     answers the body of GET admin/matches/:id/players-needed with added and removed. That reading now carries
//     showNow, showNowInForce, showNowAt, showNowBy, showNowRefused and realMoreToPlay.
//     Refused 403 { message, errorCode }: SHOW_NOW_NEEDS_193, SHOW_NOW_NOT_WITH_CARD_HOLDS, SHOW_NOW_NOT_WAITING,
//     or the cancelled-match error. Off is never refused.
//
// THERE IS NO GET HERE: the setting is read where "Spots to make now" is read (../players-needed).
//
// THE SAME GATE AS THE OTHER ADJUST WRITES: the editMatches capability, bounded by assertMatchInScope, so a city
// manager can use it on a match in their own city and nowhere else.
//
// ONE WRITE, NEVER RETRIED, through recordWrite into change_log. LANDED is the re-read's showNow being what was
// sent. An API that does not send showNow gets nothing sent to it, and neither does a match the reading says
// would be refused: the reason comes back as it was read.
import { randomUUID } from "node:crypto";
import { pathEnv, type PathEnv } from "@/lib/localMode";
import { authenticateCapability } from "@/lib/capabilityAuth";
import { assertMatchInScope } from "@/lib/matchOpsAuth";
import {
  apiGet, apiWrite, AmbiguousWriteError, WriteFailedError, DeniedFieldError, DeniedEndpointError,
  ProductionWriteBoltedError, StageHostGuardError, StageConfigError, NotAuthorizedError,
} from "@/lib/matchdayStageApi";
import { recordWrite, supabaseLogStore } from "@/lib/changeLog";
import { matchdayErrorCode, matchdayMessage } from "@/lib/matchdayMessage";
import { pickPlayersNeeded, seeRefusal, NO_SHOW_NOW_HERE } from "@/lib/playersNeeded";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const isEnv = (x: string): x is PathEnv => pathEnv(x) !== null;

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

  const b = (await req.json().catch(() => null)) as { on?: unknown; saveId?: string; source?: string; matchName?: string } | null;
  const on = b?.on;
  if (typeof on !== "boolean") return Response.json({ error: "on must be true or false. Nothing was sent.", outcome: "failed" }, { status: 400 });
  const actor = { canEditMatches: auth.canEditMatches, email: auth.email, userId: auth.appUserId };
  const read = () => apiGet<Record<string, unknown>>(env, `/admin/matches/${id}/players-needed`);

  try {
    const before = pickPlayersNeeded(await read());
    if (!before || before.showNow === null) {
      return Response.json({ error: `${NO_SHOW_NOW_HERE} Nothing was sent.`, outcome: "failed" }, { status: 409 });
    }
    // The backend's own reason, read a moment ago. Turning it OFF is never refused, so it is always sent.
    if (on && !before.showNowInForce && before.showNowRefused) {
      return Response.json({ error: seeRefusal(null, before.showNowRefused), refused: true, outcome: "failed", present: true, ...before }, { status: 409 });
    }
    const { result, error, outcome, logged } = await recordWrite(
      {
        env, source: b?.source || "Gameday Ops · players see", actorName: auth.email, actorEmail: auth.email,
        saveId: b?.saveId || randomUUID(), matchId: Number(id), matchName: b?.matchName ?? null,
        method: "PUT", path: `/admin/matches/${id}/show-now`, body: { on }, keys: [], label: (k) => k,
        changes: [{ key: "showNow", field: "Players see spots left", before: before.showNow, after: on }],
        applied: (_b, after) => pickPlayersNeeded(after)?.showNow === on,
      },
      {
        readResource: read,
        write: () => apiWrite(env, "PUT", `/admin/matches/${id}/show-now`, { on }, actor),
        now: () => new Date().toISOString(),
      },
      supabaseLogStore(),
    );
    if (error) return errToResponse(error);
    const after = pickPlayersNeeded(await read().catch(() => null));
    const answer = (result ?? {}) as Record<string, unknown>;
    return Response.json({
      ok: true, outcome, logRecorded: logged, sent: on,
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
    // A refusal is 403 { message, errorCode }: this screen's sentence for the three known codes, else MatchDay's own.
    const said = matchdayMessage(e.bodySnippet), code = matchdayErrorCode(e.bodySnippet);
    return Response.json({ error: seeRefusal(code, said) ?? e.message, matchdayMessage: said, errorCode: code, refused: said != null, outcome: "failed" }, { status: e.status >= 400 && e.status < 600 ? e.status : 400 });
  }
  if (e instanceof StageConfigError) return Response.json({ error: e.message, outcome: "failed" }, { status: 500 });
  return Response.json({ error: e instanceof Error ? e.message : String(e), outcome: "unknown" }, { status: 500 });
}
