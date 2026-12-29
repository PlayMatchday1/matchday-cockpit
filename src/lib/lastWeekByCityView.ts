// LAST WEEK BY CITY: the shapes and the markup (Ryan, 2026-12-09; in the Clubhouse 2026-12-14).
//
// PURE: no imports, so the page, the route, the PDF and scripts/last-week-by-city.mts all draw from the
// same strings. The numbers come from lastWeekByCity.ts (server only). The markup and CSS are the Nov 22
// page's, as the script wrote them, unchanged; the Notes row and its print block are the Dec 6 notes page's.

export type Colour = "g" | "y" | "r" | "w";
export type LwCity = {
  key: string; label: string; made: number; low: number; matches: number; otherCancels: Record<string, number>;
  rate: number | null; colour: Colour; stars: number | null; prevStars: number | null; reviewCount: number;
  bars: number[]; cancels: { place: string; n: number; when: string; slots: { when: string; n: number; of: number }[] }[]; reviewLines: { place: string; when: string; issue: string }[]; reviewNote: string; watch: { place: string; issue: string }[];
};
export type FieldMoney = { place: string; rateLabel: string; launched: string | null; liveWeeks: number | null; total: number; made: number; cxl: number;
  cash: number; members: number; memberRate: number; memberRateFromCity: boolean; memberValue: number; revenue: number; cost: number; net: number; free: number; paid: number; spots: number; fresh: number; credits: number;
  /** Free split by why (slateFree.classifySpot), biggest first; the counts sum to free. Absent on a report cached before 2026-12-17. */
  freeBy?: FreeCount[];
  /** The field's offers that week, one Notes line each ("Offer: Starting 11 December, 30 players, 4 used this week"). */
  offers?: string[];
  /** Total revenue and Net for the 4 weeks ending with this one (2026-12-21). Absent on an earlier week's own build and on old caches. */
  trend?: MoneyTrend };
/** One figure per week of LwReport.weeks, oldest first; the last is this week's, the table's own. null: the
 *  field did not run that week (no bar, not $0). */
export type MoneyTrend = { revenue: (number | null)[]; net: (number | null)[] };
/** Why a Free spot cost nothing (slateFree.ts decides). */
export type FreeKind = "offer" | "firstMatch" | "promo" | "staff" | "other";
/** One reason a Free spot cost nothing, and how many. label carries the offer name or promo code. */
export type FreeCount = { kind: FreeKind; label: string; n: number };
const KIND_ORDER: FreeKind[] = ["offer", "firstMatch", "promo", "staff", "other"];
/** Biggest first, then by kind, then by label: a stable order for the hover and the PDF line. */
export const sortFreeBy = (xs: FreeCount[]): FreeCount[] =>
  [...xs].sort((a, b) => b.n - a.n || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.label.localeCompare(b.label));
/** The city total's split: the rows' splits added up by label. */
export function mergeFreeBy(lists: (FreeCount[] | undefined)[]): FreeCount[] {
  const m = new Map<string, FreeCount>();
  for (const l of lists) for (const f of l ?? []) { const t = m.get(f.label) ?? m.set(f.label, { ...f, n: 0 }).get(f.label)!; t.n += f.n; }
  return sortFreeBy([...m.values()]);
}
/** "Offer Starting 11 December 4, First match 1, Staff 2": the hover text and the PDF's small line. */
export const freeByText = (xs: FreeCount[] | undefined): string => (xs ?? []).map((f) => `${f.label} ${f.n}`).join(", ");
export type CityMoney = { key: string; label: string; memberRate: number; rows: FieldMoney[]; total: FieldMoney; financeCharged: number; financeWithFee: number; venmo: number };
export type LwReport = {
  weekStart: string; weekEnd: string; range: string; weeks: string[];
  cities: LwCity[]; money: CityMoney[];
  /** The script's console report, line for line (freshness, partner math, mismatches). Not drawn on the page. */
  log: string[];
  /** Why the Offers campaigns could not be read for this build (no offer names, no offer lines), or null. Absent on old caches. */
  offersError?: string | null;
  builtAt: string;
};
export type LwNote = { city: string; weekStart: string; body: string; updatedBy: string; updatedAt: string };

