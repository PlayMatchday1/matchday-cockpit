/* MATCH CATEGORIES: THE PICKER'S LIST AND THE LIST TAGS, IN ONE PLACE.
 *
 * THE LIST COMES FROM THE SERVER (Ryan, 2026-12-20). The API has no categories endpoint; its values
 * are the Prisma enum "MatchCategory", which the API's own public description (GET /api-docs-json)
 * lists on the `category` filter of GET /admin/matches. That list is built from the same enum the
 * create and edit routes validate against (backend create-match.dto.ts IsIn(Object.values(...))), so
 * it is exactly what that API accepts. Read by GET /api/matchday/{env}/categories.
 *
 * Read 2026-12-20: production lists OPEN, PREMIER, LEGENDS, ACADEMY, CO_ED, FEMINE, TOURNAMENT;
 * staging adds BEGINNER and SOCIAL (backend migration 20261215000200). FEMINE is the API's spelling.
 *
 * TOURNAMENT IS NEVER OFFERED (Ryan, 2026-12-19). On 1.93 a match is a tournament by its setup, and
 * the backend saves a sent TOURNAMENT as OPEN. A match still stored as it keeps its own option in
 * each picker until changed.
 *
 * Until the list arrives, or if it cannot be read, the pickers offer FALLBACK_CATEGORIES: the six
 * every API version accepts. A value the server lists that has no label here shows title-cased. */

export const CATEGORY_LABELS: Record<string, string> = {
  OPEN: "Open", PREMIER: "Premier", LEGENDS: "Legends", ACADEMY: "Academy", CO_ED: "Co-ed",
  FEMINE: "Women\u2019s", SOCIAL: "Social", BEGINNER: "Beginner",
};

/** Never offered, whatever the server lists. */
const NOT_OFFERED = new Set(["TOURNAMENT"]);

/** The six every API version accepts, for before the server's list arrives or when it cannot be read. */
export const FALLBACK_CATEGORIES: readonly string[] = ["OPEN", "PREMIER", "LEGENDS", "ACADEMY", "CO_ED", "FEMINE"];

export function categoryLabel(value: string): string {
  return CATEGORY_LABELS[value]
    ?? value.toLowerCase().split("_").map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(" ");
}

/** The picker's [value, label] pairs for a list of enum values, TOURNAMENT dropped, the API's order kept. */
export function categoryOptions(values: readonly string[]): [string, string][] {
  return values.filter((v) => !NOT_OFFERED.has(v)).map((v) => [v, categoryLabel(v)]);
}

/** The enum values the API's description lists for the `category` filter of GET /admin/matches, or
 *  null when the document has no such parameter or it lists none. Accepts the path with or without
 *  the version prefix. Reads the parameter's `enum` if the document has one, otherwise the
 *  "<ul>VALUE</ul>" items of its description (how the backend writes it today). */
export function categoriesFromApiDocs(doc: unknown): string[] | null {
  const paths = (doc as { paths?: Record<string, Record<string, { parameters?: unknown[] }>> } | null)?.paths;
  if (!paths || typeof paths !== "object") return null;
  // The document's keys for that route, with or without the version prefix (it carries both today).
  for (const p of Object.keys(paths).filter((k) => k === "/admin/matches" || k.endsWith("/v1/admin/matches"))) {
    const params = paths[p]?.get?.parameters;
    if (!Array.isArray(params)) continue;
    const prm = params.find((x) => (x as { name?: unknown })?.name === "category") as
      { description?: unknown; schema?: { enum?: unknown; items?: { enum?: unknown } } } | undefined;
    if (!prm) continue;
    const en = prm.schema?.items?.enum ?? prm.schema?.enum;
    let vals: string[] = Array.isArray(en) ? en.filter((v): v is string => typeof v === "string") : [];
    if (!vals.length && typeof prm.description === "string") {
      vals = [...prm.description.matchAll(/<ul>\s*([A-Z][A-Z0-9_]*)\s*<\/ul>/g)].map((m) => m[1]);
    }
    const uniq = [...new Set(vals.filter((v) => /^[A-Z][A-Z0-9_]*$/.test(v)))];
    if (uniq.length) return uniq;
  }
  return null;
}

const TAG_COLOURS: Record<string, { label: string; bg: string }> = {
  SOCIAL: { label: "Social", bg: "#FF6955" },
  BEGINNER: { label: "Beginner", bg: "#2E79FF" },
};

/** The coloured tag a list shows for a category, or null for a category with no tag. Only the two
 *  1.93 categories carry one: no list showed a category tag before, and the other seven have none.
 *  Colours are Ryan's (2026-12-13): Social #FF6955, Beginner #2E79FF. */
export function categoryTag(category: unknown): { label: string; bg: string } | null {
  return typeof category === "string" ? TAG_COLOURS[category] ?? null : null;
}
