// WHERE A FIELD IS AND WHERE TO PARK, for the support bot (Ryan, 2027-01-01). Pure.
//
// A player asked how to get to J.J. Pearce and the bot said the address isn't recorded. It was: the bot was
// never given it. The records are read from GET /admin/fields on every draft (aiDraftDeps.loadFields), so an
// edit on the Fields page shows up by itself. Nothing is cached and nothing comes from the match mirror.
//
// WHAT LEAVES FOR THE MODEL IS NAMED, NEVER SPREAD. toFieldRecord copies these and nothing else: the name,
// address, zipcode, parking note, the walking steps the app's field map shows, and, from the description, only
// the sentences about the surface, footwear or a waiver. A field's phone numbers, its contact, our rental rate,
// coordinates and staff settings are not read here, so they can't reach the model. fieldReplyProblem is the
// second lock, on the reply itself.
//
// WHICH FIELDS: the player's upcoming and recent matches, and any field in their city they name. Names that are
// alike (The Hattrick T. and Hattrick Oakridge) go to the one on their booking; when that doesn't settle it,
// unclear_which lists them and the bot asks which match.

import { fieldTokens } from "@/lib/aiDraftClock";
import { resolveCityScope } from "@/lib/cityScope";

export type FieldRecord = {
  id: number; title: string; abbr: string | null; cityCode: string | null;
  address: string | null; zipcode: string | null; parking: string | null;
  walkingSteps: string[]; surfaceAndGear: string | null;
};

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim() : null);

// The API sends the zipcode as a number, so a leading zero is lost (docs/matchday-api-facts.md). Warsaw: 01-452.
export function zipText(v: unknown, cityCode: string | null): string | null {
  const d = String(v ?? "").replace(/\D/g, "");
  if (!d || Number(d) === 0 || d.length > 5) return null;
  const z = d.padStart(5, "0");
  return cityCode === "WAW" ? `${z.slice(0, 2)}-${z.slice(2)}` : z;
}

// The description is marketing copy that also claims formats, times and recording, which the match and
// recorded_fields answer. Only these sentences are kept, and never one with a price, a contact or a rental in it.
const SURFACE_RX = /\b(?:turf|grass|surface|indoor|dome|rooftop|cleats?|studs?|boots|shoes|waiver)\b/i;
const NOT_FOR_PLAYERS_RX = /[$€£]|\bpln\b|\b\d+\s?v\s?\d+\b|\brent(?:al|ed|ing|s)?\b|\brates?\b|\bcontact\b|\bcall\b|\bowner\b|@|\d{3}[\s.)-]*\d{3}[\s.-]*\d{4}/i;
export function surfaceAndGear(description: unknown, fieldId: number | null = null): string | null {
  if (typeof description !== "string") return null;
  const stray = strayWaiver(fieldId, description);
  const kept = description.split(/\n+|(?<=[.!?])\s+/)
    .map((s) => s.replace(/\p{Extended_Pictographic}|\uFE0F/gu, "").replace(/\s*[—–]\s*/g, ", ").replace(/\s+/g, " ").trim())
    .filter((s) => s && !stray(s) && SURFACE_RX.test(s) && !NOT_FOR_PLAYERS_RX.test(s));
  return kept.length ? kept.slice(0, 4).join(" ").slice(0, 500) : null;
}

// THE KATY ISC WAIVER IS KATY INTERNATIONAL'S AND NOBODY ELSE'S (Ryan, 2027-01-01). ATH Katy's record asked for it,
// and its text was copied into Hattrick Oakridge's matches. Anywhere else, text that names it loses every line about
// it, so the bot can't send a player to sign a waiver that field doesn't have. Another venue's own waiver stays.
export const KATY_ISC_FIELD_ID = 1156;
const KATY_ISC_RX = /katy\s?isc/i;
const WAIVER_LINE_RX = /waiver|katy\s?isc|required before play|\btakes about \d+ min|auto-?approved/i;
export const strayWaiver = (fieldId: number | null, whole: string) => (fieldId !== KATY_ISC_FIELD_ID && KATY_ISC_RX.test(whole) ? (line: string) => WAIVER_LINE_RX.test(line) : () => false);

