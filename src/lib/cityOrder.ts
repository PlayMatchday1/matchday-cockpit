/* CITY ORDER — THE ONE PLACE A CITY LIST GETS ITS ORDER (Ryan, 2026-12-04).
 *
 * Every city list in Clubhouse is alphabetical by the name SHOWN ON SCREEN: tabs, chips, dropdowns,
 * filters, tables and row groups, legends, cards, exports. Before this, each page took whatever order
 * its source happened to carry (types.CITIES was in launch order, growth_cities in sort_order, the
 * Master Schedule had its own CITY_ORDER), so Slate Review's tabs read Austin, Dallas, Houston, San
 * Antonio, Atlanta, St. Louis, OKC, Philadelphia.
 *
 *   CITY_ORDER        our own cities, already in display order. types.CITIES and
 *                     financeStats.CITY_DISPLAY_ORDER ARE this list, not copies of it.
 *   compareCityLabels the comparator for any list whose members come from data (a code-keyed chip
 *                     row, growth_cities, the cities a venue list carries). Codes sort the same way
 *                     as names: ATL ATX DFW ELP HOU OKC PHL SATX STL WAW is the name order too.
 *   sortCities        sorts a copy, by a label function when the rows are objects.
 *
 * Membership is not decided here. Which cities a page lists stays the page's own business; this
 * file only orders them. An "All…" option stays first, and a bucket that is not a city (Unknown,
 * Unassigned, Other, No city) goes last.
 *
 * scripts/city-order-test.ts (in `npm run verify`) asserts every shared list and ordering helper,
 * and scans src/ for array literals of city names or codes that are out of order. */

export const CITY_ORDER = [
  "Atlanta",
  "Austin",
  "Dallas",
  "El Paso",
  "Houston",
  "OKC",
  "Philadelphia", // our own city, PHL (Ryan, 2026-11-16)
  "San Antonio",
  "St. Louis",
] as const;

const ALL_OPTION = /^all(\b|$)/i;
const NOT_A_CITY = /^(unknown|unassigned|other|no city|none|outside\b)/i;

function rankOf(label: string): number {
  const s = label.trim();
  if (ALL_OPTION.test(s)) return 0;
  if (NOT_A_CITY.test(s)) return 2;
  return 1;
}

/** Alphabetical by the label shown, case-insensitive. "All…" first, non-city buckets last. */
export function compareCityLabels(a: string | null | undefined, b: string | null | undefined): number {
  const x = String(a ?? ""), y = String(b ?? "");
  return rankOf(x) - rankOf(y) || x.trim().localeCompare(y.trim(), "en", { sensitivity: "base" }) || x.localeCompare(y);
}

/** A sorted COPY. Pass `label` when the rows are objects; it must return the text the page shows. */
export function sortCities<T>(list: readonly T[], label?: (row: T) => string | null | undefined): T[] {
  const lab = label ?? ((r: T) => String(r ?? ""));
  return [...list].sort((p, q) => compareCityLabels(lab(p), lab(q)));
}

/** True when `labels` is already in city order. */
export function isCityOrdered(labels: readonly (string | null | undefined)[]): boolean {
  for (let i = 1; i < labels.length; i++) if (compareCityLabels(labels[i - 1], labels[i]) > 0) return false;
  return true;
}
