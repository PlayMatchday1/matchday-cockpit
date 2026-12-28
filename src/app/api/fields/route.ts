/* FIELDS — the read and the writes behind /match-ops/fields.
 *
 * Clubhouse had no field admin before this. Everything here was measured against the API on
 * 2026-08-28 (staging for writes, production for reads); see docs/matchday-api-facts.md.
 *
 *   GET    /api/fields              the list, plus fin_venue_fields links and per-field match counts
 *   POST   /api/fields              -> POST /admin/fields          create
 *   PUT    /api/fields?id=          -> PUT  /admin/fields/{id}      update, diff-as-body
 *   DELETE /api/fields?id=          -> DELETE /admin/fields/{id}    delete (never hosted a match) or RETIRE (has, none upcoming), EDIT MATCHES only
 *   GET    /api/fields?upcomingFor= the retire check: the field's upcoming matches (fieldsModel mergeUpcoming)
 *
 * WHO. authenticateMatchOpsRead for the read; the writes additionally require EDIT MATCHES via
 * apiWrite's own guard, which is the unbypassable chokepoint. A field record decides what a match
 * says it was played on, so it sits behind the same right as the match itself.
 *
 * THERE IS NO SINGLE-FIELD GET. /admin/fields/{id} is a 404 — measured. Every read-back therefore
 * re-fetches the LIST and finds the id in it. That is still a read-back and it is still required:
 * the create returns a body, and a returned body is the server describing its intent, not the
 * stored row.
 */

import { LOCAL_CONFINED_REFUSAL, SANDBOX_CONFINED_REFUSAL, devStagingRefusal, localModeRefusal, pagesEnv } from "@/lib/localMode";
import { authenticateMatchOpsRead } from "@/lib/matchOpsAuth";
import { makeServerClient } from "@/lib/supabaseServer";
import { randomUUID } from "node:crypto";
import { apiGet, apiWrite } from "@/lib/matchdayStageApi";
import { recordWrite, supabaseLogStore } from "@/lib/changeLog";
import {
  createBody, updateBody, CREATE_KEYS, UPDATE_KEYS, NEW_FIELD_KEY, NEW_FIELD_LABEL, deleteBlock, mergeUpcoming, retireBlock, type Link,
} from "@/lib/fieldsModel";
import { fieldScopeFor, fieldCityInScope, type Bound } from "@/lib/fieldScope";
import { assertFieldInScope, assertCityInScope } from "@/lib/fieldScopeServer";
import { copyFieldLocation, touchesLocation } from "@/lib/fieldLocationCopy";
import { buildCityDirectory, fieldFormCities } from "@/lib/cityDirectory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/* DELETE IS ON (Ryan, 2026-11-12), for a field that has never hosted a match, and only for someone
 * holding EDIT MATCHES. It was bolted off here (DELETE_ENABLED = false) from the first build, which is
 * why field 2047 "Richardson" read "never hosted a match" with the button greyed and no reason given.
 * The delete is SOFT (deleted_at only; docs/matchday-api-facts.md "Duplicate fields retired"), so
 * the field's phone numbers and covers stay on the backend with it. */
const deleteOffFor = (canEditMatches: boolean): string | null =>
  canEditMatches ? null : "Deleting a field needs the EDIT MATCHES right. Ask an admin to grant it.";

type ApiField = {
  id: number; title: string; abbr: string | null; address: string | null;
  zipcode: number | null; description: string | null; parkingNote: string | null;
  lat: number | null; lng: number | null; cityId: number | null;
  recommendedPlayerCount: number | null; orderPosition: number | null;
  /** 1.93 (staging v946). Absent on an API without it. */
  isNew?: boolean;
  updatedAt?: string | null;
  cover: string | null; images?: { id: number; url: string }[] | null;
  city?: { id?: number; abbr?: string | null; name?: string | null } | null;
};

/** The pair the scope helpers read. See matchOpsAuth on why `confined` travels with the city. */
const boundOf = (auth: { confined: boolean; confinedCity: string | null }): Bound =>
  ({ confined: auth.confined, confinedCity: auth.confinedCity });

const listFields = (env: "production" | "staging" | "local") => apiGet<ApiField[]>(env, "/admin/fields");

/** READ-BACK. No single-field GET exists, so this is the only honest way to see a stored row. */
async function readBack(env: "production" | "staging" | "local", id: number): Promise<ApiField | null> {
  const rows = await listFields(env).catch(() => [] as ApiField[]);
  return rows.find((f) => Number(f.id) === Number(id)) ?? null;
}

