// THE 1.93 CITY SWITCH: WAITLISTS AND THE NEW CHARGING RULES, PER CITY. ADMIN ONLY.
//
// WHAT THE BACKEND HAS (backend-193, feature/1.93-waitlists; NOT on the production API yet):
//   cities.hold_rules_enabled boolean NOT NULL DEFAULT false   (docs/1.93-plan.md §3.1, §3.2)
//   PUT /admin/cities/:id { holdRulesEnabled }                  (admin-cities.controller.ts :120,
//       cities.service.ts update: admins only; refused 403 HOLD_RULES_NEED_DEFAULT_STRIPE_ACCOUNT for a
//       city with its own Stripe account, e.g. Warsaw). The update is a Prisma partial update
//       (cities.repository.ts :104), so a one-key body changes one column.
//
// WHAT IT DOES: a match CREATED in the city while the switch is on is stamped onto the 1.93 rules
// (matches.hold_rules). It does NOT move the city's existing matches: that is a separate admin call,
// POST /admin/cities/:id/hold-rules/stamp?dryRun=true (admin-hold-rules.controller.ts), which this
// route does not make. Turning a city off stops new stamping; matches already on 1.93 finish on it.
// There is also one global switch, APP_WAITLISTS_193 (GET app-config features.waitlists193, an env
// var on the API), which this route cannot see or change.
//
// ON TODAY'S API the cities carry no holdRulesEnabled key at all. GET says so (present: false) and
// POST refuses before sending, so the control is shown disabled rather than live-but-useless.
//
// Writes never retry. Logged to change_log. Read back through GET /admin/cities/:id.
import { randomUUID } from "node:crypto";
import { authenticateAdmin } from "@/lib/adminAuth";
import { apiGet, apiWrite } from "@/lib/matchdayStageApi";
import { recordWrite, supabaseLogStore } from "@/lib/changeLog";
import { isEnv } from "@/lib/membershipRouteCommon";
import { errToResponse } from "@/lib/membershipRouteErrors";
import type { Change } from "@/lib/changeLogModel";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

type City = Record<string, unknown>;
const KEY = "holdRulesEnabled";

function cityRow(c: City) {
  return {
    id: Number(c.id),
    name: String(c.name ?? `City ${c.id}`),
    abbr: (c.abbr as string | undefined) ?? null,
    isActive: c.isActive !== false,
    /** Present only on the 1.93 backend. */
    present: KEY in c,
    on: c[KEY] === true,
    /** A city with its own Stripe account cannot hold a card (BLIK); the backend refuses it. */
    ownStripe: c.stripeAccountId != null,
  };
}

/* is_admin, read fresh from app_users on every request; a city-confined account is refused before
 * the admin check (adminAuth.authenticateAdmin). */
async function adminOnly(req: Request) {
  const auth = await authenticateAdmin(req);
  if (!auth.ok) return { res: Response.json({ error: auth.error }, { status: auth.status }) };
  return { auth };
}

export async function GET(req: Request, ctx: { params: Promise<{ env: string }> }) {
  const { res } = await adminOnly(req);
  if (res) return res;
  const { env } = await ctx.params;
  if (!isEnv(env)) return Response.json({ error: `unknown environment ${JSON.stringify(env)}` }, { status: 400 });
  try {
    const raw = await apiGet<City[]>(env, "/admin/cities");
    const cities = (Array.isArray(raw) ? raw : []).map(cityRow).sort((a, b) => Number(b.isActive) - Number(a.isActive) || a.name.localeCompare(b.name));
    return Response.json({ cities, backendHasSwitch: cities.some((c) => c.present) });
  } catch (e) { return errToResponse(e); }
}

export async function POST(req: Request, ctx: { params: Promise<{ env: string }> }) {
  const { res, auth } = await adminOnly(req);
  if (res || !auth) return res!;
  const { env } = await ctx.params;
  if (!isEnv(env)) return Response.json({ error: `unknown environment ${JSON.stringify(env)}` }, { status: 400 });
  const body = (await req.json().catch(() => null)) as { cityId?: number; on?: boolean; saveId?: string } | null;
  const cityId = Number(body?.cityId);
  if (!Number.isInteger(cityId) || cityId <= 0) return Response.json({ error: "cityId required" }, { status: 400 });
  if (typeof body?.on !== "boolean") return Response.json({ error: "on must be true or false" }, { status: 400 });
  const on = body.on;
  const actor = { canEditMatches: auth.canEditMatches, isAdmin: true, email: auth.email, userId: auth.appUserId };
  const path = `/admin/cities/${cityId}`;

  try {
    const read = async (): Promise<City> => apiGet<City>(env, path);
    const before = await read();
    const row = cityRow(before);
    if (!row.present) {
      return Response.json({ error: "This MatchDay API has no 1.93 city switch yet (the city carries no holdRulesEnabled). Nothing was sent." }, { status: 409 });
    }
    if (row.on === on) return Response.json({ error: `${row.name} is already ${on ? "on" : "off"}. Nothing was sent.` }, { status: 409 });
    if (on && row.ownStripe) {
      return Response.json({ error: `${row.name} has its own Stripe account, and the backend refuses 1.93 for it (cards there cannot be held). Nothing was sent.` }, { status: 400 });
    }

    const writeBody = { [KEY]: on };
    const changes: Change[] = [{ key: KEY, field: `${row.name}: 1.93 waitlists and charging`, before: row.on ? "on" : "off", after: on ? "on" : "off" }];
    const { result, error, outcome, logged } = await recordWrite(
      {
        env, source: "Admin — 1.93 city switch", actorName: auth.email, actorEmail: auth.email,
        saveId: body?.saveId || randomUUID(), matchId: null, matchName: `${row.name} 1.93 switch`,
        method: "PUT", path, body: writeBody, keys: [KEY], label: () => "1.93 switch",
        applied: (_b, a) => (KEY in a ? a[KEY] === on : "unknown"), changes,
      },
      { readResource: () => read().catch(() => ({})), write: () => apiWrite(env, "PUT", path, writeBody, actor, "admin"), now: () => new Date().toISOString() },
      supabaseLogStore(),
    );
    if (error) return errToResponse(error);
    const after = await read().catch(() => ({} as City));
    const status = outcome === "landed" ? "LANDED" : outcome === "notapplied" ? "NOT APPLIED" : "UNKNOWN";
    return Response.json({ ok: true, result: result ? true : null, outcome, status, logRecorded: logged, city: KEY in after ? cityRow(after) : null });
  } catch (e) { return errToResponse(e); }
}