/** One row of GET /admin/fields, cut down to what a player may be told. Null for a retired or nameless field. */
export function toFieldRecord(raw: unknown): FieldRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const title = text(r.title), id = Number(r.id);
  if (!title || !Number.isInteger(id) || r.deletedAt != null) return null;
  const cityCode = text((r.city as { abbr?: unknown } | null | undefined)?.abbr);
  const steps = (Array.isArray(r.mapSteps) ? r.mapSteps : []).map((s) => {
    const o = (s ?? {}) as { title?: unknown; detail?: unknown };
    return [text(o.title), text(o.detail)].filter(Boolean).join(": ");
  }).filter((s) => s && !NOT_FOR_PLAYERS_RX.test(s));
  return {
    id, title, abbr: text(r.abbr), cityCode, address: text(r.address), zipcode: zipText(r.zipcode, cityCode),
    parking: text(r.parkingNote), walkingSteps: steps, surfaceAndGear: surfaceAndGear(r.description, id),
  };
}

// ── which fields a player named ────────────────────────────────────────────────────────────────

// Field words that are also everyday words ("my friends", "round 2"). On their own they name a field only when
// we know the player's city.
const WEAK = new Set(["friends", "select", "star", "central", "round", "rock", "point", "early", "college", "yard", "creek", "onion", "family", "international", "training", "common", "commons", "rich", "stony", "shadow", "earth"]);
const words = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ł/g, "l").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);

// At most one letter off: "Hatrick", "Rowlette".
function oneOff(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length >= b.length) i++;
    if (b.length >= a.length && i <= a.length) j++;
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

// A field's own words: its title, its short name, and the town in its address ("the Hattrick in Tomball"),
// unless the town is the city itself.
function nameTokens(f: FieldRecord): string[] {
  const town = f.address?.includes(",") ? f.address.slice(f.address.lastIndexOf(",") + 1) : "";
  const city = new Set(words(resolveCityScope(f.cityCode)?.name ?? ""));
  return [...new Set([...fieldTokens(f.title), ...fieldTokens(f.abbr ?? ""), ...fieldTokens(town).filter((t) => !city.has(t))].flatMap(words))];
}

type Named = { field: FieldRecord; hit: string[] };
function namedIn(texts: readonly string[], fields: readonly FieldRecord[], cityKnown: boolean): Named[] {
  const w = texts.flatMap((t) => words(t));
  const hay = [...new Set([...w, ...w.slice(1).map((x, i) => w[i] + x)])]; // pairs joined: "hat trick", "west lake"
  const has = (tok: string) => hay.some((x) => x === tok || (tok.length >= 7 && x.length >= 6 && oneOff(x, tok)));
  const all = fields.map((field) => ({ field, hit: nameTokens(field).filter(has) }))
    .filter((n) => n.hit.length > 0 && (cityKnown || n.hit.length > 1 || !WEAK.has(n.hit[0])));
  // "ATH Katy" also touches ATH Pearland by one word: a field named by only part of another's words drops out.
  return all.filter((n) => !all.some((o) => o !== n && o.hit.length > n.hit.length && n.hit.every((t) => o.hit.includes(t))));
}

// ── what the draft is given ────────────────────────────────────────────────────────────────────

export type FieldForModel = {
  field: string;
  /** Each of these is left out when the record has none, so there is nothing to say about it. */
  address?: string; zipcode?: string; parking_note?: string; walking_steps?: string[]; surface_and_gear?: string;
  named_by_player: boolean; their_matches: { kickoff_local: string | null; upcoming: boolean }[];
};
export type DraftFields = { readable: boolean; list: FieldForModel[]; /** Alike names the booking doesn't settle: ask which match. */ unclear_which: string[] };
export const NO_FIELDS: DraftFields = { readable: false, list: [], unclear_which: [] };

export type FieldMatchIn = { fieldId?: number | null; startDate: string | null; startDateUtc: string | null; state: string };
// startDate is LOCAL WALL CLOCK wearing a "Z": printed with timeZone "UTC" so it reads as written.
const wall = (s: string | null) => s && Number.isFinite(Date.parse(s))
  ? new Date(s).toLocaleString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : null;

