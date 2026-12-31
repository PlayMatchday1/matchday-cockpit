// WHO IS ON A MATCH'S WAITLIST, for the match panel (Ryan, 2026-12-30). GET only: nothing here writes.
//
// ONE REQUEST TO MATCHDAY, FOR ONE MATCH, WHEN THE PANEL OPENS: GET /admin/matches/:id/holds, the staff holds view,
// cut to the people waiting by src/lib/waitlistModel.ts. The Gameday list never calls this.
//
// WHO MAY READ IT: whoever may read the roster, on the same two checks in the same order
// (authenticateMatchOpsRead, then assertMatchInScope on the id itself). A city manager gets their own city's
// matches and a 403 for any other. The backend refuses a city manager's own token the same way, but this route
// reads with the Clubhouse's API account, so the check here is the boundary.
//
// MEMBER OR DAILY is not in the holds view. It is read where the roster reads it, an ACTIVE row in
// mdapi_subscriptions, so a waitlist row and a roster row can never disagree about the same person. When that read
// fails the answer says so (membershipError) and the panel says "unknown", never Daily.
//
// A FAILED READ IS AN ERROR, NEVER AN EMPTY LIST. Any throw answers non-2xx and the panel says "Waitlist did not
// load". No retry here: the panel's Retry is the retry.
import { pathEnv, type PathEnv } from "@/lib/localMode";
import { authenticateMatchOpsRead, assertMatchInScope } from "@/lib/matchOpsAuth";
import { apiGet, NotAuthorizedError, StageConfigError, StageHostGuardError } from "@/lib/matchdayStageApi";
import { pickWaitlist, withMembers, type WaitlistView } from "@/lib/waitlistModel";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const isEnv = (x: string): x is PathEnv => pathEnv(x) !== null;

export async function GET(req: Request, ctx: { params: Promise<{ env: string; matchId: string }> }) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { env, matchId } = await ctx.params;
  {
    const scope = await assertMatchInScope(auth.supabase, auth.confinedCity, matchId, env);
    if (!scope.ok) return Response.json({ error: scope.error }, { status: scope.status });
  }
  if (!isEnv(env)) return Response.json({ error: `unknown environment ${JSON.stringify(env)}` }, { status: 400 });
  if (!/^\d+$/.test(matchId)) return Response.json({ error: "matchId must be numeric" }, { status: 400 });
  try {
    const picked = pickWaitlist(await apiGet<unknown>(env, `/admin/matches/${matchId}/holds`));
    const ids = [...new Set(picked.rows.map((r) => r.userId))];
    const memberIds = new Set<number>();
    let membershipError: string | null = null;
    // LOCAL MODE: the mirror holds production user ids, which the seed's ids collide with (see the roster route).
    if (env === "local") membershipError = "Membership is read from the production mirror; off in local mode.";
    else if (ids.length > 0) {
      const { data: subs, error } = await auth.supabase
        .from("mdapi_subscriptions").select("user_id").eq("status", "ACTIVE").in("user_id", ids);
      if (error) membershipError = error.message;
      else for (const r of subs ?? []) memberIds.add(Number(r.user_id));
    }
    const view: WaitlistView = { ...picked, rows: withMembers(picked.rows, memberIds), membershipError };
    return Response.json(view, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    const status = e instanceof NotAuthorizedError ? 403 : e instanceof StageConfigError || e instanceof StageHostGuardError ? 500 : 502;
    return Response.json({ error: e instanceof Error ? e.message.slice(0, 240) : String(e) }, { status });
  }
}
