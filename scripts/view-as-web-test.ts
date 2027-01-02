import "server-only";
/* VIEW AS ON THE WEBSITE (Ryan, 2027-01-02): admins only, read only on the server, two hours, logged both ways, and a page's
 * own database reads answered as the viewed person's. Every route here is called; nothing is fetched. */
import { NextRequest } from "next/server";
import { checks, fakeSupabase } from "./lib-fake-supabase";

const RIGHT = "can_edit_warsaw_members";
const people = [
  { id: "ryan", email: "ryan@x.test", full_name: "Ryan", is_admin: true, [RIGHT]: true },
  { id: "admin2", email: "admin2@x.test", full_name: "Second admin", is_admin: true },
  { id: "waw", email: "waw@x.test", full_name: "Joao F", city_identifier: "WAW", can_access_matchops: true, [RIGHT]: true },
  { id: "cm", email: "cm@x.test", full_name: "Austin manager", is_city_manager: true, city_identifier: "ATX" },
  { id: "growth", email: "growth@x.test", full_name: "Growth", can_access_growth: true },
  { id: "svc", email: "svc@x.test", full_name: "Robot", is_service_account: true },
];
const sb = fakeSupabase(people), t = checks("view-as-web");
async function main() {
  const { proxy } = await import("../src/proxy");
  const route = await import("../src/app/api/view-as/route"), db = await import("../src/app/api/view-as/db/route");
  const { VIEW_AS_COOKIE, VIEW_AS_HEADER, VIEW_AS_WEB_TTL_MS, issueViewAs, verifyViewAs } = await import("../src/lib/viewAs");
  const { resolveSessionUser } = await import("../src/lib/adminAuth");
  const { canSeeWarsawMembers } = await import("../src/lib/warsawMembersAccess");
  const { tablesOf, viewedRead, SAME_FOR_EVERYONE, RULE_NOT_IN_REPO } = await import("../src/lib/viewAsDb");
  const { parseMark, outOfStep } = await import("../src/lib/viewAsBrowser");
  const { staffCaller } = await import("../src/lib/adminSession");
  const call = (who: string | null, method: string, o: { cookie?: string; body?: unknown; q?: string; path?: string } = {}) => new Request(`https://x.test${o.path ?? "/api/view-as"}${o.q ?? ""}`, {
    method, headers: { ...(who ? { authorization: `Bearer tok-${who}` } : {}), ...(o.cookie ? { cookie: `${VIEW_AS_COOKIE}=${o.cookie}` } : {}), "content-type": "application/json" }, ...(o.body ? { body: JSON.stringify(o.body) } : {}) });
  const J = async (r: Response) => (await r.json()) as Record<string, never>;

  console.log("starting");
  for (const who of ["waw", "cm", "growth"]) { const r = await route.POST(call(who, "POST", { body: { targetId: "ryan" } })); t.is(`${who} cannot start one`, [r.status, r.headers.get("set-cookie"), sb.writes.length], [403, null, 0]); }
  t.is("nor signed out", (await route.POST(call(null, "POST", { body: { targetId: "waw" } }))).status, 401);
  t.is("not a service account, yourself or a stranger", [(await route.POST(call("ryan", "POST", { body: { targetId: "svc" } }))).status, (await route.POST(call("ryan", "POST", { body: { targetId: "ryan" } }))).status, (await route.POST(call("ryan", "POST", { body: { targetId: "nobody" } }))).status], [404, 400, 404]);
  const list = (await J(await route.GET(call("ryan", "GET", { q: "?people=1" })))) as unknown as { users: { id: string }[] };
  t.is("the list: everyone but yourself and the robot", list.users.map((u) => u.id).sort(), ["admin2", "cm", "growth", "waw"]);
  t.is("  for admins only", (await route.GET(call("waw", "GET", { q: "?people=1" }))).status, 403);
  sb.clear();
  const started = await route.POST(call("ryan", "POST", { body: { targetId: "waw" } }));
  const cookies = started.headers.getSetCookie(), token = decodeURIComponent(/clubhouse_view_as=([^;]+)/.exec(cookies.join("\n"))?.[1] ?? "");
  t.is("an admin can", started.status, 200);
  t.yes("the token's cookie cannot be read by a script, nor sent from another site", /clubhouse_view_as=.*SameSite=Lax; Secure; HttpOnly/.test(cookies[0]), cookies[0]);
  t.yes("the start is in the Change Log", sb.writes.some((w) => w.table === "change_log" && JSON.stringify(w.body).includes("Clubhouse · View as") && JSON.stringify(w.body).includes("Joao F")), JSON.stringify(sb.writes));
  const claims = verifyViewAs(token, "suite-secret")!;
  t.is("it lasts two hours", [claims.e - claims.s, VIEW_AS_WEB_TTL_MS], [7_200_000, 7_200_000]);
  t.is("a second one is refused until the first is exited", (await route.POST(call("ryan", "POST", { cookie: token, body: { targetId: "cm" } }))).status, 409);

  console.log("while viewing, on the server");
  const P = (method: string, path: string, h: Record<string, string>) => proxy(new NextRequest(`https://x.test${path}`, { method, headers: h }));
  const on = { cookie: `${VIEW_AS_COOKIE}=${encodeURIComponent(token)}` };
  const writes = ["/api/matchday/production/matches/1", "/api/matchday/production/matches/1/cancel", "/api/matchday/production/memberships/5/price", "/api/crm/threads/1/messages", "/api/membership/warsaw/actions", "/api/admin/users/permissions", "/api/lookup/production/credits", "/api/auth/signed-in", "/api/view-as/db"];
  for (const m of ["POST", "PUT", "PATCH", "DELETE"]) t.is(`${m} is refused on every route`, [...new Set(writes.map((p) => P(m, p, on).status))], [403]);
  t.is("  by the app's header too", P("POST", writes[0], { [VIEW_AS_HEADER]: token }).status, 403);
  t.is("  and even a made-up token gets no write through", P("POST", writes[0], { cookie: `${VIEW_AS_COOKIE}=junk` }).status, 403);
  t.is("  control: the same writes pass the proxy when not viewing", [...new Set(writes.map((p) => P("POST", p, {}).status))], [200]);
  t.is("no sync by a read either", [P("GET", "/api/sync/users-recent", on).status, P("GET", "/api/sync/users-recent", {}).status], [403, 200]);
  const passed = P("GET", "/api/reviews/pulse", on);
  t.is("a read goes on with the viewed person's token", [passed.status, passed.headers.get(`x-middleware-request-${VIEW_AS_HEADER}`)], [200, token]);
  t.is("exit is let through", P("DELETE", "/api/view-as", on).status, 200);
  const who = await resolveSessionUser(call("ryan", "GET", { cookie: token }));
  t.yes("a route sees the viewed person, not the admin", who.ok && who.row.id === "waw" && who.email === "waw@x.test" && who.row.is_admin !== true);
  t.yes("  and a write is refused again by the route itself", !(await resolveSessionUser(call("ryan", "POST", { cookie: token, body: {} }))).ok);
  t.yes("another admin cannot use the token", !(await resolveSessionUser(call("admin2", "GET", { cookie: token }))).ok);
  t.yes("nor can the viewed person", !(await resolveSessionUser(call("waw", "GET", { cookie: token }))).ok);
  const old = issueViewAs("ryan", "waw", Date.now() - VIEW_AS_WEB_TTL_MS - 1000, VIEW_AS_WEB_TTL_MS)!;
  const late = await resolveSessionUser(call("ryan", "GET", { cookie: old }));
  t.is("after two hours everything is refused, and never falls back to the admin", late.ok ? "ok" : late.status, 403);
  t.yes("Ryan viewing as Joao sees Warsaw's members page, as Joao has it", who.ok && canSeeWarsawMembers(who.row, who.email));
  const t2 = issueViewAs("admin2", "waw", Date.now(), VIEW_AS_WEB_TTL_MS)!, two = await resolveSessionUser(call("admin2", "GET", { cookie: t2 }));
  t.yes("  and so does another admin viewing as Joao, who has the page since 2027-01-02", two.ok && two.row.id === "waw" && canSeeWarsawMembers(two.row, two.email));
  const sc = await staffCaller(call("ryan", "GET", { cookie: token }), "ryan@x.test");
  t.yes("routes with their own sign-in check see the viewed person too", sc.refusal === null && sc.row.id === "waw");
  t.is("  and company-wide figures are refused to an account held to a city", (await staffCaller(call("ryan", "GET", { cookie: token }), "ryan@x.test", { companyWide: true })).refusal?.status, 403);
  t.is("  control: the admin gets them", (await staffCaller(call("ryan", "GET"), "ryan@x.test", { companyWide: true })).refusal, null);

  console.log("a page's own database reads");
  const waw = people[2], gr = people[4], ry = people[0];
  t.is("the tables a read names, embedded ones too", [tablesOf("goals?select=*"), tablesOf("fin_venues?select=id,name,fin_venue_fields(field_id),x:fin_pricing!inner(a)"), tablesOf("fin_txn?select=amount.sum(),count()"), tablesOf("rpc/thing?select=*")], [["goals"], ["fin_venues", "fin_venue_fields", "fin_pricing"], ["fin_txn"], null]);
  const can = (p: string, r: object) => "path" in viewedRead(p, r as never);
  t.is("Growth's tables: Growth and admins, not Warsaw", ["growth_cities?select=*"].flatMap((p) => [can(p, gr), can(p, ry), can(p, waw)]), [true, true, false]);
  t.is("staff rows, an unknown table and an embedded unknown are refused to everyone", ["app_users?select=*", "secrets?select=*", "goals?select=*,app_users(email)"].map((p) => can(p, ry)), [false, false, false]);
  t.is("a table whose rule is not known is refused to an account held to a city only", RULE_NOT_IN_REPO.map((x) => [can(`${x}?select=*`, gr), can(`${x}?select=*`, waw)]).every(([a, b]) => a && !b), true);
  t.is("a kanban read is cut to the board they may open", viewedRead("kanban_cards?select=*", gr), { path: "kanban_cards?select=*&board_type=neq.tech_roadmap" });
  sb.clear();
  const ok = await db.GET(call("ryan", "GET", { cookie: token, path: "/api/view-as/db", q: `?p=${encodeURIComponent(`${SAME_FOR_EVERYONE[0]}?select=*`)}` }));
  t.is("the read runs on the admin's own sign-in, never the service role", [ok.status, sb.reads.at(-1)?.auth], [200, "Bearer tok-ryan"]);
  t.is("it is for a View as only", (await db.GET(call("ryan", "GET", { path: "/api/view-as/db", q: "?p=goals" }))).status, 409);

  console.log("stopping");
  sb.clear();
  const stop = await route.DELETE(call(null, "DELETE", { cookie: token, body: { reason: "signout" } }));
  t.is("a stop works after the sign-in is gone, and is logged", [stop.status, sb.writes.filter((w) => w.table === "change_log").length, JSON.stringify(sb.writes).includes("signed out")], [200, 1, true]);
  t.yes("  and both cookies are cleared", stop.headers.getSetCookie().length === 2 && stop.headers.getSetCookie().every((c) => c.includes("Max-Age=0")));
  sb.clear();
  const junk = await route.DELETE(call("ryan", "DELETE", { cookie: "junk" }));
  t.is("a made-up token is cleared and logs nothing", [junk.status, sb.writes.length], [200, 0]);

  console.log("the browser's marker");
  const mark = parseMark(`a=b; ${decodeURIComponent("clubhouse_viewing")}=${encodeURIComponent(JSON.stringify({ label: "Joao F (Warsaw)", until: 5, started: 3 }))}`);
  t.is("read", mark, { label: "Joao F (Warsaw)", until: 5, started: 3 });
  t.is("none, cleared or broken is nobody", [parseMark(""), parseMark("clubhouse_viewing="), parseMark("clubhouse_viewing=%7B")], [null, null, null]);
  t.is("a page from before a start, an exit or a second person is out of step; the same one is not", [outOfStep(null, mark), outOfStep(mark, null), outOfStep(mark, { ...mark!, started: 9 }), outOfStep(mark, mark), outOfStep(null, null)], [true, true, true, false, false]);
  t.done();
}
void main().catch((e) => { console.error(e); process.exit(1); });