/** Max Watch items on a card (Ryan, 2026-12-14: 3; the script showed 2 until then). */
export const WATCH_MAX = 3;

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const addDaysYmd = (ymd: string, n: number) => { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
export const dowOfYmd = (ymd: string) => new Date(`${ymd}T12:00:00Z`).getUTCDay();
export const rangeLabel = (weekStart: string) => {
  const weekEnd = addDaysYmd(weekStart, 6);
  return weekStart.slice(5, 7) === weekEnd.slice(5, 7)
    ? `${MON[Number(weekStart.slice(5, 7)) - 1]} ${Number(weekStart.slice(8, 10))} to ${Number(weekEnd.slice(8, 10))}`
    : `${MON[Number(weekStart.slice(5, 7)) - 1]} ${Number(weekStart.slice(8, 10))} to ${MON[Number(weekEnd.slice(5, 7)) - 1]} ${Number(weekEnd.slice(8, 10))}`;
};
/** The last full Monday to Sunday week before the given Chicago day: the Monday a week before this week's. */
export const lastFullWeekStart = (todayYmd: string) => {
  const dow = dowOfYmd(todayYmd);
  return addDaysYmd(todayYmd, -((dow + 6) % 7) - 7);
};

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const usd = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(Math.round(n)).toLocaleString("en-US")}`;
const fmtLaunch = (ymd: string | null) => (ymd ? `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}/${ymd.slice(2, 4)}` : "");

/** How the Free cell shows its split (2026-12-17): "hover" (the page: a title on the number), "line" (the PDF,
 *  which has no hover: a small line under it), or nothing (the script's file, unchanged). */
export type FreeDetail = "hover" | "line" | undefined;
const freeCell = (r: FieldMoney, d: FreeDetail) => {
  const t = freeByText(r.freeBy);
  if (!t || !d) return `<td>${r.free}</td>`;
  return d === "hover" ? `<td class="fr" title="${esc(`Free: ${t}`)}">${r.free}</td>` : `<td class="fr">${r.free}<div class="fb">${esc(t)}</div></td>`;
};

/** The field's offer lines for the Notes row: the field in bold, then "Offer: ..." (as Watch draws a field). */
export const offerLines = (cm: CityMoney | undefined): { place: string; line: string }[] =>
  (cm?.rows ?? []).flatMap((r) => (r.offers ?? []).map((line) => ({ place: r.place, line })));
export const offerLinesHtml = (lines: { place: string; line: string }[]) =>
  lines.length ? `<ul class="nl ol">${lines.map((x) => `<li><b>${esc(x.place)}</b> ${esc(x.line)}</li>`).join("")}</ul>` : "";

/* ── REVENUE AND NET, 4 WEEKS (Ryan, 2026-12-21) ─────────────────────────────────────────────────
 * The strip under a city's head and the two columns at the end of Money by Field. Only the Clubhouse page
 * and its PDF draw them (they pass `trends`); the script's file is unchanged. This week's bar is dark,
 * earlier weeks light; a negative Net hangs below the zero line in red; a null week has no bar. */
const lastTwo = (xs: (number | null)[]) => [xs[xs.length - 1] ?? null, xs[xs.length - 2] ?? null] as const;
/** Revenue against last week, in percent of last week: "▲ 2%". Nothing when either week is missing or last week took nothing. */
const revChange = (xs: (number | null)[], tail = "") => {
  const [now, prev] = lastTwo(xs);
  if (now == null || prev == null || Math.round(prev) <= 0) return "";
  const pct = Math.round(((now - prev) / prev) * 100);
  return pct > 0 ? `<span class="tch up">▲ ${pct}%${tail}</span>` : pct < 0 ? `<span class="tch down">▼ ${-pct}%${tail}</span>` : `<span class="tch">0%${tail}</span>`;
};
/** Net against last week, in dollars as the table rounds them: "▲ $279". */
const netChange = (xs: (number | null)[], tail = "") => {
  const [now, prev] = lastTwo(xs);
  if (now == null || prev == null) return "";
  const d = Math.round(now) - Math.round(prev);
  return d > 0 ? `<span class="tch up">▲ ${usd(d)}${tail}</span>` : d < 0 ? `<span class="tch down">▼ ${usd(-d)}${tail}</span>` : `<span class="tch">$0${tail}</span>`;
};
/** Where each bar sits in its plot, in percent of the plot's height, with zero placed for the 4 values together. */
const barGeom = (xs: (number | null)[]) => {
  const nums = xs.filter((v): v is number => v != null);
  const max = Math.max(0, ...nums), min = Math.min(0, ...nums), range = max - min || 1;
  const pct = (n: number) => Math.round(n * 1000) / 10;
  return { zero: pct(max / range), hasNeg: min < 0,
    of: (v: number) => { const h = Math.max(pct(Math.abs(v) / range), 3); return { top: v >= 0 ? Math.max(0, pct(max / range) - h) : pct(max / range), h, neg: Math.round(v) < 0 }; } };
};
const trendBlock = (label: string, xs: (number | null)[], weeks: string[], change: string, zeroLine: boolean) => {
  const g = barGeom(xs), now = xs[xs.length - 1];
  const cols = xs.map((v, i) => {
    const b = v == null ? null : g.of(v);
    const w = weeks[i] ?? "";
    return `<div class="tc${i === xs.length - 1 ? " last" : ""}"><div class="tp">${b ? `<div class="tf${b.neg ? " neg" : ""}" style="top:${b.top}%;height:${b.h}%"></div>` : ""}${zeroLine ? `<div class="tz" style="top:${g.zero}%"></div>` : ""}</div>`
      + `<span class="tvl">${v == null ? "&nbsp;" : usd(v)}</span><span class="tdt">${w ? `${MON[Number(w.slice(5, 7)) - 1]} ${Number(w.slice(8, 10))}` : ""}</span></div>`;
  }).join("");
  return `<div class="trb"><div class="th"><div class="tk">${label} · last 4 weeks</div><div class="tnow"><span class="tbig${now != null && Math.round(now) < 0 ? " neg" : ""}">${now == null ? "" : usd(now)}</span>${change}</div></div><div class="tcs">${cols}</div></div>`;
};
/** The city strip: Revenue and Net, last 4 weeks, side by side. Empty when the report carries no trend. */
export const trendStripHtml = (cm: CityMoney | undefined, weeks: string[]) => trendStripOf(cm?.total.trend, weeks);
const trendStripOf = (t: MoneyTrend | undefined, weeks: string[]) => {
  if (!t) return "";
  return `<div class="trs">${trendBlock("Revenue", t.revenue, weeks, revChange(t.revenue, " vs last week"), false)}${trendBlock("Net", t.net, weeks, netChange(t.net, " vs last week"), true)}</div>`;
};
/* ── ALL CITIES (Ryan, 2026-12-29) ───────────────────────────────────────────────────────────────
 * One card above the first city: "All cities", the matches / made / cancelled pills, and the same Revenue
 * and Net strip, each week the sum of the city strips under it. No dot, no rating, no Last 4 weeks bars.
 *
 * THE SUM IS OF THE FIGURES THE CITY STRIPS SHOW: each city's week is rounded to the dollar first (as usd()
 * draws it) and then added, so the card equals the city cards added up by hand, to the dollar, every week.
 * Adding the unrounded figures can land $1 off what the cards read. A city with no bar that week adds
 * nothing; a week no city ran has no bar. scripts/slate-all-cities-test.ts holds this, on the drawn markup. */
export type AllCities = { matches: number; made: number; low: number; trend: MoneyTrend | null };
export function allCitiesTotal(cities: Pick<LwCity, "key" | "matches" | "made" | "low">[], money: CityMoney[]): AllCities {
  const by = new Map(money.map((m) => [m.key, m]));
  const trends = cities.map((c) => by.get(c.key)?.total.trend).filter((t): t is MoneyTrend => !!t);
  const add = (lists: (number | null)[][]) => {
    const len = Math.max(0, ...lists.map((l) => l.length));
    return Array.from({ length: len }, (_, i) => {
      const vs = lists.map((l) => l[i]).filter((v): v is number => v != null);
      return vs.length ? vs.reduce((s, v) => s + Math.round(v), 0) : null;
    });
  };
  const sum = (k: "matches" | "made" | "low") => cities.reduce((s, c) => s + c[k], 0);
  return { matches: sum("matches"), made: sum("made"), low: sum("low"),
    trend: trends.length ? { revenue: add(trends.map((t) => t.revenue)), net: add(trends.map((t) => t.net)) } : null };
}
/** The All cities card. Empty with fewer than one city, or when the report carries no trend (an old cache). */
export const allCitiesCardHtml = (cities: Pick<LwCity, "key" | "matches" | "made" | "low">[], money: CityMoney[], weeks: string[]) => {
  const a = allCitiesTotal(cities, money);
  if (!cities.length || !a.trend) return "";
  return `<section class="card all" data-city="all"><div class="top"><div class="ah"><h2>All cities</h2>
