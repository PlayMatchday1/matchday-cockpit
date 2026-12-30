import "server-only"; // no-op under --conditions=react-server
/* VEO FILM MATCHING BY CAMERA AND START TIME (Ryan, 2026-12-30). What this decides lands as a message in
 * a chat real players read, so every rule is asserted on the value the matcher computes, never on source.
 *
 * Covers what Ryan asked for by name: time zones, late starts, back to back matches, moved cameras, blank
 * cameras, duplicate emails and Veo being down; plus the venue tie rules, the two-city camera, the
 * placeholder start, the one-alert rule and the wording.
 *   NODE_OPTIONS=--conditions=react-server npx tsx scripts/veo-camera-test.ts
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { VEO_FIELD_CODES, normalizeVeoCode, type VeoFieldCode } from "../src/lib/veo";
import {
  CAMERA_EARLY_MIN, CAMERA_LATE_MIN, CAMERA_REASON_LABEL, allowedCities, cityFromClub, titleMayPostIn, decideByCamera, fitsInWindow, ingestPath, nextLookupHealth, parseVeoRecord,
  suggestCity, titleFieldIds, titleTimeMinutes, venueKeys, type VeoCamera, type VeoRecord, type WindowMatch,
} from "../src/lib/veoCamera";
import { FILM_STATUS_LABEL, cameraLabel, clockIn, filmStatus, normalizeSerial } from "../src/lib/veoAutomationText";
import { NOT_POSTING_QUIET_CITIES, notPostingNames, type CommunityPayload } from "../src/lib/communityNotPosting";
import { fetchVeoRecord, postFilmOnce, VEO_ALERT_STREAK, VEO_MAX_LOOKUPS } from "../src/lib/veoIngest";
import { filmIsInMessages } from "../src/lib/veoPost";

let pass = 0, fail = 0;
const ok = (n: string) => { pass++; console.log(`  ok  ${n}`); };
const bad = (n: string, d = "") => { fail++; console.log(`  XX  ${n} ${d}`); };
const is = (n: string, got: unknown, want: unknown) =>
  JSON.stringify(got) === JSON.stringify(want) ? ok(n) : bad(n, `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
const yes = (n: string, c: boolean, d = "") => (c ? ok(n) : bad(n, d));

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────
const codes: Record<string, VeoFieldCode> = {
  [normalizeVeoCode("SC")]: { finVenueId: 11, fieldIds: [102, 199], fieldLabel: "Soccer Central", city: "San Antonio", confirmed: true },
  [normalizeVeoCode("SCI")]: { finVenueId: 21, fieldIds: [1090], fieldLabel: "Scissortail Park", city: "OKC", confirmed: true },
  [normalizeVeoCode("ATHP")]: { finVenueId: 8, fieldIds: [22, 32], fieldLabel: "ATH Pearland", city: "Houston", confirmed: true },
  [normalizeVeoCode("ATHK")]: { finVenueId: 7, fieldIds: [892], fieldLabel: "ATH Katy", city: "Houston", confirmed: true },
};
// A Central evening in winter (CST, UTC-6): 8:00 PM local is 02:00Z the next day.
const cst = (ymd: string, hm: string) => Date.parse(`${ymd}T${hm}:00-06:00`);
const est = (ymd: string, hm: string) => Date.parse(`${ymd}T${hm}:00-05:00`);
let nextId = 1000;
const match = (o: Partial<WindowMatch> & { startMs: number; city: string; fieldId: number; venue: string; wall: string }): WindowMatch => ({
  apiId: o.apiId ?? nextId++, fieldId: o.fieldId, fieldTitle: o.fieldTitle ?? `Field ${o.fieldId}`, city: o.city, name: o.name ?? "Pickup",
  startMs: o.startMs, endMs: o.endMs ?? o.startMs + 60 * 60000, startWall: `${o.wall}:00+00:00`, isCancelled: o.isCancelled ?? false, venue: o.venue,
});
const rec = (startMs: number, minutes = 62, cameraId: string | null = "cam-sa"): VeoRecord => ({ cameraId, startMs, endMs: startMs + minutes * 60000, durationS: minutes * 60, startEstimated: false, title: null });
const cam = (cities: string[], usualFieldIds: number[] = [], autoPost = true): VeoCamera => ({ cameraId: "cam-sa", serial: null, cities, usualFieldIds, autoPost });
const decide = (subject: string, record: VeoRecord | null, camera: VeoCamera | null, matches: WindowMatch[], recentVenues: string[] = [], clubCities: string[] | null = null) =>
  decideByCamera({ subject: `${subject} is ready to watch!`, record, camera, matches, codes, recentVenues, clubCities });

const D = "2026-12-29";
const sc8 = match({ apiId: 21875, startMs: cst(D, "20:00"), city: "SATX", fieldId: 102, fieldTitle: "Soccer Central Complex", venue: "vSC", wall: `${D}T20:00` });
const sc9 = match({ apiId: 21880, startMs: cst(D, "21:00"), city: "SATX", fieldId: 102, fieldTitle: "Soccer Central Complex", venue: "vSC", wall: `${D}T21:00` });
const sporti9 = match({ apiId: 30001, startMs: cst(D, "21:00"), city: "SATX", fieldId: 500, fieldTitle: "Sporti Soccer Complex", venue: "vSporti", wall: `${D}T21:00` });
const sci9 = match({ apiId: 22064, startMs: cst(D, "21:00"), city: "OKC", fieldId: 1090, fieldTitle: "Scissortail Park", venue: "vSCI", wall: `${D}T21:00` });

async function main() {
// AbortSignal.timeout timers are unref'd: without something holding the loop open, a suite waiting on one
// EXITS 0 WITH NO SUMMARY, which reads as a pass. This holds it open until the summary line.
const keepAlive = setInterval(() => {}, 50);
console.log("— the case that started this: a title the parser could not place —");
{
  // "9PM SC Match Dec 29, 2026" queued as unknown_code. The camera started at 9:12 PM in San Antonio.
  const d = decide("9PM SC Match Dec 29, 2026", rec(cst(D, "21:12")), cam(["SATX"]), [sc8, sc9]);
  is("it posts to the 9:00 PM Soccer Central match", [d.action, d.apiIds], ["post", [21880]]);
  const untitled = decide("Untitled recording 2026-12-30_03-12-41", rec(cst(D, "21:12")), cam(["SATX"]), [sc8, sc9]);
  is("an untitled recording posts on the camera alone", [untitled.action, untitled.apiIds], ["post", [21880]]);
  is("CONTROL: the camera stamp in an untitled title is not read as a time", titleTimeMinutes("Untitled recording 2026-12-30_03-12-41 is ready to watch!"), null);
}

console.log("\n— time zones: Veo's start is a true instant, the match's UTC start is too —");
{
  // Veo writes Copenhagen offsets. 2026-12-30T04:12:36+01:00 is Dec 29, 9:12 PM Central.
  const r = parseVeoRecord({ camera: "c", start: "2026-12-30T04:12:36.5+01:00", end: "2026-12-30T05:14:00+01:00", duration: 3684, title: "x" })!;
  is("a Copenhagen-offset start is the same instant as its Central reading", r.startMs, cst(D, "21:12") + 36500);
  is("…and renders as 9:12 PM in San Antonio", clockIn(r.startMs, "America/Chicago", false), "9:12 PM");
  is("…and as 10:12 PM in Atlanta, an hour ahead", clockIn(r.startMs, "America/New_York", false), "10:12 PM");
  // Atlanta: an 8:30 PM Eastern kickoff, recording from 8:53 PM Eastern.
  const dresden = match({ apiId: 22108, startMs: est(D, "20:30"), city: "ATL", fieldId: 2215, fieldTitle: "Dresden Park", venue: "vDres", wall: `${D}T20:30` });
  const d = decide("Blue vs. ORANGE", rec(est(D, "20:53")), cam(["ATL"]), [dresden]);
  is("an Atlanta film matches on Eastern time", [d.action, d.apiIds], ["post", [22108]]);
  // The same wall-clock numbers read an hour off must NOT match: 8:53 PM CENTRAL is 83 minutes after an 8:30 PM EASTERN kickoff.
  const wrongZone = decide("Blue vs. ORANGE", rec(cst(D, "20:53")), cam(["ATL"]), [dresden]);
  is("CONTROL: the same clock time in the wrong zone fits nothing", [wrongZone.action, wrongZone.reason], ["review", "no_match"]);
  // Daylight time: a July evening in Central is UTC-5.
  const jul = match({ apiId: 31000, startMs: Date.parse("2026-07-24T20:00:00-05:00"), city: "SATX", fieldId: 102, venue: "vSC", wall: "2026-07-24T20:00" });
  const dj = decide("SC | Jul 24 | 8:00PM", parseVeoRecord({ camera: "c", start: "2026-07-25T03:10:22.799405+02:00", end: "2026-07-25T04:16:47.004158+02:00", duration: 3986 }), cam(["SATX"]), [jul]);
  is("a real July record (start 03:10 Copenhagen) matches its 8:00 PM Central kickoff", [dj.action, dj.apiIds], ["post", [31000]]);
}

console.log("\n— late starts: the window is 10 minutes before kickoff to 50 after —");
{
  is("the window constants are the tuned ones", [CAMERA_EARLY_MIN, CAMERA_LATE_MIN], [10, 50]);
  const at = (min: number) => fitsInWindow(rec(sc8.startMs + min * 60000), [sc8]).length;
  is("13 minutes late (the median) fits", at(13), 1);
  is("45 minutes late fits: 15 minutes of the match are on film", at(45), 1);
  is("50 minutes late with only 10 minutes of the match left does not", at(50), 0);
  is("50 minutes late fits a 90 minute match, which still has 40 minutes to run", fitsInWindow(rec(sc8.startMs + 50 * 60000), [{ ...sc8, endMs: sc8.startMs + 90 * 60000 }]).length, 1);
  is("51 minutes late never fits", fitsInWindow(rec(sc8.startMs + 51 * 60000), [{ ...sc8, endMs: sc8.startMs + 90 * 60000 }]).length, 0);
  is("10 minutes early fits", at(-10), 1);
  is("11 minutes early does not", at(-11), 0);
  // 8:35 PM start with hourly matches on one pitch: 35 late for 8:00, 25 EARLY for 9:00. Films start late, not early.
  const d = decide("Untitled recording 2026-12-30_02-35-00", rec(cst(D, "20:35"), 55), cam(["SATX"]), [sc8, sc9]);
  is("a start between two hourly matches belongs to the earlier one", [d.action, d.apiIds], ["post", [21875]]);
  const cancelled = { ...sc8, isCancelled: true };
  is("a cancelled match is never the answer", decide("x", rec(cst(D, "20:12")), cam(["SATX"]), [cancelled]).reason, "no_match");
}

console.log("\n— back to back: one long film over two matches on the same field —");
{
  const sc7 = match({ apiId: 21967, startMs: cst("2026-12-27", "19:00"), city: "SATX", fieldId: 102, fieldTitle: "Soccer Central Complex", venue: "vSC", wall: "2026-12-27T19:00" });
  const sc8b = match({ apiId: 21971, startMs: cst("2026-12-27", "20:00"), city: "SATX", fieldId: 102, fieldTitle: "Soccer Central Complex", venue: "vSC", wall: "2026-12-27T20:00" });
  // The real one: 7:26 PM to 9:12 PM, titled "7PM/8PM Matches Dec 27, 2026".
  const d = decide("7PM/8PM Matches Dec 27, 2026", rec(cst("2026-12-27", "19:26"), 106), cam(["SATX"]), [sc7, sc8b]);
  is("a 106 minute film from 7:26 PM posts to both", [d.action, d.reason, d.apiIds], ["post", "back_to_back", [21967, 21971]]);
  const short = decide("7PM Match", rec(cst("2026-12-27", "19:13"), 62), cam(["SATX"]), [sc7, sc8b]);
  is("CONTROL: a 62 minute film posts to one", [short.action, short.apiIds], ["post", [21967]]);
  const otherField = { ...sc8b, fieldId: 199, apiId: 21999 };
  const d2 = decide("7PM Match", rec(cst("2026-12-27", "19:26"), 106), cam(["SATX"]), [sc7, otherField]);
  is("the next match on a DIFFERENT field is not added", d2.apiIds, [21967]);
}

console.log("\n— same venue, same time: never a review —");
{
  const a = match({ apiId: 1, startMs: cst(D, "20:00"), city: "ATX", fieldId: 10, fieldTitle: "NEMP", venue: "vNEMP", wall: `${D}T20:00`, name: "Pickup" });
  const b = match({ apiId: 2, startMs: cst(D, "20:00"), city: "ATX", fieldId: 17, fieldTitle: "NEMP Tournaments", venue: "vNEMP", wall: `${D}T20:00`, name: "Pickup" });
  const none = decide("Untitled recording 2026-12-30_02-10-00", rec(cst(D, "20:10")), cam(["ATX"]), [a, b]);
  is("no camera mark on either: both get the film", [none.action, none.reason, none.apiIds.sort()], ["post", "same_venue", [1, 2]]);
  const one = decide("Untitled recording 2026-12-30_02-10-00", rec(cst(D, "20:10")), cam(["ATX"]), [a, { ...b, name: "🎥 Tourney" }]);
  is("exactly one carries the camera mark: that one", [one.action, one.apiIds], ["post", [2]]);
  const both = decide("Untitled recording 2026-12-30_02-10-00", rec(cst(D, "20:10")), cam(["ATX"]), [{ ...a, name: "🎥 A" }, { ...b, name: "🎥 B" }]);
  is("both carry it: both get the film", both.apiIds.sort(), [1, 2]);
}

console.log("\n— different venues: title, then camera mark, then the usual venue —");
{
  const tie = [sc9, sporti9];
  const none = decide("Untitled recording 2026-12-30_03-12-00", rec(cst(D, "21:12")), cam(["SATX"]), tie);
  is("two venues and nothing to tell them apart is a review listing both", [none.action, none.reason, none.candidates.sort()], ["review", "several_matches", [21880, 30001]]);
  const titled = decide("9PM SC Match Dec 29, 2026", rec(cst(D, "21:12")), cam(["SATX"]), tie);
  is("the venue named in the title wins", [titled.action, titled.apiIds, titled.why], ["post", [21880], ["title venue"]]);
  const marked = decide("Untitled recording 2026-12-30_03-12-00", rec(cst(D, "21:12")), cam(["SATX"]), [sc9, { ...sporti9, name: "🎥 Sporti" }]);
  is("then the camera mark", [marked.action, marked.apiIds], ["post", [30001]]);
  const usual = decide("Untitled recording 2026-12-30_03-12-00", rec(cst(D, "21:12")), cam(["SATX"]), tie, ["vSC", "vSC", "vSC"]);
  is("then the usual venue, when every placed film in 30 days was there", [usual.action, usual.apiIds, usual.why], ["post", [21880], ["usual venue"]]);
  const mixed = decide("Untitled recording 2026-12-30_03-12-00", rec(cst(D, "21:12")), cam(["SATX"]), tie, ["vSC", "vSC", "vSporti"]);
  is("one film elsewhere in 30 days and there is no usual venue", [mixed.action, mixed.reason], ["review", "several_matches"]);
  const noHistory = decide("Untitled recording 2026-12-30_03-12-00", rec(cst(D, "21:12")), cam(["SATX"]), tie, []);
  is("no placed films, no usual venue", noHistory.action, "review");
  const override = decide("Untitled recording 2026-12-30_03-12-00", rec(cst(D, "21:12")), cam(["SATX"], [500]), tie, ["vSC", "vSC"]);
  is("a staff override beats what recent films say", [override.action, override.apiIds], ["post", [30001]]);
  const onlyOther = decide("Untitled recording 2026-12-30_03-12-00", rec(cst(D, "21:12")), cam(["SATX"], [102]), [sporti9], ["vSC", "vSC"]);
  is("one venue fits and it is not the usual one: post there, the camera moved for the night", [onlyOther.action, onlyOther.apiIds], ["post", [30001]]);
}

console.log("\n— a code is read inside the camera's city: SC is Scissortail in Oklahoma City —");
{
  // The real camera: 3d6b, VC3-124291, Oklahoma City. Its manager writes SC for Scissortail.
  const sci7 = match({ apiId: 22042, startMs: cst("2026-12-28", "19:00"), city: "OKC", fieldId: 1090, fieldTitle: "Scissortail Park", venue: "vSCI", wall: "2026-12-28T19:00" });
  const sc7 = match({ apiId: 22120, startMs: cst("2026-12-28", "19:00"), city: "SATX", fieldId: 102, fieldTitle: "Soccer Central Complex", venue: "vSC", wall: "2026-12-28T19:00" });
  const okc = decide("SC Dec 28, 2026", rec(cst("2026-12-28", "19:19")), cam(["OKC"]), [sci7, sc7], [], ["OKC"]);
  is("SC on an Oklahoma City camera posts to Scissortail", [okc.action, okc.apiIds], ["post", [22042]]);
  const satx = decide("SC Dec 28, 2026", rec(cst("2026-12-28", "19:19")), cam(["SATX"]), [sci7, sc7], [], ["SATX"]);
  is("the same title on a San Antonio camera posts to Soccer Central", [satx.action, satx.apiIds], ["post", [22120]]);
  is("in Oklahoma City, SC names Scissortail", [...titleFieldIds("SC Dec 28, 2026 is ready to watch!", [sci7], codes)], [1090]);
  is("in San Antonio, SC names Soccer Central", [...titleFieldIds("SC Dec 28, 2026 is ready to watch!", [sc7], codes)], [102]);
  // …and it breaks a tie there: two Oklahoma City venues at 7:00, the title says SC.
  const other = match({ apiId: 50, startMs: cst("2026-12-28", "19:00"), city: "OKC", fieldId: 3000, fieldTitle: "Wheeler Park", venue: "vWheeler", wall: "2026-12-28T19:00" });
  const tie = decide("SC Dec 28, 2026", rec(cst("2026-12-28", "19:19")), cam(["OKC"]), [sci7, other]);
  is("…and SC breaks a tie between two Oklahoma City venues", [tie.action, tie.apiIds, tie.why], ["post", [22042], ["title venue"]]);
  const none = decide("SC Dec 28, 2026", rec(cst("2026-12-28", "19:19")), cam(["OKC"]), [other]);
  is("an abbreviation that fits no field here is not a reason for review", [none.action, none.apiIds], ["post", [50]]);
}

console.log("\n— moved cameras: only a field's own word says so —");
{
  const d = decide("Scissortail Dec 29, 2026", rec(cst(D, "21:05")), cam(["SATX"]), [sc9, sci9]);
  is("a title with another city's field name goes to review as a moved camera", [d.action, d.reason, d.movedTo], ["review", "camera_moved", "OKC"]);
  is("…with the match on the named field listed first", d.candidates[0], 22064);
  is("…and it is never posted to the camera's own city", d.apiIds, []);
  const abbrev = decide("SCI Dec 29, 2026", rec(cst(D, "21:05")), cam(["SATX"]), [sc9, sci9]);
  is("another city's CODE alone is not proof the camera moved", abbrev.reason === "camera_moved", false);
  const here = decide("SC Dec 29, 2026", rec(cst(D, "21:05")), cam(["SATX"]), [sc9, sci9]);
  is("CONTROL: a title naming a field in the camera's city posts", [here.action, here.apiIds], ["post", [21880]]);
  const wrongVenue = decide("SC Dec 29 9pm", rec(cst(D, "21:05")), cam(["SATX"]), [sporti9]);
  is("the title names a venue in this city that nothing fits: review", [wrongVenue.action, wrongVenue.reason, wrongVenue.candidates], ["review", "title_other_field", [30001]]);
}

console.log("\n— the Veo club is a check on the camera's city —");
{
  // What happened: 3d6b set to San Antonio, its club Oklahoma City.
  const wrong = decide("SC Dec 29, 2026", rec(cst(D, "21:05")), cam(["SATX"]), [sc9, sci9], [], ["OKC"]);
  is("a camera set to a city its club is not in goes to review", [wrong.action, wrong.reason], ["review", "club_disagrees"]);
  is("…with the match in the CLUB's city listed first", wrong.candidates, [22064, 21880]);
  is("…and nothing is posted", wrong.apiIds, []);
  const agree = decide("SC Dec 29, 2026", rec(cst(D, "21:05")), cam(["SATX"]), [sc9, sci9], [], ["SATX"]);
  is("CONTROL: club and camera agree, it posts", [agree.action, agree.apiIds], ["post", [21880]]);
  const wide = decide("Untitled recording 2026-12-30_03-05-00", rec(cst(D, "21:05")), cam(["SATX"]), [sc9], [], ["DFW", "ATL", "SATX"]);
  is("a club spanning several cities agrees with a camera in one of them", wide.action, "post");
  const unknown = decide("SC Dec 29, 2026", rec(cst(D, "21:05")), cam(["SATX"]), [sc9, sci9], [], null);
  is("an unknown club says nothing", unknown.action, "post");
  /* THE CLUB NAMED "El Paso" (Ryan, 2026-12-30): it has held Houston cameras and now holds f302, the Dallas
   * camera at J. J. Pearce. Its cities are empty, and empty means the camera decides. */
  const jjp = match({ apiId: 60, startMs: cst(D, "20:00"), city: "DFW", fieldId: 4000, fieldTitle: "J. J. Pearce High School", venue: "vJJP", wall: `${D}T20:00` });
  const empty = decide("Match Dec 16, 2026", rec(cst(D, "20:08")), cam(["DFW"]), [jjp], [], []);
  is("a club with NO cities never sends a film to review", [empty.action, empty.apiIds], ["post", [60]]);
  is("…and suggests no city for a new camera", cityFromClub([]), null);
  is("…and does not narrow where a title may post", allowedCities({ cities: ["DFW"] }, []), ["DFW"]);
  is("…and with no camera city either, nothing is known", allowedCities({ cities: [] }, []), null);
  is("CONTROL: the same film with a club that names another city IS a review", decide("Match Dec 16, 2026", rec(cst(D, "20:08")), cam(["DFW"]), [jjp], [], ["ELP"]).reason, "club_disagrees");
  is("a new camera's city is suggested from a one-city club", cityFromClub(["OKC"]), "OKC");
  is("…not from a club in three", cityFromClub(["DFW", "ATL", "STL"]), null);
  is("…and a new camera still does not post, club or no club", decide("SC Dec 29", rec(cst(D, "21:05")), cam([]), [sci9], [], ["OKC"]).reason, "new_camera");
  const r = parseVeoRecord({ camera: "c", start: "2026-12-30T04:12:36+01:00", end: "2026-12-30T05:14:00+01:00", duration: 3684, club: { slug: "okc-v5667f8f", title: "OKC" } })!;
  is("the club is read off Veo's record", [r.clubSlug, r.clubTitle], ["okc-v5667f8f", "OKC"]);
}

