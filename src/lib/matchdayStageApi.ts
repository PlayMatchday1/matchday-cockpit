import "server-only";

// MatchDay WRITE client. Two environments, an allowlist — NOT a switch.
//
// This is a SEPARATE module from the production READ client (matchdayApi.ts).
// Reads of production go through that one; every WRITE goes through here. Server-
// only: the `import "server-only"` makes an accidental client import a build
// error, and the credentials are non-public env vars Next.js never ships anyway.
//
// FOUR guarantees, in priority order:
//
//   1. HOST ALLOWLIST (assertAllowedHost). Two hosts, each keyed to a named
//      environment. Every call resolves the ACTUAL request URL and refuses
//      unless its PARSED host EXACTLY equals the host for the named environment.
//      Exact parsed-host match, never a substring: matchday-stage.herokuapp.com
//      .evil.com is rejected. It is an allowlist of two, not a flag that flips a
//      single constant between hosts.
//
//   2. EXPLICIT ENVIRONMENT, NO DEFAULT. Every read/write names its target
//      environment as its first argument ("staging" | "production"). There is no
//      default. `stageGet`/`stageWrite` are thin aliases that hard-say "staging"
//      and can never reach production. Code that does not say "production" cannot
//      reach production.
//
//   3. THE DENY-LIST applies to BOTH environments identically (assertNoDeniedFields
//      runs inside the shared preflight). A field dangerous on staging is
//      dangerous on production.
//
//   4. THE PRODUCTION BOLT. Production WRITES are refused outright:
//      PRODUCTION_WRITES_ENABLED is a single source constant, deliberately NOT
//      env-driven (a flag gets flipped by accident; a constant is a reviewed code
//      change). The plumbing exists — apiWrite("production", ...) resolves the
//      prod host, checks the deny-list — but the door is bolted until a later
//      phase flips this one constant. Production READS are allowed.
//
// WRITES DO NOT RETRY. This API has no Idempotency-Key, so a POST/PUT/PATCH/DELETE
// that lands server-side but returns 401/timeout must never be resent. Refresh the
// token BEFORE the call, fire exactly once; on an ambiguous outcome throw
// AmbiguousWriteError (MAY OR MAY NOT have landed). A clean 4xx is WriteFailedError
// (did not land).

export type MatchdayEnv = "staging" | "production";
// LOCAL MODE (src/lib/localMode.ts) adds a third target, reachable ONLY while the dev-only flag is
// on, and while it is on staging and production are refused. A separate type so MatchdayEnv, which
// fourteen files and every [env] route narrow on, is unchanged.
export type ClientEnv = MatchdayEnv | "local";
import { localModeOn, LOCAL_MDAPI_HOST, LOCAL_MDAPI_BASE_URL } from "./localMode";
// Every request below goes through the MatchDay gate (global slot, breaker for reads, timeout).
import { mdapiFetch, currentLane, envOfUrl, MdapiGateBusyError, MdapiGateClosedError, type MdapiLane, type MdapiResponse } from "./mdapiGate";

// THE ALLOWLIST. Two hosts, each bound to a named environment. Compared on the
// parsed URL host, exact-equality only.
const HOSTS: Record<MatchdayEnv, string> = {
  staging: "matchday-stage.herokuapp.com",
  production: "playmatchday.herokuapp.com",
};
export const MATCHDAY_HOSTS: Readonly<Record<MatchdayEnv, string>> = HOSTS;

// THE BOLT. Flip this ONE constant (in a reviewed change, next phase) to unbolt
// production writes. Not read from env — an env flag is exactly the kind of thing
// that gets flipped by accident in a dashboard.
const PRODUCTION_WRITES_ENABLED = true;

// Env var names per environment. Staging and production credentials are wholly
// separate; the two are never crossed and production vars are never repointed.
// EVERY name encodes its environment (STAGE / PROD) so staging code can never be
// pointed at production by a generic name six months from now. There is NO
// default base URL for either environment: an unset base throws with the missing
// variable named, loudly — a silent fallback is the same failure mode as the env
// flag STEP 1 deliberately refused. The PROD write credentials are on Vercel
// (encrypted, Production scope) as well as in .env.local: the deployed Clubhouse
// writes to production through this client.
const CRED_VARS: Record<MatchdayEnv, { base: string; email: string; password: string }> = {
  staging: { base: "MATCHDAY_STAGE_API_BASE_URL", email: "MATCHDAY_STAGE_API_EMAIL", password: "MATCHDAY_STAGE_API_PASSWORD" },
  production: { base: "MATCHDAY_PROD_BASE_URL", email: "MATCHDAY_PROD_API_EMAIL", password: "MATCHDAY_PROD_API_PASSWORD" },
};

