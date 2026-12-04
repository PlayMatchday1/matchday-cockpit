// REVIEWS 2.0 (Ryan, 2026-12-03; Figma "Clubhouse · Reviews 2.0", Pulse 22396:45, Managers 22398:51).
// Pure: rows in, the whole page out. No fetching, no React, no Date built from a match time. The
// route (src/app/api/reviews/pulse/route.ts) loads the rows and hands them here, so every figure is
// computed on the server and the browser only ever receives the answer.
//
// THE SAME DEFINITIONS AS THE PAGE THIS REPLACES (reviewsDerive.ts), imported, not restated:
//   REVIEW      a mdapi_reviews row with a star rating, a parseable start and a city, not written by a
//               fake player (reviewsData.isRealReview, applied by the route before this module).
//   MATCH       its field and kickoff minute (matchKeyOf). Reviews carry no match id.
//   MANAGER     managerKey(first|last); an empty key is "no manager on the match".
//   UNDER 3.5   a match averaging under ATTN_MAX_AVG with ATTN_MIN_REVIEWS (3) or more reviews.
//   RANKED      MIN_RANK_REVIEWS (10) or more reviews in the period.
//   COMMENT     isCommentRow: written text, or a 1 star with no words.
//   REPLY DUE   needsReply (3 stars or less) and no mark in review_replies (either kind closes it).
//
// DATES ARE WALL CLOCK STRINGS. `at` is start_date's first 16 characters, the match's local time;
// `day` is its first 10. Periods are compared as YYYY-MM-DD strings, so no timezone can move a match
// across a boundary. "Today" is the business date in America/Chicago, supplied by the caller.

export const RANK_MIN = 10;          // = reviewsDerive.MIN_RANK_REVIEWS
export const UNDER_AVG = 3.5;        // = reviewsDerive.ATTN_MAX_AVG
export const UNDER_MIN_REVIEWS = 3;  // = reviewsDerive.ATTN_MIN_REVIEWS
export const THIN_REVIEWS = 3;       // a field or manager under this is greyed and left out of Needs a look
export const LOOK_DROP = 0.3;        // Needs a look: down this much or more vs the previous period
export const PILL_GREEN = 4.6;       // avg pill: green at or above
export const PILL_AMBER = 4.3;       // amber at or above, red under
export const MOVER_MIN_REVIEWS = 10; // a city must have this many reviews in BOTH periods to be "the mover"

export type PRow = {
  id: number;
  city: string;            // canonical (canonCity)
  field: string;
  mgrKey: string;          // "" = no manager on the match
  mgrName: string | null;
  stars: number;
  at: string;              // "YYYY-MM-DDTHH:MM" wall clock
  comment: string | null;
  tags: string[];
  first: string | null;
  last: string | null;
};

// ── Tags ─────────────────────────────────────────────────────────────────────────────────────────
/* THE PRAISE TAGS, by name. Read from production 2026-12-03: 20 distinct tags since 2025-06-01, and
 * these 8 average 4.03 to 4.99 stars; the other 12 average 1.12 to 3.08. Anything NOT on this list is
 * an issue, so a tag the app adds later shows up as an issue rather than vanishing. reviewTags'
 * classifyTag is substring based and calls UNFRIENDLY MANAGER positive (it contains FRIENDLY), which
 * is why it is not used here. */
export const PRAISE_TAGS = new Set([
  "QUALITY FIELD", "COMPETITIVE MATCH", "GREAT ATMOSPHERE", "GREAT MATCH MANAGER", "GOOD EQUIPMENT",
  "ON-TIME START AND FINISH", "GOOD ATMOSPHERE", "GOOD MATCH MANAGER",
]);
export const isIssueTag = (t: string) => !PRAISE_TAGS.has(t.trim().toUpperCase());
/* LATE / NO-SHOW. The app has a "MANAGER WAS LATE" tag and NO no-show tag (all 20 tags, 2026-12-03).
 * A no-show tag, if one is ever added, is caught by the second pattern. */
export const isLateTag = (t: string) => (/\bLATE\b/i.test(t) && /MANAGER/i.test(t)) || /NO.?SHOW/i.test(t);
export const tagLabel = (t: string) => {
  const s = t.trim().toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
};

