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
// KEEP TODAY'S PAYMENTS (Ryan, 2026-12-19; backend-193 docs/1.93-fail-credit.md). A second switch per
// city: cities.use_holds, default true. Off (useHolds false) means 1.93's features with today's money
// rules: charged at the join, credit if the match is cancelled short. The Clubhouse shows it as "Keep
// today's payments (no holds)", ON when useHolds is false. PUT /admin/cities/:id { useHolds }, admins
// only (the backend refuses a city manager's change with 403). The value is copied to each match when
// it is created, so flipping it moves no existing match.
//
// THE STAMP (POST /admin/cities/:id/hold-rules/stamp?dryRun=true|false, admin-hold-rules.controller.ts):
// moves the city's future matches with no real player on them to the city's rules. A dry run changes
// nothing and lists what would happen: stamped (moved onto 1.93), modeChanged (already on 1.93, moved
// to the city's payment mode), keptOnTodaysRules, fakeBookingsRemoved (fake players taken off the
// moved matches). The real run does it in one backend transaction. Refused 403 while the city's 1.93
// switch is off. The real run is logged, and judged by a second dry run: LANDED when none of the
// matches it named is still waiting to move.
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
const HOLDS = "useHolds";

type StampMatch = { id: number; name: string; startDateUtc: string };
type Stamp = { cityId: number; dryRun: boolean; stamped: StampMatch[]; keptOnTodaysRules: StampMatch[]; fakeBookingsRemoved: number; useHolds: boolean; modeChanged?: StampMatch[] };
const pending = (s: Partial<Stamp> | null | undefined) => new Set([...(s?.stamped ?? []), ...(s?.modeChanged ?? [])].map((m) => Number(m.id)));