export const MATCHDAY_CRED_VARS: Readonly<typeof CRED_VARS> = CRED_VARS;

const REFRESH_SKEW_MS = 120_000;
const WRITE_TIMEOUT_MS = 30_000;

export class StageConfigError extends Error {
  constructor(message: string) { super(message); this.name = "StageConfigError"; }
}
export class StageHostGuardError extends Error {
  constructor(message: string) { super(message); this.name = "StageHostGuardError"; }
}
export class StageAuthError extends Error {
  constructor(message: string) { super(message); this.name = "StageAuthError"; }
}
// A non-GET that was cleanly rejected before it could apply. Safe: did not land.
/* A rejected write keeps this much of MatchDay's body for the screens (bodySnippet); the error MESSAGE still
 * quotes 200. 200 cut MatchDay's FAKE_PLAYERS_AT_LIMIT sentence short of its closing brace, so it could not be
 * read as JSON (matchdayMessage.ts fakeLimitSentence). */
const REFUSAL_SNIPPET = 600;
export class WriteFailedError extends Error {
  status: number;
  bodySnippet: string;
  constructor(status: number, message: string, bodySnippet: string) {
    super(message); this.name = "WriteFailedError"; this.status = status; this.bodySnippet = bodySnippet;
  }
}
// A non-GET whose outcome is UNKNOWN — may or may not have landed. Never retried.
export class AmbiguousWriteError extends Error {
  status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message); this.name = "AmbiguousWriteError"; this.status = status;
  }
}
// A write body naming a field that must not be written blindly. Client-level, so
// EVERY screen and BOTH environments inherit it.
export class DeniedFieldError extends Error {
  constructor(message: string) { super(message); this.name = "DeniedFieldError"; }
}
// A production write attempt while the bolt is engaged. The plumbing worked; the
// door is bolted.
export class ProductionWriteBoltedError extends Error {
  constructor(message: string) { super(message); this.name = "ProductionWriteBoltedError"; }
}
// A call to an ENDPOINT that must never be fired blindly (side effects a field
// write does not have: notifies players, destroys a match, moves money).
export class DeniedEndpointError extends Error {
  constructor(message: string) { super(message); this.name = "DeniedEndpointError"; }
}
// The caller does not hold EDIT MATCHES (Phase 17). Thrown BEFORE the bolt and the
// host guard, before creds are loaded — a caller without write permission produces
// ZERO network calls. A route maps this to HTTP 403.
export class NotAuthorizedError extends Error {
  constructor(message: string) { super(message); this.name = "NotAuthorizedError"; }
}

// Who is performing a write, and whether they may. Derived server-side from the
// authenticated user's app_users row (can_edit_matches AND can_access_matchops) — never
// from client state. Reads (apiGet) need no actor; only writes do.
export type WriteActor = { canEditMatches: boolean; isAdmin?: boolean; canUseOffers?: boolean; canManagePlayers?: boolean; canManagePromos?: boolean; canEditCredits?: boolean; canEditMemberships?: boolean; canSendMessages?: boolean; email?: string; userId?: string;
  // Phase 25 — a CITY MANAGER's scope. A FOURTH authority, not a variant of EDIT MATCHES: it
  // permits exactly one field (managerId) on matches the route has already proven are in this
  // city. Set only by the city-manager route, from the DB row, never from client state.
  cityScope?: string | null };

// The EDIT MATCHES check. Independent of PRODUCTION_WRITES_ENABLED: this is a per-USER
// database grant; the bolt is a global deploy-time constant. Neither can satisfy the
// other. Never references or logs any credential.
/* SEND MESSAGES is the right behind a match chat's "New message" push (POST chats/matches/{id}/
 * notifications), the one MatchDay API write a chat post makes: whoever may post as MatchDay may
 * ask the players' phones to show it. The same can_send_messages box every send path checks. */
