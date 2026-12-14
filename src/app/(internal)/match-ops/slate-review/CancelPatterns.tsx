"use client";

// CANCEL PATTERNS, moved here unchanged from the old Slate Review view (2026-12-14) when the page became
// Last Week by City. It sits at the very bottom of that page, collapsed, and mounts (and reads) only when
// opened. Same reads as before: useMatchWindowData(12, city) and getCancelHeatmap over the last 4
// completed weeks.

import { useMemo } from "react";
import { usePhone } from "@/lib/usePhone";
import CancelRanking, { type RankTone } from "@/components/CancelRanking";
import { useMatchWindowData } from "@/lib/useMatchData";
import { getCancelHeatmap, type SlotRow } from "@/lib/cityStats";
import { fieldCodeMap } from "@/lib/slateFieldCodes";
import { fmtWk, wkKeyToDate } from "@/lib/notes";
import { timeMinutes, type Day } from "@/lib/slateCapture";

const C = { forestDeep: "#072a20", muted: "#626f68", colBg: "#f9fbfa", colLine: "#e0e8e3" };
// Cancel Patterns chronic scale, four distinct, eyedropped colours for
// n-of-4-weeks cancelled. Contrast (text on bg): 1=13.7:1, 2=7.4:1, 3=8.5:1,
// 4=5.2:1, all well above 4.5:1. Change any hex and recompute.
//
// DELIBERATELY NON-MONOTONIC IN LIGHTNESS: 3-of-4 (#8b2c17) is darker than
// 4-of-4 (#d62015). This is approved and safe ONLY because the exact n/4 count
// is printed on every chip, so colour reinforces the count and is never the sole
// encoding. Do not "correct" this into a sequential light→dark ramp.
//
// The 1-of-4 step needs its border: #e7ecea sits too close to the day-cell
// background (--slot-bg #f3f7f4) and the chip would lose its shape without it.
const RAMP: Record<number, { bg: string; fg: string; border?: string }> = {
  1: { bg: "#e7ecea", fg: "#12241d", border: "#d4ded9" },
  2: { bg: "#eda01e", fg: "#12241d" },
  3: { bg: "#8b2c17", fg: "#ffffff" },
  4: { bg: "#d62015", fg: "#ffffff" },
};
const DAYS: Day[] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** The section's body for one city (a cockpit city name: "Dallas", "OKC"). */
export default function CancelPatterns({ city }: { city: string }) {
  const { rows, scheduledMatches, loading } = useMatchWindowData(12, city);
  const fields = useMemo(() => {
    const set = new Set<string>();
    for (const m of scheduledMatches) if (m.city === city && m.field) set.add(m.field);
    return [...set].sort();
  }, [scheduledMatches, city]);
  // Single source of chip labels: the curated hand-chosen shorthand, shared by the Patterns view and the
  // footer key. NOT title initials.
  const codes = useMemo(() => fieldCodeMap(fields), [fields]);
  // Cancelled-only heatmap over the last 4 completed weeks (Patterns' window).
  // THE SCHEDULE TOO, so a cancellation with 0 bookings shows (STAR Thu/Fri Oct 1 to 2, 8:30pm).
  const hmCx = useMemo(() => getCancelHeatmap(rows, city, 8, new Date(), { includeAllSlots: false, scheduled: scheduledMatches }), [rows, scheduledMatches, city]);
  if (loading && rows.length === 0) return <p className="m-0 text-[12.5px]" style={{ color: C.muted }}>Loading cancel patterns…</p>;
  return <Patterns hm={hmCx} codes={codes} city={city} />;
}

// last 4 fully-completed weeks (drop the current partial = last week key)
function completedWeeks(weeks: string[]): string[] {
  const done = weeks.slice(0, weeks.length - 1); // drop current
  return done.slice(-4);
}

/* SLOT → RANKED ROW. One row per slot, sorted by CancelRanking (most chronic first, then by spots
 * booked descending: a slot dying with 30 people on it is a bigger problem than one dying empty).
 * `booked` is the spots on the weeks it actually cancelled, the size of the problem, not a total
 * across weeks it ran fine. */
