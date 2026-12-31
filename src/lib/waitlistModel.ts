/* WHO IS ON A MATCH'S WAITLIST, for the match panel (Ryan, 2026-12-30; Figma 23776:45). No "use client", no
 * "server-only": the route narrows MatchDay's answer with it and the panel draws from it.
 *
 * THE SOURCE IS THE STAFF HOLDS VIEW: `GET /admin/matches/:id/holds` (backend staff-holds.service.ts), one request
 * for one match, made when the panel opens. Its rows with `where: "WAITLIST"` and `current: true` are the people
 * waiting on the regular waitlist; `waitlist.position` is their place in the line, from 1, in the order the backend
 * offers spots (priority, then who has waited longest). A row with no position is a card still being confirmed: it
 * is not in the line and is not counted by the row tag either (holdSummary.waitlist.count), so it is left out.
 *
 * TOURNAMENT SPOTS ARE A DIFFERENT `where` ("TOURNAMENT_SPOT") and are never put in this list. How many there are
 * is carried beside it (`tournamentSpots`) so they are not lost, only kept apart.
 *
 * WHAT THE BACKEND DOES NOT SEND, and so nothing here shows:
 *   - a spot being held for someone's turn and when that turn ends (spot_openings is not in the view);
 *   - when the person joined the line. The nearest thing sent is when their hold was made. A waitlist entry gets
 *     its hold as it is made, so the EARLIEST hold of the entry is used and it is called `joinedAt`.
 * Member or Daily is not in the view either; the route reads it where the roster reads it (mdapi_subscriptions). */

export type WaitlistRow = {
  /** Place in the line, from 1. */
  position: number;
  userId: number;
  name: string;
  phone: string | null;
  email: string | null;
  /** The player and their guests: 2 is the player plus one guest. */
  spots: number;
  /** ISO, true UTC: when the entry's first hold was made. */
  joinedAt: string | null;
  member: boolean;
};
export type WaitlistView = {
  rows: WaitlistRow[];
  /** People holding a tournament spot on this match. Never in `rows`. */
  tournamentSpots: number;
  /** ISO, true UTC: the match's kickoff as the holds view sends it. */
  kickoff: string | null;
  /** ISO, true UTC: MatchDay's clock when it answered. */
  serverNow: string | null;
  /** Null when the membership read answered; why not when it did not (no row can then be trusted to say Daily). */
  membershipError: string | null;
};

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" ? (v as Record<string, unknown>) : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
const iso = (v: unknown): string | null => { const s = str(v); return s && Number.isFinite(Date.parse(s)) ? s : null; };

/** The holds view cut to the waitlist. Throws when the answer has no `rows` list: an answer that is not the holds
 *  view must fail the read, never be read as "nobody waiting". `member` is false on every row until `withMembers`. */
export function pickWaitlist(raw: unknown): Omit<WaitlistView, "membershipError"> {
  const view = obj(raw);
  if (!view || !Array.isArray(view.rows)) throw new Error("MatchDay's answer was not a holds view (no rows).");
  const all = (view.rows as unknown[]).map(obj).filter((r): r is Record<string, unknown> => r !== null);
  // The earliest hold of each waitlist entry, history included: a hold made again later is not a later join.
  const firstHold = new Map<number, string>();
  for (const r of all) {
    const entry = num(r.waitlistEntryId), made = iso(obj(r.times)?.createdAt);
    if (entry == null || !made) continue;
    const had = firstHold.get(entry);
    if (!had || Date.parse(made) < Date.parse(had)) firstHold.set(entry, made);
  }
  const rows: WaitlistRow[] = [];
  for (const r of all) {
    if (r.where !== "WAITLIST" || r.current !== true) continue;
    const position = num(obj(r.waitlist)?.position), userId = num(r.userId);
    if (position == null || position < 1 || userId == null) continue;
    const entry = num(r.waitlistEntryId);
    rows.push({
      position, userId, name: str(r.name) ?? "No name", phone: str(r.phoneNumber), email: str(r.email),
      spots: Math.max(1, num(r.spots) ?? 1),
      joinedAt: (entry != null ? firstHold.get(entry) : null) ?? iso(obj(r.times)?.createdAt),
      member: false,
    });
  }
  rows.sort((a, b) => a.position - b.position);
  const tournamentSpots = all.filter((r) => r.where === "TOURNAMENT_SPOT" && r.current === true).length;
  return { rows, tournamentSpots, kickoff: iso(obj(view.match)?.kickoff), serverNow: iso(view.serverNow) };
}
export const withMembers = (rows: WaitlistRow[], memberIds: Set<number>): WaitlistRow[] =>
  rows.map((r) => ({ ...r, member: memberIds.has(r.userId) }));