export function assertCanSendMessages(actor: WriteActor | undefined): void {
  if (!actor || actor.canSendMessages !== true) {
    throw new NotAuthorizedError(
      `Refusing write: the caller does not hold SEND MESSAGES. No request was sent to MatchDay. ` +
      `(actor: ${actor?.email ? JSON.stringify(actor.email) : "none"})`,
    );
  }
}
export function assertCanEditMatches(actor: WriteActor | undefined): void {
  if (!actor || actor.canEditMatches !== true) {
    throw new NotAuthorizedError(
      `Refusing write: the caller does not hold EDIT MATCHES. No request was sent to MatchDay. ` +
      `(actor: ${actor?.email ? JSON.stringify(actor.email) : "none"})`,
    );
  }
}
// The MANAGE PLAYERS check — a SEPARATE authority from EDIT MATCHES (banning someone
// from the platform is not the same power as moving them between teams). Independent of
// both EDIT MATCHES and the bolt: a per-USER database grant. Never logs a credential.
export function assertCanManagePlayers(actor: WriteActor | undefined): void {
  if (!actor || actor.canManagePlayers !== true) {
    throw new NotAuthorizedError(
      `Refusing write: the caller does not hold MANAGE PLAYERS. No request was sent to MatchDay. ` +
      `(actor: ${actor?.email ? JSON.stringify(actor.email) : "none"})`,
    );
  }
}
// The MANAGE PROMOS check — a THIRD independent authority (Phase 18b). Creating a promo code
// that discounts across the platform is not the same power as editing a match or banning a
// player. Independent of the other two and the bolt: a per-USER database grant. Never logs a
// credential.
export function assertCanManagePromos(actor: WriteActor | undefined): void {
  if (!actor || actor.canManagePromos !== true) {
    throw new NotAuthorizedError(
      `Refusing write: the caller does not hold MANAGE PROMOS. No request was sent to MatchDay. ` +
      `(actor: ${actor?.email ? JSON.stringify(actor.email) : "none"})`,
    );
  }
}
// The CITY-MANAGER check — a FOURTH independent authority (Phase 25). A city manager holds no
// EDIT MATCHES and must never inherit it: this permits reassigning the manager on a match in
// THEIR OWN city and nothing else. The route proves the match is in-city (assertCityScope) before
// calling; this is the unbypassable chokepoint that a route forgetting to do so still hits.
export function assertCityManagerScope(actor: WriteActor | undefined): void {
  const scope = typeof actor?.cityScope === "string" ? actor.cityScope.trim() : "";
  if (!scope) {
    throw new NotAuthorizedError(
      `Refusing write: the caller holds no city-manager scope. No request was sent to MatchDay. ` +
      `(actor: ${actor?.email ? JSON.stringify(actor.email) : "none"})`,
    );
  }
}
// The EDIT CREDITS check — a FIFTH independent authority (Phase 27), and the only one that moves
// MONEY. It is deliberately not implied by EDIT MATCHES, MANAGE PLAYERS or even MATCH OPS: nobody
// should gain the ability to put money into an account as a side effect of another grant. A
// per-USER database grant, read fresh on every request. Never logs a credential.
export function assertCanEditCredits(actor: WriteActor | undefined): void {
  if (!actor || actor.canEditCredits !== true) {
    throw new NotAuthorizedError(
      `Refusing write: the caller does not hold EDIT CREDITS. No request was sent to MatchDay. ` +
      `(actor: ${actor?.email ? JSON.stringify(actor.email) : "none"})`,
    );
  }
}
// THE ADMIN check, for the Match Manager admin pages (local mode only, for now). An is_admin
// Clubhouse user: those endpoints are ADMIN-only on the backend too. Independent of every other grant.
export function assertIsAdmin(actor: WriteActor | undefined): void {
  if (!actor || actor.isAdmin !== true) {
    throw new NotAuthorizedError(
      `Refusing write: the caller is not a Clubhouse admin. No request was sent to MatchDay. ` +
      `(actor: ${actor?.email ? JSON.stringify(actor.email) : "none"})`,
    );
  }
}
// The EDIT MEMBERSHIPS check (0195). A SIXTH authority and the SECOND that moves money, so it is
// shaped on EDIT CREDITS and not on EDIT MATCHES: pricing or ending a live subscription is not a
// Match Ops power and holding Match Ops must never imply it. Independent of every other grant.
export function assertCanEditMemberships(actor: WriteActor | undefined): void {
  if (!actor || actor.canEditMemberships !== true) {
    throw new NotAuthorizedError(
      `Refusing write: the caller does not hold EDIT MEMBERSHIPS. No request was sent to MatchDay. ` +
      `(actor: ${actor?.email ? JSON.stringify(actor.email) : "none"})`,
    );
  }
}
// Indirection so a mutation test can monkeypatch a guard to a no-op and prove the
// no-fetch test goes RED without it. TEST-ONLY — no route imports the setters.
let editGuard: (a: WriteActor | undefined) => void = assertCanEditMatches;
export function __setEditGuardForTest(fn: (a: WriteActor | undefined) => void): () => void {
  const prev = editGuard; editGuard = fn; return () => { editGuard = prev; };
}
let manageGuard: (a: WriteActor | undefined) => void = assertCanManagePlayers;
export function __setManageGuardForTest(fn: (a: WriteActor | undefined) => void): () => void {
  const prev = manageGuard; manageGuard = fn; return () => { manageGuard = prev; };
}
let cityGuard: (a: WriteActor | undefined) => void = assertCityManagerScope;
export function __setCityGuardForTest(fn: (a: WriteActor | undefined) => void): () => void {
  const prev = cityGuard; cityGuard = fn; return () => { cityGuard = prev; };
}
let promoGuard: (a: WriteActor | undefined) => void = assertCanManagePromos;
export function __setPromoGuardForTest(fn: (a: WriteActor | undefined) => void): () => void {
  const prev = promoGuard; promoGuard = fn; return () => { promoGuard = prev; };
}
let creditsGuard: (a: WriteActor | undefined) => void = assertCanEditCredits;
export function __setCreditsGuardForTest(fn: (a: WriteActor | undefined) => void): () => void {
  const prev = creditsGuard; creditsGuard = fn; return () => { creditsGuard = prev; };
}
let adminGuard: (a: WriteActor | undefined) => void = assertIsAdmin;
// MATCH OPS › OFFERS: set only by offersGate, from the same Match Ops check every Offers route passes.
function assertCanUseOffers(actor: WriteActor | undefined): void {
  if (!actor || actor.canUseOffers !== true) {
    throw new NotAuthorizedError(
      `Refusing write: the caller does not have Match Ops access for Offers. No request was sent to MatchDay. ` +
      `(actor: ${actor?.email ? JSON.stringify(actor.email) : "none"})`,
    );
  }
}
let membershipsGuard: (a: WriteActor | undefined) => void = assertCanEditMemberships;
export function __setMembershipsGuardForTest(fn: (a: WriteActor | undefined) => void): () => void {
  const prev = membershipsGuard; membershipsGuard = fn; return () => { membershipsGuard = prev; };
}
// A write actor for out-of-band CLI/proof scripts (run server-side by a developer who
// already holds the API credentials). Routes MUST NOT import this — the enumeration
// guard asserts they don't.
export const CLI_WRITE_ACTOR: WriteActor = { canEditMatches: true, canManagePlayers: true, canManagePromos: true, email: "cli-script" };

