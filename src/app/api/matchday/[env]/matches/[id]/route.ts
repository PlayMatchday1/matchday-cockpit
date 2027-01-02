// Env-EXPLICIT MatchDay match editor data + partial write. The environment is in
// the PATH (/api/matchday/staging/... or /api/matchday/production/...) and passed
// to the guarded client per call — no default, no ambient switch. The drawer uses
// the production variant; the guarded client's host allowlist, deny-lists and
// production bolt still apply. Production PUT is a proven PARTIAL update (Phase 9),
// so the client sends only the changed keys.

import { pathEnv, type PathEnv } from "@/lib/localMode";
import { randomUUID } from "node:crypto";
import { authenticateCapability } from "@/lib/capabilityAuth";
import { cityNameFor } from "@/lib/cityScope";
import { fieldCityInScope } from "@/lib/fieldScope";
import { authenticateMatchOpsRead, assertMatchInScope } from "@/lib/matchOpsAuth"; // GET is a Match Ops READ (Part D round 2); PUT stays admin + EDIT MATCHES
import { apiGet, apiWrite, AmbiguousWriteError, WriteFailedError, StageHostGuardError, StageConfigError, DeniedFieldError, DeniedEndpointError, ProductionWriteBoltedError, NotAuthorizedError, type MatchdayEnv } from "@/lib/matchdayStageApi";
import { EDITABLE_KEYS, FIRST_MATCH_FREE_KEY, hasFirstMatchFree } from "@/lib/matchEditModel";
import { MATCH_193_KEYS, check193Writes } from "@/lib/match193Fields";
import { DISCOUNTED_PRICE_KEY, NORMAL_PRICE_KEY, checkDiscountWrites, discountBefore, discountReadKeys, hasDiscountSupport, priceMovedRefusal, pricePairFrom } from "@/lib/matchDiscount";
import { discountRecorded } from "@/lib/matchDiscountServer";
import { trimNameIn } from "@/lib/matchName";
import { matchdayMessage, matchdayErrorCode } from "@/lib/matchdayMessage";
import { realOccupancyFromRoster, rosterRowCounts, type RosterRow } from "@/lib/gamedayModel";
import { recordWrite, supabaseLogStore } from "@/lib/changeLog";
import { appliedOnServer, changesFromBody } from "@/lib/changeLogModel";
// The refusal wording lives with the rule (matchEditAccess.ts) so the panel and this route cannot
// say different things about the same denial. The GATE below is unchanged.
import { NO_EDIT_MATCHES } from "@/lib/matchEditAccess";
import { refreshMatchMirror, tombstoneMatchMirror } from "@/lib/mirrorWriteThrough";
import { rosterOptions } from "@/lib/managerAssign";
import { ladderClampPatch } from "@/lib/fakeLadder";
import { minClampPatch } from "@/lib/rosterEditModel";
import { timezoneFor } from "@/lib/cityTimezones";
import { normalizeCityName } from "@/lib/cityNormalization";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120; // was 30: see fixed-ladder/[id]/route.ts — a 504 between a landed write and its change_log row

const EDITABLE = new Set<string>(EDITABLE_KEYS);
const DATE_PAIR = new Set<string>(["startDate", "endDate"]);
const WRITE_ONLY = new Set<string>(["teamNumbers"]); // accepted on write, absent from GET
// The discounted price's two body keys (matchDiscount.ts): refused below on an API without discounts.
const WRITABLE = new Set<string>([...EDITABLE, ...DATE_PAIR, ...WRITE_ONLY, FIRST_MATCH_FREE_KEY, ...MATCH_193_KEYS, DISCOUNTED_PRICE_KEY, NORMAL_PRICE_KEY]);
const READONLY = ["id", "startDate", "endDate", "isCancelled", "teams"];

// "local" only while local mode is on (src/lib/localMode.ts pathEnv); staging/production unchanged.
const isEnv = (x: string): x is PathEnv => pathEnv(x) !== null;