// ── Dates (YYYY-MM-DD strings, UTC arithmetic on the calendar date only) ─────────────────────────
const MO = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const cal = (s: string) => new Date(`${s.slice(0, 10)}T00:00:00Z`);
const ymd = (d: Date) => d.toISOString().slice(0, 10);
export const addDays = (s: string, n: number) => { const d = cal(s); d.setUTCDate(d.getUTCDate() + n); return ymd(d); };
export const mondayOf = (s: string) => addDays(s, -((cal(s).getUTCDay() + 6) % 7));
export const monthStart = (s: string) => `${s.slice(0, 7)}-01`;
export const addMonths = (s: string, n: number) => { const d = cal(monthStart(s)); d.setUTCMonth(d.getUTCMonth() + n); return ymd(d); };
export const monthEnd = (s: string) => addDays(addMonths(s, 1), -1);
const dayDiff = (a: string, b: string) => Math.round((cal(b).getTime() - cal(a).getTime()) / 86_400_000);
const md = (s: string) => `${MO[+s.slice(5, 7) - 1]} ${+s.slice(8, 10)}`;
const dow = (s: string) => DOW[cal(s).getUTCDay()];
/** "Nov 23 to 29", "Nov 30 to Dec 6" */
export function rangeLabel(a: string, b: string): string {
  return a.slice(0, 7) === b.slice(0, 7) ? `${md(a)} to ${+b.slice(8, 10)}` : `${md(a)} to ${md(b)}`;
}
export function clock(at: string): string {
  const h = +at.slice(11, 13), m = at.slice(14, 16);
  return `${h % 12 || 12}:${m} ${h < 12 ? "AM" : "PM"}`;
}
/** "Wed Dec 3, 7:30 PM" */
export const whenLabel = (at: string) => `${dow(at)} ${md(at)}, ${clock(at)}`;

// ── Periods ──────────────────────────────────────────────────────────────────────────────────────
export const PRESETS = ["this-week", "last-week", "this-month", "last-month", "last-90"] as const;
export type Preset = (typeof PRESETS)[number];
export type Period = {
  key: string;            // a preset, or "w2026-11-16" (a week), or "m2026-10" (a month)
  name: string;           // "This week", "Week of Nov 16", "October 2026"
  from: string; to: string;
  through: string | null; // the period has not ended: the last day with data so far
  prevFrom: string; prevTo: string;
  prevName: string;       // "last week", "November", "Nov 23 to 29"
  label: string;          // "Nov 30 to Dec 6 (through Thu) · compared with Nov 23 to 29"
  unit: "week" | "month" | "days";
};

const PERIOD_RX = /^(this-week|last-week|this-month|last-month|last-90|w\d{4}-\d{2}-\d{2}|m\d{4}-\d{2})$/;
export const isPeriodKey = (k: string | null | undefined): k is string => !!k && PERIOD_RX.test(k);

export function resolvePeriod(keyIn: string | null | undefined, today: string): Period {
  const key = isPeriodKey(keyIn) ? keyIn : "this-week";
  let from: string, to: string, unit: Period["unit"], name: string;
  if (key === "this-week") { from = mondayOf(today); to = addDays(from, 6); unit = "week"; name = "This week"; }
  else if (key === "last-week") { from = addDays(mondayOf(today), -7); to = addDays(from, 6); unit = "week"; name = "Last week"; }
  else if (key === "this-month") { from = monthStart(today); to = monthEnd(today); unit = "month"; name = "This month"; }
  else if (key === "last-month") { from = addMonths(today, -1); to = monthEnd(from); unit = "month"; name = "Last month"; }
  else if (key === "last-90") { from = addDays(today, -89); to = today; unit = "days"; name = "Last 90 days"; }
  else if (key[0] === "w") { from = mondayOf(key.slice(1)); to = addDays(from, 6); unit = "week"; name = `Week of ${md(from)}`; }
  else { from = `${key.slice(1)}-01`; to = monthEnd(from); unit = "month"; name = `${MONTH[+from.slice(5, 7) - 1]} ${from.slice(0, 4)}`; }

  let prevFrom: string, prevTo: string, prevName: string;
  if (unit === "week") { prevFrom = addDays(from, -7); prevTo = addDays(from, -1); prevName = rangeLabel(prevFrom, prevTo); }
  else if (unit === "month") { prevFrom = addMonths(from, -1); prevTo = monthEnd(prevFrom); prevName = MONTH[+prevFrom.slice(5, 7) - 1]; }
  else { const len = dayDiff(from, to) + 1; prevTo = addDays(from, -1); prevFrom = addDays(prevTo, -(len - 1)); prevName = `the ${len} days before`; }

  const through = today >= from && today < to ? today : null;
  const span = unit === "month" && !through
    ? `${MONTH[+from.slice(5, 7) - 1]} ${from.slice(0, 4)}`
    : unit === "month" ? `${MONTH[+from.slice(5, 7) - 1]} 1 to ${+today.slice(8, 10)}`
    : `${rangeLabel(from, to)}${through ? ` (through ${dow(through)})` : ""}`;
  const label = `${span} · compared with ${unit === "days" ? rangeLabel(prevFrom, prevTo) : prevName}`;
  return { key, name, from, to, through, prevFrom, prevTo, prevName, label, unit };
}

