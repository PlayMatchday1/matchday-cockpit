// THE PUBLIC WEBSITE FEED — the pure half of /api/public/site.json. Server half: publicSiteServer.ts.
//
// playmatchday.com (WordPress) reads this instead of hand-typed lists. Everything here is already
// public in the app: field names, addresses, cover photos, kickoff times, prices, capacity. NOTHING
// PERSONAL ever enters this module — no roster, no player, no payment, no manager. The inputs are
// the match rows' schedule columns, the API's field and city records, and aggregate counts.
//
// ── TWO CLOCKS, HANDLED APART ─────────────────────────────────────────────────────────────────
//   start_date      LOCAL WALL CLOCK wearing a Z it does not mean. Only ever SLICED as a string
//                   (wallYmd / wallHm): calendar date, kickoff time, weekday. Never handed to Date.
//   start_date_utc  TRUE UTC INSTANT. The only column compared with `now` ("has it kicked off").
// "Today" per city is the city's IANA zone applied to the real instant `now` (localYmd).
//
// ── THE RULE (Ryan, 2026-11-03) ───────────────────────────────────────────────────────────────
// A match COUNTS if it is scheduled (alive), not cancelled, and its local date is within 30 days
// either side of the city's today. The SCHEDULE decides, not fin_venues: Westlake's fin_venues row
// says schedule_end_date 2026-09-30, and it is running again with players booked (Ryan: "the
// schedule is correct, the fin_venues end date is stale").
//   venue   live      >= 1 counting match that has kicked off
//           upcoming  counting matches, all still in the future -> first_match_date
//           (absent)  no counting match
//   city    live      >= 1 live venue
//           launching venues, all upcoming
//           coming_soon  in GET /cities, no match ever recorded
//           (OMITTED) a match in history, none counting — El Paso, New York today. The site does
//                     not mention them (Ryan, 2026-11-03, replacing the earlier "paused").
//   Warsaw (WAW) is a licensee, not a MatchDay market: excluded from everything, counts included.
//
// ── THE UNIT IS THE VENUE ─────────────────────────────────────────────────────────────────────
// MatchDay keeps several field records at one place (NEMP Tournaments / NEMP Discounted, Crossbar
// Rowlett / Crossbar Rowlett Discount). One website entry per place, grouped by venueUnits'
// groupIntoUnits — the same grouping the Locations page uses. A field with no fin_venue_fields
// link joins a linked field of the SAME city at the IDENTICAL coordinates (same place, same pin);
// otherwise it stands alone under its own title.

import { usualPriceCents } from "./matchDiscount";
import { venueTown, type TownSource } from "./publicSiteTown";
import { groupIntoUnits, type VenueLink } from "./venueUnits";
import { venueCategory } from "./venueResolver";

export const SCHEMA_VERSION = 1;
export const WINDOW_DAYS = 30;
export const SCHEDULE_DAYS = 14;
export const EXCLUDED_CITY_ABBRS: ReadonlySet<string> = new Set(["WAW"]);

/* The site's own URL slugs, read off https://www.playmatchday.com/page-sitemap.xml on 2026-11-03
 * (pickup-soccer-in-austin, -dallas, -oklahoma-city, -st-louis, ...). Philadelphia per Ryan. A city
 * not listed slugs its API name. */
const CITY_SLUGS: Record<string, string> = {
  ATX: "austin", HOU: "houston", SATX: "san-antonio", DFW: "dallas", ATL: "atlanta",
  STL: "st-louis", OKC: "oklahoma-city", PHL: "philadelphia", NYC: "new-york", ELP: "el-paso",
};