function pickMatch(m: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const k of EDITABLE) out[k] = m[k] ?? null;
  for (const k of READONLY) out[k] = m[k] ?? null;
  // PRESENT OR ABSENT, NEVER null. Production has no such column yet; an absent key is how the
  // panel knows to hide the control. Defaulting it to null like the keys above would erase that.
  if (hasFirstMatchFree(m)) out[FIRST_MATCH_FREE_KEY] = m[FIRST_MATCH_FREE_KEY];
  const field = (m.field ?? {}) as Record<string, unknown>;
  const city = (field.city ?? {}) as Record<string, unknown>;
  out.fieldTitle = (field.title as string | undefined)?.trim() ?? null;
  out.cityName = (city.name as string | undefined) ?? null;
  out.cityId = (city.id as number | undefined) ?? null;
  out.manager = m.manager ?? null;
  out.secondManager = m.secondManager ?? null;
  // Authoritative occupancy — the API's own count of who is IN the match (real + fake),
  // the same number gameday/the drawer use. NOT players.length (which includes cancelled
  // user-match rows and reads as over-capacity). Editor headlines this against the cap.
  out.occupancy = (m._count as Record<string, unknown> | undefined)?.players ?? null;
  /* 1.93, PRESENT OR ABSENT, NEVER null — the same rule as the free first match key above. The
   * production API sends none of these yet; an absent key is how the editor says "not on this
   * backend" rather than showing an empty holds list that reads as "nobody is holding a spot".
   * Read-only: none is in EDITABLE, so the PUT refuses them. (src/lib/release193.ts) */
  for (const k of RELEASE_193_KEYS) if (k in m) out[k] = m[k];
  /* The two 1.93 settings staff edit, Not a tournament and the field number, by the same rule:
   * present only when this API sends them (match193Fields.ts). isTournament is read-only. */
  for (const k of [...MATCH_193_KEYS, "isTournament"]) if (k in m) out[k] = m[k];
  /* MATCH NOTES, READ ONLY HERE (Ryan, 2026-12-24): ownNotes is the match's own list and `notes` is what the app
   * shows (the field's notes, then the match's). Passed through only when the API sends them, so both copy paths
   * can carry the source's ownNotes. Not writable on this route: WRITABLE does not name them. */
  for (const k of ["ownNotes", "notes"]) if (Array.isArray(m[k])) out[k] = m[k];
  /* THE DISCOUNTED PRICE, PRESENT OR ABSENT (matchDiscount.ts): normalPrice is passed on only when this API
   * sends it, as a number (a discount is on, registrationPrice is the discounted price) or null. Absent is
   * how both editors know to show no discount box and how a copy knows there is nothing to undo. */
  if (hasDiscountSupport(m)) out[NORMAL_PRICE_KEY] = m[NORMAL_PRICE_KEY];
  // The match's own zone, for the hold times (true UTC instants). Null for a city not in the table.
  out.cityTz = timezoneFor(normalizeCityName(String(city.name ?? ""))) ?? null;
  return out;
}

// tournamentSpots is not passed on: the backend still stores it but no longer reads it (facts doc, 2026-12-24).
const RELEASE_193_KEYS = ["holdRules", "holdState", "holds", "tournamentCheck"] as const;

