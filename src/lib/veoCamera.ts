/* VEO FILM MATCHING BY CAMERA AND START TIME (Ryan, 2026-12-30). Pure: no IO, no clock.
 *
 * The title used to be the whole match: a film posted only when its title named a venue code, a date
 * and a time the parser could read. "9PM SC Match Dec 29, 2026" starts with the time, so its code read
 * as empty and it queued. The camera knows where it was and when it started, so that is what picks the
 * match now, and the title only breaks ties or raises a flag.
 *
 * WHAT WAS MEASURED (2026-12-30, all 696 stored films against Veo's match record, docs/matchday-api-facts.md):
 *   - 693 of 696 returned a camera ID and a start with no login; 3 were 404.
 *   - `start` and `end` are TRUE INSTANTS (ISO with a Copenhagen offset). They are compared with
 *     mdapi_matches.start_date_utc / end_date_utc, which are true UTC. No wall clock is involved, so this
 *     file never touches the `start_date` wall-clock model except to read a match's own local hour for
 *     the title-time tie-break (matchLocalStart in veo.ts, which owns that model).
 *   - 33 films carry a PLACEHOLDER start of exactly 12:00:00 Copenhagen. For those, start = end - duration.
 *   - Against the match each posted film went into, the recording starts a median of 13 minutes after
 *     kickoff, 95% within 30. The window is 10 minutes before to 50 minutes after; moving the late edge
 *     between 35 and 60 changed at most 3 of 254 results and never added a wrong one.
 *   - Dry run against the 254 posted films: 245 the same match, 2 different (both titles had the wrong
 *     date), 7 undecided.
 *
 * THE ORDER OF EVIDENCE: the camera's cities, the time window, then the VENUE (Ryan, 2026-12-30: "what
 * matters is getting the right venue"): the venue the title names, the camera mark in the match name,
 * then the camera's usual venue, which counts only when every film from it in the last 30 days that could
 * be placed was there (or staff set one). One venue left: matches at the same time there all get the film
 * unless exactly one carries the camera mark. Different times at one venue: the title's time, or review. */

import { CITY_CODE_TO_DISPLAY } from "./scheduleReconcile";
import {
  hasCameraEmoji,
  matchLocalStart,
  normalizeVeoSubject,
  parseVeoSubject,
  resolveVeoCodeScored,
  type VeoFieldCode,
} from "./veo";

/** Minutes the recording may start BEFORE kickoff and still be that match's film. */
export const CAMERA_EARLY_MIN = 10;
/** Minutes the recording may start AFTER kickoff. */
export const CAMERA_LATE_MIN = 50;
/** Minutes of the match the film must cover (or half the film, when the film is shorter than 30 minutes). */
export const CAMERA_MIN_OVERLAP_MIN = 15;
/** A film this long that also covers half of the next match on the same field goes to both. */
export const BACK_TO_BACK_MIN_FILM_MIN = 90;
export const BACK_TO_BACK_GAP_MIN = 15;
/** A title time further than this from the chosen match's kickoff is a contradiction, not a late start. */
export const TITLE_TIME_CONTRADICTION_MIN = 90;
/** How close a title time must be to a kickoff to break a tie. */
export const TITLE_TIME_TIE_MIN = 20;

// ───────────────────────────── the Veo record ─────────────────────────────

export type VeoRecord = {
  cameraId: string | null; // blank on some older recordings
  startMs: number;
  endMs: number;
  durationS: number | null;
  /** True when Veo's start was the 12:00:00 placeholder and startMs is end minus length. */
  startEstimated: boolean;
  title: string | null;
  /** The Veo club the film sits in ("okc-v5667f8f") and its name. A check on the camera's city, never the city itself. */
  clubSlug?: string | null;
  clubTitle?: string | null;
};

