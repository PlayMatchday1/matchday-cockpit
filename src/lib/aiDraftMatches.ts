// WHAT THE MATCH PAGE SAYS, for the support bot (Ryan, 2027-01-01): format, price, field number and notes. Pure.
//
// Read live, one GET /admin/matches/{id} per match (aiDraftDeps.loadMatchRecords): the player's upcoming bookings
// and the one upcoming match in their city they clearly named. Our copy of the schedule is used only to work out
// WHICH match they mean, never for a fact about it.
//
// WHAT LEAVES FOR THE MODEL IS NAMED, NEVER SPREAD. The match record also carries the fake player schedule, the
// minimum, the host, and our settings. toMatchRecord copies none of them. matchReplyProblem is the second lock,
// on the reply itself.
//
// startDate is LOCAL WALL CLOCK wearing a "Z"; startDateUtc is the instant. Days and times a player names are
// compared with the wall clock, "has it started" with the instant.

import { localYmd, mentionedFields, timesIn, type ScheduleRow } from "@/lib/aiDraftClock";
import { strayWaiver } from "@/lib/aiDraftFields";
import { discountOn, guestSpotPrice } from "@/lib/matchDiscount";
import { resolveCityScope } from "@/lib/cityScope";
import { formatOf } from "@/lib/publicSite";

export type MatchRecord = {
  id: number; name: string; field: string | null; startDate: string | null; startDateUtc: string | null; cancelled: boolean;
  priceCents: number | null; discounted: boolean; guestPriceCents: number | null; currency: string;
  /** Members play it at no charge (isFreeMember). False: a premium match, where a member pays too. */
  coveredByMembership: boolean;
  format: string | null; fieldNumber: string | null; notes: string[];
};

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim() : null);
const noEmoji = (s: string) => s.replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\uFE0F\u200D\u20E3]/gu, "").replace(/\s+/g, " ").trim();

// The app prints every line of the notes and the description. One that talks about fakes, the minimum, how many
// we need, staff, or carries a phone number is still left out here.
const NOT_IN_NOTES_RX = /\bfakes?\b|\bminimums?\b|\bmin\.?\s+(?:players|of)\b|\bneeds?\s+\d+\b|\b\d+\s+more\b|\bstaff\b|\binternal\b|\brent(?:al|ed)?\b|\+?\d[\d\s().-]{8,}\d/i;
export function playerNotes(notes: unknown, description: unknown, fieldId: number | null = null): string[] {
  const sent = (Array.isArray(notes) ? notes : []).map((n) => (typeof n === "string" ? n : [(n as { text?: unknown } | null)?.text, (n as { sub?: unknown } | null)?.sub].filter((x) => typeof x === "string").join(", ")));
  const all = [...sent, ...(typeof description === "string" ? description.split(/\r?\n/) : [])], stray = strayWaiver(fieldId, all.join("\n"));
  const lines = all.filter((l) => !stray(l))
    .map((l) => noEmoji(l).replace(/^(?:[-•*·]|\d{1,2}[.)])\s+/, "").replace(/\s*[—–]\s*/g, " - ").trim())
    .filter((l) => l && !(l.endsWith(":") && l.split(" ").length <= 4) && // a heading ("Match Rules:")
       !NOT_IN_NOTES_RX.test(l.replace(/https?:\/\/\S+/g, "")));
  return [...new Set(lines)].slice(0, 24).map((l) => l.slice(0, 300));
}

