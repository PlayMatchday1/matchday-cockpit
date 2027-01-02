"use client";

// Gameday Ops (Phase 15) — a triage board, not a schedule. It answers "what is about
// to go wrong" for one day, read LIVE from the API, sorted by the REAL kickoff instant
// (startDateUtc), banded, with the fake-spot ladder as a countdown and auto-cancel
// driving each tile's colour. Built from today-v1_6.html; where the mockup and the API
// conflicted the API won (see docs/matchday-api-facts.md "Gameday Ops"):
//   • order by startDateUtc, no per-city offset maths (the API carries the instant);
//   • current fakes are OBSERVED (_count.fakePlayers), the ladder only forecasts;
//   • cancelled = isCancelled (not autoCanceled, a policy flag).
// All board maths live in the shared, tested gamedayModel. The tile is ONE <button>;
// the roster link and Veo control are SPANS with role + keyboard handling, because a
// <button> cannot nest inside a <button> (it silently ends the outer one).

import { accountMoney, cityObjectAccount, isUsAccount } from "@/lib/cityAccount";
import { categoryTag } from "@/lib/matchCategories";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { envBadge } from "@/lib/matchEnvBadge";
import { DRAWER_ENV } from "@/lib/matchEnv";
import { NEEDED_NOW_MIN, neededNowMax, adjustNumber, gameOnLine, makesMatchNow, playersSee, showNowVerdict, storedWords, type NeededStored, type PlayersNeeded } from "@/lib/playersNeeded";
import { fakesToMake } from "@/lib/match193Fields";
import { discountOn } from "@/lib/matchDiscount";
import { appPill, appRowAfterReading, waitlistCountMissing, waitlistTag, type AppRow } from "@/lib/appPill";
import { appPillFont } from "@/fonts/gameday";
import { centsToDollars } from "@/lib/matchMoney";
import MatchSidePanel, { MATCH_SIDE_PANEL_CSS } from "@/components/MatchSidePanel";
import { useCrmConversationOptional } from "@/lib/crmConversation";
import LogHealthBanner from "@/components/LogHealthBanner";
import MatchOpsSectionSheet from "@/app/(internal)/match-ops/MatchOpsSectionSheet";
import { usePageChrome, useSectionNav } from "@/components/SectionNav";
import type { RailItem } from "@/app/(internal)/match-ops/sections";
import RefreshIcon from "@/components/RefreshIcon";
import { useAuth, canEditMatches } from "@/lib/useAuth";
import {
  type ApiMatch, type BoardFilter, type MatchGroup, GROUPS, byKickoff, matchGroup, minsUntil, fmtDur, localClock, deadlineClock, tzAbbr,
  realCount, fakeCount, capacity, openSpots, teamCount, short, shortBy, fill, flags, attention,
  acLevel, minsToDeadline, nextRelease, nextMark, inCities, passesFilter, stillToCome, riskTier, snapRail, vsMin, vsMinDelta, STD_LEAD, MARKS, autoCancels,
  atRisk, fieldSpots, dayBucket, DAY_BUCKETS, passesStrip, meter, showsDeadline, type DayBucket, type StripKey,
  bannerUrgent, riskSubtitle, isMade,
} from "@/lib/gamedayModel";
import { reviewCell } from "@/lib/gamedayReviews";
import { spotTiles, type SpotTiles } from "@/lib/gamedaySpots";
import {
  fakesFor, rungFor, markInForce, rungKey, spotsLeftWriteDiff, spotsLeftNow, type Ladder,
} from "@/lib/fakeLadder";

const ENV = DRAWER_ENV; // the board reads and edits the same environment as the drawer

/** The strip tiles' names, for the empty state — so it says which filter found nothing. */
const STRIP_LABEL: Record<StripKey, string> = {
  all: "All matches", risk: "Needs attention", soon: "Still to come", live: "In play", fill: "Real spots filled",
};

const localYMD = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addDays = (ymd: string, n: number) => { const [y, m, d] = ymd.split("-").map(Number); const dt = new Date(y, m - 1, d + n); return localYMD(dt); };
const dayLabel = (ymd: string) => { const [y, m, d] = ymd.split("-").map(Number); return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" }); };
// Phone day label: "Sun, Aug 9" — the long weekday+month+year won't fit a 44px band.
const shortDay = (ymd: string) => { const [y, m, d] = ymd.split("-").map(Number); return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }); };
const clockNow = (nowMs: number) => new Date(nowMs).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

async function authFetch(path: string): Promise<Response> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  return fetch(path, { headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) }, cache: "no-store" });
}

/* ── MATCHES CUT SHORT (2026-11-02) ─────────────────────────────────────────────────────────────
 * The city manager marks a match that started and stopped early: lights, weather, an injury. The
 * mark lives in Clubhouse (match_cut_short, /api/matchday/{env}/cut-short), logged in change_log, and
 * Player Chats drafts credit a player who asks about a marked match like a match we cancelled. */