console.log("\n— title matching may not post into another city —");
{
  is("no camera and no club: nothing is known, the title decides", allowedCities(null, null), null);
  is("…so any match may be posted to", titleMayPostIn("SATX", null), true);
  const okcCam = allowedCities({ cities: ["OKC"] }, ["OKC"]);
  is("an Oklahoma City camera in the Oklahoma City club allows Oklahoma City", okcCam, ["OKC"]);
  is("…and a San Antonio match is refused (3d6b, tonight)", titleMayPostIn("SATX", okcCam), false);
  is("…while an Oklahoma City match is fine", titleMayPostIn("OKC", okcCam), true);
  is("the club alone is enough when the camera has no city yet", titleMayPostIn("SATX", allowedCities({ cities: [] }, ["OKC"])), false);
  is("the camera alone is enough when the club is unknown", titleMayPostIn("SATX", allowedCities({ cities: ["OKC"] }, null)), false);
  is("a camera and club that disagree allow nothing", [allowedCities({ cities: ["SATX"] }, ["OKC"]), titleMayPostIn("SATX", []), titleMayPostIn("OKC", [])], [[], false, false]);
  is("a three-city club with a Dallas camera allows Dallas only", allowedCities({ cities: ["DFW"] }, ["DFW", "ATL", "STL"]), ["DFW"]);
  is("a match with no city is not posted to when a city is known", titleMayPostIn(null, ["OKC"]), false);
}

