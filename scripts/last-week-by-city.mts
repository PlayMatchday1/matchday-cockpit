// LAST WEEK BY CITY (Ryan, 2026-12-09): the slate review's one-page city summary, as a static HTML file.
//
//   npx tsx --conditions=react-server scripts/last-week-by-city.mts 2026-11-30 [--out ~/Desktop/last-week-by-city-dec-6.html]
//   (--conditions=react-server lets it import Field Costs' own server-only reader, cancelChargeServer.ts.)
//
// The argument is the Monday the week starts on; the week is Monday to Sunday, compared on the match's
// wall-clock start_date (the same string compare the Reviews page uses, so no timezone can move a match).
//
// READ ONLY, AND NO MATCHDAY API CALLS. Everything comes from our copies in Supabase: mdapi_matches,
// mdapi_match_players, mdapi_users, mdapi_reviews (night pass + daytime sync), match_cancel_reasons and
// change_log. The script prints how fresh the week's rows are.
//
// THE NUMBERS
//   Made        matches in the week not cancelled (and not deleted in MatchDay).
//   Cancelled   LOW PLAYERS ONLY: cancelReasonFor (src/lib/cancelReasons.ts), the rule Health and the
//               Master Schedule use: a stored "Not enough players", or MatchDay's own auto-cancel. Slate
//               change, weather, facility, manager, other and unknown cancels are left out entirely.
//   Matches     made + low-player cancels.
//   Match / 18  Health's MATCHDAY MATCHES (healthModel.ratesOf): real players on the matches that were
//               played and have a cap, divided by 18, one decimal. A real player is a roster row that
//               rosterRowCounts keeps (not cancelled, not refunded, not WAITING), not a fake account
//               (mdapi_users.is_fake_player, the row's flag, or an @matchday.com email).
//   Reviews     average stars of real reviews (fake reviewers out, as the Reviews page) for matches in
//               the week, arrow against the week before.
//   Colour      cancel rate = low-player cancels / matches: green under 15%, yellow 15 to 30%, red over
//               30%. (The Nov 22 page's colours follow no single rule: Ryan's fallback, 2026-12-09.)
// Warsaw (licensee) is left out, and so is a city with no matches by this count (only slate changes).
// The Player Reviews and Watch lines are built mechanically; read them before the meeting. Player Reviews
// is a list of up to 3 lines (field, day, issue) in fixed wording from issuesOf: patterns read from the
// comment, then the issue tags. With nothing it can name it reads "Mostly positive", and "All positive"
// when no review is under 4 stars.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { readFileSync, writeFileSync } from "node:fs";
import { chromium } from "playwright";
import { homedir } from "node:os";
import { cancelReasonFor, type StaffReason } from "../src/lib/cancelReasons";
import { rosterRowCounts } from "../src/lib/gamedayModel";
import { isFakePlayerEmail } from "../src/lib/mdapiFakePlayer";
import { isIssueTag, isLateTag, tagLabel } from "../src/lib/reviewsPulse";
import { includedLinks } from "../src/lib/venueLinkFilter";
import { venueCategory } from "../src/lib/venueResolver";
import { resolveSplitRateVenueId } from "../src/lib/venueGroups";
import { parseRateDays, rateForYmd } from "../src/lib/venuePay";
import { fetchLegacyMatchRegistrations, loadMembershipWindowsByUserId } from "../src/lib/mdapiMatchesRead";
import { buildPartnerPayoutsByVenueMonth, fetchAllEnabledPartnerDashboards, modelForPeriod, periodOwed, rentalParamsOf } from "../src/lib/partnerStats";
import { payoutForMatchOf } from "../src/lib/partnerPayoutModel";
import { reasonsFor, toCancelled } from "../src/lib/cancelChargeServer";

