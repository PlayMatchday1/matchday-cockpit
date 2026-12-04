// Offline suite: scripts/run-suites.mjs runs it with NODE_OPTIONS=--conditions=react-server. Set the same to run it by hand.
/* REVIEWS: THE CITY SCOPE, AND THE ROW FILTER THAT WAS EATING A WHOLE CITY.
 *
 * WHAT HAPPENED. A Warsaw operator's Reviews page showed 0 everywhere. The route was innocent:
 * /api/reviews returned HTTP 200 with all 51 Warsaw rows, correctly scoped. The client then threw
 * every one of them away in reviewsData.ts, because it required normalizeCity(city_name) to be
 * non-null and CSV_TO_COCKPIT_CITY has no Warsaw entry. The admin lost the same 51 silently.
 *
 * Two properties are asserted here and they pull in opposite directions, which is the point:
 *   - a scope that maps to NO city name must return NOTHING (never everything);
 *   - a city name the cockpit map has never heard of must NOT be dropped.
 */
import { readFileSync } from "node:fs";
import { rawCityNamesFor } from "../src/app/api/reviews/route";
import { canonCity } from "../src/lib/reviewsDerive";
import { normalizeCity } from "../src/lib/cityMap";
import { cityNameFor } from "../src/lib/cityScope";
import { universeFor } from "../src/app/api/reviews/pulse/route";
import { resolvePeriod, pulse, type PRow } from "../src/lib/reviewsPulse";

