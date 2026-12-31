import "server-only"; // no-op under --conditions=react-server (the script)
// LAST WEEK BY CITY: every number on the page (Ryan, 2026-12-09; moved here from scripts/last-week-by-city.mts
// on 2026-12-14 so the Clubhouse page and the script run the SAME code). The script now imports this and only
// writes the file; its header still describes the rules, and the rule comments below are its own, moved.
//
// READ ONLY, AND NO MATCHDAY API CALLS. Everything comes from our copies in Supabase: mdapi_matches,
// mdapi_match_players, mdapi_users, mdapi_reviews (night pass + daytime sync), match_cancel_reasons,
// change_log and Finance's tables.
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
//               30%.
// Warsaw (licensee) is left out, and so is a city with no matches by this count (only slate changes).

import type { SupabaseClient } from "@supabase/supabase-js";
import { cancelReasonFor, type StaffReason } from "./cancelReasons";
import { rosterRowCounts } from "./gamedayModel";
import { isFakePlayerEmail } from "./mdapiFakePlayer";
import { isIssueTag, isLateTag, tagLabel } from "./reviewsPulse";
import { includedLinks } from "./venueLinkFilter";
import { venueCategory } from "./venueResolver";
import { resolveSplitRateVenueId } from "./venueGroups";
import { parseRateDays, rateForYmd } from "./venuePay";
import { fetchLegacyMatchRegistrations, hasMembershipAtMatchTime, loadMembershipWindowsByUserId } from "./mdapiMatchesRead";
import { classifySpot, guestsShareCents, offerLiveIn, offerNoteLine, type OfferLite } from "./slateFree";
import { readDiscountPrices } from "./matchDiscountServer";
import { buildPartnerPayoutsByVenueMonth, fetchAllEnabledPartnerDashboards, modelForPeriod, periodOwed, rentalParamsOf } from "./partnerStats";
import { reasonsFor, toCancelled } from "./cancelChargeServer";
import { addDaysYmd as addDays, dowOfYmd as dowOf, rangeLabel, usd, WATCH_MAX, freeByText, mergeFreeBy, sortFreeBy, type CityMoney, type FieldMoney, type FreeCount, type LwCity, type LwReport, type MoneyTrend } from "./lastWeekByCityView";

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
type Row = Record<string, unknown>;
const chunks = <T,>(xs: T[], n = 200) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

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
const CITY_LABEL: Record<string, string> = { "Dallas / Fort Worth": "Dallas", "Oklahoma City": "OKC" };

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
const issueRank = (i: string) => { const k = (ISSUE_ORDER as readonly string[]).indexOf(i); return k < 0 ? ISSUE_ORDER.length : k; };
export const issuesOf = (r: { comment: string; tags: string[] }): string[] => {
  const c = r.comment.replace(/[‘’]/g, "'");
  const out = new Set<string>();
  for (const [rx, issue] of COMMENT_ISSUES) if (rx.test(c)) out.add(issue);
  for (const t of r.tags) if (isIssueTag(t)) out.add(TAG_ISSUES[t.trim().toUpperCase()] ?? tagLabel(t).toLowerCase());
  if (out.has("manager no-show")) out.delete("manager late");
  return [...out].sort((a, b) => issueRank(a) - issueRank(b));
};

/* PAGE-ONLY "FIELD DIDN'T CHARGE THIS ONE". The real per-match toggle (fin_match_charge_overrides) waits on
 * migration 0280, which is not applied, so these one-offs live here until it is, and then move there and are
 * deleted from this list. They change this page only; Field Costs still charges them. */
const PAGE_ONLY_UNCHARGED: Record<number, string> = {
  22095: "PRUMC only billed 2 matches week of Nov 30 (Ryan, 2026-12-09)",   // PRUMC Sat 12/5 11 AM, low players
};
const MIN_PAID = 5;

/** Build the report for the Monday to Sunday week starting `weekStart` (a Monday, YYYY-MM-DD). Throws on the
 *  first read error; nothing is written. */