/** Read Veo's match record. Null when it has no usable start and end, which the caller treats as "not ready". */
export function parseVeoRecord(json: unknown): VeoRecord | null {
  if (!json || typeof json !== "object") return null;
  const d = json as Record<string, unknown>;
  const startStr = typeof d.start === "string" ? d.start : null;
  const endStr = typeof d.end === "string" ? d.end : null;
  if (!startStr || !endStr) return null;
  const rawStart = Date.parse(startStr);
  const endMs = Date.parse(endStr);
  if (!Number.isFinite(rawStart) || !Number.isFinite(endMs)) return null;
  const durationS = typeof d.duration === "number" && Number.isFinite(d.duration) && d.duration > 0 ? Math.round(d.duration) : null;
  /* THE PLACEHOLDER: exactly 12:00:00 on the string's own clock, and a start-to-end span that is not the
   * film's length. 33 of 693 had it; some sit on the wrong day, and a few have the end BEFORE the start.
   * A real film that happened to start at noon sharp has a span equal to its length and is left alone. */
  const noonSharp = /T12:00:00(?:\.0+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(startStr);
  const spanOff = durationS != null && Math.abs((endMs - rawStart) / 1000 - durationS) > 300;
  const startEstimated = noonSharp && spanOff;
  const startMs = startEstimated ? endMs - durationS! * 1000 : rawStart;
  if (endMs <= startMs) return null;
  const cam = typeof d.camera === "string" && d.camera.trim() ? d.camera.trim() : null;
  const club = d.club && typeof d.club === "object" ? (d.club as Record<string, unknown>) : null;
  return {
    cameraId: cam, startMs, endMs, durationS, startEstimated, title: typeof d.title === "string" ? d.title : null,
    clubSlug: club && typeof club.slug === "string" && club.slug.trim() ? club.slug.trim() : null,
    clubTitle: club && typeof club.title === "string" ? club.title : null,
  };
}

// ───────────────────────────── the inputs ─────────────────────────────

export type VeoCamera = {
  cameraId: string;
  serial: string | null;
  cities: string[]; // city codes; empty = a new camera
  /** A staff override for the usual venue (any field at it). Empty = worked out from recent films. */
  usualFieldIds: number[];
  autoPost: boolean;
};

/** A live (not deleted) match near the recording, from any city. */
export type WindowMatch = {
  apiId: number;
  fieldId: number | null;
  fieldTitle: string | null;
  city: string | null; // city_identifier
  name: string | null;
  startMs: number; // start_date_utc
  endMs: number; // end_date_utc
  /** The venue this field belongs to (venueKeys below): fields at one location share it. */
  venue: string;
  /** start_date, the WALL CLOCK string. Read only through matchLocalStart. */
  startWall: string | null;
  isCancelled: boolean;
};

export type CameraReason =
  | "one_match" // post
  | "back_to_back" // post to two
  | "same_venue" // post to every match at one venue at the same time
  | "no_record" // Veo had nothing usable; the caller falls back to the title
  | "no_camera" // the record has no camera ID; the caller falls back to the title
  | "new_camera" // no city set
  | "camera_off" // this camera's own switch is off
  | "no_match"
  | "several_matches"
  | "title_other_field"
  | "camera_moved"
  | "title_time_disagrees"
  | "title_date_disagrees"
  | "two_cities_needs_title"
  | "club_disagrees"; // the film's Veo club is in a city the camera is not set to

export type CameraDecision = {
  action: "post" | "review";
  reason: CameraReason;
  /** The matches to post to (one, or two back to back). Empty on review. */
  apiIds: number[];
  /** Likely matches for the review page, most likely first. */
  candidates: number[];
  /** What narrowed it, in order, e.g. ["title field", "usual field"]. */
  why: string[];
  /** Set with camera_moved: the city the title points at. */
  movedTo: string | null;
};

/** Plain words for each reason, for the pages. No em dashes. */
export const CAMERA_REASON_LABEL: Record<CameraReason, string> = {
  one_match: "One match fits",
  back_to_back: "Covers two back to back matches",
  same_venue: "Same venue, same time",
  no_record: "No Veo record, matched by title",
  no_camera: "Veo record has no camera, matched by title",
  new_camera: "New camera, pick a city",
  camera_off: "Auto-post is off for this camera",
  no_match: "No match at that time",
  several_matches: "Several matches fit",
  title_other_field: "Title names a different field",
  camera_moved: "Camera may have moved",
  title_time_disagrees: "Title time disagrees with the camera",
  title_date_disagrees: "Title date disagrees with the camera",
  two_cities_needs_title: "Camera covers two cities and the title names no field",
  club_disagrees: "Camera's city and its Veo club disagree",
};

// ───────────────────────────── what the title says ─────────────────────────────

const GENERIC = new Set([
  "PARK", "FIELD", "FIELDS", "SOCCER", "SCHOOL", "HIGH", "STADIUM", "MATCH", "MATCHES", "MATCHDAY", "CENTER",
  "CENTRAL", "COMPLEX", "INDOOR", "OUTDOOR", "EARLY", "COLLEGE", "MIDDLE", "THE", "TRAINING", "SPORTS", "ATHLETIC",
  "FUTBOL", "NORTH", "SOUTH", "EAST", "WEST", "TOURNEY", "PREMIER", "DISCOUNT", "DISCOUNTED", "FAMILY",
  "UNTITLED", "RECORDING", "PARTIDO", "GAME", "WON", "WIN", "BLUE", "ORANGE", "WHITE", "GREEN", "RED", "BLACK",
  "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "SEPT", "OCT", "NOV", "DEC",
  "JANUARY", "FEBRUARY", "MARCH", "APRIL", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER",
  "MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY",
]);

const bareTitle = (subject: string) => subject.replace(/\s+is ready to watch.*$/i, "").trim();
const isCameraStamp = (subject: string) => /untitled recording/i.test(subject);

/** The field ids the title names among `matches`.
 *
 * A CODE IS READ INSIDE THE CITY IT IS ASKED ABOUT (Ryan, 2026-12-30). "SC" is Soccer Central in San Antonio
 * and Scissortail in Oklahoma City: the Oklahoma City manager writes SC for Scissortail, and camera 3d6b's
 * films were posted into San Antonio chats because a code was treated as naming one place everywhere. So:
 *   - `inCity` (the matches are in the camera's own city): a veo code names its fields when they are here;
 *     a code whose fields are NOT here is read as an abbreviation, a 2+ letter prefix of a field's own word
 *     (SC for Scissortail); and a 3+ letter prefix of a field word counts too (ROW for Rowlett).
 *   - not `inCity` (matches in OTHER cities, asked only to notice a moved camera): codes are ignored
 *     entirely and only a field's whole distinctive word counts ("Scissortail", "Rowlett"). An abbreviation
 *     is never proof the camera is somewhere else. */
export function titleFieldIds(
  subject: string,
  matches: readonly Pick<WindowMatch, "fieldId" | "fieldTitle">[],
  codes: Record<string, VeoFieldCode>,
  inCity = true,
): Set<number> {
  const out = new Set<number>();
  if (isCameraStamp(subject)) return out;
  const present = new Set(matches.map((m) => m.fieldId).filter((x): x is number => x != null));
  const title = normalizeVeoSubject(bareTitle(subject)).toUpperCase();
  const squashed = title.replace(/[^A-Z0-9]+/g, " ").trim();
  const tokens = squashed.split(" ").filter(Boolean);
  const tokenSet = new Set(tokens);
  const fieldWords = (m: Pick<WindowMatch, "fieldTitle">) => String(m.fieldTitle ?? "").toUpperCase().replace(/[^A-Z]+/g, " ").split(" ").filter((w) => w.length >= 4 && !GENERIC.has(w));
  const words = tokens.map((t) => t.replace(/[0-9]+/g, "")).filter((t) => t.length >= 3 && !GENERIC.has(t));

  if (!inCity) {
    for (const m of matches) if (m.fieldId != null && fieldWords(m).some((w) => words.includes(w))) out.add(m.fieldId);
    return out;
  }

  const abbreviations = new Set<string>(); // code tokens whose own fields are not in this city
  const named = (v: VeoFieldCode, token: string) => {
    const here = v.fieldIds.filter((f) => present.has(f));
    if (here.length) for (const f of here) out.add(f);
    else if (/^[A-Z]{2,}$/.test(token)) abbreviations.add(token);
  };
  for (const [key, v] of Object.entries(codes)) {
    const flat = key.replace(/\s+/g, "");
    if (tokenSet.has(flat) || ` ${squashed} `.includes(` ${key} `)) named(v, flat);
  }
  const parsed = parseVeoSubject(subject);
  if (parsed.ok && parsed.value.code) {
    const r = resolveVeoCodeScored(parsed.value.code, codes);
    if (r.field) named(r.field, parsed.value.code.replace(/[^A-Z]/g, ""));
  }
  for (const m of matches) {
    if (m.fieldId == null) continue;
    const fw = fieldWords(m);
    if (fw.some((w) => words.some((t) => w === t || w.startsWith(t)) || [...abbreviations].some((a) => w.startsWith(a)))) out.add(m.fieldId);
  }
  return out;
}

/** The veo codes the title names (a whole token, or the title parser's own resolver), whether or not any
 *  match on their fields is in hand. This is how "SC" is known to mean San Antonio on a night Soccer
 *  Central has nothing in the window. */
export function titleCodes(subject: string, codes: Record<string, VeoFieldCode>): VeoFieldCode[] {
  if (isCameraStamp(subject)) return [];
  const squashed = normalizeVeoSubject(bareTitle(subject)).toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();
  const tokenSet = new Set(squashed.split(" ").filter(Boolean));
  const out = new Set<VeoFieldCode>();
  for (const [key, v] of Object.entries(codes)) {
    if (tokenSet.has(key.replace(/\s+/g, "")) || ` ${squashed} `.includes(` ${key} `)) out.add(v);
  }
  const parsed = parseVeoSubject(subject);
  if (parsed.ok && parsed.value.code) { const r = resolveVeoCodeScored(parsed.value.code, codes); if (r.field) out.add(r.field); }
  return [...out];
}

/** A veo code's city (a display name, "San Antonio") as a city code ("SATX"), or null. */
const cityCodeOf = (display: string): string | null => Object.entries(CITY_CODE_TO_DISPLAY).find(([, d]) => d === display)?.[0] ?? null;

/** Minutes since midnight of an explicit am/pm time in the title, or null. A bare "8" or a stamp is not a time. */
export function titleTimeMinutes(subject: string): number | null {
  if (isCameraStamp(subject)) return null;
  const t = normalizeVeoSubject(bareTitle(subject));
  const m = /(?<![\d:/.-])(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m/i.exec(t);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (h < 1 || h > 12 || min > 59) return null;
  h %= 12;
  if (m[3].toLowerCase() === "p") h += 12;
  return h * 60 + min;
}

/** Month and day the title states, when the title parser can read one. */
export function titleMonthDay(subject: string): { month: number; day: number } | null {
  if (isCameraStamp(subject)) return null;
  const p = parseVeoSubject(subject);
  return p.ok ? { month: p.value.month, day: p.value.day } : null;
}

// ───────────────────────────── the decision ─────────────────────────────

type Fit = { m: WindowMatch; lateMin: number; overlapMin: number };

/** Matches whose kickoff the recording start fits, cancelled ones skipped. */
export function fitsInWindow(rec: Pick<VeoRecord, "startMs" | "endMs">, matches: readonly WindowMatch[]): Fit[] {
  const filmMin = (rec.endMs - rec.startMs) / 60000;
  const need = Math.min(CAMERA_MIN_OVERLAP_MIN, filmMin * 0.5);
  const out: Fit[] = [];
  for (const m of matches) {
    if (m.isCancelled) continue;
    const lateMin = (rec.startMs - m.startMs) / 60000;
    if (lateMin < -CAMERA_EARLY_MIN || lateMin > CAMERA_LATE_MIN) continue;
    const overlapMin = Math.max(0, Math.min(rec.endMs, m.endMs) - Math.max(rec.startMs, m.startMs)) / 60000;
    if (overlapMin < need) continue;
    out.push({ m, lateMin, overlapMin });
  }
  // most likely first: the kickoff nearest the typical 13 minute late start
  return out.sort((a, b) => Math.abs(a.lateMin - 13) - Math.abs(b.lateMin - 13));
}

const localMinutes = (m: WindowMatch) => matchLocalStart(m.startWall)?.minutes ?? null;
const localMonthDay = (m: WindowMatch) => {
  const d = matchLocalStart(m.startWall)?.date; // "YYYY-MM-DD", the match's own local day
  return d ? { month: Number(d.slice(5, 7)), day: Number(d.slice(8, 10)) } : null;
};
/** Days between two month/day pairs, ignoring the year, wrapping over New Year. */
function dayGap(a: { month: number; day: number }, b: { month: number; day: number }): number {
  const doy = (x: { month: number; day: number }) => Math.round((Date.UTC(2024, x.month - 1, x.day) - Date.UTC(2024, 0, 1)) / 86400000);
  const g = Math.abs(doy(a) - doy(b));
  return Math.min(g, 366 - g);
}

/** Kickoffs this close together are "the same time" (Field A and Field B at one complex). */
export const SAME_TIME_MIN = 15;

export function decideByCamera(args: {
  subject: string;
  record: VeoRecord | null;
  camera: VeoCamera | null;
  /** Live matches from EVERY city near the recording (the caller loads start - 3h to end + 3h). */
  matches: readonly WindowMatch[];
  codes: Record<string, VeoFieldCode>;
  /** The venue of every film from this camera in the last 30 days that was placed (posted or assigned).
   *  The camera has a usual venue only when this is non-empty and every entry is the same venue. */
  recentVenues?: readonly string[];
  /** The cities of the film's Veo club, when the club is known and says something. NULL OR EMPTY = NO OPINION:
   *  an unknown club, or one whose name is not a place (the Veo club called "El Paso" has held Houston
   *  cameras and now a Dallas one, so its cities are empty). No opinion never sends a film to review and
   *  never suggests a city; the camera decides. */
  clubCities?: readonly string[] | null;
}): CameraDecision {
  const { subject, record, camera, matches, codes, recentVenues = [], clubCities = null } = args;
  const review = (reason: CameraReason, candidates: number[] = [], why: string[] = [], movedTo: string | null = null): CameraDecision =>
    ({ action: "review", reason, apiIds: [], candidates, why, movedTo });

  if (!record) return review("no_record");
  if (!record.cameraId) return review("no_camera");

  const allFits = fitsInWindow(record, matches);
  const ids = (fs: readonly Fit[]) => fs.map((f) => f.m.apiId);

  if (!camera || camera.cities.length === 0) return review("new_camera", ids(allFits));

  /* THE VEO CLUB IS A CHECK ON THE CAMERA'S CITY (Ryan, 2026-12-30). 3d6b was set to San Antonio from where
   * its films had been posted, and those posts were the mistake; its club was Oklahoma City all along. A
   * club that names cities none of which the camera is set to means one of the two is wrong: a person
   * decides, with the matches in the CLUB's cities listed first. */
  if (clubCities && clubCities.length > 0 && !camera.cities.some((c) => clubCities.includes(c))) {
    const inClub = allFits.filter((f) => f.m.city != null && clubCities.includes(f.m.city));
    const inCam = allFits.filter((f) => f.m.city != null && camera.cities.includes(f.m.city));
    return review("club_disagrees", [...ids(inClub), ...ids(inCam)], [], clubCities[0]);
  }

  const inCity = (m: WindowMatch) => m.city != null && camera.cities.includes(m.city);
  const cityFits = allFits.filter((f) => inCity(f.m));
  const cityMatches = matches.filter(inCity);
  const otherMatches = matches.filter((m) => !inCity(m));
  const venueOfField = new Map<number, string>();
  for (const m of matches) if (m.fieldId != null) venueOfField.set(m.fieldId, m.venue);
  const venuesOf = (fieldIds: Iterable<number>) => new Set([...fieldIds].map((f) => venueOfField.get(f)).filter((v): v is string => !!v));

  /* WHAT THE TITLE NAMES IS A VENUE, NOT A FIELD (Ryan, 2026-12-30: "what matters is getting the right
   * venue"). A title that says SC names every field at Soccer Central. */
  const namedIn = venuesOf(titleFieldIds(subject, cityMatches, codes));
  const namedOutFields = titleFieldIds(subject, otherMatches, codes, false); // whole field words only, never a code
  const why: string[] = [];
  let cand = cityFits;

  if (namedIn.size > 0) {
    const k = cityFits.filter((f) => namedIn.has(f.m.venue));
    if (k.length === 0) return review("title_other_field", ids(cityFits));
    if (new Set(k.map((f) => f.m.venue)).size < new Set(cand.map((f) => f.m.venue)).size) why.push("title venue");
    cand = k;
  } else if (titleCodes(subject, codes).some((c) => { const cc = cityCodeOf(c.city); return cc != null && camera.cities.includes(cc); })) {
    /* THE TITLE NAMES A VENUE IN THIS CAMERA'S CITY AND NOTHING THERE FITS. The match that does fit is
     * somewhere the title did not say, so a person decides. */
    return review("title_other_field", ids(cityFits));
  } else if (namedOutFields.size > 0) {
    /* THE TITLE NAMES A FIELD, BY ITS OWN WORD, IN A CITY THIS CAMERA IS NOT SET TO. Cameras do get moved (Ryan), so this
     * is never posted on the camera's say-so: it goes to review, saying the camera may have moved, with
     * the matches on the named field listed first. */
    const there = allFits.filter((f) => f.m.fieldId != null && namedOutFields.has(f.m.fieldId));
    const movedTo = otherMatches.find((m) => m.fieldId != null && namedOutFields.has(m.fieldId))?.city ?? null;
    return review("camera_moved", [...ids(there), ...ids(cityFits)], [], movedTo);
  }

  if (cand.length === 0) return review("no_match");

  const venuesLeft = () => new Set(cand.map((f) => f.m.venue));
  /** Keep only the venues that pass, when that leaves at least one and removes at least one. */
  const narrowVenues = (label: string, keep: (venue: string) => boolean) => {
    const before = venuesLeft();
    if (before.size <= 1) return;
    const kept = [...before].filter(keep);
    if (kept.length >= 1 && kept.length < before.size) { cand = cand.filter((f) => kept.includes(f.m.venue)); why.push(label); }
  };

  // DIFFERENT VENUES: the title's venue was applied above; then the camera mark; then the usual venue.
  narrowVenues("camera mark", (v) => cand.some((f) => f.m.venue === v && hasCameraEmoji(f.m.name)));
  if (venuesLeft().size > 1) {
    /* THE USUAL VENUE. A staff override is believed as it stands. Without one, the camera has a usual
     * venue only if EVERY film from it in the last 30 days that could be placed was at that one venue. */
    const override = venuesOf(camera.usualFieldIds);
    const derived = recentVenues.length > 0 && recentVenues.every((v) => v === recentVenues[0]) ? recentVenues[0] : null;
    if (override.size > 0) narrowVenues("usual venue (set by staff)", (v) => override.has(v));
    else if (derived) narrowVenues("usual venue", (v) => v === derived);
  }
  if (venuesLeft().size > 1) return review("several_matches", ids(cand), why);

  // ONE VENUE. Matches at different times there are told apart by the title's time, or go to review.
  const groups: Fit[][] = [];
  for (const f of [...cand].sort((a, b) => a.m.startMs - b.m.startMs)) {
    const g = groups[groups.length - 1];
    if (g && Math.abs(f.m.startMs - g[0].m.startMs) <= SAME_TIME_MIN * 60000) g.push(f);
    else groups.push([f]);
  }
  const tm = titleTimeMinutes(subject);
  let group = groups[0];
  if (groups.length > 1) {
    const near = tm == null ? [] : groups.filter((g) => { const lm = localMinutes(g[0].m); return lm != null && Math.abs(lm - tm) <= TITLE_TIME_TIE_MIN; });
    if (near.length !== 1) return review("several_matches", ids(cand), why);
    group = near[0];
    why.push("title time");
  }

  /* SAME VENUE, SAME TIME (Field A and Field B). Never a review: the one with the camera mark gets the
   * film; if none or more than one has the mark, they all get it. */
  let chosen: WindowMatch[];
  if (group.length === 1) chosen = [group[0].m];
  else {
    const marked = group.filter((f) => hasCameraEmoji(f.m.name));
    if (marked.length === 1) { chosen = [marked[0].m]; why.push("camera mark"); }
    else { chosen = group.map((f) => f.m); why.push("same venue, same time: all of them"); }
  }
  const first = chosen[0];

  // The title clearly contradicts the camera's match: review, with that match listed.
  const lm = localMinutes(first);
  if (tm != null && lm != null) {
    const gap = Math.abs(lm - tm);
    if (Math.min(gap, 1440 - gap) > TITLE_TIME_CONTRADICTION_MIN) return review("title_time_disagrees", chosen.map((m) => m.apiId), why);
  }
  const td = titleMonthDay(subject);
  const md = localMonthDay(first);
  if (td && md && dayGap(td, md) > 1) return review("title_date_disagrees", chosen.map((m) => m.apiId), why);

  /* A CAMERA SET TO MORE THAN ONE CITY (Ryan, 2026-12-30: f302 films in Houston and Dallas). It posts only
   * when exactly one match fits across all its cities AND the title names that match's venue. */
  if (camera.cities.length > 1) {
    if (cityFits.length !== 1 || !namedIn.has(first.venue)) return review("two_cities_needs_title", ids(cityFits), why);
  }

  // Back to back: a long film that also covers at least half of the next match on the same field.
  const out = chosen.map((m) => m.apiId);
  let backToBack = false;
  const filmMin = (record.endMs - record.startMs) / 60000;
  if (filmMin >= BACK_TO_BACK_MIN_FILM_MIN) {
    for (const c of chosen) {
      if (c.fieldId == null) continue;
      const next = cityMatches.find((m) =>
        !m.isCancelled && !out.includes(m.apiId) && m.fieldId === c.fieldId &&
        Math.abs(m.startMs - c.endMs) <= BACK_TO_BACK_GAP_MIN * 60000 &&
        (Math.min(record.endMs, m.endMs) - m.startMs) / (m.endMs - m.startMs) >= 0.5);
      if (next) { out.push(next.apiId); backToBack = true; }
    }
    if (backToBack) why.push("covers the next match too");
  }
  const reason: CameraReason = backToBack ? "back_to_back" : chosen.length > 1 ? "same_venue" : "one_match";
  return { action: "post", reason, apiIds: out, candidates: out, why, movedTo: null };
}

// ───────────────────────────── venues ─────────────────────────────

export type FieldPlace = { fieldId: number; lat: number | null; lng: number | null; address: string | null; zip: string | null };

/** Fields closer than this are one venue. Two pitches at one complex sit well inside it; the nearest two
 *  separate venues in the data are much further apart (see the facts doc for the measured list). */
export const SAME_VENUE_METERS = 300;

const normAddress = (a: string | null, zip: string | null) => {
  const s = String(a ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();
  return s ? `${s}|${String(zip ?? "").trim()}` : "";
};
function metersBetween(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad, dLng = (bLng - aLng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** VENUES ARE COMPARED BY LOCATION, NOT BY FIELD NAME (Ryan, 2026-12-30). Two fields are one venue when
 *  their coordinates are within SAME_VENUE_METERS, or when they have the same address. A field with
 *  neither is its own venue. Returns field id -> venue key (the smallest field id at the venue). */
export function venueKeys(fields: readonly FieldPlace[]): Map<number, string> {
  const parent = new Map<number, number>(fields.map((f) => [f.fieldId, f.fieldId]));
  const find = (x: number): number => { let r = x; while (parent.get(r)! !== r) r = parent.get(r)!; parent.set(x, r); return r; };
  const join = (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(Math.max(ra, rb), Math.min(ra, rb)); };
  for (let i = 0; i < fields.length; i++) {
    for (let j = i + 1; j < fields.length; j++) {
      const a = fields[i], b = fields[j];
      const near = a.lat != null && a.lng != null && b.lat != null && b.lng != null && metersBetween(a.lat, a.lng, b.lat, b.lng) <= SAME_VENUE_METERS;
      const sameAddr = normAddress(a.address, a.zip) !== "" && normAddress(a.address, a.zip) === normAddress(b.address, b.zip);
      if (near || sameAddr) join(a.fieldId, b.fieldId);
    }
  }
  return new Map(fields.map((f) => [f.fieldId, `v${find(f.fieldId)}`]));
}

// ───────────────────────────── which path decides a film ─────────────────────────────

export type LookupOutcome = "ok" | "not_found" | "login" | "failed"; // failed = timeout, 5xx, not JSON: retry later

/** What happens to a film on arrival, given the switches. Pure so every branch is tested.
 *    title   decide by the title, exactly as before camera matching existed
 *    camera  act on the camera decision
 *    review  do not post; a person picks (the reason is on the camera decision)
 *    wait    the Veo record is not ready; hold the film and look again later */
export function ingestPath(args: {
  autoPost: boolean; // the Veo films tab switch
  cameraMatching: boolean; // veo_settings.camera_matching
  lookup: LookupOutcome;
  record: VeoRecord | null;
  camera: VeoCamera | null;
  /** Lookups already tried for this film, counting this one. */
  attempts: number;
  maxAttempts: number;
}): "title" | "camera" | "review" | "wait" {
  const { cameraMatching, lookup, record, camera, attempts, maxAttempts } = args;
  if (!cameraMatching) return "title"; // today's behaviour, untouched
  if (lookup === "failed") return attempts >= maxAttempts ? "title" : "wait";
  if (lookup !== "ok" || !record || !record.cameraId) return "title"; // missing, needs a login, or no camera on the record
  if (!camera || camera.cities.length === 0) return "review"; // a new camera never auto-posts
  if (!camera.autoPost) return "review";
  return "camera";
}

/** A city to suggest for a camera with none set: the one city whose matches fit most of its films.
 *  Needs at least 3 films and 80% of the films that fit anything. */
export function suggestCity(films: readonly Pick<VeoRecord, "startMs" | "endMs">[], matches: readonly WindowMatch[]): string | null {
  const count = new Map<string, number>();
  let fitted = 0;
  for (const f of films) {
    const cities = new Set(fitsInWindow(f, matches).map((x) => x.m.city).filter((c): c is string => !!c));
    if (cities.size === 0) continue;
    fitted++;
    for (const c of cities) count.set(c, (count.get(c) ?? 0) + 1);
  }
  if (fitted < 3) return null;
  const ranked = [...count.entries()].sort((a, b) => b[1] - a[1]);
  if (!ranked.length || ranked[0][1] / fitted < 0.8) return null;
  if (ranked[1] && ranked[1][1] === ranked[0][1]) return null;
  return ranked[0][0];
}

// ───────────────────────────── lookup health: one alert, not one per film ─────────────────────────────

export type LookupHealth = { failStreak: number; alertSentAtMs: number | null };

/** What one more lookup does to the health record. `alert` is true at most once per outage: when the
 *  streak reaches `threshold` and no alert has gone out in the last 24 hours. A lookup that works clears
 *  both, so the next outage alerts again. */
export function nextLookupHealth(cur: LookupHealth, ok: boolean, nowMs: number, threshold: number): LookupHealth & { alert: boolean } {
  if (ok) return { failStreak: 0, alertSentAtMs: null, alert: false };
  const failStreak = cur.failStreak + 1;
  const alert = failStreak >= threshold && (cur.alertSentAtMs == null || nowMs - cur.alertSentAtMs > 24 * 3600_000);
  return { failStreak, alertSentAtMs: alert ? nowMs : cur.alertSentAtMs, alert };
}

// ───────────────────────────── the city a film is allowed to post in ─────────────────────────────

/** WHERE A FILM MAY BE POSTED, from what Veo's record says, for the TITLE path (Ryan, 2026-12-30: title
 *  matching "must never post to a match in another city" once the camera or the club gives one). Returns
 *  null when neither says anything, which leaves the title to decide as before. When both speak, a match
 *  must be in a city BOTH allow, so a camera and club that disagree allow nothing. */
export function allowedCities(camera: Pick<VeoCamera, "cities"> | null, clubCities: readonly string[] | null | undefined): string[] | null {
  const cam = camera && camera.cities.length ? camera.cities : null;
  const club = clubCities && clubCities.length ? clubCities : null;
  if (cam && club) return cam.filter((c) => club.includes(c));
  return cam ? [...cam] : club ? [...club] : null;
}

/** May the title path post into a match in `matchCity`? True when nothing is known about the film's city. */
export function titleMayPostIn(matchCity: string | null | undefined, allowed: readonly string[] | null): boolean {
  if (allowed == null) return true;
  return matchCity != null && allowed.includes(matchCity);
}

/** A city to suggest for a new camera from its Veo club: only when the club is in exactly one city.
 *  A club with no cities, or with several, suggests nothing. */
export function cityFromClub(clubCities: readonly string[] | null | undefined): string | null {
  return clubCities && clubCities.length === 1 ? clubCities[0] : null;
}