type Sb = { from: (t: string) => { select: (c: string) => { in: (k: string, v: number[]) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }> } } };
async function holdNamesFor(sb: unknown, holds: { userId: number }[], roster: Record<string, unknown>[]): Promise<Record<number, string>> {
  const names: Record<number, string> = {};
  const nameOf = (u: Record<string, unknown> | undefined) => [u?.firstName, u?.lastName].filter(Boolean).join(" ").trim();
  for (const p of roster) {
    const u = p.user as Record<string, unknown> | undefined;
    const id = Number(u?.id ?? p.userId);
    const n = nameOf(u);
    if (Number.isFinite(id) && n) names[id] = n;
  }
  const missing = [...new Set(holds.map((h) => Number(h.userId)).filter((id) => Number.isFinite(id) && !names[id]))];
  if (missing.length) {
    const r = await (sb as Sb).from("mdapi_users").select("id, first_name, last_name").in("id", missing);
    if (r.error) console.warn(`[match ${missing.length} hold names] mdapi_users: ${r.error.message}`);
    for (const row of (r.data ?? []) as { id: number; first_name: string | null; last_name: string | null }[]) {
      const n = [row.first_name, row.last_name].filter(Boolean).join(" ").trim();
      if (n) names[row.id] = n;
    }
  }
  return names;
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
    const [match, fields, players] = await Promise.all([
      apiGet<Record<string, unknown>>(env, `/admin/matches/${id}`),
      apiGet<unknown[]>(env, `/admin/fields`).catch(() => []),
      apiGet<unknown[]>(env, `/admin/matches/${id}/players`).catch(() => []),
    ]);
    /* A CITY-CONFINED CALLER (a city manager, Ryan 2026-12-10) IS OFFERED ITS OWN CITY'S FIELDS ONLY,
     * by the same fieldCityInScope the template route uses. The PUT refuses a field outside the city
     * anyway; this keeps the web editor's and the staff app's dropdowns (both read this list) from
     * offering one. The match's own current field stays listed so the form can show it. */
    const bound = { confined: auth.confined, confinedCity: auth.confinedCity };
    const currentFieldId = Number(((match.field as Record<string, unknown> | undefined)?.id) ?? match.fieldId);
    const scopedFields = auth.confined
      ? (fields as Record<string, unknown>[]).filter((f) => Number(f.id) === currentFieldId
          || fieldCityInScope(bound, f.city as Parameters<typeof fieldCityInScope>[1]))
      : (fields as Record<string, unknown>[]);
    const fieldList = scopedFields.map((f) => ({
      id: f.id as number, title: (f.title as string | undefined)?.trim() ?? `Field ${f.id}`,
      city: ((f.city as Record<string, unknown> | undefined)?.name as string | undefined) ?? null,
    }));
    // The match's city managers (for the manager dropdown). GET /city-managers/users
    // — NO /admin prefix, but still Bearer-authenticated. Only id, name and whether the account
    // is deleted are passed to the client (no email/phone); pickerOptions leaves deleted ones out.
    const cityId = ((match.field as Record<string, unknown> | undefined)?.city as Record<string, unknown> | undefined)?.id;
    /* TWO LISTS, AND THE SECOND ONE IS THE ESCAPE. The city list is the default — a typical Austin
     * fixture offers 28 of the 87. The full roster is fetched alongside it so "show all cities"
     * is instant and so the CURRENT manager always has a name even when they have since come off
     * this city's roster. A manager covering a one-off outside their listed cities is real;
     * silently hiding them turns a real assignment into an impossible one.
     *
     * Same endpoint, no cityId. Only id + name cross to the client — never email or phone. */
    const [managers, managersAllCities] = await Promise.all([
      cityId != null
        ? apiGet<unknown>(env, `/city-managers/users`, { cityId: cityId as number }).then(rosterOptions).catch(() => [])
        : Promise.resolve([] as { id: number; name: string }[]),
      apiGet<unknown>(env, `/city-managers/users`).then(rosterOptions).catch(() => []),
    ]);
    const picked = pickMatch(match);
    // REAL active players (excl fakes AND cancelled) for the fakeSpotLeft ceiling math. Derived from
    // the ROSTER because the detail _count has only { players } — no fakePlayers (proven on prod).
    picked.realOccupancy = realOccupancyFromRoster(Number(picked.occupancy) || 0, (players ?? []) as RosterRow[]);
    /* 1.93: A NAME FOR EVERY HOLD. The backend's holds carry a userId only. A booked player's name is
     * on the roster (p.user); a waiting player has no roster row, so the rest come from our mirror
     * (mdapi_users). A name neither has is left out and the screen shows the id. */
    if (Array.isArray(picked.holds) && picked.holds.length) {
      picked.holdNames = await holdNamesFor(auth.supabase, picked.holds as { userId: number }[], (players ?? []) as Record<string, unknown>[]);
    }
    return Response.json({ match: picked, fields: fieldList, players: players ?? [], managers, managersAllCities });
  } catch (e) {
    return errToResponse(e);
  }
}