export function fieldsForDraft(a: {
  /** Null: the read failed. */
  records: readonly FieldRecord[] | null;
  /** The player's matches. Empty for an account we can't confirm. */
  matches: readonly FieldMatchIn[];
  /** What the player just sent, then what they sent before it. The first that names a field counts. */
  texts: readonly (readonly string[])[];
  /** The player's city and the chat's. None known: a field anywhere can be named. */
  cityCodes: readonly (string | null | undefined)[];
  now: number;
}): DraftFields {
  if (!a.records) return NO_FIELDS;
  const isUpcoming = (m: FieldMatchIn) => m.state === "upcoming" && !!m.startDateUtc && Date.parse(m.startDateUtc) > a.now;
  const at = (f: FieldRecord) => a.matches.filter((m) => m.fieldId === f.id);
  const cities = new Set(a.cityCodes.filter((c): c is string => !!c));
  const inCity = a.records.filter((f) => cities.size === 0 || (f.cityCode != null && cities.has(f.cityCode)) || at(f).length > 0);

  let named: Named[] = [];
  for (const t of a.texts) { named = namedIn(t, inCity, cities.size > 0); if (named.length) break; }

  // ALIKE NAMES: an upcoming booking settles it, then a past one.
  const unclear = new Set<string>();
  const dropped = new Set<number>();
  for (const n of named) {
    const alike = named.filter((o) => o === n || o.hit.some((t) => n.hit.includes(t)));
    if (alike.length < 2) continue;
    const up = alike.filter((o) => at(o.field).some(isUpcoming)), any = alike.filter((o) => at(o.field).length > 0);
    const pick = up.length ? up : any;
    if (pick.length === 1) { if (pick[0] !== n) dropped.add(n.field.id); } else for (const o of pick.length ? pick : alike) unclear.add(o.field.title);
  }
  const kept = new Set(named.filter((n) => !dropped.has(n.field.id)).map((n) => n.field.id));
  const list = a.records.filter((f) => kept.has(f.id) || at(f).length > 0)
    .map((f): FieldForModel => ({
      field: f.title,
      ...(f.address ? { address: f.address } : {}),
      ...(f.zipcode ? { zipcode: f.zipcode } : {}),
      ...(f.parking ? { parking_note: f.parking } : {}),
      ...(f.walkingSteps.length ? { walking_steps: f.walkingSteps } : {}),
      ...(f.surfaceAndGear ? { surface_and_gear: f.surfaceAndGear } : {}),
      named_by_player: kept.has(f.id),
      their_matches: at(f).map((m) => ({ kickoff_local: wall(m.startDate), upcoming: isUpcoming(m) })),
    }))
    .sort((x, y) => Number(y.named_by_player) - Number(x.named_by_player) || Number(y.their_matches.some((m) => m.upcoming)) - Number(x.their_matches.some((m) => m.upcoming)));
  return { readable: true, list, unclear_which: [...unclear] };
}

// ── the reply ──────────────────────────────────────────────────────────────────────────────────

const PHONE_IN_REPLY_RX = /\+\d[\d\s().-]{7,}\d|(?<!\d)\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?!\d)|(?<![\d-])\d{3}[.-]\d{4}(?![\d-])/g;
const RATE_RX = /[$€]\s?\d[\d,.]*\s*(?:\/|per|an?|each)\s*(?:hr|hour|half hour|session|field)\b|\b\d[\d,.]*\s*(?:dollars|pln)\s*(?:\/|per|an?)\s*(?:hr|hour)\b|\brental (?:rate|price|cost|fee)[^.!?]{0,30}\d|\bwe (?:pay|rent)\b[^.!?]{0,40}[$€]\s?\d/i;
/** A phone number that isn't the player's own, or what a field costs us. Never in a reply, whatever put it there. */
export function fieldReplyProblem(reply: string, category: string, playerTexts: readonly string[] = []): string | null {
  const plain = reply.replace(/https?:\/\/\S+|\{[^}]*\}/g, " ");
  const theirs = playerTexts.join(" ").replace(/\D/g, "");
  for (const m of plain.match(PHONE_IN_REPLY_RX) ?? []) {
    if (!theirs.includes(m.replace(/\D/g, "").slice(-10))) return "Draft gave out a phone number. A field's contact is never shared.";
  }
  if (RATE_RX.test(plain) || (category === "field_rental" && /[$€]\s?\d/.test(plain))) return "Draft stated a field's rental rate. That is never shared.";
  return null;
}

/** The reply gives one of these fields' street addresses. */
export const givesAddress = (reply: string, fields: DraftFields): boolean =>
  fields.list.some((f) => !!f.address && reply.toLowerCase().includes(f.address.split(",")[0].trim().toLowerCase()));

// "Which gate?" is for the match chat, not for Ryan (2027-01-01). Lights, a locked gate or a closed field is a
// problem on the night and keeps its question.
const PLACE_RX = /\b(?:address|directions?|park(?:ing)?|lots?|gates?|entrances?|enter|get (?:to|in)|located|location|where (?:is|are|exactly)|which field|field number|restrooms?|bathrooms?|turf or grass|surface)\b/i;
const ON_THE_NIGHT_RX = /\b(?:lock\w*|closed|lights?|dark|nobody|no one|host|towed|unsafe|injur\w*|cancel\w*)\b/i;
export const isPlaceQuestion = (q: string) => PLACE_RX.test(q) && !ON_THE_NIGHT_RX.test(q);