// The write-deny field list lives in a client-safe module (denyWriteFields) so the
// Change Log's deny-key guard shares the exact same set. Applies to BOTH environments.
export { DENY_WRITE_FIELDS } from "./denyWriteFields";
import { DENY_WRITE_FIELDS } from "./denyWriteFields";

// Endpoints no screen may fire blindly. These have side effects a field write does NOT: delete
// DESTROYS the match; refund-and-cancel MOVES MONEY. Matched on the PARSED path SHAPE (method + exact
// segment list, {id} = one wildcard segment), never a substring — so a trailing slash or ?query does
// not let a denied path slip through, and a near-miss segment is not caught. Applies to BOTH envs.
//
// Match CANCEL (PATCH /admin/matches/{id}/cancel) WAS on this list and was REMOVED in Phase 23 Step 2
// Part C. It is now reachable ONLY through the dedicated cancel route, which requires the match NAME
// typed at confirm time and reads the live credit count/amount before firing. A read-only audit of
// the Retool prod export proved Retool cancels with this SINGLE PATCH and no separate credit/notify
// call (there is no credit/notify endpoint or non-MatchDay host anywhere in the export) — the credit
// and the SMS are server-side effects of /cancel. Calling it alone therefore reproduces Retool exactly.
//
// ══ DELETE /admin/matches/{id} IS STILL ON THIS LIST, AND STAYS ON IT ═══════════════════════════
// It is reachable by ONE call site, which passes unlock: "delete-match" by name. Everything else in
// the codebase is refused exactly as before.
//
// WHY NOT REMOVE THE LINE, THE WAY CANCEL WAS. Match cancel was taken off this list OUTRIGHT in
// Phase 23 Step 2 Part C and its protection moved into a dedicated route. Delete is deliberately
// NOT being treated the same way: A CANCEL LEAVES A RECORD AND A DELETE LEAVES NOTHING. A wrong
// cancel is visible on every screen that counts cancellations and can be reasoned about afterwards;
// a wrong delete leaves no row to find, upstream or here.
//
// AND THE THREAT MODEL IS NOT THE FEATURE. This guard matches on (method, path shape) and cannot
// see its caller, so it was never protecting against a considered delete route. It protects against
// the paths that are NOT that route: a mis-templated URL that lands an id in the wrong segment, a
// future caller copying the neighbouring DELETE /admin/matches/user-matches/{id} (one segment away
// and legitimately allowed), a screen shipping a destructive control without review. Removing the
// line would make apiWrite(env, "DELETE", "/admin/matches/" + id) succeed from anywhere, forever.
// A named unlock keeps the default refusal and makes the exceptions countable: see
// scripts/write-routes-logged-test.ts, which asserts there is exactly one.
const DENY_WRITE_ENDPOINTS: { method: string; segs: (string | null)[]; why: string; unlock?: string }[] = [
  { method: "DELETE", segs: ["admin", "matches", null], why: "permanently destroys the match", unlock: "delete-match" },
  { method: "PATCH", segs: ["admin", "matches", null, "players", null, "refund-and-cancel"], why: "refunds money and cancels the player (moves money)" },
];
// Parse a URL to its clean path segments: drop the query, ignore a trailing slash,
// split on "/", drop empties. Returns null if unparseable (host guard handles that).
function pathSegments(url: string): string[] | null {
  let pathname: string;
  try { pathname = new URL(url).pathname; } catch { return null; }
  return pathname.replace(/\/+$/, "").split("/").filter(Boolean);
}
/** The name a caller must pass to reach a denied endpoint. One string, one call site. */
export type WriteUnlock = "delete-match";