export async function PUT(req: Request, ctx: { params: Promise<{ env: string; id: string }> }) {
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

  const body = (await req.json().catch(() => null)) as { changes?: Record<string, unknown>; source?: string; saveId?: string; priceSeen?: unknown } | null;
  const changes = body?.changes;
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) return Response.json({ error: "changes object required" }, { status: 400 });
  const keys = Object.keys(changes);
  if (keys.length === 0) return Response.json({ error: "no changes to apply" }, { status: 400 });
  trimNameIn(changes);   // a name is stored trimmed, whichever editor sent it (matchName.ts)
  const illegal = keys.filter((k) => !WRITABLE.has(k));
  if (illegal.length) return Response.json({ error: `not editable: ${illegal.join(", ")}` }, { status: 400 });
  /* ── A LONE startDate IS REFUSED. A LONE endDate IS NOT. ─────────────────────────────────────
   * This was "the pair is all-or-nothing", carried from Phase 7 with no measurement behind it,
   * and it REFUSED A LEGITIMATE SAVE: an end-time edit changes the length and nothing else, so the
   * diff is `{ endDate }` and the diff IS the body. Editing production 18292's end time hit
   * "startDate and endDate must be sent together".
   *
   * MEASURED on staging 2026-08-31, one throwaway match, two writes:
   *   lone endDate   -> start 18:00 unchanged, end 19:00 -> 20:00. Landed, startDate untouched.
   *                     (matchWhen.ts already recorded the same on staging 2560.)
   *   lone startDate -> start 18:00 -> 16:00 and the END STAYED at 20:00. The duration went from
   *                     two hours to four, silently. The server does NOT carry the end with it.
   *
   * So the guard was right about one half and wrong about the other. A lone startDate is a silent
   * duration change and stays refused; a lone endDate is exactly what the control produces.
   *
   * AND IT IS NOT PADDED. Sending an unchanged startDate alongside would make the body stop being
   * the diff, which is the rule this guard was breaking in the first place. */
  const dateKeys = keys.filter((k) => DATE_PAIR.has(k));
  if (dateKeys.length === 1 && dateKeys[0] === "startDate") {
    return Response.json({
      error: "A start-time change must send endDate too — measured: the server leaves the end where it is, so the duration would change silently.",
    }, { status: 400 });
  }

  /* ── FREE FIRST MATCH: ADMIN ONLY, A REAL BOOLEAN, AND ONLY WHERE THE BACKEND HAS IT ──────────
   * The backend refuses a city manager's change with 403 FIRST_MATCH_FREE_ADMIN_ONLY
   * (backend-189 matches.service.ts validateFirstMatchFreeChange) — but it judges the API ACCOUNT,
   * and every Clubhouse write goes out as the one service account. That check can never fire for
   * a Clubhouse user, so the rule is enforced HERE, on app_users.is_admin, read fresh per request.
   * The body is the diff, so the key is only present when someone changed it; an unchanged value
   * is never sent and a city manager's save of other fields is unaffected. */
  if (keys.includes(FIRST_MATCH_FREE_KEY)) {
    if (!auth.isOpsAdmin) {
      return Response.json({ error: "Only an admin can turn the free first match on or off for a match.", errorCode: "FIRST_MATCH_FREE_ADMIN_ONLY" }, { status: 403 });
    }
    if (typeof changes[FIRST_MATCH_FREE_KEY] !== "boolean") {
      return Response.json({ error: `${FIRST_MATCH_FREE_KEY} must be true or false` }, { status: 400 });
    }
  }

  // EDIT MATCHES check — before ANY MatchDay read or write, so a read-only user
  // produces zero network calls (the guarded client enforces the same, unbypassably).
  if (!auth.canEditMatches) {
    console.warn(`[edit-matches] 403: ${auth.email} attempted PUT /admin/matches/${id} without EDIT MATCHES`);
    return Response.json({ error: NO_EDIT_MATCHES }, { status: 403 });
  }
  /* A NEW FIELD STAYS IN THE CITY (2026-12-10). assertMatchInScope above checks the match as it is;
   * a fieldId in the changes could move it onto another city's field. Same rule as create: a
   * confined account (a city manager included) may only pick its own city's fields, and a failed
   * field lookup refuses. Unconfined accounts skip this. */
  if (auth.confinedCity && keys.includes("fieldId")) {
    const cityName = cityNameFor(auth.confinedCity);
    const raw = await apiGet<unknown[]>(env, "/admin/fields").catch(() => []);
    const allowed = (Array.isArray(raw) ? raw : []).map((f) => f as Record<string, unknown>)
      .filter((f) => (((f.city as Record<string, unknown> | undefined)?.name as string | undefined) ?? null) === cityName)
      .map((f) => Number(f.id));
    if (!allowed.includes(Number(changes.fieldId))) {
      return Response.json({ error: `That field is not in ${cityName ?? auth.confinedCity}. A match can only move to your own city's fields.`, field: "fieldId" }, { status: 403 });
    }
  }
  const actor = { canEditMatches: auth.canEditMatches, email: auth.email, userId: auth.appUserId };

  try {
    // Every match write goes through the SHARED log hook (Phase 16): read the match
    // before, write, read after, classify, record ONE entry. Three round trips, one
    // cached so a name lookup does not add a fourth. Logging is best-effort and never
    // throws over the write.
    let cached = await apiGet<Record<string, unknown>>(env, `/admin/matches/${id}`); // before + name
    // 1.93's Not a tournament and field number: checked, trimmed, and refused on an API without them.
    {
      const bad = check193Writes(changes, cached);
      if (bad) return Response.json({ error: bad.error, field: bad.field }, { status: bad.status });
    }
    /* THE DISCOUNTED PRICE (matchDiscount.ts): refused on an API without it, checked against the match
     * as it is now (above $0, below the normal price), and a different registrationPrice sent by itself
     * for a match with a discount is refused here as the backend refuses it. A body that names no price
     * passes straight through: it cannot change one. */
    /* `priceSeen` (optional; the staff app's match sheet sends it): the price on that screen. Checked on the read
     * right before the write, so a price somebody changed meanwhile is never written over. */
    if (body?.priceSeen !== undefined) {
      const seen = pricePairFrom(body.priceSeen);
      if (!seen) return Response.json({ error: "priceSeen must carry registrationPrice and normalPrice. Nothing was sent." }, { status: 400 });
      const moved = priceMovedRefusal(seen, cached);
      if (moved) return Response.json({ error: moved.error, priceChanged: true }, { status: moved.status });
    }
    {
      const bad = checkDiscountWrites(changes, cached);
      if (bad) return Response.json({ error: bad.error, field: bad.field }, { status: bad.status });
    }
    const touchesDiscount = keys.includes(DISCOUNTED_PRICE_KEY) || keys.includes(NORMAL_PRICE_KEY);
    /* What the log and the read-back need for those two keys: neither is a key on the match (it reads
     * back as registrationPrice and normalPrice), so the flat key diff would call a landed discount
     * NOT APPLIED and record its "before" as nothing. */
    const beforeView = touchesDiscount ? discountBefore(cached) : null;
    // A backend without the column would 400 the whole save (forbidNonWhitelisted). Refuse it
    // here, naming the field, before anything is written.
    if (keys.includes(FIRST_MATCH_FREE_KEY) && !hasFirstMatchFree(cached)) {
      return Response.json({ error: "This MatchDay backend does not have the free-first-match setting yet. Nothing was sent." }, { status: 409 });
    }
    /* NO RUNG ABOVE CAPACITY. A write that sends a rung or a capacity has any rung that would end
     * up above the capacity sent as the capacity instead (fakeLadder.ts ladderClampPatch). Merged
     * into the body AND the keys, so the read-back judges it and change_log records it. */
    const clamped = { ...ladderClampPatch(cached, changes), ...minClampPatch(cached, changes) };
    Object.assign(changes, clamped);
    for (const k of Object.keys(clamped)) if (!keys.includes(k)) keys.push(k);
    let reads = 0;
    const { outcome, error, logged } = await recordWrite(
      {
        env, source: body?.source || "Match editor", actorName: auth.email, actorEmail: auth.email,
        saveId: body?.saveId || randomUUID(), matchId: Number(id), matchName: (cached.name as string) ?? null,
        method: "PUT", path: `/admin/matches/${id}`, body: changes, keys, label: (k) => k,
        ...(beforeView ? {
          applied: (b: Record<string, unknown>, a: Record<string, unknown>) => appliedOnServer(b, a, discountReadKeys(keys)),
          changes: changesFromBody(beforeView, changes, (k) => k),
        } : {}),
      },
      {
        readResource: async () => { if (reads++ === 0) return cached; cached = await apiGet<Record<string, unknown>>(env, `/admin/matches/${id}`); return cached; },
        write: () => apiWrite(env, "PUT", `/admin/matches/${id}`, changes, actor),
        now: () => new Date().toISOString(),
      },
      supabaseLogStore(),
    );
    if (error) return errToResponse(error);
    // The pages that look up past discounted prices must see this one on their next load (matchDiscountServer.ts).
    if (touchesDiscount && logged) discountRecorded();

    // WRITE THROUGH TO THE MIRROR. Extracted to mirrorWriteThrough.ts when manager assignment
    // needed the same thing — one implementation, one set of rules (production only, LANDED only,
    // the read-back value, best-effort). `cached` is recordWrite's own after-read.
    const mirror = await refreshMatchMirror(auth.supabase, env, Number(id), discountReadKeys(keys), cached, outcome);

    /* THE WRITE-THROUGH'S RESULT IS REPORTED, NOT SWALLOWED. It stays best-effort — the MatchDay
     * write already landed and a mirror hiccup must never be reported as a failed edit — but the
     * caller is told, because the alternative is the operator seeing a stale row and no reason.
     * `reason` distinguishes the three cases that are NOT failures: staging (the mirror holds
     * production ids), a non-landed outcome, and an edit that touched only unmirrored fields. */
    return Response.json({
      ok: true, outcome, logRecorded: logged, match: pickMatch(cached), clamped,
      mirrored: mirror.refreshed, mirrorReason: mirror.reason ?? null,
    });
  } catch (e) {
    return errToResponse(e);
  }
}

