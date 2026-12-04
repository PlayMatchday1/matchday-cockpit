// FIELD OPS' CITY GROUPS — which cities appear, and in what order. Pure.
//
// NO TYPED LIST DECIDES MEMBERSHIP ANY MORE. Field Ops drew CITIES.filter(has a venue) — CITIES
// (lib/types) has eight cities and no Philadelphia, so venue #92 Friends Select School was active
// and never drawn. Now:
//   groups   every city an active venue carries. A venue can no longer be dropped for its city.
//            This needs no network read, so it cannot fail separately from the venues themselves.
//   order    alphabetical by the name shown, from cityOrder.ts like every city list (Ryan,
//            2026-12-04). Order only: a city absent from CITY_ORDER still appears.
//   the Add venue form  MatchDay's GET /cities (via /api/city-directory) less Warsaw, so a city
//            with no venue yet can be picked: fin_venues is MatchDay's finance record
//            and Warsaw is a licensee, kept off it (the partner-market rule, migration 0142).
// The directory already drops El Paso and New York (cityDirectory.EXCLUDED_CITY_ABBRS).
import { compareCityLabels } from "./cityOrder";

export function orderedCityGroups(venueCities: readonly (string | null | undefined)[]): string[] {
  const have = new Set(venueCities.map((c) => c ?? "").filter((c) => c.trim() !== ""));
  return [...have].sort(compareCityLabels);
}

export function venueFormCities(directory: readonly { abbr: string | null; display: string }[]): string[] {
  return directory.filter((c) => c.abbr !== "WAW").map((c) => c.display).sort(compareCityLabels);
}