/* THE RETIRE CHECK (fieldsModel mergeUpcoming): ONE live API read, a single staff action on the ordinary
 * client, plus our copy's matches on the field from the start of today, Central calendar day. start_date
 * is wall clock wearing a Z, so the bound is a plain string, as the month window below is. */
async function upcomingOnField(env: "production" | "staging" | "local", id: number) {
  const sb = makeServerClient();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date());
  const [live, mirror] = await Promise.all([
    apiGet<{ totalItems?: unknown; data?: unknown }>(env, "/admin/matches", { fieldId: id, page: 1, limit: 100 }),
    sb.from("mdapi_matches").select("api_id, start_date, name")
      .eq("field_id", id).eq("is_cancelled", false).is("deleted_at", null)
      .gte("start_date", `${today}T00:00:00`).order("start_date").limit(500),
  ]);
  if (mirror.error) throw new Error(`mdapi_matches upcoming read failed: ${mirror.error.message}`);
  return mergeUpcoming(id, live, (mirror.data ?? []) as { api_id: number; start_date: string; name: string | null }[]);
}

// LOCAL MODE or DEV STAGING (src/lib/localMode.ts pagesEnv): the local backend or staging instead of production.
// Read per request, never cached.
const envNow = () => pagesEnv();

export async function GET(req: Request) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });

  /* THE RETIRE CHECK, read when the modal's Retire panel opens. */
  const upcomingFor = new URL(req.url).searchParams.get("upcomingFor");
  if (upcomingFor != null) {
    const id = Number(upcomingFor);
    if (!Number.isInteger(id) || id <= 0) return Response.json({ error: "upcomingFor must be a field id" }, { status: 400 });
    if (envNow() === "local") return Response.json({ error: "Retiring is off in local mode: its check reads production matches." }, { status: 409 });
    if (envNow() === "staging") return Response.json({ error: "Retiring is off while this dev server points at staging: its check reads production matches." }, { status: 409 });
    const inScope = await assertFieldInScope(boundOf(auth), id);
    if (!inScope.ok) return Response.json({ error: inScope.error }, { status: inScope.status });
    try {
      const u = await upcomingOnField(envNow(), id);
      return Response.json({ id, ...u, block: retireBlock(u), checkedAt: new Date().toISOString() });
    } catch (e) {
      return Response.json({ error: `Could not check upcoming matches: ${e instanceof Error ? e.message.slice(0, 200) : "read failed"}` }, { status: 502 });
    }
  }

  /* LOCAL MODE: fields and cities from the local backend. The venue links and match counts are PRODUCTION Supabase
   * rows keyed by field id, and the seed's ids collide with real fields, so they are not read; Delete is off (its
   * guard is that count). */
  /* DEV STAGING is read the same way: staging's field ids are not production's either. */
  const sandbox = envNow();
  if (sandbox !== "production") {
    // The seed's cities are not real cities, so a confined account has no market here (as on Gameday Ops).
    if (auth.confined) return Response.json({ error: sandbox === "local" ? LOCAL_CONFINED_REFUSAL : SANDBOX_CONFINED_REFUSAL }, { status: 403 });
    try {
      const [fields, cities] = await Promise.all([
        listFields(sandbox),
        apiGet<{ id: number; name: string }[]>(sandbox, "/cities").catch(() => [] as { id: number; name: string }[]),
      ]);
      return Response.json({
        fields: fields.map((f) => ({
          id: Number(f.id), title: f.title ?? "", abbr: f.abbr ?? "", address: f.address ?? "",
          zipcode: f.zipcode ?? null, description: f.description ?? "", parkingNote: f.parkingNote ?? "",
          lat: f.lat ?? null, lng: f.lng ?? null, cityId: f.cityId ?? null, cityName: f.city?.name ?? null,
          recommendedPlayerCount: f.recommendedPlayerCount ?? null, orderPosition: f.orderPosition ?? null,
          isNew: typeof f.isNew === "boolean" ? f.isNew : null,
          cover: f.cover ?? null, images: (f.images ?? []).map((i) => ({ id: i.id, url: i.url })), matchCount: 0,
        })),
        links: [], activeFieldIds: [], cities: cities.map((c) => ({ id: Number(c.id), name: c.name })),
        deleteEnabled: false,
        deleteOff: sandbox === "local" ? "Delete is off in local mode: its check counts production matches."
          : "Delete is off while this dev server points at staging: its check counts production matches.",
        localMode: sandbox === "local", devStaging: sandbox === "staging",
      });
    } catch (e) {
      return Response.json({ error: e instanceof Error ? e.message.slice(0, 200) : "read failed" }, { status: 500 });
    }
  }

  try {
    const sb = makeServerClient();
    /* THE MARKET SCOPE (2026-10-25). A confined account gets the fields and cities of its market
     * only, filtered HERE before anything is returned. It also gets NO fin_venue_fields links: the
     * venue mapping is US finance data and is not read at all on its behalf. */
    const bound = boundOf(auth);
    const scope = fieldScopeFor(bound);
    const [allFields, linkRes, allCities] = await Promise.all([
      listFields(envNow()),
      scope
        ? Promise.resolve({ data: [] as Link[], error: null as { message: string } | null })
        : sb.from("fin_venue_fields").select("mdapi_field_id,fin_venue_id")
          .then((r) => ({ data: (r.data ?? []) as Link[], error: r.error as { message: string } | null })),
      apiGet<{ id: number; name: string; abbr?: string | null }[]>(envNow(), "/cities").catch(() => [] as { id: number; name: string; abbr?: string | null }[]),
    ]);
    if (linkRes.error) throw new Error(`fin_venue_fields read failed: ${linkRes.error.message}`);
    const links = linkRes.data;
    const fields = scope ? allFields.filter((f) => fieldCityInScope(bound, f.city)) : allFields;
    const cities = scope ? allCities.filter((c) => fieldCityInScope(bound, c)) : allCities;

    /* PER-FIELD MATCH COUNTS drive the Delete block, so they must be COMPLETE — every match ever,
     * not a window and not a page. An undercount here is a field that looks deletable and is not.
     * Paged, ordered, and the error is raised rather than folded into a zero. */
    const counts = new Map<number, number>();
    for (let off = 0; ; off += 1000) {
      const { data, error } = await sb.from("mdapi_matches")
        .select("field_id").not("field_id", "is", null).order("api_id").range(off, off + 999);
      if (error) throw new Error(`mdapi_matches read failed: ${error.message}`);
      for (const m of data ?? []) {
        const f = Number((m as { field_id: number }).field_id);
        counts.set(f, (counts.get(f) ?? 0) + 1);
      }
      if (!data || data.length < 1000) break;
    }

    /* FIELDS WITH A MATCH THIS CALENDAR MONTH — the second half of the banner. Same window and
     * same bounds as Home's ACTIVE FIELDS tile, so the two pages cannot disagree about what
     * "running matches this month" means. */
    const now = new Date();
    const cp = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(now);
    const part = (t: string) => cp.find((x) => x.type === t)!.value;
    const monthStart = `${part("year")}-${part("month")}-01T00:00:00`;
    /* BOUNDED AT TODAY, exactly as Home's ACTIVE FIELDS tile is. Without the upper bound this
     * counted matches SCHEDULED later in the month and reported 2 where Home reports 1 — two
     * pages disagreeing about "running matches this month" while this file claimed they agreed.
     * start_date is wall clock wearing a Z, so both bounds are plain strings and the comparison is
     * lexicographic. */
    const todayEnd = `${part("year")}-${part("month")}-${part("day")}T23:59:59.999`;
    const active = new Set<number>();
    for (let off = 0; ; off += 1000) {
      const { data, error } = await sb.from("mdapi_matches")
        .select("field_id").eq("is_cancelled", false).is("deleted_at", null)
        .gte("start_date", monthStart).lte("start_date", todayEnd).order("api_id").range(off, off + 999);
      if (error) throw new Error(`mdapi_matches month read failed: ${error.message}`);
      for (const r of data ?? []) {
        const f = (r as { field_id: number | null }).field_id;
        if (f != null) active.add(Number(f));
      }
      if (!data || data.length < 1000) break;
    }

    return Response.json({
      fields: fields.map((f) => ({
        id: Number(f.id), title: f.title ?? "", abbr: f.abbr ?? "", address: f.address ?? "",
        zipcode: f.zipcode ?? null, description: f.description ?? "", parkingNote: f.parkingNote ?? "",
        lat: f.lat ?? null, lng: f.lng ?? null, cityId: f.cityId ?? null,
        cityName: f.city?.name ?? null,
        recommendedPlayerCount: f.recommendedPlayerCount ?? null,
        orderPosition: f.orderPosition ?? null,
        isNew: typeof f.isNew === "boolean" ? f.isNew : null,
        cover: f.cover ?? null, images: (f.images ?? []).map((i) => ({ id: i.id, url: i.url })),
        matchCount: counts.get(Number(f.id)) ?? 0,
      })),
      links: links.map((l) => ({ fieldId: Number(l.mdapi_field_id), venueId: l.fin_venue_id })),
      activeFieldIds: [...active],
      /* THE SAME DIRECTORY MASTER SCHEDULE'S CHIPS COME FROM (cityDirectory.ts), built from the two
       * reads this route already made. Every city, not only those with a field — this list feeds the
       * New field form, and a city's first field has to be creatable — less El Paso and New York
       * City, which run on their own rules (EXCLUDED_CITY_ABBRS). */
      cities: fieldFormCities(buildCityDirectory(cities, fields)).map((c) => ({ id: c.id, name: c.name, fieldCount: c.fields.length })),
      deleteEnabled: auth.canEditMatches === true,
      deleteOff: deleteOffFor(auth.canEditMatches === true),
      // Named so the page can say "Showing Poland fields only" and hide the venue half.
      scope: scope ? { marketName: scope.marketName } : null,
    });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message.slice(0, 200) : "read failed" }, { status: 500 });
  }
}

