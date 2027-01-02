"use client";

// Player Lookup (Phase 18) — one player, everything we can honestly show: account,
// membership and match history, with Add-to-a-match and Remove under EDIT MATCHES.
// Built from lookup-v2.html, but deliberately NARROWER than the mockup: the STRIKES,
// PAYMENTS and ACCOUNT-HISTORY panels are NOT built. An empty Payments panel on a
// page someone opens during a payment dispute reads as "this player has no payments" —
// a false negative worse than the panel not existing. A short footer says which panels
// are absent so nobody reads absence as zero.
//
// Reads go through /api/lookup/{env}; the two WRITES reuse the existing guarded roster
// route (/api/matchday/{env}/roster/{matchId}) so there is one write path with the
// EDIT MATCHES gate, deny-lists and recordWrite already on it. canEdit here is only a
// courtesy gate — the server refuses regardless (zero-network 403 for read-only users).

import { IF_PAST_DUE_END } from "@/lib/endMembershipWords";
import { ADD_OFF_US, NOT_CHECKABLE, OTHER_ACCOUNT, PAYMENTS_NOT_CHECKABLE, accountDay, accountMoney, currencyWord, isUsAccount, stripeAccountOf } from "@/lib/cityAccount";
import FormerStaffCard from "@/components/FormerStaffCard";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { useAuth, canEditMatches, canManagePlayers, canEditCredits, canEditMemberships, canViewActivity, canAccess } from "@/lib/useAuth";
import AppActivityCard, { type ActivitySummary } from "./AppActivityCard";
import MatchSidePanel, { MATCH_SIDE_PANEL_CSS, type PanelTab } from "./MatchSidePanel";
import type { PlayerPushes } from "@/lib/playerPushes";
import { canGetView } from "@/lib/playerPushes";
import { paidLabel, isUnfinished } from "@/lib/lookupPaid";
import type { LastCredit } from "@/lib/lookupEnrich";
import { useCrmConversationOptional } from "@/lib/crmConversation";
import PlayerPushesCard from "./pushes/PlayerPushesCard";
import { MembershipHistoryFull, useMembershipHistory, useBuiltHistory } from "./MembershipHistoryView";
import { neverMemberLine, type LiveMembership } from "@/lib/membershipHistory";
import { memKind, actionsFor, isComp, centsFromDollars, dollarsFromCents, addPathFor, COMP_ADD_ENABLED, COMP_DISABLED_REASON, type MemFacts, type AddKind } from "@/lib/membershipAdminModel";
import PlayerFinder from "./PlayerFinder";
import MatchManagersPanel from "./MatchManagersPanel";
import MatchManagerRosterCard from "./MatchManagerRosterCard";
import { validateAdjustment, MAX_ADJUSTMENT_CENTS, REASON_REQUIRED } from "@/lib/creditsModel";
import { MATCH_STATE_LABEL, atPitchClock, attachCharges, hoursBeforeKickoff, isCancelled, type HistoryRow as MatchHistoryRow } from "@/lib/matchHistory";
import { useDockSubject } from "@/lib/useDockSubject";
import { FULL_EDITOR_ENV } from "@/lib/matchEnv";
import { gateStrikeRemove, STRIKE_BACKEND_FIX_LIVE, STRIKE_REMOVE_OFF_REASON } from "@/lib/membersPageModel";
import { envBadge } from "@/lib/matchEnvBadge";
import {
  detectKind, SEARCH_HINT, money, openSpots as openSpotsOf, suggestSpot, STRIKE_LIMIT, strikeReasonLabel, isKnownStrikeReason,
  SEARCH_PAGE_SIZE, resultHeader, pageCount,
  strikeControl, removalEffect,
  type SpotTeam, type SearchKind,
} from "@/lib/playerLookupModel";

const ENV = FULL_EDITOR_ENV;

// Per-screen dock snippets (Phase 19 Step 3b) — the lines worth saying while you have a player's
// account open. Static to this screen; clicking one inserts into the docked chat's draft.
const LOOKUP_SNIPPETS = [
  "Can you confirm the email on your account?",
  "I'm looking at your account now — one moment.",
  "Which city are you playing in?",
];

