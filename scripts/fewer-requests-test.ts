import "server-only";
/* FEWER DATABASE REQUESTS (Ryan, 2027-01-02), and nothing lost by it. The real log drain route, the real timer helper and
 * the real partner badge route, with no network. */
import { checks, fakeSupabase } from "./lib-fake-supabase";
process.env.HEROKU_DRAIN_PASSWORD = "made-up";
const sb = fakeSupabase([{ id: "a", email: "a@x.test", is_admin: true }]);
const t = checks("fewer-requests");
async function main() {
  const { readFileSync } = await import("node:fs");
  const { POST } = await import("../src/app/api/drains/heroku/[env]/route");
  const src = readFileSync("src/app/api/drains/heroku/[env]/route.ts", "utf8");
  const token = /production: \["(d\.[^"]+)"/.exec(src)?.[1] ?? "";
  t.yes("the pinned token was found", token !== "");
  const frame = (proc: string, msg: string) => { const b = `<190>1 2027-01-02T10:00:00.000000+00:00 host ${proc === "router" ? "heroku" : "app"} ${proc} - ${msg}\n`; return `${Buffer.byteLength(b)} ${b}`; };
  const good = JSON.stringify({ ts: "2027-01-02T10:00:00.000Z", reqId: "r1", method: "GET", path: "/api/v1/matches/50", route: "/api/v1/matches/:id", status: 200, durationMs: 12, userId: 7, errorCode: null, ip: null });
  const send = async (body: string, n: number, id: string, tok = token) => (await POST(new Request("https://x.test/api/drains/heroku/production", { method: "POST", headers: { authorization: `Basic ${Buffer.from("x:made-up").toString("base64")}`, "logplex-drain-token": tok, "logplex-msg-count": String(n), "logplex-frame-id": id }, body }), { params: Promise.resolve({ env: "production" }) })).status;
  const calls = () => sb.writes.filter((w) => w.table === "rpc/app_request_log_ingest").map((w) => JSON.stringify(w.body));
  const noise = frame("router", "at=info method=GET path=/x");
  t.is("two batches with nothing to keep: answered, and no database call", [await send(noise, 1, "f1"), await send(noise + noise, 2, "f2"), calls().length], [200, 200, 0]);
  t.is("a batch with one request to keep: one call, the request in it", [await send(frame("web.1", good) + noise, 2, "f3"), calls().length, calls()[0]?.includes("/api/v1/matches/50")], [200, 1, true]);
  const b = JSON.parse(calls()[0] ?? "{}"), s = (b.p_batch ?? b.p ?? b.payload ?? b) as { msg_count: number; parsed: number; dropped: Record<string, number> };
  t.is("  and it carries the earlier batches' counts: 5 lines in all, 4 of them dropped", [s.msg_count, Object.values(s.dropped).reduce((x, y) => x + y, 0)], [5, 4]);
  await send(frame("web.1", good), 1, "f4");
  const b2 = JSON.parse(calls()[1] ?? "{}"), s2 = (b2.p_batch ?? b2.p ?? b2.payload ?? b2) as typeof s;
  t.is("  counted once: the next batch carries only its own", [s2.msg_count, Object.values(s2.dropped).reduce((x, y) => x + y, 0)], [1, 0]);
  const n = calls().length; await send(noise, 1, "f5", "d.unknown");
  t.is("a drain we have not pinned is still recorded, so it can be", calls().length, n + 1);

  const { pollWhileVisible } = await import("../src/lib/pollWhileVisible");
  const doc = { visibilityState: "hidden" }; Object.assign(globalThis, { document: doc });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let a = 0, c = 0; const s1 = pollWhileVisible(() => a++, 10), s3 = pollWhileVisible(() => c++, 10, 60);
  await wait(200); const hidden = [a, c]; doc.visibilityState = "visible"; await wait(200); s1(); s3(); const after = a; await wait(50);
  t.yes("hidden tab: a plain count does not ask, and one that shows on the tab icon asks slowly", hidden[0] === 0 && hidden[1] >= 1 && hidden[1] <= 4, String(hidden));
  t.yes("  control: looked at, it asks every time, and stops when told to", a >= 8 && a === after, String([a, after]));

  const { GET } = await import("../src/app/api/partner-dashboards/actionable/route");
  const ask = async (q = "", who = "a") => { sb.clear(); const r = await GET(new Request(`https://x.test/api/partner-dashboards/actionable${q}`, { headers: { authorization: `Bearer tok-${who}` } })); return [r.status, sb.reads.some((x) => x.url.includes("/partner_dashboards"))]; };
  t.is("partner badge: worked out once, then kept, and worked out again when told a payment changed", [await ask(), await ask(), await ask("?fresh=1")], [[200, true], [200, false], [200, true]]);
  t.is("  the kept number still needs a sign-in", (await ask("", "nobody"))[0], 401);
  t.done();
}
void main().catch((e) => { console.error(e); process.exit(1); });