console.log("\n— a camera set to two cities (f302: Houston and Dallas) —");
{
  const katy = match({ apiId: 41, startMs: cst(D, "21:15"), city: "HOU", fieldId: 892, fieldTitle: "ATH Katy", venue: "vKaty", wall: `${D}T21:15` });
  const rowlett = match({ apiId: 42, startMs: cst(D, "21:00"), city: "DFW", fieldId: 1321, fieldTitle: "Crossbar Rowlett", venue: "vRow", wall: `${D}T21:00` });
  const two = cam(["HOU", "DFW"]);
  const named = decide("ATHK Dec 29 9:15pm", rec(cst(D, "21:20")), two, [katy]);
  is("one match across both cities and the title names its field: post", [named.action, named.apiIds], ["post", [41]]);
  const unnamed = decide("Untitled recording 2026-12-30_03-20-00", rec(cst(D, "21:20")), two, [katy]);
  is("one match but the title names nothing: review, with it listed", [unnamed.action, unnamed.reason, unnamed.candidates], ["review", "two_cities_needs_title", [41]]);
  const both = decide("ATHK Dec 29 9:15pm", rec(cst(D, "21:20")), two, [katy, rowlett]);
  is("a match fits in each city: review even though the title names one", [both.action, both.reason], ["review", "two_cities_needs_title"]);
  const single = decide("Untitled recording 2026-12-30_03-20-00", rec(cst(D, "21:20")), cam(["HOU"]), [katy]);
  is("CONTROL: the same film from a one-city camera posts", [single.action, single.apiIds], ["post", [41]]);
}