/* ── DELETE A CANCELLED MATCH ─────────────────────────────────────────────────────────────────
 *
 * Ryan: "in retool we have this removed cancelled match for deleting matches so they dont show as
 * cancelled. For instance we dont have the reservation or something changed. We dont want it
 * counting as a cancelled match because it confuses the data."
 *
 * WHAT RETOOL DOES, read out of retool-export-prod.json rather than guessed: a DELETE against
 * /admin/matches/{selectedRow.id} with requireConfirmation FALSE. One click, no confirm, no roster
 * check. It relies entirely on the operator having used "Remove Player From Match" first.
 *
 * THIS ROUTE CHECKS INSTEAD OF RELYING. Four refusals before any upstream call, in this order:
 *
 *   1. EDIT MATCHES, the same capability the PUT above uses. Not a new grant.
 *   2. The match is in the caller's city. assertMatchInScope, same as the PUT: filtering a list is
 *      not authorisation and a confined account must not act on an id it was never shown.
 *   3. The match is CANCELLED. A live match can never be deleted here. The panel renders no control
 *      at all on one, and this refuses it anyway, because a UI check is not a rule.
 *   4. The match has NO PLAYERS ATTACHED, counted from the live roster and refused WITH the count.
 *      A cancelled match can still carry a roster, and deleting one destroys a player's record of a
 *      match they were refunded for.
 *
 * THE UPSTREAM DELETE IS HARD. Proven on staging 2609 before this was written: after DELETE the
 * match is gone from /admin/matches (45 rows to 44) and a by-id read 404s. That matters because
 * mdapiMatchesSync's mapMatchToRow sets deleted_at: null on EVERY upsert, deliberately, so a match
 * that came back upstream would clear our tombstone. It cannot come back, so it cannot.
 */
