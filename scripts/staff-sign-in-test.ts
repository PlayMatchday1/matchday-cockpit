// Offline suite: run with NODE_OPTIONS=--conditions=react-server. The real invite and Re-send routes on a made-up Supabase
// that refuses a code for an unconfirmed sign-in, as the live one does with sign-ups off.
import { checks } from "./lib-fake-supabase";
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://fake.test"; process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "public"; process.env.SUPABASE_SERVICE_ROLE_KEY = "suite-secret";
type U = { id: string; email: string; email_confirmed_at: string | null };
const staff = [{ id: "admin", email: "admin@x.test", is_admin: true }, { id: "stuck", email: "stuck@x.test" }, { id: "gone", email: "gone@x.test" }] as Record<string, unknown>[];
let users: U[] = [], sent: string[] = [], listDown = false;
const reset = () => { users = [{ id: "00000000-0000-4000-8000-000000000001", email: "admin@x.test", email_confirmed_at: "x" }, { id: "00000000-0000-4000-8000-000000000002", email: "stuck@x.test", email_confirmed_at: null }]; sent = []; listDown = false; };
globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
  const r = new Request(i, init), u = new URL(r.url), json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });
  if (u.host !== "fake.test") throw new Error(`a suite tried to reach ${u.host}`);
  const body = r.method === "GET" ? null : JSON.parse((await r.text()) || "null");
  if (u.pathname === "/auth/v1/user") return json({ id: "u1", email: "admin@x.test", aud: "authenticated", app_metadata: {}, user_metadata: {}, created_at: "x" });
  if (u.pathname === "/auth/v1/otp") { // sign-ups off: only a confirmed sign-in gets a code
    if (!users.find((x) => x.email === body.email)?.email_confirmed_at) return json({ error_code: "signup_disabled", msg: "Signups not allowed for this instance" }, 422);
    sent.push(body.email); return json({});
  }
  if (u.pathname === "/auth/v1/admin/users" && r.method === "GET") return listDown ? json({ msg: "down" }, 500) : json({ users, aud: "authenticated" });
  if (u.pathname === "/auth/v1/admin/users") { const n = { id: `u${users.length + 1}`, email: body.email, email_confirmed_at: body.email_confirm ? "now" : null }; users.push(n); return json(n); }
  const one = /^\/auth\/v1\/admin\/users\/(.+)$/.exec(u.pathname); if (one) { const x = users.find((y) => y.id === one[1])!; if (body.email_confirm) x.email_confirmed_at = "now"; return json(x); }
  if (u.pathname === "/rest/v1/app_users") {
    if (r.method !== "GET") { staff.push({ id: "new", ...(Array.isArray(body) ? body[0] : body) }); return json([], 201); }
    const want = [...u.searchParams].find(([k]) => k === "email")?.[1].replace(/^\w+\./, "").replace(/\\/g, ""); const rows = staff.filter((x) => !want || x.email === want);
    return json((r.headers.get("accept") ?? "").includes("pgrst.object") ? rows[0] ?? null : rows);
  }
  throw new Error(`unexpected ${r.method} ${u.pathname}`);
}) as typeof fetch;

const t = checks("staff-sign-in");
async function main() {
  const invite = (await import("../src/app/api/admin/users/invite/route")).POST, resend = (await import("../src/app/api/admin/users/resend-invite/route")).POST;
  const { sendSignInCode } = await import("../src/lib/staffSignIn");
  const go = async (h: (r: Request) => Promise<Response>, b: unknown) => { const r = await h(new Request("https://x.test/api/admin/users/invite", { method: "POST", headers: { authorization: "Bearer tok", "content-type": "application/json" }, body: JSON.stringify(b) })); return { s: r.status, j: await r.json() as Record<string, unknown> }; };
  reset();
  t.yes("control: an unconfirmed sign-in is refused a code, which is what broke", /not allowed/.test((await sendSignInCode("stuck@x.test"))?.message ?? ""));
  const a = await go(invite, { email: " New@X.test ", full_name: "New Person", permissions: { can_access_home: true } });
  t.is("a new hire: saved, sign-in made confirmed, one code sent", [a.s, a.j.status, users.find((x) => x.email === "new@x.test")?.email_confirmed_at, sent], [200, "invited", "now", ["new@x.test"]]);
  t.is("and the login page gives them another one", await sendSignInCode("new@x.test"), null);
  sent = []; const b = await go(invite, { email: "new@x.test", permissions: { can_access_home: true } });
  t.is("adding somebody who can already sign in sends nothing and says so", [b.j.status, b.j.emailSent, sent], ["already-registered", false, []]);
  reset(); const c = await go(resend, { email: "stuck@x.test" });
  t.is("Re-send gets an old unconfirmed invite in", [c.s, c.j.status, sent], [200, "accepted", ["stuck@x.test"]]);
  reset(); const d = await go(resend, { email: "gone@x.test" });
  t.is("Re-send makes a missing sign-in for a staff row", [d.s, sent, users.length], [200, ["gone@x.test"], 3]);
  reset(); const e = await go(resend, { email: "stranger@x.test" });
  t.is("an address that is not staff gets nothing", [e.s, sent, users.length], [404, [], 2]);
  reset(); listDown = true; const f = await go(resend, { email: "stuck@x.test" });
  t.is("if sign-ins can't be read, nothing is made or sent", [f.s, sent, users.length], [502, [], 2]);
  t.done();
}
void main().catch((e) => { console.error(e); process.exit(1); });
