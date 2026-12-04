import { CITY_ORDER } from "./cityOrder";

export const STATUSES = [
  "Not started",
  "On track",
  "In progress",
  "At risk",
  "Done",
] as const;
export type Status = (typeof STATUSES)[number];

export const SCOPES = ["org", "q2", "monthly", "city"] as const;
export type Scope = (typeof SCOPES)[number];

// Alphabetical by the name shown (Ryan, 2026-12-04). The list lives in cityOrder.ts so every city
// list in Clubhouse takes its order from one place; see that file.
export const CITIES = CITY_ORDER;
export type City = (typeof CITIES)[number];

// Cities hidden from forward-facing selectors, pills, planning entry, and
// per-city card lists (paused / winding-down markets). This NEVER filters
// historical data: the data-driven aggregations (Monthly/Match P&L, Field
// Ranking, Cash Flow, buildCityInsightRows) still surface a hidden city
// wherever it has real rows, and every city normalization / color /
// timezone / abbreviation map stays intact so historical rows keep
// resolving. Re-enable a city with zero data loss by removing it here.
// Code-based surfaces (chat city chips) mirror this via
// cityNormalization.HIDDEN_CITY_CODES — keep the two in sync.
export const HIDDEN_CITIES = new Set<City>(["El Paso"]);
export const VISIBLE_CITIES: readonly City[] = CITIES.filter(
  (c) => !HIDDEN_CITIES.has(c),
);
export const isCityHidden = (city: string): boolean =>
  HIDDEN_CITIES.has(city as City);

export type CityHealth = "Healthy" | "Building" | "At risk";

export const CITY_STATS: Record<
  City,
  { venues: number; matchesPerWeek: number; health: CityHealth }
> = {
  Austin: { venues: 6, matchesPerWeek: 38, health: "Healthy" },
  Houston: { venues: 4, matchesPerWeek: 22, health: "At risk" },
  "San Antonio": { venues: 2, matchesPerWeek: 14, health: "Healthy" },
  Dallas: { venues: 3, matchesPerWeek: 9, health: "Building" },
  Atlanta: { venues: 2, matchesPerWeek: 8, health: "Building" },
  "St. Louis": { venues: 2, matchesPerWeek: 7, health: "Building" },
  OKC: { venues: 1, matchesPerWeek: 4, health: "At risk" },
  "El Paso": { venues: 1, matchesPerWeek: 2, health: "Building" },
  Philadelphia: { venues: 1, matchesPerWeek: 2, health: "Building" },
};

export type Goal = {
  id: string;
  title: string;
  owner: string;
  status: Status;
  progress: number;
  scope: Scope;
  city: City | null;
  // QuarterKey shape ("2026Q2"). Org goals carry a value but
  // consumer logic ignores it (org is quarter-agnostic). Added in
  // migration 0028.
  quarter_key: string;
  sort_order: number | null;
  // Pace start date (migration 0086). Null on existing rows → pace falls back
  // to created_at::date (declared in computeGoalPace).
  start_date: string | null;
  target_date: string | null;
  last_progress_change_at: string | null;
  created_at: string;
  updated_at: string;
};

export type GoalComment = {
  id: string;
  goal_id: string;
  author: string | null;
  author_email: string | null;
  body: string;
  created_at: string;
};

export type Doc = {
  id: string;
  title: string;
  url: string;
  note: string | null;
  section_id: number | null;
  sort_order: number;
  added_at: string;
  created_at: string;
};

export type DocSection = {
  id: number;
  title: string;
  sort_order: number;
  created_at: string;
};

// URL slug helpers — keep "St. Louis" / "San Antonio" etc. clean in routes.
export function citySlug(city: City): string {
  return city.toLowerCase().replace(/\./g, "").replace(/\s+/g, "-");
}

export function cityFromSlug(slug: string): City | null {
  return CITIES.find((c) => citySlug(c) === slug) ?? null;
}