/* ── CREATE ────────────────────────────────────────────────────────────────────────────────────
 * The server requires title + cityId and nothing else; the FORM requires more, and that check
 * lives on the client where the operator can see what is missing. The route re-checks the
 * server's two, because a client is a convenience and this is a write.
 *
 * THE DTO IS A WHITELIST. An extra key is a 400 naming the key — not an ignored field — so the
 * body is built from CREATE_KEYS and nothing else can leak into it. */
export async function POST(req: Request) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });

  const draft = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!draft) return Response.json({ error: "body required" }, { status: 400 });
  const body = createBody(draft);
  if (!body.title) return Response.json({ error: "title is required" }, { status: 400 });
  if (body.cityId == null || !Number.isInteger(body.cityId)) {
    return Response.json({ error: "cityId must be an integer" }, { status: 400 });
  }
  if (envNow() === "staging" && auth.confined) return Response.json({ error: SANDBOX_CONFINED_REFUSAL }, { status: 403 });
  // THE MARKET BOUNDARY ON CREATE: a confined account creates fields in its own market's cities only.
  const cityOk = await assertCityInScope(boundOf(auth), Number(body.cityId));
  if (!cityOk.ok) return Response.json({ error: cityOk.error }, { status: cityOk.status });

  // NEW FIELD only to an API that has it: one more key on a create DTO that lacks it is a 400 that kills the create.
  if (NEW_FIELD_KEY in body) {
    const rows = await listFields(envNow()).catch(() => [] as ApiField[]);
    if (!rows.some((f) => typeof f.isNew === "boolean")) {
      return Response.json({ error: `This MatchDay API has no "${NEW_FIELD_LABEL}" setting yet. Nothing was sent.` }, { status: 409 });
    }
  }

  const saveId = randomUUID();
  let newId: number | null = null;

  /* THE VERDICT IS A READ-BACK, NOT THE 2xx. The create response carries an id; we take the id
   * from it and then go and look for that row in the LIST, because the list is what every other
   * surface reads. `applied` asks whether the row is there with the title we sent. */
  const { outcome, error, logged } = await recordWrite(
    {
      env: envNow(), source: "Fields · create",
      actorName: auth.email, actorEmail: auth.email, saveId,
      matchId: null, matchName: null,
      method: "POST", path: "/admin/fields",
      body, keys: [...CREATE_KEYS, NEW_FIELD_KEY], label: (k) => k,
      applied: (_before, after) => after.found === true,
    },
    {
      readResource: async () => (newId == null ? { found: false } : { found: (await readBack(envNow(), newId)) != null }),
      write: async () => {
        const r = await apiWrite<{ id: number }>(envNow(), "POST", "/admin/fields", body, {
          canEditMatches: true, email: auth.email,
        });
        newId = Number(r?.id) || null;
        return r;
      },
      now: () => new Date().toISOString(),
    },
    supabaseLogStore(),
  );

  const row = newId == null ? null : await readBack(envNow(), newId);
  const verdict = row != null ? "LANDED" : outcome === "unknown" ? "UNKNOWN" : "FAILED";
  return Response.json({
    verdict, id: newId, row, logged,
    error: error ? error.message.slice(0, 200) : null,
  }, { status: row != null ? 200 : 502 });
}