export async function DELETE(req: Request, ctx: { params: Promise<{ env: string; id: string }> }) {
  const auth = await authenticateCapability(req, "editMatches");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const { env, id } = await ctx.params;

  {
    const scope = await assertMatchInScope(auth.supabase, auth.confinedCity, id, env);
    if (!scope.ok) return Response.json({ error: scope.error }, { status: scope.status });
  }
  if (!isEnv(env)) return Response.json({ error: `unknown environment ${JSON.stringify(env)}` }, { status: 400 });
  if (!/^\d+$/.test(id)) return Response.json({ error: "Match id must be numeric" }, { status: 400 });

  try {
    /* READ THE MATCH FIRST, and refuse on what it says rather than on what the caller claims. */
    const match = await apiGet<Record<string, unknown>>(env, `/admin/matches/${id}`);
    if (match?.isCancelled !== true) {
      return Response.json({
        error: "This match is not cancelled. Only a cancelled match can be deleted, and cancelling is a different act with its own confirmation.",
      }, { status: 409 });
    }

    /* THE ROSTER, COUNTED. rosterRowCounts is the one predicate for "this row occupies a spot" and
     * is used here rather than _count.players so the refusal can name a number the operator can go
     * and act on. */
    const roster = await apiGet<RosterRow[]>(env, `/admin/matches/${id}/players`).catch(() => [] as RosterRow[]);
    const attached = (Array.isArray(roster) ? roster : []).filter(rosterRowCounts).length;
    if (attached > 0) {
      return Response.json({
        error: `${attached} player${attached === 1 ? " is" : "s are"} still attached to this match. Deleting it would destroy their record of a match they were refunded for. Remove them from the match first.`,
        players: attached,
      }, { status: 409 });
    }

    const field = (match.field ?? {}) as Record<string, unknown>;
    const label = `${(field.title as string) ?? "unknown field"} · ${String(match.startDate ?? "").slice(0, 16)}`;
    const readBack = async (): Promise<Record<string, unknown>> => {
      /* THE VERDICT IS A 404. A destroyed match is not "a match with a flag"; the only honest
       * read-back is that the upstream record has stopped existing. */
      try { await apiGet(env, `/admin/matches/${id}`); return { present: true }; }
      catch { return { present: false }; }
    };

    const { outcome, error, logged } = await recordWrite(
      {
        env, source: "Master Schedule · delete cancelled match",
        actorName: auth.email, actorEmail: auth.email,
        saveId: randomUUID(), matchId: Number(id), matchName: (match.name as string) ?? null,
        method: "DELETE", path: `/admin/matches/${id}`,
        body: { id: Number(id) }, keys: [], label: (k) => k,
        applied: (_b, a) => a.present === false,
        changes: [
          { key: "deleted", field: "Match deleted in MatchDay", before: label, after: "— (destroyed, cannot be restored)" },
          { key: "was_cancelled", field: "Was cancelled", before: true, after: "— (row gone)" },
          { key: "players", field: "Players attached at delete", before: 0, after: 0 },
        ],
      },
      {
        readResource: readBack,
        write: async () => apiWrite(
          env, "DELETE", `/admin/matches/${id}`, undefined,
          { canEditMatches: true, email: auth.email },
          "edit",
          /* THE ONE UNLOCKED CALL SITE IN THE CODEBASE. scripts/write-routes-logged-test.ts asserts
           * there is exactly one and that it is this file. */
          "delete-match",
        ),
        now: () => new Date().toISOString(),
      },
      supabaseLogStore(),
    );

    if (error) return errToResponse(error);
    if (outcome !== "landed") {
      return Response.json({ error: `The delete did not confirm (${outcome}). Nothing was retried.`, outcome }, { status: 502 });
    }

    /* THE MIRROR, IN THE SAME OPERATION. Without this the grid and every count that reads
     * mdapi_matches keep showing the match until a sync pass, and the number moving is the whole
     * point of the feature. Production only: the mirror holds production ids. */
    const mirror = await tombstoneMatchMirror(auth.supabase, env, Number(id));

    return Response.json({
      ok: true, outcome, logRecorded: logged,
      tombstoned: mirror.tombstoned, mirrorReason: mirror.reason ?? null,
      deleted: Number(id),
    });
  } catch (e) {
    return errToResponse(e);
  }
}