/** The 8 Mondays ending with the week that holds the period's last day with data. */
export function trendWeeks(p: Period, today: string): string[] {
  const end = mondayOf(p.to < today ? p.to : today);
  return Array.from({ length: 8 }, (_, i) => addDays(end, -7 * (7 - i)));
}
/** The 6 month starts ending with the period's month. */
export function trendMonths(p: Period, today: string): string[] {
  const end = monthStart(p.to < today ? p.to : today);
  return Array.from({ length: 6 }, (_, i) => addMonths(end, -(5 - i)));
}
/** The earliest day the page needs: the comparison period, the 8-week trend, and the 6 months when asked. */
export function loadFrom(p: Period, today: string, months: boolean): string {
  const c = [p.prevFrom, trendWeeks(p, today)[0]];
  if (months) c.push(trendMonths(p, today)[0]);
  return c.sort()[0];
}

// ── Aggregates ───────────────────────────────────────────────────────────────────────────────────
export const matchKey = (r: PRow) => `${r.field}@@${r.at}`;
const day = (r: PRow) => r.at.slice(0, 10);
const inRange = (r: PRow, a: string, b: string) => { const d = day(r); return d >= a && d <= b; };
const avgOf = (rs: PRow[]) => (rs.length ? rs.reduce((s, r) => s + r.stars, 0) / rs.length : null);
const r2 = (n: number | null) => (n == null ? null : Math.round(n * 100) / 100);
const delta = (a: number | null, b: number | null) => (a == null || b == null ? null : r2(r2(a)! - r2(b)!));

export type MatchAgg = { key: string; field: string; city: string; at: string; when: string; manager: string | null; avg: number; reviews: number };
export function matchAggs(rs: PRow[]): MatchAgg[] {
  const by = new Map<string, PRow[]>();
  for (const r of rs) { const k = matchKey(r); const l = by.get(k); if (l) l.push(r); else by.set(k, [r]); }
  return [...by].map(([key, l]) => ({
    key, field: l[0].field, city: l[0].city, at: l[0].at, when: whenLabel(l[0].at), manager: l[0].mgrName,
    avg: avgOf(l)!, reviews: l.length,
  }));
}
const isUnder = (m: MatchAgg) => m.reviews >= UNDER_MIN_REVIEWS && m.avg < UNDER_AVG;

export type TagCount = { tag: string; label: string; count: number; issue: boolean };
export function tagCounts(rs: PRow[], onlyIssues = false): TagCount[] {
  const c = new Map<string, number>();
  for (const r of rs) for (const t of r.tags) { if (onlyIssues && !isIssueTag(t)) continue; c.set(t, (c.get(t) ?? 0) + 1); }
  return [...c].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag, count]) => ({ tag, label: tagLabel(tag), count, issue: isIssueTag(tag) }));
}

export type Stat = {
  avg: number | null; prevAvg: number | null; change: number | null;
  reviews: number; matches: number; under: number;
  trend: (number | null)[];          // the 8 trend weeks' averages, null for a week with none
  topIssue: string | null;           // most-tagged issue in the period
  thin: boolean;                     // under THIN_REVIEWS reviews: greyed
};
function stat(cur: PRow[], prev: PRow[], trendRows: PRow[], weeks: string[]): Stat {
  const ms = matchAggs(cur);
  const issue = tagCounts(cur, true)[0];
  return {
    avg: r2(avgOf(cur)), prevAvg: r2(avgOf(prev)), change: delta(avgOf(cur), avgOf(prev)),
    reviews: cur.length, matches: ms.length, under: ms.filter(isUnder).length,
    trend: weeks.map((w) => r2(avgOf(trendRows.filter((r) => inRange(r, w, addDays(w, 6)))))),
    topIssue: issue ? issue.label : null,
    thin: cur.length < THIN_REVIEWS,
  };
}