async function authFetch(path: string, init?: RequestInit): Promise<Response> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  return fetch(path, { ...init, headers: { ...(init?.headers ?? {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" }, cache: "no-store" });
}

// ---- types (mirror the lookup route) ----
type SearchRow = { id: number; name: string; email: string | null; phone: string | null; city: string | null; status: "expelled" | "suspended" | "ok"; hasMembership: boolean };
/* ONE TYPE, NOT A HAND-COPY OF ONE. This was a structural duplicate of HistoryRow that had to be
 * kept in step by hand, and it stopped being in step the moment HistoryRow gained a field. */
type MatchRow = MatchHistoryRow;
/* "unfinished" (Ryan, 2026-12-09): a WAITING checkout that never settled. Shown only under All, never
 * counted as played or upcoming. It has no chip of its own. */
type MatchBucket = "all" | "upcoming" | "played" | "noshow" | "cancelled" | "unfinished";
// Single source of truth for the header facts AND the filter chips, so they can never
// disagree. state partitions into upcoming/played/cancelled; no-show is carved out of
// played (a no-show is not "played"), keeping the four buckets summing to the total.
/* BOTH CANCELLATIONS SHARE ONE BUCKET, and the ROW says which. The filter chips and their counts
 * are unchanged by the split — a fifth chip would move numbers the last brief says must not move —
 * while the row itself now distinguishes "he cancelled" from "we cancelled", which is the
 * distinction an operator needs during a billing question. */
/* ── THE CANCELLATION SENTENCE ────────────────────────────────────────────────────────────────
 * "They cancelled 25.8h before kickoff · Sep 11, 5:12 PM".
 *
 * THE HOURS NEED NO TIMEZONE — two instants subtracted. THE CLOCK IS THE PITCH'S, recovered from
 * the offset already in the match's own two date fields, because printing canceled_at raw puts a
 * Central cancellation five hours out.
 *
 * A CANCEL AFTER KICKOFF reads "after kickoff", never a negative number. A cancel with no
 * timestamp says the time is not recorded: never a zero, never an NaN, never a guess.
 *
 * IT SAYS NOTHING ABOUT WHO WENT FIRST. mdapi_matches carries no cancellation timestamp anywhere
 * in this codebase, only is_cancelled, so we know when HE cancelled and not when WE did. Inferring
 * an order from updated_at or a sync time would be inventing the one fact the operator is actually
 * asking about. */
function cancelLine(m: MatchRow): React.ReactNode {
  const h = hoursBeforeKickoff(m.startDateUtc, m.playerCancelledAt);
  if (h == null) {
    return <>They cancelled <b>time not recorded in the mirror</b></>;
  }
  const when = atPitchClock(m.startDate, m.startDateUtc, m.playerCancelledAt);
  const mag = Math.abs(h).toFixed(1).replace(/\.0$/, "");
  return (
    <>
      They cancelled <b>{mag}h {h < 0 ? "after" : "before"} kickoff</b>
      {when ? <> · {fmtWhen(when)}</> : null}
      {/* THE API'S OWN JUDGMENT, NOT THIS SCREEN'S. Whether a cancellation is "late" is the enum's
          call; the hours are simply reported. */}
      {m.userStatus === "CANCEL_W_IN_SOME_HOURS" ? <> · <b>API flags this as a late cancel</b></> : null}
    </>
  );
}

function bucketOf(m: MatchRow): Exclude<MatchBucket, "all"> {
  if (isUnfinished(m)) return "unfinished";
  if (isCancelled(m.state)) return "cancelled";
  if (m.state === "upcoming") return "upcoming";
  return m.userStatus === "NO_SHOW" ? "noshow" : "played";
}
function matchCounts(ms: MatchRow[]) {
  const c = { all: ms.length, upcoming: 0, played: 0, noshow: 0, cancelled: 0, unfinished: 0 };
  for (const m of ms) c[bucketOf(m)]++;
  return c;
}
type Membership = {
  status: string;
  /** The NUMERIC userSubscriptions.id — the path parameter every admin write is keyed on. */
  id: number | null;
  /** Unnormalised, so ADDED_FROM_ADMIN (a comp) is distinguishable from ACTIVE (a subscription). */
  statusRaw: string | null;
  number: string | null;
  /** Present only when a real Stripe subscription exists. A comp has none, by construction. */
  stripeSubscriptionId: string | null;
  since: string | null; renews: string | null; canceledAt: string | null;
  price: number | null; city: string | null;
  /** lib/cityAccount: which Stripe account bills it. oneMonth = bought a month at a time, no renewal. */
  account?: number; oneMonth?: boolean;
} | null;
// id = the strike-log id the DELETE addresses. userMatchId = what the API wants as `matchId` in the
// body: the user-match row id, not the match id, despite the key. Both are nullable because a log
// that arrives without them cannot be named to the API, and the control says so rather than guessing.
type StrikeLog = { id: number | null; userMatchId: number | null; penaltyPoint: number; active: boolean; reason: string | null; matchName: string | null; when: string | null; issued: string | null; canceledAt: string | null; hoursBefore: number | null };
type Strikes = { activeCount: number; limit: number; isSuspended: boolean; suspendedTo: string | null; expiredAt: string | null; firstStrikeAt: string | null; logs: StrikeLog[] };
type HistoryRow = { action: "suspend" | "expel"; reason: string | null; when: string | null; until: string | null; by: string | null };
type SearchMeta = { total: number; totalKnown: boolean; page: number; pageSize: number; via: string; dropped: number };

type Profile = {
  player: {
    id: number; name: string; email: string | null; phone: string | null; phoneVerified: boolean; city: string | null;
    level: number | null; registered: string | null; goals: number; cityManager: boolean; credits: number;
    status: "expelled" | "suspended" | "ok"; banReason: string | null; bannedAt: string | null; banExpiredAt: string | null;
    matchesPlayed: number; upcoming: number;
    account?: number;
  };
  membership: Membership;
  matches: MatchRow[];
  strikes: Strikes;
  accountHistory: HistoryRow[];
  /** Player Lookup 2.0 (src/lib/lookupEnrich.ts). */
  chatThreadId?: string | null;
  lastCredit?: LastCredit | null;
  enrichNotes?: string[];
};

/* THE FIELDS CHOOSER IS GONE (Ryan, 2026-12-09). The 2.0 header carries a fixed fact line; goals
 * scored and the MatchDay city-manager flag moved into Staff & roles. */
const RECENT_LS = "pl-recent-v1";

// MatchDay stores wall-clock times labelled "Z" (startDate, activationDate, etc. are
// the local clock, not a true instant). Format in UTC so the printed date/time is the
// clock the API meant — and so a date-only midnight value never renders a day early in
// a negative-offset timezone.
/** An amount in the currency of the Stripe account it belongs to (lib/cityAccount). US amounts print as they always have. */
const cash = (cents: number | null | undefined, account: number | undefined) => (isUsAccount(account) ? money(cents) : accountMoney(cents, account));
const fmtDate = (iso: string | null) => {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "—";
  return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
};
/* THE ONE VALUE ON THIS PAGE THAT IS A TRUE INSTANT, AND MUST NOT BE PRINTED IN UTC.
 *
 * fmtDate above is right for MatchDay's wall-clock-labelled-Z fields. `canceledAt` is not one of
 * them: it is the moment a person pressed cancel, written by the ORM (userSubscriptions rows carry
 * it to the millisecond, and on one row it is byte-identical to `updatedAt`). It is TRUE UTC, the
 * same model as promo startDateUtc — so it displays in America/Chicago, DST-aware.
 *
 * MEASURED, because the difference is not cosmetic: of 1,000 mdapi_subscriptions rows carrying a
 * cancellation date, 351 (35.1%) print a DIFFERENT DAY in UTC than in Central. One of them reads
 * "Sep 1" in UTC and "Aug 31" in Central — opposite sides of the billing month, on a card whose
 * whole job is to settle a billing argument. */
const fmtDateCT = (iso: string | null) => {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "—";
  return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Chicago" });
};
const fmtDayCT = (iso: string | null) => {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "—";
  return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Chicago" });
};
/* THE PERIOD END IS NOT A MOMENT SOMEBODY ACTED, IT IS A BILLING BOUNDARY, and it must print the
 * same day everywhere on this card. currentPeriodEnd comes back as …T04:59:59Z — the last second of
 * the month in Central — so Central renders it as the 30th and UTC as the 1st. The first attempt
 * used Central for the badge and UTC for the ENDS field and the card said "CANCELLED, RUNS TO
 * SEP 30" directly above "ENDS Oct 1, 2026". The badge and the fields contradicting each other is
 * the exact defect this whole change exists to remove. One formatter, the boundary the API and
 * Stripe both name. */
const fmtDayUTC = (iso: string | null) => {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "—";
  return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
};
const fmtWhen = (iso: string | null) => {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "—";
  return new Date(t).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC" });
};
const todayYmd = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

function statusTags(r: { status: string; hasMembership?: boolean }): [string, string][] {
  const t: [string, string][] = [];
  if (r.status === "expelled") t.push(["expel", "EXPELLED"]);
  else if (r.status === "suspended") t.push(["susp", "SUSPENDED"]);
  if (r.hasMembership) t.push(["member", "MEMBER"]);
  return t;
}

export default function PlayerLookup() {
  const router = useRouter();
  const { appUser } = useAuth();
  const canEdit = canEditMatches(appUser);   // EDIT MATCHES — add/remove; server holds regardless
  const canManage = canManagePlayers(appUser); // MANAGE PLAYERS — suspend/expel/lift; independent
  // EDIT CREDITS — the only grant here that moves MONEY, and the only one not tied to Match Ops.
  // Courtesy only: the route re-reads the flag from the database on every request.
  const canCredit = canEditCredits(appUser);
  // EDIT MEMBERSHIPS (0195) — independent of every other grant and NOT implied by Match Ops.
  // Courtesy gate only; all three routes re-check against a fresh database read.
  const canMember = canEditMemberships(appUser);
  // VIEW ACTIVITY (0257) — read only; the card is not rendered without it. The route re-checks.
  const canActivity = canViewActivity(appUser);
  // PLAYER CHATS (Message). The same page right the Player Chats screen is drawn under.
  const canChats = canAccess(appUser, "chats");
  const crm = useCrmConversationOptional();
  // &activity=open (Player Chats' "See all") opens the card expanded for THAT player only.
  const [activityOpenFor, setActivityOpenFor] = useState<number | null>(null);
  const badge = envBadge(ENV);

  const [q, setQ] = useState("");
  const [kind, setKind] = useState<SearchKind>("empty");
  const [results, setResults] = useState<SearchRow[] | null>(null);
  const [searching, setSearching] = useState(false);
  /* WHAT THE HEADER IS ALLOWED TO SAY. `total` is the server's, not results.length; `totalKnown`
   * is false when nobody can produce a real total (a confined account's page is filtered after the
   * API counts, so the API's count is not theirs) and the header then says so rather than printing
   * a number that is not one. */
  const [meta, setMeta] = useState<SearchMeta | null>(null);
  const [searchErr, setSearchErr] = useState<string | null>(null);

  const [profile, setProfile] = useState<Profile | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(false);
  const [profileErr, setProfileErr] = useState<string | null>(null);

  const [recent, setRecent] = useState<{ id: number; name: string }[]>([]);
  const [modal, setModal] = useState<{ type: "add" } | { type: "remove"; m: MatchRow } | { type: "suspend" | "expel" | "lift" } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const seq = useRef(0);

  useEffect(() => { try { setRecent(JSON.parse(localStorage.getItem(RECENT_LS) || "[]")); } catch { /* none */ } }, []);
  const showToast = useCallback((s: string) => { setToast(s); window.setTimeout(() => setToast(null), 3200); }, []);


  const runSearch = useCallback(async (raw: string, page = 1) => {
    const d = detectKind(raw);
    setKind(d.kind);
    if (d.kind === "empty") { setResults(null); setSearchErr(null); setMeta(null); return; }
    const my = ++seq.current;
    setSearching(true); setSearchErr(null);
    try {
      const res = await authFetch(`/api/lookup/${ENV}?q=${encodeURIComponent(raw.trim())}&page=${page}`);
      const j = await res.json();
      if (my !== seq.current) return; // a newer keystroke won
      if (!res.ok) { setSearchErr(j?.error || `Search failed (${res.status})`); setResults([]); setMeta(null); return; }
      setResults((j.results ?? []) as SearchRow[]);
      /* THE HEADER'S NUMBER COMES FROM THE SERVER, NEVER FROM results.length. It used to be
       * `${results.length} matches` over a page of 15 — which said "15 matches" for terms with 18,
       * 69, 299 and 396 real hits. `totalKnown` is what lets the header say nothing rather than
       * print a number it does not have. */
      setMeta({
        total: Number(j.total ?? 0), totalKnown: j.totalKnown === true,
        page: Number(j.page ?? page), pageSize: Number(j.pageSize ?? SEARCH_PAGE_SIZE),
        via: j.via ?? "api", dropped: Number(j.dropped ?? 0),
      });
    } catch (e) { if (my === seq.current) { setSearchErr(e instanceof Error ? e.message : String(e)); setResults([]); setMeta(null); } }
    finally { if (my === seq.current) setSearching(false); }
  }, []);

  // debounce keystrokes. A NEW TERM ALWAYS RESTARTS AT PAGE 1 — staying on page 3 of the previous
  // search would show an empty list for a term that has plenty of matches.
  useEffect(() => {
    if (profile) return; // typing is handled in onChange (which closes the profile)
    const t = window.setTimeout(() => runSearch(q, 1), 180);
    return () => window.clearTimeout(t);
  }, [q, profile, runSearch]);

  const openProfile = useCallback(async (id: number, name?: string) => {
    setLoadingProfile(true); setProfileErr(null); setProfile(null);
    try {
      const res = await authFetch(`/api/lookup/${ENV}?id=${id}`);
      const j = await res.json();
      if (!res.ok) { setProfileErr(j?.error || `Load failed (${res.status})`); return; }
      setProfile(j as Profile);
      const rec = [{ id, name: (j as Profile).player.name || name || `ID ${id}` }, ...recent.filter((r) => r.id !== id)].slice(0, 6);
      setRecent(rec); try { localStorage.setItem(RECENT_LS, JSON.stringify(rec)); } catch { /* ignore */ }
      window.scrollTo(0, 0);
    } catch (e) { setProfileErr(e instanceof Error ? e.message : String(e)); }
    finally { setLoadingProfile(false); }
  }, [recent]);

  const reloadProfile = useCallback(() => { if (profile) openProfile(profile.player.id); }, [profile, openProfile]);

  /* ?id=<n> OPENS THAT PLAYER DIRECTLY. Until now the only way into a profile was a click on this
   * page, which is why the docked chat had no way to hand a player over: an operator read the phone
   * number off the dock header and typed it into the search box on the page they were already on.
   *
   * Read off window.location rather than useSearchParams — this component is not wrapped in a
   * Suspense boundary and useSearchParams would opt the whole route into client-side rendering.
   * Runs once on mount: a second ?id= arriving later is a fresh navigation, which remounts. */
  const bootRef = useRef(false);
  useEffect(() => {
    if (bootRef.current) return;
    bootRef.current = true;
    const sp = new URLSearchParams(window.location.search);
    const raw = sp.get("id");
    const id = raw ? Number(raw) : NaN;
    if (Number.isInteger(id) && id > 0) {
      if (sp.get("activity") === "open") setActivityOpenFor(id);
      void openProfile(id);
    }
    // openProfile is recreated whenever `recent` changes; the guard above keeps this to one run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Phase 19 Step 3a/3b — tell the docked player-chat which player THIS screen is about (Banner B)
  // and the canned lines worth saying while looking a player up (snippets). Inert when nothing docked.
  useDockSubject(profile?.player.id ?? null, profile?.player.name ?? null, LOOKUP_SNIPPETS);

  const backToSearch = () => { setProfile(null); setProfileErr(null); };

  return (
    <div className="pl">
      <style>{CSS}</style>

      <div className="head">
        <div className="headtop">
          <div>
            <h1 className="h1">Player Lookup</h1>
          </div>
          <span className={`livetag ${badge.tone}`}><span className="livedot" />{ENV === "production" ? "PRODUCTION" : "STAGING"} · {canEdit || canManage ? "LIVE EDITS" : "READ ONLY"}</span>
        </div>

        <div className="searchrow">
          <span className="sbox">
            <span className="sicon" aria-hidden>⌕</span>
            <input
              id="pl-q" type="search" autoComplete="off" aria-label="Search players"
              placeholder="Phone, email, name or player ID"
              value={q}
              onChange={(e) => { setQ(e.target.value); if (profile) setProfile(null); }}
              onKeyDown={(e) => { if (e.key === "Enter" && results && results.length === 1) openProfile(results[0].id); }}
            />
          </span>
        </div>
        {/* NO ELEMENT WHEN THERE IS NOTHING TO SAY. SEARCH_HINT.empty is now "" — an always-
            rendered <p> would leave its padding behind as a gap under the search box. */}
        {SEARCH_HINT[kind] ? <p className="hint" id="pl-hint">{SEARCH_HINT[kind]}</p> : null}
      </div>

      {/* ---------- SEARCH VIEW ---------- */}
      {!profile && !loadingProfile && (
        <div className="panel">
          <div className="ptitle">
            <h3>{kind === "empty" ? "RECENT LOOKUPS" : "RESULTS"}</h3>
            {/* IT USED TO READ `${results.length} matches` OVER A PAGE OF 15, so it said "15
                matches" for terms with 18, 69, 299 and 396 real hits — a false statement, not a
                rounding. The number is the SERVER's total now, and when nobody has a real total
                the header says that instead of printing one. */}
            <span className="note" data-testid="res-count">
              {searching ? "searching…" : kind === "empty" ? "" : results && meta
                ? resultHeader(results.length, meta.totalKnown ? { known: true, total: meta.total } : { known: false }, meta.page, meta.pageSize)
                : ""}
            </span>
          </div>
          <div className="reslist">
            {searchErr && <p className="empty" data-testid="search-err"><b>Search failed</b>{searchErr}</p>}
            {!searchErr && kind === "empty" && (
              recent.length
                ? recent.map((r) => (
                  <button key={r.id} className="res recent" data-pid={r.id} onClick={() => openProfile(r.id, r.name)}>
                    <span className="c-name"><span className="rn">{r.name}</span><span className="rid">ID {r.id}</span></span>
                    <span className="c-email"><span className="rt muted">reopen</span></span>
                  </button>
                ))
                : <p className="empty"><b>Search for a player</b>Type a phone, email, name or ID above.</p>
            )}
            {!searchErr && kind !== "empty" && results && results.length === 0 && !searching && (
              <p className="empty" data-testid="no-results"><b>No player found</b>Nothing matches that {kind}. Phone numbers match on digits only — try without the country code.</p>
            )}
            {!searchErr && kind !== "empty" && results && results.map((r) => (
              <button key={r.id} className="res" data-pid={r.id} onClick={() => openProfile(r.id, r.name)}>
                <span className="c-name"><span className="rn">{r.name}</span><span className="rid">ID {r.id}</span></span>
                <span className="c-email"><span className="rt">{r.email ?? "—"}</span></span>
                <span className="c-phone"><span className="rt mono">{r.phone ?? "—"}</span></span>
                <span className="c-city"><span className="rt">{r.city ?? "—"}</span></span>
                <span className="rtags">{statusTags(r).map(([c, l]) => <span key={l} className={`tag ${c}`}>{l}</span>)}</span>
              </button>
            ))}

            {/* THERE IS A WAY TO REACH THE REST. The old page-1-of-15 had none, and because the
                results are ordered by first name it always dropped the END of the alphabet —
                searching "anderson" lost three Wandersons with nothing on screen to say so. */}
            {!searchErr && meta && meta.totalKnown && results && results.length > 0 && pageCount(meta.total, meta.pageSize) > 1 && (
              <div className="pager" data-testid="res-pager">
                <button type="button" className="pgb" data-testid="res-prev" disabled={meta.page <= 1 || searching}
                  onClick={() => runSearch(q, meta.page - 1)}>‹ Previous</button>
                <span className="pgn">Page <b>{meta.page}</b> of <b>{pageCount(meta.total, meta.pageSize)}</b></span>
                <button type="button" className="pgb" data-testid="res-next"
                  disabled={meta.page >= pageCount(meta.total, meta.pageSize) || searching}
                  onClick={() => runSearch(q, meta.page + 1)}>Next ›</button>
              </div>
            )}

            {/* THE STALENESS WINDOW, SAID OUT LOUD — and only on the path that has one. A NAME is
                found through our mirror because the API has no name parameter, so a player who
                registered since the last sync is not findable by name yet. Every row shown is still
                fetched LIVE from the API by id, so nothing on screen is stale — only the finding
                is. Email, phone and ID go straight to the API and have no such window. */}
            {!searchErr && meta?.via === "mirror" && results && (
              <p className="mirrornote" data-testid="res-mirror-note">
                Names are matched against our player mirror, because the MatchDay API has no name
                search — every row here is then read live from the API. The mirror refreshes twice a
                day, so <b>someone who registered in the last few hours may not be findable by name
                yet</b>. Their phone, email or ID will still find them.
                {meta.dropped > 0 && <> {meta.dropped} candidate{meta.dropped === 1 ? "" : "s"} on this page no longer exist{meta.dropped === 1 ? "s" : ""} in the API and {meta.dropped === 1 ? "was" : "were"} dropped.</>}
              </p>
            )}
          </div>
        </div>
      )}

      {/* ---------- PLAYER FINDER ----------
          Below the search, never instead of it. The search answers "find this person"; this answers
          "who joined, who never played, who can we approach" — set parameters, get the players.
          IT REPLACED the registered-players table rather than sitting above it: with nothing set it
          IS that table, and two lists over the same 30,245 people is two places to be wrong. */}
      {!profile && !loadingProfile && (
        <PlayerFinder onOpen={(id) => openProfile(id)} />
      )}

      {/* ---------- MATCH MANAGERS ----------
          UNDER the finder, collapsed by default, and it fetches nothing until it is opened. Same
          page because it is the same question asked twice: the finder answers "who plays here",
          this answers "who runs it". NOT the same population as Clubhouse's city-manager
          permission — the section says so on screen, because two unrelated things sharing one noun
          is how the next permissions bug gets written. */}
      {!profile && !loadingProfile && <MatchManagersPanel />}

      {/* ---------- PROFILE VIEW ---------- */}
      {loadingProfile && <div className="panel"><p className="empty">Loading player…</p></div>}
      {profileErr && !loadingProfile && <div className="panel"><p className="empty" data-testid="profile-err"><b>Could not load player</b>{profileErr}</p></div>}

      {profile && !loadingProfile && (
        <div id="profileview">
          <button className="back" data-testid="lookup-back" onClick={backToSearch}>‹ Back to search</button>
          {/* THE ADD LIVES HERE, ON THE PLAYER THE SEARCH FOUND. That is the whole design: the
              search at the top of this page takes phone, email, name OR ID, so it can reach the 14
              match managers on an Apple relay address — which Retool's email-only add modal cannot.
              Putting the action on their card means there is no second search box to rebuild. */}
          <ProfileView p={profile} canEdit={canEdit} canManage={canManage} canCredit={canCredit} canMember={canMember}
            canActivity={canActivity} canChats={canChats} activityStartOpen={activityOpenFor === profile.player.id}
            onReload={reloadProfile} showToast={showToast}
            onMessage={(threadId) => {
              /* THE PROVIDER IS MOUNTED IN THE MATCH OPS LAYOUT and reads ?threadId only once, at its
               * own mount, so the selection is set on it first and the URL carries it for a refresh. */
              crm?.selectThread(threadId);
              router.push(`/match-ops/player-chats?threadId=${encodeURIComponent(threadId)}`);
            }}
            onAdd={() => setModal({ type: "add" })}
            onRemove={(m) => setModal({ type: "remove", m })}
            onSuspend={() => setModal({ type: "suspend" })}
            onExpel={() => setModal({ type: "expel" })}
            onLift={() => setModal({ type: "lift" })}
          />
        </div>
      )}

      {modal?.type === "add" && profile && (
        <AddMatchModal p={profile} canEdit={canEdit} onClose={() => setModal(null)}
          onDone={(msg) => { setModal(null); showToast(msg); reloadProfile(); }} />
      )}
      {modal?.type === "remove" && profile && (
        <RemoveModal p={profile} m={modal.m} canEdit={canEdit} onClose={() => setModal(null)}
          onDone={(msg) => { setModal(null); showToast(msg); reloadProfile(); }} />
      )}
      {(modal?.type === "suspend" || modal?.type === "expel" || modal?.type === "lift") && profile && (
        <BanModal p={profile} kind={modal.type} canManage={canManage} onClose={() => setModal(null)}
          onDone={(msg) => { setModal(null); showToast(msg); reloadProfile(); }} />
      )}

      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  );
}

// ---------- profile ----------
function Fact({ k, v, big }: { k: string; v: React.ReactNode; big?: boolean }) {
  return <span className="f"><span className="k">{k}</span><span className={`v${big ? " big" : ""}`}>{v}</span></span>;
}

/* ── PLAYER LOOKUP 2.0 (Figma 9TgSk4sYqq4nNoTH73wRRs, frame 22546:45; Ryan, 2026-12-09) ─────────────
 * LAYOUT ONLY. Every write, every permission check and every guard below is the one that was here;
 * they moved, nothing about them changed. What is new is read-only: field and manager per match, the
 * promo code's name, the chat thread and the last Clubhouse credit change (src/lib/lookupEnrich.ts),
 * and the "Checkout not finished" rule for WAITING bookings (src/lib/lookupPaid.ts).
 *
 *   header card   name, chips, fact line, Message / Give credit / Add to a match / •••, the stat strip,
 *                 one yellow line only when something needs attention
 *   main          Match history + Payments (left); Credits, Membership, Strikes, Pushes (right, 360px,
 *                 stacking under the left column below 900px)
 *   more          App activity, Account history, Staff & roles: collapsed rows, each with a summary.
 *                 Their bodies stay MOUNTED while collapsed so the summaries can be read. */
function ProfileView({ p, canEdit, canManage, canCredit, canMember, canActivity, canChats, activityStartOpen, onAdd, onRemove, onSuspend, onExpel, onLift, onReload, onMessage, showToast }: {
  p: Profile; canEdit: boolean; canManage: boolean; canCredit: boolean; canMember: boolean;
  canActivity: boolean; canChats: boolean; activityStartOpen: boolean;
  onAdd: () => void; onRemove: (m: MatchRow) => void;
  onSuspend: () => void; onExpel: () => void; onLift: () => void;
  /* Re-read the whole profile. The strike total is the SERVER's point sum and a removal must not
   * be applied client-side, so the panel asks for a refetch instead of decrementing anything. */
  onReload: () => void;
  onMessage: (threadId: string) => void;
  showToast: (s: string) => void;
}) {
  const pl = p.player;
  /* THE CHARGES ARE FETCHED HERE, NOT INSIDE PaymentsPanel, so the money can go on the MATCH rows
   * as well as in the payments list. It is still ONE live Stripe read per profile view, still on
   * its own request so an outage costs the charges and not the page — only the owner moved.
   *
   * `undefined` while it is in flight or unavailable means "not looked for", which a row renders as
   * nothing. `null` would mean "looked and found none". */
  const payments = usePayments(p.player.id, p.player.email, p.player.account);
  const matches = useMemo(
    () => attachCharges(p.matches, payments.phase === "ok" ? (payments.data?.rows ?? []) : null),
    [p.matches, payments],
  );
  const counts = useMemo(() => matchCounts(matches), [matches]);
  // The live balance, in CENTS, once an adjustment has landed — so the headline figure and the
  // panel below it can never disagree about what this player has.
  const [liveCredits, setLiveCredits] = useState<number | null>(null);
  const [lastCredit, setLastCredit] = useState<LastCredit | null>(p.lastCredit ?? null);
  const [creditOpen, setCreditOpen] = useState(false);
  const creditRef = useRef<HTMLElement | null>(null);
  const [pushes, setPushes] = useState<PlayerPushes | null>(null);
  const [activity, setActivity] = useState<ActivitySummary | null>(null);
  const [formerSum, setFormerSum] = useState<string | null>(null);
  const [mgrSum, setMgrSum] = useState<string | null>(null);
  const [open, setOpen] = useState({ activity: activityStartOpen, account: false, staff: false });
  const [menu, setMenu] = useState(false);
  const [panelMatch, setPanelMatch] = useState<number | null>(null);
  const [panelTab, setPanelTab] = useState<PanelTab>("details");

  /* THE MEMBERSHIP HISTORY IS READ HERE, not inside the card, because the chip and the stat strip
   * say the same thing the card does and must not read it twice or disagree. The card's writes
   * re-read it through bumpMem, exactly as before. */
  const [memKey, setMemKey] = useState(0);
  const memRead = useMembershipHistory(ENV, pl.id, memKey);
  const memLive: LiveMembership = useMemo(() => (p.membership ? { id: p.membership.id, statusRaw: p.membership.statusRaw, canceledAt: p.membership.canceledAt, renews: p.membership.renews, account: p.membership.account, oneMonth: p.membership.oneMonth, priceCents: p.membership.price } : null),
    [p.membership]);
  const memHistory = useBuiltHistory(memRead, memLive);
  const memCurrent = !!memHistory && !memHistory.never && (memHistory.now.title === "Active" || memHistory.now.title === "Cancelling" || memHistory.now.title === "Comped" || memHistory.now.badge === "PAST DUE");
  // Before the history arrives, the live record decides the chip; it never claims "never".
  const isMemberNow = memHistory ? memCurrent : !!p.membership && p.membership.status !== "canceled";
  const pastDue = memHistory?.now.badge === "PAST DUE";

  const byDesc = (a: MatchRow, b: MatchRow) => (Date.parse(b.startDateUtc ?? "") || 0) - (Date.parse(a.startDateUtc ?? "") || 0);
  const lastPlayed = useMemo(() => matches.filter((m) => bucketOf(m) === "played").sort(byDesc)[0] ?? null, [matches]);
  const nextUp = useMemo(() => matches.filter((m) => bucketOf(m) === "upcoming").sort((a, b) => -byDesc(a, b))[0] ?? null, [matches]);
  const firstPlayed = useMemo(() => matches.filter((m) => m.state === "played" && !isUnfinished(m)).map((x) => x.startDate).filter((d): d is string => !!d).sort()[0] ?? null, [matches]);

  const can = pushes ? canGetView(pushes) : null;
  const alerts: string[] = [];
  if (pl.status === "expelled") alerts.push(`Expelled${pl.banReason ? `: ${pl.banReason}` : ""}. ${fmtWhen(pl.bannedAt)}, permanent until lifted.`);
  if (pl.status === "suspended") alerts.push(`Suspended${pl.banReason ? `: ${pl.banReason}` : ""}${pl.banExpiredAt ? `, until ${fmtDate(pl.banExpiredAt)}` : ""}.`);
  if (p.strikes.isSuspended && pl.status !== "suspended") alerts.push(`Suspended by strikes${p.strikes.suspendedTo ? ` until ${fmtDate(p.strikes.suspendedTo)}` : ""}.`);
  if (pastDue) alerts.push("Membership payment is past due.");
  if (can && can.tone === "none") alerts.push("Pushes are off on this phone. They still see offers when they open the app.");

  const copy = async (what: string, v: string | number | null) => {
    setMenu(false);
    if (v == null || v === "") return;
    try { await navigator.clipboard.writeText(String(v)); showToast(`Copied ${what}`); }
    catch { showToast(`Couldn't copy the ${what}`); }
  };
  const giveCredit = () => {
    setCreditOpen(true);
    window.setTimeout(() => creditRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 30);
  };
  const msgWhy = !canChats ? "Needs Player Chats access" : !p.chatThreadId ? "No chat with this player yet. A thread starts when they text us." : undefined;

  const initial = (pl.name || "?").trim().charAt(0).toUpperCase() || "?";
  const shortName = (m: MatchRow) => m.name.split(" - ")[0].replace(/^[^\p{L}\p{N}]+/u, "").trim() || m.name;
  const memStat = !memHistory ? (memRead?.phase === "error" ? { v: "Unknown", s: "History didn't load" } : { v: "…", s: "" })
    : memHistory.never ? { v: "None", s: "Never been a member" }
    : { v: memHistory.now.title, s: memHistory.now.badge && memHistory.now.badge !== "ACTIVE" ? memHistory.now.badge.toLowerCase().replace(/^./, (c) => c.toUpperCase()) : memHistory.now.sub ?? "" };

  const activityLine = !activity || activity.phase === "loading" ? "Loading…"
    : activity.phase === "error" ? `Couldn't load: ${activity.error}`
    : activity.lastSeen ? `Last seen ${activity.lastSeenLabel} · ${activity.actions} action${activity.actions === 1 ? "" : "s"} in 30 days · ${activity.failures ? `${activity.failures} failed` : "no failures"}`
    : "No app activity in 30 days";
  const accountLine = (p.accountHistory.length === 0 ? "Clean record"
    : p.accountHistory.map((h) => `${h.action === "expel" ? "Expelled" : "Suspended"} ${fmtDate(h.when)}${h.until ? `, until ${fmtDate(h.until)}` : ""}`).join(" · "))
    + (canManage ? (pl.status === "ok" ? " · Suspend or expel inside" : " · Lift inside") : "");
  const staffLine = [formerSum ?? "…", mgrSum ?? "…", `${pl.goals} goal${pl.goals === 1 ? "" : "s"}`, pl.cityManager ? "City manager in MatchDay" : null].filter(Boolean).join(" · ");

  return (
    <>
      {/* ── HEADER CARD ── */}
      <section className="p2-card p2-hero" data-pid={pl.id} data-testid="p2-header">
        <div className="p2-top">
          <span className="p2-ava" aria-hidden>{initial}</span>
          <div className="p2-who">
            <div className="p2-nameline">
              <h2>{pl.name}</h2>
              {pl.city && <span className="p2-chip">{pl.city}</span>}
              {pl.level != null && <span className="p2-chip">Level {pl.level}</span>}
              <span className={`p2-chip${isMemberNow ? " member" : ""}`} data-testid="p2-memchip">{isMemberNow ? (memHistory?.now.title === "Comped" ? "Comped member" : "Member") : "Pay per match"}</span>
              {pl.status === "expelled" && <span className="p2-chip bad">Expelled</span>}
              {pl.status === "suspended" && <span className="p2-chip warn">Suspended</span>}
            </div>
            <div className="p2-facts">
              <span>{pl.email ?? "no email"}</span>
              <span>{pl.phone ?? "no phone"}{pl.phone && pl.phoneVerified ? <span className="p2-tick" title="Phone verified" aria-label="verified"> ✓</span> : null}</span>
              <span>Joined {fmtDate(pl.registered)}</span>
              <span>ID {pl.id}</span>
            </div>
          </div>
          <div className="p2-acts">
            <span title={msgWhy}>
              <button type="button" className="p2-btn" data-testid="p2-message" disabled={!!msgWhy}
                onClick={() => p.chatThreadId && onMessage(p.chatThreadId)}>Message</button>
            </span>
            <button type="button" className="p2-btn" data-testid="p2-give-credit" onClick={giveCredit}>Give credit</button>
            <button type="button" className="p2-btn dark" data-testid="p2-add-match" disabled={!canEdit}
              title={canEdit ? undefined : "Requires EDIT MATCHES"} onClick={onAdd}>+ Add to a match</button>
            <span className="p2-menuwrap">
              <button type="button" className="p2-btn" data-testid="p2-more" aria-label="More actions" aria-expanded={menu} onClick={() => setMenu((v) => !v)}>•••</button>
              {menu && (
                <>
                  <span className="scrim-quiet" onClick={() => setMenu(false)} />
                  <div className="p2-menu" role="menu" data-testid="p2-more-menu">
                    <button type="button" role="menuitem" onClick={() => void copy("player ID", pl.id)}>Copy player ID</button>
                    <button type="button" role="menuitem" disabled={!pl.email} onClick={() => void copy("email", pl.email)}>Copy email</button>
                    <button type="button" role="menuitem" disabled={!pl.phone} onClick={() => void copy("phone", pl.phone)}>Copy phone</button>
                    <hr />
                    {/* THE SAME THREE CONTROLS AND THE SAME GATE AS ACCOUNT HISTORY: shortcuts, not new powers. */}
                    {pl.status === "ok" && <>
                      <button type="button" role="menuitem" className="bad" data-testid="menu-suspend" disabled={!canManage} title={canManage ? undefined : "Needs MANAGE PLAYERS"} onClick={() => { setMenu(false); onSuspend(); }}>Suspend…</button>
                      <button type="button" role="menuitem" className="bad" data-testid="menu-expel" disabled={!canManage} title={canManage ? undefined : "Needs MANAGE PLAYERS"} onClick={() => { setMenu(false); onExpel(); }}>Expel…</button>
                    </>}
                    {pl.status === "suspended" && <>
                      <button type="button" role="menuitem" data-testid="menu-lift" disabled={!canManage} title={canManage ? undefined : "Needs MANAGE PLAYERS"} onClick={() => { setMenu(false); onLift(); }}>Lift suspension…</button>
                      <button type="button" role="menuitem" className="bad" data-testid="menu-expel" disabled={!canManage} title={canManage ? undefined : "Needs MANAGE PLAYERS"} onClick={() => { setMenu(false); onExpel(); }}>Expel…</button>
                    </>}
                    {pl.status === "expelled" && (
                      <button type="button" role="menuitem" data-testid="menu-lift" disabled={!canManage} title={canManage ? undefined : "Needs MANAGE PLAYERS"} onClick={() => { setMenu(false); onLift(); }}>Lift expulsion…</button>
                    )}
                  </div>
                </>
              )}
            </span>
          </div>
        </div>

        {/* ── THE STAT STRIP. Played, Upcoming and No-shows are the SAME counts as the tabs below. ── */}
        <div className="p2-stats" data-testid="p2-stats">
          <Stat2 k="Credits" v={cash(liveCredits ?? pl.credits, pl.account)} testId="p2-stat-credits" />
          <Stat2 k="Played" v={counts.played} s={lastPlayed ? `Last: ${fmtDayWall(lastPlayed.startDate)}, ${shortName(lastPlayed)}` : "Never played"} testId="p2-stat-played" />
          <Stat2 k="Upcoming" v={counts.upcoming} s={nextUp ? `Next: ${fmtDayWall(nextUp.startDate)}, ${shortName(nextUp)}` : "Nothing booked"} testId="p2-stat-upcoming" />
          <Stat2 k="No-shows" v={counts.noshow} testId="p2-stat-noshows" />
          <Stat2 k="Membership" v={memStat.v} s={memStat.s} testId="p2-stat-membership" />
          {canActivity && (
            <Stat2 k="Last in app" testId="p2-stat-lastapp"
              v={!activity || activity.phase === "loading" ? "…" : activity.phase === "error" ? "Unknown" : activity.lastSeenLabel ?? "Not in 30 days"}
              s={activity?.phase === "ok" && activity.lastSeen ? `${activity.actions} action${activity.actions === 1 ? "" : "s"} in 30 days` : ""} />
          )}
        </div>
        {alerts.length > 0 && <p className="p2-alert" data-testid="p2-alert">{alerts.join(" ")}</p>}
      </section>

      {/* ── MAIN: two columns, the right one stacks below 900px ── */}
      <div className="p2-main">
        <div className="p2-left">
          <MatchHistoryPanel matches={matches} counts={counts} canEdit={canEdit} member={isMemberNow}
            onOpenMatch={(id) => { setPanelTab("details"); setPanelMatch(id); }} onAdd={onAdd} onRemove={onRemove} />
          <PaymentsPanel state={payments} email={pl.email} matches={matches} />
          {(p.enrichNotes ?? []).length > 0 && <p className="p2-muted" data-testid="p2-enrich-notes">{(p.enrichNotes ?? []).join(" ")}</p>}
        </div>
        <div className="p2-right">
          <CreditPanel playerId={pl.id} playerName={pl.name} balanceCents={liveCredits ?? pl.credits} account={pl.account}
            canCredit={canCredit} onBalance={setLiveCredits} open={creditOpen} onToggle={() => setCreditOpen((v) => !v)}
            panelRef={creditRef} last={lastCredit}
            onLanded={(delta, reason) => setLastCredit({ at: new Date().toISOString(), deltaCents: delta, afterCents: null, by: "you", reason })} />
          <MembershipPanel m={p.membership} playerId={pl.id} playerName={pl.name} playerCity={pl.city} playerAccount={pl.account}
            canEdit={canMember} onChanged={onReload} played={counts.played} firstPlayed={firstPlayed}
            read={memRead} history={memHistory} bumpHistory={() => setMemKey((k) => k + 1)} />
          <StrikePanel s={p.strikes} isMember={!!p.membership} playerId={pl.id} playerName={pl.name}
            canManage={canManage} onRemoved={onReload} />
          {/* PUSHES (Figma 20877:72): Match Ops only; the card draws nothing for anyone the pushes
              routes refuse, and then no pushes line reaches the alert either. */}
          <PlayerPushesCard key={`pushes-${pl.id}`} playerId={pl.id} env={ENV} compact onData={setPushes} />
        </div>
      </div>

      {/* ── MORE: collapsed rows. Bodies stay mounted (hidden) so their summaries load. ── */}
      <section className="p2-card p2-more" data-testid="p2-more-card">
        {canActivity && (
          <MoreRow title="App activity" summary={activityLine} open={open.activity} testId="p2-row-activity"
            onToggle={() => setOpen((o) => ({ ...o, activity: !o.activity }))}>
            {/* Keyed by player so its range never carries from one player to the next. */}
            <AppActivityCard key={pl.id} env={ENV} playerId={pl.id} city={pl.city} startOpen embedded onSummary={setActivity} />
          </MoreRow>
        )}
        <MoreRow title="Account history" summary={accountLine} open={open.account} testId="p2-row-account"
          onToggle={() => setOpen((o) => ({ ...o, account: !o.account }))}>
          <AccountHistoryPanel p={p} canManage={canManage} onSuspend={onSuspend} onExpel={onExpel} onLift={onLift} />
        </MoreRow>
        <MoreRow title="Staff & roles" summary={staffLine} open={open.staff} testId="p2-row-staff"
          onToggle={() => setOpen((o) => ({ ...o, staff: !o.staff }))}>
          <div className="p2-staff-facts">
            <span><b>Goals scored</b> {pl.goals}</span>
            <span><b>City manager in MatchDay</b> {pl.cityManager ? "Yes" : "No"}</span>
          </div>
          {/* THE ADD LIVES HERE, ON THE PLAYER THE SEARCH FOUND: the search takes phone, email, name OR
              ID, so it reaches the match managers on an Apple relay address that Retool's email-only
              add modal cannot. */}
          <FormerStaffCard playerId={pl.id} onSummary={setFormerSum} />
          <MatchManagerRosterCard playerId={pl.id} playerName={pl.name} onSummary={setMgrSum} />
        </MoreRow>
      </section>

      {/* THE SHARED GAMEDAY MATCH PANEL, unchanged, with its own permission checks. */}
      {panelMatch != null && (
        <>
          <style>{MATCH_SIDE_PANEL_CSS}</style>
          <MatchSidePanel matchId={panelMatch} width={600} tab={panelTab} onTab={setPanelTab}
            onClose={() => setPanelMatch(null)} onCancelLanded={onReload} />
        </>
      )}
    </>
  );
}

function Stat2({ k, v, s, testId }: { k: string; v: React.ReactNode; s?: string; testId: string }) {
  return (
    <div className="p2-stat" data-testid={testId}>
      <span className="k">{k}</span>
      <span className="v">{v}</span>
      {s ? <span className="s">{s}</span> : null}
    </div>
  );
}

function MoreRow({ title, summary, open, onToggle, children, testId }: {
  title: string; summary: string; open: boolean; onToggle: () => void; children: React.ReactNode; testId: string;
}) {
  return (
    <div className={`p2-mrow${open ? " open" : ""}`} data-testid={testId}>
      <button type="button" className="p2-mhead" aria-expanded={open} onClick={onToggle}>
        <span className="t">{title}</span>
        <span className="sum">{summary}</span>
        <span className="go">{open ? "Hide ▾" : "Show ▸"}</span>
      </button>
      <div className="p2-mbody" hidden={!open}>{children}</div>
    </div>
  );
}

/** A wall-clock date with its weekday: "Mon Dec 8". The Z is not meant, so it prints in UTC. */
const fmtDayWall = (iso: string | null) => {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "—";
  const d = new Date(t);
  const thisYear = d.getUTCFullYear() === new Date().getUTCFullYear();
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(thisYear ? {} : { year: "numeric" }), timeZone: "UTC" });
};
const fmtRowWhen = (iso: string | null) => {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "—";
  const d = new Date(t);
  const thisYear = d.getUTCFullYear() === new Date().getUTCFullYear();
  const day = d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", ...(thisYear ? {} : { year: "numeric" }), timeZone: "UTC" }).replace(",", "");
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
  return `${day} · ${time}`;
};

// ---------- CREDIT ADJUSTMENT (Phase 27) — the only control in Clubhouse that moves money ----------
//
// AN ADJUSTMENT, NOT AN OVERWRITE. Retool's version is a stepper pre-filled with the current
// balance: one mis-key silently REPLACES someone's money with a different number, and nothing on
// the screen would look wrong, because a balance and a typo look identical. Here you enter "+25" or
// "-10" and Clubhouse computes the absolute value the API wants — the worst a mis-key can do is
// move the wrong amount, which the sentence below states before you commit and the change log
// records after.
//
// The route is the control; every rule here is re-checked server-side against a fresh read of the
// permission and a fresh read of the balance.
function CreditPanel({ playerId, playerName, balanceCents, account, canCredit, onBalance, open, onToggle, panelRef, last, onLanded }: {
  playerId: number; playerName: string; balanceCents: number; account?: number; canCredit: boolean; onBalance: (cents: number) => void;
  /** 2.0: the form is revealed by Adjust (or the header's Give credit). The form itself is unchanged. */
  open: boolean; onToggle: () => void; panelRef: React.MutableRefObject<HTMLElement | null>;
  last: LastCredit | null; onLanded: (deltaCents: number, reason: string) => void;
}) {
  // Every amount on this card is in the player's own currency (lib/cityAccount).
  const fmtUsd = (cents: number) => accountMoney(cents, account);
  const [amt, setAmt] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  // AN ERROR ON AN UNTOUCHED FORM READS AS A BROKEN FEATURE, NOT AS GUIDANCE. The panel opened with
  // "A reason is required" already in red and Apply greyed, which is what a refusal looks like —
  // and it was reported as credits being broken. The hint under the field ("required — written to
  // the change log") already says it before you start, so the error is only useful once you have
  // either tried to submit or left the field empty behind you.
  const [reasonTouched, setReasonTouched] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [res, setRes] = useState<{ verdict: "LANDED" | "FAILED" | "NOT APPLIED" | "UNKNOWN" | "ABORTED"; text: string } | null>(null);

  const v = validateAdjustment({ raw: amt, reason, beforeCents: balanceCents, playerName, canEdit: canCredit, money: fmtUsd });
  // The BUTTON still uses the full validation — readiness is unchanged, only what is SHOWN moves.
  const shownErrors = v.errors.filter((e) => e !== REASON_REQUIRED || reasonTouched || attempted);

  const apply = async () => {
    if (!v.ok || v.deltaCents == null || busy) return;
    setBusy(true); setRes(null);
    try {
      // ONE ATTEMPT. No retry on any outcome — if the endpoint were a delta a retry would be a
      // second grant, and even for an absolute set it is a second money movement nobody asked for.
      const r = await authFetch(`/api/matchday/${ENV}/players/${playerId}/credits`, {
        method: "POST",
        body: JSON.stringify({ deltaCents: v.deltaCents, expectedBeforeCents: balanceCents, reason: reason.trim() }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.status === 409 && j.aborted) {
        // The balance moved between the screen loading and this click. Nothing was sent.
        if (typeof j.balanceCents === "number") onBalance(j.balanceCents);
        setRes({ verdict: "ABORTED", text: String(j.error) });
        return;
      }
      if (!r.ok) { setRes({ verdict: j.outcome === "UNKNOWN" ? "UNKNOWN" : "FAILED", text: String(j.error ?? `HTTP ${r.status}`) }); return; }
      if (typeof j.balanceCents === "number") onBalance(j.balanceCents);
      if (j.landed) {
        setRes({ verdict: "LANDED", text: `${playerName}'s balance is now ${fmtUsd(j.balanceCents)} — a re-read confirms it. Logged with your reason.` });
        onLanded(v.deltaCents, reason.trim());
        setAmt(""); setReason("");
      } else {
        setRes({ verdict: "NOT APPLIED", text: `The server accepted the write (2xx) but a re-read shows ${fmtUsd(j.balanceCents)}, not ${fmtUsd(j.intendedAfterCents)}. Nothing was retried.` });
      }
    } catch (e) {
      // UNKNOWN is not FAILED: the write may have landed. Never retried, and it says so.
      setRes({ verdict: "UNKNOWN", text: `${e instanceof Error ? e.message : String(e)} — the request may or may not have landed. Nothing was retried; reload and check the balance before acting.` });
    } finally { setBusy(false); }
  };

  return (
    <section className="p2-card credpanel" data-testid="credit-panel" ref={(el) => { panelRef.current = el; }}>
      <div className="p2-chead">
        <h3>Credits</h3>
        <button type="button" className="p2-btn sm" data-testid="credit-adjust" aria-expanded={open} onClick={onToggle}>{open ? "Close" : "Adjust"}</button>
      </div>
      <p className="p2-bigmoney" data-testid="credit-balance" data-cents={balanceCents}>{fmtUsd(balanceCents)}</p>
      {/* THE LAST CHANGE MADE THROUGH CLUBHOUSE, from the Change Log. Nothing else records where a
          balance came from, so nothing else is claimed. The reason is shown to admins only, the
          Change Log's own read gate. */}
      {last && (
        <p className="p2-muted" data-testid="credit-last">
          Last change in Clubhouse: {last.deltaCents != null ? `${last.deltaCents > 0 ? "+" : "-"}${fmtUsd(Math.abs(last.deltaCents))}` : "a balance change"}
          {last.by ? ` by ${last.by}` : ""}, {fmtDateCT(last.at)}{last.reason ? `. Reason: ${last.reason}` : ""}.
        </p>
      )}
      {open && <div className="p2-credform" data-testid="credit-form">
      {!canCredit ? (
        <p className="credlock" data-testid="credit-locked">
          Adjusting credits needs <b>EDIT CREDITS</b>, which is granted separately from Match Ops — holding Match Ops does not include it.
        </p>
      ) : null}
      <div className="credrow">
        <label className="credf">
          <span>ADJUSTMENT</span>
          <input data-testid="credit-amount" value={amt} inputMode="decimal" placeholder="+25 or -10"
            disabled={!canCredit || busy} onChange={(e) => setAmt(e.target.value)} aria-label="Credit adjustment" />
        </label>
        <label className="credf grow">
          <span>REASON</span>
          <input data-testid="credit-reason" value={reason} placeholder="Why this is being adjusted"
            disabled={!canCredit || busy} onChange={(e) => setReason(e.target.value)}
            onBlur={() => setReasonTouched(true)} aria-label="Reason for the adjustment" />
        </label>
      </div>
      {/* THE CONSEQUENCE, BEFORE THE CLICK — same pattern as the manager-pay screen. It is drawn
          from the SAME arithmetic that produces the number sent, so it cannot promise one figure
          and send another. */}
      {v.consequence && <p className="credconseq" data-testid="credit-consequence">{v.consequence}</p>}
      {shownErrors.length > 0 && (
        <ul className="crederrs" data-testid="credit-errors">
          {shownErrors.map((e, i) => <li key={i} data-testid="credit-error">{e}</li>)}
        </ul>
      )}
      <div className="credacts">
        {/* onPointerDown fires even though the button is disabled for a click, so reaching for
            Apply counts as an attempt and the outstanding reason error appears. */}
        <span onPointerDown={() => setAttempted(true)} className="credbtnwrap">
        <button type="button" className="credbtn" data-testid="credit-apply" disabled={!v.ok || busy} onClick={() => { setAttempted(true); void apply(); }}>
          {busy ? "Applying…" : "Apply adjustment"}
        </button>
        </span>
        <span className="credcap">max {fmtUsd(MAX_ADJUSTMENT_CENTS)}</span>
      </div>
      </div>}
      {res && <p className="credres" data-testid="credit-result" data-verdict={res.verdict}><b>{res.verdict}</b> — {res.text}</p>}
    </section>
  );
}

// ---------- payments (LIVE Stripe, never cached) ----------
type PayStatus = "succeeded" | "pending" | "refunded" | "failed" | "disputed";
type PaymentRow = { id: string; description: string; created: string; card: string | null; status: PayStatus; amount: number; matchId: string | null; userMatchId: string | null; isMembership: boolean };
type PaymentsResp = { ok: boolean; rows?: PaymentRow[]; foundVia?: ("email" | "userId")[]; customerMatched?: boolean; email?: string | null; error?: string; kind?: string };

/** "elsewhere": the player's city is on another Stripe account, so US Stripe was not asked. */
type PaymentsState = { phase: "loading" | "ok" | "error" | "elsewhere"; data?: PaymentsResp };

/** The one live Stripe read per profile view. Lifted out of PaymentsPanel so the match rows can
 *  carry their charge too — same request, same failure isolation, different owner. */
function usePayments(playerId: number, email: string | null, account?: number): PaymentsState {
  const [state, setState] = useState<PaymentsState>({ phase: "loading" });
  useEffect(() => {
    let live = true;
    if (!isUsAccount(account)) { setState({ phase: "elsewhere" }); return; }
    setState({ phase: "loading" });
    if (!email) { setState({ phase: "ok", data: { ok: true, rows: [], customerMatched: false, email: null } }); return; }
    (async () => {
      try {
        // live, per profile view — the route sets no-store; add a cache-buster too
        const res = await authFetch(`/api/lookup/${ENV}/payments?id=${playerId}&email=${encodeURIComponent(email)}`);
        const j = (await res.json().catch(() => ({}))) as PaymentsResp;
        if (!live) return;
        if (j.kind === OTHER_ACCOUNT) setState({ phase: "elsewhere" });
        else if (!res.ok || j.ok === false) setState({ phase: "error", data: j });
        else setState({ phase: "ok", data: j });
      } catch (e) { if (live) setState({ phase: "error", data: { ok: false, error: e instanceof Error ? e.message : String(e), kind: "unreachable" } }); }
    })();
    return () => { live = false; };
  }, [playerId, email, account]);
  return state;
}

function PaymentsPanel({ state, email, matches }: { state: PaymentsState; email: string | null; matches: MatchRow[] }) {
  /* KEYED APART. A charge carrying only a userMatchId used to be stored under `matchId` and joined
   * against match ids — a real amount on the wrong match, with nothing on screen looking wrong. */
  const byMatch = useMemo(() => new Map(matches.filter((m) => m.matchId != null).map((m) => [String(m.matchId), m.name])), [matches]);
  const byUserMatch = useMemo(() => new Map(matches.filter((m) => m.umId != null).map((m) => [String(m.umId), m.name])), [matches]);

  const head = (note: React.ReactNode) => (
    <div className="ptitle"><h3>Payments</h3><span className="note">{note ? <>{note} · </> : null}Live from Stripe</span></div>
  );

  if (state.phase === "loading") {
    return <div className="panel" data-testid="payments"><div className="ptitle"><h3>Payments</h3><span className="note">reading Stripe…</span></div><p className="empty small">Reading live charges from Stripe…</p></div>;
  }

  // ANOTHER STRIPE ACCOUNT (lib/cityAccount): not asked, and never an empty list that reads as "never paid".
  if (state.phase === "elsewhere") {
    return (
      <div className="panel" data-testid="payments">
        <div className="ptitle"><h3>Payments</h3></div>
        <div className="warn" data-testid="pay-elsewhere" style={{ margin: 16 }}><b>Could not be checked from here.</b>{PAYMENTS_NOT_CHECKABLE}</div>
      </div>
    );
  }

  // FAILURE MODE 2 — Stripe unreachable/erroring. Never degrade to an empty list.
  if (state.phase === "error") {
    return (
      <div className="panel" data-testid="payments">
        {head(<span className="tag expel">STRIPE ERROR</span>)}
        <div className="warn hard" data-testid="pay-error" style={{ margin: 16 }}><b>Stripe could not be read right now.</b>
          {state.data?.error ?? "Unknown error."} This does <strong>not</strong> mean the player has no payments. Retry, or check Stripe directly.</div>
      </div>
    );
  }

  const d = state.data!;
  const rows = d.rows ?? [];

  if (rows.length === 0) {
    // FAILURE MODE 1 — email mismatch / no customer. NEVER an empty list that reads as "never paid".
    return (
      <div className="panel" data-testid="payments">
        {head("")}
        {!email
          ? <div className="warn" data-testid="pay-nomatch" style={{ margin: 16 }}><b>No email on file for this player.</b>Stripe is looked up by email — without one, charges can&apos;t be found here. Check Stripe directly.</div>
          : d.customerMatched
            ? <div className="nomem"><b>No charges on record</b>A Stripe customer matched this email, but has no charges.</div>
            : <div className="warn" data-testid="pay-nomatch" style={{ margin: 16 }}><b>No Stripe customer found for this email ({email}).</b>
                This does NOT mean they never paid — their Stripe email may differ from MatchDay&apos;s (a known mismatch). Also tried metadata.userId and found nothing. Check Stripe directly by name or card.</div>}
        <p className="pfoot">Live from Stripe.</p>
      </div>
    );
  }

  const pending = rows.filter((r) => r.status === "pending").length;
  const bad = rows.filter((r) => r.status === "failed" || r.status === "disputed").length;
  const notes = [];
  if (pending) notes.push(`${pending} pending`);
  if (bad) notes.push(`${bad} failed/disputed`);
  const via = d.foundVia ?? [];
  const onlyUserId = via.length === 1 && via[0] === "userId";

  return (
    <div className="panel" data-testid="payments">
      {head(notes.join(" · ") || "all settled")}
      {onlyUserId && (
        <div className="warn" data-testid="pay-via-userid" style={{ margin: "12px 16px 0" }}><b>Matched by metadata.userId, not email.</b>
          This player&apos;s Stripe email differs from their MatchDay email — worth flagging.</div>
      )}
      <div className="rows">
        {rows.map((r) => {
          const tag = r.isMembership ? "Membership"
            : (r.matchId != null ? byMatch.get(r.matchId) : undefined)
            ?? (r.userMatchId != null ? byUserMatch.get(r.userMatchId) : undefined)
            // NAMED BY THE KEY IT CARRIED, so an unjoined charge does not pretend to be a match id.
            ?? (r.matchId != null ? `Match ${r.matchId}` : r.userMatchId != null ? `Booking ${r.userMatchId}` : "Unmatched charge");
          return (
            <div className="row prow" key={r.id} data-charge={r.id}>
              <span className="ptitle2"><span className="l1">{r.description}</span>
                <span className="l2">{fmtWhen(r.created)}{r.card ? ` · ${r.card}` : ""} · {tag}</span></span>
              <span className={`st ${r.status}`} data-status={r.status}>{r.status.toUpperCase()}</span>
              <span className="num">{money(r.amount)}</span>
            </div>
          );
        })}
      </div>
      <p className="pfoot">Ten most recent, <b>live from Stripe</b>. <b>Pending</b> means Stripe has the charge but hasn&apos;t settled it — the player has paid as far as they know. Joined to matches on <code>metadata.matchId</code>, and to bookings on <code>metadata.userMatchId</code> — the two are different ids in different namespaces and are never interchanged. Neither present = a membership charge.</p>
      <p className="pfoot" data-testid="pay-amount-note" style={{ borderTop: 0 }}>Amounts are what Stripe <b>charged the card</b> — the base spot price <b>plus the card processing fee, minus any credit</b>. The Match History shows the <b>base spot price</b>, so it reads a few cents lower for the same match. Both are correct; they answer different questions (what the match costs vs. what the player was charged).</p>
    </div>
  );
}

/* TWO FACTS THAT USED TO BE A FOOTER ON THIS PANEL. Ryan took them off the page on 2026-09-10;
 * they are behaviour an operator can get wrong, so they live on the code they describe instead of
 * being lost with the sentence.
 *
 * 1. SUSPENDING DOES NOT CANCEL EXISTING BOOKINGS. It blocks NEW bookings until the date and
 *    nothing more, so a suspended player still holds every spot they had already taken. Those have
 *    to be removed separately, from Match History above.
 * 2. THIS LIST IS THE CURRENT BAN ONLY, NOT AN AUDIT TRAIL. The API exposes the ban in force now;
 *    a player suspended, lifted and suspended again reads here as one row, not three. An empty
 *    list means "no ban in force", never "nothing ever happened". */
function AccountHistoryPanel({ p, canManage, onSuspend, onExpel, onLift }: {
  p: Profile; canManage: boolean; onSuspend: () => void; onExpel: () => void; onLift: () => void;
}) {
  const st = p.player.status;
  // Lift is offered when already suspended/expelled; otherwise suspend + expel.
  const actions = !canManage
    ? <span className="locked">Suspend, expel and lift need MANAGE PLAYERS</span>
    : st === "expelled"
      ? <button className="sbtn" data-testid="act-lift" onClick={onLift}>Lift expulsion</button>
      : st === "suspended"
        ? <><button className="sbtn" data-testid="act-lift" onClick={onLift}>Lift suspension</button>
            <button className="sbtn danger" data-testid="act-expel" onClick={onExpel}>Expel</button></>
        : <><button className="sbtn danger" data-testid="act-suspend" onClick={onSuspend}>Suspend</button>
            <button className="sbtn danger" data-testid="act-expel" onClick={onExpel}>Expel</button></>;
  return (
    <div className="p2-inner" data-testid="account-history">
      <div className="p2-innerhead"><span className="acts">{actions}</span></div>
      <div className="rows">
        {p.accountHistory.length === 0
          ? <p className="empty small"><b>Clean record</b>No suspensions or expulsions on file.</p>
          : p.accountHistory.map((h, i) => (
            <div className="row hrow" key={i}>
              <span className={`st ${h.action === "expel" ? "expel" : "suspend"}`}>{h.action === "expel" ? "EXPELLED" : "SUSPENDED"}</span>
              <span className="htitle"><span className="l1">{h.reason ?? "—"}</span>
                <span className="l2">{fmtWhen(h.when)}{h.until ? ` · until ${fmtDate(h.until)}` : " · indefinite"}</span></span>
              <span className="mid c-until">{h.until ? fmtDate(h.until) : "—"}</span>
              <span className="mid c-by">{h.by ?? "—"}</span>
            </div>
          ))}
      </div>
    </div>
  );
}

const PAGE_STEP = 25;
const BUCKET_LABEL: Record<MatchBucket, string> = { all: "All", upcoming: "Upcoming", played: "Played", noshow: "No-show", cancelled: "Cancelled", unfinished: "Checkout not finished" };

/* ── MATCH HISTORY AS A TABLE (2.0) ──────────────────────────────────────────────────────────────
 * When · Match (field, city, manager) · Status · Paid · chevron. The chevron (and the row) opens the
 * shared Gameday match panel. Upcoming rows keep their Remove, exactly as gated before.
 *
 * NEITHER CANCELLATION IS RED. "They cancelled" is amber because it may carry a strike; "We
 * cancelled" is blue-grey because the player did nothing wrong. A WAITING checkout is grey and lives
 * under All only. */
function MatchHistoryPanel({ matches, counts, canEdit, member, onOpenMatch, onAdd, onRemove }: {
  matches: MatchRow[]; counts: ReturnType<typeof matchCounts>; canEdit: boolean; member: boolean;
  onOpenMatch: (id: number) => void; onAdd: () => void; onRemove: (m: MatchRow) => void;
}) {
  const [filter, setFilter] = useState<MatchBucket>("all");
  const [pastShown, setPastShown] = useState(10);
  const setF = (f: MatchBucket) => { setFilter(f); setPastShown(10); };
  const asc = (a: MatchRow, b: MatchRow) => (Date.parse(a.startDateUtc ?? "") || 0) - (Date.parse(b.startDateUtc ?? "") || 0);
  const desc = (a: MatchRow, b: MatchRow) => (Date.parse(b.startDateUtc ?? "") || 0) - (Date.parse(a.startDateUtc ?? "") || 0);

  // Upcoming ALWAYS pinned to the top, ALL of them, soonest first — they're the only actionable rows
  // (the only ones with Remove), so none is ever hidden behind "show more".
  const upcoming = useMemo(() => matches.filter((m) => bucketOf(m) === "upcoming").sort(asc), [matches]);
  // Past = everything else (unfinished checkouts included, under All only), newest first; paginated.
  const pastAll = useMemo(() => {
    const inFilter = (m: MatchRow) => filter === "all" ? bucketOf(m) !== "upcoming" : bucketOf(m) === filter;
    return matches.filter((m) => bucketOf(m) !== "upcoming" && inFilter(m)).sort(desc);
  }, [matches, filter]);

  const showUpcoming = filter === "all" || filter === "upcoming";
  const pastVisible = filter === "upcoming" ? [] : pastAll.slice(0, pastShown);
  const totalInView = (showUpcoming ? upcoming.length : 0) + (filter === "upcoming" ? 0 : pastAll.length);
  const shownInView = (showUpcoming ? upcoming.length : 0) + pastVisible.length;
  const moreLeft = pastAll.length - pastVisible.length;
  const chips: MatchBucket[] = ["all", "upcoming", "played", "noshow", "cancelled"];

  const statusOf = (m: MatchRow): { cls: string; label: string } => {
    const b = bucketOf(m);
    if (b === "unfinished") return { cls: "unfinished", label: "Checkout not finished" };
    if (b === "noshow") return { cls: "noshow", label: "No-show" };
    return { cls: m.state, label: MATCH_STATE_LABEL[m.state] };
  };

  const row = (m: MatchRow, i: number) => {
    const st = statusOf(m);
    const w = m.where;
    const sub = [w?.city, w?.manager ? `${w.manager}${w.coManaged ? " and 1 more" : ""}` : null,
      m.team != null ? `Team ${m.team}${m.num != null ? `, #${m.num}` : ""}` : null].filter(Boolean).join(" · ");
    const open = () => { if (m.matchId != null) onOpenMatch(m.matchId); };
    return (
      <div className={`p2-tr${st.cls === "unfinished" ? " unf" : ""}`} role="row" key={`${m.umId ?? "m"}-${m.matchId ?? i}`}
        data-match={m.matchId} data-bucket={bucketOf(m)} tabIndex={m.matchId != null ? 0 : -1}
        onClick={open} onKeyDown={(e) => { if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) { e.preventDefault(); open(); } }}>
        {/* fmtRowWhen(m.startDate) — the WALL CLOCK, printed in UTC. startDateUtc orders; it never
            displays. Formatting the instant is what turned a Saturday match into Sunday. */}
        <span className="c-when" role="cell">{fmtRowWhen(m.startDate)}</span>
        <span className="c-match" role="cell">
          <b>{m.name}</b>
          {sub && <small>{sub}</small>}
          {/* HOW CLOSE TO KICKOFF THEY PULLED OUT, on its own line: it decides whether he is owed anything. */}
          {m.playerCancelled && <small className="l3" data-testid="mrow-cancel">{cancelLine(m)}</small>}
        </span>
        <span className="c-st" role="cell"><span className={`p2-st ${st.cls}`} data-state={m.state}>{st.label}</span></span>
        <span className="c-paid" role="cell" data-testid="mrow-charge">{paidLabel(m, { member })}</span>
        <span className="c-go" role="cell">
          {m.removable && (
            <button type="button" className="rowbtn" data-remove={m.matchId} disabled={!canEdit}
              title={canEdit ? undefined : "Requires EDIT MATCHES"} onClick={(e) => { e.stopPropagation(); onRemove(m); }}>Remove</button>
          )}
          <button type="button" className="p2-chev" aria-label={`Open ${m.name}`} disabled={m.matchId == null}
            onClick={(e) => { e.stopPropagation(); open(); }}>›</button>
        </span>
      </div>
    );
  };

  return (
    <section className="p2-card p2-mh" data-testid="match-history">
      <div className="p2-chead">
        <h3>Match history</h3>
        <button type="button" className="p2-btn sm" data-testid="add-match" disabled={!canEdit}
          title={canEdit ? undefined : "Requires EDIT MATCHES"} onClick={onAdd}>+ Add to a match</button>
      </div>
      <div className="p2-tabs" data-testid="match-chips">
        {chips.map((c) => (
          <button key={c} type="button" className={`chip${filter === c ? " on" : ""}`} data-chip={c} aria-pressed={filter === c} onClick={() => setF(c)}>
            {BUCKET_LABEL[c]} <b>{counts[c]}</b>
          </button>
        ))}
      </div>
      <div className="p2-table" role="table">
        <div className="p2-tr p2-th" role="row">
          <span role="columnheader">When</span><span role="columnheader">Match</span><span role="columnheader">Status</span><span role="columnheader">Paid</span><span />
        </div>
        {matches.length === 0 && <p className="p2-muted pad">No matches on record.</p>}
        {showUpcoming && upcoming.map(row)}
        {pastVisible.map(row)}
        {matches.length > 0 && shownInView === 0 && <p className="p2-muted pad">No {BUCKET_LABEL[filter].toLowerCase()} matches.</p>}
      </div>
      <p className="p2-muted" data-testid="match-showing">Showing {shownInView} of {totalInView}{canEdit ? "" : <> · <span className="locked">write actions need EDIT MATCHES</span></>}
        {counts.unfinished > 0 && filter === "all" ? <> · {counts.unfinished} unfinished checkout{counts.unfinished === 1 ? "" : "s"}, not counted as played or upcoming</> : null}</p>
      {filter !== "upcoming" && moreLeft > 0
        ? <button type="button" className="showmore" data-testid="show-more" onClick={() => setPastShown((n) => n + PAGE_STEP)}>Show {Math.min(PAGE_STEP, moreLeft)} more ({moreLeft} left)</button>
        : filter !== "upcoming" && pastAll.length > 10 ? <p className="p2-muted" data-testid="all-shown">All {pastAll.length} shown.</p> : null}
    </section>
  );
}

/* ── MEMBERSHIP, WITH THE THREE ADMIN WRITES ─────────────────────────────────────────────────
 * Built to scripts/mocks/membership-admin.html. The panel's classes are this file's own; nothing
 * is restyled.
 *
 * THE DISTINCTIONS THAT ARE NOT DECORATION, each one a fact out of the Nest source (see
 * docs/matchday-api-facts.md, "SUBSCRIPTIONS — the four admin writes"):
 *
 *   A COMP IS NEVER DESCRIBED AS MONEY. subscribeSpecificUser writes amount = the city plan price
 *   and creates NO Stripe object, so the card would otherwise print "PRICE $49.00" over somebody
 *   who has never paid a cent.
 *
 *   A $0 STRIPE SUBSCRIPTION IS A DIFFERENT THING AGAIN. It is real, it renews, it can fail — it
 *   simply never charges — and it is excluded from paid members by price_cents, not by absence.
 *
 *   THE CANCELLATION SENTENCE SPLITS IN TWO. The existing one — "already paid to X, nothing
 *   further will be charged" — is true when the PLAYER cancels. An admin ending calls
 *   stripe.subscriptions.cancel() and ends it the moment it is pressed, with no refund. Shipping
 *   End without splitting that sentence would put a false reassurance on screen.
 */
function MembershipPanel({ m, playerId, playerName, playerCity, playerAccount, canEdit, onChanged, played, firstPlayed, read, history, bumpHistory }: {
  m: Membership; playerId: number; playerName: string; playerCity: string | null; playerAccount?: number;
  canEdit: boolean; onChanged: () => void;
  /** For the never-a-member line: matches played and the first one's wall-clock start. */
  played: number; firstPlayed: string | null;
  /** 2.0: read once by ProfileView (the chip and the strip say the same thing); a write re-reads it. */
  read: ReturnType<typeof useMembershipHistory>; history: ReturnType<typeof useBuiltHistory>; bumpHistory: () => void;
}) {
  const [dlg, setDlg] = useState<null | "price" | "end" | "add">(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);


  const facts: MemFacts | null = m ? {
    id: m.id, statusRaw: m.statusRaw, stripeSubscriptionId: m.stripeSubscriptionId,
    canceledAt: m.canceledAt, price: m.price,
  } : null;
  const kind = memKind(facts);
  const allowed = actionsFor(facts);
  const comped = isComp(facts);
  /* OFF THE US ACCOUNT (lib/cityAccount): the city's own currency, the member's own dates, and no sentence
   * here about what Stripe did or did not charge, because this page reads US Stripe only. */
  const off = !!m && !isUsAccount(m.account);
  const addOff = !isUsAccount(playerAccount);
  const billDay = (iso: string | null) => (off ? accountDay(iso, m?.account) : fmtDayUTC(iso));
  const didDay = (iso: string | null) => (off ? accountDay(iso, m?.account) : fmtDayCT(iso));

  const run = async (path: string, body: unknown, ok: string) => {
    if (busy) return;
    setBusy(true); setErr(null); setNote(null);
    try {
      const res = await authFetch(path, {
        method: path.endsWith("/price") ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ playerId, playerName, ...(body as object) }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { setErr(j?.error || `Failed (${res.status})`); return; }
      setDlg(null); setMenu(false);
      /* THE SERVER'S SENTENCE, NOT OURS. It read the MatchDay row AND Stripe and reports them as
       * two facts; nothing here re-derives a verdict from a status code. */
      setNote(j?.message || (j?.status === "LANDED" ? ok : `Reported ${j?.status ?? "UNKNOWN"} — the panel below is a fresh read.`));
      onChanged();
      bumpHistory();
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  const st = (m?.status || "").toLowerCase();
  /* THE BADGE READ `m.status` ALONE, AND `m.status` DOES NOT CHANGE WHEN SOMEBODY CANCELS.
   *
   * A subscription cancelled at period end stays status ACTIVE until the period runs out. Measured
   * on the live mirror: 81 of the 330 ACTIVE subscriptions — one in four — carry a cancellation
   * date right now, and every one of them showed a plain ACTIVE badge on this card.
   *
   * That is not a cosmetic defect. The conversation this page gets opened during is a player saying
   * they cancelled and were charged anyway; an operator reading ACTIVE concludes the player is
   * confused. The player is right. So the CANCELLATION, not the status word, decides the badge. */
  const endsAt = m?.canceledAt ? m.renews : null;
  const stillRunning = Boolean(endsAt) && Date.parse(endsAt as string) > Date.now();
  const label = !m ? (["none", "NOT A MEMBER"] as const)
    : comped ? (["comp", "COMPED"] as const)
    : kind === "ended" ? (["none", "ENDED"] as const)
    : m.canceledAt || st.includes("cancel")
    ? (["none", stillRunning ? `CANCELLED, RUNS TO ${billDay(endsAt).toUpperCase()}` : "CANCELLED"] as const)
    : st.includes("past") || st.includes("due") || st.includes("unpaid") ? (["susp", "PAST DUE"] as const)
    : (["ok", "ACTIVE"] as const);

  /* THE ACTIONS MENU: the live record's ids and notes, and the three writes exactly as they were. */
  const actions = (
    <div className="memmenu">
      <button type="button" className="rm memact" data-testid="mem-actions" aria-expanded={menu} onClick={() => setMenu((v) => !v)}>Actions ▾</button>
      {menu && (
        <div className="memmenu-pop" data-testid="mem-actions-pop">
          <div className="ptitle" style={{ borderBottom: "none", background: "transparent", padding: "0 0 8px" }}>
            <h3>LIVE RECORD</h3><span className="note"><span className={`tag ${label[0]}`} data-testid="mem-badge">{label[1]}</span></span>
          </div>
          {m ? (
            <div className="memgrid" style={{ padding: 0 }}>
              {/* TWO IDS, ON PURPOSE. The numeric one is what every write is keyed on; the Stripe one is
                  what Payments reconciles against. Showing only `number` hid the first behind the second. */}
              {m.id != null && <Fact k="MEMBERSHIP ID" v={String(m.id)} />}
              <Fact k="SUBSCRIPTION" v={off ? (m.oneMonth ? "one month at a time, no subscription" : m.stripeSubscriptionId ?? "not on the US Stripe account") : m.stripeSubscriptionId ?? "none in Stripe"} />
              <Fact k="STATUS" v={`${m.statusRaw || m.status || "—"}${m.canceledAt && !st.includes("cancel") ? " at MatchDay" : ""}`} />
              {m.canceledAt && <Fact k="CANCELLED" v={off ? accountDay(m.canceledAt, m.account, true) : fmtDateCT(m.canceledAt)} />}
              {m.renews && <Fact k={m.canceledAt || m.oneMonth ? "ENDS" : "RENEWS"} v={off ? accountDay(m.renews, m.account, true) : fmtDate(m.renews)} />}
              {m.price != null && <Fact k="PRICE" v={cash(m.price, m.account)} />}
              {m.city && <Fact k="CITY" v={m.city} />}
            </div>
          ) : <p className="whynot" style={{ margin: 0 }}>No membership on file at MatchDay.</p>}

          {off && <p className="warn" data-testid="off-us-note"><b>Charges could not be checked from here.</b>{" "}{NOT_CHECKABLE}</p>}
          {!off && comped && (
            <p className="warn" data-testid="comp-note"><b>This membership has never been charged.</b>{" "}
              It was added by an admin, so there is no Stripe subscription behind it. The price above is what
              the record says the plan is worth, <b>not money collected</b>. It does not count toward paid members,
              and it does not appear on any Membership page.</p>
          )}
          {!off && !comped && kind === "free" && (
            <p className="warn" data-testid="zero-note"><b>A real Stripe subscription at $0.00.</b>{" "}
              Unlike a comp this one exists in Stripe: it renews on schedule and can fail, it simply charges
              nothing. It does <b>not count toward paid members</b>, which require a price above zero.</p>
          )}
          {m && kind === "ended" && (
            <p className="memsum" data-testid="ended-admin">Ended by an admin {didDay(m.canceledAt)}, <b>immediately</b>.{" "}
              {!off && <>Stripe was cancelled the same moment, and the rest of the paid period was not refunded.</>}</p>
          )}
          {m && kind === "selfcancel" && stillRunning && (
            <p className="memsum" data-testid="ended-player">
              {off
                ? <>Cancelled by the player {didDay(m.canceledAt)}. They keep the membership until {billDay(m.renews)}.</>
                : <>Cancelled by the player {fmtDayCT(m.canceledAt)}, already paid to {fmtDayUTC(m.renews)}.{" "}
              <b>Nothing further will be charged</b>, and they keep the membership until then.</>}
            </p>
          )}

          <div className="acts" data-testid="acts" style={{ marginLeft: 0, marginTop: 10 }}>
            {m ? (
              <>
                {canEdit && allowed.price && <button className="rm" data-testid="act-price" disabled={busy} onClick={() => setDlg("price")}>Change price</button>}
                {canEdit && allowed.end && <button className="rm danger" data-testid="act-end" disabled={busy} onClick={() => setDlg("end")}>End membership</button>}
                {canEdit && allowed.add && <button className="rm" data-testid="act-add" disabled={busy || addOff} title={addOff ? ADD_OFF_US : undefined} onClick={() => setDlg("add")}>Add membership</button>}
                {allowed.why && <span className="whynot" data-testid="add-why">{allowed.why}</span>}
                {canEdit && allowed.price && comped && <span className="whynot" data-testid="price-why">Changing the price on a comp changes the record, not a charge.</span>}
              </>
            ) : (
              <>
                {canEdit && <button className="rm" data-testid="act-add" disabled={busy || addOff} title={addOff ? ADD_OFF_US : undefined} onClick={() => setDlg("add")}>Add membership</button>}
                <span className="whynot" data-testid="add-why">No membership on file.</span>
              </>
            )}
            {canEdit && addOff && allowed.add && <span className="whynot" data-testid="add-off-us">{ADD_OFF_US}</span>}
            {!canEdit && <span className="whynot" data-testid="mem-noedit">Changing a membership needs EDIT MEMBERSHIPS.</span>}
          </div>
          <p className="pfoot" style={{ padding: "8px 0 0", margin: 0 }}>Every change here is written to the change log with your name and a reason.</p>
        </div>
      )}
    </div>
  );

  const notes = (err || note) ? (
    <div className="mt-3">
      {err && <p className="pfoot" data-testid="mem-err" style={{ color: "var(--bad)", padding: 0 }}>{err}</p>}
      {note && <p className="pfoot" data-testid="mem-note" style={{ padding: 0 }}>{note}</p>}
    </div>
  ) : null;

  return (
    <div data-testid="mempanel" data-kind={m ? kind : "none"}>
      <MembershipHistoryFull narrow read={read} history={history} neverLine={neverMemberLine(played, firstPlayed)} actions={actions} notes={notes} />

      {dlg === "price" && m && m.id != null && (
        <PriceDialog m={m} comped={comped} busy={busy} onCancel={() => setDlg(null)}
          onGo={(cents) => run(`/api/matchday/${ENV}/memberships/${m.id}/price`, { cents }, "Price changed.")} />
      )}
      {dlg === "end" && m && m.id != null && (
        <EndDialog m={m} comped={comped} playerName={playerName} busy={busy} onCancel={() => setDlg(null)}
          onGo={(reason) => run(`/api/matchday/${ENV}/memberships/${m.id}/end`, { reason }, "Membership ended.")} />
      )}
      {dlg === "add" && (
        <AddDialog playerName={playerName} playerCity={playerCity} playerId={playerId} plan={m} busy={busy}
          onCancel={() => setDlg(null)}
          onGo={(k) => run(`/api/matchday/${ENV}/memberships/add`, { kind: k }, "Membership added.")} />
      )}
    </div>
  );
}

/* DOLLARS ON SCREEN, CENTS ON THE WIRE, BOTH VISIBLE. Retool's field is a bare number times 100 on
 * send, so an operator typing 4900 meaning $49 sends $4,900 and nothing contradicts them. This
 * echoes the cents it will send, beside the price it is replacing. */
function PriceDialog({ m, comped, busy, onCancel, onGo }: {
  m: NonNullable<Membership>; comped: boolean; busy: boolean; onCancel: () => void; onGo: (cents: number) => void;
}) {
  const [dollars, setDollars] = useState(dollarsFromCents(m.price));
  const cents = centsFromDollars(dollars);
  const valid = cents != null;
  const changed = valid && cents !== m.price;
  return (
    <div className="scrim" data-testid="scrim">
      <div className="dlg" role="dialog" aria-modal="true">
        <h3>Change the membership price</h3>
        <div className="what">
          {!isUsAccount(m.account)
            ? <><b>This changes the price at MatchDay.</b> {NOT_CHECKABLE}</>
          : comped
            ? <><b>No charge exists to change.</b> This is a comped membership with no Stripe subscription, so
              this updates the amount on the record and creates the matching Stripe price for later. Nobody is billed.</>
            : <><b>Future charges only.</b> The new price takes effect at the next renewal on{" "}
              {fmtDayUTC(m.renews)}. Stripe is updated with <b>proration off</b>, so this month is neither
              re-charged nor refunded.</>}
        </div>
        <label className="lbl" htmlFor="px">New price ({currencyWord(m.account)})</label>
        <input className="fld" id="px" type="text" inputMode="decimal" data-testid="px" value={dollars} disabled={busy}
          onChange={(e) => setDollars(e.target.value)} />
        <p className="hint" data-testid="wire">Now <b>{cash(m.price, m.account)}</b> ·{" "}
          sends <b data-testid="cents">{valid ? cents : "—"}</b> {isUsAccount(m.account) ? "cents" : "(hundredths)"} to MatchDay</p>
        <div className="dbtns">
          <button className="btn" data-testid="cancel" onClick={onCancel}>Cancel</button>
          <button className="btn go" data-testid="save" disabled={!changed || busy}
            onClick={() => changed && onGo(cents)}>Change price</button>
        </div>
        <p className="hint">PATCH /admin/subscriptions/{m.id}</p>
      </div>
    </div>
  );
}

/* ENDING REQUIRES A REASON, AND SAYS WHAT ENDING MEANS. cancel-subscription-dto is @IsString()
 * only, so the API accepts "" — the requirement is entirely ours, and whitespace is not a reason. */
function EndDialog({ m, comped, playerName, busy, onCancel, onGo }: {
  m: NonNullable<Membership>; comped: boolean; playerName: string; busy: boolean;
  onCancel: () => void; onGo: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  const ok = reason.trim().length > 0;
  return (
    <div className="scrim" data-testid="scrim">
      <div className="dlg" role="dialog" aria-modal="true">
        <h3>End this membership</h3>
        <div className="what hot">
          <b>This ends the membership immediately.</b>{" "}
          {!isUsAccount(m.account)
            ? <>{playerName}&apos;s current period runs to {accountDay(m.renews, m.account)}. Whether billing stops, and whether
              anything is refunded, could not be checked from here: this is on a different Stripe account from the US one.</>
          : comped || !m.stripeSubscriptionId
            ? <>There is <b>no Stripe subscription behind this comp</b>, so nothing is refunded or cancelled
              at Stripe. The record is closed.</>
            : <>Stripe is cancelled the moment you press this, <b>not at the end of the paid period</b>.{" "}
              {playerName} paid through {fmtDayUTC(m.renews)} and <b>that remainder is not refunded</b>.
              If they should get it back, refund in Stripe separately.</>}
        </div>
        {!comped && <p className="hint" data-testid="end-pastdue"><b>{IF_PAST_DUE_END}</b></p>}
        <label className="lbl" htmlFor="rs">Why (required)</label>
        <input className="fld" id="rs" type="text" data-testid="reason" disabled={busy}
          placeholder="Duplicate account, moved city, agreed refund…" value={reason}
          onChange={(e) => setReason(e.target.value)} />
        <p className="hint">Retool sends the literal string <b>&ldquo;Removed by Retool&rdquo;</b> for every
          cancellation, so no membership ended there has a reason on file. This one does.</p>
        <div className="dbtns">
          <button className="btn" data-testid="cancel" onClick={onCancel}>Keep it</button>
          <button className="btn go danger" data-testid="save" disabled={!ok || busy}
            onClick={() => ok && onGo(reason.trim())}>End membership</button>
        </div>
        <p className="hint">POST /admin/subscriptions/{m.id}/unsubscribe</p>
      </div>
    </div>
  );
}

/* TWO ENDPOINTS, AND THEY ARE NOT VARIANTS OF ONE THING. The names on the cards are what each one
 * DOES, not what the API calls it — /users/{id} is "subscribe" in the backend and creates no Stripe
 * subscription at all, while /users/{id}/free creates a real one. An operator choosing between
 * "Subscribe" and "Subscribe free" cannot possibly guess that. Defaulted to the comp, which is the
 * one that cannot renew and cannot fail. */
function AddDialog({ playerName, playerCity, playerId, plan, busy, onCancel, onGo }: {
  playerName: string; playerCity: string | null; playerId: number; plan: Membership; busy: boolean;
  onCancel: () => void; onGo: (kind: AddKind) => void;
}) {
  // FREE IS THE DEFAULT because the comp is disabled — see COMP_DISABLED_REASON.
  const [pick, setPick] = useState<AddKind>(COMP_ADD_ENABLED ? "comp" : "free");
  return (
    <div className="scrim" data-testid="scrim">
      <div className="dlg" role="dialog" aria-modal="true">
        <h3>Add a membership for {playerName}</h3>
        <div className="kinds">
          <label className="kindcard" data-testid="kind" data-k="comp" data-on={pick === "comp" ? "1" : "0"}
            data-disabled={COMP_ADD_ENABLED ? undefined : "1"}
            style={COMP_ADD_ENABLED ? undefined : { opacity: 0.5, cursor: "not-allowed" }}
            onClick={() => { if (COMP_ADD_ENABLED) setPick("comp"); }}>
            <span className="t">Comp it<span className="tag comp">{COMP_ADD_ENABLED ? "NO STRIPE" : "UNAVAILABLE"}</span></span>
            <span className="d">{COMP_ADD_ENABLED
              ? <>Marks them a member at the {playerCity ?? "city"} plan price and never charges them.
                No Stripe subscription is created, so nothing can renew and nothing can fail.</>
              : <span data-testid="comp-disabled">{COMP_DISABLED_REASON}</span>}</span>
          </label>
          <label className="kindcard" data-testid="kind" data-k="free" data-on={pick === "free" ? "1" : "0"} onClick={() => setPick("free")}>
            <span className="t">Free Stripe subscription<span className="tag ok">$0.00</span></span>
            <span className="d">Creates a real Stripe subscription at <b>$0.00</b> that renews on schedule and charges
              nothing. Use this when the membership has to exist in Stripe: a card on file, an invoice
              trail, or a plan you intend to raise off zero later.</span>
          </label>
        </div>
        <div className="what">Neither one charges anybody, and neither counts toward paid members on the
          Membership pages, which require a price above zero.{" "}
          {plan?.id != null ? `The previous membership (id ${plan.id}) stays closed on the record.` : ""}</div>
        <div className="dbtns">
          <button className="btn" data-testid="cancel" onClick={onCancel}>Cancel</button>
          <button className="btn go" data-testid="save" disabled={busy} onClick={() => onGo(pick)}>Add membership</button>
        </div>
        <p className="hint" data-testid="addpath">POST {addPathFor(playerId, pick)}</p>
      </div>
    </div>
  );
}

// ---------- strikes (display only) ----------
function StrikePanel({ s, isMember, playerId, playerName, canManage, onRemoved }: {
  s: Strikes; isMember: boolean; playerId: number; playerName: string; canManage: boolean; onRemoved: () => void;
}) {
  const [pending, setPending] = useState<StrikeLog | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // Strikes are a members-only penalty. A pay-per-match player who no-shows already
  // forfeits the fee (the 24h refund rule), so there is no strike to show.
  if (!isMember && s.logs.length === 0 && s.activeCount === 0) {
    return (
      <section className="p2-card" data-testid="strikes-members-only">
        <div className="p2-chead"><h3>Strikes</h3></div>
        <p className="p2-muted">Members only. Not a member, so no strikes apply.</p>
      </section>
    );
  }
  const active = s.activeCount;         // POINT SUM from the server, not a row count
  const tripped = active >= s.limit;
  const over = Math.max(0, active - s.limit);
  const remaining = Math.max(0, s.limit - active);
  return (
    <div className="panel p2-strikes" data-testid="strikes">
      <div className="ptitle"><h3>Strikes</h3><span className="note" data-testid="strike-count">{active} of {s.limit} points</span></div>

      {s.isSuspended && (
        <div className="banner susp" data-testid="strike-suspended"><span><b>Suspended by strikes</b>
          <small>{s.limit} strike points = a one-week suspension{s.suspendedTo ? ` · until ${fmtDate(s.suspendedTo)}` : ""}</small></span></div>
      )}

      <div className="strikebar">
        <span className="pips">
          {Array.from({ length: s.limit }, (_, i) => (
            <span key={i} className={`pip ${i < Math.min(active, s.limit) ? (tripped ? "trip" : "on") : ""}`} />
          ))}
          {over > 0 && <span className="pip pipover" data-testid="pip-over">+{over}</span>}
        </span>
        <span className="stxt">
          {/* activeStrikes is a SUM of penaltyPoints (a single strike can weigh >1), so the
              number is POINTS, not rows — say so, or three rows under "N of 4" reads as a bug. */}
          <b>{active} of {s.limit} strike points</b> · {s.limit} suspends a member for a week
          {over > 0 ? ` · ${over} OVER the threshold` : active < s.limit ? ` · ${remaining} to go` : " · at the threshold"}
          {s.expiredAt ? <> · current strikes expire {fmtDate(s.expiredAt)}</> : null}
        </span>
      </div>

      <div className="rows">
        {s.logs.length === 0 && <p className="empty small">No strikes on record.</p>}
        {s.logs.map((l, i) => {
          const known = isKnownStrikeReason(l.reason);
          const label = strikeReasonLabel(l.reason); // "STRIKE" for NONE / ON_TIME / absent
          const cls = l.reason === "NO_SHOW" ? "noshow" : l.reason === "CANCEL_W_IN_SOME_HOURS" ? "latecancel" : l.reason === "LATE" ? "late" : "strike";
          const detail = l.reason === "CANCEL_W_IN_SOME_HOURS" && l.hoursBefore != null ? `Cancelled ${l.hoursBefore}h before kickoff`
            : l.reason === "NO_SHOW" ? "Never checked in"
            : l.reason === "LATE" ? "Arrived after kickoff"
            : known ? "" : "Reason not recorded on the linked match";
          // STRIKE_BACKEND_FIX_LIVE (membersPageModel): off until the backend stops a removal restarting a suspension.
          const ctl = gateStrikeRemove(strikeControl({ id: l.id, penaltyPoint: l.penaltyPoint, active: l.active }, s.expiredAt));
          return (
            <div className="row srow" data-testid="row" data-id={l.id ?? ""} key={l.id ?? i}>
              <span className="stitle"><span className="l1">{l.matchName ?? "Match"}</span>
                <span className="l2">{fmtWhen(l.when)}{detail ? ` · ${detail}` : ""}{l.penaltyPoint > 1 ? ` · ×${l.penaltyPoint}` : ""}</span></span>
              <span className={`st ${cls}`}>{label}</span>
              <span className={`st ${l.active ? "sactive" : "expired"}`}>{l.active ? "ACTIVE" : "EXPIRED"}</span>
              {/* THE LABEL IS THE STATE AND THE NUMBER IS THE WEIGHT. A disabled control, never a
                  missing one: a row with no button where its neighbours have one reads as a broken
                  page, and the two words say why pressing it would do nothing. */}
              <button className="rm" type="button" data-testid="rm" data-id={l.id ?? ""}
                disabled={!ctl.enabled || !canManage || busy}
                title={canManage ? ctl.why : "Removing a strike needs MANAGE PLAYERS"}
                onClick={() => { setErr(null); setNote(null); setReason(""); setPending(l); }}>
                {ctl.label}
              </button>
            </div>
          );
        })}
      </div>
      {!STRIKE_BACKEND_FIX_LIVE && s.logs.length > 0 && <p className="pfoot" data-testid="strike-off">{STRIKE_REMOVE_OFF_REASON}</p>}
      {err && <p className="pfoot" data-testid="strike-err" style={{ color: "var(--bad)" }}>{err}</p>}
      {note && <p className="pfoot" data-testid="strike-note">{note}</p>}
      {pending && (
        <RemoveStrikeConfirm
          log={pending} s={s} playerId={playerId} playerName={playerName}
          reason={reason} setReason={setReason} busy={busy}
          onCancel={() => { setPending(null); setReason(""); }}
          onGo={async () => {
            const text = reason.trim();
            if (!text || pending.id == null || busy) return;
            setBusy(true); setErr(null);
            try {
              const res = await authFetch(`/api/matchday/${ENV}/strikes/${pending.id}`, {
                method: "DELETE",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ playerId, userMatchId: pending.userMatchId, reason: text, playerName }),
              });
              const j = await res.json().catch(() => ({}));
              if (!res.ok) { setErr(j?.error || `Remove failed (${res.status})`); return; }
              setPending(null); setReason("");
              /* A 2xx IS NOT PROOF, and the total is the server's. Say what the route classified,
               * then refetch rather than decrementing anything here. */
              setNote(j?.status === "LANDED" ? "Strike removed." : `Reported ${j?.status ?? "UNKNOWN"} — the panel below is a fresh read.`);
              onRemoved();
            } catch (e) {
              setErr(e instanceof Error ? e.message : String(e));
            } finally { setBusy(false); }
          }}
        />
      )}
    </div>
  );
}

/* THE CONFIRM RETOOL DOES NOT HAVE. Retool deletes a penalty against a paying member with one
 * click, no confirm, and no record of why. The reason field is the whole argument for building
 * this here, so it is required and whitespace does not satisfy it. */
function RemoveStrikeConfirm({ log, s, playerId, playerName, reason, setReason, busy, onCancel, onGo }: {
  log: StrikeLog; s: Strikes; playerId: number; playerName: string;
  reason: string; setReason: (v: string) => void; busy: boolean; onCancel: () => void; onGo: () => void;
}) {
  const eff = removalEffect(s.activeCount, log.penaltyPoint, s.isSuspended, s.limit);
  const known = isKnownStrikeReason(log.reason);
  const label = strikeReasonLabel(log.reason);
  const detail = log.reason === "CANCEL_W_IN_SOME_HOURS" && log.hoursBefore != null ? `Cancelled ${log.hoursBefore}h before kickoff`
    : log.reason === "NO_SHOW" ? "Never checked in"
    : log.reason === "LATE" ? "Arrived after kickoff"
    : known ? "" : "Reason not recorded on the linked match";
  return (
    <div className="scrim strikeconfirm" data-testid="scrim"
      onClick={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div className="dlg" role="dialog" aria-modal="true" aria-label="Remove this strike">
        <h3>Remove this strike?</h3>
        <div className="what" data-testid="d-what">{label} · {log.matchName ?? "Match"}
          <span>{fmtWhen(log.when)}{detail ? ` · ${detail}` : ""} · strike {log.id}</span></div>
        {/* THE WEIGHT LEADS. "Remove this strike" reads as one point; a NO SHOW is two, and that is
            the difference between a member coming off a suspension and not. */}
        <div className={`effect${eff.outcome === "held" ? " held" : ""}`}
          data-testid={eff.outcome === "lifts" ? "d-lifts" : eff.outcome === "held" ? "d-held" : "d-effect"}>
          {eff.sentence}
        </div>
        <label className="lbl" htmlFor="rsn">Reason (required)</label>
        <input className="fld" id="rsn" data-testid="d-reason" value={reason} autoFocus disabled={busy}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Issued in error, we cancelled the match" />
        <div className="hint" data-testid="d-hint">This is the only record of why a penalty against a
          member was reversed. It goes in the change log with your name.</div>
        <div className="dbtns">
          <button className="btn" type="button" data-testid="d-cancel" onClick={onCancel} disabled={busy}>Keep it</button>
          <button className="btn go" type="button" data-testid="d-go" onClick={onGo} disabled={!reason.trim() || busy}>
            {busy ? "Removing…" : "Remove strike"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------- add to a match ----------
type Candidate = { id: number; name: string; startDateUtc: string; startDate: string; city: string | null; account?: number; price: number | null; open: number; full: boolean };
type RosterResp = { teams: { teamNumber: number; name: string }[]; players: { team: number; playerNumber: number }[]; shape: { teamN: number; perTeam: number }; maxPlayerCount: number | null };

function AddMatchModal({ p, canEdit, onClose, onDone }: { p: Profile; canEdit: boolean; onClose: () => void; onDone: (msg: string) => void }) {
  const [cands, setCands] = useState<Candidate[] | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [sel, setSel] = useState<number | null>(null);
  const [roster, setRoster] = useState<RosterResp | null>(null);
  const [rosterBusy, setRosterBusy] = useState(false);
  const [pick, setPick] = useState<{ team: number; spot: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [writeErr, setWriteErr] = useState<string | null>(null);

  const alreadyIn = useMemo(() => new Set(p.matches.map((m) => m.matchId)), [p.matches]);

  useEffect(() => {
    (async () => {
      try {
        const res = await authFetch(`/api/matchday/${ENV}/gameday?date=${todayYmd()}`);
        const j = await res.json();
        if (!res.ok) { setLoadErr(j?.error || `Load failed (${res.status})`); return; }
        const rows = (j.matches ?? []) as Record<string, unknown>[];
        const now = Date.now();
        const list: Candidate[] = rows.map((m) => {
          const cap = typeof m.maxPlayerCount === "number" ? m.maxPlayerCount : null;
          const filled = (m._count as { players?: number } | undefined)?.players ?? 0;
          const open = cap != null ? Math.max(0, cap - filled) : 0;
          const field = (m.field as { city?: { name?: string; stripeAccountId?: number } } | undefined);
          return {
            id: m.id as number, name: (m.name as string) ?? `Match ${m.id}`,
            startDateUtc: (m.startDateUtc as string) ?? (m.startDate as string) ?? "",
            startDate: (m.startDate as string) ?? "",
            city: field?.city?.name ?? null,
            account: stripeAccountOf(field?.city?.stripeAccountId, field?.city?.name),
            price: (m.registrationPrice as number | null) ?? null,
            open, full: !m.isCancelled ? open === 0 : true,
          };
        }).filter((m) => Date.parse(m.startDateUtc) > now - 3 * 3600_000) // today, drop long-finished
          .sort((a, b) => (Date.parse(a.startDateUtc) || 0) - (Date.parse(b.startDateUtc) || 0));
        setCands(list);
      } catch (e) { setLoadErr(e instanceof Error ? e.message : String(e)); }
    })();
  }, []);

  const selectMatch = useCallback(async (id: number) => {
    setSel(id); setRoster(null); setPick(null); setRosterBusy(true); setWriteErr(null);
    try {
      const res = await authFetch(`/api/matchday/${ENV}/roster/${id}`);
      const j = await res.json();
      if (!res.ok) { setWriteErr(j?.error || `Could not read roster (${res.status})`); return; }
      const r = j as RosterResp;
      setRoster(r);
      const teams = spotTeams(r);
      setPick(suggestSpot(teams)); // pre-select the suggestion
    } catch (e) { setWriteErr(e instanceof Error ? e.message : String(e)); }
    finally { setRosterBusy(false); }
  }, []);

  const shown = useMemo(() => (cands ?? []).filter((m) => !filter || (m.name + " " + (m.city ?? "")).toLowerCase().includes(filter.toLowerCase())), [cands, filter]);
  const selMatch = cands?.find((m) => m.id === sel) ?? null;
  const teams = roster ? spotTeams(roster) : [];
  const sug = roster ? suggestSpot(teams) : null;

  const confirm = async () => {
    if (sel == null || !pick || !roster || busy) return;
    setBusy(true); setWriteErr(null);
    try {
      const teamNumber = roster.teams[pick.team]?.teamNumber ?? pick.team + 1;
      const res = await authFetch(`/api/matchday/${ENV}/roster/${sel}`, {
        method: "POST",
        body: JSON.stringify({ kind: "add", playerId: p.player.id, team: teamNumber, playerNumber: pick.spot, source: "player-lookup", matchName: selMatch?.name }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { setWriteErr(j?.error || `Add failed (${res.status})`); setBusy(false); return; }
      onDone(`Added ${p.player.name} to ${selMatch?.name ?? "the match"} · team ${teamNumber} · #${pick.spot}`);
    } catch (e) { setWriteErr(e instanceof Error ? e.message : String(e)); setBusy(false); }
  };

  return (
    <Modal title={`Add ${p.player.name} to a match`} onClose={onClose}>
      {!canEdit && <div className="warn hard"><b>You have read-only Match Ops access.</b>EDIT MATCHES is required. The server will refuse this write.</div>}
      <span className="fld"><span className="lb">FIND A MATCH</span>
        <input type="search" autoComplete="off" placeholder="Match name or city" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <span className="help">Today&apos;s matches with room. Matches {p.player.name} is already in are greyed out.</span>
      </span>

      {loadErr && <div className="warn hard"><b>Could not load today&apos;s matches.</b>{loadErr}</div>}
      {!loadErr && !cands && <p className="empty small">Loading today&apos;s matches…</p>}
      {cands && (
        <div className="mlist" data-testid="match-list">
          {shown.length === 0 && <p className="empty small">No match matches “{filter}”.</p>}
          {shown.map((m) => {
            const dup = alreadyIn.has(m.id);
            const dead = dup || m.full;
            const why = dup ? "already in" : m.full ? "full" : `${m.open} open`;
            return (
              <button key={m.id} type="button" className="mopt" aria-pressed={sel === m.id} disabled={dead} data-mid={m.id} onClick={() => selectMatch(m.id)}>
                <span><span className="l1">{m.name}</span><span className="l2">{fmtWhen(m.startDate)} · {m.city ?? "—"}{m.price != null ? ` · ${cash(m.price, m.account)}` : ""}</span></span>
                <span className="rt2">{why}</span>
              </button>
            );
          })}
        </div>
      )}

      <span className="fld lbonly"><span className="lb">SPOT</span></span>
      {sel == null && <p className="sugnote">Pick a match to see its open spots.</p>}
      {sel != null && rosterBusy && <p className="empty small">Reading roster…</p>}
      {sel != null && roster && (
        <>
          <div className="teams">
            {teams.map((t, i) => {
              const free = openSpotsOf(t);
              const label = roster.teams[i]?.name || `Team ${i + 1}`;
              if (!free.length) return <div className="team" key={i}><h5>{label}</h5><span className="cap">{t.taken.length} of {t.size}</span><span className="full">Full</span></div>;
              return (
                <div className="team" key={i}>
                  <h5>{label}</h5>
                  <span className="cap">{t.taken.length} of {t.size} · {free.length} open</span>
                  <span className="spots">{free.map((n) => {
                    const isSug = sug && sug.team === i && sug.spot === n;
                    const on = pick && pick.team === i && pick.spot === n;
                    return <button key={n} type="button" className={`spot${isSug ? " sug" : ""}`} aria-pressed={!!on} onClick={() => setPick({ team: i, spot: n })}>{n}</button>;
                  })}</span>
                </div>
              );
            })}
          </div>
          <span className="sugnote">Green is the suggestion: the emptier side, lowest free number. A 6v4 is a better match than an 8v2, so it balances before it fills.</span>
        </>
      )}

      {writeErr && <div className="warn hard" data-testid="add-err"><b>That didn&apos;t work.</b>{writeErr}</div>}
      {sel != null && pick && selMatch && (
        <span className="summary" data-testid="add-summary"><b>Add {p.player.name} to {selMatch.name}</b>
          {fmtWhen(selMatch.startDate)} · {roster?.teams[pick.team]?.name ?? `Team ${pick.team + 1}`} spot {pick.spot}{selMatch.price != null ? ` · ${cash(selMatch.price, selMatch.account)}` : ""}<br />
          One production write. It will appear in the Change Log with your name on it.</span>
      )}

      <ModalFoot>
        <button className="sbtn" onClick={onClose}>Cancel</button>
        <button className="sbtn go" data-testid="add-confirm" disabled={sel == null || !pick || busy || !canEdit} onClick={confirm}>{busy ? "Adding…" : "Add to match"}</button>
      </ModalFoot>
    </Modal>
  );
}

function spotTeams(r: RosterResp): SpotTeam[] {
  const size = r.shape?.perTeam || (r.maxPlayerCount && r.teams.length ? Math.round(r.maxPlayerCount / r.teams.length) : 0) || 0;
  return r.teams.map((t) => ({ size, taken: r.players.filter((p) => p.team === t.teamNumber).map((p) => p.playerNumber) }));
}

// ---------- remove from a match ----------
function RemoveModal({ p, m, canEdit, onClose, onDone }: { p: Profile; m: MatchRow; canEdit: boolean; onClose: () => void; onDone: (msg: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const confirm = async () => {
    if (busy) return;
    setBusy(true); setErr(null);
    try {
      const res = await authFetch(`/api/matchday/${ENV}/roster/${m.matchId}`, {
        method: "POST",
        body: JSON.stringify({ kind: "remove", userMatchId: m.umId, source: "player-lookup", matchName: m.name }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { setErr(j?.error || `Remove failed (${res.status})`); setBusy(false); return; }
      onDone(`Removed ${p.player.name} from ${m.name}`);
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); setBusy(false); }
  };

  return (
    <Modal title="Remove from match" onClose={onClose}>
      <div className="warn hard"><b>This removes a real person from a real match.</b>
        {p.player.name} · {m.name} · {fmtWhen(m.startDate)}{m.team != null ? ` · team ${m.team}` : ""}{m.num != null ? `, spot ${m.num}` : ""}</div>
      {(m.price ?? 0) > 0 && (
        <div className="warn"><b>They paid {cash(m.price ?? 0, m.where?.account)} for this spot (MatchDay).</b>
          Whether removing them refunds it is UNCONFIRMED — the question is open with the backend. Assume it does not.
          <br /><b>After removing, re-check this player&apos;s Payments panel</b> (live Stripe) to see if a refund appears — this dialog can&apos;t tell you whether it does.</div>
      )}
      <p className="plain">Removing does not notify the player. Only cancelling the whole match does that.</p>
      {!canEdit && <div className="warn hard"><b>Read-only access.</b>The server will refuse this — EDIT MATCHES is required.</div>}
      {err && <div className="warn hard" data-testid="remove-err"><b>That didn&apos;t work.</b>{err}</div>}
      <ModalFoot>
        <button className="sbtn" onClick={onClose}>Keep them in</button>
        <button className="sbtn danger" data-testid="remove-confirm" disabled={busy || !canEdit} onClick={confirm}>{busy ? "Removing…" : `Remove ${p.player.name}`}</button>
      </ModalFoot>
    </Modal>
  );
}

// ---------- suspend / expel / lift ----------
function BanModal({ p, kind, canManage, onClose, onDone }: { p: Profile; kind: "suspend" | "expel" | "lift"; canManage: boolean; onClose: () => void; onDone: (msg: string) => void }) {
  const [reason, setReason] = useState("");
  const [until, setUntil] = useState("");
  const [confirmName, setConfirmName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const name = p.player.name;
  const liftWord = p.player.status === "expelled" ? "expulsion" : "suspension";

  const ready = kind === "suspend" ? !!reason.trim() && /^\d{4}-\d{2}-\d{2}$/.test(until)
    : kind === "expel" ? !!reason.trim() && confirmName.trim() === name
    : !!reason.trim();

  const title = kind === "suspend" ? `Suspend ${name}` : kind === "expel" ? `Expel ${name}` : `Lift ${liftWord}`;

  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true); setErr(null);
    try {
      const res = await authFetch(`/api/lookup/${ENV}/ban`, {
        method: "POST",
        body: JSON.stringify({ action: kind, playerId: p.player.id, reason: reason.trim(), until: kind === "suspend" ? until : undefined, playerName: name }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { setErr(j?.error || `Failed (${res.status})`); setBusy(false); return; }
      // A 2xx is not proof. The route re-reads the player and returns landed/status; a write that
      // did NOT apply must never be reported as done — the operator would walk away believing it.
      if (j?.landed === false) {
        setErr(`${j.status === "NOT APPLIED" ? "NOT APPLIED" : "UNKNOWN"} — MatchDay accepted the request but the re-read shows the ban state unchanged. Recorded in the Change Log; check the account before trying again (writes never retry).`);
        setBusy(false); return;
      }
      onDone(kind === "suspend" ? `${name} suspended` : kind === "expel" ? `${name} expelled` : `${liftWord.charAt(0).toUpperCase() + liftWord.slice(1)} lifted for ${name}`);
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); setBusy(false); }
  };

  return (
    <Modal title={title} onClose={onClose}>
      {kind === "suspend" && <div className="warn"><b>Suspension blocks new bookings until the date you set.</b>Existing bookings are NOT cancelled — remove those separately if that is what you mean.</div>}
      {kind === "expel" && <div className="warn hard"><b>Expulsion is permanent until someone lifts it.</b>{name} loses access to the platform. Use suspension if there is any chance this is temporary.</div>}
      {kind === "lift" && <div className="warn"><b>This restores {name}&apos;s access immediately.</b>Current reason on file: {p.player.banReason ?? "—"}</div>}

      <span className="fld"><span className="lb">{kind === "lift" ? "WHY — REQUIRED" : "REASON — REQUIRED"}</span>
        <input data-testid="ban-reason" value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off"
          placeholder={kind === "suspend" ? "e.g. Repeated late cancellations" : kind === "expel" ? "e.g. Fraudulent dispute after playing" : "e.g. Appealed, dispute resolved"} autoFocus />
        <span className="help">Recorded in the account history and the Change Log with your name on it. Write it for someone reading it in six months.</span>
      </span>

      {kind === "suspend" && (
        <span className="fld"><span className="lb">SUSPENDED UNTIL — REQUIRED</span>
          <input data-testid="ban-until" type="date" value={until} onChange={(e) => setUntil(e.target.value)} />
          <span className="help">MatchDay stores an end date for a suspension. For an indefinite ban with no review date, use Expel instead.</span>
        </span>
      )}
      {kind === "expel" && (
        <span className="fld"><span className="lb">TYPE THE PLAYER&apos;S NAME TO CONFIRM</span>
          <input data-testid="ban-confirm-name" value={confirmName} onChange={(e) => setConfirmName(e.target.value)} placeholder={name} autoComplete="off" />
          <span className="help">Deliberate friction. Expulsion should not be one mis-click away.</span>
        </span>
      )}

      {!canManage && <div className="warn hard"><b>You do not hold MANAGE PLAYERS.</b>The server will refuse this write.</div>}
      {err && <div className="warn hard" data-testid="ban-err"><b>That didn&apos;t work.</b>{err}</div>}
      <ModalFoot>
        <button className="sbtn" onClick={onClose}>Cancel</button>
        <button className={`sbtn ${kind === "lift" ? "go" : "danger"}`} data-testid="ban-confirm" disabled={!ready || busy || !canManage} onClick={submit}>
          {busy ? "Working…" : kind === "suspend" ? "Suspend" : kind === "expel" ? "Expel" : `Lift ${liftWord}`}
        </button>
      </ModalFoot>
    </Modal>
  );
}

// ---------- modal shell ----------
function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="scrim" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="mhead"><h3>{title}</h3><button className="mclose" aria-label="Close" onClick={onClose}>×</button></div>
        <div className="mbody">{children}</div>
      </div>
    </div>
  );
}
function ModalFoot({ children }: { children: React.ReactNode }) {
  return <div className="mfoot"><span className="spacer" />{children}</div>;
}

const CSS = `
.pl{--ink:#0e1a13;--ink2:#3d5349;--ink3:#5c7168;--line:#dde6e1;--bg:#f2f6f4;--card:#fff;
  --grn:#146c43;--grnbg:#e6f4ec;--grnln:#9fd3b6;--amb:#8a5600;--ambbg:#fdf2e0;--ambln:#e8c383;
  --red:#b3241f;--redbg:#fdecea;--redln:#f0a9a4;--blu:#1d4f8f;--blubg:#e8f0fa;--bluln:#a8c4e6;--focus:#0b6bcb;
  color:var(--ink);font-size:14px;line-height:1.45;max-width:1240px;margin:0 auto;padding:4px 2px 64px}
.pl *{box-sizing:border-box}
.pl .head{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px 18px;margin-bottom:14px}
.pl .headtop{display:flex;align-items:flex-start;gap:14px;flex-wrap:wrap}
.pl .h1{font-size:23px;font-weight:700;letter-spacing:-.02em;margin:0}
.pl .livetag{margin-left:auto;display:inline-flex;align-items:center;gap:7px;background:#5b6b63;color:#fff;font-size:11px;font-weight:700;letter-spacing:.06em;padding:6px 11px;border-radius:999px;white-space:nowrap}
.pl .livetag.prod{background:#12301f}
.pl .livetag.stage{background:#8a5600}
.pl .livedot{width:7px;height:7px;border-radius:50%;background:#fff;display:block}
.pl .searchrow{display:flex;gap:10px;align-items:stretch;margin-top:14px;flex-wrap:wrap}
.pl .sbox{flex:1 1 320px;min-width:0;position:relative;display:flex}
.pl .sbox input{width:100%;min-width:0;border:1px solid var(--line);border-radius:11px;padding:12px 14px 12px 40px;font:inherit;font-size:15px;background:#fbfdfc;color:var(--ink)}
.pl .sbox input:focus{outline:2px solid var(--focus);outline-offset:-1px;background:#fff}
.pl .sicon{position:absolute;left:14px;top:50%;transform:translateY(-50%);color:var(--ink3);font-size:14px;pointer-events:none}
.pl .btn{border:1px solid var(--line);background:var(--card);border-radius:11px;padding:0 16px;font:inherit;font-weight:700;cursor:pointer;color:var(--ink2);min-height:44px;white-space:nowrap}
.pl .btn:hover{background:#f6faf8}
.pl .hint{margin:9px 2px 0;font-size:12.5px;color:var(--ink3)}
.pl .fieldswrap{position:relative}
.pl .scrim-quiet{position:fixed;inset:0;z-index:15}
.pl .pop{position:absolute;right:0;top:calc(100% + 8px);z-index:20;width:250px;background:var(--card);border:1px solid var(--line);border-radius:12px;box-shadow:0 10px 28px rgba(9,30,20,.16);padding:12px 14px}
.pl .pop h4{margin:0 0 4px;font-size:10.5px;letter-spacing:.12em;color:var(--ink3);font-weight:800}
.pl .pop p{margin:0 0 9px;font-size:11.5px;color:var(--ink3);line-height:1.35}
.pl .pop label{display:flex;align-items:center;gap:9px;padding:5px 0;font-size:13px;cursor:pointer;color:var(--ink2)}
.pl .pop input{width:16px;height:16px;accent-color:#12301f;flex:0 0 auto}
.pl .panel{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden;margin-bottom:14px}
.pl .ptitle{display:flex;align-items:center;gap:10px;padding:12px 16px;border-bottom:1px solid var(--line);background:#fafcfb}
.pl .ptitle h3{margin:0;font-size:12px;font-weight:800;letter-spacing:.1em;color:var(--ink2)}
.pl .ptitle .note{margin-left:auto;font-size:11.5px;color:var(--ink3);font-weight:600}
.pl .res{display:grid;gap:12px;align-items:center;width:100%;text-align:left;cursor:pointer;grid-template-columns:minmax(140px,1.3fr) minmax(150px,1.5fr) 130px 96px auto;padding:11px 16px;border:0;border-bottom:1px solid var(--line);background:var(--card);font:inherit;color:inherit}
.pl .res:last-child{border-bottom:0}
.pl .res:hover{background:#f7fbf9}
.pl .res:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}
.pl .res.recent{grid-template-columns:minmax(140px,1fr) auto}
.pl .rn{display:block;font-weight:700;overflow-wrap:anywhere}
.pl .rid{display:block;font-size:11.5px;color:var(--ink3);font-variant-numeric:tabular-nums}
.pl .rt{display:block;font-size:13px;color:var(--ink2);overflow-wrap:anywhere}
.pl .rt.mono{font-variant-numeric:tabular-nums}
.pl .rt.muted{color:var(--ink3);font-style:italic}
.pl .rtags{display:flex;gap:6px;justify-content:flex-end;flex-wrap:wrap}
.pl .tag{display:inline-block;font-size:10.5px;font-weight:800;letter-spacing:.04em;padding:2px 7px;border-radius:999px;border:1px solid;white-space:nowrap}
.pl .tag.member{background:var(--blubg);color:var(--blu);border-color:var(--bluln)}
.pl .tag.none{background:#f0f4f2;color:var(--ink3);border-color:var(--line)}
.pl .tag.susp{background:var(--ambbg);color:var(--amb);border-color:var(--ambln)}
.pl .tag.expel{background:var(--redbg);color:var(--red);border-color:var(--redln)}
.pl .tag.ok{background:var(--grnbg);color:var(--grn);border-color:var(--grnln)}
.pl .empty{padding:30px 16px;text-align:center;color:var(--ink3)}
.pl .empty.small{padding:16px}
.pl .empty b{display:block;color:var(--ink2);margin-bottom:4px}
.pl .back{display:inline-flex;align-items:center;gap:7px;background:none;border:0;padding:6px 2px;margin:0 0 8px;font:inherit;font-weight:700;color:var(--ink2);cursor:pointer;min-height:32px}
.pl .back:hover{color:var(--ink)}
.pl .pager{display:flex;align-items:center;gap:12px;justify-content:center;padding:12px 16px;border-top:1px solid var(--line)}
.pl .pgb{border:1px solid var(--line);background:var(--card);border-radius:9px;padding:7px 14px;font:inherit;font-size:13px;font-weight:600;color:var(--ink2);cursor:pointer;min-height:34px}
.pl .pgb:disabled{opacity:.4;cursor:not-allowed}
.pl .pgn{font-size:12.5px;color:var(--ink3);font-variant-numeric:tabular-nums}
.pl .pgn b{color:var(--ink2)}
.pl .mirrornote{margin:0;padding:11px 16px;border-top:1px solid var(--line);font-size:12px;line-height:1.55;color:var(--ink3);background:#fafcfb}
.pl .mirrornote b{color:var(--ink2)}
.pl .idcard{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px 18px;margin-bottom:14px}
.pl .idtop{display:flex;align-items:flex-start;gap:14px;flex-wrap:wrap}
.pl .who{min-width:0}
.pl .who h2{margin:0;font-size:21px;letter-spacing:-.02em;overflow-wrap:anywhere}
.pl .who .sub{display:block;margin-top:3px;color:var(--ink2);font-size:13.5px;overflow-wrap:anywhere}
.pl .idtags{display:flex;gap:7px;flex-wrap:wrap;margin-left:auto;align-items:center}
.pl .banner{display:flex;gap:10px;align-items:flex-start;margin-top:13px;padding:11px 13px;border-radius:11px;border:1px solid}
.pl .banner.expel{background:var(--redbg);border-color:var(--redln);color:#7d1a16}
.pl .banner.susp{background:var(--ambbg);border-color:var(--ambln);color:#6b4400}
.pl .banner b{display:block;font-size:13px}
.pl .banner small{display:block;font-size:12.5px;margin-top:2px;opacity:.9}
.pl .facts{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:13px;margin-top:14px;padding-top:14px;border-top:1px solid var(--line)}
.pl .f{display:block;min-width:0}
.pl .f .k{display:block;font-size:10px;font-weight:800;letter-spacing:.11em;color:var(--ink3);margin-bottom:3px}
.pl .f .v{display:block;font-size:14px;overflow-wrap:anywhere}
.pl .f .v.big{font-size:19px;font-weight:700;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.pl .memmenu{position:relative}
/* A MENU, not a destructive control: .rm turns red on hover, this does not. */
.pl .rm.memact:hover:not(:disabled){border-color:var(--line);color:var(--ink);background:#f3f6f4}
.pl .memmenu-pop{position:absolute;right:0;top:calc(100% + 6px);z-index:30;width:min(520px,calc(100vw - 48px));background:#fff;border:1px solid var(--line);border-radius:12px;box-shadow:0 12px 32px rgba(16,36,29,.14);padding:14px;text-align:left}
.pl .memgrid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:13px;padding:14px 16px}
/* The one-line answer to the question the card gets opened for, in the words an operator would
   use on the phone. Sits between the facts and the footnote so it reads as the conclusion. */
.pl .memsum{margin:0;padding:0 16px 13px;font-size:13px;color:var(--ink2);line-height:1.45}
.pl .memsum b{color:var(--ink1)}
.pl .nomem{padding:20px 16px;color:var(--ink3);font-size:13.5px}
.pl .nomem b{display:block;color:var(--ink2);margin-bottom:3px;font-size:14px}
.pl .rows{display:block}
.pl .row{display:grid;gap:11px;align-items:center;padding:10px 16px;border-bottom:1px solid var(--line)}
.pl .row:last-child{border-bottom:0}
.pl .chips{display:flex;gap:7px;flex-wrap:wrap;padding:11px 16px;border-bottom:1px solid var(--line);background:#fafcfb}
.pl .chip{border:1px solid var(--line);background:var(--card);border-radius:999px;padding:5px 11px;font:inherit;font-size:12px;font-weight:600;color:var(--ink2);cursor:pointer;min-height:30px;white-space:nowrap}
.pl .chip:hover{background:#f0f5f2}
.pl .chip b{font-variant-numeric:tabular-nums;color:var(--ink)}
.pl .chip.on{background:#12301f;border-color:#12301f;color:#fff}
.pl .chip.on b{color:#fff}
.pl .showmore{display:block;width:calc(100% - 32px);margin:12px 16px;border:1px solid var(--line);background:var(--card);border-radius:10px;padding:10px;font:inherit;font-weight:700;font-size:13px;color:var(--ink2);cursor:pointer;min-height:40px}
.pl .showmore:hover{background:#f6faf8}
/* THE BADGE COLUMN FITS THE LONGEST LABEL. "BOTH CANCELLED" is longer than anything that was here
   before and clipped inside the old 84px; a badge that says "BOTH CANCELL" is worse than no badge
   in a billing conversation. */
.pl .mrow{grid-template-columns:minmax(0,1fr) 108px 96px 84px}
.pl .mtitle{display:block;min-width:0;cursor:pointer}
.pl .mtitle:hover .l1{text-decoration:underline}
.pl .l1{display:block;font-weight:600;overflow-wrap:anywhere}
.pl .l2{display:block;font-size:11.5px;color:var(--ink3);overflow-wrap:anywhere}
.pl .num{display:block;text-align:right;font-variant-numeric:tabular-nums;font-weight:700}
.pl .mid{display:block;text-align:center;font-variant-numeric:tabular-nums;font-size:12.5px;color:var(--ink2)}
.pl .st{display:inline-flex;align-items:center;justify-content:center;width:100%;padding:3px 6px;border-radius:6px;font-size:10.5px;font-weight:800;letter-spacing:.03em;border:1px solid;white-space:nowrap}
.pl .st.upcoming{background:var(--blubg);color:var(--blu);border-color:var(--bluln)}
.pl .st.played{background:#f0f4f2;color:var(--ink2);border-color:var(--line)}
.pl .st.cancelled{background:var(--ambbg);color:var(--amb);border-color:var(--ambln)}
/* HE CANCELLED: amber, because it may carry a strike. WE CANCELLED: informational blue-grey — he
   did nothing wrong, and it is the row an operator points at during a billing question. */
.pl .st.player_cancelled{background:var(--ambbg);color:var(--amb);border-color:var(--ambln)}
.pl .st.club_cancelled{background:#eef1f8;color:#4a539a;border-color:#dde1f4}
/* BOTH. Amber, because the player's half is the one that may carry a strike and decide the money.
   DELIBERATELY NOT club_cancelled's blue and deliberately a shade off player_cancelled's amber, so
   it can be mistaken for neither single case at a glance. */
.pl .st.both_cancelled{background:#fdeccd;color:#8a4b00;border-color:#f2d19a}
/* THE CANCELLATION LINE: its own line under the date, not a tail on it. */
.pl .l3{display:block;margin-top:2px;font-size:11.5px;color:var(--amb);overflow-wrap:anywhere}
.pl .l3 b{font-weight:750}
/* AN UNKNOWN PRICE READS AS UNKNOWN, never as money. */
.pl .unk{font-style:italic;color:var(--ink3)}
.pl .mirroronly{color:var(--ink3)}
.pl .st.late{background:var(--ambbg);color:var(--amb);border-color:var(--ambln)}
.pl .st.latecancel{background:var(--ambbg);color:var(--amb);border-color:var(--ambln)}
.pl .st.noshow{background:var(--redbg);color:var(--red);border-color:var(--redln)}
.pl .st.strike{background:#f0f4f2;color:var(--ink2);border-color:var(--line)}
.pl .st.sactive{background:var(--redbg);color:var(--red);border-color:var(--redln)}
.pl .st.expired{background:#f0f4f2;color:var(--ink2);border-color:var(--line)}
.pl .strikebar{display:flex;align-items:center;gap:10px;padding:12px 16px;border-bottom:1px solid var(--line);flex-wrap:wrap}
.pl .pips{display:flex;gap:5px}
.pl .pip{width:16px;height:16px;border-radius:5px;background:#e7edea;border:1px solid var(--line);display:block}
.pl .pip.on{background:var(--amb);border-color:var(--amb)}
.pl .pip.trip{background:var(--red);border-color:var(--red)}
.pl .pip.pipover{width:auto;min-width:16px;padding:0 5px;background:var(--red);border-color:var(--red);color:#fff;font-size:10.5px;font-weight:800;line-height:16px;text-align:center}
.pl .strikebar .stxt{font-size:12.5px;color:var(--ink2)}
.pl .strikebar .stxt b{color:var(--ink)}
.pl .srow{grid-template-columns:minmax(0,1fr) auto auto auto;gap:12px}
/* THE REMOVE CONTROL AND ITS CONFIRM. Lifted from scripts/mocks/remove-strike.html rather than
   re-derived: the mock deliberately reuses this panel's own class names, and the only new ones are
   .rm plus the dialog. Quiet by default and red only on hover, because a destructive control that
   looks like an invitation gets pressed. */
.pl .rm{font:inherit;font-size:12px;font-weight:700;padding:6px 11px;min-height:32px;border-radius:7px;
  border:1px solid var(--line);background:#fff;color:var(--ink2);cursor:pointer;white-space:nowrap}
.pl .rm:hover:not(:disabled){border-color:var(--redln);color:var(--red);background:var(--redbg)}
.pl .rm:focus-visible{outline:2px solid var(--focus);outline-offset:1px}
.pl .rm:disabled{opacity:.42;cursor:not-allowed}
.pl .scrim.strikeconfirm{align-items:center;padding:16px}
.pl .dlg{background:#fff;border-radius:12px;width:100%;max-width:430px;padding:16px;
  box-shadow:0 14px 40px rgba(15,35,26,.22)}
.pl .dlg h3{margin:0;font-size:16px;font-weight:800}
.pl .what{margin-top:11px;padding:10px 12px;background:#fafbfa;border:1px solid var(--line);
  border-radius:8px;font-size:13px;font-weight:650}
.pl .what span{display:block;font-weight:400;color:var(--ink2);font-size:12px;margin-top:2px}
.pl .lbl{display:block;font-size:10px;letter-spacing:.08em;text-transform:uppercase;
  color:var(--ink2);font-weight:800;margin:13px 0 5px}
.pl .fld{width:100%;font:inherit;font-size:13px;padding:8px 10px;border:1px solid var(--line);
  border-radius:8px;min-height:38px;background:#fff}
.pl .hint{margin-top:7px;font-size:11.5px;color:var(--ink2);line-height:1.45}
.pl .effect{margin-top:11px;font-size:12.5px;border-radius:8px;padding:9px 11px;
  background:var(--grnbg);border:1px solid var(--grnln);color:var(--grn);font-weight:600}
.pl .effect.held{background:var(--ambbg);border-color:var(--ambln);color:var(--amb)}
.pl .dbtns{display:flex;gap:8px;justify-content:flex-end;margin-top:16px;flex-wrap:wrap}
.pl .dbtns .btn{font:inherit;font-size:12.5px;font-weight:700;padding:8px 13px;border-radius:8px;
  min-height:36px;border:1px solid var(--line);background:#fff;color:var(--ink);cursor:pointer}
.pl .dbtns .btn.go{background:var(--grn);border-color:var(--grn);color:#fff}
.pl .dbtns .btn:disabled{opacity:.45;cursor:not-allowed}
.pl .stitle{display:block;min-width:0}
.pl .st.suspend{background:var(--ambbg);color:var(--amb);border-color:var(--ambln)}
.pl .st.expel{background:var(--redbg);color:var(--red);border-color:var(--redln)}
.pl .hrow{grid-template-columns:104px minmax(0,1fr) 118px 128px}
.pl .htitle{display:block;min-width:0}
/* payments — FIVE distinct status colours (each text/bg >=4.5, all five different hues) */
.pl .prow{grid-template-columns:minmax(0,1fr) 104px 92px}
.pl .ptitle2{display:block;min-width:0}
.pl .st.succeeded{background:var(--grnbg);color:#0f5132;border-color:var(--grnln)}
.pl .st.pending{background:var(--ambbg);color:#7a4a00;border-color:var(--ambln)}
.pl .st.refunded{background:var(--blubg);color:#123f74;border-color:var(--bluln)}
.pl .st.failed{background:var(--redbg);color:#8a1a16;border-color:var(--redln)}
.pl .st.disputed{background:#efe3fb;color:#5b1897;border-color:#d3b8f2}
.pl .pfoot{padding:10px 16px;border-top:1px solid var(--line);background:#fafcfb;font-size:12px;color:var(--ink3)}
.pl .pfoot.topline{border-top:0;border-bottom:1px solid var(--line)}
.pl .locked{font-style:italic}
.pl .acts{display:flex;gap:8px;flex-wrap:wrap;margin-left:auto}
.pl .sbtn{border:1px solid var(--line);background:var(--card);border-radius:9px;padding:7px 12px;font:inherit;font-size:12.5px;font-weight:700;color:var(--ink2);cursor:pointer;min-height:34px;white-space:nowrap}
.pl .sbtn:hover:not(:disabled){background:#f6faf8}
.pl .sbtn:disabled{opacity:.45;cursor:not-allowed}
.pl .sbtn.go{background:#12301f;border-color:#12301f;color:#fff}
.pl .sbtn.go:hover:not(:disabled){background:#1b4630}
.pl .sbtn.danger{color:var(--red);border-color:var(--redln)}
.pl .sbtn.danger:hover:not(:disabled){background:var(--redbg)}
.pl .rowbtn{border:1px solid var(--line);background:var(--card);border-radius:8px;padding:5px 10px;font:inherit;font-size:11.5px;font-weight:700;color:var(--red);cursor:pointer;min-height:32px;white-space:nowrap}
.pl .rowbtn:hover:not(:disabled){background:var(--redbg)}
.pl .rowbtn:disabled{opacity:.4;cursor:not-allowed;color:var(--ink3)}
.pl .scrim{position:fixed;inset:0;background:rgba(9,24,17,.42);display:flex;align-items:flex-start;justify-content:center;padding:32px 14px;z-index:60;overflow:auto}
.pl .modal{background:var(--card);border-radius:16px;width:100%;max-width:620px;box-shadow:0 24px 60px rgba(6,20,13,.34);overflow:hidden}
.pl .mhead{display:flex;align-items:center;gap:10px;padding:14px 18px;border-bottom:1px solid var(--line)}
.pl .mhead h3{margin:0;font-size:16px;overflow-wrap:anywhere}
.pl .mclose{margin-left:auto;border:0;background:none;font-size:20px;line-height:1;color:var(--ink3);cursor:pointer;min-height:32px;min-width:32px}
.pl .mbody{padding:16px 18px}
.pl .mfoot{display:flex;gap:9px;align-items:center;padding:13px 18px;border-top:1px solid var(--line);background:#fafcfb;flex-wrap:wrap}
.pl .mfoot .spacer{flex:1 1 auto;min-width:0}
/* 0195 — the add dialog's two kind cards, and the inline note beside a disabled action. New
   elements, so new rules; everything else in these dialogs reuses .lbl/.fld/.hint/.dbtns. */
.pl .kinds{display:grid;gap:9px;margin-top:11px}
.pl .kindcard{display:block;padding:10px 12px;border:1px solid var(--line);border-radius:10px;cursor:pointer;background:#fff}
.pl .kindcard[data-on="1"]{border-color:var(--focus);background:#f4fbf7}
.pl .kindcard[data-disabled="1"]{background:#fafbfa}
.pl .kindcard .t{display:flex;align-items:center;gap:7px;font-size:13px;font-weight:800}
.pl .kindcard .d{display:block;margin-top:4px;font-size:12px;color:var(--ink2);line-height:1.45}
.pl .whynot{font-size:12px;color:var(--ink2)}
.pl .warn{display:block;padding:11px 13px;border-radius:10px;background:var(--ambbg);border:1px solid var(--ambln);color:#6b4400;font-size:12.5px;margin-bottom:13px}
.pl .warn b{display:block;margin-bottom:2px}
.pl .warn.hard{background:var(--redbg);border-color:var(--redln);color:#7d1a16}
.pl .plain{margin:0 0 4px;color:var(--ink2);font-size:13px}
.pl .fld{display:block;margin-bottom:13px}
.pl .fld.lbonly{margin-bottom:6px}
.pl .fld .lb{display:block;font-size:10px;font-weight:800;letter-spacing:.11em;color:var(--ink3);margin-bottom:5px}
.pl .fld input{width:100%;min-width:0;border:1px solid var(--line);border-radius:10px;padding:10px 12px;font:inherit;background:#fbfdfc;color:var(--ink)}
.pl .fld input:focus{outline:2px solid var(--focus);outline-offset:-1px;background:#fff}
.pl .fld .help{display:block;margin-top:5px;font-size:11.5px;color:var(--ink3)}
.pl .mlist{max-height:280px;overflow:auto;border:1px solid var(--line);border-radius:11px}
.pl .mopt{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:center;width:100%;text-align:left;border:0;border-bottom:1px solid var(--line);background:var(--card);padding:10px 13px;font:inherit;color:inherit;cursor:pointer}
.pl .mopt:last-child{border-bottom:0}
.pl .mopt:hover:not(:disabled){background:#f7fbf9}
.pl .mopt[aria-pressed="true"]{background:var(--grnbg)}
.pl .mopt:disabled{opacity:.5;cursor:not-allowed}
.pl .mopt .l2{font-size:11.5px}
.pl .mopt .rt2{display:block;text-align:right;font-size:12px;color:var(--ink2);font-variant-numeric:tabular-nums;white-space:nowrap}
.pl .teams{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:11px;margin-top:6px}
.pl .team{border:1px solid var(--line);border-radius:11px;padding:11px 12px}
.pl .team h5{margin:0 0 3px;font-size:13px}
.pl .team .cap{display:block;font-size:11.5px;color:var(--ink3);margin-bottom:8px}
.pl .spots{display:flex;gap:6px;flex-wrap:wrap}
.pl .spot{border:1px solid var(--line);background:var(--card);border-radius:8px;min-width:34px;min-height:34px;padding:0 8px;font:inherit;font-size:12.5px;font-weight:700;color:var(--ink2);cursor:pointer;font-variant-numeric:tabular-nums}
.pl .spot:hover{background:#f6faf8}
.pl .spot[aria-pressed="true"]{background:#12301f;border-color:#12301f;color:#fff}
.pl .spot.sug{border-color:var(--grn);color:var(--grn)}
.pl .spot.sug[aria-pressed="true"]{background:var(--grn);border-color:var(--grn);color:#fff}
.pl .team .full{display:block;font-size:11.5px;color:var(--ink3);font-style:italic}
.pl .sugnote{display:block;margin-top:9px;font-size:12px;color:var(--ink3)}
.pl .summary{display:block;padding:12px 14px;border-radius:11px;background:var(--grnbg);border:1px solid var(--grnln);color:#0d4a2e;font-size:13px;margin-top:13px}
.pl .summary b{display:block;margin-bottom:3px}
.pl .toast{position:fixed;left:50%;bottom:22px;transform:translateX(-50%);background:#12301f;color:#fff;padding:11px 18px;border-radius:11px;font-size:13.5px;font-weight:600;z-index:80;box-shadow:0 10px 26px rgba(6,20,13,.3);max-width:calc(100vw - 28px)}
@media (max-width:880px){
  .pl .facts{grid-template-columns:repeat(2,minmax(0,1fr))}
  .pl .memgrid{grid-template-columns:repeat(2,minmax(0,1fr))}
}
/* ── THE MATCH ROW DOES NOT SURVIVE A PHONE AS THREE COLUMNS ──────────────────────────────────
   84 + 96 + 84 plus gaps and the card's padding needs about 330px before the name gets anything,
   so at 390 a title like "Ann Richards" was left roughly 60px and set one letter per line. Below
   560 the row becomes TWO LINES: name and date across the top, badge and amount beneath. The team
   column is empty on a mirror row anyway and drops out. */
@media (max-width:559.98px){
  .pl .mrow{grid-template-columns:minmax(0,1fr) auto;row-gap:7px}
  .pl .mrow .c-team{display:none}
  .pl .mrow > :first-child{grid-column:1 / -1}
  .pl .mrow .st{grid-column:1;justify-self:start}
  .pl .mrow .num{grid-column:2;justify-self:end}
}
@media (max-width:640px){
  .pl .livetag{margin-left:0}
  .pl .res{grid-template-columns:minmax(0,1fr) auto;gap:6px 10px}
  .pl .res .c-email{grid-column:1;order:2}
  .pl .res .c-phone{grid-column:1;order:3}
  .pl .res .c-city{display:none}
  .pl .res .rtags{grid-column:2;grid-row:1;order:1}
  .pl .memgrid{grid-template-columns:1fr}
  .pl .mrow{grid-template-columns:minmax(0,1fr) 104px 84px}
  .pl .mrow .c-team{display:none}
  .pl .srow{grid-template-columns:minmax(0,1fr) auto;gap:8px 10px}
  .pl .srow .st.sactive,.pl .srow .st.expired{justify-self:end}
  .pl .srow .rm{grid-column:2;justify-self:end}
  .pl .hrow{grid-template-columns:92px minmax(0,1fr) 96px}
  .pl .hrow .c-until{display:none}
  .pl .prow{grid-template-columns:minmax(0,1fr) 88px 80px}
  .pl .idtags{margin-left:0}
  .pl .acts{margin-left:0;width:100%}
  .pl .modal{max-width:none}
}

/* ── CREDIT ADJUSTMENT (Phase 27). Deliberately NOT alarm-coloured: this is a routine, logged,
   reversible-by-a-second-adjustment action, and dressing it in red would teach people to ignore
   red. The friction that matters is the required reason and the stated consequence, not the paint. */
.pl .credpanel{padding:0 0 13px}
.pl .credpanel h3{margin:0;padding:12px 14px;font-size:10.5px;font-weight:800;letter-spacing:.12em;color:var(--ink3);border-bottom:1px solid var(--line)}
.pl .credbal{margin:11px 14px 0;font-size:13px;color:var(--ink2)}
.pl .credbal b{font-size:17px;font-weight:800;color:var(--ink);font-variant-numeric:tabular-nums}
.pl .credlock{margin:8px 14px 0;font-size:11.5px;line-height:1.5;color:var(--ink3);background:#f4f7f5;border:1px solid var(--line);border-radius:8px;padding:8px 10px}
.pl .credrow{display:flex;gap:9px;margin:10px 14px 0;flex-wrap:wrap}
.pl .credf{display:flex;flex-direction:column;gap:4px;min-width:140px}
.pl .credf.grow{flex:1;min-width:200px}
.pl .credf span{font-size:10px;font-weight:800;letter-spacing:.09em;color:var(--ink3)}
/* --line, NOT --line2. The .pl palette above defines --line and has never defined --line2; this
   line arrived from MatchPanel, which does. An undefined custom property makes the whole border
   shorthand invalid at computed-value time (NO BACKTICKS IN THIS COMMENT: it lives inside the CSS
   template literal below, and one here is a parse error), so it fell back to border-style:none and
   these two inputs rendered with NO BORDER AT ALL — measured live as border-width 0px. They are
   the only place in Clubhouse that moves money and they looked like static text. Ryan: "Need to
   outline the boxes for credits so its clear you make edits there you cant tell where you type". */
.pl .credf input{border:1px solid var(--line);border-radius:9px;padding:9px 11px;font:inherit;font-size:13.5px;background:#fff;min-height:40px;width:100%}
.pl .credf input:focus{outline:2px solid var(--focus);outline-offset:-1px;background:#fff}
.pl .credf input:disabled{background:var(--bg);color:var(--ink3);border-color:var(--line)}
.pl .credf input:disabled{background:#f4f7f5;color:var(--ink3);cursor:not-allowed}
.pl .credf input:focus{outline:2px solid var(--focus);outline-offset:-1px}
.pl .credconseq{margin:10px 14px 0;font-size:13px;line-height:1.5;color:var(--ink);background:#eef7f1;border:1px solid #a9d3ba;border-radius:9px;padding:9px 11px;font-weight:600}
.pl .crederrs{list-style:none;margin:8px 14px 0;padding:0;display:flex;flex-direction:column;gap:4px}
.pl .crederrs li{font-size:11.5px;line-height:1.45;color:#7a2a12;background:#fdf3ef;border:1px solid #e6c3b6;border-radius:8px;padding:7px 10px}
.pl .credacts{display:flex;align-items:center;gap:10px;margin:11px 14px 0;flex-wrap:wrap}
.pl .credbtn{border:1px solid #10603f;background:var(--grn,#146c43);color:#fff;border-radius:9px;padding:0 16px;min-height:40px;font:inherit;font-weight:700;cursor:pointer}
.pl .credbtn:disabled{opacity:.45;cursor:not-allowed}
.pl .credcap{font-size:11px;color:var(--ink3)}
.pl .credres{margin:10px 14px 0;font-size:12px;line-height:1.5;border-radius:9px;padding:9px 11px;border:1px solid var(--line);background:#f4f7f5}
.pl .credres b{font-weight:800;letter-spacing:.04em}
.pl .credres[data-verdict="LANDED"]{background:#eef7f1;border-color:#a9d3ba;color:#14512f}
.pl .credres[data-verdict="FAILED"],.pl .credres[data-verdict="NOT APPLIED"]{background:#fbeeec;border-color:#e6b7b0;color:#8a2018}
.pl .credres[data-verdict="UNKNOWN"],.pl .credres[data-verdict="ABORTED"]{background:#fdf8ee;border-color:#dcbc71;color:#6b4a09}
@media (max-width:560px){.pl .credrow{flex-direction:column}.pl .credf,.pl .credf.grow{min-width:0;width:100%}}
/* ── PLAYER LOOKUP 2.0 (Figma 22546:45) ─────────────────────────────────────────────────────────── */
.pl .p2-card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px 20px;margin-bottom:16px;min-width:0}
.pl .p2-chead{display:flex;align-items:center;gap:10px;margin-bottom:10px}
.pl .p2-chead h3{margin:0;font-size:15px;font-weight:700;color:var(--ink);letter-spacing:0}
.pl .p2-chead > :last-child:not(h3){margin-left:auto}
.pl .p2-btn{border:1px solid var(--line);background:#fff;border-radius:9px;padding:0 14px;min-height:38px;font:inherit;font-size:13px;font-weight:600;color:var(--ink);cursor:pointer;white-space:nowrap}
.pl .p2-btn:hover:not(:disabled){background:#f6faf8}
.pl .p2-btn:disabled{opacity:.45;cursor:not-allowed}
.pl .p2-btn.dark{background:#12301f;border-color:#12301f;color:#fff}
.pl .p2-btn.dark:hover:not(:disabled){background:#1b4630}
.pl .p2-btn.sm{min-height:34px;padding:0 12px;font-size:12.5px}
.pl .p2-link{background:none;border:0;padding:0;font:inherit;font-size:12.5px;font-weight:700;color:var(--grn);cursor:pointer;text-align:left}
.pl .p2-muted{margin:6px 0 0;font-size:12.5px;color:var(--ink3);line-height:1.5}
.pl .p2-muted.pad{padding:14px 0}
.pl .p2-bad{margin:6px 0 0;font-size:12.5px;color:var(--red)}
.pl .p2-line{margin:2px 0 0;font-size:13.5px;color:var(--ink)}
.pl .p2-note{margin:8px 0 0;font-size:12.5px;color:var(--ink2);line-height:1.45}
.pl .p2-note.amber{color:var(--amb)}
.pl .p2-pill{display:inline-block;font-size:11.5px;font-weight:600;padding:3px 10px;border-radius:999px;background:#f0f4f2;color:var(--ink2);white-space:nowrap}
.pl .p2-pill.amber{background:#fdf0cf;color:#8a5600}
.pl .p2-pill.green{background:var(--grnbg);color:var(--grn)}

/* header */
.pl .p2-top{display:flex;align-items:flex-start;gap:16px;flex-wrap:wrap}
.pl .p2-ava{flex:0 0 auto;width:60px;height:60px;border-radius:50%;background:#12301f;color:#fff;display:flex;align-items:center;justify-content:center;font-size:26px;font-weight:700}
.pl .p2-who{flex:1 1 320px;min-width:0}
.pl .p2-nameline{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.pl .p2-nameline h2{margin:0 6px 0 0;font-size:26px;font-weight:700;letter-spacing:-.02em;overflow-wrap:anywhere}
.pl .p2-chip{display:inline-block;font-size:12px;font-weight:600;padding:3px 10px;border-radius:999px;background:#eef1ee;color:var(--ink2);white-space:nowrap}
.pl .p2-chip.member{background:var(--blubg);color:var(--blu)}
.pl .p2-chip.warn{background:var(--ambbg);color:var(--amb)}
.pl .p2-chip.bad{background:var(--redbg);color:var(--red)}
.pl .p2-facts{display:flex;flex-wrap:wrap;gap:4px 0;margin-top:6px;font-size:13px;color:var(--ink3)}
.pl .p2-facts > span{overflow-wrap:anywhere}
.pl .p2-facts > span + span::before{content:"·";margin:0 8px;color:#b7c2bc}
.pl .p2-tick{color:var(--grn);font-weight:700}
.pl .p2-acts{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-left:auto}
.pl .p2-menuwrap{position:relative}
.pl .p2-menu{position:absolute;right:0;top:calc(100% + 6px);z-index:30;min-width:200px;background:#fff;border:1px solid var(--line);border-radius:12px;box-shadow:0 12px 32px rgba(16,36,29,.14);padding:6px;display:flex;flex-direction:column}
.pl .p2-menu button{background:none;border:0;text-align:left;font:inherit;font-size:13px;padding:9px 10px;border-radius:8px;cursor:pointer;color:var(--ink)}
.pl .p2-menu button:hover:not(:disabled){background:#f2f6f4}
.pl .p2-menu button:disabled{opacity:.45;cursor:not-allowed}
.pl .p2-menu button.bad{color:var(--red)}
.pl .p2-menu hr{border:0;border-top:1px solid var(--line);margin:4px 0}

/* stat strip */
.pl .p2-stats{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));margin-top:18px;padding-top:16px;border-top:1px solid var(--line)}
.pl .p2-stat{display:flex;flex-direction:column;gap:2px;min-width:0;padding:0 16px;border-left:1px solid var(--line)}
.pl .p2-stat:first-child{padding-left:0;border-left:0}
.pl .p2-stat .k{font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--ink3)}
.pl .p2-stat .v{font-size:20px;font-weight:700;color:var(--ink);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.pl .p2-stat .s{font-size:12px;color:var(--ink3);overflow-wrap:anywhere}
.pl .p2-alert{margin:16px 0 0;padding:10px 14px;border-radius:10px;background:#fdf3d8;color:#7a5200;font-size:13px}

/* main grid */
.pl .p2-main{display:grid;grid-template-columns:minmax(0,1fr) 360px;gap:16px;align-items:start}
.pl .p2-left,.pl .p2-right{min-width:0}
.pl .p2-right > *{margin-bottom:16px}
.pl .p2-left .panel{border-radius:14px}
.pl .p2-main .panel .ptitle{background:#fff;border-bottom:0;padding:16px 20px 6px}
.pl .p2-main .panel .ptitle h3{font-size:15px;font-weight:700;letter-spacing:0;color:var(--ink)}
.pl .p2-main .panel .nomem{padding:4px 20px 16px}
.pl .p2-main .panel .pfoot{padding:10px 20px}

/* match table */
.pl .p2-tabs{display:flex;gap:7px;flex-wrap:wrap;margin-bottom:10px}
.pl .p2-tabs .chip{background:#eef1ee;border-color:transparent}
.pl .p2-tabs .chip.on{background:#12301f;color:#fff}
.pl .p2-table{display:block}
.pl .p2-tr{display:grid;grid-template-columns:150px minmax(0,1fr) 150px minmax(110px,170px) 92px;gap:12px;align-items:center;padding:11px 4px;border-top:1px solid var(--line);cursor:pointer}
.pl .p2-tr:hover:not(.p2-th){background:#f8fbf9}
.pl .p2-tr:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}
.pl .p2-th{cursor:default;border-top:0;padding-top:4px;padding-bottom:6px;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--ink3)}
.pl .p2-tr .c-when{font-size:13px;color:var(--ink3);font-variant-numeric:tabular-nums}
.pl .p2-tr .c-match{min-width:0}
.pl .p2-tr .c-match b{display:block;font-size:13.5px;font-weight:600;overflow-wrap:anywhere}
.pl .p2-tr .c-match small{display:block;font-size:12px;color:var(--ink3);overflow-wrap:anywhere}
.pl .p2-tr .c-match small.l3{color:var(--amb)}
.pl .p2-tr .c-paid{font-size:13px;color:var(--ink);overflow-wrap:anywhere}
.pl .p2-tr .c-go{display:flex;justify-content:flex-end;align-items:center;gap:6px}
.pl .p2-tr.unf .c-when,.pl .p2-tr.unf .c-match b,.pl .p2-tr.unf .c-paid{color:var(--ink3)}
.pl .p2-chev{border:0;background:none;font-size:20px;line-height:1;color:var(--ink3);cursor:pointer;min-width:28px;min-height:32px}
.pl .p2-chev:disabled{opacity:.3;cursor:not-allowed}
.pl .p2-st{display:inline-block;font-size:12px;font-weight:600;padding:3px 10px;border-radius:999px;white-space:nowrap;background:#f0f4f2;color:var(--ink2)}
.pl .p2-st.played{background:var(--grnbg);color:var(--grn)}
.pl .p2-st.upcoming{background:var(--blubg);color:var(--blu)}
.pl .p2-st.player_cancelled{background:var(--ambbg);color:var(--amb)}
.pl .p2-st.club_cancelled{background:#eef1f8;color:#4a539a}
.pl .p2-st.both_cancelled{background:#fdeccd;color:#8a4b00}
.pl .p2-st.noshow{background:var(--redbg);color:var(--red)}
.pl .p2-st.unfinished{background:#eef0ee;color:#6b7570}
.pl .p2-mh .showmore{width:100%;margin:10px 0 0}

/* right column cards */
.pl .p2-bigmoney{margin:4px 0 0;font-size:30px;font-weight:700;letter-spacing:-.02em;color:var(--ink);font-variant-numeric:tabular-nums}
.pl .credpanel.p2-card{padding:18px 20px}
.pl .credpanel .p2-chead h3{padding:0;border:0;font-size:15px;font-weight:700;letter-spacing:0;color:var(--ink)}
.pl .p2-credform{margin-top:6px}
.pl .p2-credform .credrow,.pl .p2-credform .credlock,.pl .p2-credform .credconseq,.pl .p2-credform .crederrs,.pl .p2-credform .credacts,.pl .credpanel .credres{margin-left:0;margin-right:0}
.pl .p2-credform .credf,.pl .p2-credform .credf.grow{min-width:0;flex:1 1 100%}
.pl .p2-strikes .strikebar,.pl .p2-strikes .row{padding-left:20px;padding-right:20px}
.pl .p2-right .panel{margin-bottom:16px}
.pl .p2-right .srow{grid-template-columns:minmax(0,1fr) auto;gap:6px 10px}
.pl .p2-right .srow .rm{grid-column:2;justify-self:end}
.pl .p2-plist{margin-top:8px;border-top:1px solid var(--line)}
.pl .p2-prow{padding:8px 0;border-bottom:1px solid var(--line)}
.pl .p2-ptitle{font-size:13px;font-weight:600;overflow-wrap:anywhere}
.pl .p2-psub{font-size:11.5px;color:var(--ink3);margin-top:2px}
.pl .p2-plist > .p2-psub{padding-top:8px}

/* more card */
.pl .p2-more{padding:4px 20px}
.pl .p2-mrow + .p2-mrow{border-top:1px solid var(--line)}
.pl .p2-mhead{display:grid;grid-template-columns:190px minmax(0,1fr) auto;gap:16px;align-items:center;width:100%;background:none;border:0;padding:14px 0;font:inherit;text-align:left;cursor:pointer;color:var(--ink)}
.pl .p2-mhead .t{font-size:14px;font-weight:700}
.pl .p2-mhead .sum{font-size:13px;color:var(--ink3);overflow-wrap:anywhere}
.pl .p2-mhead .go{font-size:12.5px;font-weight:700;color:var(--grn);white-space:nowrap}
.pl .p2-mbody{padding:0 0 16px}
.pl .p2-mbody .panel,.pl .p2-mbody .mmr{margin-bottom:12px}
.pl .p2-inner .p2-innerhead{display:flex;padding:0 0 10px}
.pl .p2-inner .acts{margin-left:0}
.pl .p2-inner .row{padding-left:0;padding-right:0}
.pl .p2-staff-facts{display:flex;gap:20px;flex-wrap:wrap;margin:0 0 12px;font-size:13px;color:var(--ink2)}
.pl .p2-staff-facts b{font-weight:600;color:var(--ink3);margin-right:6px}

@media (max-width:1100px){
  .pl .p2-stats{grid-template-columns:repeat(3,minmax(0,1fr));row-gap:14px}
  .pl .p2-stat:nth-child(3n+1){padding-left:0;border-left:0}
}
@media (max-width:899.98px){
  .pl .p2-main{grid-template-columns:minmax(0,1fr)}
  .pl .p2-acts{margin-left:0;width:100%}
}
@media (max-width:700px){
  .pl .p2-card{padding:16px}
  .pl .p2-more{padding:2px 16px}
  .pl .p2-ava{width:46px;height:46px;font-size:20px}
  .pl .p2-nameline h2{font-size:22px}
  .pl .p2-stats{grid-template-columns:repeat(2,minmax(0,1fr))}
  .pl .p2-stat,.pl .p2-stat:nth-child(3n+1){padding:0 12px;border-left:1px solid var(--line)}
  .pl .p2-stat:nth-child(2n+1){padding-left:0;border-left:0}
  .pl .p2-th{display:none}
  .pl .p2-tr{grid-template-columns:minmax(0,1fr) auto;gap:4px 10px;padding:12px 0}
  .pl .p2-tr .c-match{grid-column:1;grid-row:1}
  .pl .p2-tr .c-go{grid-column:2;grid-row:1 / span 2}
  .pl .p2-tr .c-when{grid-column:1;grid-row:2;font-size:12px}
  .pl .p2-tr .c-st{grid-column:1;grid-row:3}
  .pl .p2-tr .c-paid{grid-column:1;grid-row:4}
  .pl .p2-mhead{grid-template-columns:minmax(0,1fr) auto;gap:4px 12px}
  .pl .p2-mhead .sum{grid-column:1 / -1;grid-row:2}
  .pl .p2-mhead .go{grid-column:2;grid-row:1}
  /* THE SHARED MATCH PANEL COVERS THE WHOLE PHONE. Host-side only; the panel itself is unchanged. */
  .pl .gpanel{width:100vw}
}
`;
