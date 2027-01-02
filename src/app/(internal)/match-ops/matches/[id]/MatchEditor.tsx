"use client";

// The match field editor (Phase 2; Phase 11: PRODUCTION). Guarded partial write.
//
// THE INVARIANT: the diff IS the payload. `state` is keyed by real API field
// names; `changedKeys` are the keys that differ from `loaded`; the diff chips and
// the request body are both built from that ONE list — `payload = pick(state,
// changedKeys)`. They cannot disagree because they are the same set. We send only
// what changed, so nothing untouched is transmitted and nothing untouched can be
// overwritten (the endpoint is a partial update).
//
// Editable via the match PUT: Match / Pricing / Spots ladder / Automation.
// Read-only this phase: Teams tee prices (separate endpoint PUT /admin/teams/{id})
// and the roster (Add/Move/Toggle-fake are separate endpoints). start/end are
// shown but never sent — changing them moves notifications/fake-spot/auto-cancel
// timing, so that becomes its own action.

import CreditTextBox from "@/components/CreditTextBox";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { FIELD_NUMBER_HINT, FIELD_NUMBER_KEY, FIELD_NUMBER_LABEL, FIELD_NUMBER_MAX, NOT_TOURNAMENT_HINT, NOT_TOURNAMENT_KEY,
  NOT_TOURNAMENT_LABEL, notTournamentShown, present193, copied193, FEATURED_KEY, FEATURED_LABEL, NEW_MATCH_KEY, NEW_MATCH_LABEL,
  MIN_PLAYERS_4_KEY, MIN_PLAYERS_4_LABEL, MIN_PLAYERS_4_MAX, hasMinPlayers4, minPlayers4Help, AUTO_BUMP_HINT_193, AUTO_BUMP_HINT_TODAY,
  editorMeta193, editorCopy193, notLanded193Text } from "@/lib/match193Fields";
/* A CREATE THAT LANDED WITH A 1.93 VALUE NOT AS SENT (the create route's notApplied193). The editor moves to
 * the new match straight after a create, so the sentence is handed over in sessionStorage and shown there. */
const naKey = (matchId: unknown) => `me-193-not-applied-${String(matchId)}`;
function stashNotApplied(matchId: unknown, rows: unknown) {
  const text = notLanded193Text(Array.isArray(rows) ? (rows as { label: string }[]) : null);
  try { if (text) sessionStorage.setItem(naKey(matchId), text); } catch { /* no storage: the editor still opens */ }
}
function takeNotApplied(matchId: unknown): string {
  try { const t = sessionStorage.getItem(naKey(matchId)) ?? ""; if (t) sessionStorage.removeItem(naKey(matchId)); return t; } catch { return ""; }
}
import { EDITABLE_KEYS, FIRST_MATCH_FREE_KEY, MONEY_KEYS as MONEY, TOGGLE_KEYS as TOGGLE, NULLABLE_NUM, fieldChanged, diffKeys, hasFirstMatchFree, pick } from "@/lib/matchEditModel";
/* THE SAME MODEL MATCH PANEL USES. Two surfaces can open the same match and both write managerId;
 * giving each its own picker rule and its own confirmation wording is the two-paths-one-question
 * shape that put $1,815 and $2,006 on two screens for four months. One model, one answer. */
import {
  pickerOptions, confirmLines, normalizeManagerId, managerNameIn,
} from "@/lib/managerAssign";
import { FULL_EDITOR_ENV } from "@/lib/matchEnv";
import { useCancelMatch, cancelStakes } from "@/lib/useCancelMatch";
import CancelReasonPicker from "@/components/CancelReasonPicker";
import { useCreditEveryone, creditStakes } from "@/lib/useCreditEveryone";
import { fmtUsd } from "@/lib/creditsModel";
import MoneyInput from "@/components/MoneyInput";
import { DISCOUNTED_PRICE_KEY, DISCOUNTED_PRICE_LABEL, discountError, hasDiscountSupport, priceView, priceWire } from "@/lib/matchDiscount";
import NewMatchCoverPicker, { rememberNewMatchCover, takeNewMatchCover } from "@/components/covers/NewMatchCoverPicker";
import MatchCoverField from "@/components/covers/MatchCoverField";
import { coversWrite } from "@/components/covers/coversClient";
/* THE SHAPE OF A MATCH COMES FROM ONE PLACE. teamCountWrites and teamShapeError are the same two
 * functions Match panel calls — pure functions of (teamCount, perTeam) and (total, teamCount), so
 * there is nothing panel-specific in them and nothing to fork. Reimplementing either here would
 * bring back the stale-rung bug that put production match 18125 at 5.5 players a team. */
import { minClampPatch, rungForSize, rungKeyFor, teamCountWrites, teamShapeError, teamDropFromRows, type DropRow } from "@/lib/rosterEditModel";
import { rosterRowCounts, rosterRowIsFake, type RosterRow } from "@/lib/gamedayModel";
import { defaultLadder, RUNG_KEYS } from "@/lib/fakeLadder";
import { noteLogResponse } from "@/lib/logHealth";
import LogHealthBanner from "@/components/LogHealthBanner";
import { useAuth, canEditMatches } from "@/lib/useAuth";
import { can } from "@/lib/capabilities";
import { wallDate, wallTime, buildStartDate, shiftedEndDate, isInvertedPair } from "@/lib/matchWallClock";
import { tzShift, tzLabelOfCity } from "@/lib/matchTimezone";
import { missingForNewMatch, newMatchBody, autoCancelLeadOnSwitch, AUTO_CANCEL_DEFAULT_MINUTES, tournamentPrefill, copiedAutoCancelMinutes } from "@/lib/newMatchFromField";
import { useMatchCategories } from "@/lib/useMatchCategories";
import { tournamentLine, holdRows, holdTimeFormatter, type TournamentCheck, type AdminHold } from "@/lib/release193";

// MatchDay startDate/endDate are WALL-CLOCK strings mislabelled "…Z" (the true instant is
// startDateUtc). NEVER `new Date()` them — that re-shifts to the viewer's timezone and
// shows a wrong clock. Read the wall parts by slicing, exactly like the drawer.
const hhmm12 = (t: string) => { const [H, M] = t.split(":").map(Number); const ap = H >= 12 ? "PM" : "AM"; const h = H % 12 === 0 ? 12 : H % 12; return `${h}:${String(M).padStart(2, "0")} ${ap}`; };
/* ── A SECTION THAT STATES ITS VALUES WHILE SHUT ──────────────────────────────────────────────
 * All shut by default. The rule is the folded field chips': state what IS set, never what is
 * available — so the summary is the current values, not a list of what lives inside.
 *
 * A SHUT SECTION MUST NOT HIDE A PENDING CHANGE, so `dirty` puts a dot on the header. Without it
 * the save bar could list three changes with every section closed and nothing saying where they
 * are.
 */
function Section({ id, title, summary, dirty, danger, open, onToggle, children }: {
  id: string; title: string; summary?: React.ReactNode; dirty?: boolean; danger?: boolean;
  open: boolean; onToggle: () => void; children: React.ReactNode;
}) {
  return (
    <section className={"card" + (danger ? " danger" : "")} data-testid={`sec-${id}`} data-open={open ? "1" : "0"} data-dirty={dirty ? "1" : "0"}>
      <button type="button" className="ch chbtn" data-testid={`sec-${id}-head`} aria-expanded={open} onClick={onToggle}>
        <h2>{title}{dirty ? <i className="dot" data-testid={`sec-${id}-dot`} aria-label="unsaved changes" /> : null}</h2>
        {!open && summary ? <span className="sum" data-testid={`sec-${id}-sum`}>{summary}</span> : null}
        <span className="caret" aria-hidden>{open ? "\u25b4" : "\u25be"}</span>
      </button>
      {open && <div className="cb">{children}</div>}
    </section>
  );
}

/** What a grid needs after a save. Everything the week and month cells render and the editor
 *  knows — player counts are deliberately absent, because a field edit cannot change them. */
export type SavedPatch = {
  name: string; startDate: string; endDate: string | null; venue: string | null; city: string | null;
  price: number | null; capacity: number | null; minPlayers: number | null; cancelled: boolean;
};

/** "Thu 17 Sep". A CALENDAR DATE, formatted at UTC midnight — these are wall-clock dates, and
 *  parsing one as a local instant is the trap that lands a Thursday match on Wednesday. */
function dayLabel(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return ymd;
  return `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()]} ${d.getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]}`;
}

/** "one-hour" / "90-minute" — the duration a shifted match keeps, said the way a person would. */
function matchLengthLabel(startIso: string, endIso: string): string {
  const mins = Math.round((Date.parse(endIso) - Date.parse(startIso)) / 60000);
  if (!Number.isFinite(mins) || mins <= 0) return "same";
  if (mins % 60 === 0) { const h = mins / 60; return h === 1 ? "one-hour" : `${h}-hour`; }
  return `${mins}-minute`;
}
const wallStamp = (iso: string) => `${wallDate(iso)} ${hhmm12(wallTime(iso))}`; // "2026-08-09 8:00 PM"

/* ── 1.93: WHO IS HOLDING A SPOT OR A WAITLIST PLACE, AND WERE THEY CHARGED ─────────────────────
 * Read-only, from the `holds` the 1.93 backend adds to GET admin/matches/:id (release193.ts). Built
 * so staff can answer "was I charged?" without Stripe. Three states, each said:
 *   holds ABSENT          the API in use is not the 1.93 backend (production today);
 *   holdRules false       the match is on today's rules, so there are no holds to show;
 *   holds []              a 1.93 match nobody has held yet.
 * The waitlist place and the auto-confirm switch are NOT in the backend's admin answer, so they are
 * not shown rather than guessed. */