// Throws BEFORE any network call if (method, path) matches a denied endpoint.
//
// AN UNLOCK IS PER CALL AND BY NAME. It is not a mode, not a flag on the client and not something a
// route can set once and forget: the caller names the exact shape it means to reach, at the call,
// and any other denied shape is still refused even with an unlock in hand.
export function assertAllowedEndpoint(method: string, url: string, unlock?: WriteUnlock): void {
  const segs = pathSegments(url);
  if (!segs) return;
  const m = method.toUpperCase();
  for (const d of DENY_WRITE_ENDPOINTS) {
    if (d.method !== m) continue;
    if (segs.length !== d.segs.length) continue;
    if (!d.segs.every((want, i) => want === null || want === segs[i])) continue;
    if (d.unlock && unlock === d.unlock) return; // named, deliberate, and counted by a test
    const shape = "/" + d.segs.map((s) => s === null ? "{id}" : s).join("/");
    throw new DeniedEndpointError(
      `Refusing ${m} ${shape}: this endpoint ${d.why}. It is on the write client's ` +
      `endpoint deny-list and needs a deliberate decision, not a bug fix — a field ` +
      `write never reaches it.`,
    );
  }
}

// Throws BEFORE any network call if a write body names a denied field.
export function assertNoDeniedFields(body: unknown): void {
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  for (const k of Object.keys(body as Record<string, unknown>)) {
    if (DENY_WRITE_FIELDS.has(k)) {
      throw new DeniedFieldError(
        `Refusing to write "${k}": it is on the write client's deny-list and needs a deliberate ` +
        `design decision, not a bug fix. (Denied set: ${[...DENY_WRITE_FIELDS].join(", ")}.)`,
      );
    }
  }
}

type Creds = { email: string; password: string; baseUrl: string };
function getCreds(env: ClientEnv): Creds {
  // Local mode: the ONLY target is the local backend, and its base is a constant, not an env var.
  // Checked before any credential is read, so staging/production produce zero network calls.
  if (localModeOn()) {
    if (env !== "local") throw new StageHostGuardError(localRefusal(env));
    const email = process.env.MATCHDAY_LOCAL_API_EMAIL;
    const password = process.env.MATCHDAY_LOCAL_API_PASSWORD;
    if (!email) throw new StageConfigError("Missing MATCHDAY_LOCAL_API_EMAIL");
    if (!password) throw new StageConfigError("Missing MATCHDAY_LOCAL_API_PASSWORD");
    return { email, password, baseUrl: LOCAL_MDAPI_BASE_URL };
  }
  if (env === "local") throw new StageConfigError(`Unknown environment "local": local mode is off`);
  const vars = CRED_VARS[env];
  if (!vars) throw new StageConfigError(`Unknown environment ${JSON.stringify(env)}`);
  const baseUrl = process.env[vars.base]; // NO default — an unset base must throw, not fall back
  const email = process.env[vars.email];
  const password = process.env[vars.password];
  if (!baseUrl) throw new StageConfigError(`Missing ${vars.base}`);
  if (!email) throw new StageConfigError(`Missing ${vars.email}`);
  if (!password) throw new StageConfigError(`Missing ${vars.password}`);
  return { email, password, baseUrl };
}

