// FIELD COSTS OVER A QUARTER OR A YEAR (Ryan, 2026-12-07).
//
// The page follows the Finance period bar and nothing else. A month is the page as it always was;
// a quarter or a year is the SAME per-month rows (financeCosts.buildFieldCostRows) added up per
// venue. Nothing here prices anything: every figure is a sum of month figures the month view shows,
// so a quarter is exactly its three months and Cash Flow's line for those months.
//
// PAYS ON, BY COST MONTH. The dates listed are the payments FOR the period's months, the same rule
// the month view uses, so they add up to the cost beside them. A prepaid venue's payment for the
// period's first month is dated the month before and is listed with that date.

import { buildFieldCostRows, fieldCostMatchLines, type FieldCostRow } from "./financeCosts";
import type { Q2Month } from "./financeStats";
import type { FinancePeriod } from "./financePeriod";
import type { FinanceData } from "./useFinanceData";
import { DAY_LONG, cashDays, cashMonthOffset, monthShort, weekdayOfYmd, type PaySchedule } from "./venuePay";

const MONS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Nov 2026" → { year: 2026, month0: 10 }. */
export function monthKeyParts(month: string): { year: number; month0: number } | null {
  const [m, y] = month.split(" ");
  const month0 = MONS.indexOf(m);
  const year = Number(y);
  return month0 < 0 || !Number.isFinite(year) ? null : { year, month0 };
}

/** The word the column headers carry: "Nov", "Q4", "2026". */
export function periodShortLabel(period: Pick<FinancePeriod, "grain" | "label">): string {
  if (period.grain === "month") return period.label.slice(0, 3);
  if (period.grain === "quarter") return period.label.split(" ")[0] ?? period.label;
  return period.label;
}

export type FieldCostMonthPart = {
  month: Q2Month;
  row: FieldCostRow;
  /** Days of the cost month that carry a charged match, each with its cost. */
  matchDays: { d: number; amount: number }[];
};

export type FieldCostPeriodRow = {
  key: string;
  /** The venue's row for the period's LAST month: its name, city, billing and legs. */
  row: FieldCostRow;
  byMonth: FieldCostMonthPart[];
  matchCount: number;
  amount: number;
  /** How many of the period's months carry an amount set by hand. */
  handSetMonths: number;
};

/** One row per venue for the months given, in the order venues first appear. */
export function buildFieldCostPeriodRows(data: FinanceData, months: readonly Q2Month[]): FieldCostPeriodRow[] {
  const byKey = new Map<string, FieldCostPeriodRow>();
  for (const month of months) {
    for (const row of buildFieldCostRows(data, month)) {
      let p = byKey.get(row.key);
      if (!p) {
        p = { key: row.key, row, byMonth: [], matchCount: 0, amount: 0, handSetMonths: 0 };
        byKey.set(row.key, p);
      }
      p.row = row;
      p.byMonth.push({
        month,
        row,
        matchDays: fieldCostMatchLines(data, row, month).map((it) => ({ d: Number(it.date.slice(8, 10)), amount: it.rate })),
      });
      p.matchCount += row.matchCount;
      p.amount += row.amount;
      if (row.override != null) p.handSetMonths += 1;
    }
  }
  for (const p of byKey.values()) p.amount = Math.round(p.amount * 100) / 100;
  return [...byKey.values()];
}

const money0 = (v: number) => `$${Math.round(v).toLocaleString("en-US")}`;

/** The "Pays on" cell for a quarter or a year. `all` is every payment date, for the hover. */
export function paysOnPeriodText(
  sched: PaySchedule | null,
  parts: readonly FieldCostMonthPart[],
  label: string,
): { b: string; s: string; all: string } {
  if (!sched || sched.mode === "match") {
    const n = parts.reduce((a, p) => a + p.row.matchCount, 0);
    return { b: "Each match date", s: `${n} date${n === 1 ? "" : "s"} in ${label}`, all: "" };
  }
  const off = cashMonthOffset(sched);
  const pays: { y: number; m0: number; d: number; amount: number }[] = [];
  for (const p of parts) {
    const mp = monthKeyParts(p.month);
    // A month that costs nothing has no payment to date.
    if (!mp || Math.abs(p.row.amount) < 0.005) continue;
    const y = mp.month0 - off < 0 ? mp.year - 1 : mp.year;
    const m0 = (mp.month0 - off + 12) % 12;
    for (const x of cashDays(sched, y, m0, p.row.amount, p.matchDays).days) pays.push({ y, m0, d: x.d, amount: x.amount });
  }
  if (sched.mode === "weekly" || sched.mode === "biweekly") {
    return {
      b: `Every ${sched.mode === "biweekly" ? "other " : ""}${DAY_LONG[weekdayOfYmd(sched.anchor)]}`,
      s: `${pays.length} payment${pays.length === 1 ? "" : "s"} in ${label}`,
      all: "",
    };
  }
  if (pays.length === 0) return { b: "No payments", s: `nothing owed in ${label}`, all: "" };
  const years = new Set(pays.map((x) => x.y));
  const name = (x: { y: number; m0: number; d: number }) =>
    `${monthShort(x.m0)} ${x.d}${years.size > 1 ? ` ${x.y}` : ""}`;
  const prepaid = sched.mode === "dates" && sched.prepaid === true ? ", prepaid" : "";
  const all = pays.map((x) => `${name(x)} ${money0(x.amount)}`).join(" · ");
  const count = `${pays.length} payment${pays.length === 1 ? "" : "s"}${prepaid}`;
  // A quarter's dates fit in the cell. A year's do not: it says how many and from when to when, and
  // the full list is on the hover and in the month-by-month table under the row.
  if (pays.length <= 6) return { b: pays.map(name).join(" · "), s: count, all };
  return { b: count, s: `${name(pays[0])} to ${name(pays[pays.length - 1])}`, all };
}
