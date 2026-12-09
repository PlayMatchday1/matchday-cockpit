// LAST WEEK BY CITY (Ryan, 2026-12-09): the slate review's one-page city summary, as a static HTML file.
//
//   npx tsx scripts/last-week-by-city.mts 2026-11-30 [--out ~/Desktop/last-week-by-city-dec-6.html]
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
import { homedir } from "node:os";
import { cancelReasonFor, type StaffReason } from "../src/lib/cancelReasons";
import { rosterRowCounts } from "../src/lib/gamedayModel";
import { isFakePlayerEmail } from "../src/lib/mdapiFakePlayer";
import { isIssueTag, isLateTag, tagLabel } from "../src/lib/reviewsPulse";

/* ── ARGUMENTS ──────────────────────────────────────────────────────────────────────────────────── */
const args = process.argv.slice(2);
const weekStart = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
if (!weekStart) { console.error("Usage: npx tsx scripts/last-week-by-city.mts YYYY-MM-DD (the Monday) [--out path]"); process.exit(2); }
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
  .select("api_id, field_id, field_title, city_name, start_date, start_date_utc, is_cancelled, auto_canceled, auto_canceled_minutes, min_player_count, max_player_count, updated_at, synced_at, deleted_at, manager_first_name, manager_last_name")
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
  .select("api_id, match_api_id, user_id, user_email, user_is_fake_player, paid_status, is_cancelled, canceled_at, refunded, deleted_at, synced_at")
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
${rows}</section>`;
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
.foot{font-size:12px;color:#6b7a75;text-align:center;margin-top:10px}
@media (max-width:560px){.top{flex-direction:column} .trend{text-align:left} .bars{justify-content:flex-start} .k{width:90px;flex-basis:90px}}`;
const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Last Week by City</title>
<style>
${CSS}
</style></head><body><div class="wrap">
<header><h1>Last Week by City</h1><p>${range} · Cancels are low players only. Weather and facility cancels are left out.</p></header>
${cities.map(card).join("")}
<div class="foot">Player Reviews are average stars out of 5. Arrows compare with the week before.</div>
</div></body></html>
`;
if (/[—–]/.test(html)) throw new Error("The page contains an em or en dash.");
writeFileSync(outPath, html);

/* ── REPORT ─────────────────────────────────────────────────────────────────────────────────────── */
const wkMatches = matches.filter((m) => inWeek(m.day, weekStart));
const syncs = wkMatches.map((m) => m.syncedAt).sort();
const revSync = reviewRows.map((r) => String(r.synced_at ?? "")).sort();
console.log(`Week ${weekStart} to ${weekEnd}. Wrote ${outPath}`);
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
