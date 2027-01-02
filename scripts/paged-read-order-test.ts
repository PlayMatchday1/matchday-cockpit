// Offline suite: scripts/run-suites.mjs runs it with NODE_OPTIONS=--conditions=react-server. Set the same to run it by hand.
// PAGED READS MUST SORT ON A UNIQUE KEY (Ryan, 2026-12-07).
//
// WHAT WENT WRONG. PostgREST caps a response at 1,000 rows, so anything larger is read in pages. A
// page break that lands inside a run of rows TIED on the sort column lets Postgres order the tie
// differently for each page: one row is read twice, another never, and the row total is unchanged.
// Field Costs lost Keswick Park's Fri Nov 13 8:00 PM match that way and counted an LBJ match twice
// (docs/matchday-api-facts.md, "A paged read sorted on a non-unique column").
//
// WHY THIS IS A SOURCE SCAN. The flaw lives in the query text sent to the database and shows only
// when a real table happens to put a tie on a page boundary. Nothing inside the gate can observe
// that, so this suite reads source. It is narrowed to the PAIRING that matters (a paged read and
// the columns it sorts on), not to how any one call is written.
//
// THE RULE. Every paged read in src/ must carry .order() calls that include ALL the columns of one
// unique key of its table. UNIQUE_KEYS below is the list, each with where the uniqueness comes
// from. A paged read of a table that is not listed FAILS: add the table with its key, do not guess.
//
// WHAT COUNTS AS PAGED: a query chain that calls .range(), or one handed to selectAll /
// selectAllParallel (lib/supabasePagination), which add the .range() themselves.
//
// CONTROLS. Fixtures prove the scan flags a non-unique sort, a missing sort, a partial composite
// key and an unknown table, and passes the fixed forms; and the scan must find the real reads
// (the Finance loader's two match reads by name), because a scan that finds nothing passes too.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { RPC_ORDER } from "../src/lib/pagedRpc";

let n = 0, failed = 0;
const t = (name: string, fn: () => void) => {
  try { fn(); n += 1; console.log(`  ok ${name}`); }
  catch (e) { failed += 1; console.log(`  FAIL ${name} — ${(e as Error).message.split("\n").slice(0, 40).join("\n")}`); }
};
const must = (cond: unknown, msg: string) => { if (!cond) throw new Error(msg); };

/* Each table or view a paged read touches, with every column set that is unique in it.
 * PK = primary key, UQ = unique constraint or index, in the migration named. VIEW = the view's
 * GROUP BY or the unique key of the one table it selects from. */