/* ── ARGUMENTS ──────────────────────────────────────────────────────────────────────────────────── */
const args = process.argv.slice(2);
const weekStart = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
if (!weekStart) { console.error("Usage: npx tsx --conditions=react-server scripts/last-week-by-city.mts YYYY-MM-DD (the Monday) [--out path]"); process.exit(2); }
const addDays = (ymd: string, n: number) => { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dowOf = (ymd: string) => new Date(`${ymd}T12:00:00Z`).getUTCDay();
if (dowOf(weekStart) !== 1) { console.error(`${weekStart} is not a Monday.`); process.exit(2); }
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const weekEnd = addDays(weekStart, 6);
const outIdx = args.indexOf("--out");
const defaultOut = `${homedir()}/Desktop/last-week-by-city-${MON[Number(weekEnd.slice(5, 7)) - 1].toLowerCase()}-${Number(weekEnd.slice(8, 10))}.html`;
const outPath = (outIdx >= 0 ? args[outIdx + 1] : defaultOut).replace(/^~/, homedir());

/** Four weeks ending with the given one, oldest first; plus the week before for the review arrow. */
const weeks = [-21, -14, -7, 0].map((d) => addDays(weekStart, d));
const readFrom = weeks[0], readTo = weekEnd;

/* ── SUPABASE (service role, from .env.local; nothing is written) ───────────────────────────────── */
const envText = readFileSync(new URL("../.env.local", import.meta.url), "utf8");
const readVar = (n: string) => envText.match(new RegExp(`^(?:export\\s+)?${n}\\s*=\\s*(.+)$`, "m"))?.[1].trim().replace(/^["']|["']$/g, "") ?? process.env[n];
const sb: SupabaseClient = createClient(readVar("NEXT_PUBLIC_SUPABASE_URL")!, readVar("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

type Row = Record<string, unknown>;
/** Every row of a query, 1000 at a time, ordered for stable paging. Throws on the first error. */
async function all(label: string, q: () => { order: (c: string, o: { ascending: boolean }) => { range: (a: number, b: number) => PromiseLike<{ data: Row[] | null; error: { message: string } | null }> } }, orderCol: string): Promise<Row[]> {
  const out: Row[] = [];
  for (let p = 0; ; p += 1000) {
    const { data, error } = await q().order(orderCol, { ascending: true }).range(p, p + 999);
    if (error) throw new Error(`${label}: ${error.message}`);
    out.push(...(data ?? []));
    if (!data || data.length < 1000) return out;
  }
}
const chunks = <T,>(xs: T[], n = 200) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/* ── READ ───────────────────────────────────────────────────────────────────────────────────────── */
const matchRows = await all("mdapi_matches", () => sb.from("mdapi_matches")
  .select("api_id, field_id, field_title, city_name, start_date, start_date_utc, is_cancelled, auto_canceled, auto_canceled_minutes, min_player_count, max_player_count, player_count, fake_player_count, updated_at, synced_at, deleted_at, manager_first_name, manager_last_name, registration_price")
  .gte("start_date", `${readFrom}T00:00:00`).lte("start_date", `${readTo}T23:59:59`) as never, "api_id");

type M = { id: number; fieldId: number | null; fieldTitle: string; city: string; day: string; time: string; startUtc: string; cancelled: boolean;
  autoCanceled: boolean; autoMin: number | null; minPlayers: number | null; cap: number | null; updatedAt: string | null; syncedAt: string; real: number };
const matches: M[] = matchRows
  .filter((r) => r.deleted_at == null && r.city_name !== "Warsaw")
  .map((r) => {
    const sd = String(r.start_date ?? "");
    const cap = r.max_player_count == null || Number(r.max_player_count) === 0 ? null : Number(r.max_player_count);
    return { id: Number(r.api_id), fieldId: r.field_id == null ? null : Number(r.field_id), fieldTitle: String(r.field_title ?? ""), city: String(r.city_name ?? "No city"),
      day: sd.slice(0, 10), time: sd.slice(11, 16), startUtc: String(r.start_date_utc ?? ""), cancelled: r.is_cancelled === true,
      autoCanceled: r.auto_canceled === true, autoMin: r.auto_canceled_minutes == null ? null : Number(r.auto_canceled_minutes),
      minPlayers: r.min_player_count == null ? null : Number(r.min_player_count), cap, updatedAt: (r.updated_at as string | null) ?? null,
      syncedAt: String(r.synced_at ?? ""), real: 0 };
  });
const ids = matches.map((m) => m.id);

// Rosters, then the fake accounts among their users.
const roster: Row[] = [];
for (const part of chunks(ids)) roster.push(...await all("mdapi_match_players", () => sb.from("mdapi_match_players")
  .select("api_id, match_api_id, user_id, user_email, user_is_fake_player, paid_status, user_type, is_first_match, amount, credit_amount, payment_intent_id, is_cancelled, canceled_at, refunded, deleted_at, synced_at")
  .in("match_api_id", part) as never, "api_id"));
const userIds = [...new Set(roster.map((r) => Number(r.user_id)).filter(Number.isFinite))];
const fakeUsers = new Set<number>();
for (const part of chunks(userIds)) {
  const { data, error } = await sb.from("mdapi_users").select("id, email, is_fake_player").in("id", part);
  if (error) throw new Error(`mdapi_users: ${error.message}`);
  for (const u of data ?? []) if (u.is_fake_player === true || isFakePlayerEmail(u.email)) fakeUsers.add(Number(u.id));
}
const realBy = new Map<number, number>();
for (const r of roster) {
  if (r.deleted_at != null) continue;
  const row = { isCancelled: r.is_cancelled === true, canceledAt: (r.canceled_at as string | null) ?? null, refunded: r.refunded === true, paidStatus: (r.paid_status as string | null) ?? null };
  if (!rosterRowCounts(row)) continue;
  if (r.user_is_fake_player === true || fakeUsers.has(Number(r.user_id)) || isFakePlayerEmail(r.user_email as string | null)) continue;
  realBy.set(Number(r.match_api_id), (realBy.get(Number(r.match_api_id)) ?? 0) + 1);
}
for (const m of matches) m.real = realBy.get(m.id) ?? 0;

// Why each cancel was cancelled: stored reason first, then the inferred rule (cancelReasonsLoad's reads).
const cancelledIds = matches.filter((m) => m.cancelled).map((m) => m.id);
const stored = new Map<number, StaffReason>();
const logged = new Set<number>();
for (const part of chunks(cancelledIds)) {
  const s = await sb.from("match_cancel_reasons").select("match_id, reason").eq("env", "production").in("match_id", part);
  if (s.error) throw new Error(`match_cancel_reasons: ${s.error.message}`);
  for (const r of s.data ?? []) stored.set(Number(r.match_id), r.reason as StaffReason);
  const l = await sb.from("change_log").select("match_id").eq("env", "production").eq("method", "PATCH").like("endpoint", "/admin/matches/%/cancel").in("match_id", part);
  if (l.error) throw new Error(`change_log: ${l.error.message}`);
  for (const r of l.data ?? []) logged.add(Number(r.match_id));
}
const reasonOf = (m: M) => cancelReasonFor({
  stored: stored.get(m.id) ?? null, loggedByClubhouse: logged.has(m.id), autoCanceled: m.autoCanceled, autoCanceledMinutes: m.autoMin,
  startDateUtc: m.startUtc, updatedAt: m.updatedAt, realPlayers: m.real, minPlayerCount: m.minPlayers,
});

// Field rows are venues (fin_venue_fields), as Health names them.
const [links, venues] = await Promise.all([sb.from("fin_venue_fields").select("fin_venue_id, mdapi_field_id"), sb.from("fin_venues").select("id, venue_name")]);
if (links.error || venues.error) throw new Error(`venues: ${(links.error ?? venues.error)!.message}`);
const venueName = new Map((venues.data ?? []).map((v) => [Number(v.id), String(v.venue_name ?? "").trim()]));
const venueOfField = new Map((links.data ?? []).map((l) => [Number(l.mdapi_field_id), Number(l.fin_venue_id)]));
/** The short names the slate review uses (Ryan, 2026-12-09), keyed by Health's venue name. Anything not
 *  here keeps its long name. ONE SHORT NAME PER VENUE: Lou Fusz Indoor and Outdoor are different fields
 *  and stay apart; placeOf stops the run if two long names ever reach the same short name. */
const SHORT: Record<string, string> = {
  "LBJ Early College High School": "LBJ", "Hattrick": "Hattrick L.", "Hattrick T. - Tomball": "Hattrick T.",
  "Hattrick Oakridge": "Hattrick O.", "PARMER Stadium": "Parmer", "ATH Katy": "Katy", "ATH Pearland": "Pearland",
  "Keswick Park": "Keswick", "PRUMC": "PRUMC", "Oglethorpe Stadium": "Ogle", "Scissortail Park": "Scissortail",
  "Lou Fusz Indoor": "Lou Fusz In", "Lou Fusz Outdoor": "Lou Fusz Out", "J. J. Pearce High School": "JJ",
  "Bob Jones Park": "Bob Jones", "Crossbar Rowlett": "Crossbar", "Saginaw High School": "Saginaw",
  "Zipp Family Sports Park (New Braunfels)": "Zipp", "STAR": "STAR", "Wheatley Heights Sport Complex": "Wheatley",
  "Soccer Central": "Soccer Central", "Crockett High School": "Crockett", "NEMP": "NEMP", "KISC (Katy Intl)": "KISC",
};
const longOfShort = new Map<string, string>();
const placeOf = (m: { fieldId: number | null; fieldTitle: string }) => {
  const v = m.fieldId != null ? venueOfField.get(m.fieldId) : undefined;
  const long = ((v != null ? venueName.get(v) : null) || m.fieldTitle || `Field ${m.fieldId ?? "?"}`).trim();
  const shortName = SHORT[long] ?? long;
  const seen = longOfShort.get(shortName);
  if (seen != null && seen !== long) throw new Error(`Short name "${shortName}" would merge "${seen}" and "${long}".`);
  longOfShort.set(shortName, long);
  return shortName;
};
const placeByTitle = new Map<string, string>();
for (const m of matches) placeByTitle.set(`${m.city}|${m.fieldTitle}`, placeOf(m));

// Reviews for the week and the week before.
const reviewRows = await all("mdapi_reviews", () => sb.from("mdapi_reviews")
  .select("api_id, user_id, user_email, start_date, field_title, city_name, star_rating, tags_rating, comment, manager_first_name, manager_last_name, synced_at")
  .gte("start_date", `${addDays(weekStart, -8)}T00:00:00`).lte("start_date", `${addDays(weekEnd, 1)}T23:59:59`) as never, "api_id");
const fakeIds = new Set<number>();
for (let p = 0; ; p += 1000) {
  const { data, error } = await sb.from("mdapi_users").select("id").eq("is_fake_player", true).order("id").range(p, p + 999);
  if (error) throw new Error(`mdapi_users fakes: ${error.message}`);
  for (const r of data ?? []) fakeIds.add(Number(r.id));
  if (!data || data.length < 1000) break;
}
type R = { city: string; place: string; day: string; time: string; stars: number; comment: string; tags: string[]; manager: string };
const reviews: R[] = reviewRows
  .filter((r) => r.star_rating != null && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(String(r.start_date ?? "")) && r.city_name !== "Warsaw")
  .filter((r) => !(r.user_id != null && fakeIds.has(Number(r.user_id))) && !isFakePlayerEmail(r.user_email as string | null))
  .map((r) => {
    const sd = String(r.start_date), city = String(r.city_name ?? ""), title = String(r.field_title ?? "");
    return { city, place: placeByTitle.get(`${city}|${title}`) ?? title, day: sd.slice(0, 10), time: sd.slice(11, 16), stars: Number(r.star_rating),
      comment: String(r.comment ?? "").trim(), tags: Array.isArray(r.tags_rating) ? (r.tags_rating as string[]) : [],
      manager: [r.manager_first_name, r.manager_last_name].filter(Boolean).join(" ") };
  });

/* ── SHAPE ──────────────────────────────────────────────────────────────────────────────────────── */
const inWeek = (day: string, from: string) => day >= from && day <= addDays(from, 6);
const fmtTime = (hhmm: string) => { const h = Number(hhmm.slice(0, 2)), mi = hhmm.slice(3, 5); return `${h % 12 || 12}${mi === "00" ? "" : `:${mi}`} ${h < 12 ? "AM" : "PM"}`; };
const fmtDate = (ymd: string) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}`;
const slotOf = (m: M) => `${placeOf(m)}|${dowOf(m.day)}|${m.time}`;
const md = (ms: M[]) => Math.round((ms.filter((m) => !m.cancelled && m.cap != null).reduce((s, m) => s + m.real, 0) / 18) * 10) / 10;
const avg = (rs: R[]) => (rs.length ? rs.reduce((s, r) => s + r.stars, 0) / rs.length : null);
const CITY_LABEL: Record<string, string> = { "Dallas / Fort Worth": "Dallas", "Oklahoma City": "OKC" };
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

type City = {
  key: string; label: string; made: number; low: number; matches: number; otherCancels: Record<string, number>;
  rate: number | null; colour: "g" | "y" | "r" | "w"; stars: number | null; prevStars: number | null; reviewCount: number;
  bars: number[]; cancels: { place: string; n: number; when: string }[]; reviewLines: { place: string; when: string; issue: string }[]; reviewNote: string; watch: string | null;
};

const cityKeys = [...new Set(matches.filter((m) => inWeek(m.day, weekStart)).map((m) => m.city))];
/** (Superseded by issuesOf below; kept as the record of the rule.) ONLY COMMENTS ABOUT THE MATCH ITSELF (Ryan, 2026-12-09): the manager or host, the field, lights,
 *  teams and balance, the start, organisation, how rough it was, numbers on the day. "First game, came
 *  right out of tryouts and didnt make the team" is about the player and does not qualify, which is why
 *  game, team (singular), play and match are not on the list. */
const MATCH_TOPIC = /\b(manager|host|ref|referee|field|turf|grass|lights?|teams|balanced?|imbalanced?|unbalanced|uneven|unfair|stacked|late|start(ed|ing)?|wait(ed|ing)?|organi[sz](ed|ation)|disorgani[sz]ed|chaos|chaotic|rough|aggressive|dangerous|injur(y|ed|ies)|physical|fouls?|balls?|goals?|bibs?|pinnies|vests?|players|show(ed)? up|no.?show|skill|level|competitive|minutes|parking|bathrooms?|space|crowded|subs?|rotation|rotat(e|ing)|\d+\s?v\s?\d+|cancel(l?ed)?)\b/i;
void MATCH_TOPIC;

/* A REVIEW'S ISSUES, IN OUR WORDS (Ryan, 2026-12-09): lowercase, a few words, nothing copied from the
 * player. A comment is read for what the tags cannot say (no-show, non-payers, numbers, turf, balls);
 * the issue tags fill in. A comment that matches none of these patterns (the tryout comment, "shit
 * comp") contributes nothing. Ordered by how much it matters; a line shows the top two. */
const ISSUE_ORDER = ["manager no-show", "non-payers joined", "rude manager", "manager late", "late start", "poor field",
  "imbalanced teams", "uneven numbers", "disorganized", "poor equipment"] as const;
const COMMENT_ISSUES: [RegExp, string][] = [
  [/\bno (match )?(manager|manger|host)\b|\b(manager|manger|host)\b.{0,25}\b(not|never|didn'?t|did not|wasn'?t)\b.{0,12}\b(show|present|there|around|come)|\bnever showed\b|\bdidn'?t show\b|\bno.?show\b/i, "manager no-show"],
  [/with ?out paying|without paying|claimed they paid|didn'?t pay|not paying|non.?payers?/i, "non-payers joined"],
  [/\b(start(ed)? late|late start)\b/i, "late start"],
  [/\b\d{1,2}\s?v\s?\d{1,2}\b|\bplayed \d{1,2}-\d{1,2}\b/i, "uneven numbers"],
  [/\b(turf|pitch|dips|seams|grass)\b/i, "poor field"],
  [/\b(balls?|pinnies|pinnie|pennies|bibs?)\b/i, "poor equipment"],
  [/\b(imbalanc\w*|unbalanc\w*|uneven teams|stacked)\b|one team was/i, "imbalanced teams"],
];
const TAG_ISSUES: Record<string, string> = {
  "UNORGANIZED": "disorganized", "SOMEWHAT DISORGANIZED": "disorganized", "IMBALANCED MATCH": "imbalanced teams",
  "SLIGHTLY IMBALANCED": "imbalanced teams", "MANAGER WAS LATE": "manager late", "MINOR DELAYS": "late start",
  "POOR EQUIPMENT": "poor equipment", "MINOR EQUIPMENT ISSUES": "poor equipment", "POOR FIELD": "poor field",
  "FIELD COULD BE BETTER": "poor field", "RUDE MANAGER": "rude manager", "UNFRIENDLY MANAGER": "rude manager",
};
const issuesOf = (r: { comment: string; tags: string[] }): string[] => {
  const c = r.comment.replace(/[\u2018\u2019]/g, "'");
  const out = new Set<string>();
  for (const [rx, issue] of COMMENT_ISSUES) if (rx.test(c)) out.add(issue);
  for (const t of r.tags) if (isIssueTag(t)) out.add(TAG_ISSUES[t.trim().toUpperCase()] ?? tagLabel(t).toLowerCase());
  if (out.has("manager no-show")) out.delete("manager late");
  const rank = (i: string) => { const k = (ISSUE_ORDER as readonly string[]).indexOf(i); return k < 0 ? ISSUE_ORDER.length : k; };
  return [...out].sort((a, b) => rank(a) - rank(b));
};
const cities: City[] = cityKeys.map((key): City => {
  const cm = matches.filter((m) => m.city === key);
  const wk = cm.filter((m) => inWeek(m.day, weekStart));
  const made = wk.filter((m) => !m.cancelled);
  const lowCancels = wk.filter((m) => m.cancelled && reasonOf(m) === "players").sort((a, b) => (a.day + a.time).localeCompare(b.day + b.time));
  const otherCancels: Record<string, number> = {};
  for (const m of wk.filter((x) => x.cancelled && reasonOf(x) !== "players")) { const r = reasonOf(m); otherCancels[r] = (otherCancels[r] ?? 0) + 1; }
  const matchesN = made.length + lowCancels.length;
  const rate = matchesN > 0 ? (lowCancels.length / matchesN) * 100 : null;
  const colour = rate == null ? "w" : rate < 15 ? "g" : rate <= 30 ? "y" : "r";

  // Cancels by field, most first.
  const byPlace = new Map<string, M[]>();
  for (const m of lowCancels) (byPlace.get(placeOf(m)) ?? byPlace.set(placeOf(m), []).get(placeOf(m))!).push(m);
  const cancels = [...byPlace].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([place, ms]) => ({ place, n: ms.length, when: ms.map((m) => `${DOW[dowOf(m.day)]} ${fmtTime(m.time)}`).join(", ") }));

  // Reviews.
  const cr = reviews.filter((r) => r.city === key && inWeek(r.day, weekStart));
  const pr = reviews.filter((r) => r.city === key && inWeek(r.day, addDays(weekStart, -7)));
  const stars = avg(cr), prevStars = avg(pr);
  // PLAYER REVIEWS (Ryan, 2026-12-09): a list, one line per review under 4 stars that says something
  // issuesOf can name, lowest-rated first. Reviews of the same match (field and day) share one line with
  // their issues together, so ten reviews of one no-show do not fill the list. At most 3 lines.
  const rank = (i: string) => { const k = (ISSUE_ORDER as readonly string[]).indexOf(i); return k < 0 ? ISSUE_ORDER.length : k; };
  const lineOf = new Map<string, { place: string; day: string; stars: number; issues: Set<string> }>();
  for (const r of cr.filter((x) => x.stars < 4).sort((a, b) => a.stars - b.stars)) {
    const iss = issuesOf(r);
    if (!iss.length) continue;
    const k = `${r.place}|${r.day}`;
    const l = lineOf.get(k) ?? lineOf.set(k, { place: r.place, day: r.day, stars: r.stars, issues: new Set() }).get(k)!;
    for (const i of iss) l.issues.add(i);
  }
  const reviewLines = [...lineOf.values()]
    .map((l) => ({ ...l, top: [...l.issues].filter((i) => !(i === "manager late" && l.issues.has("manager no-show"))).sort((a, b) => rank(a) - rank(b)) }))
    .sort((a, b) => a.stars - b.stars || rank(a.top[0]) - rank(b.top[0]) || b.issues.size - a.issues.size)
    .slice(0, 3)
    .map((l) => ({ place: l.place, when: `${DOW[dowOf(l.day)]} ${fmtDate(l.day)}`, issue: l.top.slice(0, 2).join(", ") }));
  const reviewNote = cr.length === 0 ? "No reviews" : cr.some((r) => r.stars < 4) ? "Mostly positive" : "All positive";

  // Watch: a field with 2+ low-player cancels, a slot cancelled for low players two weeks running, a
  // manager late or missing in the reviews.
  const watch: string[] = [], watchCancels: string[] = [];
  for (const c of cancels) if (c.n >= 2) watchCancels.push(`${c.place}, ${c.n} low-player cancels`);
  const prevSlots = new Set(cm.filter((m) => inWeek(m.day, addDays(weekStart, -7)) && m.cancelled && reasonOf(m) === "players").map(slotOf));
  const watchRepeats: string[] = [];
  for (const m of lowCancels) if (prevSlots.has(slotOf(m))) watchRepeats.push(`${placeOf(m)} ${DOW[dowOf(m.day)]} ${fmtTime(m.time)}, cancelled 2 weeks running`);
  const mgrIssues = new Map<string, string>();
  for (const r of cr) {
    const iss = issuesOf(r);
    const noShow = iss.includes("manager no-show");
    const late = iss.includes("manager late") || r.tags.some(isLateTag);
    if (!noShow && !late) continue;
    const k = `${r.place} ${DOW[dowOf(r.day)]} ${fmtDate(r.day)}`;
    if (noShow || !mgrIssues.has(k)) mgrIssues.set(k, noShow ? "manager no-show" : "manager late");
  }
  for (const [k, what] of [...mgrIssues].sort((a, b) => (a[1] === b[1] ? 0 : a[1] === "manager no-show" ? -1 : 1))) watch.push(`${k}, ${what} (reviews)`);
  watch.push(...watchCancels, ...watchRepeats);

  return {
    key, label: CITY_LABEL[key] ?? key, made: made.length, low: lowCancels.length, matches: matchesN, otherCancels, rate, colour,
    stars, prevStars, reviewCount: cr.length, bars: weeks.map((w) => md(cm.filter((m) => inWeek(m.day, w)))), cancels, reviewLines, reviewNote,
    watch: watch.length ? [...new Set(watch)].slice(0, 2).join(". ") : null,
  };
}).filter((c) => c.matches > 0).sort((a, b) => a.label.localeCompare(b.label));

/* ── MONEY BY FIELD (Ryan, 2026-12-09) ─────────────────────────────────────────────────────────────
 * One block per city (the cards' cities), one row per field, sorted by net, worst first.
 *   Matches    made matches (the cards' "made").
 *   Revenue    BY MATCH DATE: every Stripe movement in fin_txn whose payment intent is on a roster row of
 *              a made match this week, whenever it was charged, plus the refunds, failures and disputes
 *              on those charges. Finance's own rule (fin_txn_daily, 0255): test, internal and excluded
 *              rows out; revenue = gross + reversals, Stripe fees NOT subtracted (as Finance). The charge
 *              Finance still strips as "sales tax" (fin_txn_daily.tax_cents, salesTax.ts) is now the service
 *              fee and is OUR revenue, so it stays in (Ryan, 2026-12-09); Finance itself is unchanged. Credits are not cash and are not in it. Venmo has no payment intent and cannot be
 *              dated to a match, so it is not in it either (the report prints the week's Venmo DPP).
 *   Field cost Field Costs' figure, match by match: made + charged cancels, each at the field's rate for its
 *              weekday (per_match_rate, rate_days), one per slot where the field bills per reservation.
 *              A cancel is charged only at a field set to bill cancels and only under cancelCharge.ts:
 *              Not enough players (Field Costs' own reasonsFor), or a one-off in fin_match_charge_overrides.
 *              Events carry no cost. Partner fields (profit share, Crossbar's fee) are the partner
 *              dashboard's payout (buildPartnerPayoutsByVenueMonth) run on this week's rows only.
 *   Free/Paid  (Ryan, 2026-12-09) every kept, real spot is one or the other, so Free + Paid = spots.
 *              Free: the player's own spot paid nothing. A non-member FREE row (comps, managers, lapsed
 *              members), or a PLAYER row with no credit whose own amount is $0: Starting 11 and other
 *              free-match offers, 100% promo codes (free first match included), and hosts who paid only
 *              for their guests. Own amount = amount minus GUEST rows x price: a GUEST row carries $0 and
 *              its price sits on the host's row; an ADDITIONAL_SPOT row carries its own price and payment.
 *              Paid: everything else. Paid drop-ins, guests (GUEST and ADDITIONAL_SPOT) paid by their
 *              host, members (the $1 first-month ones too) and spots paid wholly or partly with credits.
 *   New        MatchDay's isFirstMatch on a real, kept roster row.
 *   Credits    creditAmount on real, kept roster rows (cents in the mirror).
 * Spots (Free, New, Credits) count roster rows rosterRowCounts keeps, fakes out, as the cards do. */
const weekMadeIds = new Set(matches.filter((m) => inWeek(m.day, weekStart) && !m.cancelled).map((m) => m.id));
const matchById = new Map(matches.map((m) => [m.id, m]));
const rawById = new Map(matchRows.map((r) => [Number(r.api_id), r]));
const isReal = (r: Row) => !(r.user_is_fake_player === true || fakeUsers.has(Number(r.user_id)) || isFakePlayerEmail(r.user_email as string | null));
const kept = (r: Row) => r.deleted_at == null && rosterRowCounts({ isCancelled: r.is_cancelled === true, canceledAt: (r.canceled_at as string | null) ?? null, refunded: r.refunded === true, paidStatus: (r.paid_status as string | null) ?? null });

// Finance's payment type per roster row (member vs free), from the same reader Finance uses.
const subs = await loadMembershipWindowsByUserId(sb as never);
const regsAll = await fetchLegacyMatchRegistrations(sb as never, { fromDate: weekStart, toDate: weekEnd }, subs);
const regs = regsAll.filter((r) => inWeek(r.match_start.slice(0, 10), weekStart));
const payTypeOf = new Map<string, string | null>();
for (const r of regs) payTypeOf.set(`${r.match_api_id}|${r.user_id}|${r.paid_status}`, r.payment_type);

// Field Costs' cancel reasons and one-offs, for the week's cancelled matches.
const wkCancelledRows = matchRows.filter((r) => r.is_cancelled === true && r.deleted_at == null && inWeek(String(r.start_date).slice(0, 10), weekStart));
const { charges: chargeInfo, overridesAvailable } = await reasonsFor(sb, wkCancelledRows.map((r) => toCancelled(r)));

// Venues and links, as useFinanceData builds them.
const [vRes, lRes, aRes] = await Promise.all([sb.from("fin_venues").select("*"), sb.from("fin_venue_fields").select("*"), sb.from("fin_venue_aliases").select("*")]);
if (vRes.error || lRes.error || aRes.error) throw new Error(`venues: ${(vRes.error ?? lRes.error ?? aRes.error)!.message}`);
const alias = new Map((aRes.data ?? []).map((a) => [String(a.alias ?? "").trim(), String(a.canonical_venue ?? "").trim()]));
type FV = { id: number; venue_name: string; raw_venue_name: string; city: string; billing_type: string; per_match_rate: number | null; rate_days: ReturnType<typeof parseRateDays>; charge_on_cancel: boolean; bills_per_reservation: boolean };
const finVenues: FV[] = (vRes.data ?? []).map((v) => {
  const raw = String(v.venue_name ?? "").trim();
  return { id: Number(v.id), venue_name: alias.get(raw) ?? raw, raw_venue_name: raw, city: String(v.city ?? "").trim(), billing_type: String(v.billing_type ?? ""),
    per_match_rate: v.per_match_rate == null ? null : Number(v.per_match_rate), rate_days: parseRateDays(v.rate_days), charge_on_cancel: v.charge_on_cancel !== false, bills_per_reservation: v.bills_per_reservation === true };
});
const fvById = new Map(finVenues.map((v) => [v.id, v]));
const costLinks = new Map<number, number>(), regularPlay = new Set<number>();
for (const l of includedLinks(lRes.data as never[]) as Row[]) { costLinks.set(Number(l.mdapi_field_id), Number(l.fin_venue_id)); if (l.counts_as_regular_play === true) regularPlay.add(Number(l.mdapi_field_id)); }
/** The venue a match is billed to (field link, then Soccer Central's split by size), or null for an event. */
const billedVenue = (m: M): FV | null => {
  if (m.fieldId == null) return null;
  const first = costLinks.get(m.fieldId);
  if (first == null) return null;
  const raw = rawById.get(m.id);
  const mpc = raw?.max_player_count == null ? null : Math.round(Number(raw.max_player_count) || 0);
  const vid = resolveSplitRateVenueId(first, m.day, finVenues as never, mpc);
  if (vid == null) return null;
  const category = regularPlay.has(m.fieldId) ? "regular" : venueCategory(m.fieldTitle);
  if (category !== "regular") return null;
  return fvById.get(vid) ?? null;
};

// Partner fields: the terms on partner_dashboards; the cost itself is worked out below, from this page's revenue.
const dashboards = await fetchAllEnabledPartnerDashboards(sb as never);
const dashByVenue = new Map(dashboards.map((d) => [d.venueId, d]));
const isPartner = (v: FV) => v.billing_type === "profit_share" || dashByVenue.get(v.id)?.revenueModel === "per_match_minus_manager";
const dailyRes = await sb.from("fin_txn_daily").select("day, city, type, fin_venue_id, source, gross_cents, reversal_cents, net_cents").gte("day", weekStart).lte("day", weekEnd);
if (dailyRes.error) throw new Error(`fin_txn_daily: ${dailyRes.error.message}`);
const daily = dailyRes.data ?? [];
const payouts = buildPartnerPayoutsByVenueMonth(dashboards, finVenues as never, costLinks, regs as never,
  daily.map((d) => ({ date: String(d.day), type: String(d.type), gross: Number(d.gross_cents) / 100, source: String(d.source), venue: d.fin_venue_id == null ? null : fvById.get(Number(d.fin_venue_id))?.venue_name ?? null, notes: null })));
/** What Field Costs computes for the same rows (list price by match date, credits in, service fee out), for the report only. */
const fieldCostsPayout = new Map<number, number>();
for (const [k, v] of payouts) { const vid = Number(k.split("|")[0]); fieldCostsPayout.set(vid, (fieldCostsPayout.get(vid) ?? 0) + v); }

// Revenue by match date: payment intents on the made matches' rosters, then Finance's rule.
const piMatch = new Map<string, number>();
for (const r of roster) if (r.deleted_at == null && r.payment_intent_id && weekMadeIds.has(Number(r.match_api_id)) && !piMatch.has(String(r.payment_intent_id))) piMatch.set(String(r.payment_intent_id), Number(r.match_api_id));
const txns = new Map<string, Row>();
for (const part of chunks([...piMatch.keys()], 150)) {
  const { data, error } = await sb.from("fin_txn").select("balance_txn_id, kind, gross_cents, city, type, source, charge_id, payment_intent_id, is_test, is_internal, exclude_reason, created_at_utc").in("payment_intent_id", part);
  if (error) throw new Error(`fin_txn: ${error.message}`);
  for (const t of data ?? []) txns.set(String(t.balance_txn_id), t);
}
const chargeMatch = new Map<string, number>();
for (const t of txns.values()) if (t.charge_id && t.payment_intent_id) chargeMatch.set(String(t.charge_id), piMatch.get(String(t.payment_intent_id))!);
for (const part of chunks([...chargeMatch.keys()], 150)) {
  const { data, error } = await sb.from("fin_txn").select("balance_txn_id, kind, gross_cents, city, type, source, charge_id, payment_intent_id, is_test, is_internal, exclude_reason, created_at_utc").in("charge_id", part).in("kind", ["refund", "failed", "dispute"]);
  if (error) throw new Error(`fin_txn reversals: ${error.message}`);
  for (const t of data ?? []) txns.set(String(t.balance_txn_id), t);
}
/** Revenue for one fin_txn row in cents: Finance's money kinds and exclusions (0255), signed as Stripe signs
 *  it (reversals negative). Stripe fees are not subtracted, and the service fee is kept (no tax strip). */
const netCents = (t: Row) => {
  if (!["charge", "manual", "refund", "failed", "dispute"].includes(String(t.kind))) return 0;
  if (t.is_test === true || t.is_internal === true || t.exclude_reason != null) return 0;
  return Number(t.gross_cents);
};
const revByMatch = new Map<number, number>();
const typesSeen = new Map<string, number>();
let chargedInWeek = 0;
for (const t of txns.values()) {
  const mid = t.charge_id ? chargeMatch.get(String(t.charge_id)) : undefined;
  const id = mid ?? piMatch.get(String(t.payment_intent_id));
  if (id == null) continue;
  const n = netCents(t);
  revByMatch.set(id, (revByMatch.get(id) ?? 0) + n);
  typesSeen.set(`${t.kind} ${t.type}`, (typesSeen.get(`${t.kind} ${t.type}`) ?? 0) + 1);
  const day = new Date(String(t.created_at_utc)).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  if (inWeek(day, weekStart)) chargedInWeek += n;
}

/* PARTNER FIELDS ON FIELD COSTS' BASIS (Ryan, 2026-12-09). The cost is Field Costs' own payout for these
 * matches (buildPartnerPayoutsByVenueMonth on the week's rows: booking price incl. credits, service fee out,
 * members valued where the terms say so). On top, a rental partner whose contract carries the cancellation
 * fee (Parmer) is charged its rental on each low-player cancel (cancelCharge.ts's rule), per Ryan; Field
 * Costs itself only charges one an operator has ruled on. November's hand-set amounts are not touched. */
/* MEMBER VALUE RATE (Ryan, 2026-12-09): the average price actually paid by PAYING drop-ins, per field: played
 * (not player-cancelled) DAILY PAID rows of real players with a price above $0 that were not paid wholly in
 * credit. match_price_paid is the booking price (credits in, service fee out). A field with fewer than
 * MIN_PAID such spots in the week takes its city's paid average. The same rate values members in the Member
 * value column AND in partner terms that value members, so a field has one rate. */
const MIN_PAID = 5;
const playedReg = (r: (typeof regs)[number]) => weekMadeIds.has(Number(r.match_api_id)) && !isFakePlayerEmail(r.email) && !r.match_canceled && !(r.player_canceled_at && r.player_canceled_at.trim() !== "");
const paidPlace = new Map<string, { n: number; sum: number }>(), paidCity = new Map<string, { n: number; sum: number }>();
for (const r of regs) {
  if (!playedReg(r) || r.payment_type !== "DAILY PAID") continue;
  const price = Number(r.match_price_paid ?? 0) || 0, credit = Number(r.credit_paid ?? 0) || 0;
  if (price <= 0 || credit >= price) continue;
  const m = matchById.get(Number(r.match_api_id));
  if (!m) continue;
  for (const [map, k] of [[paidPlace, `${m.city}|${placeOf(m)}`], [paidCity, m.city]] as const) { const a = map.get(k) ?? map.set(k, { n: 0, sum: 0 }).get(k)!; a.n += 1; a.sum += price; }
}
const avgOf = (a: { n: number; sum: number } | undefined) => (a && a.n ? Math.round((a.sum / a.n) * 100) / 100 : 0);
const cityPaidRate = (cityKey: string) => avgOf(paidCity.get(cityKey));
/** The member rate for a field and where it came from. */
const memberRateFor = (cityKey: string, place: string): { rate: number; paid: number; fromCity: boolean } => {
  const a = paidPlace.get(`${cityKey}|${place}`);
  return a && a.n >= MIN_PAID ? { rate: avgOf(a), paid: a.n, fromCity: false } : { rate: cityPaidRate(cityKey), paid: a?.n ?? 0, fromCity: true };
};

type PartnerTerms = { cost: number; label: string; math: string; cancelRentalCents: number };
const partnerTerms = new Map<number, PartnerTerms>();
const usd = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(Math.round(n)).toLocaleString("en-US")}`;
/* PAGE-ONLY "FIELD DIDN'T CHARGE THIS ONE". The real per-match toggle (fin_match_charge_overrides) waits on
 * migration 0280, which is not applied, so these one-offs live here until it is, and then move there and are
 * deleted from this list. They change this page only; Field Costs still charges them. */
const PAGE_ONLY_UNCHARGED: Record<number, string> = {
  22095: "PRUMC only billed 2 matches week of Nov 30 (Ryan, 2026-12-09)",   // PRUMC Sat 12/5 11 AM, low players
};
const isLowPlayerCharged = (m: M) => {
  if (PAGE_ONLY_UNCHARGED[m.id]) return false;
  const i = chargeInfo[String(m.id)]; if (!i) return false; return i.override ? i.override.charged : i.reason === "players";
};
for (const d of dashboards) {
  const ms = matches.filter((m) => inWeek(m.day, weekStart) && billedVenue(m)?.id === d.venueId);
  if (!ms.length) continue;
  const base = fieldCostsPayout.get(d.venueId) ?? 0;
  const rp = rentalParamsOf(d);
  const model = modelForPeriod({ revenueModel: d.revenueModel, revenueModelNext: d.revenueModelNext, revenueModelFrom: d.revenueModelFrom } as never, weekStart);
  const cancelRentalCents = rp && rp.cancellationFeeEnabled ? rp.fieldRentalCents : 0;
  const nCx = cancelRentalCents ? ms.filter((m) => m.cancelled && isLowPlayerCharged(m)).length : 0;
  const label = rp ? `${rp.partnerSharePct}%, ${usd(rp.fieldRentalCents / 100)} floor`
    : model === "per_match_fee" && d.perMatchFeeCents != null ? `${usd(d.perMatchFeeCents / 100)} fee`
    : `${d.revenueSharePct}% share${model === "flat_percentage_with_members" ? " + members" : ""}`;
  /* ONE MEMBER RATE PER FIELD. Where the terms value members, Field Costs' member term (periodOwed: average of
   * every played DAILY PAID row at the venue, $0 guests included) is swapped for this page's paid rate. */
  let adj = 0, memberMath = "";
  if (model === "flat_percentage_with_members") {
    const active = regs.filter((r) => r.field_id != null && costLinks.get(r.field_id) === d.venueId && !isFakePlayerEmail(r.email) && !r.match_canceled);
    const po = periodOwed(active as never, [], weekStart, weekEnd, { revenueModel: d.revenueModel, revenueSharePct: d.revenueSharePct, revenueModelNext: d.revenueModelNext,
      revenueModelFrom: d.revenueModelFrom, perMatchFeeCents: d.perMatchFeeCents, memberSpotRateCents: null, matchList: [] } as never);
    const mr = memberRateFor(ms[0].city, placeOf(ms[0]));
    const spots = po.memberSpots ?? 0, fcRev = po.memberRevenue ?? 0, pageRev = spots * mr.rate;
    adj = Math.round(((pageRev - fcRev) * d.revenueSharePct)) / 100;
    memberMath = ` - ${d.revenueSharePct}% x ${spots} members x $${((po.memberRateCents ?? 0) / 100).toFixed(2)} (Field Costs' rate) + ${d.revenueSharePct}% x ${spots} x $${mr.rate.toFixed(2)} (this page's rate)`;
  }
  partnerTerms.set(d.venueId, { cost: base + adj + (nCx * cancelRentalCents) / 100, label, cancelRentalCents,
    math: `Field Costs' payout $${base.toFixed(2)}${memberMath}${nCx ? ` + ${nCx} low-player cancels x $${(cancelRentalCents / 100).toFixed(2)}` : ""} = $${(base + adj + (nCx * cancelRentalCents) / 100).toFixed(2)}` });
}

// Spots.
type Spot = { free: number; paid: number; fresh: number; credits: number; members: number };
const spotBy = new Map<number, Spot>();
let freeUnclassified = 0;
const guestRows = new Map<string, number>();
for (const r of roster) {
  if (r.user_type !== "GUEST" || !weekMadeIds.has(Number(r.match_api_id)) || !kept(r) || !isReal(r)) continue;
  const k = `${r.match_api_id}|${r.user_id}`; guestRows.set(k, (guestRows.get(k) ?? 0) + 1);
}
const listPrice = new Map(matchRows.map((r) => [Number(r.api_id), Number(r.registration_price ?? 0) || 0]));
for (const r of roster) {
  const mid = Number(r.match_api_id);
  if (!weekMadeIds.has(mid) || !kept(r) || !isReal(r)) continue;
  const s = spotBy.get(mid) ?? spotBy.set(mid, { free: 0, paid: 0, fresh: 0, credits: 0, members: 0 }).get(mid)!;
  if (r.paid_status === "FREE") {
    const pt = payTypeOf.get(`${mid}|${r.user_id}|FREE`);
    if (pt === undefined) freeUnclassified += 1;
    if (pt !== "MEMBER") s.free += 1; else s.paid += 1;
  } else if (r.user_type !== "PLAYER" || Number(r.credit_amount ?? 0) > 0) s.paid += 1;
  else {
    const own = (Number(r.amount ?? 0) || 0) - (guestRows.get(`${mid}|${r.user_id}`) ?? 0) * (listPrice.get(mid) ?? 0);
    if (own <= 0) s.free += 1; else s.paid += 1;
  }
  if (r.is_first_match === true) s.fresh += 1;
  s.credits += Number(r.credit_amount ?? 0);
}
/* MEMBERS (periodOwed's count): a MEMBER row that was played (not player-cancelled), not a host's guest
 * seat, not a fake account. Valued at memberRateFor above. */
for (const r of regs) {
  if (!playedReg(r)) continue;
  const m = matchById.get(Number(r.match_api_id));
  if (!m) continue;
  if (r.payment_type === "MEMBER" && r.user_type !== "GUEST") { const s = spotBy.get(m.id) ?? spotBy.set(m.id, { free: 0, paid: 0, fresh: 0, credits: 0, members: 0 }).get(m.id)!; s.members += 1; }
}

// Launch: fin_venues.launch_date (the field launch plan), else the venue's first played match.
const launchOfVenue = new Map<number, { ymd: string; fallback: boolean }>();
const linksByVenue = new Map<number, number[]>();
for (const [f, v] of venueOfField) (linksByVenue.get(v) ?? linksByVenue.set(v, []).get(v)!).push(f);
for (const v of vRes.data ?? []) if (v.launch_date) launchOfVenue.set(Number(v.id), { ymd: String(v.launch_date).slice(0, 10), fallback: false });
const firstPlayed = async (fieldIds: number[]) => {
  const { data, error } = await sb.from("mdapi_matches").select("start_date").in("field_id", fieldIds).eq("is_cancelled", false).is("deleted_at", null).order("start_date", { ascending: true }).limit(1);
  if (error) throw new Error(`first match: ${error.message}`);
  return data?.[0]?.start_date ? String(data[0].start_date).slice(0, 10) : null;
};
const launchFallbacks: string[] = [];

type FieldMoney = { place: string; rateLabel: string; launched: string | null; liveWeeks: number | null; total: number; made: number; cxl: number;
  cash: number; members: number; memberRate: number; memberRateFromCity: boolean; memberValue: number; revenue: number; cost: number; net: number; free: number; paid: number; spots: number; fresh: number; credits: number };
type CityMoney = { key: string; label: string; memberRate: number; rows: FieldMoney[]; total: FieldMoney; financeCharged: number; financeWithFee: number; venmo: number };
const isCharged = isLowPlayerCharged;
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
const money: CityMoney[] = [];
for (const c of cities) {
  const wk = matches.filter((m) => m.city === c.key && inWeek(m.day, weekStart));
  const memberRate = cityPaidRate(c.key);
  type Acc = FieldMoney & { rates: Set<number>; slots: Set<string>; partnerVenues: Set<number>; venueId: number | null; fieldIds: Set<number> };
  const rows = new Map<string, Acc>();
  const rowOf = (m: M) => {
    const p = placeOf(m);
    const r = rows.get(p) ?? rows.set(p, { place: p, rateLabel: "", launched: null, liveWeeks: null, total: 0, made: 0, cxl: 0, cash: 0, members: 0, memberRate: 0, memberRateFromCity: false, memberValue: 0, revenue: 0, cost: 0, net: 0,
      free: 0, paid: 0, spots: 0, fresh: 0, credits: 0, rates: new Set(), slots: new Set(), partnerVenues: new Set(), venueId: m.fieldId != null ? venueOfField.get(m.fieldId) ?? null : null, fieldIds: new Set() }).get(p)!;
    if (m.fieldId != null) r.fieldIds.add(m.fieldId);
    return r;
  };
  for (const m of wk) {
    if (m.cancelled && reasonOf(m) === "slate_change") continue;
    const v = billedVenue(m);
    const row = rowOf(m);
    row.total += 1;
    const partnerCxl = m.cancelled && v != null && isPartner(v) && (partnerTerms.get(v.id)?.cancelRentalCents ?? 0) > 0 && isCharged(m);
    const chargedCancel = partnerCxl || (m.cancelled && v != null && !isPartner(v) && v.charge_on_cancel && isCharged(m));
    // The grey rate shows even when the week's only match there was a cancel the field does not charge.
    if (v && !isPartner(v) && v.billing_type === "per_match") row.rates.add(v.rate_days ? rateForYmd(v.rate_days, v.per_match_rate, m.day) : (v.per_match_rate ?? 0));
    if (m.cancelled && !chargedCancel) continue;
    if (m.cancelled) row.cxl += 1; else {
      row.made += 1;
      row.cash += (revByMatch.get(m.id) ?? 0) / 100;
      const s = spotBy.get(m.id); if (s) { row.free += s.free; row.paid += s.paid; row.spots += m.real; row.fresh += s.fresh; row.credits += s.credits / 100; row.members += s.members; }
    }
    if (!v) continue;
    if (isPartner(v)) { row.partnerVenues.add(v.id); continue; }
    if (v.billing_type !== "per_match") continue;
    const rate = v.rate_days ? rateForYmd(v.rate_days, v.per_match_rate, m.day) : (v.per_match_rate ?? 0);
    row.rates.add(rate);
    if (v.bills_per_reservation) { const k = `${m.fieldId}|${m.day}|${m.time}`; if (row.slots.has(k)) continue; row.slots.add(k); }
    row.cost += rate;
  }
  const out: FieldMoney[] = [];
  for (const r of rows.values()) {
    let cost = r.cost;
    for (const vid of r.partnerVenues) cost += partnerTerms.get(vid)?.cost ?? 0;
    const rates = [...r.rates].sort((a, b) => a - b).map((x) => usd(x));
    const shareLabels = [...r.partnerVenues].map((vid) => partnerTerms.get(vid)?.label ?? "share");
    let launch = r.venueId != null ? launchOfVenue.get(r.venueId) ?? null : null;
    if (!launch) {
      const ids = r.venueId != null ? linksByVenue.get(r.venueId) ?? [...r.fieldIds] : [...r.fieldIds];
      const first = ids.length ? await firstPlayed(ids) : null;
      if (first) { launch = { ymd: first, fallback: true }; if (r.venueId != null) launchOfVenue.set(r.venueId, launch); }
    }
    // NOT LAUNCHED: no played match on or before the week's end (Hattrick O.'s first is after it).
    if (launch && launch.ymd > weekEnd) launch = null;
    if (launch?.fallback) launchFallbacks.push(`${c.label} ${r.place} (${launch.ymd})`);
    const mr = memberRateFor(c.key, r.place);
    const memberValue = Math.round(r.members * mr.rate * 100) / 100;
    const revenue = r.cash + memberValue;
    out.push({ place: r.place, rateLabel: [...rates, ...shareLabels].join("/") || "no rate", launched: launch?.ymd ?? null,
      liveWeeks: launch ? Math.max(0, Math.floor(daysBetween(launch.ymd, weekEnd) / 7)) : null, total: r.total, made: r.made, cxl: r.cxl,
      cash: r.cash, members: r.members, memberRate: mr.rate, memberRateFromCity: mr.fromCity, memberValue, revenue, cost, net: revenue - cost, free: r.free, paid: r.paid, spots: r.spots, fresh: r.fresh, credits: r.credits });
  }
  out.sort((a, b) => a.net - b.net || a.place.localeCompare(b.place));
  const sum = (k: "total" | "made" | "cxl" | "cash" | "members" | "memberValue" | "revenue" | "cost" | "net" | "free" | "paid" | "spots" | "fresh" | "credits") => out.reduce((s, r) => s + r[k], 0);
  const total: FieldMoney = { place: "Total", rateLabel: "", launched: null, liveWeeks: null, total: sum("total"), made: sum("made"), cxl: sum("cxl"), cash: sum("cash"),
    members: sum("members"), memberRate, memberRateFromCity: true, memberValue: sum("memberValue"), revenue: sum("revenue"), cost: sum("cost"), net: sum("net"), free: sum("free"), paid: sum("paid"), spots: sum("spots"), fresh: sum("fresh"), credits: sum("credits") };
  const dRows = daily.filter((d) => String(d.city) === c.label && String(d.type) === "DPP");
  money.push({ key: c.key, label: c.label, memberRate, rows: out, total,
    financeCharged: dRows.filter((d) => d.source === "Stripe").reduce((s, d) => s + Number(d.net_cents), 0) / 100,
    financeWithFee: dRows.filter((d) => d.source === "Stripe").reduce((s, d) => s + Number(d.gross_cents) + Number(d.reversal_cents), 0) / 100,
    venmo: dRows.filter((d) => d.source !== "Stripe").reduce((s, d) => s + Number(d.net_cents), 0) / 100 });
}
const moneyByKey = new Map(money.map((m) => [m.key, m]));
const fmtLaunch = (ymd: string | null) => (ymd ? `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}/${ymd.slice(2, 4)}` : "");
/** The city's Money by Field table, for the bottom of its card. Scrolls sideways inside the card. */
const moneyTable = (cm: CityMoney) => {
  const tr = (r: FieldMoney, total = false) => `<tr${total ? ` class="tot"` : ""}><td class="f">${total ? "Total" : `<b>${esc(r.place)}</b> <span class="t">${esc(r.rateLabel)}</span>`}</td>`
    + `<td class="d">${total ? "" : r.launched ? fmtLaunch(r.launched) : "Not launched"}</td><td>${r.liveWeeks ?? ""}</td><td>${r.total}</td><td>${r.made}</td><td>${r.cxl}</td><td>${usd(r.cash)}</td><td>${r.members}</td><td>${usd(r.memberValue)}</td><td>${usd(r.revenue)}</td>`
    + `<td>${usd(r.cost)}</td><td class="nt${Math.round(r.net) < 0 ? " neg" : Math.round(r.net) > 0 ? " pos" : ""}">${usd(r.net)}</td><td>${r.free}</td><td>${r.paid}</td><td>${r.fresh}</td><td>${usd(r.credits)}</td></tr>`;
  return `<div class="money"><div class="k">Money by Field</div><div class="tw"><table>
<thead><tr><th class="f">Field</th><th class="d">Launched</th><th>Live<br>(w)</th><th>Total</th><th>Played</th><th>Cancelled<br>(charged)</th><th>Cash</th><th>Members</th><th>Member<br>value</th><th>Total<br>revenue</th><th>Field<br>cost</th><th>Net</th><th>Free</th><th>Paid</th><th>New</th><th>Credits</th></tr></thead>
<tbody>${cm.rows.map((r) => tr(r)).join("")}${tr(cm.total, true)}</tbody></table></div></div>`;
};

/* ── HTML: the Nov 22 page's markup and CSS, unchanged ─────────────────────────────────────────── */
const arrow = (now: number | null, before: number | null) => (now == null || before == null || now === before ? "" : now > before ? ` <span class="up">▲</span>` : ` <span class="down">▼</span>`);
const range = weekStart.slice(5, 7) === weekEnd.slice(5, 7)
  ? `${MON[Number(weekStart.slice(5, 7)) - 1]} ${Number(weekStart.slice(8, 10))} to ${Number(weekEnd.slice(8, 10))}`
  : `${MON[Number(weekStart.slice(5, 7)) - 1]} ${Number(weekStart.slice(8, 10))} to ${MON[Number(weekEnd.slice(5, 7)) - 1]} ${Number(weekEnd.slice(8, 10))}`;
const card = (c: City) => {
  const max = Math.max(...c.bars, 0);
  const bars = c.bars.map((v, i) => `<div class="b${i === 3 ? " last" : ""}"><div class="fill" style="height:${max > 0 ? Math.max(2, Math.round((v / max) * 100)) : 2}%"></div><span>${v.toFixed(1)}</span></div>`).join("");
  // ★ 4.67 ▲ +0.25: the change is between the two averages as shown (two decimals); just the stars when
  // the week before had no reviews.
  const now2 = c.stars == null ? null : Math.round(c.stars * 100), prev2 = c.prevStars == null ? null : Math.round(c.prevStars * 100);
  const delta = now2 == null || prev2 == null ? "" : now2 > prev2 ? ` <span class="up">▲ +${((now2 - prev2) / 100).toFixed(2)}</span>`
    : now2 < prev2 ? ` <span class="down">▼ -${((prev2 - now2) / 100).toFixed(2)}</span>` : " 0.00";
  const rv = c.stars == null ? "" : `<span class="pill rv">★ ${c.stars.toFixed(2)}${delta}</span>`;
  const rows = [
    c.watch ? `<div class="row"><div class="k">Watch</div><div class="v">${esc(c.watch)}</div></div>` : "",
    `<div class="row"><div class="k">Cancels</div><div class="v">${c.cancels.length ? `<ul>${c.cancels.map((x) => `<li><b>${esc(x.place)}</b> <span class="n">${x.n}</span> <span class="t">${esc(x.when)}</span></li>`).join("")}</ul>` : "None"}</div></div>`,
    `<div class="row"><div class="k">Player Reviews</div><div class="v">${c.reviewLines.length ? `<ul>${c.reviewLines.map((x) => `<li><b>${esc(x.place)}</b> <span class="t">${esc(x.when)}</span> ${esc(x.issue)}</li>`).join("")}</ul>` : esc(c.reviewNote)}</div></div>`,
  ].join("");
  return `<section class="card ${c.colour}">
<div class="top"><div><h2><span class="dot"></span>${esc(c.label)}</h2>
<div class="stats"><span class="pill">${c.matches} matches</span><span class="pill ok">${c.made} made</span><span class="pill bad">${c.low} cancelled</span>${rv}</div></div>
<div class="trend"><div class="tl">Last 4 weeks${arrow(c.bars[3], c.bars[2])}</div><div class="bars">${bars}</div></div></div>
${rows}${moneyByKey.has(c.key) ? moneyTable(moneyByKey.get(c.key)!) : ""}</section>`;
};
const CSS = `body{margin:0;background:#f4eee1;font-family:-apple-system,"Helvetica Neue",Helvetica,Arial,sans-serif;color:#15241f}
.wrap{max-width:780px;margin:0 auto;padding:28px 18px 40px}
header{background:#003326;color:#f4eee1;border-radius:16px;padding:20px 22px;margin-bottom:16px}
header h1{margin:0;font-size:24px} header p{margin:6px 0 0;opacity:.8;font-size:14px}
.card{background:#fff;border-radius:16px;padding:18px 20px;margin-bottom:14px;box-shadow:0 1px 3px rgba(0,0,0,.06);border-top:6px solid #ccc}
.card.g{border-color:#2CDB87} .card.y{border-color:#f2c200} .card.r{border-color:#FF6955} .card.w{border-color:#b9c2bf}
.top{display:flex;justify-content:space-between;gap:16px;align-items:flex-start;margin-bottom:10px}
h2{margin:0 0 8px;font-size:20px;color:#003326;display:flex;align-items:center;gap:8px}
.dot{width:12px;height:12px;border-radius:50%;background:#ccc}
.g .dot{background:#2CDB87} .y .dot{background:#f2c200} .r .dot{background:#FF6955} .w .dot{background:#b9c2bf}
.stats{display:flex;flex-wrap:wrap;gap:6px}
.pill{background:#f1efe8;border-radius:999px;padding:3px 10px;font-size:13px;font-weight:600}
.pill.ok{background:#e1f8ec;color:#0b7a45} .pill.bad{background:#ffe6e1;color:#b8321f} .pill.rv{background:#eef3ff;color:#1d4fb8}
.trend{text-align:right;min-width:170px} .tl{font-size:12px;color:#6b7a75;font-weight:600;margin-bottom:4px}
.bars{display:flex;gap:6px;align-items:flex-end;height:54px;justify-content:flex-end}
.b{width:34px;height:100%;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;position:relative}
.b .fill{width:100%;background:#d9e7e0;border-radius:5px 5px 2px 2px} .b.last .fill{background:#003326}
.b span{font-size:11px;color:#4a5a55;margin-top:3px} .b.last span{font-weight:700;color:#15241f}
.row{display:flex;gap:12px;padding:8px 0;border-top:1px solid #f0ece2;font-size:15px;line-height:1.45}
.k{width:118px;flex:0 0 118px;font-weight:700;color:#003326;font-size:13px;padding-top:2px}
.v ul{margin:0;padding:0;list-style:none} .v li{margin:2px 0}
.n{display:inline-block;background:#ffe6e1;color:#b8321f;border-radius:6px;font-size:12px;font-weight:700;padding:0 6px;margin:0 4px}
.t{color:#4a5a55}
.up{color:#0f9d58} .down{color:#d93a25}
.money{border-top:1px solid #f0ece2;padding-top:8px;margin-top:2px} .money .k{width:auto;margin-bottom:4px}
.tw{overflow-x:auto;-webkit-overflow-scrolling:touch}
.money table{border-collapse:collapse;font-size:12px;min-width:100%}
.money th{font-size:10.5px;line-height:1.2;color:#6b7a75;font-weight:600;text-align:right;padding:3px 4px;border-bottom:1px solid #f0ece2;vertical-align:bottom}
.money td{text-align:right;padding:3px 4px;white-space:nowrap;border-top:1px solid #f0ece2;font-variant-numeric:tabular-nums}
.money th.f,.money td.f,.money th.d,.money td.d{text-align:left} .money td.f .t{display:block;font-size:10.5px;line-height:1.1}
.money tr.tot td{font-weight:700;border-top:2px solid #003326}
.money td.nt{font-weight:700} .money td.neg{color:#d93a25} .money td.pos{color:#0b7a45}
@media (max-width:560px){.top{flex-direction:column} .trend{text-align:left} .bars{justify-content:flex-start} .k{width:90px;flex-basis:90px}}
@media print{
@page{size:Letter landscape;margin:0.3in}
html,body{-webkit-print-color-adjust:exact;print-color-adjust:exact}
.wrap{max-width:none;padding:0}
header{margin-bottom:10px;padding:14px 18px}
.card{break-inside:avoid;page-break-inside:avoid;box-shadow:none;margin-bottom:10px;padding:12px 16px}
.row{padding:5px 0;font-size:13px}
.tw{overflow:visible}
.money table{width:100%;font-size:10px}
.money th{font-size:9px;padding:2px 3px} .money td{padding:2px 3px} .money td.f .t{font-size:9px}
}`;
const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Last Week by City</title>
<style>
${CSS}
</style></head><body><div class="wrap">
<header><h1>Last Week by City</h1><p>${range} · Cancels are low players only. Weather and facility cancels are left out.</p></header>
${cities.map(card).join("")}
</div></body></html>
`;
if (/[—–]/.test(html)) throw new Error("The page contains an em or en dash.");
writeFileSync(outPath, html);

/* PDF ALONGSIDE THE HTML (Ryan, 2026-12-09): headless Chromium via Playwright, Letter landscape, small margins,
 * backgrounds on. The print CSS above keeps each city card on one page and fits the money table to the width. */
const pdfPath = outPath.replace(/\.html?$/i, "") + ".pdf";
{
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: "load" });
    await page.pdf({ path: pdfPath, format: "Letter", landscape: true, printBackground: true, margin: { top: "0.3in", right: "0.3in", bottom: "0.3in", left: "0.3in" } });
  } finally {
    await browser.close();
  }
}

/* ── REPORT ─────────────────────────────────────────────────────────────────────────────────────── */
const wkMatches = matches.filter((m) => inWeek(m.day, weekStart));
const syncs = wkMatches.map((m) => m.syncedAt).sort();
const revSync = reviewRows.map((r) => String(r.synced_at ?? "")).sort();
console.log(`Week ${weekStart} to ${weekEnd}. Wrote ${outPath} and ${pdfPath}`);
console.log(`Freshness: week's match rows synced ${syncs[0]} to ${syncs[syncs.length - 1]}; reviews latest ${revSync[revSync.length - 1] ?? "none"}`);
console.log(`Bars: weeks ${weeks.join(", ")}`);
const shown = new Set(cities.map((c) => c.key));
const dropped = cityKeys.filter((k) => !shown.has(k));
if (dropped.length) console.log(`Left out (no made or low-player matches): ${dropped.join(", ")}`);
for (const c of cities) {
  const other = Object.entries(c.otherCancels).map(([k, n]) => `${k} ${n}`).join(", ") || "none";
  console.log(`\n${c.label} [${c.colour}] matches ${c.matches} = made ${c.made} + low ${c.low}; rate ${c.rate == null ? "n/a" : c.rate.toFixed(1) + "%"}; left out: ${other}`);
  console.log(`  stars ${c.stars?.toFixed(2) ?? "none"} (${c.reviewCount} reviews) vs ${c.prevStars?.toFixed(2) ?? "none"}; match/18 ${c.bars.map((b) => b.toFixed(1)).join(" | ")}`);
  console.log(`  cancels: ${c.cancels.map((x) => `${x.place} ${x.n} (${x.when})`).join("; ") || "none"}`);
  console.log(`  reviews: ${c.reviewLines.length ? c.reviewLines.map((x) => `${x.place} ${x.when} ${x.issue}`).join(" | ") : c.reviewNote}`);
  console.log(`  watch: ${c.watch ?? "(row left out)"}`);
}

console.log(`\nMONEY BY FIELD. Revenue joins ${piMatch.size} payment intents to ${txns.size} fin_txn rows (${[...typesSeen].map(([k, n]) => `${k} ${n}`).join(", ")}); ${usd(chargedInWeek / 100)} of it was charged inside the week.`);
console.log(`Cancel one-offs table ${overridesAvailable ? "read" : "NOT PRESENT (0280 not applied)"}; FREE rows with no Finance payment type: ${freeUnclassified}.`);
for (const [vid, t] of partnerTerms) console.log(`Partner ${fvById.get(vid)?.raw_venue_name}: ${t.label}. Cost: ${t.math}.`);
console.log(`Launch date from the first played match (no fin_venues.launch_date): ${launchFallbacks.join(", ") || "none"}`);
for (const cm of money) {
  const t = cm.total;
  console.log(`\n${cm.label}: total ${t.total}, played ${t.made}, charged cancels ${t.cxl}; cash ${usd(t.cash)} + member value ${usd(t.memberValue)} (${t.members} members; city paid rate $${cm.memberRate.toFixed(2)}) = revenue ${usd(t.revenue)}; cost ${usd(t.cost)}; net ${usd(t.net)}; free ${t.free}, new ${t.fresh}, credits ${usd(t.credits)}`);
  console.log(`  Finance DPP by charge day in the week (fin_txn_daily, Stripe): ${usd(cm.financeCharged)} as Finance shows it, ${usd(cm.financeWithFee)} with the service fee; Venmo DPP ${usd(cm.venmo)}`);
  for (const r of cm.rows) console.log(`  ${r.place} [${r.rateLabel}] launched ${r.launched ?? "?"} (${r.liveWeeks ?? "?"}w) ${r.total}/${r.made}/${r.cxl}cx cash ${usd(r.cash)} mem ${r.members} x $${r.memberRate.toFixed(2)}${r.memberRateFromCity ? " (city)" : ""}=${usd(r.memberValue)} rev ${usd(r.revenue)} cost ${usd(r.cost)} net ${usd(r.net)} free ${r.free} paid ${r.paid} spots ${r.spots}${r.free + r.paid === r.spots ? "" : " FREE+PAID MISMATCH"} new ${r.fresh} cr ${usd(r.credits)}`);
}
const cardMade = new Map(cities.map((c) => [c.label, c.made]));
for (const cm of money) if (cardMade.get(cm.label) !== cm.total.made) console.log(`MISMATCH: ${cm.label} card made ${cardMade.get(cm.label)} vs money ${cm.total.made}`);
for (const r of wkCancelledRows) { const m = matchById.get(Number(r.api_id)); if (!m) continue; const fc = isCharged(m), card = reasonOf(m) === "players"; if (fc !== card) console.log(`Reason differs on ${m.id} ${placeOf(m)} ${m.day}: Field Costs charged=${fc}, card low-player=${card}`); }
