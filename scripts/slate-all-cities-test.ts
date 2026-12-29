// SLATE REVIEW, ALL CITIES (Ryan, 2026-12-29): the All cities card must equal the city cards added up, for
// every one of the 4 weeks, Revenue and Net, to the dollar as drawn.
//
// RUNTIME, ON THE DRAWN MARKUP. The figures are read back out of the strips' own HTML (the same strings the
// page and the PDF draw), so this compares what a person would add up by hand with what the card shows. No
// source text is read. Every reading has a control: the reader must find 4 figures per block in a strip that
// has them, and a total that is off by $1 must be seen as off.
import assert from "node:assert/strict";
import { allCitiesCardHtml, allCitiesTotal, lwPageHtml, trendStripHtml, type CityMoney, type FieldMoney, type LwCity } from "../src/lib/lastWeekByCityView";

let n = 0, failed = 0;
const t = (name: string, fn: () => void) => {
  try { fn(); n += 1; console.log(`  ok ${name}`); }
  catch (e) { failed += 1; console.log(`  FAIL ${name} — ${(e as Error).message.split("\n")[0]}`); }
};

const WEEKS = ["2026-11-30", "2026-12-07", "2026-12-14", "2026-12-21"];
const fm = (revenue: (number | null)[], net: (number | null)[]): FieldMoney => ({ place: "Total", rateLabel: "", launched: null, liveWeeks: null, total: 0, made: 0, cxl: 0,
  cash: 0, members: 0, memberRate: 0, memberRateFromCity: true, memberValue: 0, revenue: revenue[3] ?? 0, cost: 0, net: net[3] ?? 0, free: 0, paid: 0, spots: 0, fresh: 0, credits: 0,
  trend: { revenue, net } });
const cm = (key: string, revenue: (number | null)[], net: (number | null)[]): CityMoney => ({ key, label: key, memberRate: 0, rows: [], total: fm(revenue, net), financeCharged: 0, financeWithFee: 0, venmo: 0 });
const city = (key: string, matches: number, made: number, low: number): LwCity => ({ key, label: key, made, low, matches, otherCancels: {}, rate: null, colour: "g", stars: 4.5, prevStars: 4.4,
  reviewCount: 1, bars: [1, 1, 1, 1], cancels: [], reviewLines: [], reviewNote: "", watch: [] });

/* Three cities. The cents are chosen so that adding unrounded figures lands $1 off the cards (week 1 revenue:
 * 100.4 x 3 = 301.2, the cards read $100 + $100 + $100). Dallas loses money; El Paso did not run in week 1;
 * every city with money ran week 4. Waco has a card and no money row at all. */
const CITIES = [city("Austin", 54, 39, 15), city("Dallas", 14, 11, 3), city("El Paso", 6, 4, 2), city("Waco", 2, 1, 1)];
const MONEY = [
  cm("Austin", [100.4, 8165.5, 8050.49, 8246.5], [100.4, 3701.5, 3466.2, 3745.5]),
  cm("Dallas", [100.4, 840.5, 723.4, 871.5], [-867.5, -785.4, -902.6, -754.5]),
  cm("El Paso", [null, 300.5, 310.4, 320.5], [null, 20.5, -30.5, 40.5]),
];