function HoldsSection({ meta, open, onToggle }: { meta: Record<string, unknown>; open: boolean; onToggle: () => void }) {
  const present = "holds" in meta;
  const holds = (Array.isArray(meta.holds) ? meta.holds : []) as AdminHold[];
  const names = (meta.holdNames ?? {}) as Record<string, string>;
  const fmt = holdTimeFormatter(typeof meta.cityTz === "string" && meta.cityTz ? meta.cityTz : "America/Chicago");
  const rows = holdRows(holds, (id) => names[String(id)] ?? `Player ${id}`, fmt);
  const summary = !present ? "not on this backend yet"
    : meta.holdRules === false ? "today's rules, no holds"
    : rows.length === 0 ? "none yet"
    : `${rows.filter((r) => r.place === "Spot").length} on spots · ${rows.filter((r) => r.place === "Waitlist").length} waiting · ${rows.filter((r) => r.place === "Tournament spots").length} tournament`;
  return (
    <Section id="holds" title="Holds and waitlist" open={open} onToggle={onToggle} summary={<span data-testid="holds-sum">{summary}</span>}>
      <div data-testid="holds">
        {!present ? (
          <div className="ladderNote" data-testid="holds-absent">
            The MatchDay API this Clubhouse talks to does not send holds yet. They arrive with the 1.93 backend; until then there is nothing to show here.
          </div>
        ) : meta.holdRules === false ? (
          <div className="ladderNote" data-testid="holds-old-rules">
            This match is on today&apos;s rules: players pay when they join, so there are no holds or waitlist places. It was created while 1.93 was switched off, or it already existed when 1.93 went on and was not moved onto the 1.93 rules.
          </div>
        ) : rows.length === 0 ? (
          <div className="ladderNote" data-testid="holds-none">This match is on the 1.93 rules{meta.holdState ? ` (${String(meta.holdState) === "ON" ? "made" : String(meta.holdState).toLowerCase()})` : ""}. Nobody has held a spot or a waitlist place yet.</div>
        ) : (
          <>
            {meta.holdState ? <div className="ladderNote" data-testid="holds-state" style={{ marginTop: 0, marginBottom: 8 }}>
              <b>{String(meta.holdState) === "ON" ? "Made." : String(meta.holdState) === "WAITING" ? "Not made yet." : "Match cancelled."}</b>{" "}
              {String(meta.holdState) === "ON" ? "The match reached its minimum: holds on spots are charged, and anyone joining now is charged at once."
                : String(meta.holdState) === "WAITING" ? "Holds on spots are charged the moment the match reaches its minimum; nobody has been charged for a spot yet."
                : "See each player's result below."}
            </div> : null}
            <div className="holdsWrap">
              <table className="holdsT" data-testid="holds-table">
                <thead><tr>
                  <th>Player</th><th>Where</th><th>Status</th><th>Charged?</th>
                  <th className="num">Spots</th><th className="num">Card</th><th className="num">Service fee</th><th className="num">Credit used</th><th className="num">On the card</th>
                </tr></thead>
                <tbody>{rows.map((r) => (
                  <tr key={r.id} data-testid="hold-row" data-hold={r.id} data-place={r.place} data-charged={r.charged}>
                    <td>{r.who}<span className="hsub">id {r.userId}</span></td>
                    <td>{r.place}</td>
                    <td><span className={`hpill ${r.tone}`}>{r.status}</span>{r.detail ? <span className="hsub">{r.detail}</span> : null}</td>
                    <td>{r.charged}</td>
                    <td className="num">{r.spots}</td>
                    <td className="num">{fmtUsd(r.card)}</td>
                    <td className="num">{fmtUsd(r.fee)}</td>
                    <td className="num">{fmtUsd(r.credit)}</td>
                    <td className="num"><b>{fmtUsd(r.total)}</b></td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
            <div className="ladderNote" data-testid="holds-gaps">
              &ldquo;On the card&rdquo; is the card amount plus the service fee: what the bank shows as held or charged. Credit used is set aside from the wallet and given back on a release or refund.
              Waitlist place and auto-confirm are not shown: the backend&apos;s staff answer does not include them yet.
            </div>
          </>
        )}
      </div>
    </Section>
  );
}

type FieldRow = { id: number; title: string; city: string | null };
type Data = Record<string, unknown>;
type Spec = {
  key: string; group: "match" | "price" | "ladder" | "auto";
  kind: "text" | "textarea" | "select" | "number" | "money" | "toggle";
  label: string; hint?: string; opts?: [string | number, string][]; wide?: boolean; cond?: (s: Data) => boolean;
};

const LADDER = ["fakeSpotLeft36h", "fakeSpotLeft24h", "fakeSpotLeft12h", "fakeSpotLeft6h", "fakeSpotLeft3h"];
// THE CATEGORY LIST IS READ FROM THE SERVER (useMatchCategories; src/lib/matchCategories.ts says how),
// so a category the API gains (Social, Beginner) appears with no change here. These are only this
// editor's longer labels for two of them.
// TOURNAMENT IS NOT OFFERED (Ryan, 2026-12-19): on 1.93 a match is a tournament by its setup (4 teams, or
// auto bump with its list open), and the backend saves a sent TOURNAMENT as OPEN. A match still stored as
// TOURNAMENT keeps its label in the select (renderField's current-value option) until it is changed.
const CAT_LABELS: Record<string, string> = { OPEN: "Open — Open to all", PREMIER: "Premier — four stars and up" };
const TYPES: [string, string][] = [["REGULAR", "Regular"], ["EVENT", "Special event"], ["BRACKET", "Bracket"], ["GROUP", "Group"]];

function specs(fields: FieldRow[], managers: { id: number; name: string; offCity?: boolean }[] = [],
               managers2: { id: number; name: string; offCity?: boolean }[] = managers, CATS: [string, string][] = []): Spec[] {
  const fieldOpts: [number, string][] = fields.map((f) => [f.id, `${f.city ? f.city + " — " : ""}${f.title}`]);
  // An off-city person is LABELLED, never mixed in unmarked — the operator should be able to see
  // that the picker has been widened.
  const lbl = (m: { name: string; offCity?: boolean }) => (m.offCity ? `${m.name} \u00b7 other city` : m.name);
  /* TWO LISTS, because each select injects ITS OWN attached manager. Sharing one list put
   * Manager 1's off-roster person into Manager 2's dropdown as a selectable option. */
  const mgrOpts: [number, string][] = managers.map((m) => [m.id, lbl(m)]);
  const mgrOpts2: [number, string][] = managers2.map((m) => [m.id, lbl(m)]);
  return [
    { key: "name", group: "match", kind: "text", label: "Name", wide: true },
    { key: "fieldId", group: "match", kind: "select", label: "Field", opts: fieldOpts },
    // 1.93, only when the API sends it (match193Fields.ts): absent, there is no box and nothing is sent.
    { key: FIELD_NUMBER_KEY, group: "match", kind: "text", label: FIELD_NUMBER_LABEL, hint: FIELD_NUMBER_HINT, cond: (s) => FIELD_NUMBER_KEY in s },
    { key: "category", group: "match", kind: "select", label: "Category", opts: CATS },
    { key: "type", group: "match", kind: "select", label: "Type", opts: TYPES },
    // A NAMED DROPDOWN, as the drawer had — not a raw id box. A currently-selected id that is NOT
    // in the list stays selected and labelled; it is never blanked, because blanking would report
    // a change nobody made and then save it.
    { key: "managerId", group: "match", kind: "select", label: "Manager 1", opts: mgrOpts },
    { key: "secondManagerId", group: "match", kind: "select", label: "Manager 2", opts: mgrOpts2, hint: "Leave empty if only one" },
    // 1.93 switches, each only when the API sends it: grid cells side by side, the label above, no help text.
    { key: FEATURED_KEY, group: "match", kind: "toggle", label: FEATURED_LABEL, cond: (s) => FEATURED_KEY in s },
    { key: NEW_MATCH_KEY, group: "match", kind: "toggle", label: NEW_MATCH_LABEL, cond: (s) => NEW_MATCH_KEY in s },
    { key: "description", group: "match", kind: "textarea", label: "Description", wide: true },
    { key: "managerIntro", group: "match", kind: "textarea", label: "Manager intro", wide: true },
    { key: "registrationPrice", group: "price", kind: "money", label: "Price" },
    // The discounted price box (matchDiscount.ts): only on an API with discounts, and never on a copy or a new match.
    { key: DISCOUNTED_PRICE_KEY, group: "price", kind: "money", label: DISCOUNTED_PRICE_LABEL, cond: (s) => DISCOUNTED_PRICE_KEY in s },
    { key: "additionalSpotPrice", group: "price", kind: "money", label: "Spot price" },
    { key: "guestCount", group: "price", kind: "number", label: "Guest count", hint: "Spots a player can buy for someone with no account" },
    ...LADDER.map((k, i) => ({ key: k, group: "ladder", kind: "number", label: ["36 h", "24 h", "12 h", "6 h", "3 h"][i] } as Spec)),
    { key: "autoCanceled", group: "auto", kind: "toggle", label: "Auto-cancel", hint: "Cancel automatically if the match has not filled" },
    { key: "autoCanceledMinutes", group: "auto", kind: "number", label: "Auto-cancel minutes", hint: `Minutes before kick-off. Default ${AUTO_CANCEL_DEFAULT_MINUTES}` },
    { key: "minPlayerCount", group: "auto", kind: "number", label: "Min players", hint: "Below this, it cancels" },
    { key: "isFreeMember", group: "auto", kind: "toggle", label: "Free to member", hint: "Members join special events at no charge" },
    { key: "isAutoBump", group: "auto", kind: "toggle", label: "Auto bump to tourney", hint: AUTO_BUMP_HINT_TODAY },
    // 1.93, rendered below Auto bump only on a 4-team or auto-bump match that the API has it for.
    { key: NOT_TOURNAMENT_KEY, group: "auto", kind: "toggle", label: NOT_TOURNAMENT_LABEL, hint: NOT_TOURNAMENT_HINT },
    // These are TOTAL SPOTS for each format, not team sizes, and not three ways of
    // stating one number: maxPlayerCount is what the match holds NOW; the two
    // maxTeamSize fields are what it would hold if it became a 2- or 4-team match
    // (the auto-bump growth path). 0 means that format is unavailable. Rendered
    // with per-side hints by the capacity block below (not renderField).
    { key: "maxTeamSize2Team", group: "auto", kind: "number", label: "Max spots, 2 teams" },
    { key: "maxTeamSize4Team", group: "auto", kind: "number", label: "Max spots, 4 teams" },
    { key: "maxPlayerCount", group: "auto", kind: "number", label: "Capacity now", hint: "Total spots the match holds now. Blank or 0 = special event (no cap)." },
  ];
}

// The three caps are a capacity + a growth path, NOT three views of one number,
// so they are independent by design and we do NOT flag them as "inconsistent"
// (81% of production would trip that — pure noise). We flag ONLY genuine
// contradictions with the current configuration: a match played as N teams whose
// N-team total is 0 (nobody can sign up), or a capacity-now above every available
// format total (it can't fill past the largest format). null/blank is not 0.
function capNum(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function capacityContradiction(state: Data, teamCount: number): string | null {
  const mpc = capNum(state.maxPlayerCount), m2 = capNum(state.maxTeamSize2Team), m4 = capNum(state.maxTeamSize4Team);
  if (teamCount >= 4 && m4 === 0) return "This is a 4-team match, but its 4-team total is 0 (not available) — no one can sign up in the current configuration.";
  if (teamCount < 4 && m2 === 0) return "This is a 2-team match, but its 2-team total is 0 (not available) — no one can sign up in the current configuration.";
  const caps = [m2, m4].filter((c): c is number => c !== null && c > 0);
  if (mpc !== null && mpc > 0 && caps.length > 0 && mpc > Math.max(...caps)) {
    return `Capacity now (${mpc}) is above every available format total (${caps.join(", ")}) — it can't fill past the largest format.`;
  }
  return null;
}


/* THE COUNTED ROSTER ROWS AS THE TEAM-DROP RULE READS THEM (rosterEditModel.teamDropFromRows).
 * Cancelled and WAITING rows are left out (rosterRowCounts): they hold no seat, so they neither
 * block a reduction nor get a DELETE. The fake flag is the API's own (rosterRowIsFake). */
function dropRowsOf(rows: readonly Record<string, unknown>[]): DropRow[] {
  return rows.filter((r) => rosterRowCounts(r as RosterRow)).map((r) => {
    const u = (r.user ?? {}) as Record<string, unknown>;
    const name = [u.firstName, u.lastName].map((x) => String(x ?? "").trim()).filter(Boolean).join(" ");
    return {
      umId: Number(r.id), team: r.team == null ? null : Number(r.team),
      playerNumber: r.playerNumber == null ? null : Number(r.playerNumber),
      name: name || `Player ${String(r.userId ?? r.id)}`, fake: rosterRowIsFake(r as RosterRow),
    };
  });
}

async function authFetch(path: string, init?: RequestInit): Promise<Response> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  return fetch(path, { ...init, headers: { ...(init?.headers ?? {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" }, cache: "no-store" });
}
const money = (cents: unknown) => "$" + (Number(cents ?? 0) / 100).toFixed(2);

/* ONE COMPONENT, TWO MODES — and the switch is deliberately small.
 *
 * EDIT (the Gameday Ops behaviour, unchanged): loads the match by id, start/end render as a
 * disabled input with the sentence they have always carried.
 *
 * CREATE: no match to load. The nine fields POST /admin/matches requires are pre-filled from the
 * SOURCE match, and start/end become REQUIRED inputs that arrive BLANK — a copy carrying last
 * week's date is one careless save away from duplicating a match that already exists.
 *
 * COPY-STEP-TWO: an ordinary edit of the newly created match, with the source's remaining fields
 * overlaid onto `state` so the diff shows them as changed and one save sends them. That is why
 * create can take nine fields and a copy can still carry twenty-one.
 */
export default function MatchEditor({ id, mode = "edit", sourceId, fieldId: fromFieldId, variant = "page", onDirtyChange, veo, onToggleVeo, onCancelLanded, onSaved }: {
  id: string;
  mode?: "edit" | "create";
  /** The match being copied FROM — pre-fills create, and step two's overlay. */
  sourceId?: string | null;
  /** CREATE WITH NO SOURCE: a new match on this field (src/lib/newMatchFromField.ts). Used only
   *  when there is no sourceId — how a city's first match is made. */
  fieldId?: string | null;
  /* ONE COMPONENT, TWO PRESENTATIONS — content identical, chrome different.
   *
   * page   the Gameday Ops route: its own header, a full-bleed background, a save bar fixed to
   *        the viewport.
   * panel  inside Master Schedule's drawer, which already supplies a header (sibling arrows,
   *        close, the production framing). So panel mode drops this component's own header,
   *        stops claiming the viewport, and makes the save bar STICKY WITHIN the panel instead
   *        of fixed across the screen — which is the only thing that genuinely could not work
   *        unchanged. No logic, no field and no validation differs between them.
   */
  variant?: "page" | "panel";
  /** Panel mode reports dirtiness up so the drawer can block week-nav and card-switching. */
  onDirtyChange?: (dirty: boolean) => void;
  /* A SAVE THAT LANDED, reported up with the fields a grid draws, so the surface holding this
   * panel can patch its one card instead of refetching. This prop did not exist: MatchDrawer
   * declared an onSaved and had nothing to call it from, so the patch path below it had never
   * run once — a save left both grids showing the old values. */
  onSaved?: (id: number, patch: SavedPatch) => void;
  /* VEO COVERAGE, MOVED IN FROM THE DRAWER. Camera intent is a Clubhouse concept, not a MatchDay
   * one: it posts to /api/veo/intent and is NOT part of the match PUT — a separate call, exactly
   * as it was. The caller owns the value because it also owns the card badge that has to update;
   * the editor owns the control and the wording. */
  veo?: boolean;
  onToggleVeo?: (next: boolean) => void;
  /* A CANCEL THAT LANDED, reported up so the surface holding this panel can refresh itself. ONLY
   * on landed: NOT APPLIED and UNKNOWN leave the caller's screen exactly as it was, with the
   * message still on it. */
  onCancelLanded?: () => void;
}) {
  const { appUser } = useAuth();
  const router = useRouter();
  const canEdit = canEditMatches(appUser); // courtesy gate; the server write path holds
  // Back to wherever we came from (Gameday Ops / Master Schedule), Gameday Ops on a direct
  // load. Same control as the roster screen.
  const goBack = () => {
    if (typeof window !== "undefined" && window.history.length > 1) router.back();
    else router.push("/match-ops/gameday");
  };
  const [fields, setFields] = useState<FieldRow[]>([]);
  // THE ROUTE HAS ALWAYS RETURNED THESE; this component simply never read them, and rendered
  // managerId as a raw id box while the drawer showed a name dropdown. The drawer's body is gone,
  // so reading them here is what keeps that capability alive.
  const [managers, setManagers] = useState<{ id: number; name: string }[]>([]);
  const [managersAll, setManagersAll] = useState<{ id: number; name: string }[]>([]);
  /* MANAGER CHANGES DO NOT RIDE ALONG ON "SAVE". This write decides who Manager Pay pays, so it
   * stops here first and names the person, the match and the amount. */
  const [mgrConfirm, setMgrConfirm] = useState<string[] | null>(null);
  const [players, setPlayers] = useState<Data[]>([]);
  const [meta, setMeta] = useState<Data | null>(null); // read-only bits (start/end, teams, isCancelled, occupancy)
  const [loaded, setLoaded] = useState<Data | null>(null);
  const [state, setState] = useState<Data | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "err" | "warn"; text: string } | null>(null);
  /* CANCEL USES THE SHARED HOOK — the same one Gameday Ops' drawer calls. This panel used to
   * render a red "Confirm cancel" that fired nothing and admitted it in a footnote. A second
   * implementation of a write that texts players and credits accounts is the worst possible place
   * for drift, so there is one: useCancelMatch. */

  const mgrNameOf = (id: unknown) => managerNameIn([...managers, ...managersAll], id);
  /* THE CURRENT MANAGER IS ALWAYS AN OPTION — the same call the drawer makes, not a second
   * mechanism. Before this, an off-roster manager reached the select only through renderField's
   * generic "id N — not in this list" fallback: the right OUTCOME by a different route, with a
   * different label, and with pickerOptions' offCity flag never set. Measured on 17467 before the
   * change — value="74440", selectedIndex=1 of 15, nothing on the wire for a blind Save — so this
   * fixes a divergence, NOT a live mis-assignment. */
  const mgrPick = useMemo(() => pickerOptions(managers, managersAll, false,
    state?.managerId == null ? null
      : { id: Number(state.managerId), name: managerNameIn([...managers, ...managersAll], state.managerId) }),
    [managers, managersAll, state?.managerId]);
  const mgrPick2 = useMemo(() => pickerOptions(managers, managersAll, false,
    state?.secondManagerId == null ? null
      : { id: Number(state.secondManagerId), name: managerNameIn([...managers, ...managersAll], state.secondManagerId) }),
    [managers, managersAll, state?.secondManagerId]);
  const CATS = useMatchCategories(FULL_EDITOR_ENV, CAT_LABELS);
  const catsKey = CATS.map(([v]) => v).join(",");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const FIELDS = useMemo(() => specs(fields, mgrPick, mgrPick2, CATS), [fields, mgrPick, mgrPick2, catsKey]);

  const ingest = useCallback((m: Data) => {
    const ed: Data = {};
    /* THE TWO PRICE BOXES, NOT THE WIRE (matchDiscount.ts priceView). registrationPrice in this form is the
     * PRICE box: the normal price, also on a match with a discount, where the API's registrationPrice is the
     * discounted one. So a copy made from this form starts at the normal price. The discounted price box
     * exists only when editing a match on an API that has discounts: a copy and a new match have none. */
    const pv = priceView(m);
    for (const k of EDITABLE_KEYS) ed[k] = (k === "registrationPrice" ? pv.registrationPrice : m[k]) ?? (TOGGLE.has(k) ? false : null);
    if (mode === "edit" && hasDiscountSupport(m)) ed[DISCOUNTED_PRICE_KEY] = pv.discountedPrice;
    // 1.93's Not a tournament, field number and Featured: only when the API sent them (present or absent, never seeded)
    for (const k of present193(m)) ed[k] = m[k];
    setLoaded(ed); setState(JSON.parse(JSON.stringify(ed)));
    setMeta({ id: m.id, startDate: m.startDate, endDate: m.endDate, isCancelled: m.isCancelled, teams: m.teams, fieldTitle: m.fieldTitle, cityName: m.cityName, occupancy: m.occupancy, maxPlayerCount: m.maxPlayerCount,
      // The free first match switch, read-only here; a Copy match carries it (matchEditModel.ts firstMatchFreeOnCreate).
      ...(hasFirstMatchFree(m) ? { [FIRST_MATCH_FREE_KEY]: m[FIRST_MATCH_FREE_KEY] } : {}),
      // 1.93, read-only and PRESENT OR ABSENT (route pickMatch): absent = not on this backend yet
      // plus the match's own notes, which a Copy match carries (match193Fields.ts editorMeta193)
      ...editorMeta193(m) });
    // THE INVERTED-PAIR GUARD. A match whose end is on or before its start is reachable — the
    // server does not validate it — so both inputs are HELD and the reason is shown. Editing a
    // broken pair would rewrite it from a duration that is negative.
    const si = String(m.startDate ?? ""), ei = String(m.endDate ?? "");
    const bad = si && ei ? isInvertedPair(si, ei) : false;
    setInverted(bad);
    setDDate(si ? wallDate(si) : "");
    setDTime(si ? wallTime(si) : "");
  }, [mode]);

  // CREATE MODE'S OWN DATE STATE. Deliberately NOT part of `state`: the twenty-one editable keys
  // are the PUT's business, and these two belong only to the create call.
  const [startAt, setStartAt] = useState("");
  const [endAt, setEndAt] = useState("");
  const [dateErr, setDateErr] = useState<string | null>(null);
  // EDIT MODE'S DATE AND TIME. UI-only, exactly as the drawer models them: they collapse into the
  // startDate/endDate PAIR on save so a time move cannot silently change a match's length.
  const [dDate, setDDate] = useState("");
  const [dTime, setDTime] = useState("");
  const [inverted, setInverted] = useState(false);
  const [created, setCreated] = useState<{ id: number; outcome: string } | null>(null);
  /* COVER PHOTO ON CREATE AND COPY (NewMatchCoverPicker). null = the field's Default. Sent as its own write
   * once the create has LANDED; its result is shown on the new match's page. */
  const [coverPick, setCoverPick] = useState<number | null>(null);
  const [coverNote, setCoverNote] = useState<{ line: string; ok: boolean } | null>(null);
  useEffect(() => { if (mode === "edit") setCoverNote(takeNewMatchCover(id)); }, [mode, id]);
  // A cover belongs to one field: a new field starts back on Default (the picker re-offers a copy's source cover).
  useEffect(() => { if (mode === "create") setCoverPick(null); }, [mode, state?.fieldId]);
  const applyCreatedCover = async (newId: number) => {
    if (coverPick == null) return;
    const r = await coversWrite(`/api/covers/matches/${newId}`, { method: "PUT", json: { coverId: coverPick } }, "the cover photo");
    rememberNewMatchCover(newId, r.line, r.verdict === "LANDED");
  };
  const [dupe, setDupe] = useState<{ id: number; name: string } | null>(null);

  const load = useCallback(async () => {
    setLoadErr(null); setMsg(null);
    // In CREATE mode there is nothing at `id` yet — the source match is what gets read, and only
    // to pre-fill. Nothing is written until Save.
    const readId = mode === "create" ? sourceId : id;
    /* FROM A FIELD: the template route answers in the detail route's shape, so everything below
     * loads it unchanged. */
    const fromField = mode === "create" && !sourceId && !!fromFieldId;
    if (!readId && !fromField) { setLoadErr("No source match to copy from."); return; }
    const res = await authFetch(fromField
      ? `/api/matchday/${FULL_EDITOR_ENV}/matches/template?fieldId=${encodeURIComponent(String(fromFieldId))}`
      : `/api/matchday/${FULL_EDITOR_ENV}/matches/${readId}`);
    const json = await res.json().catch(() => ({}));
    if (!res.ok) { setLoadErr(json?.error ?? `HTTP ${res.status}`); return; }
    setFields(json.fields ?? []); setManagers(json.managers ?? []); setManagersAll(json.managersAllCities ?? []);
    setPlayers(mode === "create" ? [] : (json.players ?? []));
    ingest(json.match);

    /* STEP TWO OF A COPY. The create call could carry only nine fields, so the rest arrive here:
     * the source's editable values are overlaid onto `state` (never onto `loaded`), which makes
     * them show up as UNSAVED CHANGES in the diff the editor already renders. One Save sends them
     * through the PUT that has always worked.
     *
     * EVERY editable key is overlaid, not a hand-listed subset. The nine that create already
     * carried will equal what came back and simply will not appear in the diff — so the list
     * cannot drift out of step with what create sends. */
    if (mode === "edit" && sourceId) {
      try {
        const sres = await authFetch(`/api/matchday/${FULL_EDITOR_ENV}/matches/${sourceId}`);
        const sjson = await sres.json().catch(() => ({}));
        if (sres.ok && sjson?.match) {
          const src = sjson.match as Data;
          setState((cur) => {
            if (!cur) return cur;
            const next: Data = { ...cur };
            for (const k of EDITABLE_KEYS) {
              /* EXCEPT THE FAKE LADDER. The copy was created on the default ladder (copyMatch.ts);
               * overlaying the source's rungs here would stage the old ladder as a change and put it
               * back on Save. */
              if (RUNG_KEYS.includes(k)) continue;
              // The source's NORMAL price, never its discounted one: a copy has no discount (matchDiscount.ts).
              /* The old 75 minute auto-cancel does not travel in a US city (copiedAutoCancelMinutes): step one
               * created the copy at 60, so the source's 75 must not be staged here and put back on Save. */
              const v = k === "registrationPrice" ? priceView(src).registrationPrice
                : k === "autoCanceledMinutes" ? copiedAutoCancelMinutes(src[k], src.cityName) : src[k];
              next[k] = v ?? (TOGGLE.has(k) ? false : null);
            }
            for (const k of copied193(src)) if (k in next) next[k] = src[k];
            return next;
          });
          /* THE FREE FIRST MATCH SWITCH travelled with the create (step one); a copy that did not keep it is said. */
          const ffmLost = hasFirstMatchFree(src) && json.match?.[FIRST_MATCH_FREE_KEY] !== src[FIRST_MATCH_FREE_KEY];
          setMsg({ kind: "warn", text:
            `Match ${id} was created. These are the copied settings from match ${sourceId}, NOT SAVED YET — ` +
            `press Save to apply them.` +
            (ffmLost ? ` Its free first match is ${json.match?.[FIRST_MATCH_FREE_KEY] ? "on" : "off"} but match ${sourceId}'s is ${src[FIRST_MATCH_FREE_KEY] ? "on" : "off"}: change it in the match panel.` : "") });
        } else {
          // STEP ONE LANDED AND STEP TWO COULD NOT EVEN READ THE SOURCE. Say which half landed.
          setMsg({ kind: "warn", text:
            `Match ${id} WAS created, but the source match ${sourceId} could not be read, so none of its ` +
            `other settings were copied. The match exists with defaults — edit it here.` });
        }
      } catch {
        setMsg({ kind: "warn", text:
          `Match ${id} WAS created. Copying the remaining settings from ${sourceId} failed — the match ` +
          `exists with defaults and this editor is open on it.` });
      }
    }
    if (mode === "edit") {
      const na = takeNotApplied(id);
      if (na) setMsg((m) => (m ? { kind: "warn", text: m.text + na } : { kind: "warn", text: `Match ${id} was created.${na}` }));
    }
    if (mode === "create") {
      // THE COPY ARRIVES WITHOUT A DATE, ON PURPOSE. Everything else is the source's — except the
      // fake ladder, which starts on the default (fixed values, capped at capacity) and stays editable.
      const ladder = defaultLadder(json.match?.maxPlayerCount);
      if (ladder) setState((cur) => (cur ? { ...cur, ...ladder } : cur));
      /* ...and except the old 75 minute auto-cancel in a US city, which shows and sends as 60. A new match on
       * a field has no source and is already on the default, so this changes nothing there. */
      setState((cur) => (cur ? { ...cur, autoCanceledMinutes: copiedAutoCancelMinutes(cur.autoCanceledMinutes, json.match?.cityName) } : cur));
      setStartAt(""); setEndAt("");
      setMeta((m) => ({ ...(m ?? {}), id: null, startDate: null, endDate: null }));
    }
  }, [id, mode, sourceId, fromFieldId, ingest]);
  useEffect(() => { void load(); }, [load]);

  // HAS THE DATE OR TIME MOVED? Compared against the loaded wall-clock values via wallDate and
  // wallTime — never by constructing a Date from them, because the "Z" they carry is a lie and
  // parsing it re-shifts the clock into the viewer's zone. (Phrased without the literal call so
  // walltime-guard-test's source scan does not flag this comment as the very thing it warns about
  // — the guard is deliberately literal, and it caught this text on the first run.)
  /* MOVED IN FROM THE DRAWER — both of these existed ONLY there, and swapping the drawer's body
   * for this component would have deleted them from the product.
   *
   * TIMEZONE SHIFT: moving a match to a field in another zone keeps the clock reading and changes
   * the real instant. That warning belongs wherever the field can be changed alongside a time —
   * which, now that dates are editable here, is this component.
   *
   * DELETED MANAGER: a managerId pointing at a deleted account is KEPT exactly as loaded, never
   * blanked — blanking would report a change nobody made and then save it. */
  const tzWarn = useMemo(() => {
    if (!state || !loaded) return null;
    const from = fields.find((f) => f.id === Number(loaded.fieldId))?.city ?? (meta?.cityName as string | undefined);
    const to = fields.find((f) => f.id === Number(state.fieldId))?.city;
    return tzShift(from, to);
  }, [state, loaded, fields, meta]);

  const deletedManagers = useMemo(() => {
    const out: string[] = [];
    const named = (v: unknown) => typeof v === "string" && v.trim().length > 0;
    for (const [key, label] of [["managerId", "Manager"], ["secondManagerId", "Second manager"]] as const) {
      const id = Number(loaded?.[key] ?? 0);
      if (!id) continue;
      // In the list => resolvable. Absent => deleted or unresolved.
      const known = (managers as { id: number; name?: string }[]).some((x) => Number(x.id) === id && named(x.name));
      if (!known) out.push(label);
    }
    return out;
  }, [loaded, managers]);

  const dateMoved = useMemo(() => {
    if (mode !== "edit" || inverted || !meta?.startDate) return false;
    const si = String(meta.startDate);
    return (dDate !== "" && dDate !== wallDate(si)) || (dTime !== "" && dTime !== wallTime(si));
  }, [mode, inverted, meta, dDate, dTime]);

  /* TEAM COUNT MOVED. teamNumbers is WRITE_ONLY on the route (accepted on a PUT, absent from the
   * GET), so it is not in EDITABLE_KEYS and diffKeys can never see it. It is compared against the
   * STORED count — meta.teams.length — exactly as the date pair is compared against meta. */
  const teamsMoved = useMemo(() => {
    const staged = state?.teamNumbers;
    if (staged == null) return false;
    const stored = Array.isArray(meta?.teams) ? (meta!.teams as unknown[]).length : 0;
    return Number(staged) !== stored;
  }, [state, meta]);

  const changedKeys = useMemo(() => {
    if (!state || !loaded) return [];
    /* Plus the 1.93 keys this match carries. Not a tournament counts only while it is shown (4 teams,
     * or auto bump on), so the diff never sends a switch the operator can no longer see. */
    const stagedTeams = state.teamNumbers == null ? (Array.isArray(meta?.teams) ? (meta!.teams as unknown[]).length : 0) : Number(state.teamNumbers);
    const extra = present193(loaded).filter((k) => k !== NOT_TOURNAMENT_KEY || notTournamentShown(stagedTeams, state.isAutoBump));
    // ...and the discounted price box, when this match has one (matchDiscount.ts).
    const keys = diffKeys([...EDITABLE_KEYS, ...extra, ...(DISCOUNTED_PRICE_KEY in loaded ? [DISCOUNTED_PRICE_KEY] : [])], loaded, state);
    // THE PAIR IS ONE CHANGE TO A READER AND TWO KEYS TO THE API. Both are listed so the diff the
    // user reads is the request that is sent — the route refuses one without the other.
    const withDate = dateMoved ? [...keys, "startDate", "endDate"] : keys;
    return teamsMoved ? [...withDate, "teamNumbers"] : withDate;
  }, [state, loaded, meta, dateMoved, teamsMoved]);

  // THE PAYLOAD — the same key set the diff shows. Shared pick() with the drawer.
  const payload = useMemo(() => {
    // teamNumbers rides through pick() like any other staged key — it is in changedKeys above.
    /* The two price boxes become the body's price keys (matchDiscount.ts priceWire): a match with a discount
     * is never sent registrationPrice, and a save that touched neither box names no price at all. */
    const p = priceWire(pick(state ?? {}, changedKeys.filter((k) => k !== "startDate" && k !== "endDate")), loaded?.[DISCOUNTED_PRICE_KEY] != null);
    if (dateMoved && meta?.startDate && meta?.endDate) {
      const newStart = buildStartDate(dDate, dTime);
      p.startDate = newStart;
      // DURATION PRESERVED, to the minute: the end moves by exactly what the start moved.
      p.endDate = shiftedEndDate(String(meta.startDate), String(meta.endDate), newStart);
    }
    return p;
  }, [changedKeys, state, loaded, dateMoved, dDate, dTime, meta]);
  // A discounted price must be above $0 and below the price; said beside the box, and Save waits for it.
  const discountErr = state && DISCOUNTED_PRICE_KEY in state ? discountError(state.registrationPrice, state[DISCOUNTED_PRICE_KEY]) : null;

  // THE DRAWER BLOCKS week-nav and card-switching while edits pend, so dirtiness is reported up.
  useEffect(() => { onDirtyChange?.(changedKeys.length > 0); }, [changedKeys.length, onDirtyChange]);

  const fmt = (k: string, v: unknown) => TOGGLE.has(k) || k === NOT_TOURNAMENT_KEY || k === FEATURED_KEY || k === NEW_MATCH_KEY ? (v ? "on" : "off")
    : MONEY.has(k) ? money(v)
    : k === "category" ? (CATS.find((c) => c[0] === v)?.[1] ?? String(v))
    : k === "type" ? (TYPES.find((c) => c[0] === v)?.[1] ?? String(v))
    : k === "fieldId" ? (fields.find((f) => f.id === v)?.title ?? String(v))
    : v === null || v === undefined || v === "" ? "—" : String(v);

  const set = (k: string, v: unknown) => setState((s) => ({ ...(s as Data), [k]: v }));
  /* A NEW MATCH SET TO 12 v 12 GETS ITS TOURNAMENT NUMBERS (newMatchFromField.ts tournamentPrefill): 24, 28
   * and 40 into the boxes that are still empty. Only on a new match from a field, and only when Capacity
   * now changes to 24, so a box the operator then clears stays cleared. */
  const prefillCapacity = mode === "create" && !sourceId && !!fromFieldId ? state?.maxPlayerCount : undefined;
  useEffect(() => {
    if (prefillCapacity === undefined) return;
    setState((s) => {
      if (!s) return s;
      const w = tournamentPrefill(s);
      return Object.keys(w).length ? { ...s, ...w } : s;
    });
  }, [prefillCapacity]);
  /* MIN PLAYERS, 4 TEAMS (1.93): MatchDay's own words when it refuses the tournament numbers on a save or a
   * create. Cleared by the next attempt and by any change to the three numbers its rule reads. */
  const [min4Err, setMin4Err] = useState<string | null>(null);
  const min4Sig = `${state?.[MIN_PLAYERS_4_KEY] ?? ""}|${state?.maxTeamSize2Team ?? ""}|${state?.maxTeamSize4Team ?? ""}`;
  useEffect(() => { setMin4Err(null); }, [min4Sig]);
  /** A refused write's message: MatchDay's sentence for a tournament-number refusal (also put under the box), else as before. */
  const refusalText = (json: Data | null | undefined, status: number): string => {
    const tm = typeof json?.matchdayCode === "string" && json.matchdayCode.startsWith("TOURNAMENT_") && typeof json?.matchdayMessage === "string" ? json.matchdayMessage : null;
    if (tm) { setMin4Err(tm); return `${tm} Nothing was saved.`; }
    return (json?.error as string | undefined) ?? `HTTP ${status}`;
  };

  /* NOTHING IS OPEN BY DEFAULT. Shut, the drawer is a readable summary of the match; open, it is
   * the editor it always was. */
  const [openSec, setOpenSec] = useState<Record<string, boolean>>({});
  const toggleSec = (k: string) => setOpenSec((o) => ({ ...o, [k]: !o[k] }));
  /* WHICH LONG FIELDS ARE OPEN. Neither renders a textarea until asked — Description and Manager
   * intro were ~130px of blank box each on a match that has neither. */
  const [openLong, setOpenLong] = useState<Record<string, boolean>>({});

  /* ── THE CHANGE LIST, AS ROWS ─────────────────────────────────────────────────────────────────
   * ONE LIST STILL DRIVES BOTH the panel and the request body — this shapes changedKeys for
   * reading, it does not decide what is sent. payload above is unchanged.
   *
   * THE BUG THIS FIXES. changedKeys appends "startDate" and "endDate" when the date moves, but
   * specs() defines neither, so FIELDS.find(...)?.label was undefined and fmt() returned "—" for
   * both sides — `loaded` carries the dates in meta, not in state. The panel whose whole job is to
   * say what is about to change rendered "— → —" for the date and the time, which are the two most
   * edited fields on a schedule.
   *
   * endDate IS NOT A ROW. It moves because the start moved — the duration is preserved to the
   * minute — so it is a clause on the Start row rather than a fourth change nobody made. */
  const diffRows = useMemo(() => {
    if (!state || !loaded) return [] as { key: string; label: string; from: string; to: string; note?: string }[];
    const rows: { key: string; label: string; from: string; to: string; note?: string }[] = [];
    for (const k of changedKeys) {
      if (k === "startDate" || k === "endDate") continue;   // handled as one pair below
      if (k === "teamNumbers") { rows.push({ key: k, label: "Teams", from: String(Array.isArray(meta?.teams) ? (meta!.teams as unknown[]).length : 0), to: String(state[k] ?? "") }); continue; }
      if (k === MIN_PLAYERS_4_KEY) { const sh = (v: unknown) => (v == null || v === "" ? "empty (no tournament)" : String(v)); rows.push({ key: k, label: MIN_PLAYERS_4_LABEL, from: sh(loaded[k]), to: sh(state[k]) }); continue; }
      rows.push({ key: k, label: FIELDS.find((f) => f.key === k)?.label ?? k, from: fmt(k, loaded[k]), to: fmt(k, state[k]) });
    }
    if (dateMoved && meta?.startDate) {
      const si = String(meta.startDate);
      const oldDate = wallDate(si), oldTime = wallTime(si);
      if (dDate && dDate !== oldDate) {
        rows.push({ key: "startDate", label: "Date", from: dayLabel(oldDate), to: dayLabel(dDate) });
      }
      if (dTime && dTime !== oldTime) {
        // THE CONSEQUENCE, STATED. The end moves with the start and the match keeps its length —
        // that is a fact the operator did not type and would otherwise have to infer.
        const newEnd = meta.endDate ? wallTime(shiftedEndDate(si, String(meta.endDate), buildStartDate(dDate || oldDate, dTime))) : null;
        rows.push({
          key: "startTime", label: "Start", from: hhmm12(oldTime), to: hhmm12(dTime),
          note: newEnd ? `Ends ${hhmm12(newEnd)} — the match keeps its ${matchLengthLabel(si, String(meta.endDate))} length.` : undefined,
        });
      }
    }
    return rows;
  }, [changedKeys, state, loaded, FIELDS, dateMoved, meta, dDate, dTime]);


  /* ABOVE THE EARLY RETURNS. A hook after `if (!state) return …` runs on some renders and not
   * others, and React refuses: "Rendered more hooks than during the previous render." This is the
   * same trap the drawer's memos hit when they sat below `if (!orig) return`. */
  /* CREDIT EVERYONE WHO PAID — the manager-no-show case, and a sibling of the cancel rather than a
   * variant of it. Cancelling already credits and texts everybody; this is for the match that
   * happened. The route refuses it on a cancelled match, so they can never both run. */
  const creditAll = useCreditEveryone({ env: FULL_EDITOR_ENV, matchId: id });
  // COURTESY GATES ONLY — the route holds both, read fresh from the database, per player.
  const canCredit = can(appUser as never, "editCredits", appUser?.email);
  const canText = can(appUser as never, "sendMessages", appUser?.email);
  /* ON A CANCELLED MATCH, ASK ONCE — the refusal has to say WHAT the cancel already credited and to
   * how many, and those numbers only exist in the dry run. It is a read; nothing is written. */
  const cancelledNow = meta?.isCancelled === true;
  useEffect(() => {
    if (cancelledNow && canCredit && !creditAll.preview && !creditAll.busy) void creditAll.open();
    // creditAll's identity is stable per render; open() is guarded by its own busy flag.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cancelledNow, canCredit]);
  const cancel = useCancelMatch({
    env: FULL_EDITOR_ENV, matchId: id, source: "Master Schedule panel · cancel",
    authHeaders: async () => {
      const { data } = await supabase.auth.getSession();
      const t = data.session?.access_token;
      return t ? { Authorization: `Bearer ${t}` } : null;
    },
    onCancelled: async (landed) => { await load(); if (landed) onCancelLanded?.(); },
  });

  if (loadErr) return <div style={{ padding: 24, fontFamily: "system-ui" }}><h1>Match {id}</h1><p style={{ color: "#A83120" }}>Couldn’t load: {loadErr}</p></div>;
  if (!state || !loaded || !meta) return <div style={{ padding: 24, fontFamily: "system-ui", color: "#5C6B62" }}>Loading match {id}…</div>;

  const groupCount = (g: Spec["group"]) => changedKeys.filter((k) => FIELDS.find((f) => f.key === k)?.group === g).length;
  /* THE DEFAULT FOR THIS MATCH'S CAPACITY, and whether the match is already on it. There is no
   * "these should descend" warning: the ladder is not required to be monotonic (a 3h rung above
   * the earlier ones strips fakes near kickoff), and the match panel has no such check either. */
  const defLadder = defaultLadder(state.maxPlayerCount);
  const onDefault = !!defLadder && LADDER.every((k) => state[k] !== "" && state[k] != null && Number(state[k]) === defLadder[k]);
  /* THE STORED TEAM COUNT, not a guess between two. This read `>= 4 ? 4 : 2`, so every 3-team
   * match was reported as 2 — production 18136 is 3 × 6 and this panel said "18 total, 9 a side".
   * 28 of 711 non-cancelled matches over 8 weeks run 3 teams, so 3 is not a corner case. */
  const originTeams = Array.isArray(meta.teams) ? (meta.teams as unknown[]).length : 0;
  /* THE STAGED COUNT. teamNumbers is WRITE_ONLY on the route — accepted on a PUT, absent from the
   * GET — so it cannot be diffed out of `loaded` the way every other field is. It rides the same
   * explicit route the start/end pair does: appended to changedKeys and set on the payload when
   * it differs from the stored value. */
  const teamCount = state.teamNumbers == null ? originTeams : Number(state.teamNumbers);
  const capacityNow = capNum(state.maxPlayerCount) ?? 0;
  const perTeamNow = teamCount > 0 && capacityNow % teamCount === 0 ? capacityNow / teamCount : null;
  const shapeErr = teamShapeError(capacityNow, teamCount);
  /* STRANDED ON A REMOVED TEAM (docs/matchday-api-facts.md, 2026-12-14). MatchDay leaves every row
   * on a removed team where it was, so a reduction takes the fakes there off in the same save and
   * refuses while a real player is there. The same rule as the match panel, off the rows this editor
   * already loaded; save() re-reads them before acting. */
  const drop = mode === "edit" ? teamDropFromRows(dropRowsOf(players as Record<string, unknown>[]), originTeams, teamCount) : null;
  const dropErr = drop?.error ?? null;
  /* SWITCHING MODE CARRIES THE CAPACITY WITH IT — the whole point of teamCountWrites. Staging the
   * count alone is what put a match into 4-team mode reading a rung nobody had set. A capacity
   * that does not divide has no honest per-team figure to carry, so it is left exactly as stored
   * rather than reshaped behind the operator. */
  /* THE SAVED CEILING FOR A TEAM COUNT, off the staged values so a rung edited earlier in this
   * session counts. null for 3 teams, which the API models no rung for. */
  const rungValue = (count: number): number | null => {
    const k = rungKeyFor(count);
    if (!k) return null;
    return capNum(state[k]);
  };
  const stageTeams = (target: number) => {
    set("teamNumbers", target);
    if (perTeamNow == null) return;
    // The DESTINATION rung rides along: teamCountWrites raises a stale one and leaves a deliberate
    // ceiling alone, so switching mode cannot throw away a 4-team max somebody set.
    const writes = teamCountWrites(target, perTeamNow, rungValue(target));
    for (const [k, v] of Object.entries(writes)) set(k, v);
  };
  /* SPOTS PER TEAM SETS THE CAPACITY, NOT THE CEILING — the same rule as Match panel, through the
   * same function. It used to write the rung too, which turned a capacity edit into "and discard
   * the auto-bump max". */
  const setPerTeam = (per: number) => {
    if (per < 1) return;
    // At 5 a side the format total comes down with the size when it held no room to grow (rungForSize).
    const key = rungKeyFor(teamCount);
    const keepRung = rungForSize(per, key ? capNum(loaded?.[key]) : null, capNum(loaded?.maxPlayerCount) ?? 0) != null;
    const writes = teamCountWrites(teamCount, per, keepRung ? rungValue(teamCount) : null);
    for (const [k, v] of Object.entries(writes)) set(k, v);
  };
  const capContradiction = capacityContradiction(state, teamCount);

  // Blank/NaN numeric → empty box. A cleared numeric input stays "" in state, which
  // fieldChanged treats as no change, so it never reaches the diff or the body.
  const blank = (v: unknown) => v === "" || v == null || (typeof v === "number" && Number.isNaN(v));

  // A capacity input + its per-side hint. divisor = teams the total is split across
  // (teamCount for capacity-now, 2 or 4 for the format totals). 0 = not available.
  const capField = (key: string, label: string, divisor: number, zeroMsg: string, disabled = false) => {
    const dirty = fieldChanged(key, loaded[key], state[key]);
    const n = capNum(state[key]);
    /* THE TOTAL, STATED THE WAY MATCH PANEL STATES IT. These are TOTALS, not team sizes — the
     * standing trap: a "10 × 10" control sends 20. The 2-team rung reads "9 v 9 = 18 spots" and
     * the 4-team rung "4 × 9 = 36 spots", so the total is always the number on the right of the
     * equals sign and can never be mistaken for the per-side figure. Capacity-now keeps the
     * "N total, M a side" form because its divisor is the match's OWN team count, which is 3 as
     * often as it is 2 and has no v-notation. */
    const per = Math.round((n ?? 0) / divisor);
    const hint = n === null ? "—"
      : n === 0 ? zeroMsg
      : key === "maxTeamSize2Team" ? `${per} v ${per} = ${n} spots`
      : key === "maxTeamSize4Team" ? `4 × ${per} = ${n} spots`
      : `${n} total, ${Math.round((n / divisor) * 10) / 10} a side`;
    return (
      <div className={`f${dirty ? " dirty" : ""}`} key={key} data-f={key}>
        <label>{label}</label>
        <input type="number" data-testid={`in-${key}`} value={blank(state[key]) ? "" : String(state[key])} disabled={disabled}
          onChange={(e) => set(key, e.target.value === "" ? (NULLABLE_NUM.has(key) ? null : "") : Number(e.target.value))} />
        <span className="hint" data-testid={`perside-${key}`}>{hint}</span>
      </div>
    );
  };

  /* ── WHAT A SHUT SECTION SAYS ─────────────────────────────────────────────────────────────────
   * The current values, never a list of what the section contains. Same rule as the folded field
   * chips: state what IS set. A summary that read "price, spot price, guests" would tell an
   * operator nothing they could not guess from the heading. */
  const nz = (v: unknown) => v !== null && v !== undefined && v !== "" && Number(v) !== 0;
  const sumWhen = meta?.startDate
    ? `${dayLabel(dDate || wallDate(String(meta.startDate)))} \u00b7 ${hhmm12(dTime || wallTime(String(meta.startDate)))}${meta.endDate ? ` \u2013 ${hhmm12(wallTime(String(meta.endDate)))}` : ""}`
    : "not set";
  const sumMatch = [
    fields.find((f) => f.id === Number(state.fieldId))?.title,
    typeof state[FIELD_NUMBER_KEY] === "string" && String(state[FIELD_NUMBER_KEY]).trim() ? `field ${String(state[FIELD_NUMBER_KEY]).trim()}` : null,
    CATS.find((c) => c[0] === state.category)?.[1],
    state[FEATURED_KEY] === true ? "featured" : null,
    state[NEW_MATCH_KEY] === true ? "new match" : null,
    mgrPick.find((m) => m.id === Number(state.managerId))?.name,
  ].filter(Boolean).join(" · ") || "not set";
  const sumMoney = [
    // BLANK IS NOT FREE. A new match arrives with no price, and "free" there would read as a decision.
    blank(state.registrationPrice) ? "price not set" : nz(state.registrationPrice) ? money(state.registrationPrice) : "free",
    blank(state[DISCOUNTED_PRICE_KEY]) ? null : `${money(state[DISCOUNTED_PRICE_KEY])} discounted`,
    nz(state.additionalSpotPrice) ? `${money(state.additionalSpotPrice)} spot` : "no spot price",
    `${Number(state.guestCount ?? 0)} guest${Number(state.guestCount ?? 0) === 1 ? "" : "s"}`,
  ].filter((x) => x !== null).join(" · ");
  const sumSpots = LADDER.map((k) => (blank(state[k]) ? "—" : String(state[k]))).join(" → ");
  const sumAuto = [
    state.autoCanceled
      ? `Cancels ${Number(state.autoCanceledMinutes ?? 0)} min out under ${Number(state.minPlayerCount ?? 0)}`
      : "No auto-cancel",
    state.isFreeMember ? "free to members" : null,
    state.isAutoBump ? "bumps to tourney" : null,
    state[NOT_TOURNAMENT_KEY] === true ? "not a tournament" : null,
  ].filter(Boolean).join(" · ");
  const sumCapacity = [
    `${Number(state.maxPlayerCount ?? 0)} total`,
    nz(state.maxTeamSize2Team) ? `2 teams \u00d7 ${Math.floor(Number(state.maxTeamSize2Team) / 2)}` : null,
  ].filter(Boolean).join(" · ");

  const renderField = (f: Spec) => {
    if (f.cond && !f.cond(state)) return null;
    const dirty = fieldChanged(f.key, loaded[f.key], state[f.key]);
    const cls = `f${dirty ? " dirty" : ""}${f.wide ? " wide" : ""}`;
    const lbl = <label>{f.label}{f.hint ? <span className="hint">{f.hint}</span> : null}</label>;
    let ctl: React.ReactNode;
    if (f.kind === "select") ctl = (
      <select data-k={f.key} data-testid={`in-${f.key}`} value={String(state[f.key] ?? "")}
        onChange={(e) => set(f.key, e.target.value === "" ? null
          : (f.key === "fieldId" || f.key === "managerId" || f.key === "secondManagerId") ? Number(e.target.value)
          : e.target.value)}>
        {/* A NULLABLE SELECT NEEDS A WAY BACK TO NONE. Manager 2 is legitimately empty. */}
        {NULLABLE_NUM.has(f.key) && <option value="">— none —</option>}
        {/* THE CURRENT VALUE ALWAYS HAS AN OPTION, EVEN IF THE LIST HAS NEVER HEARD OF IT.
            Without this a managerId pointing at a deleted account silently becomes whichever id
            happens to be first — a change nobody made, saved on the next press. The drawer had
            this and porting the dropdown without it reintroduced exactly that bug; the assertion
            that caught it is the one kept from verify-schededit. */}
        {state[f.key] != null && String(state[f.key]) !== "" &&
          !(f.opts ?? []).some(([v]) => String(v) === String(state[f.key])) && (
          <option value={String(state[f.key])}>id {String(state[f.key])} — not in this list</option>
        )}
        {(f.opts ?? []).map(([v, l]) => <option key={String(v)} value={String(v)}>{l}</option>)}
      </select>
    );
    /* MoneyInput, shared with Match panel. It reformatted on every render here too — value was
       (cents/100).toFixed(2) — so the caret landed in the cents on every keystroke. The cents
       conversion is unchanged; only the display timing moved to focus/blur. */
    else if (f.kind === "money") ctl = (
      <div className="money"><span>$</span>
        <MoneyInput data-testid={`in-${f.key}`} cents={blank(state[f.key]) ? "" : (state[f.key] as number)}
          onCents={(v) => set(f.key, v)} /></div>
    );
    /* A SWITCH AS A GRID CELL (Featured, New match): the label above like every other cell, the switch below. */
    else if (f.kind === "toggle") ctl = (
      <div className="tg tg-cell">
        <button type="button" data-testid={`in-${f.key}`} aria-pressed={!!state[f.key]} aria-label={f.label}
          onClick={() => set(f.key, !state[f.key])}><i /></button>
      </div>
    );
    else if (f.kind === "number") ctl = (
      <input type="number" data-testid={`in-${f.key}`} value={blank(state[f.key]) ? "" : String(state[f.key])}
        onChange={(e) => set(f.key, e.target.value === "" ? (NULLABLE_NUM.has(f.key) ? null : "") : Number(e.target.value))} />
    );
    else if (f.kind === "textarea") {
      /* NO TEXTAREA IN THE DOM UNTIL ASKED. Set shows a two-line preview with Edit; empty says
         "Not set" and the button says Add — the VERB tells you which state it is in, which a
         disabled-looking empty box never did. */
      const txt = String(state[f.key] ?? "").trim();
      const isOpen = !!openLong[f.key];
      ctl = isOpen ? (
        <div className="longopen">
          <textarea data-testid={`in-${f.key}`} value={String(state[f.key] ?? "")} onChange={(e) => set(f.key, e.target.value)} />
          <button type="button" className="longb" data-testid={`long-done-${f.key}`}
            onClick={() => setOpenLong((o) => ({ ...o, [f.key]: false }))}>Done</button>
        </div>
      ) : (
        <div className="longshut" data-testid={`long-${f.key}`} data-set={txt ? "1" : "0"}>
          <span className={"longtxt" + (txt ? "" : " none")}>{txt || "Not set"}</span>
          <button type="button" className="longb" data-testid={`long-open-${f.key}`}
            onClick={() => setOpenLong((o) => ({ ...o, [f.key]: true }))}>{txt ? "Edit" : "Add"}</button>
        </div>
      );
    }
    else ctl = <input type="text" data-testid={`in-${f.key}`} value={String(state[f.key] ?? "")}
      maxLength={f.key === FIELD_NUMBER_KEY ? FIELD_NUMBER_MAX : undefined} onChange={(e) => set(f.key, e.target.value)} />;
    return <div className={cls} key={f.key} data-f={f.key}>{lbl}{ctl}</div>;
  };
  const renderToggle = (f: Spec) => {
    const dirty = fieldChanged(f.key, loaded[f.key], state[f.key]);
    return (
      <div className={`tg${dirty ? " dirty" : ""}`} key={f.key} data-f={f.key}>
        <button type="button" data-testid={`in-${f.key}`} aria-pressed={!!state[f.key]} onClick={() => {
          set(f.key, !state[f.key]);
          // Auto-cancel switched on with no lead: the 60-minute default (newMatchFromField.ts)
          if (f.key === "autoCanceled") { const lead = autoCancelLeadOnSwitch(!state[f.key], state.autoCanceledMinutes); if (lead != null) set("autoCanceledMinutes", lead); }
        }}><i /></button>
        <span><span className="tl">{f.label}</span>{f.hint ? <span className="th">{f.hint}</span> : null}</span>
      </div>
    );
  };
  const inGroup = (g: Spec["group"]) => FIELDS.filter((f) => f.group === g);

  /* CREATE FROM A FIELD — ONE STEP, NOT TWO. There is no source to overlay afterwards, so the
   * whole match goes in the create body and the editor then opens on the real match. Every value
   * the body carries was in front of the operator; the required ones are refused here by name
   * (newMatchFromField.missingForNewMatch) and the price again by the server. */
  const fromField = mode === "create" && !sourceId && !!fromFieldId;
  const createFromField = async (allowDuplicate: boolean) => {
    if (!state) return;
    const missing = missingForNewMatch(state, startAt, endAt);
    // IN THE SAVE BAR, not the date section — that section is shut by default, so a message there
    // would make Create look like it did nothing.
    if (missing.length) { setMsg({ kind: "err", text: `Fill in before creating: ${missing.join(", ")}.` }); return; }
    setSaving(true); setMsg(null); setDupe(null); setDateErr(null);
    const body = { match: newMatchBody(state, startAt, endAt), allowDuplicate, source: "Master Schedule · new match on a field" };
    const res = await authFetch(`/api/matchday/${FULL_EDITOR_ENV}/matches/create`, { method: "POST", body: JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    setSaving(false);
    if (res.status === 409 && json?.duplicate) { setDupe({ id: Number(json.duplicate.id), name: String(json.duplicate.name ?? "") }); return; }
    if (!res.ok && json?.outcome !== "UNKNOWN") { setMsg({ kind: "err", text: refusalText(json, res.status) }); return; }
    setCreated({ id: Number(json.id), outcome: String(json.outcome) });
    if (json.outcome === "LANDED" && json.id) {
      if (json.mirrored === false && json.mirrorReason !== "not production") {
        setMsg({ kind: "warn", text: `The match was created, but the Clubhouse copy was not (${json.mirrorReason ?? "unknown"}). ` +
          `It will not appear on Master Schedule until the nightly sync — run the matches sync on /data.` });
      }
      stashNotApplied(json.id, json.notApplied193);
      await applyCreatedCover(Number(json.id));
      router.push(`/match-ops/matches/${json.id}`);
    } else {
      setMsg({ kind: "warn", text: `The create returned ${json.outcome ?? "FAILED"}. It may or may not have landed — do NOT press it again; ` +
        `check Master Schedule for ${String(body.match.name)} at ${startAt} first.` });
    }
  };

  /* CREATE — STEP ONE OF TWO.
   *
   * SINGLE-FIRE, AND NOT ONLY BY DISABLING THE BUTTON. `saving` stops a double click; the SERVER
   * refuses a second match at the same field and time, which is what stops a refresh mid-save, a
   * second tab, and a retry below us. Whether the API itself dedupes is UNKNOWN and this is how
   * that stops mattering.
   *
   * A 2xx IS NOT PROOF: the route reads the new match back and returns LANDED / UNKNOWN, and the
   * message says which. On success it hands straight to step two — the same editor, now editing
   * the real match, with the source's remaining fields already staged as changes.
   */
  const createMatch = async (allowDuplicate = false) => {
    if (saving) return;
    if (fromField) return createFromField(allowDuplicate);
    if (!startAt || !endAt) {
      setDateErr("Pick a start and end — the copy deliberately arrives without the original's date.");
      return;
    }
    setSaving(true); setMsg(null); setDupe(null);
    const iso = (local: string) => `${local.replace("T", "T")}:00.000Z`;
    /* THE COPY SENDS WHAT STEP TWO WOULD HAVE STAGED — every EDITABLE_KEY, not the nine
     * structural ones. Sending nine is how production 18408 went live at $0: registrationPrice
     * was not in the body, and the API defaults an absent price to 0. Step two still runs and
     * still shows the diff, but it is a confirmation now rather than the only thing standing
     * between a live match and the wrong price.
     *
     * `state` IS THE SOURCE at this point — createMatch only runs in create mode, where the
     * editor was loaded from `sourceId`. So this is the source's own values, not defaults. */
    const copied: Record<string, unknown> = {};
    for (const k of EDITABLE_KEYS) {
      const v = state?.[k];
      // Absent stays absent; the route sends only what it is given.
      if (v !== undefined) copied[k] = v;
    }
    /* 1.93: THE COPY SENDS EVERY 1.93 VALUE AS THE FORM SHOWS IT, where the API has it (Ryan, 2026-12-24):
     * Not a tournament, the field number, Min players, 4 teams, and Featured and New match too. The two
     * switches are on screen in the copy form, so what they show is what the new match gets; before this
     * they were shown and never sent. The route reads all of them back. */
    /* THE SOURCE'S OWN MATCH NOTES travel with the copy too (meta keeps them from the source read). */
    Object.assign(copied, editorCopy193(state, meta));
    const body = {
      match: {
        ...copied,
        // The structural nine win over the copied values: the date is deliberately the operator's,
        // and the shape fields come from the source's live meta rather than its editable state.
        name: String(state?.name ?? ""),
        description: String(state?.description ?? ""),
        type: String(state?.type ?? "REGULAR"),
        startDate: iso(startAt),
        endDate: iso(endAt),
        fieldId: Number(state?.fieldId ?? 0),
        maxPlayerCount: Number(meta?.maxPlayerCount ?? 0),
        teamNumbers: Array.isArray(meta?.teams) ? (meta!.teams as Data[]).length : 2,
        isFreeMember: state?.isFreeMember === true,
        // THE FREE FIRST MATCH SWITCH IS KEPT, only when the source carries it (meta, from the source read).
        ...(hasFirstMatchFree(meta) ? { [FIRST_MATCH_FREE_KEY]: meta![FIRST_MATCH_FREE_KEY] } : {}),
      },
      allowDuplicate,
      source: "Copy match",
      copiedFrom: Number(sourceId),
    };
    const res = await authFetch(`/api/matchday/${FULL_EDITOR_ENV}/matches/create`, {
      method: "POST", body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    setSaving(false);
    if (res.status === 409 && json?.duplicate) {
      setDupe({ id: Number(json.duplicate.id), name: String(json.duplicate.name ?? "") });
      return;
    }
    if (!res.ok) { setMsg({ kind: "err", text: refusalText(json, res.status) }); return; }
    setCreated({ id: Number(json.id), outcome: String(json.outcome) });
    /* THE MIRROR ROW. A created match has none until this route inserts one, and without it the
     * match is invisible on Master Schedule — the page Copy match is launched from — until the
     * nightly cron. A failure here does NOT block the create: the match exists in MatchDay and
     * step two still runs. It is said out loud instead of leaving the operator to wonder why the
     * match they just made is not on the grid. */
    if (json.outcome === "LANDED" && json.mirrored === false
        && json.mirrorReason !== "not production" && json.mirrorReason !== "no read-back") {
      setMsg({ kind: "warn", text:
        `The match was created, but the Clubhouse copy was not (${json.mirrorReason ?? "unknown"}). ` +
        `It will not appear on Master Schedule until the nightly sync — run the matches sync on /data.` });
    }
    if (json.outcome === "LANDED" && json.id) {
      // STEP TWO. The remaining fields ride the PUT that already works.
      stashNotApplied(json.id, json.notApplied193);
      await applyCreatedCover(Number(json.id));
      router.push(`/match-ops/matches/${json.id}?copyFrom=${sourceId ?? ""}`);
    } else {
      setMsg({ kind: "warn", text:
        `The create returned ${json.outcome}. It may or may not have landed — do NOT press it again; ` +
        `check the schedule for ${String(body.match.name)} at ${startAt} before retrying.` });
    }
  };

  const MGR_KEYS = ["managerId", "secondManagerId"];
  const save = async (confirmedMgr = false) => {
    if (mode === "create") return createMatch();
    if (!changedKeys.length) return;
    if (discountErr) { setMsg({ kind: "err", text: `${DISCOUNTED_PRICE_LABEL}: ${discountErr} Nothing was sent.` }); return; }
    /* THE MANAGER GATE. Same rule and same wording as Match panel, because it is the same model —
     * a confirmation that says something different on two screens about one write is worse than
     * no confirmation, since whichever one you read feels authoritative. */
    const mgrChanged = changedKeys.filter((k) => MGR_KEYS.includes(k));
    if (mgrChanged.length > 0 && !confirmedMgr) {
      const lines: string[] = [];
      for (const k of mgrChanged) {
        const toId = normalizeManagerId(state[k]);
        const fromId = normalizeManagerId(loaded[k]);
        lines.push(...confirmLines({
          matchName: meta?.name == null ? null : String(meta.name),
          whenText: meta?.startDate ? `${wallDate(String(meta.startDate))} ${wallTime(String(meta.startDate))}` : null,
          cityLabel: (meta?.cityName as string | undefined) ?? null,
          fromName: fromId == null ? null : mgrNameOf(fromId),
          toName: toId == null ? null : mgrNameOf(toId),
          maxPlayerCount: meta?.maxPlayerCount == null ? null : Number(meta.maxPlayerCount),
          coManaged: normalizeManagerId(state.secondManagerId) != null,
          offCity: !![...mgrPick, ...mgrPick2].find((o) => o.id === toId)?.offCity,
        }).map((l) => (k === "secondManagerId" ? `Second manager — ${l}` : l)));
      }
      setMgrConfirm(lines);
      return;
    }
    setMgrConfirm(null);
    /* REFUSED ON THE PATH. Same rule as Match panel: a disabled button is a UI fact, and this is
     * the guard. A fractional team size is a thing the player app will render to real people. */
    if (teamShapeError(capNum(state.maxPlayerCount) ?? 0, Number(state.teamNumbers ?? (Array.isArray(meta?.teams) ? (meta!.teams as unknown[]).length : 0)))) return;
    setSaving(true); setMsg(null);
    const source = variant === "panel" ? "Master Schedule drawer" : "Match editor";
    /* A TEAM REDUCTION CLEARS THE REMOVED TEAMS FIRST. A FRESH READ, not the rows on screen: someone
     * may have booked since this editor loaded. A real player on a removed team refuses the whole
     * save; every fake there is removed through the roster route (read back, logged), one at a
     * time, and the first that does not land stops everything: the PUT is not sent. */
    {
      const now = Array.isArray(meta?.teams) ? (meta!.teams as unknown[]).length : 0;
      const target = teamsMoved ? Number(state.teamNumbers) : now;
      if (target < now) {
        const rres = await authFetch(`/api/matchday/${FULL_EDITOR_ENV}/matches/${id}`);
        const rjson = await rres.json().catch(() => ({}));
        if (!rres.ok || !Array.isArray(rjson?.players)) {
          setSaving(false);
          setMsg({ kind: "err", text: `Couldn't re-read the roster before removing teams (${rjson?.error ?? `HTTP ${rres.status}`}). Nothing was sent.` });
          return;
        }
        setPlayers(rjson.players);
        const d = teamDropFromRows(dropRowsOf(rjson.players), now, target);
        if (d.error) { setSaving(false); setMsg({ kind: "err", text: `${d.error} Nothing was sent.` }); return; }
        let removed = 0;
        for (const f of d.removeFakes) {
          const wres = await authFetch(`/api/matchday/${FULL_EDITOR_ENV}/roster/${id}`, {
            method: "POST",
            body: JSON.stringify({ kind: "remove", userMatchId: f.umId, source, matchName: meta?.name == null ? null : String(meta.name) }),
          });
          const wj = await wres.json().catch(() => ({}));
          if (wres.ok && String(wj?.outcome ?? "").toLowerCase() === "landed") { removed++; continue; }
          setSaving(false);
          setMsg({ kind: wj?.ambiguous || String(wj?.outcome ?? "").toLowerCase() === "unknown" ? "warn" : "err",
            text: `Stopped: ${removed} of ${d.removeFakes.length} fakes on removed teams taken off, then team ${f.team} #${f.playerNumber ?? "?"} came back ${String(wj?.outcome ?? "").toUpperCase() || "FAILED"} (${wj?.error ?? `HTTP ${wres.status}`}). The team count and every other change were not sent. Reload before trying again.` });
          return;
        }
      }
    }
    // A DISTINCT SOURCE PER SURFACE. Without one, the drawer's writes logged as the route's
    // default and were indistinguishable from Match panel's — which is why an 8½-hour move on a
    // production match could not be attributed to whoever made it.
    const res = await authFetch(`/api/matchday/${FULL_EDITOR_ENV}/matches/${id}`, {
      method: "PUT",
      body: JSON.stringify({ changes: payload, source }),
    });
    const json = await res.json().catch(() => ({}));
    setSaving(false);
    if (!res.ok) { setMsg({ kind: json?.ambiguous ? "warn" : "err", text: refusalText(json, res.status) }); return; }
    noteLogResponse(json); // the write landed; surface a Change Log recording hole loudly
    ingest(json.match); setMsg({ kind: "ok", text: "Saved." });
    /* REPORTED UP, from the SAVED RECORD the route read back — not from local state, which is
       what the operator typed rather than what landed. */
    const m = (json.match ?? {}) as Data;
    onSaved?.(Number(id), {
      name: String(m.name ?? ""),
      startDate: String(m.startDate ?? ""),
      endDate: m.endDate == null ? null : String(m.endDate),
      venue: m.fieldTitle == null ? null : String(m.fieldTitle),
      city: m.cityName == null ? null : String(m.cityName),
      price: m.registrationPrice == null ? null : Number(m.registrationPrice),
      capacity: m.maxPlayerCount == null ? null : Number(m.maxPlayerCount),
      minPlayers: m.minPlayerCount == null ? null : Number(m.minPlayerCount),
      cancelled: !!m.isCancelled,
    });
  };
  const revert = () => setState(JSON.parse(JSON.stringify(loaded)));

  // WHO is in the match: real players (cancelled user-matches excluded), grouped by their
  // ACTUAL team and playerNumber — not a preview shape.
  const pname = (p: Data): string => {
    const u = (p.user ?? {}) as Data;
    const nm = [u.firstName, u.lastName].map((x) => String(x ?? "").trim()).filter(Boolean).join(" ");
    return nm || (u.email ? String(u.email) : `Player ${p.userId ?? p.id}`);
  };
  // Plain computations (NOT hooks) — this runs after the early "Loading…" return, so
  // useMemo here would change the hook count between renders.
  const activePlayers = (players as Data[]).filter((p) => !p.isCancelled);
  const rosterTeams = (() => {
    const teamsMeta = (Array.isArray(meta?.teams) ? (meta!.teams as Data[]) : []).slice()
      .sort((a, b) => Number(a.teamNumber) - Number(b.teamNumber));
    const cols = teamsMeta.map((t) => ({ teamNumber: Number(t.teamNumber), name: String(t.name ?? `Team ${t.teamNumber}`), players: [] as Data[] }));
    const byNum = new Map(cols.map((c) => [c.teamNumber, c]));
    for (const p of activePlayers) { const c = byNum.get(Number(p.team)); if (c) c.players.push(p); else cols[0]?.players.push(p); }
    for (const c of cols) c.players.sort((a, b) => Number(a.playerNumber) - Number(b.playerNumber));
    return cols;
  })();
  // Authoritative occupancy = the API's _count.players (real+fake), NOT players.length
  // (which counts cancelled rows and reads as over-capacity). Cap = maxPlayerCount; 0/blank
  // = special event (no cap).
  const occupancy = meta && meta.occupancy != null ? Number(meta.occupancy) : activePlayers.length;
  const cap = meta && meta.maxPlayerCount != null && Number(meta.maxPlayerCount) !== 0 ? Number(meta.maxPlayerCount) : null;
  const over = cap != null ? Math.max(0, occupancy - cap) : 0;
  const playerCount = occupancy; // the cancel card's "N signed up" uses the real occupancy

  return (
    <div className={"me" + (variant === "panel" ? " me-panel" : "")}>
      <style>{CSS}</style>
      <LogHealthBanner />

      {/* ONE HEADER, NOT TWO. In panel mode the drawer already carries the name, the id, the LIVE
          pill, the close and the sibling arrows — rendering this block as well printed all of it
          twice, which is the seam from putting one component into two presentations. On the PAGE
          it still renders, because nothing else supplies it there. */}
      {variant === "page" && (
      <div className="head">
        <div>
          <button className="backb" data-testid="editor-back" onClick={goBack} aria-label="Back">‹ Back</button>
          <h1 data-testid="title">{String(state.name ?? "").trim() || (fromField ? "New match" : "")}</h1>
          <div className="hmeta">
            <span className="chip id">{meta.id == null ? "Not created yet" : `ID ${String(meta.id)}`}</span>
            {meta.id != null && <span className={`chip ${meta.isCancelled ? "warn" : "live"}`}>{meta.isCancelled ? "Cancelled" : "Live"}</span>}
            <span>{meta.startDate ? wallStamp(String(meta.startDate)) : "—"} · {String(meta.fieldTitle ?? "—")}{meta.cityName ? ` · ${String(meta.cityName)}` : ""}</span>
            {/* NO ENVIRONMENT PILL. Master Schedule and this editor cannot be pointed at different
                environments any more, so it fired on every match and was read on none of them. */}
          </div>
        </div>
      </div>
      )}

      {/* THE DUPLICATE REFUSAL. Never a silent second create — it names the match that already
          exists, links to it, and makes the override an explicit second action. */}
      {dupe && (
        <div className="dupe" data-testid="create-duplicate">
          <b>A match already exists at this field and time: {dupe.id}</b>
          {dupe.name ? <span> — {dupe.name}</span> : null}
          <div className="dupe-actions">
            <a href={`/match-ops/matches/${dupe.id}`} data-testid="create-duplicate-link">Open match {dupe.id}</a>
            <button type="button" data-testid="create-duplicate-override" disabled={saving}
              onClick={() => void createMatch(true)}>
              {saving ? "Creating…" : "Create it anyway"}
            </button>
            <button type="button" data-testid="create-duplicate-cancel" onClick={() => setDupe(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {created && created.outcome !== "LANDED" && (
        <div className="dupe" data-testid="create-unknown">
          <b>The create returned {created.outcome}.</b> It may or may not have landed — do not press it
          again. Check the schedule before retrying.
        </div>
      )}

      {/* ── THE HEADER CARRIES THE MATCH ──────────────────────────────────────────────────────────
          The four facts you open a match to check, on one line, before any section is opened:
          when, how long, how full, what it costs.

          VEO IS HERE AND NOT A SECTION. It is one boolean that saves on its own the instant it is
          flipped — that does not earn a heading, a card and two lines of architecture. The switch
          says which state it is in rather than what it would do. */}
      {mode === "edit" && (
        <div className="mfacts" data-testid="ed-facts">
          <div className="mf1">
            <span className="mfcity">{meta.cityName ? String(meta.cityName) : ""}</span>
            <b className="mfname">{String(state.name ?? "")}</b>
          </div>
          <div className="mf2" data-testid="ed-facts-line">
            <span>{meta.startDate ? dayLabel(wallDate(String(meta.startDate))) : "—"}</span>
            <span>{meta.startDate ? hhmm12(wallTime(String(meta.startDate))) : "—"}{meta.endDate ? ` – ${hhmm12(wallTime(String(meta.endDate)))}` : ""}</span>
            <span>{occupancy}{cap != null ? ` of ${cap}` : " · no cap"}</span>
            {/* What players pay: the discounted price while the box holds one, else the price. */}
            <span>{money(blank(state[DISCOUNTED_PRICE_KEY]) ? state.registrationPrice : state[DISCOUNTED_PRICE_KEY])}</span>
          </div>
          <div className="mf3">
            <span className="chip id">{meta.id == null ? "Not created yet" : `ID ${String(meta.id)}`}</span>
            {meta.cityName ? <span className="chip">{String(meta.cityName)}</span> : null}
            <span className={`chip ${meta.isCancelled ? "warn" : "live"}`}>{meta.isCancelled ? "Cancelled" : "Live"}</span>
            {typeof veo === "boolean" && onToggleVeo && (
              <button type="button" role="switch" aria-checked={veo} data-testid="ed-veo-switch"
                className={"veosw2" + (veo ? " on" : "")} onClick={() => onToggleVeo(!veo)}>
                <i /> {veo ? "Covered" : "No camera"}
              </button>
            )}
          </div>
        </div>
      )}

      <div className="cols">
        <div>
          {/* WHEN. Split out of Match, where the date and the time sat in the same grid as the
              name, the field and two manager pickers. They are the first thing looked up and the
              most edited pair on the drawer; they are not a property of the match's description. */}
          <Section id="when" title="When" open={!!openSec.when} onToggle={() => toggleSec("when")}
            dirty={dateMoved} summary={sumWhen}>
            <div className="grid">
              {mode === "edit" ? (
                <>
                  {/* DATE AND START TIME ARE EDITABLE. They were disabled here with a sentence
                      telling you to fix a broken pair "in the full editor" — which was this page,
                      the one place that could not. The API accepts the pair, the route enforces
                      sending both together, and a production date change is on record as landed. */}
                  <div className="f"><label htmlFor="ed-date">Date{inverted ? <span className="hint">Held — see below.</span> : null}</label>
                    <input id="ed-date" data-testid="in-date" type="date" disabled={inverted}
                      value={dDate} onChange={(e) => { setDDate(e.target.value); setDateErr(null); }} /></div>
                  <div className="f"><label htmlFor="ed-time">Start time<span className="hint">The end moves with it — the match keeps its length.</span></label>
                    <input id="ed-time" data-testid="in-time" type="time" disabled={inverted}
                      value={dTime} onChange={(e) => { setDTime(e.target.value); setDateErr(null); }} /></div>
                  <div className="f"><label>Ends</label>
                    <input type="text" disabled data-testid="ed-endpreview"
                      value={meta.endDate ? hhmm12(wallTime(String(meta.endDate))) : "—"} /></div>
                  {inverted && (
                    <div className="f" data-testid="ed-inverted" style={{ gridColumn: "1 / -1" }}>
                      <div className="diffnote" style={{ color: "#8a4b12" }}>
                        <b>This match ends before it starts.</b> Its end ({meta.endDate ? hhmm12(wallTime(String(meta.endDate))) : "—"}) is on
                        or before its start ({meta.startDate ? hhmm12(wallTime(String(meta.startDate))) : "—"}). Date and time are held so an
                        edit cannot rewrite a broken pair from a negative duration. TO FIX IT: cancel this match and copy it
                        to the times you meant — Copy match on Master Schedule. Every other field here still saves.
                      </div>
                    </div>
                  )}
                  {/* MOVED IN FROM THE DRAWER — the clock stays, the real instant does not. */}
                  {tzWarn && (
                    <div className="f" data-testid="ed-tzwarn" style={{ gridColumn: "1 / -1" }}>
                      <div className="diffnote" style={{ color: "#8a4b12" }}>
                        Moving from {tzWarn.fromLabel} to {tzWarn.toLabel}. The clock stays {dTime ? hhmm12(dTime) : "the same"} — that is{" "}
                        {tzWarn.hours === 1 ? "one hour" : `${tzWarn.hours} hours`} {tzWarn.direction} in real terms.
                      </div>
                    </div>
                  )}
                  {/* ALSO MOVED IN. The id is kept exactly as loaded, never blanked. */}
                  {deletedManagers.length > 0 && (
                    <div className="f" data-testid="ed-delnote" style={{ gridColumn: "1 / -1" }}>
                      <div className="diffnote" style={{ color: "#8a4b12" }}>
                        {deletedManagers.join(" and ")} {deletedManagers.length === 1 ? "points" : "point"} at a deleted or
                        unresolved account. The id is kept exactly as loaded — nothing is blanked, so opening the match
                        reports no change you did not make.
                      </div>
                    </div>
                  )}
                  {dateErr && <div className="f" data-testid="ed-dateerr" style={{ gridColumn: "1 / -1", color: "#b3261e" }}>{dateErr}</div>}
                </>
              ) : (
                <>
                  {/* BLANK ON PURPOSE, AND REQUIRED. The one field a copy must not inherit. */}
                  <div className="f"><label>Start<span className="hint">{fromField
                    ? `Local time at the field${meta.cityName ? ` (${tzLabelOfCity(String(meta.cityName))})` : ""}.`
                    : <>Blank on purpose — a copy must not arrive carrying the original&rsquo;s date.</>}</span></label>
                    <input type="datetime-local" data-testid="in-startDate" value={startAt}
                      onChange={(e) => { setStartAt(e.target.value); setDateErr(null); }} /></div>
                  <div className="f"><label>End<span className="hint">Same day unless you say otherwise.</span></label>
                    <input type="datetime-local" data-testid="in-endDate" value={endAt}
                      onChange={(e) => { setEndAt(e.target.value); setDateErr(null); }} /></div>
                  {dateErr && <div className="f" data-testid="create-dateerr" style={{ color: "#b3261e" }}>{dateErr}</div>}
                </>
              )}
            </div>
          </Section>

          {/* Match */}
          <Section id="match" title="Match" open={!!openSec.match} onToggle={() => toggleSec("match")}
            dirty={groupCount("match") > 0} summary={sumMatch}>
            <div>
              {/* THE "SHOW MANAGERS FROM ALL CITIES" ESCAPE STOOD HERE AND IS GONE, for the reason
                  it went from the drawer: over 90 days it produced ZERO assignments, because every
                  one of the 100 matches carrying an off-roster manager carries one of 8 people on
                  NO city's roster — people this control never offered either. Two pages must not
                  disagree about what the manager picker is. */}
              <div className="grid">{inGroup("match").map(renderField)}</div>
              {mode === "create" ? (
                <NewMatchCoverPicker fieldId={state?.fieldId ? Number(state.fieldId) : null} sourceId={sourceId ?? null}
                  value={coverPick} onChange={setCoverPick} />
              ) : variant === "page" && /^\d+$/.test(String(id)) ? (
                <div style={{ marginTop: 12 }}>
                  {coverNote && <div data-testid="new-match-cover-note" style={{ fontSize: 12, marginBottom: 6, color: coverNote.ok ? "#1f8a57" : "#8a6300" }}>{coverNote.line}</div>}
                  <MatchCoverField matchId={Number(id)} fieldDirty={changedKeys.includes("fieldId")}
                    manageHref={(fid) => `/match-ops/fields?field=${fid}`} />
                </div>
              ) : null}
            </div>
          </Section>

          <section className="card">
            <div className="cb"><div id="teamsRO">{(Array.isArray(meta.teams) ? meta.teams as Data[] : []).map((t) => (
              <div className="team" key={String(t.id)}><span className="nm"><i className="sw" style={{ background: Number(t.teamNumber) === 1 ? "#fff" : "#14352A" }} />{String(t.name)}</span>
                <div className="ro">{t.price == null ? "no price" : money(t.price)}{t.locked ? " · locked" : ""}</div></div>
            ))}</div>
            </div></section>

          <Section id="money" title="Money" open={!!openSec.money} onToggle={() => toggleSec("money")}
            dirty={groupCount("price") > 0} summary={sumMoney}>
            {/* PRICE, then DISCOUNTED PRICE beside it with Clear (Ryan, 2026-12-31; Figma 23802:4052). The
                discounted box is there only when editing a match on an API that has discounts; otherwise
                the row is Price and Spot price, as before, and Spot price takes the next row when it is. */}
            <div className="grid">
              {renderField(inGroup("price").find((f) => f.key === "registrationPrice")!)}
              {DISCOUNTED_PRICE_KEY in state && (() => {
                const v = state[DISCOUNTED_PRICE_KEY];
                const has = !blank(v);
                const dirty = fieldChanged(DISCOUNTED_PRICE_KEY, loaded[DISCOUNTED_PRICE_KEY], v);
                return (
                  <div className={`f disc${dirty ? " dirty" : ""}${has ? " on" : ""}${discountErr ? " bad" : ""}`} data-f={DISCOUNTED_PRICE_KEY}>
                    <label htmlFor="in-discountedPrice">{DISCOUNTED_PRICE_LABEL}</label>
                    <div className="money"><span>$</span>
                      <MoneyInput id="in-discountedPrice" data-testid={`in-${DISCOUNTED_PRICE_KEY}`} placeholder="None" cents={has ? (v as number) : ""}
                        onCents={(c) => set(DISCOUNTED_PRICE_KEY, c === "" ? null : c)} />
                      {has && <button type="button" className="disc-clear" data-testid="discount-clear" onClick={() => set(DISCOUNTED_PRICE_KEY, null)}>Clear</button>}
                    </div>
                    {discountErr && <div className="disc-err" data-testid="discount-err" role="alert">{discountErr}</div>}
                  </div>
                );
              })()}
              {renderField(inGroup("price").find((f) => f.key === "additionalSpotPrice")!)}
            </div>
            {/* GUEST COUNT ON ITS OWN ROW. The three-across grid was repeat(3,1fr), and `1fr` is
                minmax(AUTO,1fr) — a track cannot shrink below its own min-content, so the two money
                inputs took what they needed and the third collapsed onto its longest word. Measured
                at 580px: a 43px column wrapping nine words over seven lines. Given the row to
                itself, the hint sits beside the input at full width. */}
            <div className="guestrow">{renderField(inGroup("price").find((f) => f.key === "guestCount")!)}</div>
          </Section>

          <Section id="spots" title="Spots shown" open={!!openSec.spots} onToggle={() => toggleSec("spots")}
            dirty={groupCount("ladder") > 0} summary={sumSpots}>
            <div><div className="ladder">{inGroup("ladder").map(renderField)}</div>
              <div className="ladderNote" data-testid="ladder-note">
                The most spots shown as left from each mark. Fakes fill the rest: capacity − this − real players.
              </div>
              {/* ABOVE CAPACITY IS SAVED AS CAPACITY — the routes clamp (fakeLadder.ts ladderClampPatch). */}
              {Number(state.maxPlayerCount) > 0 && LADDER.some((k) => Number(state[k]) > Number(state.maxPlayerCount)) && (
                <div className="ladderNote" data-testid="ladder-overcap">
                  Above capacity ({Number(state.maxPlayerCount)}) means no fakes at that mark. Saving sends those as {Number(state.maxPlayerCount)}.
                </div>
              )}
              {/* STAGES the default like any hand edit — nothing goes out until Save. */}
              {defLadder && (
                <div className="ladderNote" data-testid="ladder-default">
                  {onDefault ? "On the default ladder." : (
                    <>
                      <button type="button" className="ladderBtn" data-testid="ladder-default-btn"
                        onClick={() => { for (const k of LADDER) set(k, defLadder[k]); }}>Use default ladder</button>{" "}
                      {LADDER.map((k) => defLadder[k]).join(" → ")} · most spots shown as left
                    </>
                  )}
                </div>
              )}</div>
          </Section>

          <Section id="auto" title="Automation" open={!!openSec.auto} onToggle={() => toggleSec("auto")}
            dirty={groupCount("auto") > 0} summary={sumAuto}>
            <div>
              {renderToggle(inGroup("auto").find((f) => f.key === "autoCanceled")!)}
              <div className="grid">{["autoCanceledMinutes", "minPlayerCount"].map((k) => renderField(inGroup("auto").find((f) => f.key === k)!))}</div>
              {renderToggle(inGroup("auto").find((f) => f.key === "isFreeMember")!)}
              {renderToggle({ ...inGroup("auto").find((f) => f.key === "isAutoBump")!, hint: hasMinPlayers4(loaded) ? AUTO_BUMP_HINT_193 : AUTO_BUMP_HINT_TODAY })}
              {NOT_TOURNAMENT_KEY in state && notTournamentShown(teamCount, state.isAutoBump)
                ? renderToggle(inGroup("auto").find((f) => f.key === NOT_TOURNAMENT_KEY)!) : null}
            </div>
          </Section>

          {/* CAPACITY IS ITS OWN SECTION. It lived inside Automation, but "how many people fit"
              is not an automation rule — it is the first thing looked up and the last thing
              guessed at, and it was three scrolls down inside a card about auto-cancelling. */}
          <Section id="capacity" title="Capacity" open={!!openSec.capacity} onToggle={() => toggleSec("capacity")}
            dirty={["maxPlayerCount", "maxTeamSize2Team", "maxTeamSize4Team", "teamNumbers"].some((k) => changedKeys.includes(k))}
            summary={sumCapacity}>
            <div>
              {/* Capacity + growth path. Three independent TOTALS (not team sizes),
                  each with the implied per-side number. 0 = format unavailable.
                  maxTeamSize{2,4} keep the auto-bump-driven show/hide. */}
              {/* NOBODY DECIDES "36". They decide how many teams and how many a side, and the
                  capacity falls out — so the two controls are TEAMS and SPOTS PER TEAM and the
                  total is derived and read-only. Same three controls, same wording and the same
                  two shared functions as Match panel.

                  THE PICKER OFFERS 2 / 3 / 4 and 3 is real: 28 of 711 non-cancelled matches over
                  8 weeks run 3 teams. What 3 lacks is a RUNG — the API models only
                  maxTeamSize2Team and maxTeamSize4Team — so selecting it writes maxPlayerCount
                  alone, which is what teamCountWrites does and why it is not reimplemented here. */}
              <div className="grid" data-testid="shape">
                <div className="f" data-f="teamNumbers">
                  <label>Teams{teamsMoved ? <span className="hint">staged — was {originTeams}</span> : null}</label>
                  <div className="seg" role="group" aria-label="Team count" data-testid="me-teams-seg">
                    {[2, 3, 4].map((n) => (
                      <button type="button" key={n} data-testid={`me-teams-${n}`} data-on={teamCount === n ? "true" : "false"}
                        aria-pressed={teamCount === n} className={teamCount === n ? "on" : ""}
                        disabled={!canEdit} onClick={() => stageTeams(n)}>{n}</button>
                    ))}
                  </div>
                </div>
                <div className="f">
                  <label>Spots per team<span className="hint">{teamCount} teams</span></label>
                  {perTeamNow != null ? (
                    <div className="step" data-testid="me-step">
                      <button type="button" data-testid="me-spt-minus" aria-label="Fewer per team"
                        disabled={!canEdit || capacityNow <= teamCount} onClick={() => setPerTeam(perTeamNow - 1)}>−</button>
                      <span className="stepv" data-testid="me-spt">{perTeamNow}</span>
                      <button type="button" data-testid="me-spt-plus" aria-label="More per team"
                        disabled={!canEdit} onClick={() => setPerTeam(perTeamNow + 1)}>+</button>
                    </div>
                  ) : (
                    // The TRUE stored total, never a rounded one — a match that got here must not
                    // be silently reshaped into something the stepper could say.
                    <span className="ro" data-testid="me-spt-na">{teamCount > 0
                      ? `${capacityNow} total doesn't divide evenly into ${teamCount} teams — shown as stored.`
                      : `Team count unknown — stored capacity is ${capacityNow}.`}</span>
                  )}
                </div>
                <div className="f">
                  <label>Capacity<span className="hint">derived</span></label>
                  <span className="ro" data-testid="me-capacity" data-value={capacityNow}>
                    {perTeamNow != null ? `${capacityNow} total — ${teamCount} teams × ${perTeamNow}` : `${capacityNow} total`}
                  </span>
                </div>
              </div>
              {/* THE BLOCK. A total that does not divide by the team count shows as a FRACTIONAL
                  team size in the player app — 22 across 4 teams reads 5.5 — so it is refused with
                  the reason on screen and Save is disabled. Same function, same message as Match
                  panel; the check on the save PATH is below, because a disabled button is a UI
                  fact and not a guard. */}
              {shapeErr && <div className="ladderNote bad" data-testid="me-shape-err" style={{ marginTop: 4 }}>{shapeErr}</div>}
              {minClampPatch({}, { maxPlayerCount: capacityNow, teamNumbers: teamCount, minPlayerCount: state.minPlayerCount }).minPlayerCount != null && (
                <div className="ladderNote" data-testid="me-min-overcap" style={{ marginTop: 4 }}>
                  Min players ({Number(state.minPlayerCount)}) is above the {capacityNow} spots this match holds. Saving sends it as {capacityNow}.
                </div>
              )}
              {dropErr && <div className="ladderNote bad" data-testid="me-drop-err" style={{ marginTop: 4 }}>{dropErr}</div>}
              {!dropErr && drop && drop.removeFakes.length > 0 && (
                <div className="ladderNote" data-testid="me-drop-note" style={{ marginTop: 4 }}>
                  {drop.removeFakes.length} fake{drop.removeFakes.length === 1 ? "" : "s"} on a removed team ({drop.removeFakes.map((r) => `team ${r.team} #${r.playerNumber ?? "?"}`).join(", ")}) {drop.removeFakes.length === 1 ? "is" : "are"} removed in this save, before the team count changes.
                </div>
              )}
              <div className="grid" data-testid="capacity">
                {capField("maxPlayerCount", "Capacity now", teamCount, "special event (no cap)")}
                {/* BOTH RUNGS ARE ALWAYS EDITABLE. The 4-team one used to grey out when auto bump
                    was off, on the reading that it is the bump destination. It is not: it is the
                    total for the 4-team FORMAT, which a match that is already 4 teams has either
                    way. 272 of the 433 4-team matches in Jul-Sep 2026 run with auto bump off, and
                    none of them could state its own shape while this was grey. */}
                {capField("maxTeamSize2Team", "Max spots, 2 teams", 2, "not available as a 2-team match")}
                {capField("maxTeamSize4Team", "Max spots, 4 teams", 4, "not available as a 4-team match")}
                {/* 1.93 MIN PLAYERS, 4 TEAMS: the same control, helper line and empty meaning as Match panel
                    (match193Fields.ts). A total; empty sends null. The rule is the backend's and is not
                    repeated here: the stepper keeps only to its 1 to 200. */}
                {hasMinPlayers4(loaded) && (() => {
                  const raw = state[MIN_PLAYERS_4_KEY];
                  const v = raw == null || raw === "" ? null : Number(raw);
                  const dirty = fieldChanged(MIN_PLAYERS_4_KEY, loaded[MIN_PLAYERS_4_KEY], raw);
                  // + from empty starts one above the 2-team max: the lowest number the backend takes.
                  const up = v == null ? Math.min(MIN_PLAYERS_4_MAX, (capNum(state.maxTeamSize2Team) ?? 0) + 1) : Math.min(MIN_PLAYERS_4_MAX, v + 1);
                  return (
                    <div className={`f${dirty ? " dirty" : ""}`} data-f={MIN_PLAYERS_4_KEY}>
                      <label>{MIN_PLAYERS_4_LABEL}</label>
                      <div className="step min4" data-testid="me-min4-step">
                        <button type="button" data-testid="me-min4-minus" aria-label="Lower the tournament minimum"
                          disabled={v == null || v <= 1} onClick={() => set(MIN_PLAYERS_4_KEY, Math.max(1, (v ?? 1) - 1))}>−</button>
                        <input data-testid={`in-${MIN_PLAYERS_4_KEY}`} inputMode="numeric" placeholder="empty" value={v == null ? "" : String(v)}
                          onChange={(e) => { const d = e.target.value.replace(/\D/g, "").slice(0, 3); set(MIN_PLAYERS_4_KEY, d === "" ? null : Number(d)); }} />
                        <button type="button" data-testid="me-min4-plus" aria-label="Raise the tournament minimum"
                          disabled={v != null && v >= MIN_PLAYERS_4_MAX} onClick={() => set(MIN_PLAYERS_4_KEY, up)}>+</button>
                      </div>
                      <span className="hint" data-testid="me-min4-help">{minPlayers4Help(v, state.isAutoBump === true)}</span>
                    </div>
                  );
                })()}
              </div>
              {/* 1.93 THE TOURNAMENT LINE (Ryan, 2026-12-24). Only where the API has Min players, 4 teams.
                  Worked out from the boxes as they stand (release193.ts tournamentLine). The backend's own
                  verdict on the SAVED numbers (tournamentCheck.message) shows while none of the three is
                  changed; a refused save's message replaces it. */}
              {hasMinPlayers4(loaded) && (() => {
                const tc = meta?.tournamentCheck as TournamentCheck | null | undefined;
                const numbersDirty = [MIN_PLAYERS_4_KEY, "maxTeamSize2Team", "maxTeamSize4Team"].some((k) => fieldChanged(k, loaded[k], state[k]));
                return (
                  <>
                    <div className="ladderNote" data-testid="me-tournament-line" style={{ marginTop: 4 }}>
                      {tournamentLine(state[MIN_PLAYERS_4_KEY], state.maxTeamSize4Team, { isAutoBump: state.isAutoBump, holdRules: meta?.holdRules, notTournament: state[NOT_TOURNAMENT_KEY] })}
                    </div>
                    {min4Err
                      ? <div className="ladderNote bad" data-testid="me-min4-err" style={{ marginTop: 4 }}>{min4Err}</div>
                      : !numbersDirty && tc?.message ? <div className="ladderNote bad" data-testid="me-tournament-check" style={{ marginTop: 4 }}>{tc.message}</div> : null}
                  </>
                );
              })()}
              {capContradiction ? (
                <div className="ladderNote" data-testid="cap-contradiction" style={{ marginTop: 4 }}>
                  <b>Capacity contradiction.</b> {capContradiction} Nothing is changed for you.
                </div>
              ) : null}
            </div>
          </Section>

          {/* ── CREDIT EVERYONE WHO PAID ─────────────────────────────────────────────────────
              Ryan: "in the match editors need a button that credits everyone in the match ...
              Sometimes the manager doesnt show up". NOT the cancel, and deliberately not its
              colour or its verb: cancelling credits everybody AND texts them AND ends the match,
              this leaves the record standing and hands the money back. Two money actions that look
              alike is its own failure mode.

              REFUSED, NOT WARNED ABOUT, on a cancelled match — the cancel already credited those
              players, and a live button beside a warning is how somebody pays twice. */}
          {/* NOT ON A MATCH THAT DOES NOT EXIST YET — there is nobody to credit. */}
          {meta.id != null && (
          <section className="card credit" data-testid="creditall-card">
            <div className="cb"><div className="dz">
              <p data-testid="creditall-stakes">
                <b>{creditAll.preview
                  ? creditStakes(creditAll.preview.plan)
                  : "Credit everyone who paid — the match happened, the manager did not."}</b>
              </p>
              {creditAll.preview?.cancelled || cancel.preview?.alreadyCancelled || meta?.isCancelled === true ? (
                <div className="ladderNote" data-testid="creditall-refused">
                  {creditAll.preview?.refused ?? "Cancelled — the cancel already credited everyone who paid."}
                </div>
              ) : !creditAll.preview ? (
                <button className="cbtn" data-testid="creditall-btn" disabled={creditAll.busy || !canCredit}
                  title={canCredit ? undefined : "Crediting players needs EDIT CREDITS."}
                  onClick={() => void creditAll.open()}>{creditAll.busy ? "Reading…" : "Credit everyone who paid…"}</button>
              ) : creditAll.preview.refused ? (
                <div className="ladderNote" data-testid="creditall-refused">{creditAll.preview.refused}</div>
              ) : (
                /* YES / NO AND NOTHING TYPED, the way the Cancel card does it. The breakdown under
                   the count is the safeguard: a count alone cannot tell you the members were left
                   out, and that is the number somebody has to be able to check before pressing. */
                <div data-testid="creditall-confirm" className="creditwrap">
                  <div className="bd" data-testid="creditall-breakdown">
                    <div className="bdr">
                      <span className="n">{creditAll.preview.plan.pay.length} get back what they gave up</span>
                      <span className="why">card charge + any wallet credit they spent</span>
                      <span className="c">{fmtUsd(creditAll.preview.plan.totalCents)}</span>
                    </div>
                    {creditAll.preview.plan.paidWithCreditCount > 0 && (
                      <div className="bdr" data-testid="creditall-wallet">
                        <span className="n">{creditAll.preview.plan.paidWithCreditCount} of those paid with wallet credit</span>
                        <span className="why">refunded, not skipped</span>
                        <span className="c">{fmtUsd(creditAll.preview.plan.paidWithCreditCents)}</span>
                      </div>
                    )}
                    {creditAll.preview.plan.skips.map((s) => (
                      <div className="bdr skip" data-testid="creditall-skip" data-reason={s.reason} key={s.reason}>
                        <span className="n">{s.count} player{s.count === 1 ? "" : "s"}</span>
                        <span className="why">{s.reason}</span>
                        <span className="c">{fmtUsd(s.cents)}</span>
                      </div>
                    ))}
                  </div>
                  <CreditTextBox preview={creditAll.preview} notify={creditAll.notify} setNotify={creditAll.setNotify}
                    message={creditAll.message} setMessage={creditAll.setMessage} problem={creditAll.textProblem} canText={canText} tickClass="tick" />
                  <div className="cancelrow">
                    <button className="secondary nowrap" data-testid="creditall-abort" onClick={creditAll.abort}>No</button>
                    <button className="cbtn nowrap" data-testid="creditall-do" disabled={creditAll.busy || !!creditAll.textProblem}
                      onClick={() => void creditAll.run()}>
                      {creditAll.busy ? "Crediting…" : `Yes, credit ${creditAll.preview.plan.pay.length}`}
                    </button>
                  </div>
                </div>
              )}
            </div>
            {creditAll.error && <div className="ladderNote bad" data-testid="creditall-error" style={{ marginTop: 10 }}>{creditAll.error}</div>}
            {/* THE VERDICT IS PER PLAYER AND COUNTED. A run can end half done — retries are
                forbidden — and pressing the button again credits only the ones that did not land. */}
            {creditAll.result && (
              <div className="ladderNote" data-testid="creditall-result" style={{ marginTop: 10 }}>
                <b>{creditAll.result.landed} landed · {fmtUsd(creditAll.result.totalCreditedCents)}</b>
                {creditAll.result.aborted > 0 && <> · {creditAll.result.aborted} aborted, balance moved</>}
                {creditAll.result.failed > 0 && <> · {creditAll.result.failed} failed</>}
                {creditAll.result.refusedPlayers > 0 && <> · {creditAll.result.refusedPlayers} outside your city</>}
                {creditAll.result.notified && (creditAll.result.notified.sent + creditAll.result.notified.failed + creditAll.result.notified.skipped) > 0 && (
                  <span data-testid="creditall-text-result"> · texts: {creditAll.result.notified.sent} sent, {creditAll.result.notified.failed} failed, {creditAll.result.notified.skipped} skipped{creditAll.result.notified.reasons.length ? ` (${creditAll.result.notified.reasons.map((r) => `${r.count} ${r.reason}`).join(", ")})` : ""}</span>
                )}
              </div>
            )}
            </div></section>
          )}

          {/* Cancel — its own red card. NEVER part of Save: Save sends the field diff, this fires a
              different endpoint with its own confirmation and its own verdict. */}
          <section className="card danger" data-testid="cancel-card">
            <div className="cb"><div className="dz">
              {/* ONE LINE, AND IT IS DATA. The count is the LIVE roster read at confirm time once
                  the preview arrives, not the render-time occupancy — the sentence is a promise to
                  real people. It says CREDITS, not refunds: the endpoint's own audit proved the
                  wallet credit and the SMS are server-side effects of the one PATCH, and no card
                  charge is reversed. */}
              <p data-testid="cancel-stakes"><b>{cancelStakes(cancel.preview ? cancel.preview.count : playerCount)}</b></p>
              {cancel.preview?.alreadyCancelled ? (
                <div className="ladderNote" data-testid="cancel-already">This match is already cancelled — nothing to do.</div>
              ) : !cancel.preview ? (
                <button className="dbtn" data-testid="cancel-btn" disabled={cancel.busy || !canEdit}
                  title={canEdit ? undefined : "Cancelling a match needs EDIT MATCHES."}
                  onClick={() => void cancel.open()}>{cancel.busy ? "Reading…" : "Cancel match"}</button>
              ) : (
                /* YES / NO. The type-to-confirm box is gone — it rendered as grey placeholder
                   text that reads DISABLED, and it was never a requirement. Two buttons, both
                   legible, neither wrapping: .cancelrow gives them room and .nowrap holds them
                   on one line. */
                <div data-testid="cancel-confirm">
                <CancelReasonPicker cancel={cancel} testPrefix="cancel" />
                <div className="cancelrow">
                  <button className="secondary nowrap" data-testid="cancel-abort" onClick={cancel.abort}>Keep the match</button>
                  {/* DISABLES ON CLICK and stays disabled until the response returns — `busy` is
                      set before the fetch. A control that stays clickable during a write that
                      texts people is a control that texts them twice. */}
                  <button className="dbtn nowrap" data-testid="cancel-do" disabled={!cancel.canRun}
                    onClick={() => void cancel.run()}>{cancel.busy ? "Cancelling…" : "Cancel the match"}</button>
                </div>
                </div>
              )}
            </div>
            {cancel.result && <div className="ladderNote" data-testid="cancel-result" style={{ marginTop: 10 }}>{cancel.result}</div>}
            </div></section>
        </div>

        {/* Roster — the ACTUAL roster: real names, grouped by real team + number. */}
        {meta.id != null && <HoldsSection meta={meta} open={!!openSec.holds} onToggle={() => toggleSec("holds")} />}

        <Section id="roster" title="Roster" open={!!openSec.roster} onToggle={() => toggleSec("roster")}
          summary={<span className={over > 0 ? "over" : undefined} data-testid="pcount">
            {meta.id == null ? "not created yet" : <>{occupancy}{cap != null ? <> of {cap}{over > 0 ? <b data-testid="cap-over"> · over by {over}</b> : occupancy === cap ? " · full" : ""}</> : " · no cap (special event)"}</>}
          </span>}>
          <div>
            <div className="roster real" data-testid="roster">
              {rosterTeams.length === 0 && <div className="pfoot">No teams on this match.</div>}
              {rosterTeams.map((c) => (
                <div className="teamcol" data-testid="team-col" data-team={c.teamNumber} key={c.teamNumber}>
                  <div className="tch">{c.name} <span className="tcn">{c.players.length}</span></div>
                  {c.players.length === 0 ? <div className="slot open"><span className="open">no players</span></div>
                    : c.players.map((p) => (
                      <div className="slot filled" data-testid="slot" key={String(p.id)}>
                        <span className="sn">{String(p.playerNumber ?? "—")}</span>
                        <span className="pn" data-testid="player-name">{pname(p)}</span>
                        {(p.user as Data)?.isFakePlayer ? <span className="fkb">FAKE</span> : null}
                      </div>
                    ))}
                </div>
              ))}
            </div>
            <div className="pfoot">{occupancy} counted toward the cap{activePlayers.length !== occupancy ? ` (${activePlayers.length} signed up)` : ""} — use the roster editor to add, move or remove.</div>
          </div>
        </Section>
      </div>

      {/* Sticky save bar — diff panel IS the payload; Cancel is NOT here */}
      <div className="savebar" data-testid="savebar">
        {diffRows.length ? (
          <div className="diff"><div className="diffin">
            {/* THE IDEA IS UNCHANGED — one list drives both this panel and the request body. Only
                the language changed: it was written as a note to an engineer about PUT semantics,
                and the person reading it is deciding whether to press save. */}
            <h3>{diffRows.length} change{diffRows.length === 1 ? "" : "s"} ready to save</h3>
            {/* ROWS, NOT CHIPS. A chip wraps badly the moment a value is a field name, and these
                values are field names, times and money. */}
            <div className="dl" data-testid="diff-list">{diffRows.map((r) => (
              <div className="di" data-testid="diff-item" data-key={r.key}
                data-from={JSON.stringify(r.from)} data-to={JSON.stringify(r.to)} key={r.key}>
                <span className="dk">{r.label}</span>
                <s>{r.from}</s>
                <span className="dar" aria-hidden>→</span>
                <b>{r.to}</b>
                {r.note && <span className="dn" data-testid="diff-note">{r.note}</span>}
              </div>
            ))}</div>
            {/* A REDUCTION ALSO REMOVES THE FAKES ON THE REMOVED TEAMS, so the summary says so rather
                than promising nothing else is touched. */}
            <div className="diffnote" data-testid="diff-drop">{drop && !dropErr && drop.removeFakes.length > 0
              ? `Also removes ${drop.removeFakes.length} fake${drop.removeFakes.length === 1 ? "" : "s"} from the removed team${teamCount === originTeams - 1 ? "" : "s"}, first. Nothing else on this match is touched.`
              : "Nothing else on this match is touched."}</div>
          </div></div>
        ) : <div className="nochanges" data-testid="no-changes">No changes yet.</div>}
        {/* THE MANAGER CONFIRMATION, ON THE SAVE BAR. Cancel sends nothing — there is no request in
            flight while this is open. */}
        {mgrConfirm && (
          <div className="mgrconfirm" data-testid="mgr-confirm">
            <b>This changes who gets paid for this match.</b>
            <ul>{mgrConfirm.map((l, i) => <li key={i}>{l}</li>)}</ul>
            <div className="mgrconfirm-b">
              <button className="btn" data-testid="mgr-cancel" onClick={() => setMgrConfirm(null)}>Cancel — send nothing</button>
              <button className="btn go" data-testid="mgr-go" disabled={saving} onClick={() => { void save(true); }}>
                {saving ? "Sending…" : "Confirm and send"}</button>
            </div>
          </div>
        )}
        <div className="sbin">
          <span className="sbtxt" data-testid="sb-text">{changedKeys.length ? <><b>{changedKeys.length}</b> {changedKeys.length === 1 ? "change" : "changes"} not saved</> : "No changes"}</span>
          {msg ? <span className="sbmsg" data-testid="sb-msg" style={{ color: msg.kind === "ok" ? "#046B45" : msg.kind === "warn" ? "#7A5200" : "#A83120" }}>{msg.kind === "warn" ? "⚠ " : ""}{msg.text}</span> : null}
          <span className="sbact">
            <button className="btn" data-testid="revert" disabled={!changedKeys.length || saving} onClick={revert}>Revert</button>
            <button className="btn go" data-testid="save"
              disabled={saving || !canEdit || !!shapeErr || !!dropErr || (mode === "edit" && (!changedKeys.length || !!discountErr))}
              onClick={() => { void save(); }} title={!canEdit ? "Read-only — you don't have EDIT MATCHES" : undefined}>
              {saving ? (mode === "create" ? "Creating…" : "Saving…") : (mode === "create" ? "Create match" : "Save")}
            </button>
          </span>
        </div>
      </div>
    </div>
  );
}

const CSS = `
.me{--forest:#003326;--ink:#0d1f18;--muted:#5C6B62;--faint:#5a6961;--paper:#fff;--line:#E3E8E0;--slot:#F7F9F6;
  --mint:#2CDB87;--mintSoft:#E9FAF1;--mintEdge:#A8E7C9;--mintInk:#046B45;--amber:#FFF6D6;--amberEdge:#F0DC9B;
  --amberInk:#7A5200;--coral:#FDE9E5;--coralEdge:#F3C4BB;--coralInk:#A83120;--blue:#EFF3FF;--blueEdge:#CBD9FF;--blueInk:#1B4FCB;
  background:#F4EEE1;min-height:100vh;padding:0 0 130px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Helvetica,Arial,sans-serif;color:var(--ink);max-width:1500px;margin:0 auto}
.me .head{padding:22px 24px 14px;display:flex;gap:18px;flex-wrap:wrap}
.me .backb{background:none;border:0;padding:2px 0 6px;font-size:13px;font-weight:800;color:var(--muted);cursor:pointer;display:inline-flex;align-items:center;gap:4px}
.me .backb:hover{color:var(--forest)}
.me h1{margin:0;font-size:24px;font-weight:900;letter-spacing:-.5px;color:var(--forest)}
.me .hmeta{margin-top:7px;font-size:12.5px;color:var(--muted);display:flex;gap:9px;flex-wrap:wrap;align-items:center}
.me .chip{font-size:10px;font-weight:900;letter-spacing:.5px;text-transform:uppercase;border-radius:99px;padding:3px 9px;white-space:nowrap}
.me .chip.live{background:var(--mintSoft);color:var(--mintInk);border:1px solid var(--mintEdge)}
.me .chip.id{background:var(--slot);color:var(--muted);border:1px solid var(--line);font-variant-numeric:tabular-nums}
.me .chip.warn{background:var(--amber);color:var(--amberInk);border:1px solid var(--amberEdge)}
/* PRODUCTION: unmistakable red pill (the editor writes live matches). */
.me .chip.prod{background:#E5121B;color:#fff;border:1px solid #E5121B;box-shadow:0 0 0 2px rgba(229,18,27,.30)}
.me .cols{display:grid;grid-template-columns:1fr 400px;gap:18px;align-items:start;padding:0 24px}
@media(max-width:1100px){.me .cols{grid-template-columns:1fr}}
/* THE CHANGE LIST — a label column, the old value struck through, an arrow, the new value bold.
   The consequence line (the end time moving with the start) spans the row underneath it. */
.me .dl{display:flex;flex-direction:column;gap:7px}
.me .di{display:grid;grid-template-columns:104px auto 14px 1fr;align-items:baseline;gap:8px;font-size:12.5px}
.me .di .dk{font-weight:800;color:var(--ink)}
.me .di s{color:var(--faint);text-decoration:line-through}
.me .di .dar{color:var(--faint)}
.me .di b{font-weight:800;color:var(--ink)}
.me .di .dn{grid-column:2/-1;font-size:11.5px;font-weight:600;color:var(--faint);line-height:1.4}
.me .card{background:var(--paper);border:1px solid var(--line);border-radius:16px;box-shadow:0 9px 26px rgba(0,51,38,.06);margin-bottom:16px;overflow:hidden}
.me .card.sticky{position:sticky;top:16px}
.me .ch{display:flex;align-items:center;gap:11px;padding:13px 18px;border-bottom:1px solid var(--line)}
.me .ch h2{margin:0;font-size:12px;font-weight:900;letter-spacing:.8px;text-transform:uppercase;color:var(--muted)}
.me .ch .cnt{margin-left:auto;font-size:11px;font-weight:850;color:var(--mintInk)}
.me .cb{padding:15px 18px}
.me .grid{display:grid;grid-template-columns:repeat(2,1fr);gap:13px}
.me .grid.three{grid-template-columns:repeat(3,1fr)}
/* Guest count: the control on the left at its natural width, the hint beside it with the rest. */
.me .guestrow{margin-top:13px}
.me .guestrow .f{display:grid;grid-template-columns:120px 1fr;align-items:start;gap:12px}
.me .guestrow .f label{grid-column:1;font-size:11px}
.me .guestrow .f label .hint{display:none}
.me .guestrow .f input{grid-column:1;grid-row:2}
.me .guestrow .f::after{content:"Spots a player can buy for someone with no account";grid-column:2;grid-row:1/3;align-self:center;font-size:11.5px;font-weight:600;color:var(--faint);line-height:1.45}
/* Long fields, folded. */
.me .longshut{display:flex;align-items:flex-start;gap:10px}
.me .longtxt{flex:1;min-width:0;font-size:12.5px;line-height:1.45;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.me .longtxt.none{color:var(--faint);font-style:italic}
.me .longb{flex:none;border:1px solid var(--line);background:var(--paper);border-radius:8px;padding:5px 11px;font:inherit;font-size:11.5px;font-weight:700;color:var(--ink);cursor:pointer}
.me .longopen{display:flex;flex-direction:column;gap:7px;align-items:flex-start}
.me .longopen textarea{width:100%}
/* Collapsible section chrome. */
.me .chbtn{width:100%;background:none;border:0;border-bottom:1px solid var(--line);text-align:left;cursor:pointer;font:inherit}
.me .chbtn h2{display:flex;align-items:center;gap:7px}
.me .chbtn .dot{width:7px;height:7px;border-radius:50%;background:#C9721B;flex:none}
.me .chbtn .sum{margin-left:auto;font-size:11.5px;font-weight:600;color:var(--muted);text-align:right;min-width:0}
.me .mfacts{background:var(--paper);border:1px solid var(--line);border-radius:16px;padding:13px 16px;margin-bottom:16px}
.me .mf1{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.me .mfcity{font-size:11px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:var(--faint)}
.me .mfname{font-size:16px;font-weight:800;letter-spacing:-.2px;min-width:0}
.me .mf2{display:flex;flex-wrap:wrap;gap:4px 12px;margin-top:5px;font-size:13px;font-weight:700;color:var(--ink)}
.me .mf2 span+span::before{content:"\\00b7";margin-right:12px;color:var(--faint);font-weight:400}
.me .mf3{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-top:9px}
.me .veosw2{display:inline-flex;align-items:center;gap:7px;margin-left:auto;border:1px solid var(--line);background:var(--paper);border-radius:999px;padding:4px 11px 4px 5px;font:inherit;font-size:11.5px;font-weight:700;color:var(--muted);cursor:pointer}
.me .veosw2 i{width:30px;height:17px;border-radius:999px;background:#E7EBE7;position:relative;flex:none;transition:background .15s}
.me .veosw2 i::after{content:"";position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.2);transition:left .15s}
.me .veosw2.on{color:#0F6B4F;border-color:#BEDCCB}
.me .veosw2.on i{background:#0F6B4F}
.me .veosw2.on i::after{left:15px}
.me .nochanges{font-size:12px;font-weight:600;color:var(--faint);padding:2px 2px 6px}
.me .chbtn .caret{margin-left:9px;flex:none;color:var(--faint);font-size:11px}
.me .f{display:flex;flex-direction:column;gap:6px}
.me .f.wide{grid-column:1/-1}
.me label{font-size:10px;font-weight:900;letter-spacing:.6px;text-transform:uppercase;color:var(--muted)}
.me label .hint{display:block;margin-top:3px;font-size:10px;font-weight:700;letter-spacing:0;text-transform:none;color:var(--faint)}
.me input[type=text],.me input[type=number],.me select,.me textarea{width:100%;font-family:inherit;font-size:13px;font-weight:750;color:var(--ink);background:#fff;border:1px solid var(--line);border-radius:9px;padding:9px 11px}
.me textarea{min-height:88px;resize:vertical;line-height:1.5;font-weight:600}
.me input:focus,.me select:focus,.me textarea:focus{outline:2px solid var(--mint);outline-offset:-1px;border-color:var(--mint)}
.me input:disabled,.me select:disabled{background:var(--slot);color:var(--faint);cursor:not-allowed}
.me .money{position:relative}
.me .money span{position:absolute;left:11px;top:50%;transform:translateY(-50%);font-size:13px;font-weight:850;color:var(--muted);pointer-events:none}
/* [type=number] to out-specify ".me input[type=number]" — otherwise padding-left
   is 11px and the "$" overlay covers the leading digit ($12 -> $2). */
.me .money input[type=number]{padding-left:24px}
/* THE MONEY BOXES ARE MoneyInput, WHICH HAS NO type ATTRIBUTE, so the ".me input[type=text]" rule above never
   reached them: Price and Spot price drew as bare text with the $ on top of the digits. Same box as every other. */
.me .money input:not([type]){width:100%;font-family:inherit;font-size:13px;font-weight:750;color:var(--ink);background:#fff;border:1px solid var(--line);border-radius:9px;padding:9px 11px 9px 24px}
.me .f.dirty input,.me .f.dirty select,.me .f.dirty textarea{border-color:var(--blueEdge);background:var(--blue)}
.me .f.dirty label{color:var(--blueInk)}
/* THE DISCOUNTED PRICE BOX (Figma 23802:4057): a green edge while it holds a price, Clear inside it on the right. */
.me .f.disc.on .money input:not([type]){border-color:#1b7a4b;border-width:1.5px;padding-right:58px}
.me .f.disc.bad .money input:not([type]){border-color:var(--coralInk)}
.me .disc-clear{position:absolute;right:6px;top:50%;transform:translateY(-50%);border:0;background:none;padding:4px 6px;font:inherit;font-size:12px;font-weight:600;color:#1b7a4b;cursor:pointer;border-radius:6px}
.me .disc-clear:hover{background:#eaf6ef}
.me .disc-clear:focus-visible{outline:2px solid #1b7a4b;outline-offset:1px}
.me .disc-err{margin-top:4px;font-size:11.5px;color:var(--coralInk)}
.me .tg{display:flex;align-items:center;gap:11px;padding:9px 0}
.me .tg.tg-cell{padding:4px 0 0}
.me .tg button{width:42px;height:24px;border-radius:99px;border:1px solid var(--line);background:var(--slot);position:relative;cursor:pointer;flex:none;padding:0}
.me .tg button i{position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.2);transition:left .12s}
.me .tg button[aria-pressed=true]{background:var(--mint);border-color:#16C275}
.me .tg button[aria-pressed=true] i{left:21px}
.me .tg .tl{font-size:13px;font-weight:800;color:var(--ink)}
.me .tg .th{font-size:11px;color:var(--muted);display:block}
.me .ladder{display:grid;grid-template-columns:repeat(5,1fr);gap:10px;background:var(--slot);border:1px solid var(--line);border-radius:12px;padding:12px}
.me .ladder .f label{text-align:center}
.me .ladder input{text-align:center;font-variant-numeric:tabular-nums}
.me .ladderNote{font-size:11px;color:var(--muted);margin-top:9px;line-height:1.5}
.me .holdsWrap{overflow-x:auto;border:1px solid var(--line);border-radius:10px}
.me .holdsT{width:100%;border-collapse:collapse;font-size:12px}
.me .holdsT th{text-align:left;font-size:10px;font-weight:900;letter-spacing:.04em;text-transform:uppercase;color:var(--muted);padding:8px 10px;border-bottom:1px solid var(--line);white-space:nowrap}
.me .holdsT td{padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}
.me .holdsT tr:last-child td{border-bottom:0}
.me .holdsT .num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.me .holdsT .hsub{display:block;font-size:10.5px;color:var(--muted);margin-top:2px}
.me .hpill{display:inline-block;font-size:10.5px;font-weight:800;padding:2px 8px;border-radius:99px;border:1px solid var(--line);background:var(--slot)}
.me .hpill.ok{background:var(--mintSoft);border-color:var(--mintEdge);color:var(--mintInk)}
.me .hpill.warn{background:var(--amber);border-color:var(--amberEdge);color:var(--amberInk)}
.me .hpill.bad{background:var(--coral);border-color:var(--coralEdge);color:var(--coralInk)}
.me .ladderBtn{font:inherit;font-size:12px;font-weight:700;border:1px solid var(--line, #DCE5DF);background:#fff;border-radius:8px;padding:5px 10px;cursor:pointer;margin-right:4px}
.me .ladderNote b{color:var(--coralInk);font-weight:900}
.me .ladderNote code{background:var(--slot);border:1px solid var(--line);border-radius:5px;padding:1px 5px;font-size:10.5px}
.me .team{display:grid;grid-template-columns:1fr auto;gap:12px;align-items:center;padding:10px 12px;border:1px solid var(--line);border-radius:11px;margin-bottom:9px}
.me .team:last-child{margin-bottom:0}
.me .team .nm{display:flex;align-items:center;gap:10px;font-size:13px;font-weight:850}
.me .team .ro{font-size:12px;font-weight:800;color:var(--muted)}
.me .team .sw{width:14px;height:14px;border-radius:4px;border:1px solid rgba(0,51,38,.2);flex:none}
.me .card.danger{border-color:var(--coralEdge)}
.me .card.danger .ch{background:var(--coral);border-bottom-color:var(--coralEdge)}
.me .card.danger .ch h2{color:var(--coralInk)}
.me .dz{display:flex;align-items:center;gap:14px}
.me .dz p{margin:0;font-size:12px;color:var(--muted);line-height:1.5}
.me .dz p b{color:var(--ink);font-weight:850}
.me .dbtn{margin-left:auto;background:#fff;border:1px solid var(--coralEdge);color:var(--coralInk);font-family:inherit;font-size:12px;font-weight:900;border-radius:9px;padding:9px 15px;cursor:pointer;white-space:nowrap;flex:none}
.me .dbtn[aria-pressed=true]{background:var(--coralInk);border-color:var(--coralInk);color:#fff}
/* THE TWO CANCEL BUTTONS. "Keep the match" was an unstyled <button class="secondary"> — there was
   no .secondary rule in this stylesheet — so it inherited the browser default, took no width in a
   flex row that had already given .dbtn margin-left:auto, and wrapped onto THREE LINES. Both now
   have a real style, room, and white-space:nowrap. The row owns the margin-left:auto so .dbtn
   stops pushing against its sibling. */
/* TEAMS / SPOTS PER TEAM / CAPACITY — the same three controls Match panel renders, styled to
   this panel's own tokens rather than importing its stylesheet. */
.me .seg{display:inline-flex;background:var(--slot);border-radius:10px;padding:3px;gap:3px}
.me .seg button{border:0;background:transparent;border-radius:8px;padding:6px 16px;min-height:32px;
  font:inherit;font-size:13px;font-weight:800;color:var(--muted);cursor:pointer}
.me .seg button.on{background:#fff;color:var(--ink);box-shadow:0 1px 2px rgba(0,0,0,.10)}
.me .seg button:disabled{opacity:.5;cursor:not-allowed}
.me .step{display:inline-flex;align-items:center;gap:4px}
.me .step button{width:32px;height:32px;border:1px solid var(--line);background:#fff;border-radius:8px;
  font:inherit;font-size:15px;font-weight:900;color:var(--forest);cursor:pointer;flex:none}
.me .step button:disabled{opacity:.45;cursor:not-allowed}
.me .step.min4{display:flex}
.me .step.min4 input{flex:1 1 auto;min-width:0;text-align:center;font-weight:900}
.me .stepv{min-width:34px;text-align:center;font-size:14px;font-weight:900;color:var(--ink);
  font-variant-numeric:tabular-nums}
.me .ro{font-size:12.5px;font-weight:800;color:var(--ink);padding:7px 0;line-height:1.45}
.me .ladderNote.bad{border-color:var(--coralEdge);background:var(--coral);color:var(--coralInk);font-weight:800}
.me .cancelrow{margin-left:auto;display:flex;align-items:center;gap:10px;flex:none}
.me .cancelrow .dbtn{margin-left:0}
/* ── CREDIT EVERYONE WHO PAID. AMBER, NOT THE CANCEL RED, and its own verb. Cancelling and
   crediting-without-cancelling are two different money actions and must not read as the same one. */
.me .card.credit{border-color:#F0DCB4;background:#FFFDF8}
.me .cbtn{margin-left:auto;background:#E9A93C;border:1px solid #C08A2A;color:#2A1C05;font-family:inherit;
  font-size:12px;font-weight:900;border-radius:9px;padding:9px 15px;cursor:pointer;white-space:nowrap;flex:none}
.me .cbtn:hover:not(:disabled){background:#DC9C2C}
.me .cbtn:disabled{opacity:.45;cursor:not-allowed}
.me .creditwrap{margin-left:auto;min-width:min(420px,100%);display:flex;flex-direction:column;gap:9px}
.me .creditwrap .cancelrow{margin-left:0}
.me .creditwrap .cbtn{margin-left:0}
/* THE BREAKDOWN IS THE SAFEGUARD, four or five grouped lines and never a roster. */
.me .bd{border:1px solid var(--line);border-radius:9px;overflow:hidden;background:#fff}
.me .bdr{display:flex;align-items:center;gap:10px;padding:7px 11px;font-size:12px;border-top:1px solid var(--line)}
.me .bdr:first-child{border-top:0}
.me .bdr.skip{background:var(--slot);color:var(--muted)}
.me .bdr .n{flex:1;min-width:0;font-weight:800;color:var(--ink)}
.me .bdr.skip .n{font-weight:600;color:var(--muted)}
.me .bdr .why{font-size:11px;color:var(--muted);flex:0 0 auto}
.me .bdr .c{font-variant-numeric:tabular-nums;font-weight:800;flex:0 0 auto}
.me .bdr.skip .c{font-weight:500}
/* THE TICK IS A SENTENCE, NOT A FIELD LABEL. The .me label rule uppercases and letter-spaces every
   label in this editor, which turned "Text them / Cancelling sends its own text" into clipped
   capitals. Scoped to label.tick so the field labels keep their own treatment. */
.me label.tick{display:flex;align-items:flex-start;gap:9px;font-size:12.5px;font-weight:700;
  letter-spacing:0;text-transform:none;color:var(--ink)}
.me label.tick input{width:15px;height:15px;margin:2px 0 0;flex:none;accent-color:#12694A}
.me label.tick small{display:block;font-size:11px;color:var(--muted);margin-top:2px;font-weight:500;
  letter-spacing:0;text-transform:none;white-space:normal}
.me .nowrap{white-space:nowrap}
.me .secondary{background:#fff;border:1px solid var(--line);color:var(--forest);font-family:inherit;
  font-size:12px;font-weight:900;border-radius:9px;padding:9px 15px;cursor:pointer;flex:none}
.me .secondary:hover{background:var(--slot)}
/* The stakes sentence keeps the room it needs; the buttons take theirs. */
.me .dz p{flex:1 1 auto;min-width:0}
.me .roster{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.me .teamcol{border:1px solid var(--line);border-radius:10px;padding:8px;min-width:0}
.me .tch{font-size:10px;font-weight:900;text-transform:uppercase;letter-spacing:.5px;color:var(--muted);margin-bottom:7px;display:flex;align-items:center;gap:6px}
.me .tch .tcn{background:var(--slot);border:1px solid var(--line);border-radius:99px;padding:1px 7px;font-variant-numeric:tabular-nums;color:var(--forest)}
.me .slot{display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700;padding:6px 7px;border-bottom:1px solid #EDF1EC}
.me .slot:last-child{border-bottom:0}
.me .slot .sn{font-size:10px;font-weight:900;color:var(--faint);min-width:16px;font-variant-numeric:tabular-nums}
.me .slot .pn{min-width:0;overflow-wrap:anywhere}
.me .slot .fkb{margin-left:auto;font-size:9px;font-weight:900;letter-spacing:.4px;color:#7A5200;background:#FBF0DC;border:1px solid #E3C88A;border-radius:5px;padding:1px 5px}
.me .slot .open{color:var(--faint);font-weight:700}
.me .cnt.cap{font-variant-numeric:tabular-nums;color:var(--muted)}
.me .cnt.cap.over{color:#A83120;font-weight:800}.me .cnt.cap.over b{color:#A83120}
.me .pfoot{font-size:11px;color:var(--muted);margin-top:10px;line-height:1.5}
.me .savebar{position:fixed;left:0;right:0;bottom:0;background:var(--paper);border-top:1px solid var(--line);box-shadow:0 -8px 24px rgba(0,51,38,.09);z-index:60}
.mgrconfirm{border-top:1px solid #F0C98A;background:#FFF7EA;padding:11px 16px;font-size:13px;color:#5E3D05;line-height:1.5}
.mgrconfirm b{display:block;margin-bottom:5px;color:#4A3004}
.mgrconfirm ul{margin:0 0 9px;padding-left:18px}
.mgrconfirm li{margin:2px 0}
.mgrconfirm-b{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap}
/* PANEL MODE — the same content in Master Schedule's drawer. Only chrome changes: the drawer
   supplies the header and the production framing, so this stops claiming the viewport and the
   save bar sticks to the PANEL rather than spanning the screen behind it. */
/* THREE PARTS: the drawer's header stays, the BODY scrolls, the save bar stays. The panel used to
   be one long column inside a fixed-height drawer, so everything below Date and Start time was
   simply unreachable — Save and Revert are pinned at the bottom, and the form between them had
   nowhere to go. .cols is the body (a backtick here would END this template literal —
   which is exactly how this broke the first time); min-height:0 lets a flex child actually shrink and
   therefore scroll, and without it the column just grows and the overflow never engages. */
.me.me-panel{min-height:0;max-width:none;margin:0;background:transparent;padding:0;
  height:100%;display:flex;flex-direction:column}
.me.me-panel .cols{flex:1 1 auto;min-height:0;overflow-y:auto;padding:0 14px 10px}
.me.me-panel .savebar{position:static;flex:0 0 auto;box-shadow:0 -6px 18px rgba(0,51,38,.08)}
.me.me-panel .savebar .diff,.me.me-panel .sbin{max-width:none;padding-left:14px;padding-right:14px}
.me.me-panel .cols{grid-template-columns:1fr}
.me.me-panel .wrap{padding-left:14px;padding-right:14px}
/* Veo coverage — moved in from the drawer, same switch, same wording. */
.me .veorow{display:flex;align-items:center;justify-content:space-between;gap:12px;border:1px solid var(--line);border-radius:10px;padding:12px 13px;background:var(--slot)}
.me .veolab{font-weight:700;font-size:13px}
.me .veosub{font-size:11.5px;color:var(--muted);margin-top:2px}
.me .veohint{font-size:11px;color:var(--faint);margin-top:8px;line-height:1.5}
.me .veosw{width:44px;height:25px;border-radius:999px;border:1px solid var(--line);background:#E7EBE7;position:relative;cursor:pointer;flex:none}
.me .veosw i{position:absolute;top:2px;left:2px;width:19px;height:19px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.2);transition:left .15s}
.me .veosw.on{background:#0F6B4F;border-color:#0F6B4F}
.me .veosw.on i{left:22px}
.me .savebar .diff{max-width:1500px;margin:0 auto;padding:12px 24px 0}
.me .diffin{background:var(--blue);border:1px solid var(--blueEdge);border-radius:12px;padding:11px 14px}
.me .diffin h3{margin:0 0 8px;font-size:10px;font-weight:900;letter-spacing:.8px;text-transform:uppercase;color:var(--blueInk)}
.me .dl{display:flex;flex-wrap:wrap;gap:8px}
.me .di{background:#fff;border:1px solid var(--blueEdge);border-radius:99px;padding:5px 12px;font-size:11.5px;font-weight:850;color:var(--ink)}
.me .di b{color:var(--blueInk)}
.me .di s{color:var(--faint);text-decoration:line-through;font-weight:700}
.me .diffnote{font-size:11px;color:var(--blueInk);margin-top:9px;line-height:1.5;font-weight:700}
/* The duplicate refusal and the UNKNOWN outcome. Loud on purpose — both are states where pressing
   the button again is the wrong instinct. */
.me .dupe{margin:12px 0;padding:11px 13px;border:1.5px solid #e6c9a8;background:#fdf6ee;border-radius:12px;font-size:13px;color:#6b4a1f;line-height:1.55}
.me .dupe b{color:#5a3a12}
.me .dupe-actions{display:flex;gap:10px;align-items:center;margin-top:8px;flex-wrap:wrap}
.me .dupe-actions a{font-weight:700;text-decoration:underline;color:#5a3a12}
.me .dupe-actions button{border:1px solid #e6c9a8;background:#fff;border-radius:8px;padding:4px 10px;font:inherit;font-size:12.5px;cursor:pointer;color:#5a3a12}
.me .dupe-actions button:disabled{opacity:.5;cursor:default}
.me .sbin{max-width:1500px;margin:0 auto;padding:12px 24px;display:flex;align-items:center;gap:14px}
.me .sbtxt{font-size:12.5px;font-weight:850;color:var(--muted)}
.me .sbtxt b{color:var(--forest)}
.me .sbmsg{font-size:12.5px;font-weight:850}
.me .sbact{margin-left:auto;display:flex;gap:9px}
.me .btn{font-family:inherit;font-size:12.5px;font-weight:900;border-radius:9px;padding:10px 17px;cursor:pointer;border:1px solid var(--line);background:#fff;color:var(--forest)}
.me .btn.go{background:var(--forest);border-color:var(--forest);color:#fff}
.me .btn.go:disabled{background:var(--slot);border-color:var(--line);color:var(--faint);cursor:not-allowed}
.me .btn:disabled{color:var(--faint);cursor:not-allowed}
`;