console.log("\n— blank cameras, new cameras, no record —");
{
  const blank = parseVeoRecord({ camera: "", start: "2026-12-30T04:12:36+01:00", end: "2026-12-30T05:14:00+01:00", duration: 3684 });
  is("a record with a blank camera still parses, with no camera", blank?.cameraId ?? "none", "none");
  is("…and is not decided by camera", decide("SC Dec 29 9pm", blank, cam(["SATX"]), [sc9]).reason, "no_camera");
  is("…so the film falls back to its title", ingestPath({ autoPost: true, cameraMatching: true, lookup: "ok", record: blank, camera: null, attempts: 1, maxAttempts: VEO_MAX_LOOKUPS }), "title");
  const fresh = decide("SC Dec 29 9pm", rec(cst(D, "21:12")), cam([]), [sc9, sci9]);
  is("a camera with no city never posts", [fresh.action, fresh.reason], ["review", "new_camera"]);
  yes("…and lists the matches that fit in any city", fresh.candidates.includes(21880) && fresh.candidates.includes(22064), JSON.stringify(fresh.candidates));
  is("an unknown camera does too", decide("SC Dec 29 9pm", rec(cst(D, "21:12")), null, [sc9]).reason, "new_camera");
  is("…and arrives in review, not on its title", ingestPath({ autoPost: true, cameraMatching: true, lookup: "ok", record: rec(1), camera: cam([]), attempts: 1, maxAttempts: 6 }), "review");
  is("a camera whose own switch is off goes to review", ingestPath({ autoPost: true, cameraMatching: true, lookup: "ok", record: rec(1), camera: cam(["SATX"], [], false), attempts: 1, maxAttempts: 6 }), "review");
  is("no record at all is not a camera decision", decide("SC Dec 29 9pm", null, cam(["SATX"]), [sc9]).reason, "no_record");
  // three films that only Oklahoma City matches fit
  const okc = [0, 1, 2].map((i) => match({ startMs: cst(`2026-12-2${i}`, "20:00"), city: "OKC", fieldId: 1090, venue: "vSCI", wall: `2026-12-2${i}T20:00` }));
  is("a new camera's city is suggested from its past films", suggestCity(okc.map((m) => rec(m.startMs + 12 * 60000)), okc), "OKC");
  is("…not from two films", suggestCity(okc.slice(0, 2).map((m) => rec(m.startMs + 12 * 60000)), okc), null);
}