/** The match's own field number, else the one in its name ("NEMP - Field 12"). */
export function fieldNumberOf(fieldNumber: unknown, name: string | null): string | null {
  const own = String(fieldNumber ?? "").trim().replace(/^field\s*/i, "");
  return own || (name?.match(/\b(?:field|court|pitch)\s*#?\s*(\d+[a-z]?|[a-z])\b/i)?.[1]?.toUpperCase() ?? null);
}

/** One GET /admin/matches/{id}, cut down to what the match page shows a player. */
export function toMatchRecord(raw: unknown): MatchRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = ((raw as { data?: unknown }).data && !("id" in raw) ? (raw as { data: unknown }).data : raw) as Record<string, unknown>;
  const id = Number(r.id), name = noEmoji(text(r.name) ?? "");
  if (!Number.isInteger(id) || id <= 0) return null;
  const teams = Array.isArray(r.teams) ? r.teams.length : 0;
  const side = teams > 1 ? formatOf({ max_player_count: r.maxPlayerCount as number | null, team_count: teams }) : null;
  const price = r.registrationPrice == null || !Number.isFinite(Number(r.registrationPrice)) ? null : Number(r.registrationPrice);
  return {
    id, name, field: text((r.field as { title?: unknown } | null | undefined)?.title), startDate: text(r.startDate), startDateUtc: text(r.startDateUtc), cancelled: r.isCancelled === true,
    priceCents: price, discounted: discountOn(r), guestPriceCents: price == null ? null : guestSpotPrice(r), currency: (text(r.currency) ?? "usd").toUpperCase(),
    coveredByMembership: r.isFreeMember === true,
    format: side ? `${teams} teams, ${side}` : null, fieldNumber: fieldNumberOf(r.fieldNumber, name), notes: playerNotes(r.notes, r.description, Number(r.fieldId ?? (r.field as { id?: unknown } | null | undefined)?.id) || null),
  };
}

export function money(cents: number, currency: string): string {
  const n = cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
  return currency === "USD" ? `$${n}` : `${n} ${currency}`;
}

// ── which match they mean ──────────────────────────────────────────────────────────────────────

const WEEKDAYS: [RegExp, number][] = [
  [/\bsundays?\b|\bdomingo\b/i, 0], [/\bmon(?:days?)?\b|\blunes\b/i, 1], [/\btues?(?:days?)?\b|\bmartes\b/i, 2], [/\bwed(?:nesdays?)?\b|\bmi[eé]rcoles\b/i, 3],
  [/\bthu(?:rs?)?(?:days?)?\b|\bjueves\b/i, 4], [/\bfri(?:days?)?\b|\bviernes\b/i, 5], [/\bsaturdays?\b|\bs[aá]bado\b/i, 6],
];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const plusDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);

/** The days they name, as local YYYY-MM-DD, read from the day they wrote. Null: none named. */
export function daysNamed(said: string, wroteYmd: string): Set<string> | null {
  const out = new Set<string>(), dow = new Date(`${wroteYmd}T00:00:00Z`).getUTCDay();
  if (/\btoday\b|\btonight'?s?\b|\bthis (?:morning|afternoon|evening)\b|\bhoy\b|\besta noche\b/i.test(said)) out.add(wroteYmd);
  if (/\btomorrow\b|\btmrw\b|\btmr\b|(?<!\b(?:la|esta|por la) )\bma[nñ]ana\b/i.test(said)) out.add(plusDays(wroteYmd, 1));
  for (const [rx, d] of WEEKDAYS) if (rx.test(said)) out.add(plusDays(wroteYmd, (d - dow + 7) % 7));
  if (/\bweekend\b|\bfin de semana\b/i.test(said)) for (const d of [6, 0]) out.add(plusDays(wroteYmd, (d - dow + 7) % 7));
  for (const m of said.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? (\d{1,2})\b(?!:)/gi)) {
    const md = `-${String(MONTHS.indexOf(m[1].toLowerCase()) + 1).padStart(2, "0")}-${m[2].padStart(2, "0")}`, y = Number(wroteYmd.slice(0, 4));
    out.add(`${y}${md}` >= wroteYmd ? `${y}${md}` : `${y + 1}${md}`);
  }
  return out.size ? out : null;
}

/** Times they name: "8pm", "8:30", "the 8", "a las 8". A bare one matches morning or evening. */
function timeTest(said: string): ((wall: string) => boolean) | null {
  const exact = new Set(timesIn(said)), bare = new Set<string>();
  for (const m of said.matchAll(/\b(\d{1,2}):([0-5]\d)\b(?!\s*[ap]\.?\s*m)|\b(?:at|the|las) (\d{1,2})\b(?![:\d]|\s*(?:[ap]\.?\s*m\b|v|players|teams|spots|st|nd|rd|th))/gi)) bare.add(`${Number(m[1] ?? m[3])}:${m[2] ?? "00"}`);
  if (!exact.size && !bare.size) return null;
  return (wall) => { const t = timesIn(new Date(wall).toLocaleString("en-US", { timeZone: "UTC", hour: "numeric", minute: "2-digit" }))[0] ?? ""; return exact.has(t) || bare.has(t.split(" ")[0]); };
}

