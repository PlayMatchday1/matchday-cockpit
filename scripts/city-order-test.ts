// Offline suite: scripts/run-suites.mjs runs it with NODE_OPTIONS=--conditions=react-server. Set the same to run it by hand.
// CITY ORDER — every city list in Clubhouse is alphabetical by the name shown (Ryan, 2026-12-04).
//
// TWO HALVES.
//   (a) RUNTIME. Every shared list and every ordering helper a page draws its cities from, asserted
//       on the values it computes: types.CITIES, VISIBLE_CITIES, CITY_DISPLAY_ORDER, CITY_SCOPES,
//       KNOWN_CITY_CODES, CITY_STACK_ORDER, the Applications chips, Field Ops' groups, and the
//       comparator itself (All first, Unknown last).
//   (b) SOURCE SCAN. A page that renders a city list from a literal of its own is not observable
//       inside the gate (it needs a browser and a login), so this one part reads source text: every
//       array literal in src/ whose members are string literals naming two or more DIFFERENT cities
//       must be in city order. That is what stops a new page shipping its own launch-order list. It
//       carries a positive control (a fixture out of order IS flagged, and the scan does find the
//       real lists) because a scan that matches nothing passes too.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

let n = 0, failed = 0;
const t = (name: string, fn: () => void) => {
  try { fn(); n += 1; console.log(`  ok ${name}`); }
  catch (e) { failed += 1; console.log(`  FAIL ${name} — ${(e as Error).message.split("\n")[0]}`); }
};

/* Every spelling of a city a list may show, to the city it is. Codes sort the same way as the
 * names (ATL ATX DFW ELP HOU OKC PHL SATX STL WAW), so a code list and a name list are judged by
 * the same comparator. */
const CITY_TOKENS: Record<string, string> = {
  Atlanta: "ATL", ATL: "ATL",
  Austin: "ATX", ATX: "ATX",
  Dallas: "DFW", "Dallas / Fort Worth": "DFW", DFW: "DFW",
  "El Paso": "ELP", ELP: "ELP",
  Houston: "HOU", HOU: "HOU", HTX: "HOU",
  OKC: "OKC", "Oklahoma City": "OKC",
  Philadelphia: "PHL", PHL: "PHL",
  "San Antonio": "SATX", SATX: "SATX",
  "St. Louis": "STL", "St Louis": "STL", STL: "STL",
  Warsaw: "WAW", WAW: "WAW",
};

type Finding = { file: string; line: number; labels: string[] };

/* Array literals whose elements are ONLY string literals (comments allowed). Nested brackets end
 * the match, so an array of tuples or objects is not read as one list. */