console.log("\n— the placeholder start —");
{
  // Real shape: start exactly 12:00:00 Copenhagen, end and duration real. PRUMC Aug 4: ended 8:21 PM Eastern, 55 minutes.
  const r = parseVeoRecord({ camera: "c", start: "2026-08-05T12:00:00+02:00", end: "2026-08-05T02:21:45+02:00", duration: 3300 })!;
  is("a 12:00:00 start that does not fit the length is replaced by end minus length", [r.startEstimated, clockIn(r.startMs, "America/New_York", false)], [true, "7:26 PM"]);
  const real = parseVeoRecord({ camera: "c", start: "2026-08-05T12:00:00+02:00", end: "2026-08-05T13:02:00+02:00", duration: 3720 })!;
  is("CONTROL: a real noon start whose span is its length is left alone", real.startEstimated, false);
  is("a record with no start is not ready", parseVeoRecord({ camera: "c", end: "2026-08-05T02:21:45+02:00" }), null);
}

console.log("\n— the title contradicts the camera —");
{
  const d = decide("SC Dec 29 6pm", rec(cst(D, "21:12")), cam(["SATX"]), [sc9]);
  is("a title time three hours off the camera's match: review, that match listed", [d.action, d.reason, d.candidates], ["review", "title_time_disagrees", [21880]]);
  const dd = decide("SC-oct30-8pm", rec(cst(D, "20:12")), cam(["SATX"]), [sc8]);
  is("a title date weeks off the camera's match: review", [dd.action, dd.reason], ["review", "title_date_disagrees"]);
  const next = decide("SC Dec 30 8pm", rec(cst(D, "20:12")), cam(["SATX"]), [sc8]);
  is("a title one day off is not a contradiction", next.action, "post");
}