export type Scope = { city: string | null; field: string | null };
const inScope = (r: PRow, s: Scope) => (!s.city || r.city === s.city) && (!s.field || r.field === s.field);
const firstLast = (f: string | null, l: string | null, fallback: string) => {
  const a = (f ?? "").trim(), b = (l ?? "").trim();
  return a ? (b ? `${a} ${b[0]!.toUpperCase()}.` : a) : b ? `${b[0]!.toUpperCase()}.` : fallback;
};
/** "Alejandro C." from "Alejandro Castillo"; the full name stays on the managers table. */
const mgrShort = (name: string | null) => {
  if (!name) return null;
  const [a, ...rest] = name.trim().split(/\s+/);
  return rest.length ? `${a} ${rest[rest.length - 1][0]!.toUpperCase()}.` : a;
};

export type Ctx = {
  rows: PRow[];                 // everything loaded, already scoped to the caller and cleaned
  universe: string[];           // the cities "All cities" means (Warsaw and non-MatchDay cities left out)
  period: Period;
  today: string;
  months: boolean;              // heatmap in months
  resolved: Set<number>;        // review ids with a mark in review_replies
};

// ── Comments ─────────────────────────────────────────────────────────────────────────────────────
export type CommentTab = "needs" | "all" | "low" | "praise";
export const isComment = (r: PRow) => !!(r.comment && r.comment.trim()) || r.stars === 1;   // = isCommentRow
export const owesReply = (r: PRow) => r.stars <= 3;                                           // = needsReply
export type CommentOut = { id: number; stars: number; text: string | null; player: string; field: string; city: string; when: string; manager: string | null; owed: boolean; tags: string[] };
const commentOut = (r: PRow, resolved: Set<number>): CommentOut => ({
  id: r.id, stars: r.stars, text: r.comment && r.comment.trim() ? r.comment.trim() : null,
  player: firstLast(r.first, r.last, "Player"), field: r.field, city: r.city, when: whenLabel(r.at),
  manager: mgrShort(r.mgrName), owed: owesReply(r) && !resolved.has(r.id), tags: r.tags,
});
export function commentsOf(rs: PRow[], resolved: Set<number>, tab: CommentTab, limit: number) {
  const all = rs.filter(isComment).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : b.id - a.id));
  const pick = {
    needs: all.filter((r) => owesReply(r) && !resolved.has(r.id)),
    all,
    low: all.filter((r) => r.stars <= 2),
    praise: all.filter((r) => r.stars === 5),
  };
  return {
    counts: { needs: pick.needs.length, all: all.length, low: pick.low.length, praise: pick.praise.length },
    tab, total: pick[tab].length,
    items: pick[tab].slice(0, limit).map((r) => commentOut(r, resolved)),
  };
}

// ── PULSE ────────────────────────────────────────────────────────────────────────────────────────
export type PlaceRow = Stat & { name: string; city: string };
export type HeatRow = { name: string; city: string; field: string | null; cells: { avg: number | null; reviews: number }[] };

