/* MATCH CATEGORIES: THE PICKER'S LIST AND THE LIST TAGS, IN ONE PLACE.
 *
 * The seven the API accepts today are the Postgres enum "MatchCategory": OPEN, PREMIER, LEGENDS,
 * ACADEMY, CO_ED, FEMINE, TOURNAMENT (backend-193 apps/api/prisma/schema.prisma; FEMINE is the
 * API's spelling).
 *
 * TOURNAMENT IS NO LONGER OFFERED by either picker (Ryan, 2026-12-19). On 1.93 a match is a
 * tournament by its setup, and the backend saves a sent TOURNAMENT as OPEN and sends a stored one as
 * OPEN (backend-193 docs/1.93-tournament-flag.md). The value stays in the enum, so nothing breaks.
 *
 * SOCIAL AND BEGINNER ARE NOT IN THE BACKEND YET. backend-193 docs/1.93-plan.md §19.12 and §19.14
 * (2026-12-13): "SOCIAL and BEGINNER: on hold" — Ryan is deciding whether Beginner is Academy
 * renamed and how member-free applies. Until two `ALTER TYPE "MatchCategory" ADD VALUE` statements
 * run in production, the API refuses either value (400), so the picker must not offer them.
 *
 * So they are built and switched OFF. When the enum has them in production, set
 * NEW_CATEGORIES_IN_BACKEND to true and both pickers (MatchEditor, MatchPanel) offer them. The tags
 * need no switch: they only appear on a match that already carries the category, which today is
 * none. Colours are Ryan's (2026-12-13): Social #FF6955, Beginner #2E79FF. */

export const NEW_CATEGORIES_IN_BACKEND = false;

export const NEW_CATEGORIES_193: readonly (readonly [string, string])[] = [
  ["SOCIAL", "Social"],
  ["BEGINNER", "Beginner"],
];

/** The categories the picker offers beyond the seven, while the switch is off: none. */
export function newCategoryOptions(): [string, string][] {
  return NEW_CATEGORIES_IN_BACKEND ? NEW_CATEGORIES_193.map(([v, l]) => [v, l]) : [];
}

const TAG_COLOURS: Record<string, { label: string; bg: string }> = {
  SOCIAL: { label: "Social", bg: "#FF6955" },
  BEGINNER: { label: "Beginner", bg: "#2E79FF" },
};

/** The coloured tag a list shows for a category, or null for a category with no tag. Only the two
 *  1.93 categories carry one: no list showed a category tag before, and the other seven have none. */
export function categoryTag(category: unknown): { label: string; bg: string } | null {
  return typeof category === "string" ? TAG_COLOURS[category] ?? null : null;
}