console.log("\n— which path a film takes —");
{
  const base = { autoPost: true, record: rec(1), camera: cam(["SATX"]), maxAttempts: 6 };
  is("camera matching OFF: the title decides, whatever Veo said", ingestPath({ ...base, cameraMatching: false, lookup: "ok", attempts: 1 }), "title");
  is("camera matching OFF and Veo down: still the title, at once", ingestPath({ ...base, cameraMatching: false, lookup: "failed", record: null, attempts: 1 }), "title");
  is("camera matching ON: the camera decides", ingestPath({ ...base, cameraMatching: true, lookup: "ok", attempts: 1 }), "camera");
  is("Veo not ready: hold the film and look again", ingestPath({ ...base, cameraMatching: true, lookup: "failed", record: null, attempts: 1 }), "wait");
  is("…until the tries run out, then the title", ingestPath({ ...base, cameraMatching: true, lookup: "failed", record: null, attempts: 6 }), "title");
  is("Veo has no record: the title", ingestPath({ ...base, cameraMatching: true, lookup: "not_found", record: null, attempts: 1 }), "title");
  is("Veo wants a login: the title", ingestPath({ ...base, cameraMatching: true, lookup: "login", record: null, attempts: 1 }), "title");
}

console.log("\n— Veo being down: every failure is an answer, and there is one alert —");
{
  const fake = (status: number, body: unknown, type = "application/json") => (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": type } })) as unknown as typeof fetch;
  const good = { camera: "c", start: "2026-12-30T04:12:36+01:00", end: "2026-12-30T05:14:00+01:00", duration: 3684 };
  is("200 with a record is ok", (await fetchVeoRecord("s", 1000, fake(200, good))).outcome, "ok");
  is("404 is not_found", (await fetchVeoRecord("s", 1000, fake(404, {}))).outcome, "not_found");
  is("401 is a login", (await fetchVeoRecord("s", 1000, fake(401, {}))).outcome, "login");
  is("403 is a login", (await fetchVeoRecord("s", 1000, fake(403, {}))).outcome, "login");
  is("500 is a failure to retry", (await fetchVeoRecord("s", 1000, fake(500, {}))).outcome, "failed");
  is("an HTML page with a 200 is a failure", (await fetchVeoRecord("s", 1000, fake(200, "<html>", "text/html"))).outcome, "failed");
  is("a record with no start yet is a failure", (await fetchVeoRecord("s", 1000, fake(200, { camera: "c" }))).outcome, "failed");
  const slow = (async (_u: unknown, init?: RequestInit) => new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(Object.assign(new Error("t"), { name: "TimeoutError" }))))) as unknown as typeof fetch;
  const t0 = Date.now();
  const timed = await fetchVeoRecord("s", 150, slow);
  yes("a slow Veo is cut off at the timeout and never throws", timed.outcome === "failed" && Date.now() - t0 < 2000, `${timed.outcome} in ${Date.now() - t0}ms`);
  const threw = await fetchVeoRecord("s", 1000, (async () => { throw new Error("ECONNRESET"); }) as unknown as typeof fetch);
  is("a network error is a failure, not a throw", threw.outcome, "failed");

  // 20 failed lookups in a row on a busy night: one alert.
  let h = { failStreak: 0, alertSentAtMs: null as number | null }, alerts = 0;
  const t = Date.parse("2026-12-30T03:00:00Z");
  for (let i = 0; i < 20; i++) { const n = nextLookupHealth(h, false, t + i * 60000, VEO_ALERT_STREAK); if (n.alert) alerts++; h = n; }
  is("20 failures in a row send exactly one alert", alerts, 1);
  is("…on the fifth", nextLookupHealth({ failStreak: 4, alertSentAtMs: null }, false, t, VEO_ALERT_STREAK).alert, true);
  is("CONTROL: four failures send none", nextLookupHealth({ failStreak: 3, alertSentAtMs: null }, false, t, VEO_ALERT_STREAK).alert, false);
  const recovered = nextLookupHealth(h, true, t + 30 * 60000, VEO_ALERT_STREAK);
  is("a lookup that works clears it", [recovered.failStreak, recovered.alertSentAtMs], [0, null]);
  let h2 = recovered as { failStreak: number; alertSentAtMs: number | null }, alerts2 = 0;
  for (let i = 0; i < 6; i++) { const n = nextLookupHealth(h2, false, t + (40 + i) * 60000, VEO_ALERT_STREAK); if (n.alert) alerts2++; h2 = n; }
  is("…so the next outage alerts again, once", alerts2, 1);
}

