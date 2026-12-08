// PLAYER PROFILES — what players picked on their 1.91 Player Card, by account city (Ryan, 2026-12-06).
// Pure: no I/O. The loader is playerProfilesLoad.ts; the route is /api/lifecycle/player-profiles.
//
// THE BASE, per city: mdapi_users whose preferable_city_normalized is one of OUR cities
// (CITY_ABBR_TO_COCKPIT: Warsaw and no-city players are left out of the city rows), less
//   - @matchday.com and @playmatchday.com accounts (staff and fake players),
//   - accounts flagged is_fake_player,
//   - rows the backend has not sent the card fields for (preferred_match_formats NULL, 0279): unread
//     is not "picked nothing".
// "Played in last 90 days": the account's person (growth_person_link) has a Churn last_played
// (churn_player_field: own PLAYER spot, a match that happened, not as its manager) on or after the
// cutoff. The loader computes the flag; this file only reads it.
//
// ONE PREDICATE PER NUMBER. summarize() counts with matches(), and the info box's rows come from
// selectRows() with the SAME matches(), so a number and the rows behind it cannot disagree.
//
// FORMATS ARE NOT SHARES. A player can pick several, so the percentages do not add up to 100. Each
// option's % is out of the players who picked at least one format (formatAnswered, Ryan 2026-12-08),
// not out of every account: most accounts were made before the Player Card and have an empty list.

import { nationName } from "./nations";

export type ProfilePlayer = {
  id: number;
  name: string;
  city: string;                 // city code: ATX, DFW...
  formats: string[];            // backend enum values; [] = none picked
  nation: string | null;        // FIFA code
  clubId: number | null;
  noClub: boolean;
  active: boolean;              // played in the last 90 days (Churn rule)
};

/** The backend's PreferredMatchFormat enum, in the app's order. A value not listed here is still
 *  counted, after these, under its own name. */
export const FORMAT_ORDER = ["PREMIER", "OPEN", "BEGINNER", "SOCIAL", "LEGENDS", "FEMINE", "CO_ED"] as const;
export const NONE_PICKED = "NONE";

const FORMAT_LABELS: Record<string, string> = {
  PREMIER: "Premier", OPEN: "Open", BEGINNER: "Beginner", SOCIAL: "Social", LEGENDS: "Legends",
  FEMINE: "Women's", CO_ED: "Co-ed", [NONE_PICKED]: "None picked",
};

/** FEMINE is the backend's spelling for Women's; it is never shown. */
export function formatLabel(key: string): string {
  if (FORMAT_LABELS[key]) return FORMAT_LABELS[key];
  const words = key.toLowerCase().split("_").filter(Boolean);
  return words.map((w, i) => (i === 0 ? w[0].toUpperCase() + w.slice(1) : w)).join("-") || key;
}

export type Metric = "players" | "formatAnswered" | "format" | "nationPicked" | "nation" | "clubPicked" | "noClub" | "club";

/** THE predicate behind every number on the page. */
export function matches(p: ProfilePlayer, metric: Metric, value?: string | null): boolean {
  switch (metric) {
    case "players": return true;
    case "formatAnswered": return p.formats.length > 0;
    case "format": return value === NONE_PICKED ? p.formats.length === 0 : !!value && p.formats.includes(value);
    case "nationPicked": return p.nation !== null;
    case "nation": return !!value && p.nation === value;
    case "clubPicked": return p.clubId !== null;
    case "noClub": return p.noClub;
    case "club": return !!value && p.clubId !== null && String(p.clubId) === value;
  }
}

export type Count = { key: string; label: string; count: number };

export type Summary = {
  players: number;
  formatAnswered: number;       // picked at least one format: the base of every format %
  formats: Count[];             // every option in FORMAT_ORDER, then any other value seen
  nationPicked: number;
  countries: number;
  nations: Count[];             // every nation picked, most players first
  clubPicked: number;
  noClub: number;
  clubs: Count[];               // every club picked, most supporters first
};

const byCount = (a: Count, b: Count) => b.count - a.count || a.label.localeCompare(b.label);

export function summarize(players: readonly ProfilePlayer[], clubName: (id: number) => string): Summary {
  const fmt = new Map<string, number>(FORMAT_ORDER.map((f) => [f, 0]));
  const nat = new Map<string, number>();
  const clb = new Map<number, number>();
  let formatAnswered = 0, nationPicked = 0, clubPicked = 0, noClub = 0;
  for (const p of players) {
    if (p.formats.length > 0) formatAnswered++;
    for (const f of p.formats) fmt.set(f, (fmt.get(f) ?? 0) + 1);
    if (p.nation !== null) { nationPicked++; nat.set(p.nation, (nat.get(p.nation) ?? 0) + 1); }
    if (p.clubId !== null) { clubPicked++; clb.set(p.clubId, (clb.get(p.clubId) ?? 0) + 1); }
    if (p.noClub) noClub++;
  }
  const known = new Set<string>(FORMAT_ORDER);
  const extra = [...fmt.keys()].filter((k) => !known.has(k)).sort();
  return {
    players: players.length,
    formatAnswered,
    formats: [...FORMAT_ORDER, ...extra].map((k) => ({ key: k, label: formatLabel(k), count: fmt.get(k) ?? 0 })),
    nationPicked,
    countries: nat.size,
    nations: [...nat].map(([k, n]) => ({ key: k, label: nationName(k), count: n })).sort(byCount),
    clubPicked,
    noClub,
    clubs: [...clb].map(([k, n]) => ({ key: String(k), label: clubName(k), count: n })).sort(byCount),
  };
}

/** The rows behind one number: the players matches() counts, A to Z by name. */
export function selectRows(players: readonly ProfilePlayer[], metric: Metric, value?: string | null): ProfilePlayer[] {
  return players.filter((p) => matches(p, metric, value)).sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
}

/** A whole-number percentage, or null when the base is empty. */
export const pct = (n: number, of: number): number | null => (of > 0 ? Math.round((n / of) * 100) : null);