export async function buildLastWeekByCity(sb: SupabaseClient, weekStart: string, opts?: { history?: boolean; offers?: OfferLite[] | null; offersError?: string | null }): Promise<LwReport> {
  /** history false: the weeks before are not built. Such a build is itself one of another week's earlier
   *  weeks, read only for its Money by Field (the Watch's Net and the 4-week trends), so it reads its own
   *  week's matches only; its bars and slot history are not for showing. */
  const history = opts?.history !== false;
  /** The Offers campaigns (GET /admin/offers/page, read by the caller). null or absent: not readable, said on the page. */
  const offers = opts?.offers ?? null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart) || dowOf(weekStart) !== 1) throw new Error(`${weekStart} is not a Monday.`);
  const weekEnd = addDays(weekStart, 6);
  const log: string[] = [];
  /** Four weeks ending with the given one, oldest first; plus the week before for the review arrow. */
  const weeks = [-21, -14, -7, 0].map((d) => addDays(weekStart, d));
  const readFrom = history ? weeks[0] : weekStart, readTo = weekEnd;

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

  /* ── READ ─────────────────────────────────────────────────────────────────────────────────────── */
  const matchRows = await all("mdapi_matches", () => sb.from("mdapi_matches")
    .select("api_id, field_id, field_title, city_name, start_date, start_date_utc, is_cancelled, auto_canceled, auto_canceled_minutes, min_player_count, max_player_count, player_count, fake_player_count, updated_at, synced_at, deleted_at, manager_first_name, manager_last_name, registration_price, is_free_member, normal_price:raw->normalPrice")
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
    .select("api_id, match_api_id, user_id, user_email, user_is_fake_player, paid_status, user_type, is_first_match, amount, credit_amount, payment_intent_id, promocode_id, is_cancelled, canceled_at, refunded, deleted_at, synced_at, created_at")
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

  /* ── SHAPE ────────────────────────────────────────────────────────────────────────────────────── */
  const inWeek = (day: string, from: string) => day >= from && day <= addDays(from, 6);
  const fmtTime = (hhmm: string) => { const h = Number(hhmm.slice(0, 2)), mi = hhmm.slice(3, 5); return `${h % 12 || 12}${mi === "00" ? "" : `:${mi}`} ${h < 12 ? "AM" : "PM"}`; };
  const fmtDate = (ymd: string) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}`;
  const slotOf = (m: M) => `${placeOf(m)}|${dowOf(m.day)}|${m.time}`;
  const md = (ms: M[]) => Math.round((ms.filter((m) => !m.cancelled && m.cap != null).reduce((s, m) => s + m.real, 0) / 18) * 10) / 10;
  const avg = (rs: R[]) => (rs.length ? rs.reduce((s, r) => s + r.stars, 0) / rs.length : null);

  const cityKeys = [...new Set(matches.filter((m) => inWeek(m.day, weekStart)).map((m) => m.city))];
  const watchOverflow: string[] = [];
  const watchItems = new Map<string, { place: string; issue: string }[]>();
  const cities: LwCity[] = cityKeys.map((key): LwCity => {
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
    /* SLOT HISTORY (Ryan, 2026-12-14): after each cancel, "(n of 4)": in how many of the 4 weeks the bars
     * cover (this one included) the same slot (field, weekday, start time) was cancelled for low players.
     * A slot newer than that counts from the first of those weeks it had a match at all, played or
     * cancelled for any reason ("1 of 2"). The read starts at the oldest of the 4 weeks, so a slot that
     * skipped a week before reappearing is counted from its first match inside the window. */
    const slotHistory = (m: M) => {
      const s = slotOf(m);
      const at = cm.filter((x) => slotOf(x) === s);
      const first = weeks.findIndex((w) => at.some((x) => inWeek(x.day, w)));
      const n = weeks.filter((w) => at.some((x) => inWeek(x.day, w) && x.cancelled && reasonOf(x) === "players")).length;
      return { n, of: weeks.length - Math.max(0, first) };
    };
    const byPlace = new Map<string, M[]>();
    for (const m of lowCancels) (byPlace.get(placeOf(m)) ?? byPlace.set(placeOf(m), []).get(placeOf(m))!).push(m);
    const cancels = [...byPlace].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
      .map(([place, ms]) => {
        const slots = ms.map((m) => ({ when: `${DOW[dowOf(m.day)]} ${fmtTime(m.time)}`, ...slotHistory(m) }));
        return { place, n: ms.length, slots, when: slots.map((x) => `${x.when} (${x.n} of ${x.of})`).join(", ") };
      });

    // Reviews.
    const cr = reviews.filter((r) => r.city === key && inWeek(r.day, weekStart));
    const pr = reviews.filter((r) => r.city === key && inWeek(r.day, addDays(weekStart, -7)));
    const stars = avg(cr), prevStars = avg(pr);
    // PLAYER REVIEWS (Ryan, 2026-12-09): a list, one line per review under 4 stars that says something
    // issuesOf can name, lowest-rated first. Reviews of the same match (field and day) share one line with
    // their issues together, so ten reviews of one no-show do not fill the list. At most 3 lines.
    const lineOf = new Map<string, { place: string; day: string; stars: number; issues: Set<string> }>();
    for (const r of cr.filter((x) => x.stars < 4).sort((a, b) => a.stars - b.stars)) {
      const iss = issuesOf(r);
      if (!iss.length) continue;
      const k = `${r.place}|${r.day}`;
      const l = lineOf.get(k) ?? lineOf.set(k, { place: r.place, day: r.day, stars: r.stars, issues: new Set() }).get(k)!;
      for (const i of iss) l.issues.add(i);
    }
    const reviewLines = [...lineOf.values()]
      .map((l) => ({ ...l, top: [...l.issues].filter((i) => !(i === "manager late" && l.issues.has("manager no-show"))).sort((a, b) => issueRank(a) - issueRank(b)) }))
      .sort((a, b) => a.stars - b.stars || issueRank(a.top[0]) - issueRank(b.top[0]) || b.issues.size - a.issues.size)
      .slice(0, 3)
      .map((l) => ({ place: l.place, when: `${DOW[dowOf(l.day)]} ${fmtDate(l.day)}`, issue: l.top.slice(0, 2).join(", ") }));
    const reviewNote = cr.length === 0 ? "No reviews" : cr.some((r) => r.stars < 4) ? "Mostly positive" : "All positive";

    // Watch: a field with 2+ low-player cancels, a slot cancelled for low players two weeks running, a
    // manager late or missing in the reviews.
    /* WATCH (Ryan, 2026-12-14): what Cancels does not show. Manager no-shows, then manager late (reviews),
     * then a field's 2+ low-player cancels; a field whose Net was negative 3 weeks running is added after
     * Money by Field is built, below. Repeat slots are no longer here: Cancels shows "(n of 4)". One line per
     * field (items about one field joined with commas), at most WATCH_MAX lines; the rest are in the report. */
    const items: { place: string; issue: string }[] = [], itemCancels: typeof items = [];
    for (const c of cancels) if (c.n >= 2) itemCancels.push({ place: c.place, issue: `${c.n} low-player cancels` });
    const mgrIssues = new Map<string, { place: string; when: string; what: string }>();
    for (const r of cr) {
      const iss = issuesOf(r);
      const noShow = iss.includes("manager no-show");
      const late = iss.includes("manager late") || r.tags.some(isLateTag);
      if (!noShow && !late) continue;
      const when = `${DOW[dowOf(r.day)]} ${fmtDate(r.day)}`;
      const k = `${r.place} ${when}`;
      if (noShow || !mgrIssues.has(k)) mgrIssues.set(k, { place: r.place, when, what: noShow ? "manager no-show" : "manager late" });
    }
    for (const x of [...mgrIssues.values()].sort((a, b) => (a.what === b.what ? 0 : a.what === "manager no-show" ? -1 : 1))) items.push({ place: x.place, issue: `${x.what} ${x.when} (reviews)` });
    items.push(...itemCancels);
    watchItems.set(key, items);

    return {
      key, label: CITY_LABEL[key] ?? key, made: made.length, low: lowCancels.length, matches: matchesN, otherCancels, rate, colour,
      stars, prevStars, reviewCount: cr.length, bars: weeks.map((w) => md(cm.filter((m) => inWeek(m.day, w)))), cancels, reviewLines, reviewNote,
      watch: [],
    };
  }).filter((c) => c.matches > 0).sort((a, b) => a.label.localeCompare(b.label));

  /* ── MONEY BY FIELD (Ryan, 2026-12-09) ───────────────────────────────────────────────────────────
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
   *   Free/Paid  (Ryan, 2026-12-09; split 2026-12-17) every kept, real spot is one or the other, so
   *              Free + Paid = spots. Free is a player's own spot that took no cash, split by why
   *              (slateFree.classifySpot): Offer (by name), First match, Promo (by code), Staff (a FREE spot with no membership behind it), Other. Own amount =
   *              amount minus GUEST rows x price: a GUEST row carries $0 and its price sits on the host's
   *              row when bought in the same checkout (guestsWith, within 60 s); a guest added later is
   *              bought on its own ADDITIONAL_SPOT row; an ADDITIONAL_SPOT row carries its own price and payment.
   *              Paid: cash drop-ins, credits (whole or part, Ryan 2026-12-17: the Credits column
   *              shows them, so they are not Free too), guests (GUEST and ADDITIONAL_SPOT) paid by their
   *              host, and MEMBERS ON ANY PLAN ($0 staff and $1 a month plans included, Ryan 2026-12-17),
   *              their window ending when the paid period ends (membershipEnd.ts).
   *   Offers     each field's offers live that week (or used there), one Notes line each, with the week's
   *              uses counted from these rows.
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
  type Spot = { free: number; paid: number; fresh: number; credits: number; members: number; freeBy: Map<string, FreeCount>; offerUses: Map<number, number> };
  const newSpot = (): Spot => ({ free: 0, paid: 0, fresh: 0, credits: 0, members: 0, freeBy: new Map(), offerUses: new Map() });
  const spotBy = new Map<number, Spot>();
  // Any plan makes a member here ($0 staff, $1 a month): "is this spot a member's", not "what is a member worth".
  const anyPlanWindows = await loadMembershipWindowsByUserId(sb as never, { anyPlan: true });
  const promoCode = new Map<number, string>();
  const weekPromoIds = [...new Set(roster.filter((r) => r.promocode_id != null && weekMadeIds.has(Number(r.match_api_id))).map((r) => Number(r.promocode_id)))];
  for (const part of chunks(weekPromoIds, 150)) {
    const { data, error } = await sb.from("mdapi_promocodes").select("api_id, code").in("api_id", part);
    if (error) throw new Error(`mdapi_promocodes: ${error.message}`);
    for (const p of data ?? []) promoCode.set(Number(p.api_id), String(p.code));
  }
  let freeUnclassified = 0;
  const otherSpots: string[] = [];      // "Other" spots, by match and user id, for the log: each one is a question
  /* A GUEST row's price sits on the row of the checkout that bought it. Bought with the host's own spot,
   * that is the host's PLAYER row (created in the same second). Added later, it is an ADDITIONAL_SPOT
   * row that carries its own price, and the host's own row owes nothing for it (Ryan, 2026-12-17: 21798,
   * user 18714 paid $10.80 for his spot, added a guest the next day for $24, and read as a free spot).
   * Nov 16 to Dec 20: 305 of 310 guests within 5 s of the host's PLAYER row, 5 within 5 s of an
   * ADDITIONAL_SPOT row and over 60 s from the PLAYER row, none between. Paired here within 60 s. */
  const GUEST_SAME_CHECKOUT_MS = 60_000;
  const guestTimes = new Map<string, number[]>();
  for (const r of roster) {
    if (r.user_type !== "GUEST" || !weekMadeIds.has(Number(r.match_api_id)) || !kept(r) || !isReal(r)) continue;
    const k = `${r.match_api_id}|${r.user_id}`; guestTimes.set(k, [...(guestTimes.get(k) ?? []), Date.parse(String(r.created_at))]);
  }
  const guestsWith = (r: Record<string, unknown>) => {
    const at = Date.parse(String(r.created_at));
    return (guestTimes.get(`${r.match_api_id}|${r.user_id}`) ?? []).filter((t) => Number.isFinite(at) && Math.abs(t - at) <= GUEST_SAME_CHECKOUT_MS).length;
  };
  const listPrice = new Map(matchRows.map((r) => [Number(r.api_id), Number(r.registration_price ?? 0) || 0]));
  /* THE OTHER PRICES A MATCH IS KNOWN TO HAVE HAD (slateFree.ts guestsShareCents): its normal price while a
   * discount is on, and the discounted prices change_log records. Read only for matches where a host bought
   * guests. A failed read is logged and every booking is split on today's price, as before discounts. */
  const guestMatchIds = [...new Set([...guestTimes.keys()].map((k) => Number(k.split("|")[0])))];
  const pastPrices = await readDiscountPrices(sb, guestMatchIds);
  if (pastPrices.error) console.warn(`[slate review] past discounted prices not read: ${pastPrices.error}`);
  const otherPrices = (mid: number): number[] => {
    const n = rawById.get(mid)?.normal_price;
    return [...(typeof n === "number" ? [n] : []), ...(pastPrices.byMatch.get(mid) ?? [])];
  };
  for (const r of roster) {
    const mid = Number(r.match_api_id);
    if (!weekMadeIds.has(mid) || !kept(r) || !isReal(r)) continue;
    const s = spotBy.get(mid) ?? spotBy.set(mid, newSpot()).get(mid)!;
    if (r.paid_status === "FREE" && payTypeOf.get(`${mid}|${r.user_id}|FREE`) === undefined) freeUnclassified += 1;
    const m = matchById.get(mid)!;
    const verdict = classifySpot({
      userId: Number(r.user_id), userType: (r.user_type as string | null) ?? null, paidStatus: (r.paid_status as string | null) ?? null,
      amount: Number(r.amount ?? 0) || 0, creditAmount: Number(r.credit_amount ?? 0) || 0,
      promoCode: r.promocode_id == null ? null : promoCode.get(Number(r.promocode_id)) ?? `#${r.promocode_id}`,
      isMember: hasMembershipAtMatchTime(Number(r.user_id), m.startUtc, anyPlanWindows) || payTypeOf.get(`${mid}|${r.user_id}|FREE`) === "MEMBER",
      guestsTimesPrice: guestsShareCents(Number(r.amount ?? 0) || 0, guestsWith(r), listPrice.get(mid) ?? 0, otherPrices(mid)),
    }, { id: mid, fieldId: m.fieldId, local: `${m.day} ${m.time}`, listPrice: listPrice.get(mid) ?? 0, freeForMembers: rawById.get(mid)?.is_free_member === true }, offers);
    if (!verdict.free) s.paid += 1;
    else {
      s.free += 1;
      const f = s.freeBy.get(verdict.label) ?? s.freeBy.set(verdict.label, { kind: verdict.kind, label: verdict.label, n: 0 }).get(verdict.label)!;
      f.n += 1;
      if (verdict.kind === "other") otherSpots.push(`match ${mid} user ${r.user_id} row ${r.api_id} ${r.paid_status} amount ${r.amount ?? 0} credit ${r.credit_amount ?? 0} promo ${r.promocode_id ?? "none"}: ${verdict.label}`);
      if (verdict.offerId != null) s.offerUses.set(verdict.offerId, (s.offerUses.get(verdict.offerId) ?? 0) + 1);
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
    if (r.payment_type === "MEMBER" && r.user_type !== "GUEST") { const s = spotBy.get(m.id) ?? spotBy.set(m.id, newSpot()).get(m.id)!; s.members += 1; }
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

  const isCharged = isLowPlayerCharged;
  const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
  /* THE FIELD'S OFFERS: launched campaigns running some time this week that are limited to one of the
   * field's fields or to one of its matches this week, plus any campaign a spot there was put down to.
   * A campaign with no field limit is listed only where it was used, or every field would list it. */
  const weekFrom = `${weekStart} 00:00`, weekTo = `${weekEnd} 23:59`;
  const offersFor = (r: { fieldIds: Set<number>; matchIds: Set<number>; offerUses: Map<number, number> }): string[] => {
    if (!offers) return [];
    const listed = offers.filter((o) => r.offerUses.has(o.id) || (offerLiveIn(o, weekFrom, weekTo)
      && ((o.appliesFieldIds ?? []).some((f) => r.fieldIds.has(f)) || (o.matchIds ?? []).some((id) => r.matchIds.has(id)))));
    return listed.sort((a, b) => (r.offerUses.get(b.id) ?? 0) - (r.offerUses.get(a.id) ?? 0) || a.id - b.id)
      .map((o) => offerNoteLine(o, r.offerUses.get(o.id) ?? 0));
  };
  const money: CityMoney[] = [];
  for (const c of cities) {
    const wk = matches.filter((m) => m.city === c.key && inWeek(m.day, weekStart));
    const memberRate = cityPaidRate(c.key);
    type Acc = FieldMoney & { rates: Set<number>; slots: Set<string>; partnerVenues: Set<number>; venueId: number | null; fieldIds: Set<number>; matchIds: Set<number>;
      freeMap: Map<string, FreeCount>; offerUses: Map<number, number> };
    const rows = new Map<string, Acc>();
    const rowOf = (m: M) => {
      const p = placeOf(m);
      const r = rows.get(p) ?? rows.set(p, { place: p, rateLabel: "", launched: null, liveWeeks: null, total: 0, made: 0, cxl: 0, cash: 0, members: 0, memberRate: 0, memberRateFromCity: false, memberValue: 0, revenue: 0, cost: 0, net: 0,
        free: 0, paid: 0, spots: 0, fresh: 0, credits: 0, freeBy: [], offers: [], rates: new Set(), slots: new Set(), partnerVenues: new Set(), venueId: m.fieldId != null ? venueOfField.get(m.fieldId) ?? null : null, fieldIds: new Set(),
        matchIds: new Set(), freeMap: new Map(), offerUses: new Map() }).get(p)!;
      if (m.fieldId != null) r.fieldIds.add(m.fieldId);
      r.matchIds.add(m.id);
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
        const s = spotBy.get(m.id); if (s) { row.free += s.free; row.paid += s.paid; row.spots += m.real; row.fresh += s.fresh; row.credits += s.credits / 100; row.members += s.members;
          for (const f of s.freeBy.values()) { const t = row.freeMap.get(f.label) ?? row.freeMap.set(f.label, { ...f, n: 0 }).get(f.label)!; t.n += f.n; }
          for (const [id, n] of s.offerUses) row.offerUses.set(id, (row.offerUses.get(id) ?? 0) + n); }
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
        const fids = r.venueId != null ? linksByVenue.get(r.venueId) ?? [...r.fieldIds] : [...r.fieldIds];
        const first = fids.length ? await firstPlayed(fids) : null;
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
        cash: r.cash, members: r.members, memberRate: mr.rate, memberRateFromCity: mr.fromCity, memberValue, revenue, cost, net: revenue - cost, free: r.free, paid: r.paid, spots: r.spots, fresh: r.fresh, credits: r.credits,
        freeBy: sortFreeBy([...r.freeMap.values()]), offers: offersFor(r) });
    }
    out.sort((a, b) => a.net - b.net || a.place.localeCompare(b.place));
    const sum = (k: "total" | "made" | "cxl" | "cash" | "members" | "memberValue" | "revenue" | "cost" | "net" | "free" | "paid" | "spots" | "fresh" | "credits") => out.reduce((s, r) => s + r[k], 0);
    const total: FieldMoney = { place: "Total", rateLabel: "", launched: null, liveWeeks: null, total: sum("total"), made: sum("made"), cxl: sum("cxl"), cash: sum("cash"),
      members: sum("members"), memberRate, memberRateFromCity: true, memberValue: sum("memberValue"), revenue: sum("revenue"), cost: sum("cost"), net: sum("net"), free: sum("free"), paid: sum("paid"), spots: sum("spots"), fresh: sum("fresh"), credits: sum("credits"),
      freeBy: mergeFreeBy(out.map((r) => r.freeBy)), offers: [] };
    const dRows = daily.filter((d) => String(d.city) === c.label && String(d.type) === "DPP");
    money.push({ key: c.key, label: c.label, memberRate, rows: out, total,
      financeCharged: dRows.filter((d) => d.source === "Stripe").reduce((s, d) => s + Number(d.net_cents), 0) / 100,
      financeWithFee: dRows.filter((d) => d.source === "Stripe").reduce((s, d) => s + Number(d.gross_cents) + Number(d.reversal_cents), 0) / 100,
      venmo: dRows.filter((d) => d.source !== "Stripe").reduce((s, d) => s + Number(d.net_cents), 0) / 100 });
  }

  /* NET NEGATIVE 3 WEEKS RUNNING (Ryan, 2026-12-14): a field (same city, same short name) whose Money by
   * Field Net rounds below $0 this week and in each of the two weeks before, each week built by this same
   * function without its own history. A field missing from either earlier week's table is not flagged.
   *
   * REVENUE AND NET, 4 WEEKS (Ryan, 2026-12-21): the same earlier builds, one week further back (three
   * instead of two), give each field and each city total its Total revenue and Net for the 4 weeks ending
   * with this one, oldest first, so this week's figure is the table's own. A week the field did not run
   * (no row in that week's table, or a row with nothing played and nothing charged) is null: no bar, not $0. */
  const negNet: string[] = [];
  if (history) {
    const prior = await Promise.all(weeks.slice(0, 3).map((w) => buildLastWeekByCity(sb, w, { history: false, offers, offersError: opts?.offersError ?? null })));
    const netOf = (r: LwReport) => new Map<string, number>(r.money.flatMap((cmo) => cmo.rows.map((row) => [`${cmo.key}|${row.place}`, row.net] as const)));
    const [, n2, n1] = prior.map(netOf);
    const trendOf = (rs: (FieldMoney | undefined)[]): MoneyTrend => {
      const ran = rs.map((r) => (r && (r.made > 0 || r.cxl > 0) ? r : null));
      return { revenue: ran.map((r) => (r ? r.revenue : null)), net: ran.map((r) => (r ? r.net : null)) };
    };
    for (const cmo of money) {
      const cms = [...prior.map((p) => p.money.find((x) => x.key === cmo.key)), cmo];
      cmo.total.trend = trendOf(cms.map((x) => x?.total));
      for (const row of cmo.rows) row.trend = trendOf(cms.map((x) => x?.rows.find((r) => r.place === row.place)));
    }
    for (const cmo of money) for (const row of cmo.rows) {
      const k = `${cmo.key}|${row.place}`;
      const nets = [n2.get(k), n1.get(k), row.net];
      if (nets.every((n) => n != null && Math.round(n) < 0)) {
        watchItems.get(cmo.key)?.push({ place: row.place, issue: "Net negative 3 weeks running" });
        negNet.push(`${cmo.label} ${row.place} (${nets.map((n) => usd(n!)).join(", ")})`);
      }
    }
  }
  for (const c of cities) {
    const lineOfPlace = new Map<string, string[]>();
    for (const it of watchItems.get(c.key) ?? []) { const l = lineOfPlace.get(it.place) ?? lineOfPlace.set(it.place, []).get(it.place)!; if (!l.includes(it.issue)) l.push(it.issue); }
    const lines = [...lineOfPlace].map(([place, issues]) => ({ place, issue: issues.join(", ") }));
    if (lines.length > WATCH_MAX) watchOverflow.push(`${c.label}: ${lines.slice(WATCH_MAX).map((w) => `${w.place} ${w.issue}`).join(" | ")}`);
    c.watch = lines.slice(0, WATCH_MAX);
  }

  /* ── REPORT (the script's console lines) ──────────────────────────────────────────────────────── */
  const wkMatches = matches.filter((m) => inWeek(m.day, weekStart));
  const syncs = wkMatches.map((m) => m.syncedAt).sort();
  const revSync = reviewRows.map((r) => String(r.synced_at ?? "")).sort();
  log.unshift(`Week ${weekStart} to ${weekEnd}.`,
    `Freshness: week's match rows synced ${syncs[0]} to ${syncs[syncs.length - 1]}; reviews latest ${revSync[revSync.length - 1] ?? "none"}`,
    `Bars: weeks ${weeks.join(", ")}`);
  const shown = new Set(cities.map((c) => c.key));
  const dropped = cityKeys.filter((k) => !shown.has(k));
  if (dropped.length) log.push(`Left out (no made or low-player matches): ${dropped.join(", ")}`);
  if (watchOverflow.length) log.push(`Watch items past ${WATCH_MAX}, not shown: ${watchOverflow.join("; ")}`);
  log.push(history ? `Net negative 3 weeks running (two weeks before, the week before, this week): ${negNet.join("; ") || "none"}` : "Net history not built (history off).");
  for (const c of cities) {
    const other = Object.entries(c.otherCancels).map(([k, n]) => `${k} ${n}`).join(", ") || "none";
    log.push(`\n${c.label} [${c.colour}] matches ${c.matches} = made ${c.made} + low ${c.low}; rate ${c.rate == null ? "n/a" : c.rate.toFixed(1) + "%"}; left out: ${other}`);
    log.push(`  stars ${c.stars?.toFixed(2) ?? "none"} (${c.reviewCount} reviews) vs ${c.prevStars?.toFixed(2) ?? "none"}; match/18 ${c.bars.map((b) => b.toFixed(1)).join(" | ")}`);
    log.push(`  cancels: ${c.cancels.map((x) => `${x.place} ${x.n} (${x.when})`).join("; ") || "none"}`);
    log.push(`  reviews: ${c.reviewLines.length ? c.reviewLines.map((x) => `${x.place} ${x.when} ${x.issue}`).join(" | ") : c.reviewNote}`);
    log.push(`  watch: ${c.watch.length ? c.watch.map((w) => `${w.place} ${w.issue}`).join(" | ") : "(row left out)"}`);
  }
  log.push(`\nMONEY BY FIELD. Revenue joins ${piMatch.size} payment intents to ${txns.size} fin_txn rows (${[...typesSeen].map(([k, n]) => `${k} ${n}`).join(", ")}); ${usd(chargedInWeek / 100)} of it was charged inside the week.`);
  log.push(`Cancel one-offs table ${overridesAvailable ? "read" : "NOT PRESENT (0280 not applied)"}; FREE rows with no Finance payment type: ${freeUnclassified}.`);
  log.push(`Free spots nothing explains ("Other"): ${otherSpots.length}.`); for (const x of otherSpots) log.push(`  ${x}`);
  log.push(offers ? `Offers: ${offers.length} campaigns read.` : `Offers NOT READ (${opts?.offersError ?? "this caller did not read them"}): no offer names, no offer lines.`);
  for (const [vid, t] of partnerTerms) log.push(`Partner ${fvById.get(vid)?.raw_venue_name}: ${t.label}. Cost: ${t.math}.`);
  log.push(`Launch date from the first played match (no fin_venues.launch_date): ${launchFallbacks.join(", ") || "none"}`);
  for (const cm of money) {
    const t = cm.total;
    log.push(`\n${cm.label}: total ${t.total}, played ${t.made}, charged cancels ${t.cxl}; cash ${usd(t.cash)} + member value ${usd(t.memberValue)} (${t.members} members; city paid rate $${cm.memberRate.toFixed(2)}) = revenue ${usd(t.revenue)}; cost ${usd(t.cost)}; net ${usd(t.net)}; free ${t.free}, new ${t.fresh}, credits ${usd(t.credits)}`);
    log.push(`  Finance DPP by charge day in the week (fin_txn_daily, Stripe): ${usd(cm.financeCharged)} as Finance shows it, ${usd(cm.financeWithFee)} with the service fee; Venmo DPP ${usd(cm.venmo)}`);
    for (const r of cm.rows) log.push(`  ${r.place} [${r.rateLabel}] launched ${r.launched ?? "?"} (${r.liveWeeks ?? "?"}w) ${r.total}/${r.made}/${r.cxl}cx cash ${usd(r.cash)} mem ${r.members} x $${r.memberRate.toFixed(2)}${r.memberRateFromCity ? " (city)" : ""}=${usd(r.memberValue)} rev ${usd(r.revenue)} cost ${usd(r.cost)} net ${usd(r.net)} free ${r.free} paid ${r.paid} spots ${r.spots}${r.free + r.paid === r.spots ? "" : " FREE+PAID MISMATCH"} new ${r.fresh} cr ${usd(r.credits)}${r.freeBy?.length ? ` [free: ${freeByText(r.freeBy)}]` : ""}${r.offers?.length ? ` {${r.offers.join("; ")}}` : ""}`);
  }
  const cardMade = new Map(cities.map((c) => [c.label, c.made]));
  for (const cm of money) if (cardMade.get(cm.label) !== cm.total.made) log.push(`MISMATCH: ${cm.label} card made ${cardMade.get(cm.label)} vs money ${cm.total.made}`);
  for (const r of wkCancelledRows) { const m = matchById.get(Number(r.api_id)); if (!m) continue; const fc = isCharged(m), card = reasonOf(m) === "players"; if (fc !== card) log.push(`Reason differs on ${m.id} ${placeOf(m)} ${m.day}: Field Costs charged=${fc}, card low-player=${card}`); }

  return { weekStart, weekEnd, range: rangeLabel(weekStart), weeks, cities, money, log, builtAt: new Date().toISOString(),
    offersError: offers ? null : (opts?.offersError ?? "not read") };
}
