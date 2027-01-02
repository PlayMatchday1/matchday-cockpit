/* READS AND SAVES MOVED OFF THE BROWSER'S OWN DATABASE RIGHTS (Ryan, 2027-01-02), before the migrations that take those
 * rights away. 1. Cancel history: the packed form gives the same chips and the same heatmap as the bookings did, and a
 * one-city account gets its own city. 2. Review reply marks: a one-city account sees and changes only its own city's.
 * 3. A sync an admin starts is saved by the server, never with the admin's own sign-in. Offline: made-up people and rows. */
for (const k of Object.keys(process.env)) if (/^(MATCHDAY|STRIPE|CRON|GOOGLE|FIREBASE|APPLE|MIST)/.test(k)) delete process.env[k];
process.env.SYNC_LOG_LOCAL = "1"; // the log row is a save too; it goes to the made-up database
import { checks, fakeSupabase } from "./lib-fake-supabase";
import { packHistory, unpackHistory } from "../src/lib/cancelHistory";
import { getCancelPatterns } from "../src/lib/cancelPatterns";
import { getCancelHeatmap } from "../src/lib/cityStats";
import type { JoinedMatchPlayerRow, ScheduledMatch } from "../src/lib/mdapiMatchesRead";

const t = checks("server-reads");
const people = [
  { id: "admin", email: "admin@x.test", is_admin: true },
  { id: "ops", email: "ops@x.test", can_access_matchops: true },
  { id: "cm", email: "cm@x.test", is_city_manager: true, can_access_matchops: true, can_access_growth: true, city_identifier: "ATX" },
  { id: "waw", email: "waw@x.test", can_access_matchops: true, can_access_chats: true, city_identifier: "WAW" },
  { id: "none", email: "none@x.test" },
];
const mark = (id: number) => ({ review_id: id, replied_at: "2026-12-30T00:00:00Z", replied_by: "ops", kind: "replied", note: null });
const sb = fakeSupabase(people, undefined, {
  review_replies: [mark(1), mark(2), mark(3)],
  mdapi_reviews: [{ api_id: 1, city_name: "Austin" }, { api_id: 2, city_name: "Warsaw" }, { api_id: 3, city_name: "Houston" }],
});
const ask = (path: string, who: string, method = "GET", body?: unknown) => new Request(`https://x.test${path}`, { method, headers: { Authorization: `Bearer tok-${who}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });

async function main() {
  console.log("\nCancel history: the same answers without the bookings");
  {
    const now = new Date(2026, 11, 30, 12), rows: JoinedMatchPlayerRow[] = [], scheduledMatches: ScheduledMatch[] = [];
    let seed = 7; const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let day = -40; day < 5; day++) for (const field of ["NEMP", "Hattrick T.", "STAR"]) for (const h of [19, 20]) {
      const matchStart = new Date(2026, 11, 30 + day, h, 30), matchCanceled = rnd(4) === 0, city = field === "STAR" ? "San Antonio" : "Austin";
      scheduledMatches.push({ city, field, matchStart, matchCanceled });
      for (let i = rnd(6); i > 0; i--) rows.push({ city, field, matchStart, matchCanceled, playerCanceledAt: rnd(3) ? null : matchStart, email: "p@x.test" } as JoinedMatchPlayerRow);
    }
    const sent = JSON.parse(JSON.stringify(packHistory({ rows, scheduledMatches }))), back = unpackHistory(sent);
    const al = new Map([["STAR", "STAR Soccer"]]);
    const chips = (r: typeof back.rows, s: ScheduledMatch[]) => getCancelPatterns(r, al, "patterns", now, s);
    const heat = (r: typeof back.rows, s: ScheduledMatch[], all: boolean) => getCancelHeatmap(r, "Austin", 8, now, { includeAllSlots: all, scheduled: s });
    const sorted = (x: unknown) => JSON.stringify(x, (_, v) => (Array.isArray(v) && v[0] && typeof v[0] === "object" && "field" in v[0] ? [...v].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) : v));
    const a = chips(rows, scheduledMatches);
    t.yes("control: the made-up weeks have cancelled slots", a.totalSlots > 5, String(a.totalSlots));
    t.is("the n of 4 chips are the same", sorted(chips(back.rows, back.scheduledMatches)), sorted(a));
    t.is("the cancelled heatmap is the same", sorted(heat(back.rows, back.scheduledMatches, false)), sorted(heat(rows, scheduledMatches, false)));
    t.is("the full heatmap, kept spots included, is the same", sorted(heat(back.rows, back.scheduledMatches, true)), sorted(heat(rows, scheduledMatches, true)));
    t.yes("control: the bookings carried an email, and nothing sent does", JSON.stringify(rows).includes("@") && !JSON.stringify(sent).includes("@"));
  }
  const ch = await import("../src/app/api/matchops/cancel-history/route");
  const cities = async (who: string, extra = "") => {
    sb.clear();
    const r = await ch.GET(ask(`/api/matchops/cancel-history?from=2026-11-25&to=2026-12-30${extra}`, who));
    return { status: r.status, city: sb.reads.filter((x) => x.url.includes("/mdapi_matches")).map((x) => new URL(x.url).searchParams.get("city_identifier")) };
  };
  t.is("ops reads every city", await cities("ops"), { status: 200, city: [null] });
  t.is("ops can pick one", await cities("ops", "&city=Dallas"), { status: 200, city: ["eq.DFW"] });
  t.is("an Austin manager gets Austin without asking", await cities("cm"), { status: 200, city: ["eq.ATX"] });
  t.is("...and is refused another city", await cities("cm", "&city=Houston"), { status: 403, city: [] });
  t.is("somebody with no Match Ops is refused", (await cities("none")).status, 403);
  t.is("a year at once is refused", (await ch.GET(ask("/api/matchops/cancel-history?from=2026-01-01&to=2026-12-30", "ops"))).status, 400);

  console.log("\nReview reply marks");
  const rr = await import("../src/app/api/reviews/replies/route");
  const seen = async (who: string) => { const r = await rr.GET(ask("/api/reviews/replies", who)); return r.status === 200 ? ((await r.json()).replies as { review_id: number }[]).map((x) => x.review_id) : r.status; };
  t.is("an admin sees every mark", await seen("admin"), [1, 2, 3]);
  t.is("an Austin manager sees Austin's", await seen("cm"), [1]);
  t.is("Warsaw sees Warsaw's", await seen("waw"), [2]);
  t.is("somebody with no Match Ops sees none", await seen("none"), 403);
  const set = async (who: string, id: number, method: "POST" | "DELETE" = "POST") => { sb.clear(); const r = await rr[method](ask("/api/reviews/replies", who, method, { reviewId: id, kind: "replied", replied_by: "somebody-else" })); return { status: r.status, by: sb.writes.map((w) => (w.body as { replied_by?: string } | null)?.replied_by ?? w.method) }; };
  t.is("Warsaw marks its own review, in its own name", await set("waw", 2), { status: 200, by: ["waw"] });
  t.is("...and cannot mark Austin's", await set("waw", 1), { status: 403, by: [] });
  t.is("...or undo Houston's", await set("waw", 3, "DELETE"), { status: 403, by: [] });
  t.is("control: an admin can undo it", await set("admin", 3, "DELETE"), { status: 200, by: ["DELETE"] });

  console.log("\nA sync an admin starts is saved by the server");
  const quiet = [console.error, console.warn, console.log]; 
  for (const name of ["matches", "subscriptions", "promocodes", "stripe", "snapshots", "cron"]) {
    const { POST } = await import(`../src/app/api/sync/${name}/route`);
    const run = async (who: string) => { sb.clear(); console.error = console.warn = console.log = () => {}; try { return (await POST(ask(`/api/sync/${name}`, who, "POST", {}))).status as number; } catch { return 500; } finally { [console.error, console.warn, console.log] = quiet; } };
    t.is(`${name}: somebody who is not an admin is refused`, [await run("ops"), sb.savedAs.length], [403, 0]);
    await run("admin");
    const own = [...sb.savedAs, ...sb.reads.filter((r) => !r.url.includes("/app_users")).map((r) => r.auth)].filter((a) => a !== "Bearer suite-secret");
    t.yes(`${name}: every read and save is the server's`, sb.savedAs.length + sb.reads.length > 1 && own.length === 0, `${sb.savedAs.length} saves, ${own.length} as the person`);
  }
  t.done();
}
void main().then(() => process.exit(0));