export type ApiCityRow = { id: number; name: string; abbr?: string | null; state?: { name?: string | null; abbr?: string | null } | null; timeZone?: { name?: string | null } | null };
export type ApiFieldRow = { id: number; title?: string | null; address?: string | null; zipcode?: string | number | null; lat?: number | string | null; lng?: number | string | null; cityId?: number | null; cover?: string | null; deletedAt?: string | null };
export type MatchRow = {
  api_id: number; field_id: number; city_identifier: string | null;
  start_date: string; start_date_utc: string;
  /** LOCAL WALL CLOCK, like start_date; sliced, never parsed. Null when MatchDay has none. */
  end_date?: string | null;
  registration_price: number | string | null; max_player_count: number | null;
  /** raw.normalPrice: the normal price while the match has a discounted price (matchDiscount.ts). */
  normal_price?: unknown;
  /** _count.players from the LIST endpoint: every occupied spot, real and fake, i.e. what a player sees as taken. */
  player_count?: number | null;
  team_count: number | null;
};
export type CityTotals = { matchesAllTime: number; playersAllTime: number; everHadMatch: boolean };

export type SiteMatch = { date: string; weekday: string; kickoff: string; kickoff_label: string; end_date: string | null; end: string | null; format: string | null; price_cents: number | null; spots_total: number | null; spots_open: number | null;
  /** A link straight to this match in the app. Null until deep links ship (go.playmatchday.com is not live yet). */
  book_url: string | null };
export type SiteField = {
  slug: string; name: string; neighborhood: string | null;
  /** street is MatchDay's address line as entered; city is MatchDay's market name, not the town. street_line, town and
   *  town_source come from publicSiteTown.ts: the line without its town/state/ZIP, the venue's real town (the street's
   *  own, else the bundled GeoNames ZIP table), and which of the two it came from. */
  address: { street: string | null; city: string; state: string | null; zip: string | null; street_line: string | null; town: string | null; town_source: TownSource };
  lat: number | null; lng: number | null; cover_photo_url: string | null;
  formats: string[]; weekdays: string[];
  status: "live" | "upcoming"; first_match_date: string | null;
  matches_last_30_days: number;
  /** Regular-play listings only, matches under $5 ignored (see PRICE RANGE). Null when none qualify. */
  price_per_match_cents: { min: number; max: number } | null;
  /** The venue's existing page on playmatchday.com, or null (SITE_URLS). */
  site_url: string | null;
  next_14_days: SiteMatch[];
  mdapi_field_ids: number[];
};
export type SiteCity = {
  /** name is full_name, kept for older readers; the site shows display_name. */
  slug: string; name: string; display_name: string; full_name: string; state: string | null; state_name: string | null;
  status: "live" | "launching" | "coming_soon"; time_zone: string | null;
  first_match_date: string | null;
  price_per_match_cents: { min: number; max: number } | null;
  membership_monthly_cents: number | null;
  /** A photo of the city (see publicSitePhotos.ts), its credit when the licence asks for one, and where it came from. */
  photo_url: string | null; photo_credit: string | null; photo_source: "override" | "wikipedia" | null;
  /** The credit's parts, for a credits page: null for an override or no photo. */
  photo_author: string | null; photo_license: string | null; photo_file_url: string | null;
  counts: { matches_last_30_days: number; matches_all_time: number; players_all_time: number };
  fields: SiteField[];
};
export type SitePayload = {
  schema_version: number; generated_at: string;
  window: { days_back: number; days_ahead: number; schedule_days: number };
  definitions: Record<string, string>;
  totals: { live_cities: number; launching_cities: number; live_fields: number; upcoming_fields: number; matches_all_time: number; players_all_time: number; matches_display: string; players_display: string };
  cities: SiteCity[];
};