export const UNIQUE_KEYS: Record<string, string[][]> = {
  app_push_log: [["id"]], // 0241: id is the primary key
  // MatchDay mirror
  mdapi_matches: [["api_id"]],                                   // PK 0016
  mdapi_match_players: [["api_id"]],                             // PK 0016
  mdapi_users: [["id"]],                                         // PK 0020
  mdapi_subscriptions: [["membership_id"]],                      // PK 0012
  mdapi_subscription_stripe_end: [["membership_id"]],            // PK 0261
  mdapi_promocodes: [["api_id"]],                                // PK 0017
  mdapi_reviews: [["api_id"]],                                   // PK 0011
  review_replies: [["review_id"]],                               // PK 0089
  schedule_master: [["id"]],                                     // PK 0038
  // Chats, logs
  crm_messages: [["id"]],                                        // PK 0029
  crm_threads: [["id"]],                                         // PK 0029
  crm_thread_status_log: [["id"]],                               // PK 0065
  crm_ai_drafts: [["id"]],                                       // PK 0227
  change_log: [["id"]],                                          // PK 0113
  app_request_log: [["id"]],                                     // PK 0257
  telnyx_sms_log: [["id"], ["telnyx_message_id"]],               // PK, UQ 0063
  web_submissions: [["submission_id"]],                          // PK 0153
  // Finance. The fin_* tables marked "live" predate the migrations folder: their key was checked
  // on the live database on 2026-12-07 (row count = distinct count on the column).
  fin_txn: [["id"]],                                             // PK 0196
  fin_txn_daily: [["day", "city", "type", "venue_key", "source"]], // PK 0255
  fin_revenue: [["id"]],                                         // live
  fin_expenses: [["id"]],                                        // live
  fin_manager_pay: [["id"]],                                     // live
  fin_member_spots: [["id"]],                                    // live
  fin_pricing: [["id"]],                                         // live
  fin_venues: [["id"]],                                          // live
  fin_venue_cost_overrides: [["id"]],                            // live
  fin_venue_aliases: [["alias"]],                                // live
  fin_config: [["key"]],                                         // live
  fin_change_log: [["id"]],                                      // live
  fin_venue_fields: [["mdapi_field_id"]],                        // UQ 0041
  manager_gusto_aliases: [["manager_email"]],                    // PK 0083
  stripe_member_invoices: [["invoice_id"]],                      // PK 0236
  stripe_member_unpaid_invoices: [["invoice_id"]],               // PK 0262
  // Meta ads
  fin_meta_ad_spend_daily: [["spend_date", "market_raw", "ad_account_id"]],              // PK 0151
  fin_meta_adset: [["ad_account_id", "adset_id"]],                                       // PK 0184
  fin_meta_adset_daily: [["spend_date", "ad_account_id", "adset_id"]],                   // PK 0184
  fin_meta_adset_market_daily: [["spend_date", "ad_account_id", "adset_id", "market_raw"]], // PK 0184
  fin_meta_install_observations: [["spend_date", "ad_account_id", "adset_id", "observed_at"]], // PK 0187
  fin_meta_billing_charge: [["transaction_id"]],                                         // PK 0212
  // Acquisition
  acq_page_map: [["id"]],                                                                // PK 0203
  acq_gsc_page_daily: [["day", "page_url"]],                                             // PK 0203
  acq_gsc_query_daily: [["day", "page_url", "query"]],                                   // PK 0209
  acq_web_page_daily: [["day", "page_path"]],                                            // PK 0203
  acq_web_store_click_daily: [["day", "page_path", "method", "store", "tag"]],           // PK 0203
  acq_asc_downloads_daily: [                                                             // PK 0211, and 0210 before it
    ["day", "report", "download_type", "source_type", "source_info", "campaign", "territory", "page_type", "page_title"],
    ["day", "report", "download_type", "source_type", "source_info", "campaign", "territory"],
  ],
  // Growth views
  growth_account: [["account_id"]],                              // VIEW 0208: one row per mdapi_users.id
  growth_internal_account: [["user_id"]],                        // VIEW 0208: one row per mdapi_users.id
  growth_participation: [["player_api_id"]],                     // VIEW 0268: one row per mdapi_match_players.api_id
  growth_person_link: [["account_id"]],                          // UQ 0208
  growth_player_profile: [["user_id"]],                          // UQ 0096
  "rpc:growth_cohort_players": [["user_id"]],                    // 0096: rows of growth_player_profile, one per user_id
  growth_registration: [["user_id"]],                            // UQ 0208
  growth_acquisition_daily: [["signup_date", "declared_city_raw"]], // VIEW 0208: GROUP BY 1, 2
  growth_cohort_matrix: [["first_match_month", "age", "city"]],  // UQ 0096 (city NULL = the all-cities row)
  growth_play_dims: [["match_month", "city_identifier", "field_title", "field_id"]], // UQ 0154 = its GROUP BY
  growth_downloads_month: [["month"]],                           // VIEW 0096: GROUP BY 1
  growth_test_fields: [["id"]],                                  // PK 0232
  mdapi_clubs: [["id"]],                                         // PK 0279
  // Competitors
  competitor_captures: [["id"]],                                 // PK 0179
  competitor_facility_supply: [["id"]],                          // PK 0179
  competitor_matches: [["id"]],                                  // PK 0179
  competitor_venues: [["id"]],                                   // PK 0220
  competitor_venue_listings: [["id"]],                           // PK 0220
  churn_player_field: [["person_id", "venue_key"]],              // PK 0264
  player_match_mv: [["spot_api_id"]],                            // UQ 0147
  // Locations, goals
  locations_play_stats: [["player_id"]],                         // PK 0233
  locations_played_fields: [["field_id"]],                       // PK 0233
  player_area_seen: [["player_id"]],                             // PK 0215
  player_area_pass_seen: [["run_id", "player_id"]],              // PK 0218
  field_goal_rows: [["id"]],                                     // PK 0170
  field_goal_targets: [["row_id", "month"]],                     // PK 0170
  field_goal_plan: [["row_id", "plan_year"]],                    // PK 0199
};

/* Paged reads the scan cannot judge from the text, each with the reason it is sound. Keyed
 * "file:table" (table "?" when the table is not a literal). Keep this short. */