/* ── UPDATE ────────────────────────────────────────────────────────────────────────────────────
 * PUT, not PATCH — PATCH is a 404 on this resource. PUT has PATCH semantics: a single-key body
 * leaves every other column alone, proven on staging. So the diff IS the body, and an empty diff
 * is not a write at all. */
export async function PUT(req: Request) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });

  const id = Number(new URL(req.url).searchParams.get("id"));
  if (!Number.isInteger(id) || id <= 0) return Response.json({ error: "id required" }, { status: 400 });
  if (envNow() === "staging" && auth.confined) return Response.json({ error: SANDBOX_CONFINED_REFUSAL }, { status: 403 });
  // THE MARKET BOUNDARY ON UPDATE, before the body is even read: a US field id is refused.
  const inScope = await assertFieldInScope(boundOf(auth), id);
  if (!inScope.ok) return Response.json({ error: inScope.error }, { status: inScope.status });
  const payload = (await req.json().catch(() => null)) as { orig?: Record<string, unknown>; draft?: Record<string, unknown> } | null;
  if (!payload?.orig || !payload?.draft) return Response.json({ error: "orig and draft required" }, { status: 400 });

  const body = updateBody(payload.orig, payload.draft);
  const keys = Object.keys(body);
  // A field cannot be moved OUT of the market either: a changed cityId must still be in it.
  if (body.cityId != null) {
    const cityOk = await assertCityInScope(boundOf(auth), Number(body.cityId));
    if (!cityOk.ok) return Response.json({ error: cityOk.error }, { status: cityOk.status });
  }
  // NOT APPLIED, said plainly. An empty diff means nothing changed; sending it would be a write
  // with no content and a 2xx that means nothing.
  if (keys.length === 0) return Response.json({ verdict: "NOT APPLIED", reason: "nothing changed", id }, { status: 200 });
  if (NEW_FIELD_KEY in body) {
    const now = await readBack(envNow(), id);
    if (typeof now?.isNew !== "boolean") {
      return Response.json({ error: `This MatchDay API has no "${NEW_FIELD_LABEL}" setting yet. Nothing was sent.` }, { status: 409 });
    }
  }

  const saveId = randomUUID();
  const { outcome, error, logged } = await recordWrite(
    {
      env: envNow(), source: "Fields · update",
      actorName: auth.email, actorEmail: auth.email, saveId,
      matchId: null, matchName: null,
      method: "PUT", path: `/admin/fields/${id}`,
      body, keys: [...UPDATE_KEYS, NEW_FIELD_KEY], label: (k) => k,
      // EVERY KEY WE SENT MUST BE WHAT THE LIST NOW SAYS. Not "did it 2xx".
      applied: (_before, after) => keys.every((k) => String((after as Record<string, unknown>)[k] ?? "") === String(body[k] ?? "")),
    },
    {
      readResource: async () => (await readBack(envNow(), id)) as unknown as Record<string, unknown> ?? {},
      write: () => apiWrite(envNow(), "PUT", `/admin/fields/${id}`, body, { canEditMatches: true, email: auth.email }),
      now: () => new Date().toISOString(),
    },
    supabaseLogStore(),
  );

  const row = await readBack(envNow(), id);
  const landed = row != null && keys.every((k) => String((row as unknown as Record<string, unknown>)[k] ?? "") === String(body[k] ?? ""));
  const verdict = landed ? "LANDED" : row == null ? "UNKNOWN" : outcome === "unknown" ? "UNKNOWN" : "FAILED";
  /* THE LOCATIONS PAGE'S COPY, right away (fieldLocationCopy.ts). Production only: that copy is production's.
   * A failure here never changes the verdict: the save itself landed, and the hourly match sync catches up. */
  const locations = landed && envNow() === "production" && touchesLocation(keys)
    ? await copyFieldLocation(makeServerClient(), row) : null;
  return Response.json({ verdict, id, sent: body, row, logged, locations, error: error ? error.message.slice(0, 200) : null },
    { status: landed ? 200 : 502 });
}