export function pulse(c: Ctx, scope: Scope, ctab: CommentTab, climit: number) {
  const { period: p } = c;
  const weeks = trendWeeks(p, c.today);
  const uni = new Set(c.universe);
  const base = c.rows.filter((r) => uni.has(r.city));
  const cur = base.filter((r) => inRange(r, p.from, p.to));
  const prev = base.filter((r) => inRange(r, p.prevFrom, p.prevTo));
  const trendR = base.filter((r) => inRange(r, weeks[0], addDays(weeks[7], 6)));
  const sc = cur.filter((r) => inScope(r, scope)), sp = prev.filter((r) => inScope(r, scope));

  // KPIs
  const ms = matchAggs(sc);
  const under = ms.filter(isUnder);
  const underAt = new Map<string, number>();
  for (const m of under) underAt.set(m.field, (underAt.get(m.field) ?? 0) + 1);
  const pct = (rs: PRow[], f: (r: PRow) => boolean) => (rs.length ? rs.filter(f).length / rs.length : null);
  const hi = pct(sc, (r) => r.stars >= 4), hiPrev = pct(sp, (r) => r.stars >= 4);
  const lo = pct(sc, (r) => r.stars <= 2), loPrev = pct(sp, (r) => r.stars <= 2);
  const comments = commentsOf(sc, c.resolved, ctab, climit);
  const kpis = {
    avg: r2(avgOf(sc)), prevAvg: r2(avgOf(sp)), change: delta(avgOf(sc), avgOf(sp)),
    reviews: sc.length, matches: ms.length, perMatch: ms.length ? Math.round((sc.length / ms.length) * 10) / 10 : null,
    hiPct: hi, hiChangePts: hi == null || hiPrev == null ? null : Math.round(hi * 100) - Math.round(hiPrev * 100),
    loPct: lo, loCount: sc.filter((r) => r.stars <= 2).length, loChangePts: lo == null || loPrev == null ? null : Math.round(lo * 100) - Math.round(loPrev * 100),
    under: under.length,
    underNote: [...underAt].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([f, n]) => `${n} at ${f}`).join(", "),
    comments: comments.counts.all, needReply: comments.counts.needs,
  };

  // By city and its fields: always every city in the universe, whatever the scope (the mock keeps
  // the table whole and opens the chosen city inline).
  const cities: (PlaceRow & { fields: PlaceRow[] })[] = c.universe.map((city) => {
    const cc = cur.filter((r) => r.city === city), cp = prev.filter((r) => r.city === city), ct = trendR.filter((r) => r.city === city);
    const fieldNames = [...new Set(cc.map((r) => r.field))].sort();
    const fields = fieldNames.map((f) => ({
      name: f, city,
      ...stat(cc.filter((r) => r.field === f), cp.filter((r) => r.field === f), ct.filter((r) => r.field === f), weeks),
    })).sort((a, b) => (a.thin === b.thin ? (b.avg ?? 0) - (a.avg ?? 0) : a.thin ? 1 : -1));
    return { name: city, city, ...stat(cc, cp, ct, weeks), fields };
  }).sort((a, b) => a.name.localeCompare(b.name));

  // Heatmap: cities, or the chosen city's fields.
  const months = c.months;
  const cols = months ? trendMonths(p, c.today) : weeks;
  const colEnd = (s: string) => (months ? monthEnd(s) : addDays(s, 6));
  const heatSrc = base.filter((r) => inRange(r, cols[0], colEnd(cols[cols.length - 1])));
  const heatRowsFor = (rs: PRow[]) => cols.map((s) => {
    const x = rs.filter((r) => inRange(r, s, colEnd(s)));
    return { avg: r2(avgOf(x)), reviews: x.length };
  });
  const heatRows: HeatRow[] = scope.city
    ? [...new Set(heatSrc.filter((r) => r.city === scope.city).map((r) => r.field))].sort()
      .map((f) => ({ name: f, city: scope.city!, field: f, cells: heatRowsFor(heatSrc.filter((r) => r.city === scope.city && r.field === f)) }))
    : c.universe.map((city) => ({ name: city, city, field: null, cells: heatRowsFor(heatSrc.filter((r) => r.city === city)) }));
  const heat = {
    unit: months ? "month" as const : "week" as const,
    cols: cols.map((s) => ({
      key: months ? `m${s.slice(0, 7)}` : `w${s}`,
      label: months ? MO[+s.slice(5, 7) - 1] : md(s),
      partial: c.today >= s && c.today < colEnd(s),
    })),
    rows: heatRows,
  };

  // Needs a look: fields in scope with 3+ reviews, under 3.5 or down 0.3+, worst first.
  const lookCities = scope.city ? cities.filter((x) => x.city === scope.city) : cities;
  const look = lookCities.flatMap((x) => x.fields)
    .filter((f) => !f.thin && f.avg != null && (f.avg < UNDER_AVG || (f.change != null && f.change <= -LOOK_DROP)))
    .filter((f) => !scope.field || f.name === scope.field)
    .sort((a, b) => a.avg! - b.avg!)
    .map((f) => ({ field: f.name, city: f.city, avg: f.avg!, change: f.change, why: fieldWhy(cur.filter((r) => r.city === f.city && r.field === f.name), f, p) }));

  return {
    kpis, cities, heat, look,
    issues: tagCounts(sc, true).slice(0, 4),
    comments,
    sentence: pulseSentence(c, scope, kpis, cities, cur, prev),
  };
}

/** Why a field is where it is: its matches under 3.5 (and how many had no manager listed), the issue
 *  players tagged most, and failing both, how far it fell. Parts, so the subtitle and the sentence can
 *  phrase them differently. */