export const REVIEWED: Record<string, string> = {
  "src/lib/pagedRpc.ts:?": "the one paged reader of database functions: sorts on RPC_ORDER[fn] and throws for a function with no entry (asserted below)",
  "src/lib/growthFromViews.ts:?": "generic helper selectAll(sb, table, cols, order): sorts on the order its caller passes; every call is checked below",
  "src/lib/lastWeekByCity.ts:?": "the body of all(label, q, orderCol), moved from scripts/last-week-by-city.mts: its three callers sort on api_id, the primary key of mdapi_matches, mdapi_match_players and mdapi_reviews",
  "src/lib/dataRoom.ts:?": "generic helper selectAll(sb, table, cols, order): sorts on the order its caller passes; every call is checked below",
  "src/app/api/growth/competitors/route.ts:?": "generic helper selectAll(sb, table, cols, order): every call is checked below",
  "src/app/api/growth/locations/competitors/route.ts:?": "generic helper all(sb, table, cols, order): every call is checked below",
  "src/lib/freeFirstMatchBuild.ts:?": "generic helper inChunks(sb, table, cols, col, ids, orderKey): every call is checked below",
  "src/app/api/reviews/route.ts:?": "pages ordered(), which is build(...).order(start_date).order(api_id) on mdapi_reviews; api_id is its primary key",
  "src/app/api/lookup/[env]/route.ts:?": "pages named(), which ends .order(first_name).order(last_name).order(id) on mdapi_users; id is its primary key",
  "src/lib/playerProfilesLoad.ts:?": "the body of allRows(make), a pager like selectAll: every query handed to it is checked as a paged read",
  "src/lib/playerCityScope.ts:?": "pages nameQuery(), the same named() builder from the lookup route, sorted first_name, last_name, id",
};

/* Helpers that take the table and its sort as STRINGS: name -> [index of the table argument, index
 * of the sort argument]. The sort may list several columns separated by commas. */
const STRING_PAGERS: Record<string, [number, number]> = { selectAll: [1, 3], all: [1, 3], inChunks: [1, 5] };

/** Calls like selectAll(sb, "table", "cols", "key"): the paged reads the helpers above make. */
export function scanStringCalls(file: string, raw: string): PagedRead[] {
  const text = stripComments(raw);
  const consts = new Map([...text.matchAll(/\bconst\s+([A-Z_0-9]+)\s*=\s*"([a-z_0-9]+)"\s*;/g)].map((m) => [m[1], m[2]] as [string, string]));
  const out: PagedRead[] = [];
  for (const m of text.matchAll(/(?<![\w.])(selectAll|all|inChunks)\s*(?:<[^()]*?>)?\s*\(/g)) {
    if (/function\s*$/.test(text.slice(0, m.index!))) continue;      // the helper's own definition
    const open = m.index! + m[0].length - 1;
    const body = raw.slice(open + 1, closeOf(text, open) - 1);
    // Split the arguments on top-level commas.
    const args: string[] = []; let depth = 0, cur = "", q = "";
    for (let i = 0; i < body.length; i++) {
      const c = body[i];
      if (q) { cur += c; if (c === "\\") cur += body[++i] ?? ""; else if (c === q) q = ""; continue; }
      if (c === '"' || c === "'" || c === "`") { q = c; cur += c; continue; }
      if ("([{".includes(c)) depth++; else if (")]}".includes(c)) depth--;
      if (c === "," && depth === 0) { args.push(cur.trim()); cur = ""; } else cur += c;
    }
    if (cur.trim()) args.push(cur.trim());
    const [ti, oi] = STRING_PAGERS[m[1]];
    const str = (a: string | undefined) => (a && /^"[^"]*"$/.test(a) ? a.slice(1, -1) : a && consts.get(a)) || null;
    const table = str(args[ti]);
    if (!/^[a-z]\w*$/.test(args[0] ?? "") || args[0] === "async" || table == null) continue;   // not (client, "table", ...)
    const order = str(args[oi]);
    out.push({ file, line: text.slice(0, m.index!).split("\n").length, table, orders: order ? order.split(",").map((x) => x.trim()) : [], dynamicOrder: order == null, via: `${m[1]}()`, end: -1 });
  }
  return out;
}

export type PagedRead = { file: string; line: number; table: string; orders: string[]; dynamicOrder: boolean; via: string; end: number };

/** How many lines may sit between a query and the .range() that pages it. */
const MAX_GAP = 40;

/** Blank out comments (keeping newlines and offsets) so text in a comment is never read as a query. */
export function stripComments(src: string): string {
  const out = src.split("");
  let i = 0;
  const blank = (a: number, b: number) => { for (let k = a; k < b; k++) if (out[k] !== "\n") out[k] = " "; };
  while (i < src.length) {
    const c = src[i], d = src[i + 1];
    if (c === "/" && d === "/") { const e = src.indexOf("\n", i); const end = e < 0 ? src.length : e; blank(i, end); i = end; continue; }
    if (c === "/" && d === "*") { const e = src.indexOf("*/", i + 2); const end = e < 0 ? src.length : e + 2; blank(i, end); i = end; continue; }
    if (c === '"' || c === "'" || c === "`") {
      let k = i + 1;
      while (k < src.length && src[k] !== c) { if (src[k] === "\\") k++; if (c !== "`" && src[k] === "\n") break; k++; }
      i = k + 1; continue;
    }
    i++;
  }
  return out.join("");
}

const PAGERS = /\b(selectAll|selectAllParallel|allRows)\s*(?:<[^()]*?>)?\s*\(/g;

/** Index just past the paren that closes the one opened at `open`. */
function closeOf(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      let k = i + 1;
      while (k < text.length && text[k] !== c) { if (text[k] === "\\") k++; k++; }
      i = k; continue;
    }
    if (c === "(") depth++;
    else if (c === ")") { depth--; if (depth === 0) return i + 1; }
  }
  return text.length;
}

