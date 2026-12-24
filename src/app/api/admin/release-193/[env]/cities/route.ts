// THE 1.93 PAGE'S ROUTE: THE MASTER SWITCH (READ ONLY), KEEP TODAY'S PAYMENTS PER CITY, AND THE STAMP. ADMIN ONLY.
//
// 1.93 IS ON IN EVERY CITY AT ONCE (backend-193 de32d6c5, 2026-12-19): one switch, APP_WAITLISTS_193, an env
// var on the API (hold-rules.ts holdRulesSwitchOn). On: every new regular match in a city on the default Stripe
// account is created on the 1.93 rules. Off: none is, and the stamp is refused. The Clubhouse cannot change it.
// It is READ from GET /app-config features.waitlists193 (no auth, app-config.controller.ts; "True exactly when
// APP_WAITLISTS_193 is true") and shown as information only: nothing here is allowed or refused on it.
//
// THE PER-CITY 1.93 SWITCH IS GONE (Ryan, 2026-12-24). cities.hold_rules_enabled is "still accepted and saved,
// decides nothing" (create-city.dto.ts :72), so this route no longer reads or writes holdRulesEnabled: no toggle,
// no guard on the stamp, no condition on the offer after Keep today's payments.
//
// KEEP TODAY'S PAYMENTS (Ryan, 2026-12-19; backend-193 docs/1.93-fail-credit.md). The one per-city setting the
// backend still reads: cities.use_holds, default true. Off (useHolds false) means 1.93's features with today's
// money rules: charged at the join, credit if the match is cancelled short. The Clubhouse shows it as "Keep
// today's payments (no holds)", ON when useHolds is false. PUT /admin/cities/:id { useHolds }, admins only (the
// backend refuses a city manager's change with 403). The update is a Prisma partial update
// (cities.repository.ts :104), so a one-key body changes one column. The value is copied to each match when it
// is created, so flipping it moves no existing match. On an API without the key (production before 1.93) GET
// says so (holdsPresent false) and POST refuses before sending.
//
// THE STAMP (POST /admin/cities/:id/hold-rules/stamp?dryRun=true|false, admin-hold-rules.controller.ts):
// moves the city's future matches with no real player on them to the 1.93 rules and the city's payment mode. A
// dry run changes nothing and lists what would happen: stamped (moved onto 1.93), modeChanged (already on 1.93,
// moved to the city's payment mode), keptOnTodaysRules (a real player is on them), skippedWouldCancel (past
// their minimum deadline; never moved), fakeBookingsRemoved (fake players taken off the moved matches). The real
// run does it in one backend transaction. The backend refuses both (403 HOLD_RULES_ARE_OFF) while the master
// switch is off, and (403) for a city with its own Stripe account; its own sentence is passed on. The real run
// is logged, and judged by a second dry run: LANDED when none of the matches it named is still waiting to move.
//
// Writes never retry. Logged to change_log. Read back through GET /admin/cities/:id.
import { randomUUID } from "node:crypto";
import { authenticateAdmin } from "@/lib/adminAuth";
import { apiGet, apiWrite } from "@/lib/matchdayStageApi";
import { recordWrite, supabaseLogStore } from "@/lib/changeLog";
import { isEnv } from "@/lib/membershipRouteCommon";
import { errToResponse } from "@/lib/membershipRouteErrors";
import type { Change } from "@/lib/changeLogModel";
import { matchdayMessage } from "@/lib/matchdayMessage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

type City = Record<string, unknown>;
const HOLDS = "useHolds";
const DEFAULT_STRIPE_ACCOUNT_ID = 1;

type StampMatch = { id: number; name: string; startDateUtc: string };
type Stamp = { cityId: number; dryRun: boolean; stamped: StampMatch[]; keptOnTodaysRules: StampMatch[]; skippedWouldCancel?: StampMatch[]; fakeBookingsRemoved: number; useHolds: boolean; modeChanged?: StampMatch[] };
const pending = (s: Partial<Stamp> | null | undefined) => new Set([...(s?.stamped ?? []), ...(s?.modeChanged ?? [])].map((m) => Number(m.id)));

function cityRow(c: City) {
  return {
    id: Number(c.id),
    name: String(c.name ?? `City ${c.id}`),
    abbr: (c.abbr as string | undefined) ?? null,
    isActive: c.isActive !== false,
    /* Keep today's payments: present only on a backend with cities.use_holds; on when useHolds is false. */
    holdsPresent: HOLDS in c,
    keepPayments: c[HOLDS] === false,
    /** A city on a Stripe account other than the default cannot hold a card (BLIK, Warsaw); the backend keeps
     *  it on today's rules and refuses its stamp. The backend's own rule (hold-rules.ts cityCanUseHoldRules):
     *  no account set, or account 1 (stripe/constants/stripe-accounts.ts DEFAULT_STRIPE_ACCOUNT_ID), is the
     *  default. Staging's US cities carry 1, not null, so "any account set" wrongly locked every city. */
    ownStripe: c.stripeAccountId != null && Number(c.stripeAccountId) !== DEFAULT_STRIPE_ACCOUNT_ID,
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
    /* THE MASTER SWITCH, as the backend says it: true or false only when app-config carries the boolean. An API
     * without it (production before 1.93), or a failed read, is null with the reason, never a guessed "off". */
    let master: boolean | null = null, masterNote: string | null = null;
    try {
      const cfg = await apiGet<{ features?: Record<string, unknown> }>(env, "/app-config");
      const v = cfg?.features?.waitlists193;
      if (typeof v === "boolean") master = v;
      else masterNote = "This MatchDay API does not report a 1.93 switch yet.";
    } catch (e) {
      masterNote = `The 1.93 switch could not be read (${e instanceof Error ? e.message.slice(0, 120) : "unknown error"}).`;
    }
    return Response.json({ cities, backendHas193: cities.some((c) => c.holdsPresent), master, masterNote });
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
  return Response.json({ error: "unknown setting or action" }, { status: 400 });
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

/* A refused stamp answers in MatchDay's own words where it gave any ("1.93 is switched off (APP_WAITLISTS_193).
 * No match was moved."), with the same status and flags errToResponse gives. */
async function stampRefusal(e: unknown): Promise<Response> {
  const res = errToResponse(e);
  const snippet = typeof (e as { bodySnippet?: unknown })?.bodySnippet === "string" ? (e as { bodySnippet: string }).bodySnippet : null;
  const said = matchdayMessage(snippet);
  if (!said) return res;
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return Response.json({ ...j, error: said, matchdayMessage: said }, { status: res.status });
}

/* THE STAMP. A dry run is sent and answered as it is (it changes nothing, so it is not logged). The
 * real run is logged; its read-back is a second dry run. */
async function stamp(env: Env, cityId: number, dryRun: boolean, saveId: string | undefined, auth: Admin) {
  const base = `/admin/cities/${cityId}/hold-rules/stamp`;
  const dry = () => apiWrite<Stamp>(env, "POST", `${base}?dryRun=true`, {}, actorOf(auth), "admin");
  try {
    if (dryRun) return Response.json({ ok: true, dryRun: true, stamp: await dry() });
    const city = cityRow(await apiGet<City>(env, `/admin/cities/${cityId}`));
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
    if (error) return stampRefusal(error);
    const status = outcome === "landed" ? "LANDED" : outcome === "notapplied" ? "NOT APPLIED" : "UNKNOWN";
    return Response.json({ ok: true, dryRun: false, status, logRecorded: logged, stamp: real, stillWaiting: reads[1] ? [...pending(reads[1])] : null });
  } catch (e) { return stampRefusal(e); }
}