type Why = { under: string | null; issue: string | null; down: string | null };
function whyParts(rs: PRow[], f: Pick<Stat, "change" | "prevAvg">, p: Period): Why {
  const ms = matchAggs(rs).filter(isUnder).sort((a, b) => a.at.localeCompare(b.at));
  let under: string | null = null;
  if (ms.length) {
    const noMgr = ms.filter((m) => !m.manager).length;
    const days = [...new Set(ms.map((m) => md(m.at)))];
    const when = days.length <= 2 ? `on ${days.join(" and ")}` : `between ${days[0]} and ${days[days.length - 1]}`;
    const n = ms.length === 1 ? "1 match" : ms.length === 2 ? "two matches" : `${ms.length} matches`;
    const mgr = !noMgr ? "" : noMgr === ms.length ? (ms.length === 1 ? " with no manager listed" : ", none with a manager listed") : `, ${noMgr} with no manager listed`;
    under = `${n} under ${UNDER_AVG} ${when}${mgr}`;
  }
  const t = tagCounts(rs, true)[0];
  const issue = t && t.count >= 2 ? `"${t.label}" tagged ${t.count} times` : null;
  const down = f.change != null && f.change < 0 && f.prevAvg != null
    ? `down ${Math.abs(f.change).toFixed(2)} from ${f.prevAvg.toFixed(2)} (${p.unit === "days" ? "the period before" : p.prevName})` : null;
  return { under, issue, down };
}
function fieldWhy(rs: PRow[], f: Pick<Stat, "change" | "prevAvg">, p: Period): string {
  const w = whyParts(rs, f, p);
  const bits = [w.under, w.issue].filter(Boolean) as string[];
  return (bits.length ? bits : w.down ? [w.down] : []).join("; ");
}

const fmtChange = (d: number) => `${d < 0 ? "▼" : d > 0 ? "▲" : "±"}${Math.abs(d).toFixed(2)}`;
const andList = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/* THE PULSE LINE, from rules only. Four parts, each left out when the data does not support it:
 *   1. the scope's average and its change on the previous period;
 *   2. the mover: at All cities, the city (10+ reviews in both periods) whose average moved most,
 *      then its field (3+ reviews in both) that moved most the same way, and why (matches under
 *      3.5, no manager listed, the most-tagged issue); in a city, the field that moved most; a move
 *      under 0.05 is not news and is left out;
 *   3. the strongest: the top two cities (10+ reviews), or in a city its top two fields (3+);
 *   4. the comments still owed a reply. */
function pulseSentence(c: Ctx, scope: Scope, k: { avg: number | null; change: number | null; needReply: number }, cities: (PlaceRow & { fields: PlaceRow[] })[], cur: PRow[], prev: PRow[]): string {
  const p = c.period;
  const where = scope.field ?? scope.city ?? "";
  const out: string[] = [];
  const at = where ? ` ${scope.field ? "at" : "in"} ${where}` : "";
  const lower = p.name.charAt(0).toLowerCase() + p.name.slice(1);
  if (k.avg == null) out.push(`No reviews${at} for ${lower} yet.`);
  else out.push(`${p.name}${at} ${k.avg.toFixed(2)} ★${k.change != null ? ` (${fmtChange(k.change)})` : ""}.`);

  const moved = (x: Stat, min: number) => x.change != null && x.reviews >= min && (x.prevAvg != null) && Math.abs(x.change) >= 0.05;
  const fieldMover = (fs: PlaceRow[], dir: number) => fs
    .filter((f) => moved(f, THIN_REVIEWS) && Math.sign(f.change!) === dir)
    .sort((a, b) => Math.abs(b.change!) * b.reviews - Math.abs(a.change!) * a.reviews)[0];
  const fieldBit = (f: PlaceRow) => {
    const w = whyParts(cur.filter((r) => r.city === f.city && r.field === f.name), f, p);
    const after = f.change! < 0 && w.under ? ` after ${w.under}` : "";
    const tag = f.change! < 0 && w.issue ? `, ${w.issue}` : "";
    return `${f.name} ${f.change! < 0 ? "dropped" : "rose"} to ${f.avg!.toFixed(2)}${after}${tag}`;
  };
  if (!scope.city && k.avg != null) {
    /* THE MOVER IS WEIGHTED BY ITS REVIEWS, in the direction the whole scope moved: a city of 40
     * reviews up 0.38 does not explain an average that fell, a city of 69 down 0.29 does. When the
     * scope is level (or has nothing to compare with), the largest weighted move either way. */
    const dirAll = k.change ? Math.sign(k.change) : 0;
    const cm = cities.filter((x) => moved(x, MOVER_MIN_REVIEWS) && prev.filter((r) => r.city === x.city).length >= MOVER_MIN_REVIEWS)
      .filter((x) => !dirAll || Math.sign(x.change!) === dirAll)
      .sort((a, b) => Math.abs(b.change!) * b.reviews - Math.abs(a.change!) * a.reviews)[0];
    if (cm) {
      const dir = Math.sign(cm.change!);
      const with_ = k.change != null && Math.sign(k.change) === dir;
      const head = dir < 0 ? (with_ ? `${cm.name} is pulling it down` : `${cm.name} fell ${Math.abs(cm.change!).toFixed(2)}`)
        : (with_ ? `${cm.name} is lifting it` : `${cm.name} rose ${Math.abs(cm.change!).toFixed(2)}`);
      const f = fieldMover(cm.fields, dir);
      out.push(`${head}${f ? `: ${fieldBit(f)}` : ""}.`);
    }
    const best = cities.filter((x) => x.avg != null && x.reviews >= MOVER_MIN_REVIEWS).sort((a, b) => b.avg! - a.avg!).slice(0, 2);
    if (best.length) out.push(`${andList(best.map((b) => b.name))} ${best.length > 1 ? "are" : "is"} the strongest.`);
  } else if (scope.city && !scope.field && k.avg != null) {
    const fs = cities.find((x) => x.city === scope.city)?.fields ?? [];
    const f = fs.filter((x) => moved(x, THIN_REVIEWS)).sort((a, b) => Math.abs(b.change!) - Math.abs(a.change!))[0];
    if (f) out.push(`${fieldBit(f)}.`);
    const best = fs.filter((x) => !x.thin && x.avg != null).sort((a, b) => b.avg! - a.avg!).slice(0, 2);
    if (best.length > 1) out.push(`${andList(best.map((b) => b.name))} are the strongest.`);
  } else if (scope.field && k.avg != null) {
    const why = fieldWhy(cur.filter((r) => r.city === scope.city && r.field === scope.field), { change: null, prevAvg: null }, p);
    if (why) out.push(`${why.charAt(0).toUpperCase()}${why.slice(1)}.`);
  }
  out.push(k.needReply ? `${k.needReply} ${k.needReply === 1 ? "comment still needs" : "comments still need"} a reply.` : "No comments are waiting on a reply.");
  return out.join(" ");
}