console.log("\n— duplicate emails and retries: a film goes into a chat once —");
{
  // An in-memory veo_recording_posts with its primary key.
  const claimed = new Set<string>();
  const sb = { from: () => ({
    insert: async (r: { recording_id: string; match_api_id: number }) => { const k = `${r.recording_id}|${r.match_api_id}`; if (claimed.has(k)) return { error: { code: "23505", message: "dup" } }; claimed.add(k); return { error: null }; },
    delete: () => ({ eq: (_c: string, rid: string) => ({ eq: async (_c2: string, mid: number) => { claimed.delete(`${rid}|${mid}`); return { error: null }; } }) }),
  }) } as unknown as SupabaseClient;
  let sent = 0;
  const send = (async () => { sent++; return { copyMessageId: "c", urlMessageId: "u" }; }) as unknown as Parameters<typeof postFilmOnce>[2];
  const film = { recordingId: "vdf2d5cb", apiId: 21875, videoUrl: "https://app.veo.co/matches/x/", method: "camera" as const, userId: null };
  const notInChat = async () => false;
  const first = await postFilmOnce(sb, film, send, notInChat);
  const again = await postFilmOnce(sb, film, send, notInChat);
  const byStaff = await postFilmOnce(sb, { ...film, method: "staff", userId: "u1" }, send, notInChat);
  is("the first post sends", [first.posted, sent], [true, 1]);
  is("the same email again sends nothing", again.posted, false);
  is("a person confirming it afterwards sends nothing either", byStaff.posted, false);
  is("…one message pair in all", sent, 1);
  const second = await postFilmOnce(sb, { ...film, apiId: 21880 }, send, notInChat);
  is("CONTROL: the same film into a second chat (back to back) does send", [second.posted, sent], [true, 2]);
  // A post that fails releases its claim, so the retry can post.
  const failing = (async () => { throw new Error("firestore down"); }) as unknown as Parameters<typeof postFilmOnce>[2];
  let threw = false;
  try { await postFilmOnce(sb, { ...film, recordingId: "vfail" }, failing, notInChat); } catch { threw = true; }
  const retry = await postFilmOnce(sb, { ...film, recordingId: "vfail" }, send, notInChat);
  is("a failed post throws, and the retry posts", [threw, retry.posted], [true, true]);

  /* A PERSON ALREADY PASTED IT. What happened on 2026-12-30: 14 chats got a second copy of a film a manager
   * had already posted by hand, because the guard only knew what this system had sent. */
  const sentBefore = sent;
  const hand = await postFilmOnce(sb, { ...film, recordingId: "vhand", apiId: 22064 }, send, async () => true);
  is("a film a person already pasted into the chat is not sent again", [hand.posted, hand.byHand, sent - sentBefore], [false, true, 0]);
  const handAgain = await postFilmOnce(sb, { ...film, recordingId: "vhand", apiId: 22064 }, send, notInChat);
  is("…and the pair is remembered, so it is not sent later either", [handAgain.posted, sent - sentBefore], [false, 0]);
  let readThrew = false;
  try { await postFilmOnce(sb, { ...film, recordingId: "vread" }, send, async () => { throw new Error("firestore read failed"); }); } catch { readThrew = true; }
  is("a chat that cannot be read is not posted to", [readThrew, sent - sentBefore], [true, 0]);
  // The real messages from chat 22064: Ryan pasted the link with no trailing slash at 8:07 AM.
  const msgs = [
    { id: "community-22064-copy", text: "Hey everyone! Join our OKC WhatsApp Community!" },
    { id: "k953dDwbiPR1VX", text: "https://app.veo.co/matches/20261230-sci-dec-29-2026-vddb90f3" },
  ];
  is("a pasted link with no trailing slash counts", filmIsInMessages(msgs, "vddb90f3"), true);
  is("CONTROL: another film's link does not", filmIsInMessages(msgs, "v03784c9"), false);
  is("our own two messages do not count as someone else's copy", filmIsInMessages([{ id: "veo-vddb90f3-copy", text: "film" }, { id: "veo-vddb90f3-url", text: "https://app.veo.co/matches/x-vddb90f3/" }], "vddb90f3"), false);
  is("a message with no text is skipped", filmIsInMessages([{ id: "a", text: null }], "vddb90f3"), false);
}