/* ── PHONE NUMBERS ────────────────────────────────────────────────────────────────────────────────────────────
 * WHAT IS COPIED: the full number with its + and country code and nothing else, no spaces, brackets or dashes.
 * A number stored without a + is copied as its digits: a country code is never made up. Null: nothing to copy. */
export function phoneToCopy(phone: string | null | undefined): string | null {
  if (typeof phone !== "string") return null;
  const digits = phone.replace(/\D/g, "");
  if (digits === "") return null;
  return (phone.trim().startsWith("+") ? "+" : "") + digits;
}
/** How the number is shown. A US or Canada number in E.164 is spaced as in the design, "+1 512 555 0101"; any other
 *  number is shown as it is stored. */
export function phoneShown(phone: string | null | undefined): string | null {
  if (typeof phone !== "string" || phone.trim() === "") return null;
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(phone.trim());
  return m ? `+1 ${m[1]} ${m[2]} ${m[3]}` : phone.trim();
}

/* ── "JOINED 4:12 PM" ─────────────────────────────────────────────────────────────────────────────────────────
 * IN THE MATCH'S OWN CLOCK. The panel holds the match's start as LOCAL WALL CLOCK (startDate, despite its Z) and
 * the holds view sends the same kickoff as a TRUE UTC instant. The gap between the two is the match's UTC offset,
 * with no time zone table. It is the offset AT KICKOFF: a join made on the far side of a clock change reads an
 * hour off, which a waitlist of a day or two does not reach. */
/** Minutes to add to a UTC instant to get the match's wall clock. Null when either end is missing or the gap is
 *  not a believable offset (over 14 hours, or not on a quarter hour). */
export function wallOffsetMinutes(wall: { date: string; time: string } | null | undefined, kickoffIso: string | null | undefined): number | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(wall?.date ?? ""), t = /^(\d{1,2}):(\d{2})/.exec(wall?.time ?? "");
  const utc = kickoffIso ? Date.parse(kickoffIso) : Number.NaN;
  if (!d || !t || !Number.isFinite(utc)) return null;
  const asUtc = Date.UTC(+d[1], +d[2] - 1, +d[3], +t[1], +t[2]);
  const off = Math.round((asUtc - utc) / 60000);
  return Math.abs(off) <= 14 * 60 && off % 15 === 0 ? off : null;
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Joined 4:12 PM", or "Joined Dec 29, 4:12 PM" when that was an earlier day than now on the match's clock.
 *  Null when the time or the offset is not known: the row then says nothing rather than a time in the wrong zone. */
export function joinedLabel(joinedIso: string | null | undefined, nowIso: string | null | undefined, offsetMin: number | null): string | null {
  const at = joinedIso ? Date.parse(joinedIso) : Number.NaN;
  if (!Number.isFinite(at) || offsetMin == null) return null;
  const w = new Date(at + offsetMin * 60000);
  const h = w.getUTCHours(), clock = `${h % 12 === 0 ? 12 : h % 12}:${String(w.getUTCMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
  const now = nowIso ? Date.parse(nowIso) : Number.NaN;
  const day = (ms: number) => new Date(ms + offsetMin * 60000).toISOString().slice(0, 10);
  const earlier = Number.isFinite(now) && day(at) !== day(now);
  return earlier ? `Joined ${MONTHS[w.getUTCMonth()]} ${w.getUTCDate()}, ${clock}` : `Joined ${clock}`;
}
