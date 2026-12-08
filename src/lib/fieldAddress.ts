// THE FIELD FORM'S ADDRESS SEARCH: turning one OpenStreetMap (Nominatim) result into what the field
// form stores, and the "no town after the street" check. Pure, so the route and the form share it.
//
// THE TEXT IS STREET PLUS TOWN: "1655 W Klein Rd, New Braunfels", the street USPS-shortened (uspsStreet)
// and the town as OSM wrote it. No state, no zip in the text; the
// zip has its own field. The town is OSM's city, then town, then village. NEVER the county: an
// unincorporated address with no city/town/village gets the street only, and the form's no-town
// warning shows so staff type the town by hand.

/** The parts of Nominatim's `address` object (addressdetails=1) this file reads. */
export type OsmAddress = {
  house_number?: string; road?: string; city?: string; town?: string; village?: string;
  postcode?: string; county?: string;
};

export type FieldGeocodeHit = {
  /** OSM's full display name, shown in the result list so staff can tell results apart. */
  label: string;
  /** What Address is filled with: street, then ", town" when OSM gave one. */
  address: string;
  /** The town used, or null when OSM gave no city, town or village. */
  town: string | null;
  /** Five digits, or null when OSM gave no US zip. */
  zip: string | null;
  lat: number;
  lng: number;
};

/** City, then town, then village. The county is never a town. */
export function osmTown(a: OsmAddress | undefined): string | null {
  const t = (a?.city ?? a?.town ?? a?.village ?? "").trim();
  return t || null;
}

/* USPS STREET ABBREVIATIONS (Publication 28): OSM spells streets out ("West Klein Road"); the field
 * form stores them the way an envelope would ("W Klein Rd"). Only the ROAD is shortened, never the
 * town and never a place name used in place of a road. */
const DIRECTIONS: Record<string, string> = {
  north: "N", south: "S", east: "E", west: "W",
  northeast: "NE", northwest: "NW", southeast: "SE", southwest: "SW",
};
const SUFFIXES: Record<string, string> = {
  road: "Rd", street: "St", drive: "Dr", lane: "Ln", boulevard: "Blvd", avenue: "Ave",
  parkway: "Pkwy", freeway: "Fwy", highway: "Hwy", court: "Ct", trail: "Trl", circle: "Cir", place: "Pl",
};

/** "West Klein Road" → "W Klein Rd"; "North East Loop 410" → "NE Loop 410"; "State Highway 46" →
 *  "State Hwy 46". Directions are shortened at the START or END of the road (pre- and
 *  post-directional), joined first when OSM writes a combo as two words. A suffix word is shortened
 *  where a suffix sits: last, or followed only by a direction or a route number. A word in the middle
 *  of a name ("Old Place Ranch Rd") is left alone. */
export function uspsStreet(road: string): string {
  const words = road.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "";
  const lc = (w: string) => w.toLowerCase().replace(/\.$/, "");
  // Join a two-word combo direction ("North East") into one token at either end.
  const joinCombo = (i: number) => {
    const a = lc(words[i] ?? ""), b = lc(words[i + 1] ?? "");
    if ((a === "north" || a === "south") && (b === "east" || b === "west")) words.splice(i, 2, a + b);
  };
  joinCombo(0);
  if (words.length >= 3) joinCombo(words.length - 2);
  const isDir = (w: string | undefined) => w != null && lc(w) in DIRECTIONS;
  const isRouteNo = (w: string | undefined) => w != null && /^\d+[a-z]?$/i.test(w);
  const out = words.map((w, i) => {
    const k = lc(w);
    const last = i === words.length - 1;
    if (k in DIRECTIONS && (i === 0 || last) && words.length > 1) return DIRECTIONS[k];
    if (k in SUFFIXES && i > 0) {
      const rest = words.slice(i + 1);
      const suffixPosition = rest.length === 0
        || rest.every((r) => isDir(r) || isRouteNo(r));
      if (suffixPosition) return SUFFIXES[k];
    }
    return w;
  });
  return out.join(" ");
}

/** House number and road (USPS-shortened); with no road, the first part of the display name (a
 *  place's own name, left as OSM wrote it). */
export function osmStreet(a: OsmAddress | undefined, displayName: string): string {
  const road = (a?.road ?? "").trim();
  if (road) return [a?.house_number?.trim(), uspsStreet(road)].filter(Boolean).join(" ");
  return displayName.split(",")[0].trim();
}

/** The 5-digit zip from OSM's postcode ("78130" or "78130-1234"); null for anything else. */
export function osmZip(a: OsmAddress | undefined): string | null {
  const m = /^\s*(\d{5})(?:-\d{4})?\s*$/.exec(a?.postcode ?? "");
  return m ? m[1] : null;
}

export function toFieldHit(r: { display_name?: string; lat?: string; lon?: string; address?: OsmAddress }): FieldGeocodeHit | null {
  const lat = Number(r.lat), lng = Number(r.lon);
  if (!r.display_name || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const street = osmStreet(r.address, r.display_name);
  const town = osmTown(r.address);
  return {
    label: r.display_name,
    address: town && town !== street ? `${street}, ${town}` : street,
    town, zip: osmZip(r.address), lat, lng,
  };
}

/** True when the Address text has something after the street: a comma, then a non-blank part.
 *  "1655 W Klein Rd, New Braunfels" → true; "1655 W Klein Rd" and "1655 W Klein Rd," → false. */
export function hasTownAfterStreet(address: string): boolean {
  const parts = address.split(",").map((p) => p.trim());
  return parts.length >= 2 && parts[0] !== "" && parts.slice(1).some((p) => p !== "");
}