export type BookedMatch = { id: number; name: string | null; field: string | null; startDate: string | null; startDateUtc: string | null; spots: number; /** Cents for every spot of theirs. Null: not known. */ chargedCents: number | null; creditCents: number | null };
type BookingRow = { matchId?: number | null; name: string | null; fieldName?: string | null; startDate: string | null; startDateUtc: string | null; state: string; charged: number | null; creditUsed?: number | null; paidStatus?: string | null; activeSpots?: number | null };

/** The player's upcoming bookings, one per match, soonest first. A cancelled spot and a checkout that never
 *  settled (WAITING) are not bookings. Extra spots are rows of their own, so the charge is their sum. */
export function upcomingBookings(rows: readonly BookingRow[], now: number): BookedMatch[] {
  const by = new Map<number, BookedMatch>();
  for (const m of rows) {
    if (m.matchId == null || m.state !== "upcoming" || !m.startDateUtc || Date.parse(m.startDateUtc) <= now || m.activeSpots === 0 || m.paidStatus?.toUpperCase() === "WAITING") continue;
    const b = by.get(m.matchId), add = (a: number | null, x: number | null | undefined) => (a == null || x == null ? null : a + x);
    if (b) { b.spots++; b.chargedCents = add(b.chargedCents, m.charged); b.creditCents = add(b.creditCents, m.creditUsed); }
    else by.set(m.matchId, { id: m.matchId, name: m.name, field: m.fieldName ?? null, startDate: m.startDate, startDateUtc: m.startDateUtc, spots: 1, chargedCents: m.charged, creditCents: m.creditUsed ?? null });
  }
  return [...by.values()].sort((a, b) => Date.parse(a.startDateUtc!) - Date.parse(b.startDateUtc!));
}

const wall = (s: string | null) => s && Number.isFinite(Date.parse(s))
  ? new Date(s).toLocaleString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : null;

/** The most of the player's bookings read per draft; the match they named is one more. */
export const MAX_BOOKED_READ = 3;
const MAX_CHOICES = 6;
const ABOUT_TO_START_MS = 2 * 3600e3;
export type MatchPick = { ids: number[]; askedId: number | null; unclear: string[] };