type CutMark = { match_id: number; reason: "lights" | "weather" | "injury" | "other"; minutes_played: number; note?: string | null };
const CUT_LABEL: Record<CutMark["reason"], string> = { lights: "Lights", weather: "Weather", injury: "Injury", other: "Other" };
async function authJson(path: string, method: "POST" | "DELETE", body?: unknown): Promise<{ ok: boolean; j: Record<string, unknown> }> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  const res = await fetch(path, { method, headers: { "content-type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }).catch(() => null);
  const j = res ? ((await res.json().catch(() => ({}))) as Record<string, unknown>) : { error: "No answer" };
  return { ok: !!res?.ok, j };
}

function CutShortControl({ m, mark, onSaved }: { m: ApiMatch; mark: CutMark | null; onSaved: (id: number, mark: CutMark | null) => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<CutMark["reason"]>(mark?.reason ?? "lights");
  const [mins, setMins] = useState(String(mark?.minutes_played ?? ""));
  const [note, setNote] = useState(mark?.note ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    setBusy(true); setErr(null);
    const minutes = Number(mins);
    const r = await authJson(`/api/matchday/${ENV}/cut-short`, "POST", { match_id: m.id, reason, minutes_played: minutes, note: note.trim() || null });
    setBusy(false);
    if (!r.ok) { setErr(String(r.j.error ?? "Didn't save.")); return; }
    if (r.j.outcome !== "landed") { setErr(`Saved as ${String(r.j.outcome)}: reload to check it.`); return; }
    onSaved(m.id, { match_id: m.id, reason, minutes_played: minutes, note: note.trim() || null });
    setOpen(false);
  };
  const remove = async () => {
    setBusy(true); setErr(null);
    const r = await authJson(`/api/matchday/${ENV}/cut-short?match_id=${m.id}`, "DELETE");
    setBusy(false);
    if (!r.ok) { setErr(String(r.j.error ?? "Didn't remove.")); return; }
    onSaved(m.id, null);
  };
  if (!open) {
    return (
      <div className="gcut" data-testid="gday-cut" data-id={m.id}>
        {mark ? <>
          <span data-testid="gday-cut-state">Cut short: {CUT_LABEL[mark.reason]}, {mark.minutes_played} min played</span>
          <button type="button" className="gbtn" disabled={busy} onClick={() => setOpen(true)}>Edit</button>
          <button type="button" className="gbtn" disabled={busy} data-testid="gday-cut-remove" onClick={() => void remove()}>Remove</button>
        </> : <button type="button" className="gbtn" data-testid="gday-cut-open" onClick={() => setOpen(true)}>Mark cut short</button>}
        {err && <span className="gverdict failed">{err}</span>}
      </div>
    );
  }
  return (
    <div className="gcut" data-testid="gday-cut-form" data-id={m.id}>
      <span className="glab">Cut short</span>
      <select value={reason} onChange={(e) => setReason(e.target.value as CutMark["reason"])} data-testid="gday-cut-reason">
        {(Object.keys(CUT_LABEL) as CutMark["reason"][]).map((r) => <option key={r} value={r}>{CUT_LABEL[r]}</option>)}
      </select>
      <label className="gcutmin">Minutes played <input type="number" min={0} max={240} inputMode="numeric" value={mins} onChange={(e) => setMins(e.target.value)} data-testid="gday-cut-mins" /></label>
      {reason === "other" && <input type="text" placeholder="What happened" value={note} onChange={(e) => setNote(e.target.value)} data-testid="gday-cut-note" />}
      <button type="button" className="gpri" disabled={busy || mins.trim() === ""} data-testid="gday-cut-save" onClick={() => void save()}>{busy ? "Saving…" : "Save"}</button>
      <button type="button" className="gbtn" disabled={busy} onClick={() => { setOpen(false); setErr(null); }}>Cancel</button>
      {err && <span className="gverdict failed" data-testid="gday-cut-error">{err}</span>}
    </div>
  );
}

const PANEL_W = 600; // the in-place match panel (replaces the old side drawer + "Open full editor")
/* CAPPED AT 760, the same width the Fields drawer uses (FieldsView: min(760px,96vw)).
 *
 * IT WAS 820 AND THAT ATE THE LIST. At 1600 the panel took 820px of edge and the board's rows were
 * clipped mid-bar — the SPOTS column rendered "36 total of 3…" with the rest running under the
 * panel. A drawer that makes the thing behind it unreadable is not a wider drawer, it is a modal
 * that forgot to say so. 760 keeps the teams grid's name-plus-phone rows (the reason it widened in
 * the first place) and gives the board back 60px at every width above 1600. */
/* THE WIDE CAP, AND IT IS 900 BECAUSE THE REASON FOR 1400 EXPIRED.
 *
 * 1400 was set when the roster genuinely broke narrow: at 760 each team card was 346px and each
 * roster row had 322px of usable width for 341px of content, so Move and remove were clipped, the
 * card scrolled sideways, and the player NAME — the only flexible column — collapsed to zero on
 * all 32 rows of match 18969. That was real.
 *
 * IT IS NOT REAL ANY MORE. The row was rebuilt as fixed tracks with the name as the one that gives
 * (see .mp-player), and .mp-teams got its own CONTAINER query. Re-measured on that same match
 * 18969, 32 rows across four teams, at every panel width from 600 to 1400: ZERO rows overflow,
 * ZERO names collapse, and the name is 348px at 760 and 188px even at 600. The failure the 1400
 * was protecting against cannot be reproduced.
 *
 * WHAT 1400 COST INSTEAD. The panel opens on the FORM, not the roster, and .mp-grid is 1fr 1fr —
 * so a match-name input rendered 665px wide. And in a 1680 window it left the board 280px, which
 * is the exact failure the 820 comment three lines up was written to prevent: "a drawer that makes
 * the thing behind it unreadable is not a wider drawer, it is a modal that forgot to say so."
 *
 * AT 900, MEASURED ON 18969: the teams grid stays ONE card per row, the card is 841px, each roster
 * row 819px, the player name 488px — wider than the 313px it got at 1400, because one-up hands
 * each card the whole panel. The form field is 415px instead of 665px, and the board keeps 780px
 * of a 1680 window instead of 280px. The trade is two teams side by side for one, and the roster
 * is better off for it.
 *
 * The stylesheet also holds this to 92vw so the board stays visible, and it applies only when the
 * chat dock is NOT beside the panel — when they coexist the panel keeps PANEL_W so the two fit. */
const PANEL_W_WIDE = 900;
const DOCK_W = 360;  // the CRM chat dock's expanded width — they sit side-by-side at ≥1600

// ONE BOARD, TWO CALLERS. Match Ops renders it bare; the city-manager tier passes three props.
// Everything else — the rails, the bands, the fake-spot ladder, the decide-by countdown, the
// grouping, both layouts — is the same component, because the difference between the two pages is
// WHICH MATCHES, not what a match looks like.
//
//   endpoint    where the day comes from. Default is the admin route (every city). The city tier
//               passes its own, which is scoped server-side from the session.
//   lockedCity  renders the city control as a single locked chip instead of the chip row. The lock
//               is a UI fact, not the security: the scoped endpoint has already decided.
//   onOpenMatch replaces "open the match panel". The city tier sends the operator to the match's
//               Manager Pay row instead — the panel, the roster and the cancel preview are all
//               things this tier must not reach, and the routes behind them refuse it anyway.
//               When this is set the panel is never mounted at all.
//   nav         the board renders the app bar itself (its refresh + freshness stamp share that
//               44px band), so the caller's nav list has to reach it here rather than from the
//               layout. Omitted = the Match Ops list, as before.
export default function GamedayBoard({
  endpoint,
  lockedCity = null,
  onOpenMatch,
  nav,
}: {
  endpoint?: string;
  lockedCity?: string | null;
  onOpenMatch?: (id: number) => void;
  nav?: { items: RailItem[]; title: string };
} = {}) {
  const router = useRouter();
  const { appUser } = useAuth();
  const [today] = useState(() => localYMD(new Date()));
  const [date, setDate] = useState(today);
  const [matches, setMatches] = useState<ApiMatch[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // When the DATA landed — not the wall clock. null until the first successful fetch.
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [staleFail, setStaleFail] = useState(false); // last manual refresh failed; rows are old but kept
  /* THE all/att/upc FILTER STATE IS GONE. Both pill rows that drove it were replaced by the stat
   * strip, so nothing could set it and nothing but its own reader could read it — state that looks
   * like a control and is not is how the next person ships a bug against it. */
  /* ── THE STAT STRIP'S SELECTION ───────────────────────────────────────────────────────────────
   * `null` is "no bucket filter". Only risk / soon / live are selectable; All matches and Real
   * spots filled are read-outs, and the board does not wire them as filters at all rather than
   * wiring them to a no-op. Clicking the active tile again clears, which is why this is a single
   * nullable key and not a set. */
  const [strip, setStrip] = useState<StripKey | null>(null);
  // Cut-short marks for the day's started matches. A failed read shows no marks; it never blocks the board.
  const [cutMarks, setCutMarks] = useState<Record<number, CutMark>>({});
  // The spot tiles' lookups failing is said on the tiles, not swallowed (gamedaySpots.withSpots).
  const [spotsErr, setSpotsErr] = useState<string | null>(null);
  /* WHAT PLAYERS SEE (the APP pill, src/lib/appPill.ts). Each row carries its own row of the player list (m.app),
   * read with the day. `appErr`: that read failed, so no row has a pill and the header says why. `appPatch`: after
   * a save on a row, the one number the answer that came back is newer about; dropped when the day next loads. */
  const [appErr, setAppErr] = useState<string | null>(null);
  const [appPatch, setAppPatch] = useState<Record<number, AppRow>>({});
  // Rows the player list sent with a holdSummary but no waitlist count: the header says so (waitlistCountMissing).
  const waitMissing = useMemo(() => waitlistCountMissing(matches.map((x) => x.app)), [matches]);
  const patchApp = (id: number, reading: PlayersNeeded | null) => {
    const next = appRowAfterReading(matches.find((x) => x.id === id)?.app, reading);
    if (next) setAppPatch((p) => ({ ...p, [id]: next }));
  };
  /* WHICH SECTIONS ARE OPEN. Finished starts CLOSED — it is the largest section by the end of a
   * day and it is the one nobody is acting on. */
  const [openSec, setOpenSec] = useState<Record<DayBucket, boolean>>({ soon: true, live: true, done: false, cx: false });
  /* ── WHICH ROWS HAVE THEIR CONTROLS OPEN ──────────────────────────────────────────────────────
   * SEVERAL AT ONCE, DELIBERATELY. A single nullable id would have made this an accordion, and the
   * job it is for is comparing: an operator seeding spots across the four Austin matches wants all
   * four sets of numbers on the screen, not one at a time with the others folded behind the one
   * they are reading. Nothing about the state is expensive — the block is markup, not a fetch. */
  const [adjusting, setAdjusting] = useState<Record<number, boolean>>({});
  const toggleAdjust = useCallback((id: number) => setAdjusting((p) => ({ ...p, [id]: !p[id] })), []);
  /* PENDING MINIMUM ADJUSTMENTS, per match id, from either stepper — the banner's or a row's. A
   * value here means the operator has stepped but not saved. It is DISCARDED for THAT MATCH when
   * the editor opens on it — see openDrawer. */
  const [pendingMin, setPendingMin] = useState<Record<number, number>>({});
  /* THE OTHER TWO PENDING VALUES. Fakes and the 3h rung follow the same local-then-save shape as
   * the minimum: step freely, nothing leaves the browser until Save. */
  /* ONE PENDING VALUE FOR THE ONE FAKE CONTROL: the spots-shown-as-left rung. */
  const [pendingSpots, setPendingSpots] = useState<Record<number, number>>({});
  /* SPOTS TO MAKE NOW (1.93; src/lib/playersNeeded.ts). The server's reading per match, asked for only when a
   * control block for a hold-rules match is on screen, once per match per load of the day; and the pending
   * value of its stepper. null = asked and this API has no such reading. */
  const [neededBy, setNeededBy] = useState<Record<number, PlayersNeeded | null>>({});
  const [pendingNeeded, setPendingNeeded] = useState<Record<number, number>>({});
  /* A lower minimum that would make a waiting match now, held until staff say yes (saveMin). */
  const [confirmMin, setConfirmMin] = useState<Record<number, { next: number; question: string }>>({});
  const neededAsked = useRef<Set<number>>(new Set());
  const loadNeeded = useCallback((id: number, force = false) => {
    if (!force && neededAsked.current.has(id)) return;
    neededAsked.current.add(id);
    void authFetch(`/api/matchday/${ENV}/matches/${id}/players-needed`).then(async (r) => {
      const j = r.ok ? await r.json().catch(() => null) : null;
      setNeededBy((p) => ({ ...p, [id]: j && j.present === true ? (j as PlayersNeeded) : null }));
    }).catch(() => { neededAsked.current.delete(id); });
  }, []);
  /* ── ONE PANEL, TWO TABS ──────────────────────────────────────────────────────────────────────
   * Not a second drawer. Open match chat opens the SAME panel on Chat; a row opens it on Details.
   * The tab is panel state, so switching does not unmount MatchPanel and unsaved edits survive —
   * see the render, where Details is HIDDEN rather than removed. */
  const [panelTab, setPanelTab] = useState<"details" | "chat">("details");
  const [saveState, setSaveState] = useState<Record<number, { s: "saving" | "landed" | "failed" | "unknown"; msg: string }>>({});
  const [cities, setCities] = useState<Set<string>>(new Set());
  const [drawerId, setDrawerId] = useState<number | null>(null);
  const [drawerDirty, setDrawerDirty] = useState(false);
  // The dock collision. The CRM chat dock is already a right-edge column; the panel wants the same
  // edge. ≥1600 they coexist (panel sits left of the dock, main shrinks). <1600 opening the panel
  // COLLAPSES the dock to its rail — the thread and draft live in the provider, so nothing is lost;
  // it is not reopened when the panel closes (the operator's choice). Said once, the first time.
  // NULL in the city-manager shell, which mounts no CRM provider on purpose. Every use below is
  // guarded — see useCrmConversationOptional.
  const crm = useCrmConversationOptional();
  const [wide, setWide] = useState(false);
  // The day's marks, for the matches that have started. Keyed on the id list so a quiet refresh that
  // returns the same matches doesn't refetch.
  const startedIds = matches.filter((x) => { const b = dayBucket(x, Date.now()); return b === "live" || b === "done"; }).map((x) => x.id).join(",");
  useEffect(() => {
    if (!startedIds) { setCutMarks({}); return; }
    let live = true;
    void authFetch(`/api/matchday/${ENV}/cut-short?ids=${startedIds}`).then(async (r) => {
      if (!r.ok || !live) return;
      const j = (await r.json().catch(() => ({}))) as { marks?: CutMark[] };
      if (live) setCutMarks(Object.fromEntries((j.marks ?? []).map((x) => [x.match_id, x])));
    }).catch(() => {});
    return () => { live = false; };
  }, [startedIds]);
  const [dockNotice, setDockNotice] = useState(false);
  const dockNoticeShown = useRef(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(min-width: 1600px)");
    const on = () => setWide(mq.matches); on();
    mq.addEventListener("change", on); return () => mq.removeEventListener("change", on);
  }, []);
  useEffect(() => {
    if (drawerId == null || wide) return;
    if (crm?.dockedThreadId && crm.dockOpen) {
      crm.setDockOpen(false); // collapse only — dockedThreadId + drafts stay in the provider
      if (!dockNoticeShown.current) { dockNoticeShown.current = true; setDockNotice(true); }
    }
  }, [drawerId, wide, crm?.dockedThreadId, crm?.dockOpen, crm]);
  const coexist = drawerId != null && wide && !!crm?.dockedThreadId && crm.dockOpen;
  const panelW = wide && !coexist ? PANEL_W_WIDE : PANEL_W;
  const [toast, setToast] = useState<{ t: string; bad?: boolean } | null>(null);
  // Snapshot is the ONLY layout. The Detail card view and its Snapshot/Detail toggle were removed
  // — the whole day on one screen is the job, and a second layout was a fork nobody chose.
  // A stale ?view=detail bookmark is simply ignored: nothing reads the param, so the page loads.
  // Phone-only: the "Gameday Ops ▾" title opens the screen picker (replaces the tab strip).
  const [pickerOpen, setPickerOpen] = useState(false);
  const mheadRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
  }, []);
  const badge = envBadge(ENV);
  const updatedLabel = updatedAt == null ? "—" : clockNow(updatedAt);
  // `now` already ticks every 30s, so the "Nm ago" figure stays honest without its own timer.
  const staleMins = updatedAt == null ? 0 : Math.floor((now - updatedAt) / 60000);


  const say = (t: string, bad = false) => { setToast({ t, bad }); setTimeout(() => setToast(null), 2800); };

  // `quiet` = a manual refresh: keep the current rows on screen instead of flashing the loader,
  // and NEVER blank the table on failure. Stale data the manager knows is stale beats an empty page.
  const load = useCallback(async (d: string, quiet = false) => {
    if (quiet) setRefreshing(true); else setLoading(true);
    if (!quiet) setErr(null);
    setStaleFail(false);
    let landed = false;
    try {
      const res = await authFetch(`${endpoint ?? `/api/matchday/${ENV}/gameday`}?date=${d}`);
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (quiet) setStaleFail(true); else { setErr(j?.error ?? `HTTP ${res.status}`); setMatches([]); }
      } else { setMatches((j.matches ?? []) as ApiMatch[]); setSpotsErr(j.spotsError ?? null); setAppErr(j.appError ?? null); setAppPatch({}); landed = true; }
    } catch (e) {
      if (quiet) setStaleFail(true); else { setErr(e instanceof Error ? e.message : String(e)); setMatches([]); }
    }
    // THE TIMESTAMP MOVES ONLY WHEN DATA LANDED. A clock that ticks regardless is a clock
    // pretending to be a freshness indicator.
    if (landed) setUpdatedAt(Date.now());
    setLoading(false); setRefreshing(false);
  }, [endpoint]);

  /* ── PUBLISHED TO THE SHELL'S ONE APP BAR ──────────────────────────────────────────────────
   * Gameday Ops used to render its own MatchOpsMobileBar to get these two slots, which is how a
   * second bar could end up on screen. The slots go through the one bar now. The SECTION list is
   * not published here: the match-ops and city layouts already publish theirs, and this page is
   * rendered under both. */
  usePageChrome(
    () => ({
      leading: badge.tone === "prod" ? <span className="livedot" aria-hidden /> : null,
      actions: (
        <span className="mfresh" data-testid="m-fresh">
          <span className={"mstamp" + (staleFail ? " failed" : staleMins >= 2 ? " stale" : "")} data-testid="m-updated-at">
            {/* KEEP THE TIME and APPEND the age — "11:51 PM · 3m ago". */}
            {staleFail ? "not refreshed" : updatedAt == null ? "…" : staleMins >= 2 ? `${updatedLabel} · ${staleMins}m ago` : updatedLabel}
          </span>
          <button type="button" className="mrefresh" data-testid="m-gday-refresh" disabled={refreshing}
            aria-label="Refresh the board" onClick={() => void load(date, true)}>
            <RefreshIcon size={19} spinning={refreshing} />
          </button>
        </span>
      ),
    }),
    [badge.tone, staleFail, staleMins, updatedAt, updatedLabel, refreshing, load, date],
  );
  useEffect(() => { void load(date); }, [date, load]);
  // 15s, not 30s: this clock drives the freshness age, and at 30s the "2 minutes" threshold
  // could be reported up to half a minute late — which reads as "the stamp is not ageing".
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 15000); return () => clearInterval(t); }, []);
  // Phone: glue the sticky group subheads directly under the sticky header. The header
  // is 3 fixed 44px bands + the 3px prod strip (~135px), but measure it so a wrapped
  // chip row can't shove a group header under the wrong offset. Harmless on desktop
  // (mhead is display:none → 0, and desktop group heads aren't sticky).
  useEffect(() => {
    const set = () => { const h = mheadRef.current?.getBoundingClientRect().height ?? 0; document.documentElement.style.setProperty("--gd-hdrh", `${Math.round(h) + 3}px`); };
    set(); window.addEventListener("resize", set); return () => window.removeEventListener("resize", set);
  }, []); // the mhead is 3 fixed bands — height is constant; only mount + viewport resize matter

  const guardLeave = () => { if (drawerDirty) { say("Save or revert first.", true); return false; } return true; };
  /* ── WHAT A DAY CHANGE DID TO A PENDING STEPPER EDIT: NOTHING, SILENTLY ───────────────────────
   * guardLeave() only ever asked the EDITOR whether it was dirty. The pending maps are keyed by
   * match id and were never cleared here, so a stepped-but-unsaved value survived the day change
   * intact and invisibly: the new day's rows do not include that match, so nothing on screen
   * showed the draft, and it reappeared — along with its save verdict — the moment the operator
   * navigated back. On a board where only a banner could hold a draft that was nearly unreachable.
   * With a draft available on every row it is a trap: an edit you cannot see is an edit you cannot
   * revert, and the Save button for it is on a page you are not looking at.
   *
   * IT IS NOW A VISIBLE DISCARD, NOT A BLOCK. Blocking the day change would have been consistent
   * with the editor's "Save or revert first", and it would have been the wrong call: the row
   * holding the draft may be filtered out of the current view, in which case there is no control
   * on screen to revert with and the operator is stranded on a date. Discarding and SAYING SO
   * leaves them free to move and tells them what it cost. */
  const goDay = (d: string) => {
    if (!guardLeave()) return;
    const drafts = new Set([...Object.keys(pendingMin), ...Object.keys(pendingSpots)]).size;
    if (drafts > 0) {
      setPendingMin({}); setPendingSpots({}); setSaveState({});
      say(`${drafts} unsaved adjustment${drafts === 1 ? "" : "s"} discarded — changing day.`, true);
    }
    setAdjusting({});
    if (drawerId != null) setDrawerId(null);
    setDate(d);
  };

  // scope = the city selection; the STATS (filter counts, band counts) derive from it,
  // not just the grid.
  const scope = useMemo(() => matches.filter((m) => inCities(m, cities)), [matches, cities]);
  const counts = useMemo(() => ({
    all: scope.length,
    att: scope.filter((m) => attention(m, now)).length,
    upc: scope.filter((m) => stillToCome(m, now)).length, // §0: the ONE predicate the group + rows use
  }), [scope, now]);
  const cityNames = useMemo(() => {
    const map = new Map<string, number>();
    for (const m of matches) { const c = m.field?.city?.name; if (c) map.set(c, (map.get(c) ?? 0) + 1); }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [matches]);

  /* ── THE STRIP ────────────────────────────────────────────────────────────────────────────────
   * Every figure derives from `scope` — the CITY-filtered set — not from `matches`. A tile that
   * counted the whole day while the grid showed one city would be describing a different page. */
  const strips = useMemo(() => {
    const soon = scope.filter((m) => dayBucket(m, now) === "soon");
    const live = scope.filter((m) => dayBucket(m, now) === "live");
    const risk = scope.filter((m) => atRisk(m, now));
    // CANCELLED MATCHES COUNT NOWHERE IN THE STRIP, and Paid + Member + Promo = Real by construction.
    const tiles = spotTiles(scope, fieldSpots);
    const f = tiles.fill;
    const cityCount = new Set(scope.map((m) => m.field?.city?.name).filter(Boolean)).size;
    const nextKick = soon.length ? soon.slice().sort(byKickoff)[0] : null;
    return { soon, live, risk, fill: f, tiles, spotsErr, cityCount, nextKick, allCount: scope.length,
             riskSub: riskSubtitle(scope, now, date === today) };
  }, [scope, now, spotsErr]);

  /* THE GRID. City first, then the bucket — the two COMPOSE, so Austin + In play is Austin
   * matches in play and nothing else. Neither ever widens the other. */
  const shown = useMemo(
    () => scope.filter((m) => passesStrip(m, now, strip)).sort(byKickoff),
    [scope, now, strip],
  );
  const sections = useMemo(
    () => DAY_BUCKETS.map((B) => ({ B, rows: shown.filter((m) => dayBucket(m, now) === B.k) })),
    [shown, now],
  );
  /* `isToday` WAS HERE AND IS GONE with the default view's banners — it existed to tell
   * defaultBanners() whether to interrupt at all. The two remaining readers of that question,
   * riskSubtitle() and riskCities, each pass `date === today` themselves. */
  /* ── WHICH BANNERS RENDER, AND WHEN: NEEDS ATTENTION, AND NOWHERE ELSE ────────────────────────
   * NEEDS ATTENTION: every short match, as a banner INSTEAD of a row. That filter is what the
   * banner format is for - the operator asked for the list, so the list is the interrupt, and the
   * table is not drawn at all beneath it.
   *
   * EVERY OTHER VIEW, INCLUDING THE DEFAULT ONE: rows, never banners. The slot renders nothing.
   *
   * THE DEFAULT VIEW USED TO DRAW UP TO THREE OF THEM and that was the defect. The same match was
   * on the screen twice — a red card at the top and a row in the table below — in two visual
   * languages, each carrying its own copy of the controls. On a 390px phone the cards were most of
   * the first screen, so the match the operator had come to find was under them, and the one they
   * were being shown was also under them, further down, looking like a different match.
   *
   * ONE MATCH, ONE PLACE ON THE PAGE. The urgent ones are not lost by this: the Needs attention
   * tile counts them, its subtitle names the soonest deadline, the city chip goes red, and every
   * row that qualifies carries its own "cancels in" chip. Four signals, none of them a duplicate
   * row. And the steppers the cards existed to carry now reach EVERY match through Adjust, so the
   * card is no longer the only way to touch them. */
  /* `visible` fed the old grouping and now only supplies the panel's prev/next siblings. It
   * follows the strip, which is the only selection the page still has. */
  const visible = shown;
  const risky = useMemo(() => scope.filter((m) => atRisk(m, now)).sort(byKickoff), [scope, now]);
  const bannerMode = strip === "risk";
  /* Matches with a counted row on a team they no longer have (lib/gamedaySpots Stranded), in the
   * chosen cities, cancelled ones left out: nobody plays a cancelled match. */
  const stranded = scope.filter((m) => !m.isCancelled && ((m.spots?.stranded?.fakes.length ?? 0) + (m.spots?.stranded?.reals.length ?? 0)) > 0);
  const banners = bannerMode
    ? risky.slice().sort((a, b) => minsToDeadline(a, now) - minsToDeadline(b, now))
    : [];
  /* CITIES HOLDING AN AT-RISK MATCH, for the chip's risk style. Derived from `matches`, not
   * `scope`: selecting Austin must not stop Houston's chip from showing that Houston has a
   * problem — that is the one moment the operator most needs to see it. */
  /* ONLY CITIES WITH AN URGENT MATCH. It used to be every city holding a short match, which on
   * tomorrow's board is EVERY city - a row of red chips that means "this day has not sold yet",
   * which is not what red is for. Restricted to the same predicate the default banner uses, so on
   * a future date no chip is red. */
  const riskCities = useMemo(() => {
    const set = new Set<string>();
    for (const m of matches) if (bannerUrgent(m, now, date === today)) { const c = m.field?.city?.name; if (c) set.add(c); }
    return set;
  }, [matches, now, date, today]);

  /* ── THE ONE WRITE ON THIS PAGE ───────────────────────────────────────────────────────────────
   * KEYED ON THE ACTUAL EDIT MATCHES RIGHT, not on whether a callback was passed.
   *
   * The first version of this read `!onOpenMatch` — inferring write capability from the presence
   * of a prop. That is a proxy, and it fails the day someone wires onOpenMatch into
   * /city/gameday for any reason: the stepper would go live for a tier that must never reach a
   * write, and nothing in the diff would look wrong. `canEditMatches` is the same permission the
   * write route enforces server-side; this is the courtesy half of that check, and the route is
   * still what actually holds. */
  const canEditMin = canEditMatches(appUser);
  /* LOWERING THE MINIMUM GENUINELY RESCUES THE MATCH — PROVEN, NOT ASSUMED.
   *
   * Staging experiment, 2026-09-01. Two identical matches, both armed (autoCanceled true,
   * autoCanceledMinutes 20) and both short (0 real against a minimum of 9), deadline 20:55:34:
   *   A CONTROL   left at min 9  -> isCancelled TRUE  by 21:00
   *   B TREATMENT min -> 0 at 20:51 -> isCancelled FALSE, still false at 21:07
   * The control firing is what makes the treatment mean anything: it proves the mechanism is live
   * and observable, so B staying up is a prevented cancel and not a quiet worker. B was watched for
   * twelve minutes past A's cancellation, so it is not merely slower.
   *
   * The cancel fires LATE by a VARIABLE margin — 10 seconds past nominal in one run, about four
   * minutes forty in another. The countdown is a guide, not a contract, and the banner does not
   * promise otherwise.
   *
   * AND FAKE SPOTS DO NOT COUNT TOWARD THE MINIMUM — proven the same evening with a fixture where
   * the two hypotheses disagree: real 0, fake 16, minimum 3. Total was five times the minimum and
   * it cancelled anyway. So the countdown is REAL for exactly the matches this page was built for:
   * a match propped up by fakes still cancels, and `short()` keying on realCount is right. */
  const stepperReason = canEditMin
    ? "Lowering the minimum TO OR BELOW the real player count prevents the pending auto-cancel — proven on staging 2026-09-01. A smaller reduction that still leaves a shortfall does not."
    : "You have read-only Match Ops access. EDIT MATCHES is required to change a match minimum.";

  const stepMin = (id: number, d: number) => {
    const m = matches.find((x) => x.id === id);
    if (!m) return;
    const cap = capacity(m) ?? Number(m.maxPlayerCount ?? 0);
    const cur = pendingMin[id] ?? Number(m.minPlayerCount ?? 0);
    /* FLOOR 2, CEILING CAPACITY. The buttons are disabled at the bound rather than clamping
     * silently — a − that does nothing and says nothing is a control that looks live. This clamp
     * is the second line of defence, not the first. */
    const next = Math.max(2, Math.min(cap, cur + d));
    if (next === cur) return;
    setSaveState((p) => { const n = { ...p }; delete n[id]; return n; });
    setPendingMin((p) => {
      const saved = Number(m.minPlayerCount ?? 0);
      const n = { ...p };
      // Stepping back to the saved value is not a pending change — it restores Cancel now.
      if (next === saved) delete n[id]; else n[id] = next;
      return n;
    });
  };

  /* SAVE. ONE ATTEMPT, NEVER A RETRY — there is no Idempotency-Key on this API and a duplicate
   * write is visible to a player. The route reads the match back and returns its own verdict; a
   * 2xx alone is not a landed write and is never treated as one.
   *
   * ON UNKNOWN, LOCAL STATE IS NOT MUTATED. The board refetches instead, because the one thing
   * worse than not knowing is showing a number nobody has confirmed. */
  /* A LOWER MINIMUM CAN MAKE THE MATCH (Ryan, 2026-12-29). On a 1.93 match still waiting for its minimum, a
   * "Cancels below" the real players already meet makes it at once and "Game on" goes out; raising it again does
   * not undo that. So before a LOWER minimum is sent on a hold-rules match the match is read (one GET, fresh,
   * never the copy on screen), and if it would be made the row asks first (makesMatchNow). Only the yes sends
   * it. A read that fails saves nothing: not knowing is not a no. */
  const saveMin = async (id: number, confirmed = false) => {
    const next = pendingMin[id];
    if (next == null) return;
    const m = matches.find((x) => x.id === id);
    setSaveState((p) => ({ ...p, [id]: { s: "saving", msg: "Saving…" } }));
    if (!confirmed && m?.holdRules === true && next < Number(m.minPlayerCount ?? 0)) {
      try {
        const r = await authFetch(`/api/matchday/${ENV}/matches/${id}/players-needed`);
        const j = r.ok ? await r.json().catch(() => null) : null;
        if (!j) throw new Error(`HTTP ${r.status}`);
        const reading = j.present === true ? (j as PlayersNeeded) : null;
        if (reading) setNeededBy((p) => ({ ...p, [id]: reading }));
        const ask = makesMatchNow(reading, next);
        if (ask) {
          setConfirmMin((p) => ({ ...p, [id]: { next, question: ask.question } }));
          setSaveState((p) => { const n = { ...p }; delete n[id]; return n; });
          return;
        }
      } catch (e) {
        setSaveState((p) => ({ ...p, [id]: { s: "failed", msg: `NOT SAVED: could not check whether this would make the match (${e instanceof Error ? e.message : String(e)}). Nothing was sent. Try again.` } }));
        return;
      }
    }
    setConfirmMin((p) => { const n = { ...p }; delete n[id]; return n; });
    try {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      const res = await fetch(`/api/matchday/${ENV}/matches/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        // THE DIFF IS THE REQUEST BODY. Only the field that changed.
        body: JSON.stringify({ changes: { minPlayerCount: next }, source: "gameday-stepper" }),
      });
      const j = await res.json().catch(() => null);
      if (!res.ok) {
        setSaveState((p) => ({ ...p, [id]: { s: "failed", msg: `FAILED — ${j?.error ?? `HTTP ${res.status}`}` } }));
        return;
      }
      const outcome = String(j?.outcome ?? "").toLowerCase();
      if (outcome === "landed") {
        setSaveState((p) => ({ ...p, [id]: { s: "landed", msg: `LANDED — minimum is ${next}` } }));
        setPendingMin((p) => { const n = { ...p }; delete n[id]; return n; });
        await load(date, true);   // the row's notch, label and delta all move off the refetch
      } else if (outcome === "failed" || outcome === "not_applied" || outcome === "not applied") {
        setSaveState((p) => ({ ...p, [id]: { s: "failed", msg: `${outcome.toUpperCase()} — the minimum did not change` } }));
      } else {
        setSaveState((p) => ({ ...p, [id]: { s: "unknown", msg: "UNKNOWN — refetching rather than guessing" } }));
        setPendingMin((p) => { const n = { ...p }; delete n[id]; return n; });
        await load(date, true);
      }
    } catch (e) {
      setSaveState((p) => ({ ...p, [id]: { s: "failed", msg: `FAILED — ${e instanceof Error ? e.message : String(e)}` } }));
    }
  };

  const confirmSaveMin = (id: number) => { const c = confirmMin[id]; if (c && pendingMin[id] === c.next) void saveMin(id, true); };
  const cancelConfirmMin = (id: number) => setConfirmMin((p) => { const n = { ...p }; delete n[id]; return n; });

  const drawerSiblings = useMemo(() => visible.map((m) => m.id), [visible]);

  // Warsaw's prices are in złoty (Ryan, 2027-01-02); a US price reads exactly as before.
  const money = (c: number | null | undefined, city?: unknown) => { const acc = cityObjectAccount(city); return c == null ? "—" : isUsAccount(acc) ? "$" + centsToDollars(c) : accountMoney(c, acc); };

  // A read-only caller never opens the panel — it is not hidden, it is not built.
  /* ── DISCARD THE ONE MATCH'S DRAFT, NOT EVERY MATCH'S ─────────────────────────────────────────
   * THE BUG THIS REPLACES. These three setters were called with `{}` — they wiped the pending
   * minimum, the pending spots and the save verdict for EVERY match on the board. With one banner
   * on screen that was invisible: the only draft there could be was the one being discarded. Now
   * that every row can hold a draft it is a data-loss bug with a plausible shape — step four
   * Austin matches, tap the fifth to read its roster, and the four edits are gone with no message.
   *
   * THE RULE ITSELF IS UNCHANGED AND IS THE POINT. The stepper and the editor write the same
   * field, and two live drafts of one field is how a value nobody chose gets saved: the operator
   * steps to 7, opens the editor to check something, sees 7 pre-filled, assumes it is stored, and
   * saves it. So the match being opened has its draft discarded — every other match keeps its own,
   * because the editor is not open on those and cannot pre-fill from them. */
  const dropDraft = useCallback((id: number) => {
    setPendingMin((p) => { const n = { ...p }; delete n[id]; return n; });
    setPendingSpots((p) => { const n = { ...p }; delete n[id]; return n; });
    setSaveState((p) => { const n = { ...p }; delete n[id]; return n; });
  }, []);
  const openDrawer = (id: number): boolean => {
    if (onOpenMatch) { onOpenMatch(id); return false; }
    if (drawerId != null && drawerId !== id && !guardLeave()) return false;
    dropDraft(id);
    setPanelTab("details");
    setDrawerId(id);
    return true;
  };
  /* THE WAITLIST TAG ON A ROW opens the panel AT ITS WAITLIST CARD. `n` changes on every press so pressing the tag
   * of the match already open scrolls again; `id` keeps it from following the panel to another match. Only when
   * the panel really opened: a host that sends a click elsewhere (onOpenMatch), or an unsaved-changes refusal,
   * gets no scroll. */
  const [wlFocus, setWlFocus] = useState<{ id: number; n: number } | null>(null);
  const openWaitlist = (id: number) => { if (openDrawer(id)) setWlFocus((f) => ({ id, n: (f?.n ?? 0) + 1 })); };
  /* THE SAME PANEL, OPENED ON CHAT. It does not navigate — losing your place on the board to read
   * one message is the behaviour this replaces. A read-only caller still routes out, because that
   * tier does not mount the panel at all. */
  const openChat = (id: number) => {
    if (onOpenMatch) { router.push(`/match-ops/match-chats?chatId=${encodeURIComponent(String(id))}`); return; }
    if (drawerId != null && drawerId !== id && !guardLeave()) return;
    if (drawerId !== id) dropDraft(id);
    setPanelTab("chat");
    setDrawerId(id);
  };
  /* ONE COPY OF THE FIVE-FIELD READ, at module scope — see ladderFor. */
  const ladderOf = ladderFor;

  /* ── ONE WRITE HELPER FOR BOTH RUNG CONTROLS ──────────────────────────────────────────────────
   * Same contract as saveMin and for the same reasons: the diff IS the body, one attempt, never a
   * retry, and the verdict comes from the route's read-back rather than from a 2xx.
   *
   * THE VERDICT IS JUDGED ON THE RUNG, NOT ON THE FAKE COUNT. Measured on staging: the worker
   * takes about 150 seconds to recompute fakes after a rung changes. Judging the write on the fake
   * count would report FAILED for a write that landed perfectly and simply has not been applied
   * yet. The rung reads back immediately; that is what LANDED means here. */
  /* IT RETURNS WHETHER IT LANDED, and takes two options so a caller that has a SECOND write to do
   * can sequence on the answer. `silent` suppresses the LANDED message (the caller will post its
   * own once both halves are done — two verdicts for one button is how a half-applied save reads as
   * a whole one); `reload` suppresses the refetch, which the caller does after its own write so the
   * board is not fetched twice for one action. Neither changes what is SENT. */
  const saveRungs = async (id: number, diff: Ladder, note: string, clear: () => void,
    opts: { silent?: boolean; reload?: boolean } = {}): Promise<boolean> => {
    const reload = opts.reload !== false;
    /* AN EMPTY DIFF STILL REPORTS. It used to return silently — the operator pressed Save, nothing
     * was sent because every band already held the value, and NOTHING APPEARED. A save that
     * produces no visible outcome is indistinguishable from one that failed. */
    if (Object.keys(diff).length === 0) {
      if (!opts.silent) setSaveState((p) => ({ ...p, [id]: { s: "landed", msg: `LANDED - ${note} (already stored)` } }));
      clear();
      return true;
    }
    setSaveState((p) => ({ ...p, [id]: { s: "saving", msg: "Saving…" } }));
    try {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      const res = await fetch(`/api/matchday/${ENV}/matches/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ changes: diff, source: "gameday-fakes" }),
      });
      const j = await res.json().catch(() => null);
      if (!res.ok) {
        setSaveState((p) => ({ ...p, [id]: { s: "failed", msg: `FAILED — ${j?.error ?? `HTTP ${res.status}`}` } }));
        return false;
      }
      const outcome = String(j?.outcome ?? "").toLowerCase();
      if (outcome === "landed") {
        if (!opts.silent) setSaveState((p) => ({ ...p, [id]: { s: "landed", msg: `LANDED — ${note}` } }));
        clear();
        if (reload) await load(date, true);
        return true;
      } else if (outcome === "failed" || outcome === "not_applied" || outcome === "not applied") {
        setSaveState((p) => ({ ...p, [id]: { s: "failed", msg: `${outcome.toUpperCase()} — the ladder did not change` } }));
        return false;
      } else {
        setSaveState((p) => ({ ...p, [id]: { s: "unknown", msg: "UNKNOWN — refetching rather than guessing" } }));
        clear();
        if (reload) await load(date, true);
        return false;
      }
    } catch (e) {
      setSaveState((p) => ({ ...p, [id]: { s: "failed", msg: `FAILED — ${e instanceof Error ? e.message : String(e)}` } }));
      return false;
    }
  };

  /* SPOTS TO MAKE NOW: step, then one PUT (players-needed-now), never retried. The server sets the step in
   * force and every later one and fixes the roster at once; the verdict is the route's read-back. */
  // A refresh of the day re-reads the readings already on screen: a match that was made since must lose the control.
  useEffect(() => {
    for (const id of [...neededAsked.current]) {
      if (matches.some((x) => x.id === id && x.holdRules === true)) loadNeeded(id, true); else neededAsked.current.delete(id);
    }
  }, [matches, loadNeeded]);
  const stepNeeded = (id: number, d: number) => {
    const pn = neededBy[id]; if (!pn || !pn.waitingForMinimum) return;
    const saved = pn.neededNow;
    const cur = pendingNeeded[id] ?? saved;
    const next = cur == null ? NEEDED_NOW_MIN : Math.max(NEEDED_NOW_MIN, Math.min(neededNowMax(pn), cur + d));
    if (next === cur) return;
    setSaveState((p) => { const n = { ...p }; delete n[id]; return n; });
    setPendingNeeded((p) => { const n = { ...p }; if (next === saved) delete n[id]; else n[id] = next; return n; });
  };
  const saveNeeded = async (id: number) => {
    const m = matches.find((x) => x.id === id); if (!m) return;
    const needed = pendingNeeded[id]; if (needed == null) return;
    const clear = () => setPendingNeeded((p) => { const n = { ...p }; delete n[id]; return n; });
    setSaveState((p) => ({ ...p, [id]: { s: "saving", msg: "Saving…" } }));
    try {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      const res = await fetch(`/api/matchday/${ENV}/matches/${id}/players-needed`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ needed, source: "Gameday Ops · to play", matchName: m.name }),
      });
      const j = await res.json().catch(() => null);
      const outcome = String(j?.outcome ?? "").toLowerCase();
      if (j?.ambiguous || outcome === "unknown") {
        setSaveState((p) => ({ ...p, [id]: { s: "unknown", msg: `UNKNOWN: the change may or may not have landed (${j?.error ?? `HTTP ${res.status}`}). Reload and check before saving again.` } }));
        clear(); loadNeeded(id, true); return;
      }
      if (!res.ok) {
        // A refusal is MatchDay's own sentence where it gave one (the route passes it as `error`).
        setSaveState((p) => ({ ...p, [id]: { s: "failed", msg: `FAILED: ${j?.error ?? `HTTP ${res.status}`}` } }));
        if (j?.present === true) setNeededBy((p) => ({ ...p, [id]: j as PlayersNeeded }));
        return;
      }
      if (j?.present === true) { setNeededBy((p) => ({ ...p, [id]: j as PlayersNeeded })); patchApp(id, j as PlayersNeeded); } else loadNeeded(id, true);
      const fk = typeof j?.fakePlayers === "number" ? ` \u00b7 ${j.fakePlayers} fake` : "";
      setSaveState((p) => ({ ...p, [id]: outcome === "landed"
        ? { s: "landed", msg: `LANDED: ${needed} to play${fk}` }
        : { s: "failed", msg: `NOT APPLIED: MatchDay answered, but it stored ${storedWords(j?.stored as NeededStored | undefined)} rather than ${needed}.` } }));
      clear();
      await load(date, true);
    } catch (e) {
      setSaveState((p) => ({ ...p, [id]: { s: "unknown", msg: `UNKNOWN: ${e instanceof Error ? e.message : String(e)}. Reload and check before saving again.` } }));
    }
  };

  /* THE "PLAYERS SEE" SWITCH (Ryan, 2026-12-29): one PUT (show-now), never retried, then the verdict from the
   * match read back (showNowVerdict). Any stepped number is dropped: the box holds the other number afterwards.
   * `on` true = Spots left, false = To play. */
  const setSee = async (id: number, on: boolean) => {
    const m = matches.find((x) => x.id === id); if (!m) return;
    if (saveState[id]?.s === "saving") return;
    /* To play on a MADE match is not this write: show-now off does nothing to a made match. That position is
     * locked until the backend has a way back to waiting (canGoBackToWaiting); its write goes here. */
    const cur = neededBy[id];
    if (!on && !(cur && cur.showNowInForce)) return;
    setSaveState((p) => ({ ...p, [id]: { s: "saving", msg: "Saving…" } }));
    try {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      const res = await fetch(`/api/matchday/${ENV}/matches/${id}/show-now`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ on, source: "Gameday Ops · players see", matchName: m.name }),
      });
      const j = await res.json().catch(() => null);
      const outcome = String(j?.outcome ?? "").toLowerCase();
      if (j?.ambiguous || outcome === "unknown") {
        setSaveState((p) => ({ ...p, [id]: { s: "unknown", msg: `UNKNOWN: the change may or may not have landed (${j?.error ?? `HTTP ${res.status}`}). Reload and check before trying again.` } }));
        loadNeeded(id, true); return;
      }
      if (!res.ok) {
        // Refused, by the backend or by the reading taken just before: its own plain reason.
        setSaveState((p) => ({ ...p, [id]: { s: "failed", msg: `NOT APPLIED: ${j?.error ?? `HTTP ${res.status}`}` } }));
        if (j?.present === true) setNeededBy((p) => ({ ...p, [id]: j as PlayersNeeded })); else loadNeeded(id, true);
        return;
      }
      const after = j?.present === true ? (j as PlayersNeeded) : null;
      if (after) { setNeededBy((p) => ({ ...p, [id]: after })); patchApp(id, after); } else loadNeeded(id, true);
      setSaveState((p) => ({ ...p, [id]: showNowVerdict(on, after, capacity(m)) }));
      setPendingNeeded((p) => { const n = { ...p }; delete n[id]; return n; });
      setPendingSpots((p) => { const n = { ...p }; delete n[id]; return n; });
      await load(date, true);
    } catch (e) {
      setSaveState((p) => ({ ...p, [id]: { s: "unknown", msg: `UNKNOWN: ${e instanceof Error ? e.message : String(e)}. Reload and check before trying again.` } }));
    }
  };

  const stepSpots = (id: number, d: number) => {
    const m = matches.find((x) => x.id === id); if (!m) return;
    const cap = capacity(m) ?? 0, real = realCount(m);
    const cur = pendingSpots[id] ?? spotsLeftNow(ladderOf(m), minsUntil(m, now) / 60);
    /* FLOOR 0 (every spot shown taken) AND CEILING capacity minus real (no fakes at all). The
     * buttons are disabled at the bound; this is the second line of defence. */
    const next = Math.max(0, Math.min(Math.max(0, cap - real), cur + d));
    if (next === cur) return;
    setSaveState((p) => { const n = { ...p }; delete n[id]; return n; });
    setPendingSpots((p) => {
      const saved = spotsLeftNow(ladderOf(m), minsUntil(m, now) / 60);
      const n = { ...p }; if (next === saved) delete n[id]; else n[id] = next; return n;
    });
  };
  /* ── "SPOTS LEFT NOW" MOVES THE ROSTER, IT DOES NOT ONLY FORECAST IT ──────────────────────────
   * THE BUG THIS REPLACES. This used to call saveRungs alone. The ladder is a forward schedule, so
   * the fake count it implies does not reach the roster until MatchDay's worker next evaluates it —
   * about 150 seconds. On production 18318 an operator set 7 spots left, was told "LANDED — 7 spots
   * showing as left · 6 fake", opened the panel and found all TEN fakes still on it. The same
   * banner was showing "10 fake" in its facts row and "6 fake" beside the stepper: one reading the
   * observed roster, the other reading the forecast, both correct about different things.
   *
   * A control an operator reaches for in the last hour before kickoff has to be true when it says
   * it is. So the roster is brought to the target as well.
   *
   * ── THE ORDER IS RUNG FIRST, AND IT IS CHOSEN FOR THE FAILURE CASE ────────────────────────────
   * Either write can fail, and the two orders leave very different wreckage:
   *
   *   RUNG then ROSTER  — rung fails: nothing was sent to the roster, nothing changed anywhere.
   *                       roster fails: the ladder is correct and MatchDay's own reconciler brings
   *                       the roster to it. The end state is RIGHT; it is merely late. Reported as
   *                       PARTLY APPLIED with that sentence, never as LANDED.
   *
   *   ROSTER then RUNG  — rung fails after the roster moved: the roster is right for a few minutes
   *                       and then the untouched ladder pulls it back to the OLD value. The
   *                       operator sees their save undo itself with no explanation.
   *
   * The first order self-heals and the second self-destructs, so the rung goes first.
   *
   * ── THE RECONCILER IS REAL, AND IT IS SLOWER THAN THIS FILE USED TO CLAIM ────────────────────
   * PROVEN ON STAGING 2026-09-02, both directions, ladder moved with the roster untouched:
   *
   *     match 2620  ADD     0 -> 10 fakes   reconciled on its own at  93s
   *     match 2620  ADD     0 -> 12 fakes   reconciled on its own at 103s
   *     match 2619  REMOVE 16 ->  4 fakes   reconciled on its own at 294s
   *     match 2620  REMOVE 12 ->  2 fakes   reconciled on its own at 298s
   *
   * So the reported bug was LATENCY, NOT A BREAK — and this change makes it immediate. It is worth
   * making immediate anyway: five minutes is a long time in the last hour before kickoff, and the
   * banner gave no sign that one of its two fake counts was a pending value rather than a wrong
   * one. REMOVALS ARE THE SLOW DIRECTION, which is the direction an operator uses to free spots. */
  const saveSpots = async (id: number) => {
    const m = matches.find((x) => x.id === id); if (!m) return;
    const target = pendingSpots[id]; if (target == null) return;
    const cap = capacity(m) ?? 0, real = realCount(m);
    const targetFakes = fakesFor(cap, target, real);
    const w = spotsLeftWriteDiff(ladderOf(m), minsUntil(m, now) / 60, target);
    const label = `${target} spot${target === 1 ? "" : "s"} showing as left · ${targetFakes} fake`;
    const clear = () => setPendingSpots((p) => { const n = { ...p }; delete n[id]; return n; });

    /* STEP 1 — THE LADDER. saveRungs owns the diff-is-the-body rule, the single attempt and the
     * read-back verdict; it is not reimplemented here. It returns false for anything that is not a
     * clean landing, and its own message is already on screen, so the roster write is not sent. */
    const rungOk = await saveRungs(id, w.diff, label, () => {}, { silent: true, reload: false });
    /* THE PENDING VALUE SURVIVES A FAILED LADDER WRITE. saveRungs deliberately does not clear on
     * failure so the operator can press Save again without re-stepping; clearing here would throw
     * their edit away and make a retry mean re-deriving the number they already chose. */
    if (!rungOk) return;

    // STEP 2 — THE ROSTER. One call; the route plans the adds or deletes and judges itself on a
    // re-read of the roster rather than on the number we just sent it.
    setSaveState((p) => ({ ...p, [id]: { s: "saving", msg: "Saving…" } }));
    try {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      const res = await fetch(`/api/matchday/${ENV}/matches/${id}/fakes`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ targetFakes, source: "gameday-spots", matchName: m.name }),
      });
      const j = await res.json().catch(() => null);
      const outcome = String(j?.outcome ?? "").toLowerCase();
      /* STILL FILLING (1.93): the server left the roster alone, because spots left counts only once the match is
       * made. The steps landed, which is all this save is on such a match. */
      if (j?.waitingForMinimum === true) {
        setSaveState((p) => ({ ...p, [id]: { s: "landed", msg: `LANDED: ${target} spot${target === 1 ? "" : "s"} left, after it's made. No fake players were changed.` } }));
        clear();
        await load(date, true);
        return;
      }
      /* AMBIGUOUS IS NOT A FAILURE. A 502 from the write client means the request may have landed;
       * saying "the roster write failed" would be a claim we cannot support, and an operator who
       * believes it will re-run a save that has no idempotency key behind it. */
      if (j?.ambiguous || outcome === "unknown") {
        setSaveState((p) => ({ ...p, [id]: { s: "unknown",
          msg: `UNKNOWN — the ladder is set to ${target}; the roster write may or may not have landed (${j?.error ?? `HTTP ${res.status}`}). Reload and check before saving again.` } }));
        clear();
        await load(date, true);
        return;
      }
      if (!res.ok || outcome === "failed" || outcome === "refused") {
        /* PARTLY APPLIED IS ITS OWN VERDICT AND IS NOT A SUCCESS. The ladder landed and the roster
         * did not; saying LANDED here is exactly the lie the original bug told. */
        setSaveState((p) => ({ ...p, [id]: { s: "failed",
          msg: `PARTLY APPLIED — the ladder is set to ${target}, but the roster write failed (${j?.error ?? `HTTP ${res.status}`}). The roster catches up on its own, usually within five minutes. Reload to confirm before acting.` } }));
        clear();
        await load(date, true);
        return;
      }
      if (outcome === "landed") {
        const n = Number(j?.fakesAfter);
        setSaveState((p) => ({ ...p, [id]: { s: "landed",
          msg: `LANDED — ${label}${Number.isFinite(n) ? ` · roster now holds ${n}` : ""}` } }));
      } else if (outcome === "not_applied") {
        setSaveState((p) => ({ ...p, [id]: { s: "failed",
          msg: `NOT APPLIED — the ladder is set to ${target}, but the roster came back holding ${j?.fakesAfter} fakes rather than ${targetFakes}.` } }));
      } else {
        setSaveState((p) => ({ ...p, [id]: { s: "unknown", msg: "UNKNOWN — refetching rather than guessing" } }));
      }
      clear();
      await load(date, true);
    } catch (e) {
      setSaveState((p) => ({ ...p, [id]: { s: "failed",
        msg: `PARTLY APPLIED — the ladder is set to ${target}, but the roster write failed (${e instanceof Error ? e.message : String(e)}). The roster catches up on its own, usually within five minutes. Reload to confirm before acting.` } }));
      clear();
    }
  };

  /* ── STRANDED ON A REMOVED TEAM: THE ONE-CLICK FIX (2026-12-14) ───────────────────────────────
   * Removes the fakes the spot summary found seated on a team the match no longer has, through the
   * roster route, so each DELETE is read back and logged in the Change Log like any other removal.
   * One at a time, one attempt each, and the first write that does not land stops the run: no
   * retry, because there is no Idempotency-Key. Real players are never touched here; the strip
   * names their seats and the roster editor is where someone decides where they play. */
  const [strandBusy, setStrandBusy] = useState<number | null>(null);
  const [strandMsg, setStrandMsg] = useState<Record<number, { bad: boolean; text: string }>>({});
  const fixStranded = async (m: ApiMatch) => {
    const fakes = m.spots?.stranded?.fakes ?? [];
    if (fakes.length === 0 || strandBusy != null) return;
    setStrandBusy(m.id);
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    const saveId = crypto.randomUUID();
    let landed = 0, stop: string | null = null;
    for (const f of fakes) {
      try {
        const res = await fetch(`/api/matchday/${ENV}/roster/${m.id}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ kind: "remove", userMatchId: f.umId, saveId, source: "Gameday Ops", matchName: m.name }),
        });
        const j = await res.json().catch(() => null);
        const outcome = String(j?.outcome ?? "").toLowerCase();
        if (res.ok && outcome === "landed") { landed++; continue; }
        stop = j?.ambiguous || outcome === "unknown"
          ? `UNKNOWN on team ${f.team} #${f.playerNumber ?? "?"}: it may or may not have landed. Reload and check before trying again`
          : `${outcome ? outcome.toUpperCase() : "FAILED"} on team ${f.team} #${f.playerNumber ?? "?"} (${j?.error ?? `HTTP ${res.status}`})`;
      } catch (e) {
        stop = `UNKNOWN on team ${f.team} #${f.playerNumber ?? "?"} (${e instanceof Error ? e.message : String(e)}). Reload and check before trying again`;
      }
      break;
    }
    setStrandMsg((p) => ({ ...p, [m.id]: stop
      ? { bad: true, text: `Stopped: ${landed} of ${fakes.length} removed, then ${stop}.` }
      : { bad: false, text: `LANDED: ${landed} stranded fake${landed === 1 ? "" : "s"} removed.` } }));
    setStrandBusy(null);
    await load(date, true);
  };

  /* CLOSING RE-READS THE MATCH, so the banner, the row and the Needs attention tile all reflect
   * whatever the editor did — including an edit that did not touch the minimum. */
  const closeDrawer = () => {
    if (!guardLeave()) return;
    setDrawerId(null);
    void load(date, true);
  };
  const stepIdx = drawerId != null ? drawerSiblings.indexOf(drawerId) : -1;
  const step = (d: number) => { if (!guardLeave()) return; const i = stepIdx + d; if (i >= 0 && i < drawerSiblings.length) setDrawerId(drawerSiblings[i]); };
  const toggleCity = (c: string) => setCities((prev) => { const n = new Set(prev); if (c === "") return new Set(); n.has(c) ? n.delete(c) : n.add(c); return n; });

  // THE grouping — four groups (still-to-come, in-play, cancelled, finished), from the ONE
  // matchGroup() function, shared by BOTH views so they can never disagree. Every group sorts
  // by kickoff (`visible` is already byKickoff). The Risk sort was removed in Phase 21 §8: it
  // duplicated the "Needs attention" filter — sorting risk to the top and filtering to it
  // answer the same question, and the filter answers it better without reshuffling the day.
  const grouped = useMemo(() => GROUPS.map((G) => ({ G, rows: visible.filter((m) => matchGroup(m, now) === G.k) }))
    .filter((x) => x.rows.length), [visible, now]);
  const anyRows = grouped.some((x) => x.rows.length > 0);

  return (
    <div className="gdo" data-testid="gameday" data-env={ENV} style={{ ["--drawer-w" as string]: `${panelW + (coexist ? DOCK_W : 0)}px` }}>
      {/* ONE COPY OF THE PANEL'S RULES, and this page consumes it like every other host. It is
          injected BEFORE this page's own stylesheet so a .gdo-prefixed rule could still win if one
          ever needed to — none does today, which is why the prefix came off. */}
      <style>{MATCH_SIDE_PANEL_CSS}</style>
      <style>{CSS}</style>
      <div className={"gmain" + (drawerId != null ? " drawering" : "")}>
        {/* ── PHONE header (≤759px). Desktop shows the .head card below; this is
            display:none there. Three 44px bands under a 3px prod strip, ~135px total,
            replacing 600px of chrome. The horizontal tab strip is gone (the layout
            suppresses it on this route); the title itself is the screen picker. ── */}
        <span className={"prodstrip " + (badge.tone === "prod" ? "live" : "stg")} data-testid="prodstrip" aria-hidden />
        <div className="mhead" data-testid="mhead" ref={mheadRef}>
          <div className="mband">
            <span className="mdaynav">
              <button className="marw" data-testid="m-day-prev" aria-label="Previous day" onClick={() => goDay(addDays(date, -1))}>‹</button>
              <span className="mdaylab"><b data-testid="m-daylab">{shortDay(date)}</b>{date === today && <i>TODAY</i>}</span>
              <button className="marw" data-testid="m-day-next" aria-label="Next day" onClick={() => goDay(addDays(date, 1))}>›</button>
              <input type="date" className="daypick" data-testid="m-day-pick" aria-label="Jump to a date"
                value={date} onChange={(e) => { if (e.target.value) goDay(e.target.value); }} />
            </span>
            <button className="chip mtoday" data-testid="m-day-today" disabled={date === today} onClick={() => goDay(today)}>Today</button>
          </div>
          {/* ONE scroller: filters + cities together, the only horizontal scroll on the page. */}
          {/* THE MOBILE PILL ROW LOST ITS FILTERS TOO. It duplicated the stat strip directly below
              it - two controls for one selection, and on a 390px screen the second one was clipped
              at the right edge. Cities stay: this is where they live on a phone. */}
          <div className="mchips" data-testid="mchips">
            {/* LOCKED, NOT REMOVED — the control still says which city this is. */}
            {lockedCity ? (
              <button className="chip on" data-testid="city-locked" disabled aria-disabled="true"
                title={`Scoped to ${lockedCity}`}>{lockedCity}<span className="b">{counts.all}</span></button>
            ) : (<>
              <button className={"chip" + (cities.size === 0 ? " on" : "")} onClick={() => toggleCity("")}>All cities</button>
              {cityNames.map(([c, n]) => (
                <button key={c} className={"chip gchip" + (cities.has(c) ? " on" : "") + (riskCities.has(c) ? " risk" : "")}
                  data-testid={`mcity-${c}`} data-risk={riskCities.has(c) ? "1" : "0"}
                  onClick={() => toggleCity(c)}>{c}<u>{n}</u></button>
              ))}
            </>)}
          </div>
        </div>
        <LogHealthBanner />
        <div className="panel head">
          <div className="r1">
            <h1>Gameday Ops</h1>
            {/* Refresh + freshness, in the space the Snapshot/Detail toggle vacated. The stamp is
                when the DATA landed; it goes muted with "· Nm ago" after 2 minutes so staleness is
                visible without being loud. NO AUTO-POLLING: this page has live edit controls and
                rows re-sort by kickoff, so a background refetch could reorder the list under a
                cursor mid-click. Manual only. */}
            <span className="fresh" data-testid="fresh">
              <button type="button" className="refresh" data-testid="gday-refresh" disabled={refreshing}
                aria-label="Refresh the board" title="Refresh the board"
                onClick={() => void load(date, true)}>
                <RefreshIcon size={14} spinning={refreshing} />
                <span className="rlab">{refreshing ? "Refreshing…" : "Refresh"}</span>
              </button>
              <span className={"stamp" + (staleFail ? " failed" : staleMins >= 2 ? " stale" : "")} data-testid="updated-at">
                {staleFail ? `Couldn't refresh · showing ${updatedLabel}`
                  : updatedAt == null ? "Loading…"
                  : staleMins >= 2 ? `Updated ${updatedLabel} · ${staleMins}m ago`
                  : `Updated ${updatedLabel}`}
              </span>
              {/* The player list did not load: rows have no APP pill, and this says so rather than leaving a blank. */}
              {appErr && <span className="stamp failed" data-testid="gday-app-error" title={appErr}>App pills did not load</span>}
              {/* The waitlist count rides on the same read. When that read failed, or a row came back without a
                  count, no row shows a tag for it and this says so: a missing count is never drawn as a zero. */}
              {(appErr || waitMissing > 0) && <span className="stamp failed" data-testid="gday-waitlist-error"
                title={appErr ?? `MatchDay sent no waitlist count for ${waitMissing} ${waitMissing === 1 ? "match" : "matches"} still to come.`}>Waitlist counts did not load</span>}
            </span>
          </div>
          <div className="chips">
            <div className="daynav">
              <button className="arw" data-testid="day-prev" aria-label="Previous day" onClick={() => goDay(addDays(date, -1))}>‹</button>
              <div className="daylab"><b data-testid="daylab">{dayLabel(date)}</b><i>{date === today ? "TODAY" : ""}</i></div>
              <button className="arw" data-testid="day-next" aria-label="Next day" onClick={() => goDay(addDays(date, 1))}>›</button>
              {/* THE PICKER DOES NO DATE ARITHMETIC AT ALL, and that is the whole design.
                  <input type="date"> yields "YYYY-MM-DD" — the exact shape `date` already holds —
                  so the value goes straight into goDay(), the same function the arrows call. There
                  is no parse, no format, no new Date(), and therefore no way for the picker and the
                  arrows to disagree about what day it is: they are the same state and the same
                  setter. A day boundary can only be wrong here if it is already wrong for ‹ ›. */}
              <input type="date" className="daypick" data-testid="day-pick" aria-label="Jump to a date"
                value={date} onChange={(e) => { if (e.target.value) goDay(e.target.value); }} />
            </div>
            <button className="chip" data-testid="day-today" disabled={date === today} onClick={() => goDay(today)}>Today</button>
            {/* THE PILL ROW IS GONE — the stat strip below the header is the filter now, and it
                carries the counts these pills used to. Keeping both would be two controls for one
                selection. */}
          </div>
          {/* COMPACT CHIPS. A city holding an at-risk match carries the risk style, so the row
              above the grid answers "where is tonight's problem" without reading the grid. */}
          <div className="row2 gcities"><span className="lb">CITIES</span>
            <span className="cityf" data-testid="cityf">
              {lockedCity ? (
                <button className="chip gchip on" data-testid="city-locked" disabled aria-disabled="true"
                  title={`Scoped to ${lockedCity}`}>{lockedCity}<u>{counts.all}</u></button>
              ) : (<>
                <button className={"chip gchip" + (cities.size === 0 ? " on" : "")} data-testid="city-all"
                  onClick={() => toggleCity("")}>All cities<u data-testid="city-all-n">{matches.length}</u></button>
                {cityNames.map(([c, n]) => (
                  <button key={c} className={"chip gchip" + (cities.has(c) ? " on" : "") + (riskCities.has(c) ? " risk" : "")}
                    data-testid={`city-${c}`} data-risk={riskCities.has(c) ? "1" : "0"}
                    onClick={() => toggleCity(c)}>{c}<u>{n}</u></button>
                ))}
              </>)}
            </span>
          </div>
          <span className={"pill " + (badge.tone === "prod" ? "live" : "stg")} data-testid="gameday-env">{badge.tone === "prod" ? <><i />PRODUCTION — LIVE EDITS</> : badge.label}</span>
        </div>

        {loading ? <div className="empty" data-testid="loading">Loading {dayLabel(date)}…</div>
          : err ? <div className="empty err" data-testid="board-err">Couldn’t load the board: {err}</div>
          : <>
              <StatStrip s={strips} active={strip} clockOf={localClock}
                onPick={(k) => setStrip((prev) => (prev === k ? null : k))} />

              {/* STRANDED ON A REMOVED TEAM. Every match on the day with a counted row on a team it no
                  longer has, whatever filter is on: the player app shows those seats as taken and
                  the fake cron cannot see them, so the match shows fewer spots left than its rung. */}
              {stranded.length > 0 && (
                <div className="gstrand" data-testid="gday-stranded">
                  <div className="gstrand-h">Stranded on removed team</div>
                  {stranded.map((m) => {
                    const st = m.spots!.stranded!;
                    const seats = (xs: { team: number; playerNumber: number | null }[]) =>
                      xs.map((x) => `team ${x.team} #${x.playerNumber ?? "?"}`).join(", ");
                    const msg = strandMsg[m.id];
                    return (
                      <div key={m.id} className="gstrand-r" data-testid={`gday-stranded-${m.id}`}>
                        <span className="gstrand-m">{localClock(m)} · {m.name}{m.field?.city?.name ? ` · ${m.field.city.name}` : ""}</span>
                        <span className="gstrand-d">
                          {st.fakes.length > 0 && `${st.fakes.length} fake${st.fakes.length === 1 ? "" : "s"} (${seats(st.fakes)})`}
                          {st.fakes.length > 0 && st.reals.length > 0 && " · "}
                          {st.reals.length > 0 && `${st.reals.length} real player${st.reals.length === 1 ? "" : "s"} (${seats(st.reals)}): move them in the roster`}
                        </span>
                        {st.fakes.length > 0 && (
                          <button type="button" className="gstrand-b" data-testid={`gday-stranded-fix-${m.id}`}
                            disabled={!canEditMin || strandBusy != null}
                            title={canEditMin ? "Removes these fakes through the roster route, one at a time, each logged in the Change Log" : (stepperReason ?? undefined)}
                            onClick={() => void fixStranded(m)}>
                            {strandBusy === m.id ? "Removing…" : `Remove ${st.fakes.length} fake${st.fakes.length === 1 ? "" : "s"}`}
                          </button>
                        )}
                        {st.reals.length > 0 && canEditMin && (
                          <button type="button" className="gstrand-b alt" onClick={() => openDrawer(m.id)}>Open roster</button>
                        )}
                        {msg && <span className={"gstrand-msg" + (msg.bad ? " bad" : "")} data-testid={`gday-stranded-msg-${m.id}`}>{msg.text}</span>}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* The slot renders nothing at all outside Needs attention, and nothing there either
                  when the filter is empty - an empty box that is always there stops being looked
                  at. data-mode is kept: it is how a test tells the one remaining mode apart from
                  the absence of the slot.

                  THE "+N MORE NEED ATTENTION" BUTTON WAS HERE AND IS GONE. It was the remainder of
                  a cap that no longer exists — this slot only renders inside Needs attention now,
                  where nothing is held back — and it was a third control saying what the Needs
                  attention tile says in the same numeral, one tile above it. */}
              {banners.length > 0 && (
                <div data-testid="gday-alertslot" data-mode="filter">
                  {banners.map((m) => (
                    <AlertBanner key={m.id} m={m} now={now}
                      pending={pendingMin[m.id] ?? null}
                      pendingSpots={pendingSpots[m.id] ?? null}
                      needed={neededBy[m.id]} pendingNeeded={pendingNeeded[m.id] ?? null}
                      onNeedLoad={loadNeeded} onStepNeeded={stepNeeded} onSaveNeeded={saveNeeded} onSee={setSee}
                      confirmMin={confirmMin[m.id] ?? null} onConfirmMin={confirmSaveMin} onCancelConfirm={cancelConfirmMin}
                      onStep={stepMin} onStepSpots={stepSpots}
                      onSave={saveMin} onSaveSpots={saveSpots}
                      onOpen={openDrawer} onChat={openChat}
                      saveState={saveState[m.id]}
                      canEdit={canEditMin} stepperReason={stepperReason} />
                  ))}
                </div>
              )}

              {/* NEEDS ATTENTION RENDERS BANNERS INSTEAD OF ROWS - the card is not drawn at all,
                  so there is no empty table under the list. Every other filter draws the table. */}
              {!bannerMode && (
              <div className="gcard" data-testid="snapshot">
                <div className="gcolhead">
                  {/* SIX TRACKS, SIX CELLS. The sixth carries no word: it sits over the Adjust
                      button, whose own label is the heading. A header cell is still needed or the
                      five that do have words would be measuring different columns to the rows. */}
                  <div>Kickoff</div><div>Match · field</div><div>Spots vs minimum</div><div>Manager</div><div>Reviews</div><div />
                </div>
                {shown.length === 0 ? (
                  /* AN EXPLICIT EMPTY STATE, not a blank card — a filter combination that matches
                     nothing must say so, or it reads as a failed load. */
                  <div className="empty" data-testid="empty">
                    Nothing matches {strip ? `“${STRIP_LABEL[strip]}”` : "this view"}
                    {cities.size ? ` in ${[...cities].join(", ")}` : ""} on {dayLabel(date)}.
                  </div>
                ) : sections.map(({ B, rows }) => rows.length === 0 ? null : (
                  <section key={B.k} data-testid={`gday-section-${B.k}`}>
                    <button type="button" className={"gsec" + (B.k === "live" ? " live" : "")}
                      data-testid={`gday-sec-${B.k}`} aria-expanded={openSec[B.k]}
                      onClick={() => setOpenSec((p) => ({ ...p, [B.k]: !p[B.k] }))}>
                      <span className="tw">{B.t}</span>
                      <span className="n" data-testid={`gday-seccount-${B.k}`}>{rows.length}</span>
                      <span className="car">{openSec[B.k] ? "Hide ▴" : "Show ▾"}</span>
                    </button>
                    {/* THE LIST IS THE GUTTER. Bands need ground between them and around them,
                        and that ground belongs to the list rather than to each band's margin —
                        margins collapse, gaps do not. */}
                    {openSec[B.k] && (
                      <div className="glist">
                        {rows.map((m) => (
                          <GRow key={m.id} m={m} now={now} selected={drawerId === m.id}
                            onOpen={openDrawer} onWaitlist={openWaitlist} money={money} atRiskRow={atRisk(m, now)}
                            expanded={adjusting[m.id] === true} onAdjust={toggleAdjust}
                            hasPending={pendingMin[m.id] != null || pendingSpots[m.id] != null || pendingNeeded[m.id] != null}
                            cut={cutMarks[m.id] ?? null} app={appPatch[m.id] ?? m.app ?? null}
                            onCutSaved={(id, mark) => setCutMarks((p) => { const n = { ...p }; if (mark) n[id] = mark; else delete n[id]; return n; })}
                            ctl={{
                              pending: pendingMin[m.id] ?? null,
                              pendingSpots: pendingSpots[m.id] ?? null,
                              needed: neededBy[m.id], pendingNeeded: pendingNeeded[m.id] ?? null,
                              onNeedLoad: loadNeeded, onStepNeeded: stepNeeded, onSaveNeeded: saveNeeded, onSee: setSee,
                              confirmMin: confirmMin[m.id] ?? null, onConfirmMin: confirmSaveMin, onCancelConfirm: cancelConfirmMin,
                              onStep: stepMin, onStepSpots: stepSpots,
                              onSave: saveMin, onSaveSpots: saveSpots, onChat: openChat,
                              saveState: saveState[m.id],
                              canEdit: canEditMin, stepperReason,
                            }} />
                        ))}
                      </div>
                    )}
                  </section>
                ))}
              </div>
              )}
              {bannerMode && banners.length === 0 && (
                <div className="gcard"><div className="empty" data-testid="empty">
                  Nothing needs attention{cities.size ? ` in ${[...cities].join(", ")}` : ""} on {dayLabel(date)}.
                </div></div>
              )}
              <p className="gfoot" data-testid="gday-foot">
                {bannerMode ? banners.length : shown.length} of {scope.length} matches
                {cities.size ? ` · ${[...cities].join(", ")}` : ""}
                {" · the tick and its label are the match minimum · fake spots are hatched and do not count toward it"}
              </p>
            </>}
      </div>

      {/* NOT HIDDEN — NOT BUILT. A read-only caller sets onOpenMatch, drawerId therefore never
          leaves null, and MatchPanel is never mounted: no roster fetch, no cancel preview, no
          control that looks live. The routes behind it refuse this tier as well; this is the UI
          half of the same statement. */}
      {drawerId != null && !onOpenMatch && (
        <MatchSidePanel
          matchId={drawerId}
          className={coexist ? "coexist" : ""}
          width={panelW}
          right={coexist ? DOCK_W : 0}
          tab={panelTab}
          onTab={setPanelTab}
          focusWaitlist={wlFocus && wlFocus.id === drawerId ? wlFocus.n : 0}
          onClose={closeDrawer}
          onDirtyChange={setDrawerDirty}
          steps={{ onPrev: () => step(-1), onNext: () => step(1),
            canPrev: stepIdx > 0, canNext: stepIdx >= 0 && stepIdx < drawerSiblings.length - 1 }}
          notice={dockNotice ? (
            <div className="gpanel-notice" data-testid="gday-dock-notice">
              Chat dock collapsed to make room — reopen it any time from the tab on the right; the thread and your draft are kept.
              <button onClick={() => setDockNotice(false)} aria-label="Dismiss">Got it</button>
            </div>
          ) : null}
        />
      )}
      {toast && <div className={"toast" + (toast.bad ? " bad" : "")} data-testid="toast">{toast.t}</div>}
      <MatchOpsSectionSheet open={pickerOpen} onClose={() => setPickerOpen(false)} />
    </div>
  );
}

/* SnapRow WAS HERE AND IS GONE. It was the old eight-column row, left behind when the five-
 * column rebuild replaced it with GRow. Nothing referenced it. Dead code that still compiles
 * is the next person's trap: it looked like the row component and was not, and an edit made
 * to it would have had no effect anyone could see. */

const CSS = `
.gdo{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Helvetica,Arial,sans-serif;color:#0B1F17;background:#EDF2EF;min-height:100vh}
.gdo .gmain{padding:20px 24px 70px;transition:margin-right .17s ease-out}
.gdo .gmain.drawering{margin-right:var(--drawer-w,480px)}
/* THE PANEL'S RULES LIVE IN MatchSidePanel's OWN EXPORT, injected below — see the note there.
   They were duplicated here, the copy drifted, and Master Schedule shipped the incomplete half. */
.gdo .panel{background:#fff;border:1px solid #DCE5E0;border-radius:14px}
.gdo .head{padding:18px 20px 16px;margin-bottom:14px;position:relative}
.gdo .r1{display:flex;align-items:baseline;gap:12px}.gdo h1{margin:0;font-size:23px;letter-spacing:-.2px}
/* The lede and the duplicate date beside the title were removed (cosmetic pass): the chips row
   now supplies the gap the paragraph used to, so the header closes up instead of leaving a hole. */
.gdo .chips{margin-top:12px}
.gdo .chips{display:flex;gap:7px;flex-wrap:wrap;align-items:center}
.gdo .daynav{display:flex;align-items:center;gap:8px;margin-right:4px}
.gdo .arw{width:34px;height:34px;border-radius:8px;border:1px solid #DCE5E0;background:#fff;color:#20372C;line-height:1;font-size:16px}
/* The match drawer's WHEN > DATE field, in this page's palette — same 1px border, same radius,
   same white ground, sized to sit level with .arw rather than towering over it. Native picker;
   nothing custom is drawn. */
.gdo .daypick{height:34px;border:1px solid #DCE5E0;border-radius:8px;background:#fff;color:#20372C;
  font:inherit;font-size:13.5px;padding:0 10px;min-width:0}
.gdo .daypick:focus{outline:2px solid #4FE07E;outline-offset:-1px}
.gdo .arw:hover{background:#F2F7F4}
.gdo .daylab{min-width:184px;text-align:center}.gdo .daylab b{display:block;font-size:14.5px}.gdo .daylab i{display:block;font-style:normal;font-size:10px;letter-spacing:.1em;color:#046B45;font-weight:700;min-height:12px}
.gdo .chip{border:1px solid #DCE5E0;background:#fff;border-radius:20px;padding:8px 14px;color:#1B3227;font-size:14px;min-height:34px}
.gdo .chip:hover{background:#F2F7F4}.gdo .chip.on{background:#003326;border-color:#003326;color:#fff;font-weight:600}
.gdo .chip:disabled{opacity:.45}.gdo .chip.att{border-color:#E9B6AC;color:#A83120}.gdo .chip.att.on{background:#A83120;border-color:#A83120;color:#fff}
.gdo .chip .b{display:inline-block;margin-left:6px;font-weight:700;font-size:12px}
.gdo .filters{display:flex;gap:7px}
.gdo .row2{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-top:12px;padding-top:12px;border-top:1px solid #E9EFEB}
.gdo .row2 .lb{font-size:10.5px;letter-spacing:.12em;color:#5C6B62;font-weight:700;margin-right:2px}
.gdo .cityf{display:flex;gap:7px;flex-wrap:wrap}
.gdo .pill{position:absolute;top:18px;right:20px;font-size:10.5px;font-weight:800;letter-spacing:.06em;border-radius:20px;padding:4px 10px}
.gdo .pill.live{background:#E5121B;color:#fff;display:inline-flex;align-items:center;gap:6px}.gdo .pill.live i{width:7px;height:7px;border-radius:50%;background:#fff}
.gdo .pill.stg{background:#F2E31D;color:#231F00}
.gdo .rows{display:flex;flex-direction:column;gap:8px}
.gdo .row{display:block;width:100%;text-align:left;color:inherit;background:#fff;border:1px solid #DCE5E0;border-radius:12px;padding:11px 13px 10px;cursor:pointer}
.gdo .row:hover{border-color:#9FC4B2;box-shadow:0 2px 8px rgba(0,42,28,.08)}
.gdo .row:focus-visible{outline:2px solid #046B45;outline-offset:2px}
.gdo .row.sel{box-shadow:0 0 0 3px #2CDB87,0 6px 18px rgba(0,42,28,.18)}
.gdo .row.done{opacity:.66;background:#FAFBFA;box-shadow:inset 4px 0 0 #C3CCC7}
.gdo .row.warn{background:#FEF9EF;border-color:#E3C88A}
.gdo .row.crit{background:#FDF1EE;border-color:#E9B6AC;box-shadow:inset 3px 0 0 #A83120}
/* CANCELLED — unmissable: red left rail + red-tinted bg, NOT dimmed. */
.gdo .row.cx{background:#FBE4E0;border-color:#E9A79F;box-shadow:inset 4px 0 0 #A83120}.gdo .row.cx .nm{text-decoration:line-through;text-decoration-color:#C98B83}
.gdo .hdr{display:grid;grid-template-columns:118px minmax(0,1fr) auto auto 18px;gap:12px;align-items:center}
.gdo .hdr>*{min-width:0}
.gdo .when b{font-size:15.5px;font-weight:700;letter-spacing:-.2px;font-variant-numeric:tabular-nums}
.gdo .when .tz{font-size:10px;font-weight:800;letter-spacing:.07em;color:#5C6B62;margin:0 4px}
.gdo .when .cd{font-size:12px;color:#5C6B62;font-variant-numeric:tabular-nums;display:block}
.gdo .when .cd.soon{color:#A83120;font-weight:700}.gdo .when .cd.live{color:#046B45;font-weight:700}
.gdo .ttl .nm{font-weight:700;font-size:16px;letter-spacing:-.15px}
.gdo .cxb{font-size:10px;font-weight:800;letter-spacing:.06em;background:#A83120;color:#fff;border:1px solid #A83120;border-radius:5px;padding:2px 7px;margin-left:7px}
.gdo .minlab .tag.cxtag{background:#A83120;color:#fff;border:1px solid #A83120}
.gdo .price{font-size:15px;font-weight:700;font-variant-numeric:tabular-nums;white-space:nowrap}
.gdo .veob{display:inline-flex;align-items:center;justify-content:center;border-radius:6px;padding:6px 10px;font-size:10.5px;font-weight:800;letter-spacing:.06em;border:1px solid #C3CDC7;background:#fff;color:#41514A;cursor:pointer;min-height:32px}
.gdo .veob.on{background:#F2E31D;border-color:#F2E31D;color:#231F00}
.gdo .veob:focus-visible{outline:2px solid #046B45;outline-offset:1px}
.gdo .go{color:#5C6B62;text-align:right;font-size:15px}
.gdo .meta{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin-top:9px;padding-top:9px;border-top:1px solid #E9EFEB}
.gdo .meta>span{min-width:0}
.gdo .meta .k{display:block;font-size:10px;letter-spacing:.09em;font-weight:700;color:#5C6B62;margin-bottom:3px}
.gdo .meta .v{display:block;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.gdo .meta .v.none{color:#A83120;font-weight:700}
.gdo .stats{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(0,.85fr) minmax(0,1.3fr);gap:14px;align-items:start;margin-top:9px;padding-top:9px;border-top:1px solid #E9EFEB}
.gdo .st .k{display:flex;align-items:center;font-size:10px;letter-spacing:.09em;font-weight:700;color:#5C6B62;margin-bottom:6px}
.gdo .rosterlink{margin-left:auto;display:inline-flex;align-items:center;cursor:pointer;border:1px solid #DCE5E0;background:#fff;border-radius:6px;padding:4px 8px;font-size:10px;font-weight:800;letter-spacing:.06em;color:#046B45;text-transform:none;min-height:26px}
.gdo .rosterlink:hover{background:#EAF9F1;border-color:#A9E3C6}.gdo .rosterlink:focus-visible{outline:2px solid #046B45;outline-offset:1px}
.gdo .barwrap{display:block;position:relative;margin:16px 0 5px}
.gdo .bar{position:relative;display:flex;height:11px;border-radius:5px;overflow:hidden;background:#E4EAE7}
.gdo .bar i{display:block;height:100%}.gdo .bar .r{background:#046B45;transition:width .2s}.gdo .bar .f{background:#F2E31D}
.gdo .bar.cleared .r{background:linear-gradient(90deg,#046B45 0%,#0E7A50 70%,#17945F 100%)}
.gdo .bar .gap{position:absolute;top:0;bottom:0;background:repeating-linear-gradient(-45deg,rgba(168,49,32,.34) 0 3px,rgba(168,49,32,.12) 3px 6px)}
.gdo .barwrap .min{position:absolute;top:-3px;height:17px;width:2px;background:#0B1F17;border-radius:1px;z-index:2}
.gdo .barwrap .min::after{content:attr(data-n);position:absolute;left:50%;transform:translateX(-50%);bottom:calc(100% + 3px);background:#0B1F17;color:#fff;font-size:9.5px;font-weight:800;line-height:1;padding:3px 5px;border-radius:4px;white-space:nowrap}
.gdo .barwrap .min.hit{background:#046B45;box-shadow:0 0 0 3px rgba(44,219,135,.28)}
.gdo .barwrap .min.hit::after{content:"✓ " attr(data-n);background:#046B45}
.gdo .nums{font-size:12.5px;color:#5C6B62;font-variant-numeric:tabular-nums}.gdo .nums b{color:#0B1F17}.gdo .nums .fk{color:#7A5200;font-weight:700}.gdo .nums .ofcap{color:#5C6B62}
.gdo .minlab{display:block;margin-top:4px;font-size:11px;color:#5C6B62}
.gdo .minlab .tag{display:inline-flex;align-items:center;gap:4px;border-radius:20px;padding:2px 9px;font-size:10.5px;font-weight:800;letter-spacing:.05em}
.gdo .minlab .tag.made{background:#E4F8EE;color:#046B45;border:1px solid #A9E3C6}
.gdo .minlab .tag.togo{background:#FDEEEB;color:#A83120;border:1px solid #E9B6AC}
.gdo .minlab .nn{margin-left:7px}.gdo .minlab .nn b{color:#0B1F17}
.gdo .rungs{display:flex;gap:7px}
/* .rung / .rung.next / .rung.dash WERE HERE. Dead since the row rebuild — nothing carried the
   class, and the word is off the screen now anyway. */
.gdo .nx{display:block;font-size:11.5px;color:#1B4F9C;margin-top:5px;font-variant-numeric:tabular-nums}.gdo .nx.none{color:#5C6B62}
/* DECIDE BY on the card (21b item 3): absolute clock leads, then "N left"/"passed". */
.gdo .ac .clk{display:block;font-size:14px;font-weight:700;font-variant-numeric:tabular-nums;letter-spacing:-.1px}
.gdo .ac .clk em{font-style:normal;font-size:10px;font-weight:800;color:#5C6B62;letter-spacing:.06em;margin-left:3px}
.gdo .ac .line{display:block;font-size:12.5px;font-variant-numeric:tabular-nums;margin-top:1px}.gdo .ac .line b{font-weight:700}.gdo .ac .line.dash{color:#5C6B62}
.gdo .ac .line .lead{color:#5C6B62;font-weight:400}
.gdo .ac .cnt{display:block;font-size:12px;color:#5C6B62;font-variant-numeric:tabular-nums;margin-top:2px}
.gdo .ac.ok .cnt{color:#046B45;font-weight:600}
.gdo .ac.ok .line b{color:#5C6B62;font-weight:600}
.gdo .ac.warn .line b,.gdo .ac.warn .cnt{color:#7A5200}
.gdo .ac.crit .line b,.gdo .ac.crit .cnt{color:#A83120}
.gdo .row.warn .k,.gdo .row.crit .k{color:#5A6560}
.gdo .flags{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
.gdo .fl{font-size:11px;font-weight:700;letter-spacing:.04em;border-radius:5px;padding:2px 8px}
.gdo .fl.bad{background:#FDEEEB;color:#A83120;border:1px solid #E9B6AC}
.gdo .fl.warn{background:#FBF0DC;color:#7A5200;border:1px solid #E3C88A}
.gdo .fl.info{background:#F2F7FE;color:#1B4F9C;border:1px solid #C9DBF3}
.gdo .empty{padding:22px;text-align:center;color:#5C6B62;font-size:14px;border:1px dashed #DCE5E0;border-radius:12px;background:#fff}
.gdo .empty.err{color:#A83120;border-color:#E9B6AC;background:#FDEEEB}
.gdo .toast{position:fixed;left:50%;top:16px;transform:translateX(-50%);background:#003326;color:#fff;padding:10px 19px;border-radius:10px;font-size:14px;z-index:90;box-shadow:0 6px 20px rgba(0,32,21,.28)}
.gdo .toast.bad{background:#A83120}

/* ── header: refresh + freshness ──────────────────────────────────────────────
   The old "now HH:MM" span sat in .r1 and collided with the absolutely-positioned
   PRODUCTION — LIVE EDITS pill, which covered half of it at 1600. The block now sits at the row
   end with right padding reserved for the pill, so the two can never share pixels. */
.gdo .head .r1{position:relative;padding-right:220px}
.gdo .fresh{margin-left:auto;display:inline-flex;align-items:center;gap:8px}
.gdo .refresh{display:inline-flex;align-items:center;gap:6px;min-height:32px;border:1px solid #D8E2DC;
  border-radius:9px;background:#fff;color:#20402F;font:inherit;font-size:12px;font-weight:700;padding:0 10px;
  cursor:pointer}
.gdo .refresh:disabled{opacity:.6;cursor:default}
/* the spinner replaces the glyph IN PLACE — a fixed 12px box, so nothing shifts while it spins */
@keyframes gdspin{to{transform:rotate(360deg)}}
.gdo .stamp{font-size:12px;color:#3D5349;white-space:nowrap}
.gdo .stamp.stale{color:#7C8A83}
.gdo .stamp.failed{color:#A8391A;font-weight:600}
@media(prefers-reduced-motion:reduce){.gdo .rspin.on{animation:none}}

/* ── Snapshot view: one line per match, whole day on one screen ── */
.gdo .seg{display:inline-flex;background:#E4EAE7;border-radius:10px;padding:3px;gap:3px;margin-left:auto}
.gdo .seg button{border:0;background:transparent;border-radius:8px;padding:7px 15px;min-height:34px;font-size:13px;font-weight:700;color:#5C6B62;cursor:pointer;white-space:nowrap}
.gdo .seg button.on{background:#fff;color:#0B1F17;box-shadow:0 1px 2px rgba(0,0,0,.10)}
.gdo .legend{display:flex;gap:16px;flex-wrap:wrap;align-items:center;margin:0 2px 10px;color:#5C6B62;font-size:12px}
.gdo .legend .lg{display:inline-flex;align-items:center;gap:6px}
.gdo .legend .sw{width:11px;height:11px;border-radius:3px;display:inline-block;flex:0 0 11px}
.gdo .legend .sw.red{background:#A83120}.gdo .legend .sw.amb{background:#B8860B}.gdo .legend .sw.grn{background:#046B45}
/* the decide-by mechanism, stated ONCE (§7e) instead of on every row */
.gdo .legend .legnote{flex-basis:100%;margin-top:2px;color:#3D5349;font-size:11.5px}
.gdo .chip.sm{padding:5px 11px;font-size:12px;min-height:30px}.gdo .chip.sm.on{background:#003326;border-color:#003326;color:#fff}
.gdo .sheet{background:#fff;border:1px solid #DCE5E0;border-radius:14px;overflow:hidden}
.gdo .colhead,.gdo .sheet .r{display:grid;align-items:center;gap:12px;grid-template-columns:5px 108px minmax(150px,1fr) minmax(232px,1.6fr) 94px 122px 78px 56px}
.gdo .colhead{padding:9px 14px 9px 0;border-bottom:1px solid #DCE5E0;background:#FAFCFB;font-size:10px;font-weight:800;letter-spacing:.11em;color:#536258}
.gdo .colhead .ra{text-align:right}
/* Rows grow to ~76px to carry the marker + printed minimum under the bar (§2). A firm
   min-height keeps EVERY row (todo, in-play, cancelled, finished, special-event) the same
   height within a pixel — the marker content fits inside it, so nothing overflows past ~76px. */
.gdo .sheet .r{padding:0 14px 0 0;border:0;border-bottom:1px solid #DCE5E0;background:#fff;width:100%;text-align:left;font:inherit;color:inherit;cursor:pointer;min-height:76px}
.gdo .sheet .r:last-child{border-bottom:0}.gdo .sheet .r:hover{background:#F7FBF9}
.gdo .sheet .r:focus-visible{outline:2px solid #046B45;outline-offset:-2px}
.gdo .sheet .r.sel{background:#EAF9F1}
.gdo .sheet .rail{align-self:stretch;display:block;background:#CCD7D1}
/* Three distinct rail colours (§6): green over-min, amber at-line/short-far, red short-and-
   imminent. The at-min tier joins amber (snapRail), so exactly-on-the-line never reads green. */
.gdo .sheet .r.tier-red .rail{background:#A83120}.gdo .sheet .r.tier-amber .rail{background:#B8860B}.gdo .sheet .r.tier-green .rail{background:#046B45}
.gdo .sheet .r.tier-red{background:#FDEEEB}.gdo .sheet .r.tier-red:hover{background:#FBE2DF}
/* snapshot CANCELLED — red rail + red bg, struck name; FINISHED — grey rail, muted. */
.gdo .sheet .r.cxrow .rail{background:#A83120}.gdo .sheet .r.cxrow{background:#FBE4E0}.gdo .sheet .r.cxrow:hover{background:#F7D6D0}.gdo .sheet .r.cxrow .m1{text-decoration:line-through;text-decoration-color:#C98B83}
.gdo .sheet .r.donerow .rail{background:#C3CCC7}.gdo .sheet .r.donerow{opacity:.66}
.gdo .sheet .c1.dash{color:#536258;font-weight:600}
.gdo .grouphd{margin:0 0 9px 3px;font-size:12px;letter-spacing:.11em;color:#55635B;font-weight:700;display:flex;align-items:center;gap:8px}
.gdo .grouphd .n{color:#4E5A54;letter-spacing:0;font-weight:600;font-size:12.5px}
.gdo .sheet .grp{margin-top:18px}.gdo .sheet .grp:first-of-type{margin-top:8px}
.gdo .sheet .cell{display:block;padding:9px 0;min-width:0}
.gdo .sheet .t1{display:block;font-weight:700;font-variant-numeric:tabular-nums}.gdo .sheet .t1 em{font-style:normal;font-size:10px;font-weight:800;color:#536258;letter-spacing:.06em;margin-left:4px}
.gdo .sheet .t2{display:block;font-size:12px;color:#536258;font-variant-numeric:tabular-nums}
.gdo .sheet .m1{display:block;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.gdo .sheet .m2{display:block;font-size:12px;color:#536258;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.gdo .sheet .flag{display:inline-block;margin-left:6px;vertical-align:1px;background:#FBF0DC;color:#7A5200;border:1px solid #E3C88A;font-size:9.5px;font-weight:800;letter-spacing:.05em;padding:1px 5px;border-radius:4px;white-space:nowrap}
/* ── the bar + the minimum MARKER + the printed minimum (§2/§3/§4) ──
   Bar in normal flow; the marker (centred on it) and the "min N" label (hanging just below)
   are its children, and the counts sit under the bar with a fixed gap. overflow:visible so the
   17px marker isn't clipped by the 10px bar. */
.gdo .sheet .barwrap{display:block;position:relative;padding:2px 0 0}
.gdo .sheet .bar{display:block;position:relative;height:10px;border-radius:6px;background:#E7EEEA;overflow:visible}
.gdo .sheet .seg1,.gdo .sheet .seg2{position:absolute;top:0;bottom:0;display:block;border-radius:6px}
.gdo .sheet .seg1{left:0;background:#046B45;z-index:2}
.gdo .sheet .seg2{background:repeating-linear-gradient(135deg,#E5A83A 0 4px,#F3CD8E 4px 8px);z-index:1}
/* the ~17px marker, centred on the minimum. GLYPH + FILL both change with state, never colour
   alone (§3): solid green ✓ over-min; hollow white/amber ✓ AT the line; solid amber ! below.
   Driven only by (real − min) — the hatch may run past it and must not change it (§4). */
.gdo .sheet .marker{position:absolute;top:50%;transform:translate(-50%,-50%);z-index:4;width:17px;height:17px;border-radius:5px;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:900;line-height:1;border:1.5px solid;box-sizing:border-box}
.gdo .sheet .marker.over{background:#046B45;border-color:#0E5433;color:#fff}
.gdo .sheet .marker.atmin{background:#fff;border-color:#8a5600;color:#8a5600}
.gdo .sheet .marker.short{background:#8a5600;border-color:#6D4400;color:#fff;font-size:12px}
/* the printed minimum, hanging under the marker, clamped to stay inside the bar (§2/§11).
   #4a6157, not the standard muted grey (4.44:1 was just under 4.5 on the row bg). */
.gdo .sheet .minlab{position:absolute;top:100%;margin-top:4px;transform:translateX(-50%);z-index:3;font-size:10px;font-weight:700;color:#4a6157;white-space:nowrap;font-variant-numeric:tabular-nums;letter-spacing:.02em}
/* ── counts line: four numbers, no "open", nothing to subtract (§1). zero fakes render muted. ── */
.gdo .sheet .spotln{display:block;margin-top:20px;font-size:12px;color:#3D5349;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.gdo .sheet .spotln b{color:#0B1F17;font-weight:800}
.gdo .sheet .spotln .fk b{color:#7A5200}.gdo .sheet .spotln .fk.z b{color:#4a6157;font-weight:700}
.gdo .sheet .spotln .ofcap{color:#4a6157;font-weight:600;margin-left:3px}
/* ── vs MIN chip (§5): a PROMINENT signed number + one small word, ALL chips the same height. ── */
.gdo .sheet .c-short{display:flex;align-items:center}
.gdo .sheet .vsmin{display:inline-flex;align-items:baseline;gap:5px;height:24px;padding:0 9px;border-radius:8px;font-variant-numeric:tabular-nums;white-space:nowrap;box-sizing:border-box;border:1px solid}
.gdo .sheet .vsmin b{font-size:13px;font-weight:800;line-height:24px}
.gdo .sheet .vsmin .w{font-size:10px;font-weight:700;letter-spacing:.03em}
.gdo .sheet .vsmin.over{background:#E6F4EC;color:#046B45;border-color:#9FD3B6}
.gdo .sheet .vsmin.atmin{background:#FBF0DC;color:#7A5200;border-color:#E3C88A}
.gdo .sheet .vsmin.short{background:#FDEEEB;color:#A83120;border-color:#F0A9A4}
.gdo .sheet .vsmin.none{border-color:transparent;background:transparent;color:#536258;padding:0}
.gdo .sheet .vsmin.cxbadge{border-color:#A83120;background:#A83120;color:#fff;padding:0 9px;font-weight:800;letter-spacing:.05em;align-items:center}
/* CUT SHORT: one quiet line under the controls of a started match. */
.gdo .gcut{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:8px;font-size:12px;color:#3f544a}
.gdo .gcut select,.gdo .gcut input{height:28px;border:1px solid #d3dcd8;border-radius:7px;padding:0 6px;font-size:12px;background:#fff}
.gdo .gcut .gcutmin{display:inline-flex;align-items:center;gap:5px}
.gdo .gcut .gcutmin input{width:58px}
/* ── CANCEL TIME (cancel-time-v1) ───────────────────────────────────────────
   A DURATION, then what it is a countdown to. 15px against kickoff's inherited
   16px: strictly smaller, so the two stop reading as the same kind of fact. The
   clock is in the cell's title attribute, not in the cell. */
.gdo .sheet .cxbig{display:block;font-size:15px;font-weight:800;color:#8A5A00;font-variant-numeric:tabular-nums;line-height:1.05}
.gdo .sheet .cxcap{display:block;font-size:11.5px;color:#536258;margin-top:1px;line-height:1.3}
.gdo .sheet .cxcap b{color:#8A5A00;font-weight:700}
/* mobile-only members of the status stack */
.gdo .sheet .mcnt,.gdo .sheet .mnoac{display:none}
/* .c2 still styles the "no auto-cancel" caption, the one remaining user of this cell's sub
   line. The shortfall-tinted variants (.cleared/.atmin/.short/.short.hot) and .c1.clk went with
   the clock they coloured — prominence now comes from the countdown's own weight, not from
   re-stating the shortfall a third time in the same row. */
.gdo .sheet .c2{display:block;font-size:11.5px;margin-top:1px;color:#536258;line-height:1.35}
.gdo .sheet .mgr{display:block;font-size:13px;color:#3D5349;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.gdo .sheet .price{display:block;text-align:right;font-weight:700;font-variant-numeric:tabular-nums}
.gdo .sheet .cxlmob{display:none}
/* cancelled time slot reads "was due" (red), never blank — both views. */
.gdo .sheet .r.cxrow .t2{color:#A83120;font-weight:700}

/* ── PHONE header + prod strip: built here, hidden on desktop (the .head card and
      the legend own the ≥760px layout). Kept out of the media block so the desktop
      default is unambiguously "not shown". ── */
.gdo .mfresh{margin-left:auto;display:inline-flex;align-items:center;gap:7px}
.gdo .mstamp{font-size:11.5px;color:#41514A;font-variant-numeric:tabular-nums;white-space:nowrap}
.gdo .mstamp.stale{color:#5C6B62}  /* muted vs #41514A, but still >=4.5:1 on the bar */
.gdo .mstamp.failed{color:#A8391A;font-weight:700}
.gdo .mrefresh{width:44px;height:44px;flex:none;display:inline-flex;align-items:center;justify-content:center;
  border:1px solid #D3DED8;border-radius:11px;background:#EEF3F0;color:#20402F;cursor:pointer}
.gdo .ricon{display:block;transform-origin:50% 50%}
.gdo .ricon.on{animation:gdspin .8s linear infinite}
.gdo .mrefresh:disabled{opacity:.6;cursor:default}
.gdo .prodstrip,.gdo .mhead{display:none}

/* ── Phone: this is used one-handed at a field. Edge to edge, cities scroll. ── */
@media (max-width: 759px){
  /* desktop chrome off; phone chrome on */
  .gdo .head{display:none}
  .gdo .legend{display:none}                      /* sort moved into the header band */
  .gdo .prodstrip{display:block;position:sticky;top:0;z-index:40;height:3px}
  .gdo .prodstrip.live{background:#C0201B}.gdo .prodstrip.stg{background:#F2E31D}
  /* Break out of the app shell's horizontal padding (max-w px-8) so the board is
     truly edge to edge — full viewport width regardless of the parent's inset. */
  .gdo{width:100vw;margin-left:calc(50% - 50vw);margin-right:calc(50% - 50vw)}
  .gdo .gmain{padding:0 0 90px;margin-right:0 !important}
  .gdo .gmain.drawering{margin-right:0}

  /* three 44px bands under the strip */
  .gdo .mhead{display:block;position:sticky;top:3px;z-index:30;background:#F6F9F7;border-bottom:1px solid #D3DED8}
  .gdo .mband{display:flex;align-items:center;gap:10px;padding:0 12px;min-height:44px}
  .gdo .mband + .mband{border-top:1px solid #E9EFEB}
  .gdo .mpick{display:inline-flex;align-items:center;gap:6px;background:none;border:0;padding:4px 2px;color:#0B1F17;cursor:pointer;min-height:36px;font-size:17px;font-weight:700;letter-spacing:-.02em}
  .gdo .mpick .livedot{width:7px;height:7px;border-radius:50%;background:#C0201B;flex:0 0 auto}
  .gdo .mpick .caret{font-size:11px;color:#5C7168}
  .gdo .mseg{margin-left:auto;flex:0 0 auto}
  .gdo .mseg button{padding:0 11px;min-height:32px;font-size:12.5px}
  .gdo .mdaynav{display:flex;align-items:center;gap:4px;min-width:0}
  .gdo .marw{width:32px;height:32px;border:1px solid #D3DED8;background:#fff;border-radius:8px;color:#3D5349;font-size:15px;line-height:1;flex:0 0 auto}
  .gdo .marw:active{background:#EEF4F1}
  .gdo .mdaylab{display:flex;align-items:baseline;gap:6px;font-weight:700;font-size:14px;padding:0 4px;white-space:nowrap}
  .gdo .mdaylab i{font-style:normal;font-size:9.5px;font-weight:800;letter-spacing:.1em;color:#046B45}
  .gdo .mtoday{margin-left:auto;flex:0 0 auto;min-height:34px;padding:0 14px;font-size:12.5px}
  .gdo .mtoday:disabled{opacity:.45}
  .gdo .mchips{display:flex;align-items:center;gap:7px;overflow-x:auto;padding:6px 12px;min-height:44px;scrollbar-width:none;-webkit-overflow-scrolling:touch;background:#F6F9F7}
  .gdo .mchips::-webkit-scrollbar{display:none}
  .gdo .mchips .chip{flex:0 0 auto;min-height:32px;padding:0 12px;display:inline-flex;align-items:center;font-size:12.5px}
  .gdo .mchips .msep{flex:0 0 auto;width:1px;align-self:stretch;background:#D3DED8;margin:6px 3px}

  /* the day's list, edge to edge — no cards, no side margins, no radius */
  .gdo .sheet{border:0;border-radius:0;background:transparent}
  .gdo .sheet{overflow:visible}
  /* group subheads: full-bleed, sticky UNDER the header */
  .gdo .sheet .grp,.gdo .sheet .grp:first-of-type,.gdo .band{margin:0}
  .gdo .grouphd{position:sticky;top:var(--gd-hdrh,135px);z-index:20;margin:0;display:flex;align-items:baseline;gap:8px;
    padding:6px 12px;background:#EEF3F0;border-top:1px solid #D3DED8;border-bottom:1px solid #D3DED8;
    font-size:10.5px;letter-spacing:.12em;color:#3D5349}
  .gdo .grouphd .n{margin-left:auto;color:#5C7168;letter-spacing:.04em}
  .gdo .rows{gap:0}
  .gdo .row{border-radius:0;border-left:0;border-right:0;border-top:0;border-bottom:1px solid #DCE5E0;padding:12px 12px 11px}
  .gdo .hdr{grid-template-columns:1fr auto auto 14px;grid-template-areas:"when price veo go" "ttl ttl ttl ttl";gap:8px 10px}
  .gdo .when{grid-area:when;display:flex;align-items:baseline;gap:7px;flex-wrap:wrap}.gdo .when .cd{display:inline}
  .gdo .ttl{grid-area:ttl}.gdo .ttl .nm{white-space:normal}
  .gdo .price{grid-area:price}.gdo .veocell{grid-area:veo}.gdo .go{grid-area:go}
  .gdo .veob{padding:9px 13px;font-size:11px}
  .gdo .meta{grid-template-columns:1fr 1fr;gap:10px 14px}
  .gdo .stats{grid-template-columns:1fr;gap:12px}
  .gdo .st{border-top:1px solid #E9EFEB;padding-top:10px}.gdo .st.fill{border-top:0;padding-top:0}
  .gdo .rosterlink{min-height:32px;padding:6px 10px}
  .gdo .bar{height:14px}
  .gdo .toast{left:12px;right:12px;transform:none;text-align:center}
  /* ── SNAPSHOT rows: four-line stack, full-bleed, names WRAP (never truncated). ── */
  .gdo .colhead{display:none}
  .gdo .sheet .r{grid-template-columns:5px 1fr auto;grid-template-areas:"rail time short" "rail match short" "rail spots spots" "rail cxl cxl";gap:0 11px;padding:0 12px 0 0;min-height:0}
  .gdo .sheet .rail{grid-area:rail}
  .gdo .sheet .c-time{grid-area:time;padding:8px 0 0}
  .gdo .sheet .c-match{grid-area:match;padding:0}
  .gdo .sheet .c-spots{grid-area:spots;padding:7px 0 0}
  /* THE STATUS STACK — the shortfall pill and its deadline, top right, where the eye
     already goes. Column so the countdown sits directly under the pill. */
  .gdo .sheet .c-short{grid-area:short;padding:8px 0 0;align-self:start;display:flex;flex-direction:column;align-items:flex-end;gap:5px}
  .gdo .sheet .mcnt{display:block;font-size:13px;font-weight:800;color:#8A5A00;white-space:nowrap;font-variant-numeric:tabular-nums}
  /* The mockup mutes "cancels in" with a lighter amber (#A8813A). Measured on the real card
     backgrounds that is 3.17–3.58:1 — below 4.5. WEIGHT carries the hierarchy instead, at the
     same accessible amber as the duration. */
  .gdo .sheet .mcnt .w{font-weight:600;color:#8A5A00}
  .gdo .sheet .mnoac{display:block;font-size:12px;font-weight:700;color:#5C6B62;white-space:nowrap}
  .gdo .sheet .c-cxl{grid-area:cxl;padding:4px 0 9px}
  .gdo .sheet .c-mgr,.gdo .sheet .c-price{display:none}
  /* The desktop cell's contents are ALL hidden on the phone — the duration and its caption
     included. Missing them here put "cancels in 7m" in the stack AND "7m until auto-cancel" in
     the cell: two countdowns on one card, which is the bug in a new costume. */
  .gdo .sheet .c-cxl .c1,.gdo .sheet .c-cxl .c2,.gdo .sheet .c-cxl .cxbig,.gdo .sheet .c-cxl .cxcap{display:none}
  .gdo .sheet .cxlmob{display:block;font-size:12px;color:#536258;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .gdo .sheet .m1{white-space:normal;overflow:visible;text-overflow:clip}   /* match name never truncates */
  .gdo .sheet .t1{display:inline}.gdo .sheet .t2{display:inline;margin-left:8px}
}

/* ══ THE REBUILT GAMEDAY SURFACE ═══════════════════════════════════════════════════════════════
   NO BACKTICK MAY APPEAR ANYWHERE BELOW. This whole block is a template literal, so one backtick
   inside a comment ends the stylesheet and the rest becomes JavaScript. It has cost a broken build
   before; the guard in gameday-strip-test.ts now scans for it. */

/* ── the stat strip ── */
.gdo .gstrip{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:10px;margin-bottom:12px}
.gdo .gtile .v .vu{font-size:12px;font-weight:600;letter-spacing:0;color:#66786E;margin-left:2px}
.gdo .gtile .s .md{display:block;font-weight:600;color:#3d4f45}
.gdo .gtile .s .cx{display:block}
.gdo .gcodes{display:block}
.gdo .gcode{display:flex;justify-content:space-between;gap:8px;line-height:1.5}
.gdo .gcode .c{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.gdo .gcode .n{font-variant-numeric:tabular-nums;flex:none}
.gdo .gcode.more{cursor:help;text-decoration:underline dotted}
.gdo .gtile{background:#fff;border:1px solid #DCE5E0;border-radius:11px;padding:11px 13px;
  text-align:left;display:block;position:relative;font:inherit;color:inherit;width:100%}
.gdo button.gtile{cursor:pointer}
.gdo button.gtile:hover{border-color:#c9d3cc}
.gdo .gtile.on{border-color:#046B45;box-shadow:0 0 0 1px #046B45 inset}
.gdo .gtile .k{font-size:10.5px;letter-spacing:.7px;text-transform:uppercase;color:#66786E;font-weight:600}
.gdo .gtile .v{font-size:25px;font-weight:700;letter-spacing:-.8px;margin-top:3px;line-height:1;
  font-variant-numeric:tabular-nums}
.gdo .gtile .s{font-size:11px;color:#66786E;margin-top:3px}
/* RED ONLY WHEN NON-ZERO. A tile that is permanently red reading 0 trains the eye to skip it. */
.gdo .gtile.warn{background:#FDF3F2;border-color:#f2d3d0}
.gdo .gtile.warn .v,.gdo .gtile.warn .k{color:#A83120}
.gdo .gtile.warn.zero{background:#fff;border-color:#DCE5E0}
.gdo .gtile.warn.zero .v{color:inherit}
.gdo .gtile.warn.zero .k{color:#66786E}

/* ── the alert banner ── */
.gdo .galert{border:1px solid #f0cfcb;background:linear-gradient(180deg,#fef4f3,#fff);border-radius:12px;
  padding:14px 16px;margin-bottom:12px;display:flex;align-items:center;gap:18px;cursor:pointer;
  text-align:left;width:100%}
.gdo .galert:hover{background:linear-gradient(180deg,#fdecea,#fff)}
.gdo .gbang{width:30px;height:30px;flex:0 0 30px;border-radius:99px;background:#C0392B;color:#fff;
  display:flex;align-items:center;justify-content:center;font-weight:800;font-size:16px}
.gdo .gtxt{min-width:0;flex:1 1 auto}
.gdo .gt1{font-weight:700;font-size:14.5px;color:#A83120;letter-spacing:-.15px}
/* ── THE COUNTDOWN RIDES THE META LINE ────────────────────────────────────────────────────────
   It was a column of its own: a 22px numeral over a 9.5px caption. On a phone that restacked into
   a third full-width band, so one fact took 38px of a 390px screen on a card that has to fit
   beside another one. The meta line was already there and had room at its right end.
   THE META TEXT TRUNCATES AND THE CHIP DOES NOT. min-width:0 on the text plus flex:none on the
   chip: when the field and manager names are long it is the names that give, because the number of
   minutes left is the one thing on that line that cannot be guessed from the rest of the card. */
.gdo .gmetarow{display:flex;align-items:baseline;gap:8px;margin-top:3px}
.gdo .gmeta{font-size:11.5px;color:#66786E;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* THREE DISCRETE STATS, not a sentence. The hairlines are what make them read as three. */
.gdo .gfacts{display:flex;align-items:center;gap:13px;margin-top:8px;flex-wrap:wrap}
.gdo .gf{display:flex;align-items:baseline;gap:4px;font-size:11.5px;color:#66786E;white-space:nowrap}
.gdo .gf b{font-size:15px;font-weight:700;color:#1B3227;letter-spacing:-.3px;font-variant-numeric:tabular-nums}
.gdo .gf.bad b{color:#A83120}
.gdo .gf.moved b{color:#046B45}
.gdo .gf em{font-style:normal;font-size:10.5px;color:#66786E;text-decoration:line-through}
.gdo .gfacts>i{width:1px;height:15px;background:#efd2cf;display:block;flex:0 0 1px}
.gdo .gclock{margin-left:auto;flex:none;padding:2px 8px;border-radius:999px;background:#F7DDD6;
  color:#A83120;font-size:10.5px;font-weight:800;letter-spacing:.02em;cursor:default;
  font-variant-numeric:tabular-nums;white-space:nowrap}
.gdo .gacts{display:flex;align-items:center;gap:8px;flex:0 0 auto;flex-wrap:wrap;cursor:default}
.gdo .gbtn{border:1px solid #DCE5E0;background:#fff;border-radius:8px;padding:6px 11px;font-size:12.5px;
  font-weight:600;color:#20372C;text-decoration:none;white-space:nowrap}
.gdo .gbtn:hover{background:#F2F7F4}
/* ── ONE BAND PER STEPPER: LABEL LEFT, CONTROLS RIGHT ─────────────────────────────────────────
   The spacer is what makes the two bands agree. Without it each band packed its content from the
   left, so "Cancels below" and "Spots left now · 5 fake" are different lengths and the − of one
   band sat under the value of the other: two rows of controls that do not line up read as four
   unrelated buttons. With .sp the + buttons are in a column. */
.gdo .gstep{display:flex;align-items:center;gap:2px;border:1px solid #DCE5E0;background:#fff;
  border-radius:8px;padding:3px 4px 3px 11px;font-size:12.5px;color:#20372C;white-space:nowrap}
.gdo .gstep .sp{margin-left:auto}
.gdo .gstep b{min-width:20px;text-align:center;font-size:13.5px;font-weight:700;color:#1B3227;
  font-variant-numeric:tabular-nums}
/* THE SAVED VALUE, IN RED, BESIDE THE CONTROL THAT MOVED IT — the mark that says this band is
   showing a draft. It is not struck through: a strikethrough on a two-digit number at 9.5px is a
   smear, and the word "was" already carries the tense. */
/* 6px OF ITS OWN, because .gstep's gap is 2px — enough between a button and a numeral, not enough
   between two runs of words: it rendered as "Cancels belowwas 9". */
.gdo .gwas{font-style:normal;font-size:9.5px;font-weight:800;color:#A83120;letter-spacing:.03em;
  white-space:nowrap;margin-left:6px}
.gdo .gsb{border:0;background:#f1f4f2;border-radius:6px;width:22px;height:22px;line-height:1;font-size:14px;
  font-weight:700;color:#20372C;display:flex;align-items:center;justify-content:center;padding:0;cursor:pointer}
.gdo .gsb:hover:not(:disabled){background:#e2e8e4}
.gdo .gsb:disabled{opacity:.35;cursor:not-allowed}
.gdo .gpri{border:1px solid #DCE5E0;background:#fff;color:#20372C;border-radius:8px;padding:6px 12px;
  font-size:12.5px;font-weight:700;white-space:nowrap;cursor:pointer}
/* GREEN ONLY WHEN THE SHORTFALL ACTUALLY REACHES ZERO. An adjustment that still leaves the match
   short does not rescue it, and must not look like it does. */
.gdo .gpri.ok{background:#046B45;border-color:#046B45;color:#fff}
.gdo .gpri:disabled{opacity:.45;cursor:not-allowed}
.gdo .gverdict{font-size:11.5px;font-weight:700;border-radius:7px;padding:4px 9px;white-space:nowrap}
.gdo .gverdict.landed{background:#DCF6E8;color:#046B45}
.gdo .gverdict.failed{background:#FBD9D6;color:#A83120}
.gdo .gverdict.unknown{background:#FFF6E3;color:#8A5A08}

/* ── compact city chips ── */
.gdo .gcities .gchip{padding:4px 11px;font-size:12px;min-height:0;border-radius:99px;
  display:inline-flex;align-items:center;gap:6px;line-height:1.3}
.gdo .gchip u{text-decoration:none;color:#66786E;font-size:11px;font-variant-numeric:tabular-nums}
.gdo .gchip.on u{color:#8fd3ab}
.gdo .gchip.risk{border-color:#f0cfcb;background:#FDF3F2;color:#A83120}
.gdo .gchip.risk u{color:#A83120}
.gdo .gchip.on.risk{background:#A83120;border-color:#A83120;color:#fff}
.gdo .gchip.on.risk u{color:#ffd9d6}

/* ── the card, its sections and its rows ── */
/* THE CARD IS A SIZE CONTAINER, and the row grid keys off IT rather than the viewport.
   The tracks are chosen by how much room the TABLE has, and the table is not the window: with the
   match panel open at a 1500px viewport the card is 558px, the four fixed tracks need 612, and
   minmax(0,1fr) did exactly what it is asked to and collapsed the match column to ZERO WIDTH.
   The name and the price then rendered outside a zero-wide track. A viewport media query cannot
   see that, which is why it shipped: every panel-closed width was fine.

   The banner already uses this pattern for the same reason (gbanner, below). */
.gdo .gcard{background:#fff;border:1px solid #DCE5E0;border-radius:14px;overflow:hidden;
  container-type:inline-size;container-name:gtable}
/* ── B. EACH ROW IS A BAND, NOT A SLAB OF TINT TO BOTH EDGES ─────────────────────────────────
 * Two adjacent at-risk matches read as one block — Scissortail and Onion Creek do exactly that on
 * a live board. A band with its own border and its own ground cannot merge with the one below it.
 *
 * THE COLUMNS DO NOT MOVE, which is the constraint this lives or dies on. The header's horizontal
 * padding is therefore DERIVED from the band's geometry rather than guessed: list padding 8 +
 * band border 1 + band padding 14 = 23px, so a band's first column starts exactly where the header
 * says it does.
 *
 * MANAGER 128 -> 164 and the avatar 21 -> 23. ONE MOVEMENT, STATED TWICE, NOT TWO TO BE SUMMED:
 * the spec says "manager goes to 164px" and, separately, "give the kebab's 34px to the manager
 * column" - and 128 + 34 = 162, while the name's own requirement is 130px for "Peter
 * Rocha-Ramirez" + a 23px avatar + the 7px gap = 160. Both roads arrive at ~164, so 164 IS the
 * reallocated kebab column; adding another 34 on top would be double-counting it and would take
 * the width off the flexible match column for nothing. "RM" also overflowed a 21px circle. */
/* FIVE TRACKS. The fifth is on the HEADER and on EVERY ROW, live ones included — that is the only
   way something can sit at the end of a row without moving a single column, and column-left
   identity is the constraint the separation work turned on. It is the shape the deleted kebab
   column had; the difference is that this one carries information.
   136px measured against the longest string it holds; it comes out of the flexible match column,
   which keeps ~372px at 1500. */
/* ── SIX TRACKS, AND THE SIXTH IS ADJUST — PAID FOR BY THE REVIEWS COLUMN ──────────────────────
   IT COST 76px AND THE MATCH COLUMN DID NOT HAVE IT. First attempt: a 62px track holding
   "Adjust ▾", width taken from minmax(0,1fr) because that is the track with slack. Measured at
   1366, where the board is narrowest before the tablet rules take over: the match column went to
   156px for a "Soccer Central Complex · San Antonio" subtitle that needs 207, and the price
   sheared 17px past its track. At 1280 it was 188 against the same 207.

   SO THE REVIEWS COLUMN PAYS, and the label loses its caret. Reviews was 136px for content that
   measures under 80 — "4.72★" over "12 ratings", and its longest label is "give it a minute" at
   ~76px, which is what holds it at 92 rather than lower. Adjust drops to 44px, the touch floor,
   with the word at 10px (~34px of text) and the caret only on the phone card where there is room
   for it. Re-measured: the match column is 218px at 1366 and 236 at 1280, both clear of 207.

   THE ROW'S HEIGHT IS UNTOUCHED, and that was the other option: put Adjust on a second grid row
   spanning the full width. It reads better and it takes 66px rows to ~94 for a control used
   occasionally, which is the whole board's density spent on one operator's occasional need. */
.gdo .gcolhead,.gdo .grow{display:grid;grid-template-columns:96px minmax(0,1fr) 310px 164px 92px 44px;gap:14px;align-items:center}
.gdo .gcolhead{padding:9px 23px;font-size:10px;letter-spacing:.9px;text-transform:uppercase;
  color:#8C9E93;font-weight:700;background:#F7FAF8;border-bottom:1px solid #DCE5E0}
.gdo .glist{padding:8px;display:flex;flex-direction:column;gap:6px}
.gdo .gsec{display:flex;align-items:center;gap:9px;width:100%;border:0;background:#f7f9f7;
  padding:7px 16px;border-top:1px solid #DCE5E0;text-align:left;cursor:pointer;font:inherit}
.gdo .gsec .tw{font-size:10.5px;letter-spacing:.9px;text-transform:uppercase;font-weight:700;color:#20372C}
.gdo .gsec .n{background:#e4eae6;color:#20372C;border-radius:99px;padding:1px 7px;font-size:10.5px;font-weight:700}
.gdo .gsec .car{margin-left:auto;color:#66786E;font-size:11px}
.gdo .gsec.live .tw{color:#046B45}
/* ROWS UNDER 62px. 9px padding + a 21px avatar + the meter's 8px bar and 13px label gutter. */
.gdo .grow{padding:10px 14px;border:1px solid #DCE5E0;border-radius:10px;background:#fff;cursor:pointer}
.gdo .grow:hover{background:#fafcfa;border-color:#c9d3cc}
/* THE RISK TINT AND ITS RED EDGE, CONTAINED. Same signal, inside the band's own rounded box. */
.gdo .grow.risk{background:#FDF3F2;border-color:#f0cfcb;box-shadow:inset 3px 0 0 #C0392B}
.gdo .grow.risk:hover{background:#fce5e3}
.gdo .grow.done{opacity:.62}
.gdo .grow.sel{background:#F2F7F4}
.gdo .gk{font-variant-numeric:tabular-nums}
.gdo .gk b{font-size:13.5px;font-weight:700;letter-spacing:-.2px}
.gdo .gk b i{font-style:normal;font-size:10px;color:#66786E;font-weight:600;margin-left:2px}
.gdo .gk span{display:block;font-size:11px;color:#66786E;margin-top:1px}
/* THE MATCH CELL IS A GRID so the CANCELS chip can sit beside the name on desktop and drop to the
   field line on a phone, as ONE element rather than two with one test id. */
.gdo .gm{min-width:0;display:grid;grid-template-columns:minmax(0,1fr) auto;
  grid-template-areas:"n chip" "sub sub";align-items:baseline;column-gap:6px}
.gdo .gm .n{grid-area:n}
.gdo .gm > .gtag{grid-area:chip;align-self:center}
.gdo .gm .sub{grid-area:sub}
.gdo .gm .n{font-weight:600;font-size:13.5px;display:flex;align-items:center;gap:6px;min-width:0}
.gdo .gm .n s{text-decoration:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.gdo .gm .sub{font-size:11.5px;color:#66786E;margin-top:1px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gdo .gtag{flex:0 0 auto;font-size:9.5px;font-weight:800;letter-spacing:.4px;text-transform:uppercase;
  border-radius:5px;padding:2px 6px;background:#EEF1EF;color:#66786E;
  /* NOWRAP. The chip sits in an auto-sized grid track, and once the match column is tight enough
     that the track cannot take its max-content width, "CANCELS IN 19H 0M" broke across two lines
     and took the whole band from 64px to 73px. A chip is one token; it has no second line. */
  white-space:nowrap}
.gdo .gtag.hot{background:#FBD9D6;color:#A83120}
.gdo .gtag.made{background:#D4F0DE;color:#1B6B42}
.gdo .gpz{flex:0 0 auto;font-size:11px;color:#66786E;font-variant-numeric:tabular-nums}
/* A discounted row: the normal price struck through, the price players pay in green (Figma 23802:4025). */
.gdo .gpz .gpz-was{text-decoration:line-through;color:rgba(107,119,114,.7);font-weight:400}
.gdo .gpz .gpz-now{color:#1B7A4B;font-weight:inherit}
.gdo .gs{display:flex;align-items:center;gap:9px;min-width:0;overflow:hidden}
/* THE METER. 104px track, 8px bar, and a 13px gutter beneath it for the min label. */
/* THE SPACE BELOW THE BAR MUST FIT THE LABEL'S OWN BOX, not just its baseline.
 *
 * It was 13px against a label at top:12px that renders 14.25px tall — so the label ended 5.25px
 * past its container and .gs (overflow:hidden, added to stop the delta chip spilling into the
 * manager cell at 768px) sheared exactly that sliver off. One fix created the other.
 *
 * 28 = 12 top offset + 14.25 rendered height + a little. NOT FIXED BY REMOVING THE OVERFLOW: that
 * container clips for a reason, and trading a clipped label for a delta chip on top of the manager
 * name is a worse defect that the overlap walk would then have to catch again. */
.gdo .gmeter{position:relative;flex:0 0 104px;padding-bottom:28px}
.gdo .gbar{position:relative;height:8px;border-radius:99px;background:#e6eae7;overflow:hidden}
.gdo .gbar .r{position:absolute;left:0;top:0;bottom:0;background:#35c77f;border-radius:99px}
.gdo .gbar.short .r{background:#C0392B}
/* FAKE IS HATCHED and does not count toward the minimum. */
.gdo .gbar .f{position:absolute;top:0;bottom:0;background-color:#fbe9cb;
  background-image:repeating-linear-gradient(-45deg,#e8b96a 0 3px,transparent 3px 6px)}
/* THE NOTCH: 1px, square-ended, spanning exactly the bar height, with a 1px white edge each side so
   it stays legible over the solid fill, over the hatch and over the bare track alike. No overhang
   (which would read as a range) and no rounded cap (which would read as a draggable handle). */
.gdo .gbar .mn{position:absolute;top:0;bottom:0;width:1px;border-radius:0;background:#0b1d15;
  box-shadow:-1px 0 0 rgba(255,255,255,.9),1px 0 0 rgba(255,255,255,.9)}
/* THE LABEL sits directly beneath the notch. No connector stub: proximity does that work. */
.gdo .gmnl{position:absolute;top:12px;transform:translateX(-50%);white-space:nowrap;font-size:9.5px;
  font-weight:400;letter-spacing:.2px;color:#66786E;font-variant-numeric:tabular-nums}
.gdo .grow.risk .gmnl{color:#A83120}
/* LEFT-ALIGNED, NOT CENTRED. It describes the whole bar, not a point on it, so it starts where the
   track starts and carries no transform to pull it off the left edge. */
.gdo .gnomin{color:#9AA8A0;font-style:italic;left:0;transform:none}
.gdo .gnum{font-size:11.5px;color:#66786E;font-variant-numeric:tabular-nums;white-space:nowrap}
.gdo .gnum b{color:#1B3227;font-weight:600}
/* THE APP PILL (Figma 23746:3966): dark green, the status word or number in the app's bright green, the rest in
   ivory, bold italic capitals in the app's own face. The line it sits on has ONE height on every row. */
.gdo .gnumcol{display:flex;flex-direction:column;gap:4px;min-width:0;flex:0 1 auto}
.gdo .gapp{display:flex;align-items:center;gap:6px;height:19px;min-width:0}
.gdo .gappl{font-style:normal;font-size:8.5px;font-weight:700;letter-spacing:.04em;color:#6B7370;flex:none}
.gdo .gapill{display:inline-flex;align-items:center;min-width:0;background:#123128;color:#F4EEE1;border-radius:6px;
  padding:3px 8px;font-size:11px;font-weight:700;font-style:italic;line-height:1.15;white-space:pre;overflow:hidden;
  text-transform:uppercase}
.gdo .gapill b{color:#2CDB87;font-weight:700}
.gdo .gapill img{display:block;flex:none;margin:0 1px}
/* THE WAITLIST TAG (Figma 23774:3969): the pill's shape and face, outlined. White with a dark green edge and words;
   amber when spots are open while people wait. The 1px edge comes off the padding, so it is the pill's size. */
.gdo .gwait{display:flex;align-items:center;gap:6px;height:20px;min-width:0}
.gdo .gwtag{display:inline-flex;align-items:center;min-width:0;background:#fff;color:#123028;border:1px solid #123028;
  border-radius:6px;padding:2px 7px;font-size:11px;font-weight:700;font-style:italic;line-height:1.15;white-space:pre;
  overflow:hidden;text-transform:uppercase}
.gdo .gwtag.open{background:#FCEBC2;border-color:#C98A14;color:#7A4D00}
.gdo button.gwtag{cursor:pointer;margin:0}
.gdo button.gwtag:hover{box-shadow:0 0 0 2px rgba(18,48,40,.12)}
.gdo button.gwtag:focus-visible{outline:2px solid #1f7a4d;outline-offset:2px}
/* ON THE DESKTOP GRID THE TAG HANGS UNDER THE ROW'S LINE, as drawn: every cell stays where it is on a 66px row and
   the row is 24px taller (90). In flow it would grow one cell and the grid would re-centre every other cell 12px
   lower. So the tag is out of flow under the pill, and each cell of the row's line (not the Adjust block) carries
   the 24px beneath it: a margin, except on the spots cell, which clips its overflow and so takes it as padding
   (the tag sits in that padding). Narrower layouts stack the cells, and there the tag is simply in flow. */
@media (min-width: 1024px){
  .gdo .gnumcol{position:relative}
  .gdo .gwait{position:absolute;left:0;top:100%;margin-top:4px}
  .gdo .grow.wl > :not(.gexp):not(.gs){margin-bottom:24px}
  .gdo .grow.wl > .gs{padding-bottom:24px}
}
.gdo .gdelta{margin-left:auto;flex:0 0 auto;font-size:11px;font-weight:700;border-radius:6px;padding:2px 7px;
  font-variant-numeric:tabular-nums;background:#DCF6E8;color:#046B45}
.gdo .gdelta.bad{background:#FBD9D6;color:#A83120}
.gdo .gdelta.mut{background:#EEF1EF;color:#66786E}
/* THE MANAGER NAME IS NOT TRUNCATED. "Moncho P..." was the old 96px cell; this one is 128px and
   the name wins the space over the avatar. */
.gdo .gmg{display:flex;align-items:center;gap:7px;min-width:0}
.gdo .gmg span:last-child{font-size:12.5px;white-space:nowrap}
.gdo .gav{width:23px;height:23px;flex:0 0 23px;border-radius:99px;background:#dde5e0;color:#046B45;
  display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:700}

/* ── THE REVIEW CELL, the fifth column ────────────────────────────────────────────────────────
   Value on line 1, count on line 2 — the same two-line rhythm the meter uses, so the row reads as
   one grid rather than four unrelated cells.

   THE ONLY COLOURED THING IS THE RATING ITSELF. Line 2 is always muted: the board already spends
   red on at-risk rows, and a second red competing with it would blunt both. Thresholds come from
   reviewsDerive via gamedayReviews.ts, never restated here.

   NOTHING IN THIS CELL ELLIPSISES. It is sized to its longest string; a cell that quietly truncates
   passes an overflow check and still cannot be read. The match name is the only element on the row
   allowed to ellipsis. */
.gdo .grv{min-width:0}
.gdo .grv .v{font-size:14px;font-weight:800;letter-spacing:-.2px;font-variant-numeric:tabular-nums;
  line-height:15px;display:flex;align-items:baseline;gap:1px;white-space:nowrap}
.gdo .grv .v u{text-decoration:none;font-size:11px;font-weight:700}
.gdo .grv .lab{font-size:9.5px;font-weight:600;color:#66786E;margin-top:2px;
  font-variant-numeric:tabular-nums;white-space:nowrap}
.gdo .grv.ok .v{color:#12704a}
.gdo .grv.crit .v{color:#a8391a}
.gdo .grv.thin .v{color:#1B3227}
.gdo .grv.none .v{color:#9AA8A0;font-weight:600;font-size:13px;font-style:italic}
/* THE KEBAB'S STYLING WAS HERE AND IS GONE, with its element and its column. Dead rules for a
   deleted control are how a removed affordance comes back by accident. */
/* .gmore's RULES WERE HERE AND ARE GONE with the "+N more need attention" button. Dead rules for
   a deleted control are how a removed affordance comes back by accident. */

/* ── ADJUST, AND THE BLOCK IT OPENS ───────────────────────────────────────────────────────────
   A 44px control in its own rect. On desktop it takes a sixth column of the row grid; on a phone
   card it is the card's footer band. Either way it is never inside the region that opens the
   editor — it stops the row's click itself, and it is the only element on the row that does. */
.gdo .gadj{grid-column:6;min-height:44px;display:flex;align-items:center;justify-content:center;
  gap:5px;border:0;background:none;font:inherit;font-size:10px;font-weight:750;color:#0d3b2e;
  cursor:pointer;border-radius:8px;padding:0 2px;white-space:nowrap;letter-spacing:-.01em}
/* THE CARET IS PHONE-ONLY. In a 44px desktop track the word is the whole budget. */
.gdo .gadj .gcar{display:none}
.gdo .gadj:hover{background:#EAF2EC}
.gdo .grow.risk .gadj:hover{background:#FBE3E0}
/* UNSAVED IS AMBER, NOT RED. It is not a failure — it is work in progress, and the operator is the
   one who left it there. Red is what a refused write gets. */
.gdo .gpend{flex:none;padding:2px 6px;border-radius:999px;background:#FFF3E6;color:#8a5a12;
  font-size:9px;font-weight:800;letter-spacing:.04em}
.gdo .gexp{grid-column:1 / -1;border-top:1px dashed #DCE5E0;margin-top:8px;padding-top:10px;
  cursor:default}
/* CAPPED AND LEFT-ALIGNED. The block is sized for a banner's action column; stretched across a
   1158px row it made Save a 1128px slab of green for a two-digit change. 720px keeps the 2x2
   shape and keeps the controls at a hand's width of each other. */
.gdo .gexp .gacts{max-width:720px}
.gdo .gfoot{margin:10px 2px 0;font-size:11.5px;color:#66786E;line-height:1.5}
.gdo .gstrand{margin:0 0 12px;border:1px solid #E9B6AC;background:#FDEEEB;border-radius:10px;padding:10px 12px}
.gdo .gstrand-h{font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#A83120;margin-bottom:6px}
.gdo .gstrand-r{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;padding:4px 0;font-size:13px;color:#3B2320}
.gdo .gstrand-m{font-weight:600}
.gdo .gstrand-d{color:#6B4A45}
.gdo .gstrand-b{margin-left:auto;font:inherit;font-size:12px;font-weight:600;padding:4px 10px;border-radius:7px;border:1px solid #A83120;background:#A83120;color:#fff;cursor:pointer}
.gdo .gstrand-b.alt{margin-left:0;background:#fff;color:#A83120}
.gdo .gstrand-b:disabled{opacity:.5;cursor:not-allowed}
.gdo .gstrand-msg{flex-basis:100%;font-size:12px;color:#0b7a45}
.gdo .gstrand-msg.bad{color:#A83120}


/* ══ PHONE FIRST BELOW 640px ═══════════════════════════════════════════════════════════════════
   NO BACKTICK MAY APPEAR IN THIS BLOCK - it is inside a template literal.

   BREAKPOINTS: phone under 640, tablet 640-1023, desktop 1024 and up.

   THE FIVE-COLUMN GRID DOES NOT SURVIVE A 390px SCREEN and must not be made to scroll sideways -
   a horizontal scroll on a row is how you lose the delta chip and never know it. Each match
   becomes a stacked card, and the METER KEEPS ITS NOTCH, ITS LABEL AND ITS CLAMP: it is the
   reason the page exists and it is not the thing that gets dropped on the small screen. It stops
   being 104px and takes the width it is given. */
@media (max-width: 639.98px) {
  /* THE STRIP: three across, not five. */
  .gdo .gstrip{grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
  .gdo .gtile{padding:9px 10px}
  .gdo .gtile .v{font-size:20px}
  .gdo .gtile .k{font-size:9.5px;letter-spacing:.5px}
  .gdo .gtile .s{font-size:10px}

  /* THE BANNER RESTACKS. The countdown is a chip on the meta line at every width now, so there is
     no third band to restack; the actions go full-width and stacked. */
  /* A SIDE GUTTER FOR THE SLOT. .gmain has zero horizontal padding on a phone (the board is
     deliberately edge to edge) and the card was inheriting that, so a 12px radius sat against the
     screen edge with nothing outside it. 12px matches .glist, so a card and a row line up. */
  .gdo [data-testid="gday-alertslot"]{padding:0 12px}
  .gdo .gbang{display:none}
  .gdo .gfacts{gap:7px 11px;margin-top:7px}
  .gdo .gacts>*{width:100%}
  .gdo .gbtn,.gdo .gpri{text-align:center;padding:0 12px;min-height:38px;font-size:12.5px;
    display:flex;align-items:center;justify-content:center}
  /* .galert's AND .gacts's OWN PADDING AND GAPS ARE SET IN THE LATE BLOCK at the foot of this
     sheet, NOT here. The container query and the grid declaration for .gacts both sit below this
     block, and at equal specificity the later rule wins whatever media query it is wrapped in —
     the 9px gap written here was silently losing to a 12px one 200 lines down, and the card
     measured 258px instead of the 246 the numbers here add up to. */
  /* ── ONE 44px BAND PER STEPPER, AND THE BUTTONS ARE STILL 44px ────────────────────────────────
     IT USED TO BE A 56px SLAB. 44px buttons inside 5px of vertical padding plus a border is 56,
     and three of those stacked — chat, minimum, spots — is 168px before the card has said
     anything. Zero vertical padding puts the band AT the button height: the target is unchanged
     at 44x44 and the band is 46px including its border.
     44x44 IS NOT NEGOTIABLE. These were 22px squares once - a target you miss twice before you
     hit it, on a control that changes what a match costs a player. The band got smaller by losing
     padding, never by shrinking the target. */
  .gdo .gstep{padding:0 4px 0 11px;font-size:12.5px;gap:4px;min-height:44px}
  .gdo .gstep .gsb{width:44px;height:44px;font-size:19px;border-radius:9px}
  .gdo .gstep b{min-width:30px;font-size:16px}
  .gdo .gtrail{font-size:10.5px}
  .gdo .gseg{min-height:34px;padding:0 11px;font-size:11.5px}

  /* SECTION HEADERS STAY PUT while the list scrolls under them. */
  .gdo .gsec{position:sticky;top:0;z-index:3}
  .gdo .gfoot{font-size:11px}
}

/* THE CITY CHIPS SCROLL IN THEIR OWN CONTAINER at every width, with momentum and no visible
   scrollbar. The PAGE never scrolls sideways - that is the point of confining it here. */
.gdo .gcities .cityf{display:flex;flex-wrap:nowrap;overflow-x:auto;overflow-y:hidden;
  -webkit-overflow-scrolling:touch;scrollbar-width:none;gap:7px;padding-bottom:2px;max-width:100%}
.gdo .gcities .cityf::-webkit-scrollbar{display:none}
.gdo .gcities .gchip{flex:0 0 auto}
.gdo .gcities{flex-wrap:nowrap;min-width:0}

/* THE COMPACT GRID. It used to fire at 1023.98px of VIEWPORT, a breakpoint chosen for the name of
   a device rather than for where the columns stop fitting: at a 1024px window the page chrome left
   652px of row, the match column was handed FORTY PIXELS and every name wrapped to three lines -
   measured 87px bands against a 62px bar.

   TABLET: the grid survives, but the SPOTS COLUMN MUST STILL FIT ITS CONTENTS. At 232px it did
   not - meter 84 + numbers + delta needs about 246 - and the delta chip spilled into the manager
   cell on every row. The overlap walk caught it at 768; eleven content assertions had not. The
   match column gives up the width instead, because a truncated field name has a tooltip and a
   collided delta chip has nothing. */
/* CARD WIDTH, NOT WINDOW WIDTH — and three tiers, derived rather than named after devices.
   A card of width W gives its bands W - 48 of track room (2 card border + 16 list padding +
   2 band border + 28 band padding).

   RE-DERIVED WHEN THE REVIEWS COLUMN LANDED. Five tracks are wider than four, and the old
   boundaries were computed for four: at a 1200px window the match column fell to SIXTY-SIX pixels
   and at 1024 to FOUR, which is not a narrow column, it is a collapsed one — the name was not
   clickable and the suite timed out trying.

     wide     96 + 310 + 164 + 136 + 4x14 gap = 762   match = W - 810   >= 150 at W >= 960
     compact  76 + 258 + 156 + 118 + 4x10 gap = 648   match = W - 696   >= 150 at W >= 846

   Below 846 no five-track grid fits and the band stacks — see the card tier further down. */
@container gtable (max-width: 960px) {
  .gdo .gcolhead,.gdo .grow{grid-template-columns:76px minmax(0,1fr) 258px 156px 88px 44px;gap:10px}
  .gdo .gmeter{flex:0 0 76px}
  .gdo .gnum{font-size:11px}
  /* THE CHIP GIVES BACK ~20px HERE, and the price is what gets it. The match column is ~132px at
     1024; the cancels chip sits in an auto track and takes its max-content width first, so a
     full-size "CANCELS IN 1H 19M" left the price rendering as "$8." and, on one row, as "$".
     Shrinking the chip is the right giver: it is a duration anyone can still read at 8.5px, and
     the price is a figure that is wrong if it is cut. */
  .gdo .gm > .gtag{font-size:8.5px;padding:2px 4px;letter-spacing:.2px}
}

/* THE STAT STRIP AND THE STICKY SECTION HEADER KEEP THE OLD 1023.98 BOUNDARY. They are about how
   much horizontal room the PAGE has, not about whether the table's four tracks fit, and the two
   answers stopped being the same when the row grid's boundary moved to 1184. Folded together, a
   1024px screen lost its five-across strip to a change that was only ever about the table. */
@media (min-width: 640px) and (max-width: 1023.98px) {
  .gdo .gstrip{grid-template-columns:repeat(3,minmax(0,1fr))}
  .gdo .gsec{position:sticky;top:0;z-index:3}
}

/* ── THE CARD TIER: BELOW 846px OF CARD, A BAND STOPS BEING A ROW ─────────────────────────────
 * KEYED ON THE CARD, NOT THE WINDOW, and that is the whole reason it is a container query. A
 * 390px phone reaches this tier, but so does a 1500px desktop WITH THE MATCH PANEL OPEN: the panel
 * leaves the card 576px, and at 1280 it leaves it 356px. Under the old viewport media query those
 * desktop cases kept the four-track grid, minmax(0,1fr) did what it is asked to, and the match
 * column collapsed to ZERO WIDTH — the name and the price rendered outside a zero-wide track. No
 * viewport query can see that, which is why every panel-closed width looked fine.
 *
 * THE FOUR-TRACK GRID DOES NOT SURVIVE THIS WIDTH and must not be made to scroll sideways - a
 * horizontal scroll on a band is how you lose the delta chip and never know it. Each match becomes
 * a stacked card, and the METER KEEPS ITS NOTCH, ITS LABEL AND ITS CLAMP: it is the reason the page
 * exists and it is not the thing that gets dropped when the room runs out. It stops being 104px
 * and takes the width it is given. */
@container gtable (max-width: 846px) {
  .gdo .gcolhead{display:none}
  /* THE ROW BECOMES A CARD. Areas rather than source order, so the price can sit on line 1 with
     the kickoff while staying a single element in the DOM - two prices, one hidden per
     breakpoint, would mean two elements answering to one test id. */
  /* ── A. EACH MATCH IS A CARD ────────────────────────────────────────────────────────────────
   * A match's tint used to run to both screen edges with a 1px divider, so two adjacent at-risk
   * matches read as one block. A card with its own ground, border and radius cannot merge with the
   * one below it — and the risk signal moves to the HEADER STRIP so the whole card is not washed
   * red, which is what made adjacent ones indistinguishable.
   *
   * THE BETWEEN-CARD GAP MUST EXCEED THE LARGEST GAP INSIDE A CARD. That ratio is what makes the
   * boundary read; the absolute number is not the point. 12px out, 11px the largest within. */
  .gdo .glist{padding:4px 12px 16px;gap:12px}
  .gdo .grow{
    grid-template-columns:minmax(0,1fr);
    grid-template-areas:"k" "m" "s" "rv" "mg" "adj" "exp";
    gap:0;padding:0;align-items:stretch;position:relative;
    border:1px solid #DCE5E0;border-radius:14px;overflow:hidden;
    background:#fff;box-shadow:0 1px 2px rgba(16,40,28,.05)}
  .gdo .grow:hover{background:#fff}
  /* AN AT-RISK CARD TAKES A RED BORDER, not a red bleed. */
  .gdo .grow.risk{background:#fff;border-color:#f0cfcb;box-shadow:0 1px 2px rgba(120,20,14,.09)}
  .gdo .grow.risk:hover{background:#fff}

  /* A3. THE HEADER STRIP — kickoff, relative time and price on their own tinted band. */
  .gdo .gk{grid-area:k;display:flex;align-items:center;gap:8px;
    padding:8px 13px;background:#F7F9F8;border-bottom:1px solid #EFF3EF}
  .gdo .grow.risk .gk{background:#FBE3E0;border-bottom-color:#F3D2CE}
  .gdo .gk span{margin-top:0;font-size:11.5px}
  .gdo .grow.risk .gk span{color:#9a6560}
  /* The price rides the header strip, pushed right — still one element, positioned not duplicated. */
  .gdo .gm .gpz{position:absolute;top:9px;right:13px;font-size:12px;font-weight:700;color:#20372C}

  /* THE BODY. */
  .gdo .gm{grid-area:m;padding:11px 13px 0;grid-template-areas:"n n" "sub chip";
    grid-template-columns:minmax(0,1fr) auto;row-gap:2px}
  .gdo .gm .n{font-size:15.5px;letter-spacing:-.2px;line-height:1.25}
  .gdo .gm .n s{white-space:normal;overflow:visible;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
  .gdo .gm .sub{font-size:12px}
  .gdo .gs{grid-area:s;gap:11px;padding:11px 13px 12px;overflow:visible}

  /* THE REVIEW CELL ON A CARD. It keeps its own strip between the meter and the manager rather
     than being hidden: a phone is where an operator checks last night's ratings, and a column that
     only exists on a desktop is a fact that only exists on a desktop. Empty on a live row still
     means empty — the block renders nothing and collapses, so a live card is unchanged. */
  .gdo .grvcell{grid-area:rv}
  .gdo .grvcell:not(:empty){padding:0 13px 11px}
  .gdo .grv{display:flex;align-items:baseline;gap:7px}
  .gdo .grv .lab{margin-top:0;font-size:11px}

  /* A4. THE FOOTER STRIP — the manager on their own faintly tinted band. */
  .gdo .gmg{grid-area:mg;align-self:auto;padding:8px 13px;
    border-top:1px solid #EFF3EF;background:#FCFDFC}
  .gdo .grow.risk .gmg{background:#FEF7F6;border-top-color:#F6E0DD}

  /* A6. THE METER takes the card's width and reserves room for its label. 15px clips it. */
  .gdo .gmeter{flex:1 1 auto;min-width:0;padding-bottom:28px}
  .gdo .gnum{font-size:12px}

  /* ── ADJUST IS THE CARD'S FOOTER BAND ─────────────────────────────────────────────────────
     The card has no spare horizontal room beside the title — the name already clamps to two
     lines there — so the control takes a band of its own under the manager strip. It is the same
     44px target and the same button; only its placement differs from the desktop row, which is
     exactly what grid areas are for. It costs every card 45px on a phone, knowingly: the
     alternative is an operator who can only touch the two numbers on matches the page has
     decided to shout about. */
  .gdo .gadj{grid-area:adj;border-top:1px solid #EFF3EF;border-radius:0;min-height:44px;
    font-size:12px;background:#FCFDFC;gap:6px;letter-spacing:0}
  .gdo .gadj .gcar{display:inline}
  .gdo .grow.risk .gadj{border-top-color:#F6E0DD;background:#FEFAF9}
  .gdo .gexp{grid-area:exp;margin-top:0;padding:11px 13px 13px;border-top:1px dashed #E3EAE6}
}



/* THE MOBILE CHIP ROW is the one a phone actually shows - the desktop .row2 is hidden there. Same
   contract: it scrolls inside itself, with momentum and no visible scrollbar, so the PAGE never
   scrolls sideways. */
.gdo .mchips{display:flex;flex-wrap:nowrap;overflow-x:auto;overflow-y:hidden;
  -webkit-overflow-scrolling:touch;scrollbar-width:none;gap:7px;max-width:100%}
.gdo .mchips::-webkit-scrollbar{display:none}
.gdo .mchips>*{flex:0 0 auto}



/* THE ACTION AREA IS A 2x2 GRID. Four controls in one row measured 608px and crushed the banner
   text; as a 2x2 it is 324px and the banner holds its height down to 1280. */
/* minmax(0,auto) SO A SPANNING ITEM CANNOT WIDEN THE TRACKS. With plain auto, the direction
   sentence and the save button span both columns and their min-content is distributed across them,
   so the whole grid grew to 498px the moment a value was stepped. The tracks size to the two
   controls that actually sit in them; everything spanning wraps inside that width. */
.gdo .gacts{display:grid;grid-template-columns:minmax(0,auto) minmax(0,auto);gap:8px;
  align-items:center;justify-items:stretch;flex:0 0 auto}
.gdo .gacts .gsave,.gdo .gacts [data-testid="gday-spotstep"]{min-width:0}
/* A SPANNING ITEM STILL SIZES THE TRACKS IT SPANS. The explanatory sentence spans both columns, so
   its max-content was distributed across them and pushed the grid from 308px to 498px — measured,
   after two wrong guesses at the cause. width:0 with min-width:100% removes it from intrinsic
   sizing entirely while still laying it out across the full row. */
.gdo .gdirection{overflow-wrap:anywhere;width:0;min-width:100%}
/* THREE CONTROLS, NOT FOUR, AND THE THIRD SPANS. "Spots left now − 8 + · 5 fake" is the widest of
   the three; leaving it in a column forced BOTH columns to its width — the action area went from
   324px to 498px and the banner from 101px to 180px at 1280. Spanning it sizes the two columns by
   the narrower pair and puts it on its own row, which is where three items want to sit anyway. */
.gdo .gacts .gsave,.gdo .gacts .gdirection,.gdo .gacts [data-testid="gday-spotstep"]{grid-column:1 / -1}
/* A 1.93 MATCH has two bands on the second row: the Players see switch and the one number box (green border).
   So the spots-left band stops spanning. */
.gdo .gacts.gwaiting [data-testid="gday-spotstep"]{grid-column:auto}
.gdo .gstep.gmake{border:2px solid #1f7a4d;padding:2px 3px 2px 10px}
/* ONE NUMBER, AND A SWITCH FOR WHAT PLAYERS SEE (Figma 23745:3966). The switch is a band like the others with two
   segments at its right edge: the position players are on is filled, the other outlined, a locked one greyed. */
.gdo .gstep.gsee{min-height:30px;box-sizing:border-box;padding-right:7px}
.gdo .gsegs{display:inline-flex;gap:4px;flex:none}
.gdo .gseg{border:1px solid #1b6b42;background:#fff;color:#1b6b42;border-radius:4px;padding:3px 7px;font:inherit;
  font-size:10px;font-weight:700;line-height:1.2;white-space:nowrap;cursor:pointer}
.gdo .gseg.on{background:#1b6b42;color:#fff;cursor:default}
.gdo .gseg:disabled{opacity:.35;cursor:not-allowed}
.gdo .gseg.on:disabled{opacity:1;cursor:default}
/* No step in force yet: the whole switch takes the locked segment's look, the side players are on included. */
.gdo .gsegs.frz .gseg.on:disabled{opacity:.35;cursor:not-allowed}
/* The line under the row, and the question before a minimum that makes the match. Both span the row and wrap
   without sizing its columns (the .gdirection rule). */
.gdo .gacts .gseeline{grid-column:1 / -1;font-size:11px;font-weight:600;color:#733326;overflow-wrap:anywhere;width:0;min-width:100%}
.gdo .gacts .gconfirm{grid-column:1 / -1;display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:12px;font-weight:600;
  color:#733326;overflow-wrap:anywhere;width:0;min-width:100%}
.gdo .gacts .gconfirm>span{flex:1 1 100%}
/* THE RESULT LINE SPANS THE ROW AND WRAPS. It sat in the first column on one line, so a long line (a refusal is a
   whole sentence) widened that column and pushed the bands beside it. Same rule as .gdirection above. */
.gdo .gacts .gverdict{grid-column:1 / -1;white-space:normal;overflow-wrap:anywhere;width:0;min-width:100%;box-sizing:border-box}
/* On a phone the green band was 6px taller than its neighbours (a 2px border and 2px of padding round 44px
   buttons), so there the second pixel is drawn inside the band and every band is one height. */
@media (max-width: 639.98px) {
  .gdo .gstep.gmake{border-width:1px;box-shadow:inset 0 0 0 1px #1f7a4d;padding:0 4px 0 11px}
}
.gdo .gstep .glab{display:inline-flex;align-items:baseline;gap:3px;white-space:nowrap}
.gdo .gstep .glab b{min-width:0;font-size:13.5px}
.gdo .gstep .glab i{font-style:normal;font-size:11px;color:#66786E;font-weight:600}
.gdo .gtrail{font-style:normal;font-size:11px;color:#66786E;font-weight:600;white-space:nowrap;margin-left:2px}
.gdo .gladdernote{font-size:11px;color:#8A5A08;background:#FFF6E3;border:1px solid #F0DFB8;
  border-radius:7px;padding:4px 9px;text-align:center}
@media (max-width: 639.98px) {
  .gdo .gacts{grid-template-columns:1fr}
}


/* ── C. THE BANNER RESTACKS ON ITS OWN WIDTH, NOT THE WINDOW'S ────────────────────────────────
   With the match panel open the board narrows to roughly 900px inside a 1500px window, and the
   headline collapsed to one word per line — "The / Hattrick / (Leander) / is 6 / players / short"
   — while the action grid held its width and crushed the text block to a sliver.

   A MEDIA QUERY CANNOT SEE THIS. The trigger is the panel, not the screen: the viewport never
   changed. A CONTAINER QUERY asks the right question — how much room does this banner actually
   have — and answers it identically whether the width was taken by a small screen or by a panel.

   The alert-slot is the container; the banner queries it. Below 860px the banner becomes a column:
   text block full width first, then the countdown, then the action grid beneath. */
.gdo [data-testid="gday-alertslot"]{container-type:inline-size;container-name:gbanner}
@container gbanner (max-width: 860px) {
  .gdo .galert{flex-direction:column;align-items:stretch;gap:12px}
  .gdo .galert .gbang{display:none}
  /* THE COUNTDOWN NEEDS NO RULE HERE ANY MORE. It is a chip inside the text block at every width,
     so it restacks with the text rather than being a third column to fold away. */
  /* minmax(0,…) SO THE COLUMNS CAN SHRINK. auto auto sizes to content and, on a 390px phone,
     pushed the page into a horizontal scroll — the container query fires there too, and a track
     that cannot shrink is a track that overflows. */
  .gdo .galert .gacts{grid-template-columns:minmax(0,1fr) minmax(0,1fr);justify-items:stretch}
}
/* AND A PHONE STILL GETS ONE COLUMN. This sits after the container query on purpose: below 640px
   the viewport is the binding constraint, whatever the container says.
   EVERYTHING THAT SETS THE CARD'S HEIGHT ON A PHONE IS IN HERE, for the same reason — the two
   rules above this line would otherwise win on gap and padding. */
@media (max-width: 639.98px) {
  .gdo .galert .gacts{grid-template-columns:1fr;gap:6px;margin-top:0}
  .gdo .galert{gap:8px;padding:10px 12px}
}
/* THE TEXT BLOCK NEVER GETS CRUSHED — but only where there is room for the floor to mean anything.
   280px on a 390px screen is the whole width; the phone layout stacks instead and needs no floor. */
@container gbanner (min-width: 640px) { .gdo .gtxt{min-width:280px} }
.gdo .galert .gacts{flex:0 1 auto;min-width:0}
.gdo .gdirection{font-size:10.5px;color:#66786E;line-height:1.45}

`;

/* ── THE STAT STRIP ─────────────────────────────────────────────────────────────────────────────
 * Six tiles (Ryan, 2026-10-10): Matches, Needs attention, Paid spots, Member spots, Promo spots,
 * Real spots filled. In play and Still to come came off the strip; their GROUPS stay in the list.
 *
 * ONLY NEEDS ATTENTION FILTERS. The others are read-outs, rendered as <div>, never as a disabled
 * <button> — a control that looks live and does nothing is the one thing this estate does not ship.
 *
 * NEEDS ATTENTION IS RED ONLY WHEN IT IS NON-ZERO. A permanently red tile reading 0 trains the
 * operator to ignore the colour, which is the only thing the colour is for.
 *
 * CANCELLED MATCHES COUNT IN NO TILE (spotTiles). Promo shows coded spots only, so Paid + Member +
 * Promo is less than Real spots filled by the free and below-price spots (src/lib/gamedaySpots.ts).
 */
type StripStats = {
  soon: ApiMatch[]; live: ApiMatch[]; risk: ApiMatch[];
  fill: { pct: number | null; real: number; cap: number; fake: number };
  tiles: SpotTiles; spotsErr: string | null;
  cityCount: number; nextKick: ApiMatch | null; allCount: number;
};
/* PROMO IS CODES ONLY (Ryan, 2026-10-10): the number is spots booked with a promo code, and under it
 * one code per line, most used first — the top 4, then "+N more" with the full list on hover. Free
 * and below-price spots are in no tile now; they still count in Real spots filled, so Paid + Member
 * + Promo no longer adds up to it, by design. */
const TOP_CODES = 4;
function PromoCodes({ codes }: { codes: [string, number][] }) {
  if (codes.length === 0) return <>no codes used</>;
  const more = codes.length - TOP_CODES;
  return (
    <span className="gcodes" data-testid="gtile-codes">
      {codes.slice(0, TOP_CODES).map(([c, n]) => (
        <span className="gcode" key={c} data-testid="gtile-code"><span className="c">{c}</span><span className="n">×{n}</span></span>
      ))}
      {more > 0 && (
        <span className="gcode more" data-testid="gtile-codes-more" title={codes.map(([c, n]) => `${c} ×${n}`).join("\n")}>+{more} more</span>
      )}
    </span>
  );
}
function StatStrip({ s, active, onPick }: {
  s: StripStats & { riskSub: string }; active: StripKey | null; onPick: (k: StripKey) => void; clockOf: (m: ApiMatch) => string;
}) {
  const pct = s.fill.pct;
  const t = s.tiles;
  // A spot figure is "—" when its lookups failed or a counted match has no summary — never a short count.
  const gone = !!s.spotsErr || t.missing;
  const why = s.spotsErr ? `Spot counts did not load: ${s.spotsErr}` : t.missing ? "Spot counts are missing for a match" : undefined;
  const num = (n: number) => (gone ? "—" : String(n));
  const T: { k: string; lab: string; val: React.ReactNode; sub: React.ReactNode; can: boolean; warn?: boolean; title?: string; subTitle?: string }[] = [
    { k: "all", lab: "Matches",
      val: <>{t.matches}<span className="vu"> matches</span></>,
      sub: <><span className="md" data-testid="gtile-md">· {t.mdStandard == null ? "—" : t.mdStandard.toFixed(1)} MD standard</span>
        {t.cancelled ? <span className="cx" data-testid="gtile-cancelled">{t.cancelled} cancelled</span> : null}</>,
      can: false,
      title: "MD Standard = field spots ÷ 18, our standard match size." },
    { k: "risk", lab: "Needs attention", val: String(s.risk.length),
      sub: s.riskSub, can: true, warn: true },
    { k: "paid", lab: "Paid spots", val: num(t.paid), sub: gone ? why : "match price, incl. guests and credit", can: false },
    { k: "member", lab: "Member spots", val: num(t.member), sub: gone ? why : "MatchDay members", can: false },
    { k: "promo", lab: "Promo spots", val: num(t.codes.reduce((a, [, n]) => a + n, 0)),
      sub: gone ? why : <PromoCodes codes={t.codes} />, can: false },
    /* THE FILL IS A RATIO OF SUMS over the matches that were not cancelled — see spotTiles. "—" and
     * not "0%" when nothing has capacity, because 0% is a claim about a day that had no spots. */
    { k: "fill", lab: "Real spots filled", val: pct == null ? "—" : `${Math.round(pct)}%`,
      /* THE DENOMINATOR IS NAMED, because it does not agree with the rails and should not. A row
         says "29 real · 1 fake · 30/32" — how full is what I can sell tonight. The tile says
         "262 of 336 field spots" — how much of the pitch we are paying for did we monetise. */
      sub: pct == null ? (gone ? why : "no capacity today") : `${s.fill.real} of ${s.fill.cap} field spots · ${s.fill.fake} fake`,
      can: false },
  ];
  return (
    <div className="gstrip" data-testid="gday-strip">
      {T.map((x) => {
        const on = x.can && active === x.k;
        const cls = "gtile"
          + (x.warn ? (Number(x.val) > 0 ? " warn" : " warn zero") : "")
          + (on ? " on" : "") + (x.can ? "" : " static");
        const inner = (<>
          <div className="k">{x.lab}</div>
          <div className="v" data-testid={`gtile-v-${x.k}`}>{x.val}</div>
          {x.sub ? <div className="s" data-testid={`gtile-s-${x.k}`} title={x.subTitle}>{x.sub}</div> : null}
        </>);
        return x.can
          ? <button key={x.k} type="button" className={cls} data-testid={`gtile-${x.k}`} data-on={on ? "1" : "0"}
              aria-pressed={on} onClick={() => onPick(x.k as StripKey)}>{inner}</button>
          : <div key={x.k} className={cls} data-testid={`gtile-${x.k}`} data-static="1" title={x.title}>{inner}</div>;
      })}
    </div>
  );
}

/* ── THE MIN LABEL, CLAMPED BY ITS OWN MEASURED WIDTH ─────────────────────────────────────────
 * C2. The clamp was a hard-coded 12-88%, chosen for "min 9" and wrong for anything longer — the
 * same class of defect as the vertical clip: a magic number that happened to fit the string it was
 * written for. A wider clamp would just be a bigger magic number.
 *
 * THE RULE IS DERIVED, NOT GUESSED: the label's centre must sit at least HALF ITS OWN RENDERED
 * WIDTH from each end of the track, so its edges land exactly on the track's edges in the worst
 * case and inside it everywhere else. That needs the rendered width, which only the browser knows,
 * so it is measured in a layout effect and applied before paint.
 *
 * Before the measurement lands the label renders at its unclamped position; useLayoutEffect runs
 * before the browser paints, so there is no flash of a mispositioned label. */
function MinLabel({ pct, n }: { pct: number; n: number }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [clamped, setClamped] = useState(pct);
  useLayoutEffect(() => {
    const el = ref.current;
    const track = el?.parentElement?.querySelector(".gbar") as HTMLElement | null;
    if (!el || !track) { setClamped(pct); return; }
    const tw = track.offsetWidth;
    if (tw <= 0) { setClamped(pct); return; }
    const halfPct = (el.offsetWidth / 2 / tw) * 100;
    /* A LABEL WIDER THAN ITS TRACK cannot satisfy both bounds; centre it and let it use the full
     * width rather than pinning it to one edge. */
    const lo = Math.min(halfPct, 50), hi = Math.max(100 - halfPct, 50);
    setClamped(Math.max(lo, Math.min(hi, pct)));
  }, [pct, n]);
  return (
    <div ref={ref} className="gmnl" data-testid="gday-minlabel" data-min={n}
      data-pct={clamped.toFixed(4)} data-raw={pct.toFixed(4)}
      style={{ left: `${clamped}%` }}>min {n}</div>
  );
}

/* ── A ROW ──────────────────────────────────────────────────────────────────────────────────────
 * Four columns: kickoff 96 / match·field flex / spots 310 / manager 164. The standalone
 * vs MIN, CANCEL TIME and PRICE columns are gone — the first two are now the delta chip and the
 * "cancels in" chip, and price is a muted chip beside the name, which is where it is read.
 *
 * THE MINIMUM IS A NOTCH, NOT A MARKER. A 1px square-ended hairline spanning exactly the bar
 * height, with a 1px white edge each side via box-shadow so it stays legible over the solid fill,
 * over the hatch and over the bare track alike. No overhang and no rounded cap: a marker that
 * overhangs reads as a range, and a rounded one reads as a handle you can drag.
 *
 * THE LABEL SITS DIRECTLY BENEATH IT with no connector stub — proximity does that work, and a stub
 * at this size is three more pixels of ink saying what adjacency already says.
 */
function GRow({ m, now, selected, onOpen, onWaitlist, money, atRiskRow, expanded, onAdjust, hasPending, ctl, cut, onCutSaved, app }: {
  /** The waitlist tag was pressed: open this match's panel at its waitlist card. */
  onWaitlist: (id: number) => void;
  /** This match's row of the player list, or null: what the APP pill is drawn from. */
  app: AppRow | null;
  m: ApiMatch; now: number; selected: boolean; onOpen: (id: number) => void;
  cut: CutMark | null; onCutSaved: (id: number, mark: CutMark | null) => void;
  money: (c: number | null | undefined, city?: unknown) => string; atRiskRow: boolean;
  /* ── THE ROW'S OWN COPY OF THE CONTROLS ──────────────────────────────────────────────────────
   * `expanded` is per row and several may be open at once — see the board's `adjusting`.
   * `hasPending` is the stepped-but-unsaved mark, and it is rendered on a COLLAPSED row too:
   * folding the block away used to be indistinguishable from not having touched it. */
  expanded: boolean; onAdjust: (id: number) => void; hasPending: boolean;
  ctl: Omit<StepperProps, "m" | "now">;
}) {
  const b = dayBucket(m, now);
  const cap = capacity(m), real = realCount(m), fk = fakeCount(m);
  const min = Number(m.minPlayerCount ?? 0);
  const g = meter(m);
  const d = vsMinDelta(m);
  const t = minsUntil(m, now);
  const when = b === "live" ? "in play" : b === "done" ? "finished" : b === "cx" ? "cancelled" : `in ${fmtDur(t)}`;
  /* THE CHIP FOLLOWS showsDeadline, NOT "is it armed". A match 25 players over its minimum carried
   * a countdown before this — see the model. */
  const ac = showsDeadline(m, now) ? minsToDeadline(m, now) : null;
  const mgr = m.manager ? [m.manager.firstName, m.manager.lastName].filter(Boolean).join(" ").trim() : "";
  /* THE FULL NAME, NEVER TRUNCATED. "Moncho P..." and "Chama🔥 r..." were what the old 96px cell
   * produced. Initials are stripped of non-letters first so an emoji in a name cannot become one. */
  const initials = (mgr || "—").replace(/[^A-Za-z ]/g, "").trim().split(/\s+/).filter(Boolean)
    .map((w) => w[0]).join("").slice(0, 2).toUpperCase() || "—";
  /* THE REVIEW FIGURES. Straight off the payload — starRating/starRatingCount ride along on the
   * list rows the gameday route already fetches, so this costs no request. COUNT decides whether a
   * rating exists; starRating comes back as 0 rather than null when nothing has been left, and
   * testing the average would hide a real 0.00 behind "none yet". */
  const rvAvg = Number(m.starRating ?? 0), rvCount = Number(m.starRatingCount ?? 0);
  /* SINCE THE WHISTLE, not since kickoff. endDateUtc is a TRUE UTC instant (endDate is wall clock
   * carrying a Z it does not mean and must never be parsed). Without an end the match falls back to
   * kickoff plus an hour, which is the shape of nearly every fixture on this board. */
  const endMs = m.endDateUtc ? Date.parse(m.endDateUtc) : Number.NaN;
  const minsSinceEnd = Number.isFinite(endMs) ? (now - endMs) / 60000 : -minsUntil(m, now) - 60;
  const rv = reviewCell({ avg: rvAvg, count: rvCount, minsSinceEnd });
  // Only a match still to come has a pill: a cancelled or started match shows none.
  const pill = stillToCome(m, now) ? appPill(app) : null;
  // The waitlist tag under it, on the same rule: only where a pill is drawn, only when somebody is waiting.
  const wait = pill ? waitlistTag(app) : null;
  const clock = localClock(m);
  const [hh, ap] = [clock.replace(/\s*(AM|PM)$/i, ""), (clock.match(/(AM|PM)$/i) ?? [""])[0]];

  return (
    <div className={"grow" + (atRiskRow ? " risk" : "") + (b === "done" ? " done" : "") + (selected ? " sel" : "")
        + (expanded ? " adj" : "") + (wait ? " wl" : "")}
      data-testid="gday-row" data-id={m.id} data-city={m.field?.city?.name ?? ""} data-bucket={b}
      data-risk={atRiskRow ? "1" : "0"} data-open={expanded ? "1" : "0"} role="button" tabIndex={0}
      onClick={() => onOpen(m.id)}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(m.id); } }}>

      <div className="gk"><b>{hh}<i>{ap}</i></b><span data-testid="gday-when">{when}</span></div>

      <div className="gm">
        <div className="n">
          <s data-testid="gday-name">{m.name}</s>
          {/* THE "MORE FAKE" CHIP WAS HERE AND IS GONE. It fired when fake exceeded real, which
              on a real board is almost exactly the set of rows already styled red — and the spots
              cell two columns over says the same thing with the actual numbers
              ("3 real · 9 fake · 12/18"). A chip restating a fact stated better beside it, at the
              cost of width the field name needs. The counts themselves are untouched. */}
          {/* A DISCOUNTED PRICE (Ryan, 2026-12-31; Figma 23802:4025): the normal price crossed out, then what
              players pay. Only when the API sent a normal price for the row (matchDiscount.ts discountOn);
              every other row is the one price it has always been. */}
          {discountOn(m)
            ? <span className="gpz" data-testid="gday-price"><span className="gpz-was" data-testid="gday-price-normal">{money(m.normalPrice, m.field?.city)}</span> <b className="gpz-now" data-testid="gday-price-discounted">{money(m.registrationPrice, m.field?.city)}</b></span>
            : <span className="gpz" data-testid="gday-price">{money(m.registrationPrice, m.field?.city)}</span>}
          {/* FREE FIRST MATCH SWITCHED OFF. Only an explicit false — the field is absent on a
              backend without it, and absent is not "off". Inside .n, beside the price it qualifies,
              so it never competes with the cancels chip for the grid's one chip area. */}
          {m.firstMatchFreeEnabled === false && <span className="gtag" data-testid="gday-not-free" title="Free first match is off: new players pay full price">Not free</span>}
          {/* THE 1.93 CATEGORY TAG (Social, Beginner), in its own colour. None of the seven older
              categories has one, so this shows nothing until a match carries one of the two. */}
          {(() => { const ct = categoryTag(m.category); return ct
            ? <span className="gtag" data-testid="gday-category" style={{ background: ct.bg, color: "#fff", borderColor: ct.bg }}>{ct.label}</span>
            : null; })()}
        </div>
        {/* THE CHIP IS A DIRECT CHILD OF .gm, NOT OF .n, AND THAT IS THE WHOLE POINT.
            Inside .n it shared the title's inline flow, so a long name pushed it onto a line of its
            own — "STAR Soccer Complex Field 13" does exactly that. Out here it is placed by GRID
            AREA, which lets the two layouts put it in different places from one DOM: desktop keeps
            it on the title row (areas "n chip" / "sub sub"), mobile drops it onto the field · city
            row (areas "n n" / "sub chip") so the title gets the full card width.

            PAST THE DEADLINE IT READS "now" RATHER THAN VANISHING — a chip that disappears at the
            moment the thing becomes true is the wrong way round, and it would also break the
            chip/banner agreement, since the banner does not stop at zero either. */}
        {ac != null && <span className="gtag hot" data-testid="gday-cancels">{ac > 0 ? `cancels in ${fmtDur(ac)}` : "cancels now"}</span>}
        {/* MADE, AS THE BACKEND MARKS IT (holdState ON). No countdown is shown for one (showsDeadline, isMade):
            it is not judged on the minimum on screen. */}
        {ac == null && isMade(m) && stillToCome(m, now) && <span className="gtag made" data-testid="gday-gameon">Game on</span>}
        {cut && <span className="gtag" data-testid="gday-cutshort">Cut short · {CUT_LABEL[cut.reason]}, {cut.minutes_played} min</span>}
        <div className="sub">{m.field?.title ?? "—"} · {m.field?.city?.name ?? "—"}</div>
      </div>

      <div className="gs">
        {g ? (
          <div className="gmeter">
            <div className={"gbar" + (d < 0 ? " short" : "")}>
              <div className="r" data-testid="gday-real" style={{ width: `${g.realPct}%` }} />
              <div className="f" data-testid="gday-fake" style={{ left: `${g.realPct}%`, width: `${g.fakePct}%` }} />
              {/* NO MINIMUM, NO NOTCH — see meter(). A tick at 0% claims a threshold that is not set. */}
              {g.hasMin && <div className="mn" data-testid="gday-notch" data-pct={g.minPct.toFixed(4)} style={{ left: `${g.minPct}%` }} />}
            </div>
            {g.hasMin
              ? <MinLabel pct={g.minPct} n={min} />
              : /* C1. A MATCH WITH NO MINIMUM HAS NO NOTCH, so the label has nothing to be centred
                   on. It describes the whole bar, so it is LEFT-ALIGNED to the start of the track
                   and not clamped at all. Centre-positioning it at a 12% clamp is what sheared
                   "no min" down to "o min": ~32px of text with its centre 12.5px from the left edge
                   puts its left edge at about -3.5px. */
                <div className="gmnl gnomin" data-testid="gday-nomin">no min</div>}
          </div>
        ) : <div className="gmeter" />}
        {/* TWO LINES IN ONE CELL: the counts, and under them what players see in the app right now. The second
            line is on EVERY row at one fixed height, empty where there is no pill (cancelled, started, or the
            player list did not send the match), so every row is the same height. */}
        <div className="gnumcol">
          <div className="gnum" data-testid="gday-nums">
            <b>{real}</b> real{fk > 0 ? <> · {fk} fake</> : null} · {real + fk}/{cap ?? "—"}
          </div>
          <div className="gapp" data-testid="gday-app" data-state={pill ? (app?.hold?.state ?? "TODAYS_RULES") : "none"}>
            {pill && (
              <>
                <i className="gappl">APP</i>
                <span className={"gapill " + appPillFont.className} data-testid="gday-app-pill"
                  title="What the player app shows for this match in its lists right now, as MatchDay sends it to the app.">
                  <b>{pill.hot}</b>
                  {pill.trophy && <>{" \u00b7 "}{/* eslint-disable-next-line @next/next/no-img-element */}<img src="/gameday-trophy.svg" alt="tournament" width={12} height={11.4545} /></>}
                  {pill.rest}
                </span>
              </>
            )}
          </div>
          {/* THE WAITLIST TAG (Figma 23774:3969). Not rendered at all when nobody is waiting, so the row keeps its
              height. The hidden APP label is the spacer that puts the tag's left edge under the pill's. */}
          {wait && (
            <div className="gwait" data-testid="gday-waitlist" data-count={wait.count} data-open={wait.open ? "1" : "0"}>
              <i className="gappl" aria-hidden="true" style={{ visibility: "hidden" }}>APP</i>
              {/* A BUTTON: it opens the panel at the waitlist card. The press stops here so the row does not also
                  take it (the row's own click opens the panel at the top). */}
              <button type="button" className={"gwtag " + (wait.open ? "open " : "") + appPillFont.className} data-testid="gday-waitlist-tag"
                aria-label={`${wait.count} on the waitlist. Show who.`}
                title={wait.open
                  ? "Players on this match's waitlist while spots are open: the waitlist has not been moved in. Click to see who."
                  : "Players on this match's waitlist, as MatchDay counts it. Tournament spots are not in this number. Click to see who."}
                onClick={(e) => { e.stopPropagation(); onWaitlist(m.id); }}
                onKeyDown={(e) => e.stopPropagation()}>
                {wait.words}
              </button>
            </div>
          )}
        </div>
        <div className={"gdelta" + (d < 0 ? " bad" : b === "done" ? " mut" : "")} data-testid="gday-delta" data-d={d}>
          {d >= 0 ? "+" : "−"}{Math.abs(d)}
        </div>
      </div>

      <div className="gmg" data-testid="gday-mgr"><span className="gav">{initials}</span><span>{mgr || "none"}</span></div>

      {/* THE FIFTH CELL. It is rendered on EVERY row — a cell that only appears on finished rows
          would leave the grid with four tracks on some rows and five on others, and the columns
          would move. On a live row it is EMPTY: no dash, no placeholder, nothing to read.

          FINISHED ONLY, and finished means the "done" band (>90 min past kickoff). A cancelled
          match is not finished — it never happened, so there is nothing to have rated. */}
      <div className="grvcell" data-testid="gday-rvcell" data-state={b === "done" ? "filled" : "empty"}>
        {b === "done" && (
          <div className={"grv " + rv.tone} data-testid="gday-review" data-tone={rv.tone}
            data-avg={rvCount > 0 ? rvAvg.toFixed(2) : ""} data-count={rvCount}>
            <div className="v" data-testid="gday-review-v">
              {rv.value}{rv.hasRating && <u>★</u>}
            </div>
            <div className="lab" data-testid="gday-review-lab">{rv.label}</div>
          </div>
        )}
      </div>

      {/* THE KEBAB WAS HERE AND IS GONE. It read as the affordance for opening the editor and was
          the one element on the row that did NOT open it — the click guard excludes buttons, and
          nothing was ever wired behind it. An affordance that does nothing is worse than no
          affordance. Its 34px went to the manager column, which was clipping names.

          ADJUST IS NOT THAT. It is a real control with a real target, it says what it does, and it
          is the ONLY way to reach the two steppers on a match the page is not alarmed about.

          ── IT IS ITS OWN RECT, AND IT STOPS THE ROW'S CLICK ─────────────────────────────────────
          The row is the editor's tap target — the whole card, at every width. So Adjust carries
          stopPropagation, and the expanded block below it does too: reaching for a stepper must
          never open the panel on top of the edit you came to make. The mock puts the row's own tap
          target in an inner button and sets Adjust beside it; that shape is not available here,
          because on desktop the row IS the five-column grid and wrapping it would collapse the
          layout. Same outcome, reached the other way round — the two targets do not overlap,
          because the button sits above the row and consumes its own clicks. */}
      <button type="button" className="gadj" data-testid="gday-adjust" data-id={m.id}
        aria-expanded={expanded} aria-label={`${expanded ? "Hide" : "Show"} the minimum and spot controls for ${m.name}`}
        onClick={(e) => { e.stopPropagation(); onAdjust(m.id); }}>
        {expanded ? "Done" : "Adjust"}<i className="gcar" aria-hidden>{expanded ? "▴" : "▾"}</i>
        {/* THE UNSAVED MARK RIDES THE BUTTON, so it is visible with the block folded away. Without
            it a collapsed row with a stepped minimum looked identical to an untouched one, and the
            pending value is per match and survives scrolling, filtering and collapsing. */}
        {hasPending && <span className="gpend" data-testid="gday-row-pending">UNSAVED</span>}
      </button>

      {/* INSIDE THE ROW'S OWN BOUNDS — a child of .grow, not a sibling. An overlay or a block
          between rows would have covered the row below it and would not have moved with the card. */}
      {expanded && (
        <div className="gexp" data-testid="gday-row-controls" data-id={m.id}
          onClick={(e) => e.stopPropagation()}>
          <GdayControls m={m} now={now} {...ctl} />
          {(b === "live" || b === "done") && <CutShortControl m={m} mark={cut} onSaved={onCutSaved} />}
        </div>
      )}
    </div>
  );
}

/* ── THE ALERT BANNER ───────────────────────────────────────────────────────────────────────────
 * One per at-risk match, and rendered only when at least one exists — an empty banner slot that
 * always occupies space teaches the operator to stop looking at it.
 *
 * IT IS NOT A SENTENCE. Headline, meta line and a three-stat facts row are separate elements on
 * purpose: an operator scanning this at 10pm needs the shortfall, the kickoff and the three
 * numbers to be findable individually, and a paragraph makes all three equally hard to find.
 *
 * THE FACTS ROW IS THREE DISCRETE STATS separated by hairlines, each a bold number over a muted
 * label. Collapsing it back into "3 real, 9 minimum, 11 of 14 fake" is the thing not to do.
 */
/* ── THE LADDER, READ OFF A MATCH ROW ───────────────────────────────────────────────────────────
 * ONE COPY. This literal was written out three times — once in the board, once in the banner, and
 * it was about to be written a fourth time for the row's own controls. Five fields transcribed by
 * hand at each site is five chances to read fakeSpotLeft6h into the 12h slot, and the symptom
 * would be a rung that steps the wrong band an hour before kickoff. */
const ladderFor = (m: ApiMatch): Ladder => ({
  fakeSpotLeft36h: Number(m.fakeSpotLeft36h ?? 0), fakeSpotLeft24h: Number(m.fakeSpotLeft24h ?? 0),
  fakeSpotLeft12h: Number(m.fakeSpotLeft12h ?? 0), fakeSpotLeft6h: Number(m.fakeSpotLeft6h ?? 0),
  fakeSpotLeft3h: Number(m.fakeSpotLeft3h ?? 0),
});

/* ── WHAT THE TWO CONTROLS ARE SHOWING, DERIVED ONCE ────────────────────────────────────────────
 * The banner's headline and facts row read the same pending values the steppers do, and the row's
 * expanded block reads them too. Deriving them in each component is how the headline comes to say
 * "clears its minimum at 7" while the stepper beside it reads 8. */
type ControlState = {
  real: number; fk: number; cap: number;
  savedMin: number; shownMin: number; moved: boolean; shortNow: number;
  savedSpots: number; shownSpots: number; spotsMoved: boolean; spotsCeil: number;
};
function controlState(m: ApiMatch, now: number, pending: number | null, pendingSpots: number | null): ControlState {
  const real = realCount(m), fk = fakeCount(m), cap = capacity(m) ?? 0;
  const savedMin = Number(m.minPlayerCount ?? 0);
  const shownMin = pending ?? savedMin;
  /* THE RUNG IN FORCE — the value the one control steps, read from hours-to-kickoff. */
  const savedSpots = spotsLeftNow(ladderFor(m), minsUntil(m, now) / 60);
  const shownSpots = pendingSpots ?? savedSpots;
  return {
    real, fk, cap,
    savedMin, shownMin, moved: pending != null && pending !== savedMin,
    shortNow: Math.max(0, shownMin - real),
    savedSpots, shownSpots, spotsMoved: pendingSpots != null && pendingSpots !== savedSpots,
    spotsCeil: Math.max(0, cap - real),
  };
}

/* ── THE TWO STEPPERS, AND EVERY CALLER PASSES THE SAME THINGS ──────────────────────────────────
 * Named so the two call sites cannot drift: the banner and an expanded row hand over an identical
 * prop set, because they are asking for an identical control. */
type StepperProps = {
  m: ApiMatch; now: number; pending: number | null; pendingSpots: number | null;
  /** Spots to make now: the server's reading (undefined = not read yet, null = this API has none), the
   *  stepper's pending value, and the three handlers. */
  needed: PlayersNeeded | null | undefined; pendingNeeded: number | null;
  onNeedLoad: (id: number) => void; onStepNeeded: (id: number, d: number) => void; onSaveNeeded: (id: number) => void;
  /** The "Players see" switch: true = Spots left (show-now on), false = To play. */
  onSee: (id: number, spotsLeft: boolean) => void;
  /** A lower minimum that would make the match now, waiting for a yes; and the two answers. */
  confirmMin: { next: number; question: string } | null;
  onConfirmMin: (id: number) => void; onCancelConfirm: (id: number) => void;
  onStep: (id: number, d: number) => void;
  onStepSpots: (id: number, d: number) => void;
  onSave: (id: number) => void; onSaveSpots: (id: number) => void;
  onChat: (id: number) => void;
  saveState?: { s: "saving" | "landed" | "failed" | "unknown"; msg: string };
  canEdit: boolean; stepperReason: string | null;
};

function AlertBanner({ m, now, pending, pendingSpots, onOpen, ...ctl }: StepperProps & {
  onOpen: (id: number) => void;
}) {
  const { real, fk, cap, shownMin, moved, shortNow } = controlState(m, now, pending, pendingSpots);
  const ac = minsToDeadline(m, now);

  /* THE HEADLINE FOLLOWS THE PENDING VALUE. Stepping the minimum below the real count turns
   * "is 6 players short" into "clears its minimum at 3" — the operator sees the consequence of the
   * change before committing it, which is the whole reason the stepper is inline and not a modal. */
  const head = shortNow > 0
    ? `${m.name} is ${shortNow} player${shortNow === 1 ? "" : "s"} short`
    : `${m.name} clears its minimum at ${shownMin}`;

  const mgr = m.manager ? [m.manager.firstName, m.manager.lastName].filter(Boolean).join(" ").trim() : "";
  const stop = (e: React.MouseEvent) => e.stopPropagation();

  return (
    <div className="galert" data-testid="gday-alert" data-id={m.id} data-moved={moved ? "1" : "0"}
      role="button" tabIndex={0}
      onClick={() => onOpen(m.id)}
      onKeyDown={(e) => { if (e.key === "Enter") onOpen(m.id); }}>
      <div className="gbang" aria-hidden>!</div>
      <div className="gtxt">
        <div className="gt1" data-testid="gday-alert-head">{head}</div>
        {/* ── THE COUNTDOWN IS A CHIP ON THE META LINE ─────────────────────────────────────────
            It had a column of its own: a 22px numeral over a 9.5px caption, which on a phone
            restacked into a third full-width band. Thirty-eight pixels of a 390px screen for one
            fact, on a card that has to fit beside another one. As a chip it is on the line that was
            already there, and the numeral is still the largest thing on it.

            gday-alert-meta STAYS ON THE TEXT, not on the row — its textContent is the meta line,
            and folding the countdown into it would have changed what that id means. */}
        <div className="gmetarow">
          <span className="gmeta" data-testid="gday-alert-meta">
            {localClock(m)} kickoff · {m.field?.title ?? "—"} · {m.field?.city?.name ?? "—"} · {mgr || "no manager"}
          </span>
          {/* PAST THE DEADLINE IT SAYS SO rather than vanishing — the same rule the row's chip
              follows, and for the same reason: a countdown that disappears at the moment the thing
              becomes true is the wrong way round. */}
          <span className="gclock" data-testid="gday-countdown" onClick={stop}>
            {ac > 0 ? `${fmtDur(ac)} to auto-cancel` : "auto-cancels now"}
          </span>
        </div>
        <div className="gfacts" data-testid="gday-alert-facts">
          <span className="gf bad" data-testid="gday-fact-real"><b>{real}</b> real</span>
          <i aria-hidden />
          {/* "was 9" IS NOT HERE ANY MORE — it is in the stepper band below, beside the control
              that moved the number. It was in both places, which on a stepped card meant reading
              "9 minimum was 12" here and "12 ... was 9" two lines down. The band wins: that is
              where the operator's finger already is. */}
          <span className={"gf" + (moved ? " moved" : "")} data-testid="gday-fact-min">
            <b data-testid="gday-fact-minv">{shownMin}</b> minimum
          </span>
          <i aria-hidden />
          {/* A. THE SAME UNITS AND ORDER AS THE TABLE ROW — "3 real · 9 fake · 12/18". Two phrasings
              for one set of facts on one screen was the defect; the sentence form is gone. */}
          <span className="gf" data-testid="gday-fact-fake"><b>{fk}</b> fake</span>
          <i aria-hidden />
          <span className="gf" data-testid="gday-fact-filled"><b>{real + fk}</b>/{cap}</span>
        </div>
      </div>
      {/* THE SAME BLOCK AN EXPANDED ROW RENDERS. One component, two callers — see
          GdayControls. The banner used to own this markup outright, which is why the row
          had no steppers at all: they were not a control, they were part of a card. */}
      <GdayControls m={m} now={now} pending={pending} pendingSpots={pendingSpots} {...ctl} />
    </div>
  );
}

/* ── THE SHARED CONTROL BLOCK ───────────────────────────────────────────────────────────────────
 * ONE BLOCK, TWO CALLERS: the alert banner and any expanded row. Same markup, same test ids, same
 * bounds and same disabled rules in both, which is the only thing that stops the two from drifting
 * into different controls for the same two values.
 *
 * WHY IT EXISTS AT ALL. These two steppers were markup INSIDE the banner, so they could only be
 * reached on a match the page had decided to interrupt about. Ryan: "i want the ability to have
 * this screen on all the matches because sometimes i want to adjust these 2 things on other games
 * too." A match nobody is alarmed about is exactly when you want to seed spots on it.
 *
 * IT STOPS PROPAGATION ON ITS OWN CONTAINER. Both callers are click-to-open-the-editor surfaces,
 * and a + that also opens the editor is a + that loses the edit it just made.
 *
 * IT HOLDS NO STATE. Pending values and the save verdict live on the board, keyed by match id, so
 * the banner and the row for the SAME match show the same pending number — step it in one and the
 * other is already stepped. Local state here would have given one match two drafts.
 */
function GdayControls({ m, now, pending, pendingSpots, onStep, onStepSpots,
  onSave, onSaveSpots, onChat, saveState, canEdit, stepperReason,
  needed, pendingNeeded, onNeedLoad, onStepNeeded, onSaveNeeded, onSee, confirmMin, onConfirmMin, onCancelConfirm }: StepperProps) {
  const { real, cap, savedMin, shownMin, moved, shortNow,
          savedSpots, shownSpots, spotsMoved: spotsDraft, spotsCeil } = controlState(m, now, pending, pendingSpots);
  const stop = (e: React.MouseEvent) => e.stopPropagation();
  /* ONE NUMBER, AND A SWITCH FOR WHAT PLAYERS SEE (Ryan, 2026-12-29; Figma 23745:3966; src/lib/playersNeeded.ts).
   * The reading is asked for only on a hold-rules match. With one, the second row is the "Players see" switch and
   * ONE number box: "To play now" while the match waits and players see more to play, "Spots left now" once it
   * is made or switched to Spots left. Without one (a match on today's rules) there is no switch and the box is
   * Spots left now, as it always was. Everything about which is which is the server's answer. */
  const onRules = m.holdRules === true;
  useEffect(() => { if (onRules) onNeedLoad(m.id); }, [onRules, m.id, onNeedLoad]);
  const see = playersSee(needed);
  // No step in force yet: the switch is greyed and does nothing (playersNeeded.noStepInForce). To play now is not.
  const frozen = see?.frozen === true;
  const toPlayBox = adjustNumber(needed) === "toPlay";
  const shownNow = !!needed && needed.showNowInForce;
  const savedNeeded = needed?.neededNow ?? null;
  const shownNeeded = pendingNeeded ?? savedNeeded;
  const neededMoved = toPlayBox && pendingNeeded != null && pendingNeeded !== savedNeeded;
  const spotsMoved = !toPlayBox && spotsDraft;
  // Saved: the server's own fake count. Stepped: what the new number would put on the match.
  const makeFakes = !toPlayBox ? null : neededMoved ? fakesToMake(needed!.minPlayers, needed!.realPlayers, shownNeeded) : needed!.fakePlayers;
  const busy = saveState?.s === "saving";
  const asking = moved && confirmMin != null && confirmMin.next === shownMin ? confirmMin : null;
  const segTitle = (st: "sel" | "tap" | "locked", sel: string, tap: string) =>
    frozen ? undefined : !canEdit ? (stepperReason ?? undefined) : st === "locked" ? (see?.why ?? undefined) : st === "sel" ? sel : tap;
  return (
    /* ── THE ACTION AREA IS A 2x2 GRID ON DESKTOP, NOT A ROW ────────────────────────────────────
     * Four controls in one row measured 608px - half the banner - and crushed the text: the meta
     * line wrapped at 1500 and the banner grew to 187px at 1280. As a 2x2 it is 324px and the
     * banner holds at 101px down to 1280. On a phone it is one column of bands. */
    <div className={"gacts" + (see ? " gwaiting" : "")} data-testid="gday-acts" data-id={m.id} onClick={stop}>
      <a className="gbtn" data-testid="gday-chat" data-chat-id={String(m.id)}
        href={`/match-ops/match-chats?chatId=${encodeURIComponent(String(m.id))}`}
        onClick={(e) => { stop(e); e.preventDefault(); onChat(m.id); }}>Open match chat</a>

      <span className="gstep" data-testid="gday-stepper" title={stepperReason ?? "Below this many real players the match auto-cancels"}>
        {/* E. THE CONSEQUENCE, NOT THE FIELD NAME. "Adjust min" is ambiguous — minimum what. The
            editor's field is called MIN PLAYERS; this says what falling below it does, at a
            glance. (It used to quote a hint reading "below this, it cancels" that sat beside that
            label — the hint is gone from the editor, so the quote went with it.) */}
        <span className="glab">Cancels below</span>
        {/* THE SAVED VALUE, BESIDE THE CONTROL THAT MOVED IT. On an expanded row there is no facts
            line to carry it, and without it a stepped row shows a number with nothing to compare
            it to — 8 could be the stored minimum or a draft. */}
        {moved && <i className="gwas" data-testid="gday-step-was">was {savedMin}</i>}
        <span className="sp" />
        <button type="button" className="gsb" data-testid="gday-step-down" aria-label="Lower the minimum"
          disabled={!canEdit || shownMin <= 2}
          onClick={(e) => { stop(e); onStep(m.id, -1); }}>−</button>
        <b data-testid="gday-step-value">{shownMin}</b>
        <button type="button" className="gsb" data-testid="gday-step-up" aria-label="Raise the minimum"
          disabled={!canEdit || shownMin >= cap}
          onClick={(e) => { stop(e); onStep(m.id, 1); }}>+</button>
      </span>

      {/* ── THE SWITCH: WHAT PLAYERS SEE ───────────────────────────────────────────────────────
       * Two positions. The one players are on is filled and does nothing when tapped. On a waiting match the
       * other one is one PUT (show-now), judged on the match read back. On a made match To play is LOCKED:
       * drawn greyed, disabled, with the reason as its title, because no endpoint takes a made match back to
       * waiting yet (playersSee, canGoBackToWaiting). */}
      {see && (
        <span className="gstep gsee" data-testid="gday-see" role="group" aria-label="Players see">
          <span className="glab">Players see</span>
          <span className="sp" />
          <span className={"gsegs" + (frozen ? " frz" : "")}>
            <button type="button" className={"gseg" + (see.toPlay === "sel" ? " on" : "")} data-testid="gday-see-toplay"
              data-state={see.toPlay} aria-pressed={see.toPlay === "sel"}
              disabled={frozen || see.toPlay === "locked" || (see.toPlay === "tap" && (!canEdit || busy))}
              title={segTitle(see.toPlay, "Players see how many more players the match needs to be played.", "Go back to showing players how many more the match needs.")}
              onClick={(e) => { stop(e); if (see.toPlay === "tap") onSee(m.id, false); }}>To play</button>
            <button type="button" className={"gseg" + (see.spotsLeft === "sel" ? " on" : "")} data-testid="gday-see-spots"
              data-state={see.spotsLeft} aria-pressed={see.spotsLeft === "sel"}
              disabled={frozen || see.spotsLeft === "locked" || (see.spotsLeft === "tap" && (!canEdit || busy))}
              title={segTitle(see.spotsLeft, "Players see GAME ON and how many spots are left.", "Show players GAME ON and spots left now. The minimum and its deadline do not change.")}
              onClick={(e) => { stop(e); if (see.spotsLeft === "tap") onSee(m.id, true); }}>Spots left</button>
          </span>
        </span>
      )}

      {/* ── ONE NUMBER BOX, AND IT STEPS THE VALUE THAT PERSISTS ──────────────────────────────
       * SPOTS-SHOWN-AS-LEFT IS STORED; the fake count is derived from it and DRIFTS as real
       * players join. A stepper on a drifting number reads as a save that came undone — set
       * 5 fakes, two people sign up, and it says 3 with nothing having gone wrong. So the control
       * steps the stored number and shows the fake count as a read-out beside it.
       *
       * WHICH NUMBER follows the match (adjustNumber): To play now saves the spots to make number
       * (players-needed-now), Spots left now saves the spots left number (the ladder, then the roster). */}
      {toPlayBox ? (
        <span className="gstep gmake" data-testid="gday-makestep"
          title="How many more players the match shows as needed while it waits for its minimum, now and through to kickoff. Fewer to play means more fake players.">
          <span className="glab">To play now</span>
          {neededMoved && <i className="gwas" data-testid="gday-make-was">was {savedNeeded ?? "none"}</i>}
          <span className="sp" />
          <i className="gtrail" data-testid="gday-make-fakes">{makeFakes == null ? "" : `${makeFakes} fake`}</i>
          <button type="button" className="gsb" data-testid="gday-make-down" aria-label="Fewer to play"
            disabled={!canEdit || shownNeeded == null || shownNeeded <= NEEDED_NOW_MIN}
            onClick={(e) => { stop(e); onStepNeeded(m.id, -1); }}>−</button>
          <b data-testid="gday-make-value">{shownNeeded ?? "\u2013"}</b>
          <button type="button" className="gsb" data-testid="gday-make-up" aria-label="More to play"
            disabled={!canEdit || (shownNeeded != null && shownNeeded >= neededNowMax(needed!))}
            onClick={(e) => { stop(e); onStepNeeded(m.id, 1); }}>+</button>
        </span>
      ) : (
        <span className={"gstep" + (see ? " gmake" : "")} data-testid="gday-spotstep"
          title="How many spots the match shows as left, now and through to kickoff. Fewer spots shown means more fake spots.">
          <span className="glab">Spots left now</span>
          {spotsMoved && <i className="gwas" data-testid="gday-spots-was">was {savedSpots}</i>}
          <span className="sp" />
          {/* READ-ONLY. What the setting does to the match, not a second thing to adjust. */}
          <i className="gtrail" data-testid="gday-spots-fakes">{`${fakesFor(cap, shownSpots, real)} fake`}</i>
          <button type="button" className="gsb" data-testid="gday-spots-down" aria-label="Show fewer spots left"
            disabled={!canEdit || shownSpots <= 0}
            onClick={(e) => { stop(e); onStepSpots(m.id, -1); }}>−</button>
          <b data-testid="gday-spots-value">{shownSpots}</b>
          <button type="button" className="gsb" data-testid="gday-spots-up" aria-label="Show more spots left"
            disabled={!canEdit || shownSpots >= spotsCeil}
            onClick={(e) => { stop(e); onStepSpots(m.id, 1); }}>+</button>
        </span>
      )}
      {/* STILL WAITING, SHOWN AS MADE: the one thing staff must not forget. The clock is the auto-cancel
          deadline in the match's own city (deadlineClock), the number the stored minimum. */}
      {shownNow && (
        <span className="gseeline" data-testid="gday-see-line">{gameOnLine(deadlineClock(m), savedMin)}</span>
      )}

      {/* A LOWER MINIMUM THE REAL PLAYERS ALREADY MEET makes a waiting match at once. Asked here, in the row,
          before anything is sent; only "Save and make" sends it. */}
      {asking && (
        <span className="gconfirm" data-testid="gday-confirm-min">
          <span data-testid="gday-confirm-text">{asking.question}</span>
          <button type="button" className="gpri gsave ok" data-testid="gday-confirm-yes" disabled={busy}
            onClick={(e) => { stop(e); onConfirmMin(m.id); }}>{busy ? "Saving…" : `Save min ${shownMin} and make the match`}</button>
          <button type="button" className="gbtn" data-testid="gday-confirm-no" disabled={busy}
            onClick={(e) => { stop(e); onCancelConfirm(m.id); }}>Do not save</button>
        </span>
      )}

      {/* ONE SAVE, FOR WHICHEVER VALUE MOVED. Green only when the minimum change actually clears
          the shortfall - an adjustment is not a rescue. */}
      {(moved || spotsMoved) && !asking && (
        <button type="button" className={"gpri gsave" + (moved && shortNow === 0 ? " ok" : "")}
          data-testid={moved ? "gday-save-min" : "gday-save-spots"}
          data-clears={moved ? (shortNow === 0 ? "1" : "0") : null}
          disabled={saveState?.s === "saving"}
          title={moved
            ? (shortNow === 0
              ? `Sets the minimum to ${shownMin}, which ${real} real players already meet — this prevents the auto-cancel.`
              : `Sets the minimum to ${shownMin}. Still ${shortNow} short of ${real} real players, so the auto-cancel will still fire.`)
            : `Holds ${shownSpots} spot${shownSpots === 1 ? "" : "s"} showing as left through to kickoff.`}
          onClick={(e) => { stop(e); if (moved) onSave(m.id); else onSaveSpots(m.id); }}>
          {saveState?.s === "saving" ? "Saving…"
            : moved ? `Save min ${shownMin}`
            : `Save ${shownSpots} left`}
        </button>
      )}
      {neededMoved && !moved && !spotsMoved && (
        <button type="button" className="gpri gsave" data-testid="gday-save-make"
          disabled={saveState?.s === "saving"}
          title={`Sets to play to ${shownNeeded} now and through to kickoff. Fake players are added or dropped at once.`}
          onClick={(e) => { stop(e); onSaveNeeded(m.id); }}>
          {saveState?.s === "saving" ? "Saving…" : `Save ${shownNeeded} to play`}
        </button>
      )}
      {/* ONE SENTENCE, STATING WHAT PERSISTS. The old pair needed a paragraph explaining which
          control fed which; one control needs one line. */}
      {spotsMoved && (
        <span className="gdirection" data-testid="gday-direction">
          Holds {shownSpots} spot{shownSpots === 1 ? "" : "s"} showing as left through to kickoff.
          Fakes come off automatically as real players join.
        </span>
      )}
      {saveState && saveState.s !== "saving" && (
        <span className={"gverdict " + saveState.s} data-testid="gday-save-verdict" data-state={saveState.s}>
          {saveState.msg}
        </span>
      )}
    </div>
  );
}