// ── MANAGERS ─────────────────────────────────────────────────────────────────────────────────────
export type MgrRow = Stat & { key: string; name: string; city: string; ranked: boolean; topTag: TagCount | null };

export function managers(c: Ctx, scope: Scope) {
  const { period: p } = c;
  const weeks = trendWeeks(p, c.today);
  const uni = new Set(c.universe);
  const base = c.rows.filter((r) => uni.has(r.city) && inScope(r, scope));
  const cur = base.filter((r) => inRange(r, p.from, p.to));
  const prev = base.filter((r) => inRange(r, p.prevFrom, p.prevTo));
  const trendR = base.filter((r) => inRange(r, weeks[0], addDays(weeks[7], 6)));
  const keys = [...new Set(cur.map((r) => r.mgrKey).filter(Boolean))];
  const rows: MgrRow[] = keys.map((key) => {
    const mine = cur.filter((r) => r.mgrKey === key);
    const cities = new Map<string, number>();
    for (const r of mine) cities.set(r.city, (cities.get(r.city) ?? 0) + 1);
    const st = stat(mine, prev.filter((r) => r.mgrKey === key), trendR.filter((r) => r.mgrKey === key), weeks);
    return {
      key, name: mine[0].mgrName ?? key, city: [...cities].sort((a, b) => b[1] - a[1])[0][0],
      ranked: mine.length >= RANK_MIN, topTag: tagCounts(mine)[0] ?? null, ...st,
    };
  });
  const ranked = rows.filter((m) => m.ranked).sort((a, b) => b.avg! - a.avg! || b.reviews - a.reviews);
  const unranked = rows.filter((m) => !m.ranked).sort((a, b) => b.reviews - a.reviews || b.avg! - a.avg!);
  const withMgr = cur.filter((r) => r.mgrKey), withMgrPrev = prev.filter((r) => r.mgrKey);
  const late = cur.filter((r) => r.tags.some(isLateTag));
  const lateCount = cur.reduce((s, r) => s + r.tags.filter(isLateTag).length, 0);
  const lateCities = new Map<string, number>();
  for (const r of late) lateCities.set(r.city, (lateCities.get(r.city) ?? 0) + r.tags.filter(isLateTag).length);
  const topLate = [...lateCities].sort((a, b) => b[1] - a[1])[0];
  // NEEDS A TALK: the lowest ranked manager in the red band (under PILL_AMBER), if there is one.
  const talk = [...ranked].reverse().find((m) => m.avg! < PILL_AMBER) ?? null;
  const none = cur.filter((r) => !r.mgrKey);
  return {
    kpis: {
      rated: rows.length, ranked: ranked.length,
      avg: r2(avgOf(withMgr)), prevAvg: r2(avgOf(withMgrPrev)), change: delta(avgOf(withMgr), avgOf(withMgrPrev)),
      best: ranked[0] ? { key: ranked[0].key, name: ranked[0].name, city: ranked[0].city, avg: ranked[0].avg!, reviews: ranked[0].reviews } : null,
      talk: talk ? { key: talk.key, name: talk.name, avg: talk.avg!, why: mgrTalkWhy(cur.filter((r) => r.mgrKey === talk.key)) } : null,
      late: lateCount, lateNote: topLate ? `${topLate[1]} in ${topLate[0]}` : "",
    },
    ranked, unranked,
    unattributed: none.length ? { reviews: none.length, matches: matchAggs(none).length, avg: r2(avgOf(none))! } : null,
  };
}