function cityRow(c: City) {
  return {
    id: Number(c.id),
    name: String(c.name ?? `City ${c.id}`),
    abbr: (c.abbr as string | undefined) ?? null,
    isActive: c.isActive !== false,
    /** Present only on the 1.93 backend. */
    present: KEY in c,
    on: c[KEY] === true,
    /* Keep today's payments: present only on a backend with cities.use_holds; on when useHolds is false. */
    holdsPresent: HOLDS in c,
    keepPayments: c[HOLDS] === false,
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
  const body = (await req.json().catch(() => null)) as { cityId?: number; on?: boolean; saveId?: string; setting?: string; action?: string; dryRun?: boolean } | null;
  const cityId = Number(body?.cityId);
  if (!Number.isInteger(cityId) || cityId <= 0) return Response.json({ error: "cityId required" }, { status: 400 });
  if (body?.action === "stamp") return stamp(env, cityId, body.dryRun !== false, body.saveId, auth);
  if (body?.setting === "keepPayments") return keepPayments(env, cityId, body.on, body.saveId, auth);
  if (body?.setting !== undefined || body?.action !== undefined) return Response.json({ error: "unknown setting or action" }, { status: 400 });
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

type Admin = { canEditMatches: boolean; email: string; appUserId: string };
type Env = Parameters<typeof apiGet>[0];
const actorOf = (auth: Admin) => ({ canEditMatches: auth.canEditMatches, isAdmin: true, email: auth.email, userId: auth.appUserId });

/* KEEP TODAY'S PAYMENTS, one city: on sends useHolds false, off sends useHolds true. */
async function keepPayments(env: Env, cityId: number, on: unknown, saveId: string | undefined, auth: Admin) {
  if (typeof on !== "boolean") return Response.json({ error: "on must be true or false" }, { status: 400 });
  const path = `/admin/cities/${cityId}`;
  try {
    const read = async (): Promise<City> => apiGet<City>(env, path);
    const before = await read();
    const row = cityRow(before);
    if (!row.holdsPresent) {
      return Response.json({ error: "This MatchDay API has no card-holds setting per city yet (the city carries no useHolds). Nothing was sent." }, { status: 409 });
    }
    if (row.keepPayments === on) return Response.json({ error: `${row.name} already ${on ? "keeps today's payments" : "uses card holds"}. Nothing was sent.` }, { status: 409 });
    const want = !on;
    const writeBody = { [HOLDS]: want };
    const changes: Change[] = [{ key: HOLDS, field: `${row.name}: keep today's payments (no holds)`, before: row.keepPayments ? "on" : "off", after: on ? "on" : "off" }];
    const { result, error, outcome, logged } = await recordWrite(
      {
        env, source: "Admin, 1.93 keep today's payments", actorName: auth.email, actorEmail: auth.email,
        saveId: saveId || randomUUID(), matchId: null, matchName: `${row.name} keep today's payments`,
        method: "PUT", path, body: writeBody, keys: [HOLDS], label: () => "Keep today's payments",
        applied: (_b, a) => (HOLDS in a ? a[HOLDS] === want : "unknown"), changes,
      },
      { readResource: () => read().catch(() => ({})), write: () => apiWrite(env, "PUT", path, writeBody, actorOf(auth), "admin"), now: () => new Date().toISOString() },
      supabaseLogStore(),
    );
    if (error) return errToResponse(error);
    const after = await read().catch(() => ({} as City));
    const status = outcome === "landed" ? "LANDED" : outcome === "notapplied" ? "NOT APPLIED" : "UNKNOWN";
    return Response.json({ ok: true, result: result ? true : null, outcome, status, logRecorded: logged, city: HOLDS in after ? cityRow(after) : null });
  } catch (e) { return errToResponse(e); }
}

/* THE STAMP. A dry run is sent and answered as it is (it changes nothing, so it is not logged). The
 * real run is logged; its read-back is a second dry run. */
async function stamp(env: Env, cityId: number, dryRun: boolean, saveId: string | undefined, auth: Admin) {
  const base = `/admin/cities/${cityId}/hold-rules/stamp`;
  const dry = () => apiWrite<Stamp>(env, "POST", `${base}?dryRun=true`, {}, actorOf(auth), "admin");
  try {
    if (dryRun) return Response.json({ ok: true, dryRun: true, stamp: await dry() });
    const city = cityRow(await apiGet<City>(env, `/admin/cities/${cityId}`));
    if (!city.on) return Response.json({ error: `${city.name}'s 1.93 switch is off, so the backend refuses to move its matches. Nothing was sent.` }, { status: 409 });
    let real: Stamp | null = null;
    const reads: Stamp[] = [];
    const { error, outcome, logged } = await recordWrite(
      {
        env, source: "Admin, 1.93 apply to existing matches", actorName: auth.email, actorEmail: auth.email,
        saveId: saveId || randomUUID(), matchId: null, matchName: `${city.name} existing matches`,
        method: "POST", path: `${base}?dryRun=false`, body: {}, keys: [], label: () => "Apply to existing matches",
        // LANDED when none of the matches the dry run before named is still waiting to move.
        applied: () => {
          const b = reads[0], a = reads[1];
          if (!b || !a) return "unknown";
          const left = pending(a);
          return [...pending(b)].every((id) => !left.has(id));
        },
        changes: [{ key: "stamp", field: `${city.name}: apply 1.93 rules and payment mode to existing empty matches`, before: "", after: "run" }],
      },
      {
        readResource: async () => { const r = await dry(); reads.push(r); return r as unknown as Record<string, unknown>; },
        write: async () => { real = await apiWrite<Stamp>(env, "POST", `${base}?dryRun=false`, {}, actorOf(auth), "admin"); return real; },
        now: () => new Date().toISOString(),
      },
      supabaseLogStore(),
    );
    if (error) return errToResponse(error);
    const status = outcome === "landed" ? "LANDED" : outcome === "notapplied" ? "NOT APPLIED" : "UNKNOWN";
    return Response.json({ ok: true, dryRun: false, status, logRecorded: logged, stamp: real, stillWaiting: reads[1] ? [...pending(reads[1])] : null });
  } catch (e) { return errToResponse(e); }
}