// THE GUARD. Resolves the real host of the URL about to be fetched and refuses
// anything that is not the allowlisted host for the NAMED environment. Exact
// parsed-host equality — a spoof host that merely CONTAINS the real one is
// rejected. An unknown/unlabelled environment is refused.
function localRefusal(env: string): string {
  return `Refusing environment ${JSON.stringify(env)}: local mode is on (MATCHDAY_LOCAL_API=1 under next dev), ` +
    `so only the local backend at ${LOCAL_MDAPI_HOST} is reachable. Staging and production are refused.`;
}
// The host for a named environment, or undefined when it may not be reached at all. Local mode
// swaps the whole allowlist for one entry; off, it is the two-host allowlist exactly as before.
function expectedHost(env: ClientEnv): string | undefined {
  if (localModeOn()) return env === "local" ? LOCAL_MDAPI_HOST : undefined;
  return env === "local" ? undefined : HOSTS[env];
}
export function assertAllowedHost(env: ClientEnv, url: string): void {
  if (localModeOn() && env !== "local") throw new StageHostGuardError(localRefusal(env));
  const expected = expectedHost(env);
  if (!expected) throw new StageHostGuardError(`Refusing: unknown environment ${JSON.stringify(env)} — no host is allowlisted for it.`);
  let host: string;
  try { host = new URL(url).host; } catch { throw new StageHostGuardError(`Refusing: un-parseable URL ${JSON.stringify(url)}`); }
  if (host !== expected) {
    const otherEnv = (Object.keys(HOSTS) as MatchdayEnv[]).find((e) => HOSTS[e] === host);
    const note = otherEnv ? ` (that host is the ${otherEnv} host)` : "";
    throw new StageHostGuardError(
      `Refusing to reach host ${JSON.stringify(host)} as environment ${JSON.stringify(env)}${note}. ` +
      `Only ${expected} is allowlisted for ${env}; comparison is exact parsed-host, no substrings.`,
    );
  }
}
// Back-compat: staging-only host guard used by existing scripts.
export function assertStagingHost(url: string): void { assertAllowedHost("staging", url); }

// The exact write preflight apiWrite runs, exported so it can be asserted offline.
// Order: host allowlist -> field deny-list (both envs) -> endpoint deny-list (both
// envs) -> production bolt. All before any network call.
export function preflightWrite(env: ClientEnv, method: string, url: string, body: unknown, unlock?: WriteUnlock): void {
  assertAllowedHost(env, url);
  assertNoDeniedFields(body);
  assertAllowedEndpoint(method, url, unlock);
  if (env === "production" && !PRODUCTION_WRITES_ENABLED) {
    throw new ProductionWriteBoltedError(
      `Refusing PRODUCTION write to ${url}: production writes are bolted (PRODUCTION_WRITES_ENABLED=false). ` +
      `The host allowlist and deny-list passed — only the bolt stands. A later phase flips one constant to unbolt.`,
    );
  }
}

function buildUrl(baseUrl: string, path: string, query?: Record<string, string | number | boolean>): string {
  const url = new URL(path, baseUrl);
  if (query) for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
  return url.toString();
}

// Read `exp` (seconds since epoch) from a JWT WITHOUT verifying the signature.
function jwtExpMs(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const json = JSON.parse(Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    return typeof json.exp === "number" ? json.exp * 1000 : null;
  } catch { return null; }
}

// One token cache per environment — staging and production never share a token.
const cached: Partial<Record<ClientEnv, { token: string; expMs: number }>> = {};

async function signIn(env: ClientEnv, lane?: MdapiLane): Promise<{ token: string; expMs: number }> {
  const { email, password, baseUrl } = getCreds(env);
  const url = buildUrl(baseUrl, "/auth/signin");
  assertAllowedHost(env, url); // a misconfigured base can't even authenticate off-host
  let res: MdapiResponse;
  try {
    // A sign-in changes nothing, so it takes the lane of the read or write it is for, not "write".
    res = await mdapiFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    }, { lane: lane ?? currentLane() });
  } catch (e) {
    throw new StageAuthError(`${env} sign-in network error: ${e instanceof Error ? e.message : String(e)}`);
  }
  const text = res.text;
  if (!res.ok) throw new StageAuthError(`${env} sign-in failed: HTTP ${res.status}. Body: ${JSON.stringify(text.slice(0, 200))}`);
  let json: Record<string, unknown>;
  try { json = JSON.parse(text); } catch { throw new StageAuthError(`${env} sign-in returned non-JSON: ${JSON.stringify(text.slice(0, 200))}`); }
  const token = (typeof json.accessToken === "string" && json.accessToken) ||
    (typeof json.access_token === "string" && json.access_token) || null;
  if (!token) throw new StageAuthError(`${env} sign-in returned no accessToken. Keys: ${Object.keys(json).join(", ")}`);
  const expMs = jwtExpMs(token) ?? 0;
  return { token, expMs };
}

