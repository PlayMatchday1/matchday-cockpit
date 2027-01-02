// Offline suite: run with NODE_OPTIONS=--conditions=react-server. The real promo routes, on a made-up MatchDay and database.
/* WARSAW'S PROMO CODES ARE THE ONES LIMITED TO WARSAW FIELDS (Ryan, 2027-01-02). Every route is asked by the Warsaw
 * operator, and by an Austin manager and an admin as controls: their answers must be what they were. */
process.env.MATCHDAY_API_EMAIL = "suite@x.test"; process.env.MATCHDAY_API_PASSWORD = "suite"; process.env.MATCHDAY_API_BASE_URL = "https://playmatchday.herokuapp.com";
import { checks, fakeSupabase } from "./lib-fake-supabase";

const people = [
  { id: "admin", email: "admin@x.test", is_admin: true, can_manage_promos: true, can_access_matchops: true },
  { id: "waw", email: "waw@x.test", city_identifier: "WAW", can_access_matchops: true, can_manage_promos: true },
  { id: "cm", email: "cm@x.test", is_city_manager: true, city_identifier: "ATX", can_access_matchops: true, can_access_chats: true },
];
const base = { startDateUtc: "2026-12-01T00:00:00.000Z", endDateUtc: "2027-12-01T00:00:00.000Z", createdAt: "2026-12-01T00:00:00.000Z", deletedAt: null, discountType: "PERCENT", discountValue: 10, targetUserType: "ALL_USERS", numberOfUsesPerUser: 1 };
const code = (id: number, name: string, targetMatchType: string, fields: number[] = [], matches: number[] = []) => ({ ...base, id, code: name, targetMatchType, updatedAt: `2026-12-0${id % 9 + 1}T00:00:00.000Z`, fieldPromocodes: fields.map((fieldId) => ({ fieldId })), matchPromocodes: matches.map((matchId) => ({ matchId })) });
const CODES = [
  code(1, "WAWONE", "SPECIFIC_FIELDS", [1684]), code(2, "WAWTWO", "SPECIFIC_FIELDS", [1684, 1685]), code(3, "MIXED", "SPECIFIC_FIELDS", [1684, 10]),
  code(4, "AUSTIN", "SPECIFIC_FIELDS", [10]), code(5, "EVERYWHERE", "ALL_MATCHES"), code(6, "WAWMATCH", "SPECIFIC_MATCHES", [], [77]), code(7, "NOFIELDS", "SPECIFIC_FIELDS"),
  { ...code(8, "OLD", "SPECIFIC_FIELDS", [1684]), endDateUtc: "2026-01-01T00:00:00.000Z" },
];
const asked: string[] = []; let fieldsDown = false;
const sb = fakeSupabase(people, (method, u) => {
  asked.push(`${method} ${u.pathname}`);
  if (/sign-?in/i.test(u.pathname)) return { accessToken: "t", token: "t", access_token: "t", data: { accessToken: "t", token: "t" } };
  if (method !== "GET") throw new Error(`a write reached MatchDay: ${u.pathname}`);
  if (u.pathname === "/admin/fields") { if (fieldsDown) throw new Error("down"); return [{ id: 10, title: "Austin field", city: { id: 1, name: "Austin" } }, { id: 1684, title: "Hala", city: { id: 9, name: "Warsaw" } }, { id: 1685, title: "New hall", city: { id: 9, name: "Warsaw" } }]; }
  const one = /^\/admin\/promocodes\/(\d+)$/.exec(u.pathname); if (one) return CODES.find((c) => c.id === Number(one[1]));
  if (u.pathname === "/api/v1/admin/promocodes") { const q = u.searchParams.get("code")?.toLowerCase(); const data = CODES.filter((c) => !q || c.code.toLowerCase().includes(q)); return { data, totalItems: data.length }; }
  if (u.pathname === "/admin/matches") return { data: [{ id: 1, field: { title: "A", city: { id: 1, name: "Austin" } } }, { id: 2, field: { title: "W", city: { id: 9, name: "Warsaw" } } }], totalItems: 2 };
  return null;
});
const t = checks("promo-warsaw");
type H = (q: Request, c?: unknown) => Promise<Response>;
const ask = async (h: H, who: string, path: string, body?: unknown, ctx?: unknown) => {
  const r = await h(new Request(`https://x.test/api/promos/${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer tok-${who}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }), ctx);
  return { status: r.status, j: await r.json() as Record<string, never> & Record<string, unknown> };
};
const names = (j: Record<string, unknown>) => ((j.data ?? []) as { code: string }[]).map((c) => c.code);

async function main() {
  const list = (await import("../src/app/api/promos/list/route")).GET as H, detail = (await import("../src/app/api/promos/detail/[id]/route")).GET as H;
  const fields = (await import("../src/app/api/promos/fields/route")).GET as H, matches = (await import("../src/app/api/promos/matches/route")).GET as H;
  const check = (await import("../src/app/api/promos/check/route")).GET as H, create = (await import("../src/app/api/promos/create/route")).POST as H;

  const a = await ask(list, "admin", "list?bucket=live&all=1");
  t.is("control: an admin sees every code", [a.status, names(a.j).length], [200, CODES.length]);
  const w = await ask(list, "waw", "list?bucket=live&all=1");
  t.is("Warsaw: only the codes whose every field is in Warsaw, a brand new field included (the first match is unreadable here, so an old code is checked too)", [w.status, names(w.j), w.j.hiddenLimited, w.j.ownFieldsOnly], [200, ["WAWONE", "WAWTWO", "OLD"], 0, true]);
  t.yes("a code that works everywhere is left out without reading it", asked.filter((x) => x.endsWith("/promocodes/5")).length === 0);
  t.is("a search obeys the same rule", names((await ask(list, "waw", "list?code=a")).j), ["WAWONE", "WAWTWO"]);
  const cm = await ask(list, "cm", "list?bucket=live&all=1");
  t.is("control: an Austin manager's list is as it was", [names(cm.j), cm.j.hiddenLimited, cm.j.ownFieldsOnly], [["EVERYWHERE"], 7, false]);

  const open = async (who: string, id: number) => (await ask(detail, who, `detail/${id}`, undefined, { params: Promise.resolve({ id: String(id) }) })).status;
  t.is("Warsaw opens its own codes and no other", await Promise.all([1, 2, 3, 4, 5, 6, 7].map((id) => open("waw", id))), [200, 200, 403, 403, 403, 403, 403]);
  t.is("control: an admin opens all of them", await Promise.all([1, 3, 4, 5, 6].map((id) => open("admin", id))), [200, 200, 200, 200, 200]);

  sb.clear(); await ask(list, "waw", "list?redeemed=1,2,3,4,5");
  const used = sb.reads.map((r) => decodeURIComponent(r.url)).filter((u) => /promo/.test(u)).join(" ");
  t.yes("redeemed counts are read only for its own codes", /\b1,2\b/.test(used) && !/2,3|,4|,5/.test(used), used);

  const f = async (who: string) => ((await ask(fields, who, "fields")).j.fields as { id: number }[]).map((x) => x.id).sort();
  t.is("field picker: Warsaw's two fields; an admin gets all three", [await f("waw"), await f("admin")], [[1684, 1685], [10, 1684, 1685]]);
  const m = async (who: string) => { const r = (await ask(matches, who, "matches?from=2027-01-01&to=2027-01-31")).j; return [(r.matches as { id: number }[]).map((x) => x.id), r.totalItems]; };
  t.is("match picker: no other city's matches or their number", [await m("waw"), await m("admin")], [[[2], 1], [[1, 2], 2]]);
  const c = async (who: string) => (await ask(check, who, "check?code=AUSTIN")).j;
  t.is("a taken name is taken, without saying whose", await c("waw"), { result: "taken", existing: null });
  t.yes("control: an admin is told which code it is", ((await c("admin")).existing as { id: number }).id === 4);

  const body = (which: string, x: object) => ({ code: "NEWCODE", discountType: "PERCENT", value: 10, uses: 1, startDateUtc: base.startDateUtc, endDateUtc: base.endDateUtc, which, ...x });
  const wrote = () => asked.filter((x) => x.startsWith("POST /admin/promocodes")).length;
  const refused = [];
  for (const b of [body("ALL_MATCHES", {}), body("TOTAL_USAGE", {}), body("SPECIFIC_MATCHES", { matchIDs: [2] }), body("SPECIFIC_FIELDS", { fieldIDs: [10] }), body("SPECIFIC_FIELDS", { fieldIDs: [1684, 10] }), body("SPECIFIC_FIELDS", { fieldIDs: [99999] })]) refused.push((await ask(create, "waw", "create", b)).status);
  t.is("Warsaw cannot make any code that works outside Warsaw", [refused, wrote()], [[403, 403, 403, 403, 403, 403], 0]);
  fieldsDown = true; const down = await ask(create, "waw", "create", body("SPECIFIC_FIELDS", { fieldIDs: [1684] })); fieldsDown = false;
  t.is("if the field list can't be read, nothing is made", [down.status, wrote()], [502, 0]);
  const ok = await ask(create, "waw", "create", body("SPECIFIC_FIELDS", { fieldIDs: [1684, 1685] }));
  t.yes("control: a code for Warsaw's fields gets past the rule", ok.status !== 403 && !/has to be/.test(String(ok.j.error)), JSON.stringify(ok));
  t.done();
}
void main().catch((e) => { console.error(e); process.exit(1); });