export function scanSource(file: string, raw: string): PagedRead[] {
  const text = stripComments(raw);
  const pagerSpans: [number, number][] = [];
  for (const m of text.matchAll(PAGERS)) {
    const open = m.index! + m[0].length - 1;
    pagerSpans.push([open, closeOf(text, open)]);
  }
  // A query starts at .from("table") or .rpc("fn"); an rpc is judged as the table "rpc:fn".
  const froms = [...text.matchAll(/\.(from|rpc)\(\s*(?:(["'`])([A-Za-z_0-9]+)\2|([^,)]*?))\s*[,)]/g)]
    .filter((m) => !/\bArray$/.test(text.slice(0, m.index!)));        // Array.from() is not a query
  const out: PagedRead[] = [];
  froms.forEach((m, idx) => {
    const start = m.index!;
    const nextFrom = idx + 1 < froms.length ? froms[idx + 1].index! : text.length;
    const span = pagerSpans.filter(([a, b]) => a < start && start < b).sort((x, y) => (x[1] - x[0]) - (y[1] - y[0]))[0];
    let chain: string;
    if (span) {
      // Handed to a pager: the whole call, unless a second query starts inside it first.
      const inside = froms.filter((f) => f.index! > span[0] && f.index! < span[1]);
      chain = inside.length > 1 ? text.slice(start, Math.min(span[1], nextFrom)) : text.slice(span[0], span[1]);
    } else {
      // Otherwise: from the query to the first .range() after it, before the next query starts and
      // within MAX_GAP lines. A builder may be assembled over several statements before it is paged.
      const r = text.slice(start, nextFrom).search(/\.range\(/);
      if (r < 0) return;
      const rangeAt = start + r;
      if (text.slice(start, rangeAt).split("\n").length > MAX_GAP) return;
      chain = text.slice(start, closeOf(text, rangeAt + ".range".length));
    }
    if (/head\s*:\s*true/.test(chain)) return;                       // a count, no rows
    const orderCalls = [...chain.matchAll(/\.order\(\s*([^,)]*)/g)].map((x) => x[1].trim());
    const lit = orderCalls.map((a) => /^(["'`])([A-Za-z_0-9]+)\1$/.exec(a)?.[2] ?? null);
    out.push({
      file, line: text.slice(0, start).split("\n").length,
      table: m[3] ? (m[1] === "rpc" ? `rpc:${m[3]}` : m[3]) : "?",
      orders: lit.filter((x): x is string => x != null),
      dynamicOrder: lit.some((x) => x == null),
      via: span ? "selectAll" : ".range()",
      end: start + chain.length,
    });
  });
  return out;
}

/** Why this read is unsound, or null when it sorts on a unique key. */
export function verdict(r: PagedRead, keys: Record<string, string[][]> = UNIQUE_KEYS, reviewed: Record<string, string> = REVIEWED): string | null {
  if (reviewed[`${r.file}:${r.table}`]) return null;
  if (r.table === "?") return "the table is not a literal, so the sort cannot be checked (list it in REVIEWED with the reason)";
  const ks = keys[r.table];
  if (!ks) return `table ${r.table} has no entry in UNIQUE_KEYS (add its unique key, with where it comes from)`;
  if (ks.some((k) => k.every((c) => r.orders.includes(c)))) return null;
  const want = ks.map((k) => k.join(" + ")).join("  or  ");
  return r.orders.length === 0
    ? `no .order() at all; sort on ${want}`
    : `sorted on ${r.orders.join(", ")} only, which is not unique; add ${want}`;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(f)) out.push(p);
  }
  return out;
}

/** A .range() the scan could not tie to a query: built in another function, or too far above. */
export function looseRanges(file: string, raw: string, reads: PagedRead[] = scanSource(file, raw)): { file: string; line: number }[] {
  const text = stripComments(raw);
  const out: { file: string; line: number }[] = [];
  for (const m of text.matchAll(/\.range\(/g)) {
    const at = m.index!;
    const owned = reads.some((r) => r.via === ".range()" && closeOf(text, at + ".range".length) === r.end);
    if (!owned) out.push({ file, line: text.slice(0, at).split("\n").length });
  }
  return out;
}

function main() {
  const files = walk("src");
  const reads: PagedRead[] = [];
  const loose: { file: string; line: number }[] = [];
  for (const f of files) {
    const raw = readFileSync(f, "utf8");
    if (!/\.range\(|selectAll/.test(raw)) continue;
    if (f.endsWith("lib/supabasePagination.ts")) continue;            // the pagers themselves
    const found = scanSource(f, raw);
    reads.push(...found, ...scanStringCalls(f, raw));
    loose.push(...looseRanges(f, raw, found));
  }
  if (process.env.LIST) {
    for (const r of reads) console.log(`${verdict(r) ? "BAD" : "ok "}\t${r.table}\t${r.orders.join(",") || "NONE"}${r.dynamicOrder ? ",<dynamic>" : ""}\t${r.via}\t${r.file}:${r.line}`);
    for (const l of loose) console.log(`LOOSE\t${l.file}:${l.line}`);
    return;
  }

  // ── controls on fixtures ────────────────────────────────────────────────────────────────────
  const K = { t_match: [["api_id"]], t_daily: [["day", "page"]] };
  const one = (src: string) => { const r = scanSource("fixture.ts", src); must(r.length === 1, `expected 1 paged read, found ${r.length}`); return r[0]; };
  t("control: a selectAll read sorted on a non-unique column alone is flagged", () => {
    const r = one(`const a = await selectAll<Row>(() => sb.from("t_match").select("api_id").gte("start_date", x).order("start_date"));`);
    must(/not unique/.test(verdict(r, K, {}) ?? ""), `verdict was ${verdict(r, K, {})}`);
  });
  t("control: the same read with the unique tiebreak passes", () => {
    const r = one(`const a = await selectAll<Row>(() => sb.from("t_match").select("api_id").order("start_date").order("api_id"));`);
    must(verdict(r, K, {}) === null, `verdict was ${verdict(r, K, {})}`);
  });
  t("control: a .range() loop with no sort is flagged", () => {
    const r = one(`for (let f = 0; ; f += 1000) { const { data } = await sb.from("t_match").select("api_id").eq("x", 1).range(f, f + 999); }`);
    must(/no \.order\(\)/.test(verdict(r, K, {}) ?? ""), `verdict was ${verdict(r, K, {})}`);
  });
  t("control: half of a two-column key is flagged, the whole key passes", () => {
    const half = one(`await sb.from("t_daily").select("*").order("day").range(a, b);`);
    const whole = one(`await sb.from("t_daily").select("*").order("day").order("page", { ascending: true }).range(a, b);`);
    must(verdict(half, K, {}) !== null, "half a key passed");
    must(verdict(whole, K, {}) === null, `whole key failed: ${verdict(whole, K, {})}`);
  });
  t("control: a paged read of a table with no listed key is flagged", () => {
    const r = one(`await sb.from("t_unknown").select("*").order("id").range(a, b);`);
    must(/no entry in UNIQUE_KEYS/.test(verdict(r, K, {}) ?? ""), `verdict was ${verdict(r, K, {})}`);
  });
  t("control: a sort applied after a wrapper, inside selectAll, is seen", () => {
    const r = one(`const m = await selectAll<R>(() => { const q = sb.from("t_match").select("a"); return (c ? q.eq("c", c) : q).order("api_id"); });`);
    must(verdict(r, K, {}) === null, `verdict was ${verdict(r, K, {})}`);
  });
  t("control: an unpaged read, a count and a commented-out query are not paged reads", () => {
    const r = scanSource("fixture.ts", `
      const a = await sb.from("t_match").select("*").order("start_date").limit(5);
      const b = await sb.from("t_match").select("*", { count: "exact", head: true }).range(0, 0);
      // const c = await sb.from("t_match").select("*").range(0, 999);
    `);
    must(r.length === 0, `found ${r.length}`);
  });
  t("control: a .range() on a query built in another statement is reported", () => {
    const l = looseRanges("fixture.ts", `const q = build();\nconst page = await q.range(0, 999);`);
    must(l.length === 1, `found ${l.length}`);
  });

  // ── the real tree ───────────────────────────────────────────────────────────────────────────
  t(`the scan finds the paged reads (${reads.length} in ${files.length} files)`, () => {
    must(reads.length >= 100, `only ${reads.length} paged reads found; the scan is not reading the tree`);
    const fin = reads.filter((r) => r.file.endsWith("lib/useFinanceData.ts") && r.table === "mdapi_matches");
    must(fin.length === 2, `the Finance loader's two match reads: found ${fin.length}`);
    must(fin.every((r) => r.orders.join(",") === "start_date,api_id"), `the Finance loader sorts on ${fin.map((r) => r.orders.join(",")).join(" / ")}`);
  });
  t("every paged read sorts on a unique key of its table", () => {
    const bad = reads.map((r) => ({ r, why: verdict(r) })).filter((x) => x.why);
    must(bad.length === 0, `${bad.length} paged read(s) can skip and repeat rows:\n` + bad.map((x) => `    ${x.r.file}:${x.r.line}  ${x.r.table}: ${x.why}`).join("\n"));
  });
  t("no .range() on a query built somewhere the scan cannot see", () => {
    const bad = loose.filter((l) => !REVIEWED[`${l.file}:?`]);
    must(bad.length === 0, `${bad.length} .range() call(s) on a query built in another statement (sort it on a unique key, then list the file in REVIEWED as "file:?"):\n` + bad.map((l) => `    ${l.file}:${l.line}`).join("\n"));
  });
  t("the string-argument helpers' calls are found, and a bad one is flagged", () => {
    const calls = reads.filter((r) => r.via.endsWith("()"));
    must(calls.length >= 15, `only ${calls.length} helper calls found`);
    const bad = scanStringCalls("fixture.ts", `const a = await selectAll<R>(sb, "t_match", "api_id, start_date", "start_date");`);
    must(bad.length === 1 && verdict(bad[0], K, {}) !== null, "a helper call sorted on a non-unique column passed");
    const good = scanStringCalls("fixture.ts", `const T = "t_daily";\nconst a = await all<R>(sb, T, "*", "day,page");`);
    must(good.length === 1 && verdict(good[0], K, {}) === null, `a helper call sorted on the whole key failed: ${good[0] && verdict(good[0], K, {})}`);
  });
  t("every paged database function read goes through pagedRpc and names a function with a listed sort", () => {
    let calls = 0;
    const bad: string[] = [];
    for (const f of files) {
      const text = stripComments(readFileSync(f, "utf8"));
      for (const m of text.matchAll(/\bpagedRpc\s*(?:<[^()]*?>)?\s*\(\s*(?:\w+\s*,\s*)?(["'])(\w+)\1/g)) {
        calls += 1;
        if (!RPC_ORDER[m[2]]) bad.push(`${f}: ${m[2]}`);
      }
    }
    must(calls >= 5, `only ${calls} pagedRpc calls found`);
    must(bad.length === 0, `functions with no sort in RPC_ORDER: ${bad.join(", ")}`);
    must(Object.values(RPC_ORDER).every((k) => k.length > 0), "an RPC_ORDER entry is empty");
  });
  t("every REVIEWED entry still names a paged read", () => {
    const live = new Set([...reads.map((r) => `${r.file}:${r.table}`), ...loose.map((l) => `${l.file}:?`)]);
    const dead = Object.keys(REVIEWED).filter((k) => !live.has(k));
    must(dead.length === 0, `stale REVIEWED entries: ${dead.join(", ")}`);
  });

  console.log(`\n${n} passed, ${failed} failed`);
  if (failed > 0 || n === 0) process.exit(1);
}

main();