/** The 4 figures under a block's bars, read from the drawn strip: dollars, or null where there is no bar. */
const read = (html: string, label: "Revenue" | "Net"): (number | null)[] => {
  const block = html.split(`<div class="trb">`).find((b) => b.includes(`${label} · last 4 weeks`)) ?? "";
  return [...block.matchAll(/<span class="tvl">([^<]*)<\/span>/g)].map((m) => (m[1] === "&nbsp;" ? null : Number(m[1].replace(/[$,]/g, ""))));
};
const big = (html: string, label: "Revenue" | "Net") => {
  const block = html.split(`<div class="trb">`).find((b) => b.includes(`${label} · last 4 weeks`)) ?? "";
  return Number((block.match(/<span class="tbig[^"]*">([^<]*)<\/span>/)?.[1] ?? "x").replace(/[$,]/g, ""));
};
const byKey = new Map(MONEY.map((m) => [m.key, m]));
const strips = CITIES.map((c) => trendStripHtml(byKey.get(c.key), WEEKS));
const card = allCitiesCardHtml(CITIES, MONEY, WEEKS);
/** The city cards added up by hand, from what they show. null: no city has a bar that week. */
const byHand = (label: "Revenue" | "Net") => WEEKS.map((_, i) => {
  const vs = strips.map((s) => read(s, label)[i]).filter((v): v is number => v != null);
  return vs.length ? vs.reduce((a, b) => a + b, 0) : null;
});

t("control: the reader finds 4 figures per block in a city strip, and reads a negative and a missing week", () => {
  assert.deepEqual(read(strips[0], "Revenue"), [100, 8166, 8050, 8247]);
  assert.deepEqual(read(strips[1], "Net"), [-867, -785, -903, -754]);
  assert.deepEqual(read(strips[2], "Revenue"), [null, 301, 310, 321]);
  assert.equal(strips[3], "", "a city with no money row draws no strip");
});
for (const label of ["Revenue", "Net"] as const) {
  t(`All cities ${label} equals the city cards added up, all 4 weeks`, () => {
    const total = read(card, label);
    assert.equal(total.length, 4);
    assert.deepEqual(total, byHand(label));
  });
  t(`All cities ${label}: the big figure is this week's bar`, () => assert.equal(big(card, label), byHand(label)[3]));
}
t("control: a total $1 off the cards is seen as off (unrounded adding would be: week 1 revenue 301 against $200)", () => {
  assert.deepEqual(byHand("Revenue")[0], 200);
  const raw = Math.round(MONEY.reduce((s, m) => s + (m.total.trend!.revenue[0] ?? 0), 0));
  assert.equal(raw, 201);
  assert.notDeepEqual([raw, ...byHand("Revenue").slice(1)], read(card, "Revenue"));
});
t("a week no city ran has no bar and no figure", () => {
  const empty = [cm("Austin", [null, 5, 6, 7], [null, 1, 2, 3]), cm("Dallas", [null, 5, 6, 7], [null, 1, 2, 3])];
  const html = allCitiesCardHtml(CITIES.slice(0, 2), empty, WEEKS);
  assert.deepEqual(read(html, "Revenue"), [null, 10, 12, 14]);
  assert.deepEqual(read(html, "Net"), [null, 2, 4, 6]);
});
t("the pills are the city pills added up, with no rating pill and no dot", () => {
  const a = allCitiesTotal(CITIES, MONEY);
  assert.deepEqual([a.matches, a.made, a.low], [76, 55, 21]);
  assert.match(card, /<h2>All cities<\/h2>/);
  assert.match(card, /<span class="pill">76 matches<\/span><span class="pill ok">55 made<\/span><span class="pill bad">21 cancelled<\/span>/);
  assert.ok(!card.includes("pill rv") && !card.includes(`class="dot"`));
});
t("only the cities given are added (a city filter, a city manager's one city)", () => {
  const one = allCitiesCardHtml([CITIES[1]], MONEY, WEEKS);
  assert.deepEqual(read(one, "Revenue"), read(strips[1], "Revenue"));
  assert.match(one, /14 matches/);
});
t("the PDF carries the card once, before the first city, only when asked", () => {
  const r = { range: "Dec 21 to 27", cities: CITIES, money: MONEY };
  const withIt = lwPageHtml(r, { notes: {}, onePerPage: true, trendWeeks: WEEKS, allCities: true });
  const without = lwPageHtml(r, { notes: {}, onePerPage: true, trendWeeks: WEEKS });
  assert.equal(withIt.split(`<section class="card all"`).length - 1, 1);
  assert.ok(withIt.indexOf(`<section class="card all"`) < withIt.indexOf(`<section class="card g"`));
  assert.deepEqual(read(withIt.slice(0, withIt.indexOf(`<section class="card g"`)), "Net"), byHand("Net"));
  assert.ok(without.includes(`<section class="card g"`), "control: the page without it did draw its cities");
  assert.equal(without.split(`<section class="card all"`).length - 1, 0);
});
t("the script's own file is untouched: no card and no All cities CSS without the Clubhouse's options", () => {
  const plain = lwPageHtml({ range: "Dec 21 to 27", cities: CITIES, money: MONEY });
  assert.ok(plain.includes(`<section class="card g"`), "control: the plain file drew its cities");
  assert.ok(!plain.includes("All cities") && !plain.includes(".card.all"));
});

console.log(`\n${n} passed, ${failed} failed`);
if (failed > 0 || n === 0) process.exit(1);
