// Staff app: WHO IS ON A MATCH'S WAITLIST, for the match sheet's Waitlist popup (Ryan, 2026-12-31; Figma 23797:62).
// GET only: nothing here writes.
//
// ASKED FOR ONLY WHEN THE TAG IS TAPPED. One request to MatchDay for the people (GET /admin/matches/:id/holds, the
// staff holds view the desktop panel reads), cut to the line by the desktop's own model (waitlistModel.pickWaitlist),
// in MatchDay's order. The sheet itself never calls this, and neither does the Gameday list.
//
// WHO MAY READ IT: whoever may read the roster in the app (the staff app read gate), and THE CITY CHECK READS THE
// LIVE MATCH, as the one-match route's does: a city manager gets their own city's matches and a 403 for any other,
// including a match made five minutes ago. The match and the holds are read together; when the city check fails
// the holds are dropped here and never serialised.
//
// A FAILED READ IS AN ERROR, NEVER AN EMPTY LIST. The review account gets the list with no phone numbers
// (reviewMasked).
import { authenticateApp, readRefusal } from "@/lib/appAuth";
import { isEnv } from "@/lib/appLive";
import { cityAllowed } from "@/lib/appModel";
import { sheetWaitlist } from "@/lib/appSheet";
import { CONFINED_CITY_ERROR } from "@/lib/cityConfinement";
import { apiGet, StageConfigError, StageHostGuardError } from "@/lib/matchdayStageApi";
import { reviewMasked } from "@/lib/reviewAccount";
import { pickWaitlist } from "@/lib/waitlistModel";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

type Row = Record<string, unknown>;

async function getRoute(req: Request, ctx: { params: Promise<{ env: string; id: string }> }) {
  const auth = await authenticateApp(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const refused = readRefusal(auth);
  if (refused) return Response.json({ error: refused.error }, { status: refused.status });
  const { env, id } = await ctx.params;
  if (!isEnv(env)) return Response.json({ error: `unknown environment ${JSON.stringify(env)}` }, { status: 400 });
  if (!/^\d+$/.test(id)) return Response.json({ error: "match id must be numeric" }, { status: 400 });
  try {
    const [match, holds] = await Promise.all([apiGet<Row>(env, `/admin/matches/${id}`), apiGet<unknown>(env, `/admin/matches/${id}/holds`)]);
    const city = ((match.field as Row | undefined)?.city as Row | undefined)?.name;
    if (!cityAllowed(auth, auth.scopeCityName, typeof city === "string" ? city : null)) {
      return Response.json({ error: CONFINED_CITY_ERROR }, { status: 403 });
    }
    const rows = sheetWaitlist(pickWaitlist(holds).rows);
    return Response.json({ matchId: Number(id), waiting: rows.length, rows, readAt: new Date().toISOString() }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (e instanceof StageHostGuardError || e instanceof StageConfigError) return Response.json({ error: e.message }, { status: 500 });
    return Response.json({ error: e instanceof Error ? e.message.slice(0, 240) : String(e) }, { status: 502 });
  }
}

export const GET = reviewMasked(getRoute);
