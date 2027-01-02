/* A MADE-UP SUPABASE FOR OFFLINE SUITES: no network. Sign-ins are "tok-<id>"; app_users is the rows given; every write is
 * kept in `writes` (and who asked, in `savedAs`) and changes nothing. Any other address throws, so a suite cannot reach a real service by accident. */
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://fake.test";
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "public";
process.env.SUPABASE_SERVICE_ROLE_KEY = "suite-secret";
process.env.RESEND_API_KEY = "";
export type FakeRow = Record<string, unknown> & { id: string; email: string };
export type Write = { table: string; method: string; body: unknown };
/** `tables` holds made-up rows for other tables. `other` answers any other address (a made-up MatchDay); null from it is refused as before. */
export function fakeSupabase(people: FakeRow[], other?: (method: string, u: URL) => unknown, tables: Record<string, Record<string, unknown>[]> = {}) {
  const writes: Write[] = [], savedAs: (string | null)[] = [], reads: { url: string; auth: string | null }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init), u = new URL(r.url);
    const made = u.host !== "fake.test" ? other?.(r.method, u) : null;
    if (made != null) return new Response(JSON.stringify(made), { status: 200, headers: { "content-type": "application/json" } });
    if (u.host !== "fake.test") throw new Error(`a suite tried to reach ${u.host}`);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json", "content-range": "0-0/*" } });
    if (u.pathname === "/auth/v1/user") {
      const p = people.find((x) => `Bearer tok-${x.id}` === r.headers.get("authorization"));
      return p ? json({ id: `auth-${p.id}`, email: p.email, aud: "authenticated", role: "authenticated", app_metadata: {}, user_metadata: {}, created_at: "2026-01-01T00:00:00Z" }) : json({ message: "bad token" }, 401);
    }
    if (!u.pathname.startsWith("/rest/v1/")) { writes.push({ table: u.pathname, method: r.method, body: await r.text() }); return json({}); }
    const table = u.pathname.slice("/rest/v1/".length);
    if (r.method !== "GET" && r.method !== "HEAD") { savedAs.push(r.headers.get("authorization")); writes.push({ table, method: r.method, body: JSON.parse((await r.text()) || "null") }); return json([{ id: "1" }], 201); }
    reads.push({ url: r.url, auth: r.headers.get("authorization") });
    let rows: Record<string, unknown>[] = table === "app_users" ? people : tables[table] ?? [];
    for (const [k, v] of u.searchParams) {
      const m = /^(eq|ilike|in)\.(.*)$/.exec(v); if (!m || k === "select") continue;
      const want = m[1] === "in" ? m[2].replace(/[()"]/g, "").split(",") : [m[2].replace(/\\/g, "")];
      rows = rows.filter((x) => want.some((w) => String(x[k]).toLowerCase() === w.toLowerCase()));
    }
    return json((r.headers.get("accept") ?? "").includes("vnd.pgrst.object") ? rows[0] ?? null : rows);
  }) as typeof fetch;
  return { writes, savedAs, reads, clear: () => { writes.length = 0; savedAs.length = 0; reads.length = 0; } };
}
export function checks(name: string) {
  let pass = 0; const fails: string[] = [];
  const yes = (n: string, c: unknown, d = "") => { if (c) { pass++; console.log(`  ok  ${n}`); } else { fails.push(n); console.log(`  XX  ${n} ${d}`); } };
  return { yes, is: (n: string, a: unknown, b: unknown) => yes(n, JSON.stringify(a) === JSON.stringify(b), `\n      got ${JSON.stringify(a)}\n      want ${JSON.stringify(b)}`),
    done: () => { console.log(`\n${name}: ${pass} passed, ${fails.length} failed`); if (fails.length || !pass) process.exit(1); } };
}