function PatternsRanking({ hm, wks, cxCount, city }: {
  hm: { weeks: string[]; slots: SlotRow[] }; wks: string[]; cxCount: (s: SlotRow) => number; city: string;
}) {
  const slots = hm.slots
    .map((s) => {
      const n = cxCount(s);
      const booked = wks.reduce((a, w) => a + (s.weeks[w]?.cancelled ? (s.weeks[w]?.spots ?? 0) : 0), 0);
      return { key: `${s.field}|${s.time}`, name: s.field, when: `${s.dow} ${s.time}`, booked, city, n };
    })
    .filter((x) => x.n > 0);
  return (
    <CancelRanking slots={slots} outOf={wks.length} ramp={RAMP as Record<number, RankTone>}
      collapseOnes wrapName
      emptyText="No slot cancelled in these four weeks." />
  );
}

function Patterns({ hm, codes, city }: { hm: { weeks: string[]; slots: SlotRow[] }; codes: Record<string, string>; city: string }) {
  const isPhone = usePhone();
  const wks = completedWeeks(hm.weeks); // oldest→newest among the 4
  const order = [...wks].reverse(); // most recent first
  // cancelCount per slot over the 4 completed weeks
  const cxCount = (s: SlotRow) => wks.reduce((a, w) => a + (s.weeks[w]?.cancelled ? 1 : 0), 0);
  const fieldsWithChip = new Set<string>();
  let totalCx = 0;
  for (const s of hm.slots) for (const w of wks) if (s.weeks[w]?.cancelled) { totalCx++; fieldsWithChip.add(s.field); }
  // THE COLLAPSE, STATED: 49 cancellations are 15 slots, and that difference is the argument.
  const rankedCount = hm.slots.filter((s) => cxCount(s) > 0).length;
  const stepsPresent = [4, 3, 2, 1].filter((n) => hm.slots.some((s) => cxCount(s) === n && wks.some((w) => s.weeks[w]?.cancelled)));
  const first = wkKeyToDate(wks[0]); const last = wkKeyToDate(wks[wks.length - 1]);

  return (
    <>
      {/* THE LEDE DESCRIBES WHAT IS ACTUALLY ON SCREEN. The desktop sentence talks about chips,
          blank days and a week-by-week grid; none of those exist in the ranking, so repeating it
          on a phone would describe a layout that is not there. Same window, same figures, the
          collapse from cancellations to slots is the thing the phone version has to say, because
          it is the difference between the two counts. */}
      {isPhone ? (
        <p className="m-0 mb-3 text-[12.5px]" style={{ color: C.muted }} data-testid="patterns-lede">
          The last {wks.length} fully completed weeks ({first ? fmtWk(first) : ""} to {last ? fmtWk(addDays(last, 6)) : ""}): {totalCx} {totalCx === 1 ? "cancellation" : "cancellations"} across {rankedCount} {rankedCount === 1 ? "slot" : "slots"}. Worst first: how many of the {wks.length} weeks the slot died, then how many people were on it. A slot that died once is not a pattern, so those sit behind the button at the end.
        </p>
      ) : (
        <p className="m-0 mb-3.5 text-[12.5px]" style={{ color: C.muted }} data-testid="patterns-lede">
          Every cancelled match, week by week, over the last {wks.length} fully completed weeks ({first ? fmtWk(first) : ""} to {last ? fmtWk(addDays(last, 6)) : ""}): {totalCx} {totalCx === 1 ? "cancellation" : "cancellations"}. Darker means the same slot cancelled in more of those weeks; the count is printed on every chip too. A blank day had none. Each chip reads field, time, and spots already booked.
        </p>
      )}
      {/* ── ON A PHONE, A RANKING ──────────────────────────────────────────────────────────────
          The seven-column grid gives each day 39.7px (page px-5 → 350, card padding → 314,
          six 6px gaps → 278, ÷ 7), and the chip inside carries overflowWrap:anywhere, which is
          why it rendered ONE CHARACTER PER LINE. The grid answers "when does this city struggle";
          the ranking answers "which slot is dying", which is the question a phone is for.

          THE COLLAPSE IS THE ARGUMENT: every cancellation in the grid is a cell, but the same slot
          dying four weeks running is ONE problem, and here it is one row. */}
      {isPhone ? (
        <PatternsRanking hm={hm} wks={wks} cxCount={cxCount} city={city} />
      ) : order.map((wk, bi) => {
        const wd = wkKeyToDate(wk);
        return (
          <div key={wk} className="mb-3 last:mb-0">
            <div className="mb-1.5 flex items-baseline gap-2.5 text-[11px] font-bold uppercase tracking-[0.6px]" style={{ color: C.muted }}>
              <span>{wd ? `${fmtWk(wd)} to ${fmtWk(addDays(wd, 6))}` : wk}</span>
              {bi === 0 && <em className="text-[9.5px] not-italic" style={{ color: C.forestDeep }}>most recent</em>}
            </div>
            <div className="grid grid-cols-7 gap-1.5">
              {DAYS.map((ab, di) => {
                const here = hm.slots.filter((s) => s.dowIdx === di && s.weeks[wk]?.cancelled).sort((a, b) => timeMinutes(a.time) - timeMinutes(b.time) || a.field.localeCompare(b.field));
                return (
                  <div key={ab} className="rounded-[10px] border p-1.5" style={{ borderColor: C.colLine, background: C.colBg, minHeight: 56 }}>
                    <div className="mb-1 text-[9.5px] font-bold uppercase tracking-[0.9px]" style={{ color: C.muted }}>{ab}</div>
                    {here.map((s) => {
                      const cc = cxCount(s); const ramp = RAMP[cc] ?? RAMP[1];
                      return (
                        <div key={s.field + s.time} className="mb-1 flex items-baseline gap-1.5 rounded-[6px] p-[4px_6px] text-[10.5px] leading-[1.35]" style={{ background: ramp.bg, color: ramp.fg, border: ramp.border ? `1px solid ${ramp.border}` : undefined }}>
                          <span className="min-w-0 flex-1 font-semibold" style={{ overflowWrap: "anywhere" }}><b className="font-extrabold tracking-[0.3px]">{codes[s.field] ?? s.field}</b> {s.time} · {s.weeks[wk]?.spots ?? 0}</span>
                          <span className="flex-none text-[9.5px] font-bold">{cc}/{wks.length}</span>
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
      {/* STEP LEGEND, only steps ACTUALLY RENDERED, most-chronic first. On a phone the 1-of-4s sit
          behind a button, so while they are collapsed there is no 1-of-4 swatch on screen and the
          legend must not define one: a legend for an invisible colour is the same defect as an
          unexplained mark. All four steps stay defined in RAMP regardless. */}
      <div className="mt-3 flex flex-wrap gap-[5px_14px] text-[11px]" data-testid="patterns-legend" style={{ color: C.muted }}>
        {(isPhone ? stepsPresent.filter((n) => n > 1) : stepsPresent).map((n) => (
          <span key={n} className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <i className="inline-block h-[11px] w-[11px] flex-none rounded-[3px]" style={{ background: RAMP[n].bg, border: RAMP[n].border ? `1px solid ${RAMP[n].border}` : undefined }} />
            {n} of {wks.length} {wks.length === 1 ? "week" : "weeks"}
          </span>
        ))}
      </div>
      {/* FIELD-CODE KEY, DESKTOP ONLY. The grid needs it because its chips carry only "OC"; every
          row of the phone ranking carries the whole field name, so a key there would define codes
          that appear nowhere on screen (one entry reads "NEMP NEMP"). fieldCodeMap still resolves
          the names either way, it is the KEY that goes, not the mapping. */}
      {!isPhone && fieldsWithChip.size > 0 && (
        <p className="mt-1.5 text-[11px]" style={{ color: C.muted }}>
          {[...fieldsWithChip].sort((a, b) => (codes[a] ?? a).localeCompare(codes[b] ?? b)).map((f, i) => <span key={f}>{i > 0 ? " · " : ""}<b style={{ color: C.forestDeep }}>{codes[f] ?? f}</b> {f}</span>)}
        </p>
      )}
    </>
  );
}


function addDays(d: Date, n: number): Date { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); }