function mgrTalkWhy(rs: PRow[]): string {
  const under = matchAggs(rs).filter(isUnder);
  const issue = tagCounts(rs, true)[0];
  const bits: string[] = [];
  if (under.length) bits.push(`${under.length} ${under.length === 1 ? "match" : "matches"} under ${UNDER_AVG}`);
  if (issue) bits.push(`"${issue.label}" ${issue.count}`);
  return bits.join(" · ");
}

export function managerDetail(c: Ctx, scope: Scope, key: string) {
  const { period: p } = c;
  const uni = new Set(c.universe);
  const base = c.rows.filter((r) => uni.has(r.city) && inScope(r, scope) && r.mgrKey === key);
  const cur = base.filter((r) => inRange(r, p.from, p.to));
  const prev = base.filter((r) => inRange(r, p.prevFrom, p.prevTo));
  if (!cur.length) return null;
  const ms = matchAggs(cur).sort((a, b) => b.at.localeCompare(a.at));
  const fields = new Map<string, number>();
  for (const m of ms) fields.set(m.field, (fields.get(m.field) ?? 0) + 1);
  const avg = r2(avgOf(cur))!, prevAvg = r2(avgOf(prev)), change = delta(avgOf(cur), avgOf(prev));
  const prevWord = p.unit === "days" ? "the period before" : p.prevName;
  // WHY: the change, then the matches under 3.5 and what was tagged on them.
  let why = "";
  if (change != null && prevAvg != null) {
    why = `${change < 0 ? "Down" : change > 0 ? "Up" : "Level"}${change ? ` ${Math.abs(change).toFixed(2)}` : ""} from ${prevWord} (${prevAvg.toFixed(2)}).`;
  } else why = `No reviews ${prevWord === "the period before" ? "in the period before" : `in ${prevWord}`} to compare with.`;
  const under = ms.filter(isUnder);
  if (under.length) {
    const ur = cur.filter((r) => under.some((m) => m.key === matchKey(r)));
    const issue = tagCounts(ur, true)[0];
    const players = issue ? new Set(ur.filter((r) => r.tags.includes(issue.tag)).map((r) => r.id)).size : 0;
    why += ` ${under.length === 1 ? `The ${under[0].when.split(",")[0]} match` : under.length === 2 ? "Both" : `${under.length}`} ${under.length === 1 ? "averaged" : "matches averaged"} under ${UNDER_AVG}${issue ? `, tagged "${issue.label}" by ${players} ${players === 1 ? "player" : "players"}` : ""}.`;
  }
  return {
    key, name: cur[0].mgrName ?? key, city: cur[0].city,
    mainField: [...fields].sort((a, b) => b[1] - a[1])[0][0],
    avg, prevAvg, change, why, reviews: cur.length,
    lastDay: ms[0].at.slice(0, 10),
    matches: ms.map((m) => ({ key: m.key, when: m.when, field: m.field, reviews: m.reviews, avg: r2(m.avg)! })),
    tags: tagCounts(cur),
    comments: cur.filter(isComment).sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 40).map((r) => commentOut(r, c.resolved)),
  };
}

export function pillTone(avg: number | null): "green" | "amber" | "red" | "none" {
  if (avg == null) return "none";
  return avg >= PILL_GREEN ? "green" : avg >= PILL_AMBER ? "amber" : "red";
}

/** The fields each city had reviews at in the period, for the scope breadcrumb. */
export function fieldsByCity(c: Ctx): Record<string, string[]> {
  const out: Record<string, Set<string>> = {};
  const uni = new Set(c.universe);
  for (const r of c.rows) {
    if (!uni.has(r.city) || !inRange(r, c.period.from, c.period.to)) continue;
    (out[r.city] ??= new Set()).add(r.field);
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [...v].sort()]));
}