/* ── DELETE ────────────────────────────────────────────────────────────────────────────────────
 * THREE GUARDS, and the API supplies none of them.
 *   1. EDIT MATCHES — the caller's own right, checked here and passed to apiWrite as it is.
 *   2. MATCHES — a field that has hosted a match is RETIRED rather than deleted (same call, 2026-12-03),
 *      and refused while it has any upcoming match. The API does NOT check: a field with a live match
 *      on it deletes with a 2xx and the match keeps listing and booking. Proven on staging.
 *   3. TYPED NAME — the client requires the exact field name before it will call this, and the
 *      route requires it too, because a client-side confirmation is a courtesy. */
export async function DELETE(req: Request) {
  { const local = localModeRefusal("Deleting a field (its guard counts production matches)"); if (local) return local; }
  { const stg = devStagingRefusal("Deleting a field (its guard counts production matches)"); if (stg) return stg; }
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });

  const url = new URL(req.url);
  const id = Number(url.searchParams.get("id"));
  const confirm = (url.searchParams.get("confirm") ?? "").trim();
  if (!Number.isInteger(id) || id <= 0) return Response.json({ error: "id required" }, { status: 400 });
  // THE MARKET BOUNDARY, ahead of the bolt, so a US id is refused for the right reason.
  const inScope = await assertFieldInScope(boundOf(auth), id);
  if (!inScope.ok) return Response.json({ error: inScope.error }, { status: inScope.status });

  if (auth.canEditMatches !== true) return Response.json({ error: deleteOffFor(false) }, { status: 403 });

  try {
    const sb = makeServerClient();
    const rows = await listFields(envNow());
    const field = rows.find((f) => Number(f.id) === id);
    if (!field) return Response.json({ error: `field ${id} is not in /admin/fields` }, { status: 404 });
    if (confirm !== String(field.title ?? "").trim()) {
      return Response.json({ error: "confirm must be the field's exact name" }, { status: 400 });
    }

    const { count, error: cErr } = await sb.from("mdapi_matches")
      .select("api_id", { count: "exact", head: true }).eq("field_id", id);
    if (cErr) throw new Error(`match count failed: ${cErr.message}`);
    /* A FIELD THAT HAS HOSTED MATCHES IS RETIRED, NOT DELETED (2026-12-03): the same soft delete, after a
     * fresh upcoming check here, because a check the modal made a minute ago is a courtesy. Any upcoming
     * match, or a check that could not be completed, refuses. */
    const retiring = !deleteBlock(count ?? 0).ok;
    if (retiring) {
      let u: Awaited<ReturnType<typeof upcomingOnField>>;
      try { u = await upcomingOnField(envNow(), id); } catch (e) {
        return Response.json({ error: `Not retired: could not check upcoming matches (${e instanceof Error ? e.message.slice(0, 160) : "read failed"})` }, { status: 502 });
      }
      const rb = retireBlock(u);
      if (!rb.ok) return Response.json({ error: rb.reason, upcoming: u.upcoming, more: u.more }, { status: 409 });
    }

    const saveId = randomUUID();
    const { outcome, error } = await recordWrite(
      {
        env: envNow(), source: retiring ? "Fields · retire" : "Fields · delete",
        actorName: auth.email, actorEmail: auth.email, saveId,
        matchId: null, matchName: null,
        method: "DELETE", path: `/admin/fields/${id}`,
        body: { id }, keys: ["id"], label: (k) => k,
        // GONE FROM THE LIST is the verdict. The delete is SOFT — the row survives and still
        // accepts a PUT — so "absent from /admin/fields" is the only observable we have.
        applied: (_before, after) => after.present === false,
      },
      {
        readResource: async () => ({ present: (await readBack(envNow(), id)) != null }),
        write: () => apiWrite(envNow(), "DELETE", `/admin/fields/${id}`, undefined, { canEditMatches: auth.canEditMatches === true, email: auth.email }),
        now: () => new Date().toISOString(),
      },
      supabaseLogStore(),
    );
    const gone = (await readBack(envNow(), id)) == null;
    return Response.json({
      verdict: gone ? "LANDED" : outcome === "unknown" ? "UNKNOWN" : "FAILED",
      id, retired: retiring, error: error ? error.message.slice(0, 200) : null,
    }, { status: gone ? 200 : 502 });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message.slice(0, 200) : "delete failed" }, { status: 500 });
  }
}
