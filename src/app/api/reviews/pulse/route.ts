// REVIEWS 2.0: the Pulse and Managers tabs, aggregated HERE (Ryan, 2026-12-03).
//
//   GET ?tab=pulse|managers &p=<period> &city=<name> &field=<title> &heat=weeks|months
//       &ctab=needs|all|low|praise &climit=<n> &mgr=<First|Last>
//
// The browser gets the answer, never the reviews: KPIs, the city and field tables, the heatmap, one
// page of comments and (when asked) one manager's detail. Every figure is from src/lib/reviewsPulse.ts.
//
// SCOPE IS /api/reviews's, NOT OURS. The rows come from that route's handler, called in process with
// the caller's own Authorization (and view-as) header and NOT the staff-app forward marker, so its
// Match Ops gate, its city-manager pin and its confinement apply exactly as on the page this replaces.
// A city manager's rows are one city before they get here.
//
// ALL CITIES leaves out Warsaw (a partner market, not ours) and any city that is not one of ours:
// the universe is CITY_SCOPES minus WAW. A confined Warsaw account still sees Warsaw, because for a
// scoped caller the universe is their own city.
//
// CACHE: the cleaned rows for (caller, view-as, window) are kept two minutes, as the staff app's
// reviews route does; reviews arrive with the hourly sync, not by the second. Reply marks are read
// fresh on every request, so a mark shows on the next load.

import { resolveSessionUser } from "@/lib/adminAuth";
import { GET as reviewsGet } from "@/app/api/reviews/route";
import { VIEW_AS_HEADER } from "@/lib/viewAs";
import { todayBusinessDate } from "@/lib/goalPace";
import { canonCity } from "@/lib/reviewsDerive";
import { managerKey, managerDisplayName } from "@/lib/reviewStats";
import { isFakePlayerEmail } from "@/lib/mdapiFakePlayer";
import { CITY_SCOPES, cityNameFor } from "@/lib/cityScope";
import {
  resolvePeriod, loadFrom, addDays, mondayOf, pulse, managers, managerDetail, fieldsByCity,
  type PRow, type Ctx, type CommentTab,
} from "@/lib/reviewsPulse";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const TTL_MS = 2 * 60_000;
const cache = new Map<string, { at: number; rows: PRow[]; scope: string | null; syncedAt: string | null }>();

type Raw = Record<string, unknown>;
const AT_RX = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;

async function loadRows(req: Request, sb: Awaited<ReturnType<typeof resolveSessionUser>> & { ok: true }, from: string, to: string) {
  const headers: Record<string, string> = { authorization: req.headers.get("authorization") ?? "" };
  const va = req.headers.get(VIEW_AS_HEADER);
  if (va) headers[VIEW_AS_HEADER] = va;
  // start_date is a wall clock: widen by a day either side, then filter on the string exactly.
  const url = `${new URL(req.url).origin}/api/reviews?from=${addDays(from, -1)}&to=${addDays(to, 1)}`;
  const res = await reviewsGet(new Request(url, { headers }));
  const j = (await res.json().catch(() => null)) as Raw | null;
  if (!res.ok || !j) return { error: String(j?.error ?? `HTTP ${res.status}`), status: res.status };

  // The fake-player ids, as reviewsData.loadFakeIds: fail toward the email signal, never throw.
  const fakes = new Set<string>();
  for (let p = 0; ; p += 1000) {
    const { data, error } = await sb.supabase.from("mdapi_users").select("id").eq("is_fake_player", true).order("id").range(p, p + 999);
    if (error || !data) break;
    for (const r of data) fakes.add(String(r.id));
    if (data.length < 1000) break;
  }
  const rows: PRow[] = [];
  for (const r of (j.rows as Raw[]) ?? []) {
    const sd = typeof r.start_date === "string" ? r.start_date : "";
    if (!AT_RX.test(sd) || r.star_rating == null) continue;          // reviewsData: unparseable start, no star
    const city = canonCity(r.city_name as string | null);
    if (!city) continue;                                              // reviewsData: no city at all
    const uid = r.user_id == null ? null : String(r.user_id);
    if ((uid && fakes.has(uid)) || isFakePlayerEmail(r.user_email as string | null)) continue;   // isRealReview
    const at = `${sd.slice(0, 10)}T${sd.slice(11, 16)}`;
    if (at.slice(0, 10) < from || at.slice(0, 10) > to) continue;
    const first = (r.manager_first_name as string | null) ?? null, last = (r.manager_last_name as string | null) ?? null;
    const key = managerKey({ managerFirstName: first, managerLastName: last });
    rows.push({
      id: Number(r.api_id), city, field: (r.field_title as string) ?? "",
      mgrKey: key, mgrName: key ? managerDisplayName(first, last) : null,
      stars: Number(r.star_rating), at,
      comment: (r.comment as string | null) ?? null,
      tags: Array.isArray(r.tags_rating) ? (r.tags_rating as string[]) : [],
      first: (r.user_first_name as string | null) ?? null, last: (r.user_last_name as string | null) ?? null,
    });
  }
  const { data: s } = await sb.supabase.from("mdapi_reviews").select("synced_at").order("synced_at", { ascending: false }).limit(1);
  return { rows, scope: (j.scope as string | null) ?? null, syncedAt: (s?.[0]?.synced_at as string | undefined) ?? null };
}

