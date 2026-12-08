// THE FIELD FORM'S ADDRESS SEARCH: turning one OpenStreetMap (Nominatim) result into what the field
// form stores, and the "no town after the street" check. Pure, so the route and the form share it.
//
// THE TEXT IS STREET PLUS TOWN: "1655 W Klein Rd, New Braunfels". No state, no zip in the text; the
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

/** House number and road; with no road, the first part of the display name (a place's own name). */
export function osmStreet(a: OsmAddress | undefined, displayName: string): string {
  const road = (a?.road ?? "").trim();
  if (road) return [a?.house_number?.trim(), road].filter(Boolean).join(" ");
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