console.log("\n— venues are compared by location —");
{
  const k = venueKeys([
    { fieldId: 102, lat: 29.5501, lng: -98.4801, address: "1 SC Way", zip: "78216" },
    { fieldId: 199, lat: 29.5508, lng: -98.4806, address: "1 SC Way", zip: "78216" }, // ~90 m away
    { fieldId: 500, lat: 29.6200, lng: -98.5200, address: "9 Sporti Rd", zip: "78249" }, // km away
    { fieldId: 700, lat: null, lng: null, address: "9 sporti rd.", zip: "78249" }, // no coordinates, same address
    { fieldId: 900, lat: null, lng: null, address: null, zip: null },
  ]);
  yes("two pitches 90 metres apart are one venue, whatever they are called", k.get(102) === k.get(199));
  yes("a field kilometres away is another", k.get(102) !== k.get(500));
  yes("no coordinates but the same address is the same venue", k.get(700) === k.get(500));
  yes("a field with neither is its own venue", new Set([k.get(900), k.get(102), k.get(500)]).size === 3);
}

console.log("\n— what the title names —");
{
  const ms = [sc9, sporti9, match({ apiId: 77, startMs: 1, city: "DFW", fieldId: 1321, fieldTitle: "Crossbar Rowlett", venue: "vRow", wall: `${D}T20:00` })];
  is("SC as a whole token names Soccer Central", [...titleFieldIds("9PM SC Match Dec 29, 2026 is ready to watch!", ms, codes)], [102]);
  is("ROW names Crossbar Rowlett by prefix", [...titleFieldIds("ROW 12/29 8PM is ready to watch!", ms, codes)], [1321]);
  is("a field's own word names it", [...titleFieldIds("Sporti Dec 29 is ready to watch!", ms, codes)], [500]);
  is("CONTROL: generic words name nothing", [...titleFieldIds("Match Dec 29, 2026 is ready to watch!", ms, codes)], []);
  is("an untitled stamp names nothing", [...titleFieldIds("Untitled recording 2026-12-29_01-10-41 is ready to watch!", ms, codes)], []);
  yes("CONTROL: the fallback code map still has SC", "SC" in VEO_FIELD_CODES);
}

console.log("\n— wording —");
{
  const all = [...Object.values(CAMERA_REASON_LABEL), ...Object.values(FILM_STATUS_LABEL)];
  yes("there are labels to check", all.length >= 16);
  is("no label carries an em dash", all.filter((l) => /—|–/.test(l)), []);
  is("a serial is shown when staff typed one", cameraLabel("VC3-133090", "3bae8610-72eb"), "VC3-133090");
  is("…and a short ID when not", cameraLabel(null, "3bae8610-72eb-469a"), "Camera 3bae8610");
  is("a typed serial is normalised", [normalizeSerial("vc3 133090"), normalizeSerial("VC3-85655"), normalizeSerial("hello")], ["VC3-133090", "VC3-85655", null]);
  is("one chat is Posted, two is Posted to both", [filmStatus("posted", 1), filmStatus("posted", 2), filmStatus("queued", 0), filmStatus("dismissed", 0)], ["posted", "posted_both", "pick", "done"]);
}

console.log("\n— the WhatsApp tab's Not posting warning —");
{
  const payload: CommunityPayload = {
    cities: [{ city_code: "HOU", display_name: "Houston", is_multi: true, null_posts_last_7d: 0, fields: [],
      communities: [{ id: 5, name: "Katy", whatsapp_url: null, active: false, activated_at: null, posts_last_7d: 0, matches_last_30d: 4, needs_url: true }] }],
    unassignedFields: [{ field_id: 2087, field_title: "Hattrick Oakridge", city_code: "HOU", matches_30d: 6 }],
    unconfigured: [{ city_code: "WAW", display_name: "Warsaw", matches_last_30d: 20 }, { city_code: "PHL", display_name: "Philadelphia", matches_last_30d: 16 }],
  };
  const names = notPostingNames(payload).map((n) => n.name);
  is("Philadelphia is left out; the rest are named", names, ["Katy", "Hattrick Oakridge", "Warsaw"]);
  is("CONTROL: Philadelphia is in the payload and on the quiet list", [payload.unconfigured!.some((u) => u.city_code === "PHL"), NOT_POSTING_QUIET_CITIES.includes("PHL")], [true, true]);
  is("nothing wrong, no warning", notPostingNames({ cities: [] }), []);
}

clearInterval(keepAlive);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
}
void main().catch((e) => { console.error(e); process.exit(1); });