function errToResponse(e: unknown): Response {
  if (e instanceof NotAuthorizedError) return Response.json({ error: e.message }, { status: 403 });
  if (e instanceof ProductionWriteBoltedError) return Response.json({ error: `Production writes are bolted: ${e.message}` }, { status: 503 });
  if (e instanceof DeniedEndpointError) return Response.json({ error: e.message }, { status: 403 });
  if (e instanceof DeniedFieldError) return Response.json({ error: e.message }, { status: 400 });
  if (e instanceof StageHostGuardError) return Response.json({ error: `Host guard blocked the write: ${e.message}` }, { status: 500 });
  if (e instanceof AmbiguousWriteError) return Response.json({ error: `AMBIGUOUS: ${e.message}`, ambiguous: true }, { status: 502 });
  /* MatchDay's own words and code ride along (matchdayMessage.ts), so the panel can put a refused
   * number's reason under its box (1.93 TOURNAMENT_MIN_NOT_ABOVE_2_TEAM_MAX, TOURNAMENT_MAX_BELOW_MIN). */
  if (e instanceof WriteFailedError) return Response.json({
    error: e.message, matchdayMessage: matchdayMessage(e.bodySnippet),
    matchdayCode: matchdayErrorCode(e.bodySnippet),
  }, { status: e.status >= 400 && e.status < 600 ? e.status : 400 });
  if (e instanceof StageConfigError) return Response.json({ error: e.message }, { status: 500 });
  return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
}
