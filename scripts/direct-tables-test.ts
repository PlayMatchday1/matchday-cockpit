/* WHO MAY READ A TABLE STRAIGHT FROM THE BROWSER (Ryan, 2027-01-02). Migration 0303 lets a signed-in person reach a table
 * only when they hold a permission whose pages read it. This derives the other half from the code: every table each page's
 * browser code names, and the permission that opens the page. A page that needs a table its readers could not have fails
 * here, before anybody sees an empty page. It also keeps one-city accounts off every direct read.
 * A file counts when it uses the browser's own connection (lib/supabase), or is handed it (HANDED). Everything else that
 * names a table is server code sharing a file tree with a page. */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { checks } from "./lib-fake-supabase";
const t = checks("direct-tables");
const SRC = resolve("src"), files = (d: string): string[] => readdirSync(d).flatMap((e) => { const p = join(d, e); return statSync(p).isDirectory() ? files(p) : [p]; });
const find = (from: string, s: string) => { const b = s.startsWith("@/") ? join(SRC, s.slice(2)) : s.startsWith(".") ? resolve(dirname(from), s) : null; return b ? [".ts", ".tsx", "/index.ts", "/index.tsx"].map((x) => b + x).find((x) => existsSync(x)) ?? null : null; };
const HANDED = ["mdapiMatchesRead.ts", "matchPnL.ts", "partnerStats.ts", "fieldEconomics.ts"];
const HANDERS = ["useFinanceData.ts", "useMatchData.ts", "useFieldPnL.ts", "RevenueSection.tsx"];
type Info = { imports: string[]; reads: Set<string>; writes: Set<string>; browser: boolean };
const memo = new Map<string, Info>();
function info(f: string): Info {
  const had = memo.get(f); if (had) return had;
  const s = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const imports = [...s.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?!type\b)[^;'"]*?from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|(?:^|\n)import\s+["']([^"']+)["']/g)].map((m) => find(f, m[1] ?? m[2] ?? m[3])).filter((x): x is string => !!x);
  const reads = new Set([...s.replace(/storage\s*\.from\([^)]*\)/g, "").matchAll(/\.from\(\s*["']([a-z_]+)["']/g)].map((m) => m[1]).concat([...s.matchAll(/(?:\.rpc|pagedRpc(?:<[^(]*>)?)\(\s*(?:supabase,\s*)?["']([a-z_0-9]+)["']/g)].map((m) => `${m[1]}()`)));
  const writes = new Set([...s.matchAll(/\.from\(\s*["']([a-z_]+)["'](?:\s+as\s+\w+)?\s*\)\s*\.(insert|update|upsert|delete)\b/g)].flatMap((m) => (m[2] === "upsert" ? ["INSERT", "UPDATE"] : [m[2].toUpperCase()]).map((w) => `${m[1]} ${w}`)));
  const o = { writes, imports: /^["']use server|import "server-only"/m.test(s) ? [] : imports, reads, browser: imports.includes(join(SRC, "lib/supabase.ts")) };
  memo.set(f, o); return o;
}
/** The permission that opens a page: PagePermissionGuard's, by where it is mounted. First match wins. */
const OPENS: [RegExp, string | null][] = [
  [/^\/admin\/finance|^\/admin\/reports/, "finance"], [/^\/data$|^\/docs$|^\/tech|^\/match-ops\/partner-dashboards/, "tech"], [/^\/growth/, "growth"], [/^\/home/, "home"],
  [/^\/lifecycle/, "lifecycle"], [/^\/membership|^\/match-ops\/members/, "membership"], [/^\/match-ops\/(player-chats|match-chats)/, "chats"], [/^\/match-ops/, "matchops"],
];
const ROOT = join(SRC, "app/(internal)");
const saves = new Set<string>();
export const needs = new Map<string, Set<string>>(), why = new Map<string, Set<string>>();
for (const p of files(join(SRC, "app")).filter((f) => /\/(page|layout|template)\.tsx$/.test(f))) {
  // A layout is drawn for everybody under it; the ones at the top are everybody's, so their reads count as "anyone".
  const path = (p.startsWith(ROOT) ? p.slice(ROOT.length) : p.slice(join(SRC, "app").length)).replace(/\/(page|layout|template)\.tsx$/, "") || "/", cap = OPENS.find(([r]) => r.test(path))?.[1] ?? "anyone";
  const seen = new Set<string>(), q = [p]; while (q.length) { const f = q.pop()!; if (seen.has(f) || f.includes("/app/api/")) continue; seen.add(f); q.push(...info(f).imports); }
  const handed = [...seen].some((f) => HANDERS.some((h) => f.endsWith(`/${h}`)));
  for (const f of seen) if (info(f).browser || (handed && HANDED.some((h) => f.endsWith(`/${h}`)))) for (const w of (info(f).writes.forEach((x) => saves.add(x)), info(f).reads)) {
    const r = w;
    (needs.get(r) ?? needs.set(r, new Set()).get(r)!).add(cap); (why.get(r) ?? why.set(r, new Set()).get(r)!).add(`${path} via ${f.split("/").pop()}`);
  }
}
needs.delete("app_users"); // everybody's own row, 0301
if (process.env.SHOW) { for (const [k, v] of [...needs].sort()) console.log(`${k}: ${[...v].sort().join(",")}${v.has("anyone") ? ` <- ${[...why.get(k)!].slice(0, 4).join("; ")}` : ""}`); process.exit(0); }

/* 0303's list, read from the migration itself. */
const sql = readFileSync("supabase/migrations/0303_signed_in_needs_permission.sql", "utf8");
const list = new Map([...sql.matchAll(/^ {2}\('([a-z_]+)', '\{([a-z,]+)\}'\)[,;]$/gm)].map((m) => [m[1], m[2].split(",")]));
const calls = [.../INSERT INTO keep_fn VALUES (.*);/.exec(sql)![1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
const tables = [...needs].filter(([n]) => !n.endsWith("()")), fns = [...needs.keys()].filter((n) => n.endsWith("()")).map((n) => n.slice(0, -2));
t.yes("control: the code was read and the list was read", tables.length > 40 && list.size > 40 && fns.length >= 5, `${tables.length} tables, ${list.size} listed, ${fns.length} functions`);
t.yes("control: Finance is seen reading the transactions, Home its goals", needs.get("fin_txn_daily")?.has("finance") && needs.get("goals")?.has("home"));
t.is("every table a page reads itself is on the list with that page's permission",
  tables.flatMap(([n, caps]) => [...caps].filter((c) => !list.get(n)?.includes(c)).map((c) => `${n} needs ${c}: ${[...why.get(n)!][0]}`)), []);
t.is("no read is in something everybody is drawn, like the top bar", tables.filter(([, c]) => c.has("anyone")).map(([n]) => n), []);
t.is("every database function a page calls is kept", fns.filter((f) => !calls.includes(f)), []);
/* Read live or through another name, so no .from() shows them: the chats subscription, and the view two Finance sums use. */
const UNSEEN = ["crm_assignment_log", "crm_messages", "crm_thread_reads", "crm_threads", "paid_member_subscription"];
t.is("nothing is on the list, or open to a permission, that no page needs",
  [...list].flatMap(([n, caps]) => (UNSEEN.includes(n) ? [] : caps.filter((c) => !needs.get(n)?.has(c)).map((c) => `${n} ${c}`))), []);

/* 0305: what a page saves itself. The ops_plan_* functions save with the caller's rights, so what they touch counts too. */
const keepWrites = new Set([...readFileSync("supabase/migrations/0305_no_unused_writes.sql", "utf8").matchAll(/^ {2}\('([a-z_]+)', '\{([A-Z,]+)\}'\)[,;]$/gm)].flatMap((m) => m[2].split(",").map((w) => `${m[1]} ${w}`)));
const FN_SAVES = ["plan_cities INSERT", "field_goal_rows INSERT", "field_goal_rows UPDATE", "field_goal_rows DELETE", "field_goal_plan INSERT", "field_goal_plan UPDATE", "field_goal_targets UPDATE"];
t.yes("control: pages were seen saving, and the list was read", saves.size > 50 && keepWrites.size > 50, `${saves.size} ${keepWrites.size}`);
t.is("every save a page makes itself is on 0305's list", [...saves].filter((w) => !w.startsWith("app_users ") && !keepWrites.has(w)), []);
t.is("nothing on it that no page saves", [...keepWrites].filter((w) => !saves.has(w) && !FN_SAVES.includes(w)), []);
t.is("no copy of MatchDay can be changed by a sign-in", [...keepWrites].filter((w) => /^(mdapi|stripe|crm)_/.test(w)), []);

/* ONE-CITY ACCOUNTS (Warsaw, the city managers) read no table themselves. The pages they can open: the Match Ops layout's own
 * list for a city manager, the confined rail, the city pages and 2026 Daily Matches. */
const layout = readFileSync("src/app/(internal)/match-ops/layout.tsx", "utf8");
const theirs = [...layout.slice(layout.indexOf("CM_PAGE_PREFIXES"), layout.indexOf("function cityManagerMayOpen")).matchAll(/"(\/match-ops\/[a-z-]+)"/g)].map((m) => m[1])
  .concat("/match-ops/veo", "/match-ops/market-locations", "/match-ops/members", "/city", "/growth/daily-matches");
t.yes("control: their pages were found", theirs.length > 15 && theirs.includes("/match-ops/match-promotion"), theirs.join(" "));
const theirReads = (pages: string[]) => [...why].flatMap(([n, w]) => (n === "app_users" ? [] : [...w].filter((x) => pages.some((p) => x === p || x.startsWith(`${p} `) || x.startsWith(`${p}/`))).map((x) => `${n}: ${x}`)));
t.yes("control: the same search finds Finance's reads", theirReads(["/admin/finance"]).length > 20);
/* 2026 Daily Matches: its rows come from the server, cut to the city. What it touches itself is the editing, which is locked for
 * a one-city account (readOnly), on tables that refuse one anyway (growth_pages_readable, kanban_board_readable). */
t.yes("2026 Daily Matches locks its editing for a one-city account", /const readOnly = isConfined\(appUser\);\s+const locked = busy \|\| readOnly;/.test(readFileSync("src/components/FieldGoals2026.tsx", "utf8")));
t.is("no page a one-city account opens reads a table itself", theirReads(theirs).filter((x) => !x.endsWith("via FieldGoals2026.tsx")), []);
t.done();