async function freshToken(env: ClientEnv, lane?: MdapiLane): Promise<string> {
  const c = cached[env];
  if (c && c.expMs - Date.now() > REFRESH_SKEW_MS) return c.token;
  const t = await signIn(env, lane);
  cached[env] = t;
  return t.token;
}

// Prove the credential + report exp / minutes-to-expiry. Defaults to staging for
// existing callers; pass an env to probe production.
export async function stageSignInProbe(env: MatchdayEnv = "staging"): Promise<{ token: string; expMs: number | null; minutesToExpiry: number | null }> {
  const t = await signIn(env);
  cached[env] = t;
  const expMs = t.expMs || null;
  return { token: t.token, expMs, minutesToExpiry: expMs ? (expMs - Date.now()) / 60000 : null };
}

// READS — env-explicit GET. Reads are safe; production reads are allowed.
// `base`: the caller's own base URL for this request (Offers reads OFFERS_API_BASE_URL). It can't widen
// anything: the host guard below runs on the URL it produces.
export async function apiGet<T = unknown>(env: ClientEnv, path: string, query?: Record<string, string | number | boolean>, base?: string): Promise<T> {
  const { baseUrl } = getCreds(env);
  const url = buildUrl(base ?? baseUrl, path, query);
  assertAllowedHost(env, url);
  const token = await freshToken(env);
  // The gate's lane timeout applies (staff 15 s, bulk 30 s); the 30 s write timeout is for writes.
  const res = await mdapiFetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const text = res.text;
  if (!res.ok) throw new WriteFailedError(res.status, `GET ${url}: HTTP ${res.status}. Body: ${JSON.stringify(text.slice(0, 200))}`, text.slice(0, 200));
  return JSON.parse(text) as T;
}

// THE API'S OWN DESCRIPTION — GET {origin}/api-docs-json, the public Swagger document the API serves
// (backend apps/api/src/main.ts SwaggerModule.setup('/api-docs')). No token: it is public. Read only
// for lists the API defines in code and offers no endpoint for, such as the match categories
// (src/lib/matchCategories.ts). Same environment rules as apiGet: the creds lookup throws for an
// environment with no base URL, and the host guard runs on the URL it produces.
export async function apiDocsJson(env: ClientEnv): Promise<unknown> {
  const { baseUrl } = getCreds(env);
  const url = new URL(baseUrl).origin + "/api-docs-json";
  assertAllowedHost(env, url);
  const res = await mdapiFetch(url, {});
  if (!res.ok) throw new WriteFailedError(res.status, `GET ${url}: HTTP ${res.status}`, res.text.slice(0, 200));
  return JSON.parse(res.text) as unknown;
}