export function pickMatches(a: {
  /** Our copy of the schedule: which match, never a fact about it. */
  rows: readonly ScheduleRow[];
  booked: readonly BookedMatch[];
  /** What they just sent, and what they sent in the day before it, used only when the first names nothing. */
  pending: string; earlier: string;
  /** The titles of the fields a text names (aiDraftFields). Null: the field records couldn't be read. */
  fieldsIn: (said: string) => string[] | null;
  cityCodes: readonly (string | null | undefined)[];
  wroteAtMs: number; tz: string; now: number;
}): MatchPick {
  const cities = new Set(a.cityCodes.filter((c): c is string => !!c));
  const wroteYmd = localYmd(a.wroteAtMs, a.tz);
  const bookedIds = new Set(a.booked.map((b) => b.id));
  type Cand = { id: number; name: string | null; field: string | null; startDate: string; booked: boolean };
  const open: Cand[] = a.rows.filter((r) => !bookedIds.has(r.api_id) && !r.is_cancelled && r.start_date && r.start_date_utc && Date.parse(r.start_date_utc) > a.now
    && (!cities.size || cities.has(resolveCityScope(r.city_identifier)?.identifier ?? "")))
    .map((r) => ({ id: r.api_id, name: r.name ?? null, field: r.field_title, startDate: r.start_date!, booked: false }));
  const mine: Cand[] = a.booked.filter((b) => b.startDate).map((b) => ({ id: b.id, name: b.name, field: b.field, startDate: b.startDate!, booked: true }));

  const read = (said: string) => {
    const titles = a.fieldsIn(said) ?? mentionedFields([said], [...mine, ...open].map((c) => c.field).filter((t): t is string => !!t));
    const number = said.match(/\bfield\s*#?\s*(\d+[a-z]?)\b/i)?.[1]?.toUpperCase() ?? null;
    return { titles: new Set(titles), days: daysNamed(said, wroteYmd), time: timeTest(said), number };
  };
  const names = (s: ReturnType<typeof read>) => s.titles.size > 0 || !!s.days || !!s.time || !!s.number;
  let said = read(a.pending);
  if (!names(said)) { const before = read(a.earlier); if (before.titles.size) said = before; }

  let pool: Cand[] = mine, narrowed = false;
  if (names(said)) {
    narrowed = true;
    pool = [...mine, ...open].filter((c) => (!said.titles.size || (c.field != null && said.titles.has(c.field))) && (!said.days || said.days.has(c.startDate.slice(0, 10))));
    // A time or a field number narrows; one that fits nothing is likely a slip ("the 8" for 8:30), so they're asked.
    const byTime = said.time ? pool.filter((c) => said.time!(c.startDate)) : pool;
    if (byTime.length) pool = byTime;
    const byNumber = said.number ? pool.filter((c) => fieldNumberOf(null, c.name) === said.number) : pool;
    if (byNumber.length) pool = byNumber;
    // No field, day or exact time that fits: nothing was clearly named beyond their own bookings.
    if (!said.titles.size && !said.days && !(said.time && byTime.length) && !(said.number && byNumber.length)) { pool = mine; narrowed = false; }
  }
  // Nothing that fits was named, and one of their matches is about to start: that's the one ("field 11 is taken").
  if (!narrowed) {
    const soon = pool.filter((c) => { const t = Date.parse(a.booked.find((b) => b.id === c.id)?.startDateUtc ?? ""); return t - a.now <= ABOUT_TO_START_MS; });
    if (soon.length === 1) pool = soon;
  }
  // Their own booking settles it. Two that fit, booked or not, are asked about.
  const own = pool.filter((c) => c.booked), fit = own.length ? own : pool;
  const askedId = fit.length === 1 ? fit[0].id : null;
  const label = (c: Cand) => [noEmoji(c.name ?? c.field ?? "match"), wall(c.startDate)].join(", ");
  return {
    ids: [...new Set([...(askedId != null ? [askedId] : []), ...mine.slice(0, MAX_BOOKED_READ).map((c) => c.id)])],
    askedId, unclear: fit.length > 1 ? [...fit].sort((x, y) => x.startDate.localeCompare(y.startDate)).slice(0, MAX_CHOICES).map(label) : [],
  };
}

// ── what the draft is given ────────────────────────────────────────────────────────────────────

export type MatchForModel = {
  match_id: number; match: string; field: string | null; kickoff_local: string | null; status: "upcoming" | "already started or finished" | "cancelled";
  booked_by_player: boolean; asked_about: boolean;
  /** Each of these is left out when it isn't known or doesn't apply, so there is nothing to say about it. */
  format_now?: string; field_number?: string; notes_in_app?: string[];
  own_spot?: "covered by their membership"; price?: string; discounted?: true; members_play_free?: true;
  player_was_charged?: string; credit_used?: string; spots_booked?: number; guest_price?: string;
};
export type DraftMatches = { readable: boolean; list: MatchForModel[]; /** Two or more fit what they asked: ask which one. */ unclear_which: string[] };
export const NO_MATCHES: DraftMatches = { readable: false, list: [], unclear_which: [] };

export function matchesForDraft(a: { records: readonly MatchRecord[]; pick: MatchPick; booked: readonly BookedMatch[]; member: boolean; accountConfirmed: boolean; now: number }): DraftMatches {
  const list = a.pick.ids.map((id) => a.records.find((r) => r.id === id)).filter((r): r is MatchRecord => r != null).map((r): MatchForModel => {
    const b = a.booked.find((x) => x.id === r.id) ?? null;
    const started = !!r.startDateUtc && Date.parse(r.startDateUtc) <= a.now;
    const covered = a.member && r.coveredByMembership;
    const cash = (c: number) => money(c, r.currency);
    return {
      match_id: r.id, match: r.name, field: r.field, kickoff_local: wall(r.startDate), status: r.cancelled ? "cancelled" : started ? "already started or finished" : "upcoming",
      booked_by_player: b != null, asked_about: r.id === a.pick.askedId,
      ...(r.format ? { format_now: r.format } : {}), ...(r.fieldNumber ? { field_number: r.fieldNumber } : {}), ...(r.notes.length ? { notes_in_app: r.notes } : {}),
      // A MEMBER PAYS NOTHING for their own spot, so no price for it is even here. Booked: what they were charged.
      ...(covered ? { own_spot: "covered by their membership" as const } : {}),
      ...(!covered && !b && !r.cancelled && r.priceCents != null ? { price: cash(r.priceCents), ...(r.discounted ? { discounted: true as const } : {}), ...(!a.accountConfirmed && r.coveredByMembership ? { members_play_free: true as const } : {}) } : {}),
      ...(b && b.chargedCents != null && !(covered && b.chargedCents === 0) ? { player_was_charged: cash(b.chargedCents), ...(b.creditCents ? { credit_used: cash(b.creditCents) } : {}), spots_booked: b.spots } : {}),
      ...((covered || b) && !r.cancelled && r.guestPriceCents != null ? { guest_price: cash(r.guestPriceCents) } : {}),
    };
  });
  return { readable: list.length === a.pick.ids.length, list, unclear_which: a.pick.unclear };
}

/** The clock times a reply may take from here: kickoffs, the choices, and times written in a note. */
export const matchTimeSources = (m: DraftMatches): string[] => [...m.unclear_which, ...m.list.flatMap((x) => [x.kickoff_local ?? "", ...(x.notes_in_app ?? [])])];

// ── the reply ──────────────────────────────────────────────────────────────────────────────────

const AMOUNT_RX = /\$\s?(\d+(?:\.\d{1,2})?)|\b(\d+(?:[.,]\d{1,2})?)\s?(?:PLN|zł|zl)(?![a-z])/gi;
type Amount = { raw: string; key: string };
const amounts = (s: string): Amount[] => [...s.matchAll(AMOUNT_RX)].map((m) => ({ raw: m[0], key: `${m[1] != null ? "USD" : "PLN"}${Number((m[1] ?? m[2]).replace(",", "."))}` }));
const keys = (xs: (string | undefined)[]) => new Set(xs.flatMap((x) => (x ? amounts(x).map((y) => y.key) : [])));

const NUM = "(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten)";
const INTERNAL_RX = new RegExp(`\\bfake (?:players?|spots?|accounts?)\\b|\\bminimum (?:of|is|was|for this match is) ${NUM}\\b(?! match)|\\b${NUM}[- ]player minimum\\b|\\b(?:needs?|short|missing|waiting (?:on|for))\\s+(?:about |at least |just )?${NUM}\\s+(?:more\\s+)?(?:players?|people)\\b|\\b(?:needs?|short|missing)\\s+(?:just )?${NUM} more\\b(?! match)|\\b${NUM} more (?:players?|people|to play|to go)\\b|\\bfaltan? ${NUM} jugador`, "i");

/** What a reply may never say about a match, whatever put it there. Null: fine. */
export function matchReplyProblem(reply: string, m: DraftMatches): string | null {
  if (INTERNAL_RX.test(reply)) return "Draft talked about fake players, a match's minimum or how many more it needs. That is never shared.";
  const said = amounts(reply);
  if (!said.length) return null;
  if (/\btax(?:es)?\b|\bimpuestos?\b/i.test(reply)) return "Draft put a tax next to a price. It's a service fee, added at checkout.";
  // A MEMBER'S OWN SPOT: an amount about a match their membership covers must be about a guest, a credit or a charge that was made.
  const covered = m.list.filter((x) => x.own_spot), theirs = keys(covered.map((x) => x.guest_price));
  if (covered.length && said.some((x) => theirs.has(x.key)) && !/\bguests?\b|\bfriends?\b|\bbring\w*\b|\binvit\w*|\bamig[oa]s?\b|\bcredit\w*|\bcr[eé]dito|\bcharged\b|\bextra spots?\b/i.test(reply)) return "Draft quoted a member a price for their own spot. Their membership covers it.";
  // A PRICE "AT CHECKOUT" is one we read from a match just now.
  if (/\bat checkout\b|\bservice fee\b|\bal pagar\b|\bcargo por servicio\b|\btarifa de servicio\b/i.test(reply) && m.list.some((x) => x.asked_about)) {
    const ok = keys(m.list.flatMap((x) => [x.price, x.guest_price, x.player_was_charged, x.credit_used]));
    const wrong = said.find((x) => !ok.has(x.key));
    if (ok.size && wrong && !/\bcredit\w*|\bcr[eé]dito/i.test(reply)) return `Draft gave a price that isn't the match's (${wrong.raw.trim()}).`;
  }
  return null;
}

/** The reply with the match prices we gave it taken out. A match's price is the same for everyone: it isn't an account fact. */
export function withoutMatchPrices(reply: string, m: DraftMatches): string {
  const ok = keys(m.list.flatMap((x) => [x.price, x.guest_price]));
  return amounts(reply).filter((x) => ok.has(x.key)).reduce((s, x) => s.replace(x.raw, " "), reply);
}
