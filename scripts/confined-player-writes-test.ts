import "server-only";
/* AN ACCOUNT HELD TO ONE CITY, SENDING ANOTHER CITY'S NUMBER STRAIGHT TO THE SERVER (found 2027-01-02 walking the Clubhouse as
 * the Warsaw operator). Ban had no city check; credit-everyone showed another city's amounts. MatchDay is made up here, and
 * every call that is not a read is kept: a refusal must leave none. */
import { checks, fakeSupabase } from "./lib-fake-supabase";
Object.assign(process.env, { MATCHDAY_PROD_BASE_URL: "https://playmatchday.herokuapp.com", MATCHDAY_PROD_API_EMAIL: "x@x.test", MATCHDAY_PROD_API_PASSWORD: "made-up" });
const PLAYERS: Record<string, { id: number; code: string; city: string; isBanned: boolean }> = { "1": { id: 1, code: "ATX", city: "Austin", isBanned: false }, "2": { id: 2, code: "WAW", city: "Warsaw", isBanned: false } };
const sent: string[] = [], jwt = `a.${Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url")}.c`;
const sb = fakeSupabase([
  { id: "waw", email: "waw@x.test", city_identifier: "WAW", can_access_matchops: true, can_manage_players: true, can_edit_credits: true },
  { id: "admin", email: "admin@x.test", is_admin: true, can_access_matchops: true, can_manage_players: true, can_edit_credits: true },
], (method, u) => {
  if (u.pathname.endsWith("/auth/signin")) return { accessToken: jwt };
  if (method !== "GET") { const m = /players\/(\d+)\/ban/.exec(u.pathname); sent.push(`${method} ${u.pathname}`); if (m) PLAYERS[m[1]].isBanned = method === "POST"; return { ok: true }; }
  const p = PLAYERS[/players\/(\d+)$/.exec(u.pathname)?.[1] ?? ""];
  if (p) return { ...p, preferableCity: { id: 9, name: p.city, cityIdentifier: p.code, abbreviation: p.code } };
  if (/\/admin\/matches\/\d+$/.test(u.pathname)) return { id: 50, name: "Austin match", isCancelled: false, field: { title: "Field", city: { name: "Austin", cityIdentifier: "ATX", abbreviation: "ATX" } } };
  if (/\/players$/.test(u.pathname)) return [];
  return null;
});
const t = checks("confined-player-writes");
async function main() {
  const { POST } = await import("../src/app/api/lookup/[env]/ban/route");
  const ban = async (who: string, playerId: number, action: string) => { sent.length = 0; const r = await POST(new Request("https://x.test/api/lookup/production/ban", { method: "POST", headers: { authorization: `Bearer tok-${who}` }, body: JSON.stringify({ action, playerId, reason: "test", until: "2027-02-01" }) }), { params: Promise.resolve({ env: "production" }) }); return [r.status, sent.length]; };
  for (const a of ["suspend", "expel", "lift"]) t.is(`${a}: the Warsaw account is refused an Austin player, and nothing is sent`, await ban("waw", 1, a), [403, 0]);
  t.is("  control: it can suspend a Warsaw player", await ban("waw", 2, "suspend"), [200, 1]);
  t.is("  control: an admin can suspend the Austin player", await ban("admin", 1, "suspend"), [200, 1]);
  const c = await import("../src/app/api/matchday/[env]/matches/[id]/credit-all/route");
  const ctx = { params: Promise.resolve({ env: "production", id: "50" }) }, rq = (who: string, method: string) => new Request("https://x.test/api/matchday/production/matches/50/credit-all", { method, headers: { authorization: `Bearer tok-${who}` }, ...(method === "POST" ? { body: "{}" } : {}) });
  sent.length = 0;
  t.is("credit everyone: another city's match is refused, the preview and the run, and nothing is sent", [(await c.GET(rq("waw", "GET"), ctx)).status, (await c.POST(rq("waw", "POST"), ctx)).status, sent.length], [403, 403, 0]);
  t.is("  control: an admin reads the preview", (await c.GET(rq("admin", "GET"), ctx)).status, 200);
  t.yes("nothing but the two allowed bans was ever logged", sb.writes.filter((w) => w.table === "change_log").length <= 2);
  t.done();
}
void main().catch((e) => { console.error(e); process.exit(1); });