// WRITES — env-explicit, single-shot, host-allowlisted, deny-listed, prod-bolted.
// `actingStaffEmail`: X-Acting-Staff-Email (src/lib/staffIdentity.ts), the signed-in person behind the
// shared service account. Only the Offers proxy (offersApiWrite) passes it.
export async function apiWrite<T = unknown>(env: ClientEnv, method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown, actor?: WriteActor, requires: "edit" | "manage" | "promos" | "city" | "credits" | "memberships" | "admin" | "offers" | "chats" = "edit", unlock?: WriteUnlock, actingStaffEmail?: string, base?: string): Promise<T> {
  // STEP 2 in the write pipeline (authenticated is step 1, in the route): does the caller
  // hold the required authority — EDIT MATCHES for match/roster writes, MANAGE PLAYERS for
  // ban writes, MANAGE PROMOS for promo writes? These are INDEPENDENT grants; each path names
  // its own so holding one never implies another. This runs BEFORE the bolt and host guard,
  // before creds load — a caller without it produces ZERO network calls. Low-level,
  // unbypassable chokepoint; a route that forgets its own early check is still stopped here.
  (requires === "promos" ? promoGuard : requires === "manage" ? manageGuard : requires === "city" ? cityGuard
    : requires === "credits" ? creditsGuard : requires === "memberships" ? membershipsGuard
    : requires === "admin" ? adminGuard : requires === "offers" ? assertCanUseOffers : requires === "chats" ? assertCanSendMessages : editGuard)(actor);
  // The bolt fires next, before creds are even loaded — production is refused
  // regardless of whether prod credentials happen to be configured. Nothing about
  // a production write can proceed while the bolt is engaged.
  if (env === "production" && !PRODUCTION_WRITES_ENABLED) {
    throw new ProductionWriteBoltedError(
      `Refusing PRODUCTION write ${method} ${path}: production writes are bolted (PRODUCTION_WRITES_ENABLED=false). ` +
      `A later phase flips one constant to unbolt.`,
    );
  }
  const { baseUrl } = getCreds(env);
  const url = buildUrl(base ?? baseUrl, path);
  /* THE UNLOCK TRAVELS NO FURTHER THAN THIS CALL. It is the last argument, named by the one route
   * that needs it, and it reaches nothing but the endpoint deny check: the host guard, the field
   * deny-list, the authority guard and the production bolt are all untouched by it. */
  preflightWrite(env, method, url, body, unlock); // host -> field deny -> endpoint deny -> (prod bolt, already checked), all pre-network
  const token = await freshToken(env, "write");

  let res: MdapiResponse;
  try {
    res = await mdapiFetch(url, {
      method,
      // Only declare a JSON content-type when there IS a body — the API rejects an
      // empty body sent with Content-Type: application/json (400). Bodyless writes
      // (DELETE a player, PATCH .../absent, PATCH .../fake-player) need no header.
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(actingStaffEmail ? { "X-Acting-Staff-Email": actingStaffEmail } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    });
  } catch (e) {
    // The gate refused before sending (the write lane stayed full): nothing reached the API.
    if (e instanceof MdapiGateBusyError || e instanceof MdapiGateClosedError) {
      throw new WriteFailedError(0, `${method} ${url}: NOT SENT — ${e.message}. The write did not land.`, "");
    }
    throw new AmbiguousWriteError(
      `${method} ${url}: network error/timeout — the write MAY OR MAY NOT have landed. ` +
      `Do NOT resend; verify by hand. (${e instanceof Error ? e.message : String(e)})`,
    );
  }

  const text = res.text;
  if (res.ok) {
    try { return (text ? JSON.parse(text) : (undefined as T)); }
    catch { return text as unknown as T; }
  }
  if (res.status === 401 || res.status >= 500) {
    throw new AmbiguousWriteError(
      `${method} ${url}: HTTP ${res.status} — the server received this write and it MAY OR MAY NOT have landed. ` +
      `Do NOT resend; verify by hand. Body: ${JSON.stringify(text.slice(0, 200))}`,
      res.status,
    );
  }
  throw new WriteFailedError(res.status, `${method} ${url}: HTTP ${res.status} — rejected, write did not land. Body: ${JSON.stringify(text.slice(0, 200))}`, text.slice(0, REFUSAL_SNIPPET));
}

/* A TELNYX WEBHOOK SENT ON AS IT ARRIVED (src/lib/telnyxForward.ts, its only caller). Not apiWrite: the backend
 * checks Telnyx's signature, not our sign-in, and the body must stay the exact text that was signed. Through the
 * gate like every other request, on the write lane, which no breaker watches: a failed forward can never pause
 * staff reads. One attempt; the caller's signal is the time limit. Returns the HTTP status. */
export async function postSignedTelnyxWebhook(url: string, raw: string, signed: { signature: string; timestamp: string }, signal: AbortSignal): Promise<number> {
  const env = envOfUrl(url);
  if (env === "other" || (env === "local" && process.env.VERCEL)) throw new StageHostGuardError("Refusing to send a Telnyx webhook to a host that is not a MatchDay backend.");
  const res = await mdapiFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "telnyx-signature-ed25519": signed.signature, "telnyx-timestamp": signed.timestamp },
    body: raw,
    cache: "no-store",
    redirect: "manual", // never follow a redirect with a player's text in the body
    signal,
  });
  return res.status;
}

// STAGING ALIASES — hard-say "staging"; cannot reach production. Existing callers
// (the stage route + scripts) use these unchanged.
export function stageGet<T = unknown>(path: string, query?: Record<string, string | number | boolean>): Promise<T> {
  return apiGet<T>("staging", path, query);
}
export function stageWrite<T = unknown>(method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown, actor?: WriteActor): Promise<T> {
  return apiWrite<T>("staging", method, path, body, actor);
}

export const STAGE = { STAGING_HOST: HOSTS.staging, PROD_HOST: HOSTS.production, REFRESH_SKEW_MS, HOSTS, PRODUCTION_WRITES_ENABLED };