// ── clock helpers (string surgery on the wall clock; Intl on the true instant) ──────────────
export const wallYmd = (wall: string) => wall.slice(0, 10);
export const wallHm = (wall: string) => wall.slice(11, 16);
export function localYmd(now: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
const ymdParts = (ymd: string) => ymd.split("-").map(Number) as [number, number, number];
/** Calendar arithmetic on a bare date. Date.UTC on the parts is calendar maths, not a clock read. */
export function addDays(ymd: string, n: number): string {
  const [y, m, d] = ymdParts(ymd);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export function weekdayOf(ymd: string): string { const [y, m, d] = ymdParts(ymd); return WD[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]; }
export function kickoffLabel(hm: string): string {
  const [h, mi] = hm.split(":").map(Number);
  return `${((h + 11) % 12) + 1}:${String(mi).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

/** "9v9": capacity over team count. maxPlayerCount is the TOTAL (facts: the capacity landmine); the
 *  team count is the match's own teams[]. Null when it does not divide — never a fractional side. */
export function formatOf(m: Pick<MatchRow, "max_player_count" | "team_count">): string | null {
  const cap = Number(m.max_player_count), teams = Number(m.team_count) || 2;
  if (!Number.isFinite(cap) || cap <= 0 || cap % teams !== 0) return null;
  const per = cap / teams;
  return `${per}v${per}`;
}
const formatSort = (a: string, b: string) => parseInt(a) - parseInt(b);

export const slugify = (s: string) =>
  s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** GET /admin/fields serves zipcode as a NUMBER (78746), which drops a leading zero; a US zip is five digits. */
const zipOf = (z: unknown): string | null => { const s = String(z ?? "").trim(); return !s ? null : /^\d{1,4}$/.test(s) ? s.padStart(5, "0") : s; };
const num = (v: unknown): number | null => { const n = Number(v); return v == null || v === "" || !Number.isFinite(n) ? null : n; };
/** A coordinate pair is only published when it is a plausible one. Field 992 stores lat -90.49 / lng 38.70 (swapped). */
export function validLatLng(lat: unknown, lng: unknown): { lat: number; lng: number } | null {
  const a = num(lat), b = num(lng);
  if (a == null || b == null || Math.abs(a) > 90 || Math.abs(b) > 180 || (a === 0 && b === 0)) return null;
  return { lat: a, lng: b };
}

/** Unlinked fields borrow the link of a linked field in the same city at the identical position. */
export function extendLinksByPosition(fields: ApiFieldRow[], links: ReadonlyMap<number, VenueLink>): Map<number, VenueLink> {
  const out = new Map(links);
  const key = (f: ApiFieldRow) => { const ll = validLatLng(f.lat, f.lng); return ll ? `${f.cityId}|${ll.lat}|${ll.lng}` : null; };
  const byPos = new Map<string, VenueLink>();
  for (const f of fields) { const k = key(f), l = links.get(Number(f.id)); if (k && l && !byPos.has(k)) byPos.set(k, l); }
  for (const f of fields) { if (out.has(Number(f.id))) continue; const k = key(f); const l = k ? byPos.get(k) : undefined; if (l) out.set(Number(f.id), l); }
  return out;
}

/* ── PUBLIC VENUE NAMES (Ryan, 2026-11-03) ──────────────────────────────────────────────────────
 * A display name never carries an internal product word. Stripped: Tourney, Tournament(s), Discounted,
 * Discount, Premier Match, and the "at" / "-" that joined them to the place ("Tourney at Soccer Central"
 * -> "Soccer Central", "Tourney ATH Pearland" -> "ATH Pearland", "Scissortail Park Discounted" ->
 * "Scissortail Park"). Applied to every display name, whether it came from a field title or a venue.
 * NAME_OVERRIDES is for what the rule cannot fix, keyed by the venue's lowest MatchDay field id, so a
 * rename upstream does not lose it. Empty on purpose until something needs it. */
export const NAME_OVERRIDES: Readonly<Record<number, string>> = {
  /* Ryan, 2026-11-03: the website shows the full place name, not the app's abbreviated listing. The slug follows the
   * name; site_url (keyed by field id) is unaffected, so a venue with a page keeps it. */
  1: "Westlake High School",                       // was "Westlake HS Field 3"
  25: "Round Rock Multipurpose Complex",           // was "Stadium Field at Round Rock M.C."
  1024: "The Hattrick Leander",                    // was "The Hattrick L."
  1288: "The Hattrick Tomball",                    // was "The Hattrick T."
  1585: "Parmer Stadium",                          // was "PARMER Stadium"
};

/* TOWN_OVERRIDES: a venue's town where the GeoNames postal town is not the town people know it by, keyed by MatchDay
 * field id (any of the venue's ids) so an upstream rename does not lose it. Wins over the street's own town and the ZIP
 * table; town_source reads "override". */
export const TOWN_OVERRIDES: Readonly<Record<number, string>> = {
  1717: "Chamblee",                                // Keswick Park: ZIP 30341's postal town is "Atlanta" (Ryan, 2026-11-04)
};
const PRODUCT_WORDS = /\b(premier\s+match|tournaments?|tourney|discounted|discount)\b/gi;
export function publicVenueName(raw: string): string {
  let t = raw.replace(PRODUCT_WORDS, " ").replace(/\s+/g, " ").trim();
  for (let prev = ""; prev !== t;) {
    prev = t;
    t = t.replace(/^(at|-|–|—)\s+/i, "").replace(/\s+(at|-|–|—)$/i, "").replace(/^(at|-|–|—)$/i, "").trim();
  }
  return t || raw.trim();
}

/* ── PRICE RANGE (Ryan, 2026-11-03) ──────────────────────────────────────────────────────────────
 * A city's and a venue's from/to price reads only REGULAR-PLAY listings and ignores any match under $5.
 * Regular play = the field id is ticked counts_as_regular_play on Field Costs (an event-named listing that
 * is really the weekly game: NEMP Tournaments, Tourney ATH Pearland, Tourney at Soccer Central, Tourney
 * ATH Katy, Tourney at Lou Fusz), OR its title is not a tournament (venueResolver's event markers), a
 * discounted or a premier listing. Every match keeps its real price in next_14_days. */
export const MIN_RANGE_PRICE_CENTS = 500;
export function isRegularPlayListing(title: string, countsAsRegularPlay: boolean): boolean {
  if (countsAsRegularPlay) return true;
  return venueCategory(title) === "regular" && !/\bdiscount(ed)?\b/i.test(title) && !/\bpremier\b/i.test(title);
}
/* THE RANGE IS USUAL PRICES (Ryan, 2026-12-31): a match with a discounted price counts at its normal price,
 * so one discount does not become a venue's or a city's "from". Each match in next_14_days still carries the
 * price a player pays now. */
export function priceRange(ms: readonly Pick<MatchRow, "registration_price" | "normal_price">[]): { min: number; max: number } | null {
  const ps = ms.map((m) => num(usualPriceCents(num(m.registration_price), m.normal_price))).filter((p): p is number => p != null && p >= MIN_RANGE_PRICE_CENTS);
  return ps.length ? { min: Math.min(...ps), max: Math.max(...ps) } : null;
}

/* ── PUBLIC CITY NAMES (Ryan, 2026-11-03) ───────────────────────────────────────────────────────
 * display_name is what the website prints; full_name is MatchDay's own city name. They differ only where MatchDay's
 * name is longer than the market's public name. Keyed by city_identifier. */
export const CITY_DISPLAY_NAMES: Readonly<Record<string, string>> = { DFW: "Dallas" };

/* ── OPEN SPOTS ──────────────────────────────────────────────────────────────────────────────────
 * capacity (maxPlayerCount, a TOTAL) minus _count.players. On the list endpoint the mirror syncs from, _count.players
 * is every occupied spot, real AND fake (facts: "real + fake + open === capacity"; the 17325 fix), which is the
 * number a player sees as taken. Never negative: a roster can exceed today's capacity. Null when either is missing. */
export function spotsOpen(m: Pick<MatchRow, "max_player_count" | "player_count">): number | null {
  const cap = num(m.max_player_count), taken = num(m.player_count ?? null);
  return cap == null || taken == null ? null : Math.max(0, cap - taken);
}

/** "16,700+": rounded DOWN to the hundred, so the site never rounds on its own (and never up). */
export const displayCount = (n: number) => `${(Math.floor(n / 100) * 100).toLocaleString("en-US")}+`;

/* ── EXISTING WEBSITE PAGES ─────────────────────────────────────────────────────────────────────
 * The ten venues that already have a page on playmatchday.com, from
 * ~/Code/matchday-website/docs/feed-to-site-map.md (inventory of 2026-11-03), keyed by MatchDay field
 * id so a rename does not drop the link. A venue takes the first of its field ids found here. */
export const SITE_URLS: Readonly<Record<number, string>> = {
  1321: "https://www.playmatchday.com/pickup-soccer-crossbar-rowlett-dallas/",
  1288: "https://www.playmatchday.com/pickup-soccer-hattrick-tomball-houston/",
  22: "https://www.playmatchday.com/pickup-soccer-ath-pearland-houston/",
  892: "https://www.playmatchday.com/pickup-soccer-ath-katy-houston/",
  1156: "https://www.playmatchday.com/pickup-soccer-katy-isc-houston/",
  102: "https://www.playmatchday.com/pickup-soccer-soccer-central-san-antonio/",
  1057: "https://www.playmatchday.com/pickup-soccer-star-complex-san-antonio/",
  958: "https://www.playmatchday.com/pickup-soccer-prumc-buckhead-atlanta/",
  664: "https://www.playmatchday.com/pickup-soccer-lou-fusz-athletic-st-louis/",
  1090: "https://www.playmatchday.com/pickup-soccer-scissortail-park-okc/",
};

export type BuildInput = {
  now: Date;
  cities: ApiCityRow[];
  fields: ApiFieldRow[];
  /** Alive, non-cancelled matches whose wall-clock date is near the window (the builder applies the exact per-city window). */
  matches: MatchRow[];
  links: ReadonlyMap<number, VenueLink>;
  /** fin_venues.neighborhood by venue id (migration 0252): the public area label. */
  venueNeighborhoods?: ReadonlyMap<number, string>;
  /** Field ids ticked counts_as_regular_play in fin_venue_fields. */
  regularPlayFieldIds: ReadonlySet<number>;
  /** By city abbr. */
  cityTotals: ReadonlyMap<string, CityTotals>;
  playersAllTime: number;
  membershipMonthlyCents?: ReadonlyMap<string, number>;
  /** By city abbr. */
  cityPhotos?: ReadonlyMap<string, { url: string; credit: string | null; source: "override" | "wikipedia"; author: string | null; license: string | null; file_page: string | null }>;
};

export function buildSitePayload(inp: BuildInput): SitePayload {
  const nowMs = inp.now.getTime();
  const fieldById = new Map(inp.fields.filter((f) => !f.deletedAt).map((f) => [Number(f.id), f]));
  const links = extendLinksByPosition([...fieldById.values()], inp.links);
  const cities: SiteCity[] = [];

  for (const c of inp.cities) {
    const abbr = (c.abbr ?? "").trim();
    if (!abbr || EXCLUDED_CITY_ABBRS.has(abbr)) continue;
    const tz = c.timeZone?.name && /^[A-Za-z]+\/[A-Za-z_]+/.test(c.timeZone.name) ? c.timeZone.name : null;
    const today = localYmd(inp.now, tz ?? "America/Chicago");
    const lo = addDays(today, -WINDOW_DAYS), hi = addDays(today, WINDOW_DAYS), schedHi = addDays(today, SCHEDULE_DAYS - 1);
    const cityFields = [...fieldById.values()].filter((f) => Number(f.cityId) === Number(c.id));
    const cityFieldIds = new Set(cityFields.map((f) => Number(f.id)));
    // Counting matches: on one of this city's fields, inside the window by the wall-clock date.
    const counting = inp.matches.filter((m) => cityFieldIds.has(Number(m.field_id)) && wallYmd(m.start_date) >= lo && wallYmd(m.start_date) <= hi);
    const byField = new Map<number, MatchRow[]>();
    for (const m of counting) byField.set(Number(m.field_id), [...(byField.get(Number(m.field_id)) ?? []), m]);

    const activeFields = cityFields.filter((f) => byField.has(Number(f.id)));
    const units = groupIntoUnits(
      activeFields.map((f) => ({ id: Number(f.id), title: (f.title ?? "").trim() || `Field ${f.id}`, cityId: Number(f.cityId), lat: num(f.lat) ?? 0, lng: num(f.lng) ?? 0 })),
      links,
    );
    const usedSlugs = new Set<string>();
    const regularCityFieldIds = new Set<number>();
    const siteFields: SiteField[] = units.map((u) => {
      const ms = u.fields.flatMap((uf) => byField.get(uf.id) ?? []).sort((a, b) => a.start_date_utc.localeCompare(b.start_date_utc));
      /* THE REPRESENTATIVE FIELD RECORD: its address, pin and cover are the venue's. A regular-play listing first,
       * then the busiest. Busiest alone picked "NEMP Tournaments", whose cover is a "Special event: Tournament night"
       * graphic. Event names are venueResolver's own markers; a discount listing is a price variant, so it ranks
       * after the regular one too. */
      const plain = (id: number) => { const t = fieldById.get(id)?.title ?? ""; return venueCategory(t) === "regular" && !/\bdiscount(ed)?\b/i.test(t) ? 0 : 1; };
      /* Candidates: the venue's active listings AND every other field record linked to the same venue, active or
       * not. ATH Pearland's only active listing is "Tourney ATH Pearland" (22), whose cover is a tournament-night
       * graphic; its regular listing "ATH Pearland" (32) has the photo of the place and no matches this month. */
      const sameVenue = u.venueId != null
        ? [...fieldById.values()].filter((f) => links.get(Number(f.id))?.venueId === u.venueId && Number(f.cityId) === Number(c.id)).map((f) => ({ id: Number(f.id) }))
        : [];
      const candidates = [...u.fields, ...sameVenue.filter((f) => !u.fields.some((uf) => uf.id === f.id))];
      const rep = candidates.sort((a, b) => plain(a.id) - plain(b.id) || (byField.get(b.id)?.length ?? 0) - (byField.get(a.id)?.length ?? 0) || a.id - b.id)
        .map((uf) => fieldById.get(uf.id)!).find((f) => f.cover) ?? fieldById.get(u.fields[0].id)!;
      const kicked = ms.filter((m) => Date.parse(m.start_date_utc) <= nowMs);
      const future = ms.filter((m) => Date.parse(m.start_date_utc) > nowMs);
      const status: SiteField["status"] = kicked.length > 0 ? "live" : "upcoming";
      /* THE PUBLIC NAME. One field record: the app's own title, which is what a player sees ("The Hattrick L.",
       * "Zipp Family Sports Park"); fin_venues names are internal ("Hattrick", "KISC (Katy Intl)").
       * Several records: the venue name, because the records are product listings ("Tourney at Soccer Central",
       * "NEMP Discounted") and none of them names the place. */
      const ids = u.fields.map((f) => f.id).sort((a, b) => a - b);
      const rawName = u.fields.length === 1 ? ((fieldById.get(u.fields[0].id)!.title ?? "").trim() || u.title) : u.title;
      const name = NAME_OVERRIDES[ids[0]] ?? publicVenueName(rawName);
      const regularIds = new Set(u.fields.filter((uf) => isRegularPlayListing(fieldById.get(uf.id)?.title ?? "", inp.regularPlayFieldIds.has(uf.id))).map((uf) => uf.id));
      for (const id of regularIds) regularCityFieldIds.add(id);
      let slug = slugify(name) || `field-${u.fields[0].id}`;
      if (usedSlugs.has(slug)) slug = `${slug}-${u.fields[0].id}`;
      usedSlugs.add(slug);
      const ll = validLatLng(rep.lat, rep.lng);
      return {
        slug, name, neighborhood: (u.venueId != null ? inp.venueNeighborhoods?.get(u.venueId) : undefined) ?? null,
        address: (() => {
          const street = String(rep.address ?? "").trim() || null, state = c.state?.abbr ?? null, zip = zipOf(rep.zipcode);
          const vt = venueTown(street, state, zip), forced = ids.map((id) => TOWN_OVERRIDES[id]).find(Boolean);
          return { street, city: c.name, state, zip, ...vt, ...(forced ? { town: forced, town_source: "override" as const } : {}) };
        })(),
        lat: ll?.lat ?? null, lng: ll?.lng ?? null,
        cover_photo_url: rep.cover || null,
        formats: [...new Set(ms.map(formatOf).filter((x): x is string => !!x))].sort(formatSort),
        weekdays: WD.filter((d) => ms.some((m) => weekdayOf(wallYmd(m.start_date)) === d)),
        status,
        first_match_date: status === "upcoming" ? wallYmd(future[0].start_date) : null,
        matches_last_30_days: kicked.length,
        price_per_match_cents: priceRange(ms.filter((m) => regularIds.has(Number(m.field_id)))),
        site_url: ids.map((id) => SITE_URLS[id]).find(Boolean) ?? null,
        next_14_days: future.filter((m) => wallYmd(m.start_date) <= schedHi).map((m) => ({
          date: wallYmd(m.start_date), weekday: weekdayOf(wallYmd(m.start_date)),
          kickoff: wallHm(m.start_date), kickoff_label: kickoffLabel(wallHm(m.start_date)),
          end_date: m.end_date ? wallYmd(m.end_date) : null, end: m.end_date ? wallHm(m.end_date) : null,
          format: formatOf(m), price_cents: num(m.registration_price), spots_total: num(m.max_player_count),
          spots_open: spotsOpen(m),
          book_url: null,
        })),
        mdapi_field_ids: ids,
      };
    }).sort((a, b) => (a.status === b.status ? 0 : a.status === "live" ? -1 : 1) || b.matches_last_30_days - a.matches_last_30_days || a.name.localeCompare(b.name));

    const totals = inp.cityTotals.get(abbr) ?? { matchesAllTime: 0, playersAllTime: 0, everHadMatch: false };
    let status: SiteCity["status"];
    if (siteFields.some((f) => f.status === "live")) status = "live";
    else if (siteFields.length > 0) status = "launching";
    else if (!totals.everHadMatch) status = "coming_soon";
    else continue; // history, nothing counting: omitted (El Paso, New York today).

    const upcomingDates = siteFields.filter((f) => f.first_match_date).map((f) => f.first_match_date!).sort();
    cities.push({
      slug: CITY_SLUGS[abbr] ?? slugify(c.name), name: c.name, display_name: CITY_DISPLAY_NAMES[abbr] ?? c.name, full_name: c.name,
      state: c.state?.abbr ?? null, state_name: c.state?.name ?? null,
      status, time_zone: tz,
      first_match_date: status === "launching" ? upcomingDates[0] ?? null : null,
      price_per_match_cents: priceRange(counting.filter((m) => regularCityFieldIds.has(Number(m.field_id)))),
      membership_monthly_cents: inp.membershipMonthlyCents?.get(abbr) ?? null,
      photo_url: inp.cityPhotos?.get(abbr)?.url ?? null, photo_credit: inp.cityPhotos?.get(abbr)?.credit ?? null, photo_source: inp.cityPhotos?.get(abbr)?.source ?? null,
      photo_author: inp.cityPhotos?.get(abbr)?.author ?? null, photo_license: inp.cityPhotos?.get(abbr)?.license ?? null, photo_file_url: inp.cityPhotos?.get(abbr)?.file_page ?? null,
      counts: {
        matches_last_30_days: siteFields.reduce((s, f) => s + f.matches_last_30_days, 0),
        matches_all_time: totals.matchesAllTime,
        players_all_time: totals.playersAllTime,
      },
      fields: siteFields,
    });
  }
  const order = { live: 0, launching: 1, coming_soon: 2 } as const;
  cities.sort((a, b) => order[a.status] - order[b.status] || b.counts.matches_all_time - a.counts.matches_all_time || a.name.localeCompare(b.name));

  return {
    schema_version: SCHEMA_VERSION,
    generated_at: inp.now.toISOString(),
    window: { days_back: WINDOW_DAYS, days_ahead: WINDOW_DAYS, schedule_days: SCHEDULE_DAYS },
    definitions: {
      counting_match: "Scheduled, not cancelled, local date within 30 days before or after today in the city's time zone.",
      field: "One entry per venue (a place can hold several MatchDay field records, e.g. a discounted or tournament listing). Named as the app names it when the venue has one record, by the venue when it has several, with internal product words (Tourney, Tournament, Discount(ed), Premier Match) removed.",
      matches_all_time: "Matches that have kicked off and were not cancelled, Warsaw excluded.",
      players_all_time: "Distinct people who have played at least one match (staff, test and fake accounts excluded; a re-registered person counted once), Warsaw excluded.",
      price_per_match_cents: "Lowest and highest per-match price, in cents, among counting matches on regular-play listings (not discounted, tournament or premier listings unless marked regular play), ignoring any match under $5. next_14_days carries every match at its real price.",
      next_14_days: "Each match: local date, weekday, kickoff (HH:MM wall clock in the city time zone), end_date and end (the same wall clock; null when MatchDay has none), format, price in cents (every match at its real price), total spots.",
      display_name: "The city's public name, what the website prints (\"Dallas\"). full_name is MatchDay's own name (\"Dallas / Fort Worth\"); name equals full_name.",
      book_url: "Per match: a link to book that match in the app. Null until app deep links ship; consumers fall back to the store.",
      spots_open: "Per match: capacity minus every occupied spot (real and placeholder), the number the app shows as open. Synced from MatchDay roughly hourly, so it can lag the app.",
      matches_display: "matches_all_time rounded down to the hundred, with a plus: show this, do not round on the site.",
      players_display: "players_all_time rounded down to the hundred, with a plus.",
      site_url: "The venue's existing page on playmatchday.com, or null.",
      membership_monthly_cents: "Not yet known per city; null.",
      photo_url: "A photo of the city: the website's own skyline image where it has one, else the city's Wikipedia lead image (Public domain, CC0, CC BY or CC BY-SA only), else null. photo_credit is set when the licence requires attribution; photo_source says which. photo_author, photo_license and photo_file_url (the file's Wikimedia Commons page) are the credit's parts, null for the site's own images.",
      address_town: "address.town is the venue's town for a postal line \"street_line, town, ST zip\": the town the address line itself names, else the town for the ZIP from the GeoNames US postal code table (CC BY 4.0, geonames.org) when its state matches, else null; a hand-set override (TOWN_OVERRIDES) wins over both. address.town_source says which (street | zip | override). address.city remains MatchDay's market name.",
      neighborhood: "The venue's public area label (\"North Austin\"), set on Clubhouse Field Ops. Null when none is set.",
    },
    totals: {
      live_cities: cities.filter((c) => c.status === "live").length,
      launching_cities: cities.filter((c) => c.status === "launching").length,
      live_fields: cities.reduce((s, c) => s + c.fields.filter((f) => f.status === "live").length, 0),
      upcoming_fields: cities.reduce((s, c) => s + c.fields.filter((f) => f.status === "upcoming").length, 0),
      matches_all_time: [...inp.cityTotals].filter(([a]) => !EXCLUDED_CITY_ABBRS.has(a)).reduce((s, [, t]) => s + t.matchesAllTime, 0),
      players_all_time: inp.playersAllTime,
      matches_display: displayCount([...inp.cityTotals].filter(([a]) => !EXCLUDED_CITY_ABBRS.has(a)).reduce((s, [, t]) => s + t.matchesAllTime, 0)),
      players_display: displayCount(inp.playersAllTime),
    },
    cities,
  };
}
