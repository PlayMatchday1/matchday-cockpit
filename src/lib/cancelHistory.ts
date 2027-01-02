/* CANCEL HISTORY WITHOUT THE BOOKINGS (2027-01-02). Match Promotion's n of 4 chips and Slate Review's Cancel patterns used
 * to read every booking, with emails, straight from the database in the browser, and Match Promotion the finance tables too.
 * Both only ever needed, per match: where, when, cancelled or not, how many spots, how many kept. The server now sends that
 * (api/matchops/cancel-history); unpackHistory rebuilds the two lists the existing maths takes, so that maths is unchanged.
 * TIMES ARE LOCAL WALL CLOCK, sent as written ("2026-12-28T20:30:00"), never as an instant. */
import type { MatchDataset, MatchRow, ScheduledMatch } from "./mdapiMatchesRead";

export type SlotHistory = { city: string; field: string; start: string; cancelled: boolean; scheduled: boolean; rowsCancelled: number; rowsPlayed: number; kept: number };
export type CancelHistory = { slots: SlotHistory[]; aliases: [string, string][] };

const two = (n: number) => String(n).padStart(2, "0");
const wall = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;

export function packHistory(d: MatchDataset): SlotHistory[] {
  const by = new Map<string, SlotHistory>();
  const at = (city: string, field: string, t: Date) => {
    const k = `${city}|${field}|${t.getTime()}`;
    return by.get(k) ?? by.set(k, { city, field, start: wall(t), cancelled: false, scheduled: false, rowsCancelled: 0, rowsPlayed: 0, kept: 0 }).get(k)!;
  };
  for (const m of d.scheduledMatches) { const s = at(m.city, m.field, m.matchStart); s.scheduled = true; s.cancelled = m.matchCanceled; }
  for (const r of d.rows) {
    const s = at(r.city, r.field, r.matchStart);
    if (r.matchCanceled) s.rowsCancelled++;
    else { s.rowsPlayed++; if (r.playerCanceledAt === null) s.kept++; }
  }
  return [...by.values()].sort((a, b) => a.start.localeCompare(b.start));
}

export function unpackHistory(slots: readonly SlotHistory[]): { rows: MatchRow[]; scheduledMatches: ScheduledMatch[] } {
  const rows: MatchRow[] = [], scheduledMatches: ScheduledMatch[] = [];
  for (const s of slots) {
    const [y, mo, d, h, mi, se] = s.start.split(/[-T:]/).map(Number);
    const matchStart = new Date(y, mo - 1, d, h, mi, se);
    if (s.scheduled) scheduledMatches.push({ city: s.city, field: s.field, matchStart, matchCanceled: s.cancelled });
    const row = (matchCanceled: boolean, kept: boolean): MatchRow => ({ city: s.city, field: s.field, matchStart, matchCanceled, playerCanceledAt: kept ? null : matchStart, paymentType: null, promocode: null, email: null });
    for (let i = 0; i < s.rowsCancelled; i++) rows.push(row(true, false));
    for (let i = 0; i < s.rowsPlayed; i++) rows.push(row(false, i < s.kept));
  }
  return { rows, scheduledMatches };
}