const ARRAY_OF_STRINGS = /\[\s*((?:(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(?:"[^"\n]*"|'[^'\n]*')\s*(?:,\s*(?:(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(?:"[^"\n]*"|'[^'\n]*')\s*)*,?\s*(?:(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*)\]/g;

function scanText(file: string, text: string, isOrdered: (l: string[]) => boolean): { lists: number; findings: Finding[] } {
  let lists = 0;
  const findings: Finding[] = [];
  for (const m of text.matchAll(ARRAY_OF_STRINGS)) {
    const body = m[1].replace(/\/\/[^\n]*\n|\/\*[\s\S]*?\*\//g, "");
    const strs = [...body.matchAll(/"([^"\n]*)"|'([^'\n]*)'/g)].map((x) => x[1] ?? x[2]);
    const cityLabels = strs.filter((s) => s in CITY_TOKENS);
    if (new Set(cityLabels.map((s) => CITY_TOKENS[s])).size < 2) continue;
    lists += 1;
    if (!isOrdered(cityLabels)) {
      findings.push({ file, line: text.slice(0, m.index).split("\n").length, labels: cityLabels });
    }
  }
  return { lists, findings };
}

/* Not pages: suites and fixtures for them iterate cities in whatever order a case needs. */
const SKIP = /(\.test\.tsx?|[-.]test\.tsx?|finance-test\.ts)$/;
function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e) && !SKIP.test(e)) out.push(p);
  }
  return out;
}

async function main() {
  const order  = await import("../src/lib/cityOrder");
  const types  = await import("../src/lib/types");
  const fstats = await import("../src/lib/financeStats");
  const scope  = await import("../src/lib/cityScope");
  const norm   = await import("../src/lib/cityNormalization");
  const colors = await import("../src/lib/cityColors");
  const webs   = await import("../src/lib/webSubmissions");
  const apps   = await import("../src/lib/applicationsModel");
  const fops   = await import("../src/lib/fieldOpsCities");
  const mm     = await import("../src/lib/matchManagers");
  const { compareCityLabels, isCityOrdered, sortCities, CITY_ORDER } = order;

  // ── the comparator ─────────────────────────────────────────────────────────────────────────
  t("the order Ryan gave is the order compareCityLabels produces", () =>
    assert.deepEqual(
      sortCities(["St. Louis", "OKC", "Houston", "San Antonio", "Atlanta", "Philadelphia", "El Paso", "Dallas", "Austin"]),
      ["Atlanta", "Austin", "Dallas", "El Paso", "Houston", "OKC", "Philadelphia", "San Antonio", "St. Louis"]));
  t("POSITIVE CONTROL: Slate Review's old tab order is NOT ordered", () =>
    assert.equal(isCityOrdered(["Austin", "Dallas", "Houston", "San Antonio", "Atlanta", "St. Louis", "OKC", "Philadelphia"]), false));
  t("an All option stays first, Unknown / Unassigned / No city go last", () =>
    assert.deepEqual(
      sortCities(["Unknown", "Houston", "All cities", "Austin", "No city", "Unassigned"]),
      ["All cities", "Austin", "Houston", "No city", "Unassigned", "Unknown"]));
  t("codes sort in the same order as the names they stand for", () => {
    const codes = ["ATL", "ATX", "DFW", "ELP", "HOU", "OKC", "PHL", "SATX", "STL"];
    assert.deepEqual(sortCities([...codes].reverse()), codes);
    assert.deepEqual(codes.map((c) => norm.KNOWN_CITY_CODES.includes(c as never) ? c : null), codes);
  });
  t("sortCities sorts objects by their label and does not change the input", () => {
    const rows = [{ n: "Houston" }, { n: "Atlanta" }];
    assert.deepEqual(sortCities(rows, (r) => r.n).map((r) => r.n), ["Atlanta", "Houston"]);
    assert.equal(rows[0].n, "Houston");
  });

  // ── the shared lists ───────────────────────────────────────────────────────────────────────
  t("CITY_ORDER is in order", () => assert.equal(isCityOrdered([...CITY_ORDER]), true));
  t("types.CITIES IS CITY_ORDER (one list, not a copy)", () => assert.equal(types.CITIES, CITY_ORDER));
  t("financeStats.CITY_DISPLAY_ORDER IS CITY_ORDER", () => assert.equal(fstats.CITY_DISPLAY_ORDER, CITY_ORDER));
  t("VISIBLE_CITIES is in order", () => assert.equal(isCityOrdered([...types.VISIBLE_CITIES]), true));
  t("CITY_SCOPES is in order by the name shown", () => assert.equal(isCityOrdered(scope.CITY_SCOPES.map((c) => c.name)), true));
  t("KNOWN_CITY_CODES is in order", () => assert.equal(isCityOrdered([...norm.KNOWN_CITY_CODES]), true));
  t("CITY_STACK_ORDER (chart legends) is in order, Unknown last", () => {
    assert.equal(isCityOrdered([...colors.CITY_STACK_ORDER]), true);
    assert.equal(colors.CITY_STACK_ORDER[colors.CITY_STACK_ORDER.length - 1], colors.UNKNOWN_CITY);
  });
  t("Applications city chips are in order by the name each chip shows", () =>
    assert.equal(isCityOrdered(webs.CITY_ORDER.map((c) => apps.CITY_NAMES[c] ?? c)), true));
  t("Field Ops city groups come out in order from any input order", () =>
    assert.deepEqual(fops.orderedCityGroups(["St. Louis", null, "Austin", "Philadelphia", "Atlanta", "Austin", ""]),
      ["Atlanta", "Austin", "Philadelphia", "St. Louis"]));
  t("Field Ops' Add venue cities come out in order, Warsaw still left off", () =>
    assert.deepEqual(fops.venueFormCities([{ abbr: "STL", display: "St. Louis" }, { abbr: "WAW", display: "Warsaw" }, { abbr: "ATL", display: "Atlanta" }]),
      ["Atlanta", "St. Louis"]));

  t("Match managers' city chips are alphabetical, not by count", () => {
    const p = (label: string) => ({ userId: 1, name: "x", email: null, relay: false, phone: null, cities: [{ cityId: 1, label }], matchesRun: 0, lastMatch: null });
    const c = mm.counts([p("St. Louis"), p("Austin"), p("St. Louis"), p("St. Louis"), p("Atlanta")]);
    assert.deepEqual(c.byCity.map((x) => x.label), ["Atlanta", "Austin", "St. Louis"]);
    assert.equal(c.byCity[2].n, 3);
  });

  // ── the source scan ────────────────────────────────────────────────────────────────────────
  const order_ = (l: string[]) => isCityOrdered(l);
  t("POSITIVE CONTROL: the scan flags an out-of-order literal", () => {
    const fx = `const X = [\n  "Austin", // HQ\n  "Dallas",\n  'Atlanta',\n];\nconst Y = ["Houston", "HOU"];\nconst Z = [["Austin", 1]];`;
    const r = scanText("fixture.ts", fx, order_);
    assert.equal(r.lists, 1, "one list of two or more cities (Y is one city twice, Z is tuples)");
    assert.equal(r.findings.length, 1);
    assert.equal(r.findings[0].line, 1);
  });
  t("POSITIVE CONTROL: the scan accepts an ordered literal", () =>
    assert.equal(scanText("fixture.ts", `["ATL", "ATX", "DFW"]`, order_).findings.length, 0));

  const files = walk("src");
  let lists = 0;
  const findings: Finding[] = [];
  for (const f of files) {
    const r = scanText(f, readFileSync(f, "utf8"), order_);
    lists += r.lists;
    findings.push(...r.findings);
  }
  t("POSITIVE CONTROL: the scan finds the real lists (cityOrder.ts at least)", () => {
    assert.ok(files.some((f) => f.endsWith("cityOrder.ts")), "cityOrder.ts was walked");
    assert.ok(lists >= 2, `found ${lists} city lists in ${files.length} files`);
  });
  t(`no array literal in src/ lists cities out of order (${lists} lists, ${files.length} files)`, () =>
    assert.equal(findings.length, 0, findings.map((x) => `${x.file}:${x.line} [${x.labels.join(", ")}]`).join("; ")));

  console.log(`\n${n} passed, ${failed} failed`);
  if (failed > 0 || n === 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
