import "server-only";
/* WARSAW'S MEMBERS, READ FROM THE MATCHDAY BACKEND. Server only; the decisions are in warsawMembers.ts.
 * No Stripe and no mirror: the mirror has whole prices and none of the billing facts this view shows. Search text
 * is never sent (see membersPageData): search runs here, over the rows read. */
import { apiGet, WriteFailedError, type MatchdayEnv } from "./matchdayStageApi";
import { isFakeAccountEmail } from "./membershipStats";
import { backendIsReady, warsawRow, type WarsawRow } from "./warsawMembers";

const PAGE = 250, MAX_PAGES = 40, KEEP_MS = 30_000, RECHECK_MS = 5 * 60_000;
export type WarsawList = { live: false } | { live: true; rows: WarsawRow[]; readAt: string };
const kept = new Map<MatchdayEnv, { at: number; list: WarsawList }>();
const reading = new Map<MatchdayEnv, Promise<WarsawList>>();

/** Every Warsaw membership, or `live: false` while this environment's backend does not have the endpoints. That
 *  answer is re-checked every five minutes, so the page opens by itself after the release. */
export async function loadWarsaw(env: MatchdayEnv, fresh = false): Promise<WarsawList> {
  const hit = kept.get(env);
  if (!fresh && hit && Date.now() - hit.at < (hit.list.live ? KEEP_MS : RECHECK_MS)) return hit.list;
  const going = reading.get(env);
  if (going && !fresh) return going;
  const p = walk(env).then((list) => { kept.set(env, { at: Date.now(), list }); return list; })
    .finally(() => { if (reading.get(env) === p) reading.delete(env); });
  reading.set(env, p);
  return p;
}
export const dropWarsaw = (env: MatchdayEnv) => { kept.delete(env); };

async function walk(env: MatchdayEnv): Promise<WarsawList> {
  const byId = new Map<number, WarsawRow>();
  for (const status of ["ACTIVE", "CANCELED"]) { // CANCELED lists ended and past-due members together
    let seen = 0;
    for (let page = 1; ; page++) {
      const res = await apiGet<{ data?: Record<string, unknown>[]; totalMatching?: number }>(env, "/admin/subscriptions", {
        status, cityIdentifier: "WAW", page, limit: PAGE, sortColumn: "membershipId", sortDirection: "asc" });
      if (!backendIsReady(res)) return { live: false };
      const data = Array.isArray(res.data) ? res.data : [];
      for (const d of data) { const r = warsawRow(d); if (r) byId.set(r.membershipId, r); }
      seen += data.length;
      if (seen >= (res.totalMatching ?? 0)) break;
      // NEVER A SHORT LIST THAT LOOKS WHOLE: fewer rows than MatchDay counts is an error, not a smaller city.
      if (!data.length || page >= MAX_PAGES) throw new Error(`Only ${seen} of ${res.totalMatching} Warsaw members could be read. Reload to try again.`);
    }
  }
  return { live: true, rows: [...byId.values()].filter((r) => !isFakeAccountEmail(r.email)), readAt: new Date().toISOString() };
}

const whole = (v: unknown): number | null => { const n = Number(v); return v != null && Number.isInteger(n) ? n : null; };
export type Plan = { cents: number | null; stripePriceId: string | null };
/** The city's price. 404 is "no price yet"; any other failure throws, so it can never read as "not turned on". */
export async function readPlan(env: MatchdayEnv): Promise<Plan> {
  try {
    const r = await apiGet<Record<string, unknown> | null>(env, "/admin/subscriptions/cities/WAW");
    if (r && String(r.currency ?? "").toUpperCase() !== "PLN") throw new Error(`Warsaw's plan is not in złoty (${String(r.currency)}).`);
    return { cents: whole(r?.price), stripePriceId: typeof r?.stripePriceId === "string" ? r.stripePriceId : null };
  } catch (e) {
    if (e instanceof WriteFailedError && e.status === 404) return { cents: null, stripePriceId: null };
    throw e;
  }
}
/** The city's strike fine. Never set comes back as an empty body (or null), which is "no fine yet". */
export async function readFine(env: MatchdayEnv): Promise<{ cents: number | null }> {
  try { return { cents: whole((await apiGet<Record<string, unknown> | null>(env, "/strikes/cities/WAW"))?.amount) }; }
  catch (e) { if (e instanceof SyntaxError) return { cents: null }; throw e; }
}

export type HeldMembership = { row: Record<string, unknown>; kind: string; city: string | null; cents: number | null; status: string; stripeId: string | null };
/** One membership off GET /admin/players/{id}: `memberships` lists every one staff can still change, past due too. */
export async function readHeld(env: MatchdayEnv, playerId: number, membershipId: number): Promise<HeldMembership | null> {
  const p = await apiGet<Record<string, unknown>>(env, `/admin/players/${playerId}`);
  const all = Array.isArray(p.memberships) ? (p.memberships as Record<string, unknown>[]) : null;
  if (!all) throw new Error("MatchDay did not send this player's memberships.");
  const m = all.find((x) => whole(x.membershipId) === membershipId);
  if (!m) return null;
  const subs = Array.isArray(p.userSubscriptions) ? (p.userSubscriptions as Record<string, unknown>[]) : [];
  const sid = subs.find((s) => whole(s.id) === membershipId)?.stripeSubscriptionId;
  return { row: m, kind: String(m.kind), city: typeof m.cityIdentifier === "string" ? m.cityIdentifier : null, cents: whole(m.amountCents), status: String(m.status), stripeId: typeof sid === "string" && sid ? sid : null };
}
/** Every BLIK month a player paid, 24 at a time. */
export async function readMonths(env: MatchdayEnv, playerId: number): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (let page = 1; page <= 10; page++) {
    const r = await apiGet<{ data?: Record<string, unknown>[]; totalItems?: number }>(env, `/admin/subscriptions/users/${playerId}/months`, { page, limit: 24 });
    const d = Array.isArray(r?.data) ? r.data : [];
    out.push(...d);
    if (!d.length || out.length >= (r.totalItems ?? 0)) return out;
  }
  throw new Error("This player has more BLIK months than can be read here.");
}
