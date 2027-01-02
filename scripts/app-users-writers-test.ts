import "server-only";
/* WHO CAN CHANGE STAFF RIGHTS (Ryan, 2027-01-02). The Clubhouse writes app_users with the service role, past row security,
 * so this is what protects the rights on it: every route that writes the table asks for an admin, on the server. Each one
 * is called here, with every method it has, by a city manager, the Warsaw operator, an Ops lead and ordinary staff. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { checks, fakeSupabase } from "./lib-fake-supabase";

const people = [
  { id: "admin", email: "admin@x.test", full_name: "Admin", is_admin: true },
  { id: "cm", email: "cm@x.test", full_name: "Austin manager", is_city_manager: true, city_identifier: "ATX", can_access_matchops: true, can_access_chats: true },
  { id: "waw", email: "waw@x.test", full_name: "Warsaw operator", city_identifier: "WAW", can_access_matchops: true, can_manage_players: true, can_edit_warsaw_members: true, can_access_chats: true },
  { id: "lead", email: "lead@x.test", full_name: "Ops lead", is_ops_lead: true },
  { id: "lost", email: "lost@x.test", full_name: "Lost", city_identifier: "XYZ", can_access_chats: true },
  { id: "staff", email: "staff@x.test", full_name: "Staff", can_access_home: true, can_access_matchops: true, can_access_finance: true },
];
const sb = fakeSupabase(people), t = checks("app-users-writers");
const files = (d: string): string[] => readdirSync(d).flatMap((e) => { const p = join(d, e); return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(e) && !/\.test\./.test(e) ? [p] : []; });
const WRITE = /from\("app_users"\)\s*(?:\/\/[^\n]*\n\s*)*\.(?:update|insert|upsert|delete)\(/;
const OWN_ROW = ["src/app/api/app/me/route.ts", "src/app/api/auth/signed-in/route.ts"];

async function main() {
  const writers = files("src").filter((f) => WRITE.test(readFileSync(f, "utf8"))).sort();
  t.yes(`the scan finds the writers (${writers.length})`, writers.includes("src/app/api/admin/users/permissions/route.ts") && writers.length >= 6, writers.join(", "));
  t.is("nothing outside a server route writes the table", writers.filter((f) => !/^src\/app\/api\/.*route(\.dev)?\.ts$/.test(f)), []);
  const admin = writers.filter((f) => f.startsWith("src/app/api/admin/users/"));
  t.is("besides the admin routes, only the two that save your own last login", writers.filter((f) => !admin.includes(f)), OWN_ROW);
  // Every route in that folder, writer or not: one that starts writing tomorrow is already covered.
  for (const f of files("src/app/api/admin/users").filter((x) => x.endsWith("route.ts"))) {
    const mod = (await import(`../${f}`)) as Record<string, unknown>;
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"].filter((m) => typeof mod[m] === "function")) {
      const call = async (who: string | null) => {
        sb.clear();
        const body = { id: "staff", userId: "staff", user_id: "staff", email: "new@x.test", fullName: "New", full_name: "New", city: "ATX", permission: "is_admin", key: "is_admin", column: "is_admin", value: true, enabled: true, phone: "+15125550100", permissions: { is_admin: true } };
        const r = await (mod[method] as (q: Request) => Promise<Response>)(new Request("https://x.test/api/admin/users/x?id=staff", { method, headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer tok-${who}` } : {}) }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) }));
        return { status: r.status, writes: sb.writes.length };
      };
      const name = `${method} ${f.slice("src/app/api".length, -"/route.ts".length)}`;
      const refused = await Promise.resolve().then(async () => { const out = []; for (const w of ["cm", "waw", "staff", "lead", null]) out.push(await call(w)); return out; });
      t.is(`${name}: manager, Warsaw, staff and Ops lead 403, signed out 401, nothing written`, refused.map((r) => `${r.status}/${r.writes}`), ["403/0", "403/0", "403/0", "403/0", "401/0"]);
      const a = await call("admin").catch(() => ({ status: 500, writes: 0 }));
      t.yes(`  and an admin gets past that check (${a.status})`, a.status !== 401 && a.status !== 403);
    }
  }
  sb.clear();
  const { POST } = await import("../src/app/api/auth/signed-in/route");
  const r = await POST(new Request("https://x.test/api/auth/signed-in", { method: "POST", headers: { authorization: "Bearer tok-waw" }, body: JSON.stringify({ id: "admin", is_admin: true }) }));
  t.is("last login saves that one column and ignores what it is sent", [r.status, sb.writes.length, Object.keys(sb.writes[0]?.body as object)], [200, 1, ["last_login_at"]]);
  const { GET } = await import("../src/app/api/staff/route");
  const names = async (who: string) => ((await (await GET(new Request("https://x.test/api/staff", { headers: { authorization: `Bearer tok-${who}` } }))).json()) as { staff: object[] }).staff;
  t.is("staff names: an account held to one city gets ids and names", [...new Set((await names("waw")).flatMap((x) => Object.keys(x)))], ["id", "full_name"]);
  t.is("  only of its own city and of people with no city", (await names("waw")).map((x) => (x as { id: string }).id).sort(), ["admin", "lead", "staff", "waw"]);
  t.is("  control: other staff see everybody", (await names("staff")).length, 6);
  const { GET: ops } = await import("../src/app/api/crm/operators/route");
  const offered = async (who: string) => { const r = await ops(new Request("https://x.test/api/crm/operators", { headers: { authorization: `Bearer tok-${who}` } })); return r.ok ? ((await r.json()) as { operators: { id: string }[] }).operators.map((x) => x.id).sort() : r.status; };
  t.is("chat assign list: Warsaw is not offered the Austin manager", await offered("waw"), ["admin", "lead", "waw"]);
  t.is("  control: an admin is", await offered("admin"), ["admin", "cm", "lead", "lost", "waw"]);
  t.is("  an account held to an unknown city gets nothing", await offered("lost"), 403);
  t.is("  other staff also get what the pickers use", [...new Set((await names("staff")).flatMap((x) => Object.keys(x)))], ["id", "full_name", "email", "is_admin", "can_access_home"]);
  t.done();
}
void main().catch((e) => { console.error(e); process.exit(1); });