let pass = 0; const fails: string[] = [];
const ok = (m: string) => { pass++; console.log(`  ✓ ${m}`); };
const bad = (m: string, d = "") => { fails.push(`${m}${d ? ` — ${d}` : ""}`); console.log(`  ✗ ${m}${d ? ` — ${d}` : ""}`); };
const is = (m: string, got: unknown, want: unknown) =>
  JSON.stringify(got) === JSON.stringify(want) ? ok(m) : bad(m, `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
const yes = (m: string, c: boolean, d = "") => (c ? ok(m) : bad(m, d));

console.log("\nThe scope resolves, including for the city cityMap has never heard of");
is("WAW resolves to the stored spelling", rawCityNamesFor("WAW"), ["Warsaw"]);
is("...which is what mdapi_reviews actually stores", cityNameFor("WAW"), "Warsaw");
for (const [id, want] of [["ATX", ["Austin"]], ["HOU", ["Houston"]], ["SATX", ["San Antonio"]],
                          ["STL", ["St. Louis"]], ["ATL", ["Atlanta"]], ["OKC", ["Oklahoma City"]],
                          ["DFW", ["Dallas / Fort Worth"]]] as [string, string[]][]) {
  is(`${id} still resolves as before`, rawCityNamesFor(id), want);
}
/* THE PROPERTY THAT MUST SURVIVE ANY FIX: an unknown scope filters on an EMPTY set, which returns
 * nothing. A confined account must never fall back to every city's reviews. */
is("an identifier nothing knows maps to NO city names", rawCityNamesFor("ZZZ"), []);
is("...and so does an empty one", rawCityNamesFor(""), []);
const route = readFileSync("src/app/api/reviews/route.ts", "utf8");
yes("the empty set is expressed as .in(), which returns nothing rather than everything",
  /q = q\.in\("city_name", names\);/.test(route));
yes("...and there is no fallback that widens an empty scope",
  !/names\.length \? [\s\S]{0,80}: q\b/.test(route) && !/if \(names\.length\)/.test(route));
/* AND THE SCOPE IS SESSION-DERIVED, never taken from the request. */
yes("a confined account cannot ask for another city", /403/.test(route) && /confinedCity/.test(route));

console.log("\nAn unmapped city name is canonicalised, not dropped");
/* THE BUG, STATED AS A TEST. normalizeCity is a bare lookup and returns null for Warsaw; canonCity
 * keeps it. Both are asserted so the difference cannot quietly go away. */
is("normalizeCity does not know Warsaw", normalizeCity("Warsaw"), null);
is("...and canonCity keeps it anyway", canonCity("Warsaw"), "Warsaw");
is("...which is the whole fix", canonCity("Warsaw") !== null && normalizeCity("Warsaw") === null, true);
/* IT DOES NOT DISTURB THE MAPPED ONES. */
is("a mapped raw name still canonicalises", canonCity("Dallas / Fort Worth"), "Dallas");
is("...and an already-canonical one stays itself", canonCity("Dallas"), "Dallas");
is("New York City is no longer silently discarded either", canonCity("New York City"), "New York City");
/* A ROW WITH NO CITY AT ALL IS STILL DROPPED — it cannot be grouped or filtered. */
is("an empty city is still falsy, so the row is still dropped", canonCity(null), "");
is("...and so is whitespace", canonCity("   "), "");

console.log("\nBoth review readers go through it");
for (const f of ["src/lib/reviewsData.ts", "src/lib/useReviewData.ts"]) {
  const src = readFileSync(f, "utf8");
  const name = f.split("/").pop();
  yes(`${name} canonicalises rather than requiring a known city`, /= canonCity\(r\.city_name\)/.test(src));
  is(`${name} no longer calls the bare normalizeCity on a row`, src.match(/= normalizeCity\(r\.city_name\)/g), null);
}

console.log("\nReviews 2.0: an empty period claims nothing, and All cities is ours without Warsaw");
/* CONVERTED 2026-12-03 from source-text assertions on the old page's trailing 8-week strip, which
 * Reviews 2.0 removed. The property is the same (no reviews must read as "none", never as a 0.00
 * that looks like a terrible week), asserted on the computed values in reviewsPulse instead. */
{
  const today = "2026-12-03";
  const period = resolvePeriod("this-week", today);
  const row = (id: number, city: string, field: string, at: string, stars: number, mgr = "Ana|B", text: string | null = null): PRow =>
    ({ id, city, field, mgrKey: mgr, mgrName: mgr ? mgr.replace("|", " ") : null, stars, at, comment: text, tags: [], first: "Jo", last: "Smith" });
  const universe = universeFor(null);
  const ctx = (rows: PRow[]) => ({ rows, universe, period, today, months: false, resolved: new Set<number>() });
  const empty = pulse(ctx([]), { city: null, field: null }, "needs", 8);
  is("an empty period has no average, not 0", empty.kpis.avg, null);
  yes("...and every trend week is null, not 0", empty.cities.every((c) => c.trend.every((v) => v === null)));
  yes("...and every heat cell is null", empty.heat.rows.every((r) => r.cells.every((c) => c.avg === null)));
  yes("...and the pulse line says there are none", /^No reviews for this week yet\./.test(empty.sentence), empty.sentence);
  /* CONTROL: the same calls on real rows produce numbers, so the nulls above are a branch. */
  const live = pulse(ctx([
    row(1, "Austin", "NEMP", "2026-12-01T19:30", 2, "Ana|B", "late again"), row(2, "Austin", "NEMP", "2026-12-01T19:30", 3),
    row(3, "Austin", "NEMP", "2026-12-01T19:30", 3), row(4, "Houston", "Bear Creek", "2026-12-02T20:00", 5, "", "great"),
    row(5, "Warsaw", "Pole Mokotowskie", "2026-12-02T20:00", 1, "Jan|K", "zle"),
  ]), { city: null, field: null }, "needs", 8);
  is("CONTROL: four of our reviews average 3.25", live.kpis.avg, 3.25);
  is("CONTROL: the NEMP match is under 3.5 with 3 reviews", live.kpis.under, 1);
  yes("CONTROL: this week's trend point is a number", live.cities.find((c) => c.city === "Austin")!.trend[7] === 2.67);
  is("Warsaw is not in All cities", universe.includes("Warsaw"), false);
  is("CONTROL: the seven cities of ours are", universe.length, 7);
  is("...so a Warsaw review never reaches the comments", live.comments.counts.all, 2);
  is("a Warsaw-scoped account still sees Warsaw", universeFor("WAW"), ["Warsaw"]);
  /* NO EM DASH in the page's copy (Ryan's standing rule); converted from the strip's own check. */
  const page = readFileSync("src/app/(internal)/match-ops/reviews/ReviewsClient.tsx", "utf8");
  yes("CONTROL: the page source was read", page.includes("Needs a look"));
  is("no em dash anywhere in the Reviews page", page.match(/\u2014/g), null);
}

console.log(`\nreviews-scope: ${pass} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log(`  FAILED: ${f}`); process.exit(1); }