<div class="stats"><span class="pill">${a.matches} matches</span><span class="pill ok">${a.made} made</span><span class="pill bad">${a.low} cancelled</span></div></div></div>
${trendStripOf(a.trend, weeks)}</section>
`;
};

/** One table cell: 4 small bars and the change against last week. */
const trendCell = (xs: (number | null)[] | undefined, change: string, zeroLine: boolean) => {
  if (!xs) return `<td class="tr4"></td>`;
  const g = barGeom(xs);
  const bars = xs.map((v, i) => { if (v == null) return ""; const b = g.of(v); return `<i class="${i === xs.length - 1 ? "last" : ""}${b.neg ? " neg" : ""}" style="left:${i * 10}px;top:${b.top}%;height:${b.h}%"></i>`; }).join("");
  return `<td class="tr4"><span class="mb">${bars}${zeroLine && g.hasNeg ? `<u style="top:${g.zero}%"></u>` : ""}</span>${change}</td>`;
};
export const lwTrendCss = (s = "") => `${s}.trs{display:flex;gap:32px;padding:10px 0;border-top:1px solid #f0ece2}
${s}.trb{flex:1;min-width:0}
${s}.tk{text-transform:uppercase;letter-spacing:.05em;font-size:11px;font-weight:700;color:#6b7a75}
${s}.tnow{display:flex;align-items:baseline;gap:10px;margin:2px 0 6px;min-height:28px}
${s}.tbig{font-size:23px;font-weight:700;color:#003326;font-variant-numeric:tabular-nums} ${s}.tbig.neg{color:#d93a25}
${s}.tch{font-size:12px;font-weight:600;color:#6b7a75} ${s}.tch.up{color:#0f9d58} ${s}.tch.down{color:#d93a25}
${s}.tcs{display:flex;gap:10px}
${s}.tc{flex:1;max-width:96px;display:flex;flex-direction:column;align-items:center;font-size:11px;color:#4a5a55}
${s}.tp{position:relative;width:100%;height:46px}
${s}.tf{position:absolute;left:0;right:0;background:#d9e7e0;border-radius:3px} ${s}.tc.last .tf{background:#003326}
${s}.tf.neg{background:#f6c4bb} ${s}.tc.last .tf.neg{background:#d93a25}
${s}.tz{position:absolute;left:-5px;right:-5px;height:1px;background:#9aa6a1}
${s}.tvl{margin-top:3px;font-variant-numeric:tabular-nums} ${s}.tc.last .tvl{font-weight:700;color:#15241f} ${s}.tdt{font-size:10.5px;color:#9aa6a1}
${s}.money td.tr4{line-height:1.1}
${s}.mb{display:block;position:relative;width:38px;height:18px;margin:1px 0 1px auto}
${s}.mb i{position:absolute;width:8px;background:#d9e7e0;border-radius:1.5px} ${s}.mb i.last{background:#003326}
${s}.mb i.neg{background:#f6c4bb} ${s}.mb i.last.neg{background:#d93a25}
${s}.mb u{position:absolute;left:-2px;right:-2px;height:1px;background:#9aa6a1}
${s}.money td.tr4 .tch{font-size:10px}
${s}.card.all{border-top-color:#003326} ${s}.ah{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px} ${s}.ah h2{margin:0}
${s}.card.all .trs{padding-bottom:0}
@media (max-width:560px){${s}.trs{flex-direction:column;gap:12px}}
@media print{${s}.trs{padding:5px 0;gap:24px} ${s}.trb{display:flex;align-items:flex-end;gap:16px} ${s}.th{flex:0 0 auto} ${s}.tcs{flex:1}
${s}.tp{height:24px} ${s}.tbig{font-size:18px} ${s}.tnow{display:block;margin:0;min-height:0} ${s}.tnow .tch{display:block;font-size:11px}
${s}.tc{font-size:10px} ${s}.tvl{margin-top:2px} ${s}.tdt{font-size:9.5px} ${s}.money td.tr4 .tch{font-size:8.5px}}`;

/** The city's Money by Field table, for the bottom of its card. Scrolls sideways inside the card. `trends`
 *  (the page and its PDF) adds the two 4-week columns at the end. */
export const moneyTableHtml = (cm: CityMoney, freeDetail?: FreeDetail, trends = false) => {
  const tr = (r: FieldMoney, total = false) => `<tr${total ? ` class="tot"` : ""}><td class="f">${total ? "Total" : `<b>${esc(r.place)}</b> <span class="t">${esc(r.rateLabel)}</span>`}</td>`
    + `<td class="d">${total ? "" : r.launched ? fmtLaunch(r.launched) : "Not launched"}</td><td>${r.liveWeeks ?? ""}</td><td>${r.total}</td><td>${r.made}</td><td>${r.cxl}</td><td>${usd(r.cash)}</td><td>${r.members}</td><td>${usd(r.memberValue)}</td><td>${usd(r.revenue)}</td>`
    + `<td>${usd(r.cost)}</td><td class="nt${Math.round(r.net) < 0 ? " neg" : Math.round(r.net) > 0 ? " pos" : ""}">${usd(r.net)}</td>${freeCell(r, freeDetail)}<td>${r.paid}</td><td>${r.fresh}</td><td>${usd(r.credits)}</td>`
    + `${trends ? trendCell(r.trend?.revenue, r.trend ? revChange(r.trend.revenue) : "", false) + trendCell(r.trend?.net, r.trend ? netChange(r.trend.net) : "", true) : ""}</tr>`;
  return `<div class="money"><div class="k">Money by Field</div><div class="tw"><table>
<thead><tr><th class="f">Field</th><th class="d">Launched</th><th>Live<br>(w)</th><th>Total</th><th>Played</th><th>Cancelled<br>(charged)</th><th>Cash</th><th>Members</th><th>Member<br>value</th><th>Total<br>revenue</th><th>Field<br>cost</th><th>Net</th><th>Free</th><th>Paid</th><th>New</th><th>Credits</th>${trends ? `<th>Revenue<br>· 4 wk</th><th>Net<br>· 4 wk</th>` : ""}</tr></thead>
<tbody>${cm.rows.map((r) => tr(r)).join("")}${tr(cm.total, true)}</tbody></table></div></div>`;
};

const arrow = (now: number | null, before: number | null) => (now == null || before == null || now === before ? "" : now > before ? ` <span class="up">▲</span>` : ` <span class="down">▼</span>`);

/** The card's head: name, dot, pills, the Last 4 weeks bars. */
export const cardTopHtml = (c: LwCity) => {
  const max = Math.max(...c.bars, 0);
  const bars = c.bars.map((v, i) => `<div class="b${i === 3 ? " last" : ""}"><div class="fill" style="height:${max > 0 ? Math.max(2, Math.round((v / max) * 100)) : 2}%"></div><span>${v.toFixed(1)}</span></div>`).join("");
  // ★ 4.67 ▲ +0.25: the change is between the two averages as shown (two decimals); just the stars when
  // the week before had no reviews.
  const now2 = c.stars == null ? null : Math.round(c.stars * 100), prev2 = c.prevStars == null ? null : Math.round(c.prevStars * 100);
  const delta = now2 == null || prev2 == null ? "" : now2 > prev2 ? ` <span class="up">▲ +${((now2 - prev2) / 100).toFixed(2)}</span>`
    : now2 < prev2 ? ` <span class="down">▼ -${((prev2 - now2) / 100).toFixed(2)}</span>` : " 0.00";
  const rv = c.stars == null ? "" : `<span class="pill rv">★ ${c.stars.toFixed(2)}${delta}</span>`;
  return `<div class="top"><div><h2><span class="dot"></span>${esc(c.label)}</h2>
<div class="stats"><span class="pill">${c.matches} matches</span><span class="pill ok">${c.made} made</span><span class="pill bad">${c.low} cancelled</span>${rv}</div></div>
<div class="trend"><div class="tl">Last 4 weeks${arrow(c.bars[3], c.bars[2])}</div><div class="bars">${bars}</div></div></div>
`;
};

/** Watch, Cancels, Player Reviews. */
export const cardRowsHtml = (c: LwCity) => [
  c.watch.length ? `<div class="row"><div class="k">Watch</div><div class="v"><ul>${c.watch.map((x) => `<li><b>${esc(x.place)}</b> ${esc(x.issue)}</li>`).join("")}</ul></div></div>` : "",
  `<div class="row"><div class="k">Cancels</div><div class="v">${c.cancels.length ? `<ul>${c.cancels.map((x) => `<li><b>${esc(x.place)}</b> <span class="n">${x.n}</span> <span class="t">${x.slots.map((s) => `${esc(s.when)} <span class="h${s.n >= 3 ? " hot" : ""}">(${s.n} of ${s.of})</span>`).join(", ")}</span></li>`).join("")}</ul>` : "None"}</div></div>`,
  `<div class="row"><div class="k">Player Reviews</div><div class="v">${c.reviewLines.length ? `<ul>${c.reviewLines.map((x) => `<li><b>${esc(x.place)}</b> <span class="t">${esc(x.when)}</span> ${esc(x.issue)}</li>`).join("")}</ul>` : esc(c.reviewNote)}</div></div>`,
].join("");

/** The Notes row (lines as a bullet list since 2026-12-14). The field's offer lines (2026-12-17) come first,
 *  then the note. Empty when there is neither. */
export const noteRowHtml = (body: string | null | undefined, offers: { place: string; line: string }[] = []) =>
  (body && body.trim()) || offers.length
    ? `<div class="row note"><div class="k">Notes</div><div class="v">${offerLinesHtml(offers)}${body && body.trim() ? noteBodyHtml(body) : ""}</div></div>` : "";

/** A note's text as markup (Ryan, 2026-12-14). One line with no leading "-" is plain text. Several lines,
 *  or any line starting with "-", is a tight bullet list: one item per non-empty line, the "-" dropped. */
export function noteBodyHtml(body: string): string {
  const lines = body.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length <= 1 && !/^[-•]/.test(lines[0] ?? "")) return esc(lines[0] ?? "");
  return `<ul class="nl">${lines.map((l) => `<li>${esc(l.replace(/^[-•]\s*/, ""))}</li>`).join("")}</ul>`;
}

export const cardHtml = (c: LwCity, cm: CityMoney | undefined, note?: string | null, withOffers = false, freeDetail?: FreeDetail, trendWeeks?: string[]) => `<section class="card ${c.colour}">
${cardTopHtml(c)}${trendWeeks ? trendStripHtml(cm, trendWeeks) : ""}${noteRowHtml(note, withOffers ? offerLines(cm) : [])}${cardRowsHtml(c)}${cm ? moneyTableHtml(cm, freeDetail, !!trendWeeks) : ""}</section>`;

/** The page CSS. `s` scopes every rule under a wrapper (".lwbc ") for the Clubhouse page; "" is the
 *  standalone file, byte for byte the script's. */
export const lwCss = (s = "") => `${s ? s.trim() : "body"}{margin:0;background:#f4eee1;font-family:-apple-system,"Helvetica Neue",Helvetica,Arial,sans-serif;color:#15241f}
${s}.wrap{max-width:780px;margin:0 auto;padding:28px 18px 40px}
${s}header{background:#003326;color:#f4eee1;border-radius:16px;padding:20px 22px;margin-bottom:16px}
${s}header h1{margin:0;font-size:24px} ${s}header p{margin:6px 0 0;opacity:.8;font-size:14px}
${s}.card{background:#fff;border-radius:16px;padding:18px 20px;margin-bottom:14px;box-shadow:0 1px 3px rgba(0,0,0,.06);border-top:6px solid #ccc}
${s}.card.g{border-color:#2CDB87} ${s}.card.y{border-color:#f2c200} ${s}.card.r{border-color:#FF6955} ${s}.card.w{border-color:#b9c2bf}
${s}.top{display:flex;justify-content:space-between;gap:16px;align-items:flex-start;margin-bottom:10px}
${s}h2{margin:0 0 8px;font-size:20px;color:#003326;display:flex;align-items:center;gap:8px}
${s}.dot{width:12px;height:12px;border-radius:50%;background:#ccc}
${s}.g .dot{background:#2CDB87} ${s}.y .dot{background:#f2c200} ${s}.r .dot{background:#FF6955} ${s}.w .dot{background:#b9c2bf}
${s}.stats{display:flex;flex-wrap:wrap;gap:6px}
${s}.pill{background:#f1efe8;border-radius:999px;padding:3px 10px;font-size:13px;font-weight:600}
${s}.pill.ok{background:#e1f8ec;color:#0b7a45} ${s}.pill.bad{background:#ffe6e1;color:#b8321f} ${s}.pill.rv{background:#eef3ff;color:#1d4fb8}
${s}.trend{text-align:right;min-width:170px} ${s}.tl{font-size:12px;color:#6b7a75;font-weight:600;margin-bottom:4px}
${s}.bars{display:flex;gap:6px;align-items:flex-end;height:54px;justify-content:flex-end}
${s}.b{width:34px;height:100%;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;position:relative}
${s}.b .fill{width:100%;background:#d9e7e0;border-radius:5px 5px 2px 2px} ${s}.b.last .fill{background:#003326}
${s}.b span{font-size:11px;color:#4a5a55;margin-top:3px} ${s}.b.last span{font-weight:700;color:#15241f}
${s}.row{display:flex;gap:12px;padding:8px 0;border-top:1px solid #f0ece2;font-size:15px;line-height:1.45}
${s}.k{width:118px;flex:0 0 118px;font-weight:700;color:#003326;font-size:13px;padding-top:2px}
${s}.v ul{margin:0;padding:0;list-style:none} ${s}.v li{margin:2px 0}
${s}.n{display:inline-block;background:#ffe6e1;color:#b8321f;border-radius:6px;font-size:12px;font-weight:700;padding:0 6px;margin:0 4px}
${s}.t{color:#4a5a55}
${s}.h{color:#9aa6a1;font-size:.92em} ${s}.h.hot{color:#d93a25;font-weight:700}
${s}.up{color:#0f9d58} ${s}.down{color:#d93a25}
${s}.money{border-top:1px solid #f0ece2;padding-top:8px;margin-top:2px} ${s}.money .k{width:auto;margin-bottom:4px}
${s}.tw{overflow-x:auto;-webkit-overflow-scrolling:touch}
${s}.money table{border-collapse:collapse;font-size:12px;min-width:100%}
${s}.money th{font-size:10.5px;line-height:1.2;color:#6b7a75;font-weight:600;text-align:right;padding:3px 4px;border-bottom:1px solid #f0ece2;vertical-align:bottom}
${s}.money td{text-align:right;padding:3px 4px;white-space:nowrap;border-top:1px solid #f0ece2;font-variant-numeric:tabular-nums}
${s}.money th.f,${s}.money td.f,${s}.money th.d,${s}.money td.d{text-align:left} ${s}.money td.f .t{display:block;font-size:10.5px;line-height:1.1}
${s}.money tr.tot td{font-weight:700;border-top:2px solid #003326}
${s}.money td.nt{font-weight:700} ${s}.money td.neg{color:#d93a25} ${s}.money td.pos{color:#0b7a45}
@media (max-width:560px){${s}.top{flex-direction:column} ${s}.trend{text-align:left} ${s}.bars{justify-content:flex-start} ${s}.k{width:90px;flex-basis:90px}}
@media print{
@page{size:Letter landscape;margin:0.3in}
html,body{-webkit-print-color-adjust:exact;print-color-adjust:exact}
${s}.wrap{max-width:none;padding:0}
${s}header{margin-bottom:10px;padding:14px 18px}
${s}.card{break-inside:avoid;page-break-inside:avoid;box-shadow:none;margin-bottom:10px;padding:12px 16px}
${s}.row{padding:5px 0;font-size:13px}
${s}.tw{overflow:visible}
${s}.money table{width:100%;font-size:10px}
${s}.money th{font-size:9px;padding:2px 3px} ${s}.money td{padding:2px 3px} ${s}.money td.f .t{font-size:9px}
}`;

/** The Notes row's look and the notes page's print rules. Since 2026-12-14 (Ryan) a note reads like the
 *  Watch and Cancels rows: regular weight, same size, normal text colour; lines become a tight bullet list. */
export const lwNotesCss = (s = "") => `${s}.row.note .v{font-weight:400}
${s}.row.note .v ul.ol{list-style:none;padding-left:0;margin:0 0 2px} ${s}.money td.fr .fb{font-size:8px;color:#6b7a75;line-height:1.15;white-space:normal;max-width:120px;margin-left:auto}
${s}.money td.fr[title]{text-decoration:underline dotted #9aa6a1;text-underline-offset:2px;cursor:help}
${s}.row.note .v ul.nl{list-style:disc;padding-left:18px;margin:0} ${s}.row.note .v ul.nl li{margin:0}
@media print{@page{size:Letter landscape;margin:0.35in}
body{background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
${s}.wrap{max-width:none;padding:0}
${s}.card{break-inside:avoid;page-break-inside:avoid;box-shadow:none;border:1px solid #e6e0d2;border-top-width:6px}
${s}.tw{overflow:visible}${s}.money table{width:100%;font-size:11px}${s}.foot{display:none}}`;

/** The standalone page: exactly the script's file when `notes` is absent. With `notes` (the Clubhouse's
 *  PDF) the Notes rows and the notes page's print block are added, and each city starts a new page. */
export function lwPageHtml(r: Pick<LwReport, "range" | "cities" | "money">, opts?: { notes?: Record<string, string>; onePerPage?: boolean; title?: string; docTitle?: string;
  /** The report's 4 weeks (LwReport.weeks): draws the 4-week strip and columns (the Clubhouse's PDF). */ trendWeeks?: string[];
  /** The All cities card first (needs trendWeeks). It shares the first page with the first city when both fit. */ allCities?: boolean }) {
  /* THE NAME (Ryan, 2026-12-14): the Clubhouse page and its PDF are "Slate Review" and pass it; the
   * script's file keeps "Last Week by City", so it stays byte for byte what it was. */
  const title = opts?.title ?? "Last Week by City";
  const moneyByKey = new Map(r.money.map((m) => [m.key, m]));
  const extra = opts?.notes || opts?.onePerPage || opts?.trendWeeks
    ? `<style>${lwNotesCss()}${opts?.trendWeeks ? `\n${lwTrendCss()}` : ""}${opts?.onePerPage ? `\n@media print{.card{break-after:page;page-break-after:always}.card:last-child,.card.all{break-after:auto;page-break-after:auto}}` : ""}</style>\n`
    : "";
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(opts?.docTitle ?? title)}</title>
<style>
${lwCss()}
</style>${extra ? "\n" + extra.trimEnd() : ""}</head><body><div class="wrap">
<header><h1>${esc(title)}</h1><p>${r.range} · Cancels are low players only. Weather and facility cancels are left out.</p></header>
${opts?.allCities && opts.trendWeeks ? allCitiesCardHtml(r.cities, r.money, opts.trendWeeks) : ""}${r.cities.map((c) => cardHtml(c, moneyByKey.get(c.key), opts?.notes?.[c.key], !!opts?.notes, opts?.notes ? "line" : undefined, opts?.trendWeeks)).join("")}
</div></body></html>
`;
}