/** The cities "All cities" means: ours, without Warsaw. A scoped caller's universe is their own city. */
export function universeFor(scopeId: string | null): string[] {
  return scopeId
    ? [canonCity(cityNameFor(scopeId) ?? scopeId)]
    : CITY_SCOPES.filter((c) => c.identifier !== "WAW").map((c) => canonCity(c.name));
}

export async function GET(req: Request) {
  const t0 = Date.now();
  const sess = await resolveSessionUser(req);
  if (!sess.ok) return Response.json({ error: sess.error }, { status: sess.status });

  const q = new URL(req.url).searchParams;
  const tab = q.get("tab") === "managers" ? "managers" : "pulse";
  const today = todayBusinessDate(new Date());
  const period = resolvePeriod(q.get("p"), today);
  const months = tab === "pulse" && q.get("heat") === "months";
  const from = loadFrom(period, today, months);
  const to = period.to < today ? period.to : today;

  const key = `${sess.row.id}|${req.headers.get(VIEW_AS_HEADER) ?? ""}|${from}|${to}`;
  let hit = cache.get(key);
  const cached = !!hit && Date.now() - hit.at < TTL_MS;
  if (!cached) {
    const loaded = await loadRows(req, sess, from, to);
    if ("error" in loaded) return Response.json({ error: loaded.error }, { status: loaded.status ?? 500 });
    hit = { at: Date.now(), ...loaded };
    cache.set(key, hit);
    if (cache.size > 200) for (const [k, v] of cache) if (Date.now() - v.at >= TTL_MS) cache.delete(k);
  }
  const tLoad = Date.now() - t0;

  // Reply marks, fresh: the whole table is small (188 rows on 2026-12-03), so read it, not a list of ids.
  const resolved = new Set<number>();
  for (let p = 0; ; p += 1000) {
    const { data, error } = await sess.supabase.from("review_replies").select("review_id").order("review_id").range(p, p + 999);
    if (error || !data) break;   // reply tracking unreadable: everything owed reads as due, as before
    for (const x of data) resolved.add(Number(x.review_id));
    if (data.length < 1000) break;
  }

  const scopeId = hit!.scope;
  const universe = universeFor(scopeId);
  const cityQ = q.get("city");
  const city = cityQ ? canonCity(cityQ) : scopeId ? universe[0] : null;
  if (city && !universe.includes(city)) {
    return Response.json({ error: `${JSON.stringify(cityQ)} is not a city on this page.` }, { status: 400 });
  }
  const field = city ? (q.get("field") || null) : null;
  const scope = { city, field };
  const ctx: Ctx = { rows: hit!.rows, universe, period, today, months, resolved };

  const base = {
    tab, today, period, scope, locked: !!scopeId, universe, fields: fieldsByCity(ctx),
    syncedAt: hit!.syncedAt, timing: { loadMs: tLoad, cached, rows: hit!.rows.length },
  };
  let body: Record<string, unknown>;
  if (tab === "pulse") {
    const ct = q.get("ctab");
    const ctab: CommentTab = ct === "all" || ct === "low" || ct === "praise" ? ct : "needs";
    const climit = Math.min(500, Math.max(1, Number(q.get("climit")) || 8));
    body = { ...base, pulse: pulse(ctx, scope, ctab, climit) };
  } else {
    const m = managers(ctx, scope);
    const mk = q.get("mgr");
    let detail: Record<string, unknown> | null = null;
    if (mk) {
      const d = managerDetail(ctx, scope, mk);
      if (d) {
        // The manager's email, from the matches they ran in the period (reviews carry only a name).
        const [f, l] = mk.split("|");
        let mq = sess.supabase.from("mdapi_matches").select("manager_email, start_date")
          .eq("manager_first_name", f).gte("start_date", `${period.from}T00:00:00`).lte("start_date", `${period.to}T23:59:59`)
          .not("manager_email", "is", null).order("start_date", { ascending: false }).limit(1);
        mq = l ? mq.eq("manager_last_name", l) : mq;
        const { data: em } = await mq;
        detail = { ...d, email: (em?.[0]?.manager_email as string | undefined) ?? null, payWeek: mondayOf(d.lastDay) };
      }
    }
    body = { ...base, managers: m, detail };
  }
  return Response.json(body, {
    headers: { "Cache-Control": "no-store", "Server-Timing": `load;dur=${tLoad}, total;dur=${Date.now() - t0}`, "X-Reviews-Cache": cached ? "hit" : "miss" },
  });
}
