"use client";

/* MEMBERS — the Retool MEMBERSHIPS page, rebuilt. Figma: 9TgSk4sYqq4nNoTH73wRRs, page "Clubhouse ·
 * Members", frames 1 (page + panel), 2 (member price), 4 (end confirm), 5 (two-fact result) and 6
 * (search). Frame 3 (email members) is NOT built: no path can send to exactly the filter on screen —
 * Clubhouse has no mail provider and the backend's Email Members goes to every ACTIVE row in every
 * city. Frame 1's "Keep membership" is NOT built: the backend has no admin resume.
 *
 * Every rule is in src/lib/membersPageModel.ts; this file draws and calls routes.
 *
 * READS: /api/membership/members (list, search, CSV, city settings), /api/membership/members/{id}
 * (Stripe, last charge, comment author), /api/lookup/{env}?id= (the live player read).
 * WRITES, each with its own server-side grant: change price and end (EDIT MEMBERSHIPS, the existing
 * Player Lookup routes), comment (EDIT MEMBERSHIPS), member price and strike fine (admin only), strike
 * remove (MANAGE PLAYERS, the existing route — switched off here, see STRIKE_BACKEND_FIX_LIVE).
 *
 * Plain <style>, not styled-jsx, and NO BACKTICKS anywhere inside the CSS string. */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "@/lib/supabase";
import WarsawMembers from "./WarsawMembers"; // it draws with this file's parts; both are only used at render
import { useAuth, canEditMemberships, canManagePlayers, isOpsAdmin } from "@/lib/useAuth";
import { FULL_EDITOR_ENV } from "@/lib/matchEnv";
import { envBadge } from "@/lib/matchEnvBadge";
import { centsFromDollars, dollarsFromCents, priceRefusal, endRefusal } from "@/lib/membershipAdminModel";
import { strikeControl, strikeReasonLabel, removalEffect, STRIKE_LIMIT } from "@/lib/playerLookupModel";
import { PAST_DUE_END } from "@/lib/endMembershipWords";
import { attemptsLabel, failureReason, stripeLine as stripePastDueLine, type PastDue } from "@/lib/pastDue";
import {
  TABS, dayCT, dateCT, usd, trimPct, strikesLabel, scheduledEnd, endConfirmCopy, pageList, rangeLabel,
  membersStrikeControl, commentRefusal, planPriceRefusal, strikeFineRefusal, strikeFineTaxLine,
  factsFromVerdict, twoFacts, strikeRemoveFacts, finalCharge, finalChargeLine, STRIKE_BACKEND_FIX_LIVE, STRIKE_REMOVE_OFF_REASON, SEARCH_MIN, COMMENT_MAX,
  ALL_CITIES, CANCEL_COL_TABS, LOW_PLAN_MAX_DOLLARS, type CityPill,
  type Tab, type Chip, type NextCell, type Fact, type Sort, type SortKey, type PersonTag,
} from "@/lib/membersPageModel";

const usd0 = (cents: number) => `$${Math.round(cents / 100).toLocaleString("en-US")}`;

const ENV = FULL_EDITOR_ENV;
const CITY_KEY = "members.city";
const WARSAW_KEY = "WAW";

export async function authFetch(path: string, init?: RequestInit): Promise<Response> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  return fetch(path, { ...init, headers: { ...(init?.headers ?? {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" }, cache: "no-store" });
}

/* ── shapes the routes return ───────────────────────────────────────────────────────────────── */
export type ViewRow = {
  membershipId: number; userId: number; city: string; cityName: string; slug: string | null;
  name: string; email: string | null; phone: string | null; status: string; priceDollars: number | null;
  activationDate: string | null; canceledAt: string | null; cancelReason: string | null; comment: string | null; suspendedTo: string | null;
  strikePoints: number; absentOwed: number; chip: Chip; next: NextCell; days: number | null;
  duration: string; listPrice: string | null; paidCents: number | null; hasComment: boolean;
  tag: PersonTag; custom: boolean;
  /** MatchDay's own status (the mirror's), before the Stripe correction; the write checks use it. */
  mirrorStatus?: string; pastDue?: PastDue | null;
  /** Warsaw only: a BLIK month, and dates already printed in the member's own time zone. */
  blik?: boolean; sinceLabel?: string; cancelLabel?: string;
};
type Settings = {
  city: string; planCents: number | null; taxRatePct: number | null; fineCents: number | null;
  payingCount: number; errors: string[];
};
type ListRes = {
  mode: "list"; city: string; cityName: string; tab: Tab; counts: Record<Tab, number>; confinedTo: string | null;
  atRisk?: { members: number; planCents: number; dueCents: number; lowPlan: number; staffLeftOut: number } | null;
  pills: { all: number; cities: CityPill[] }; payingCount: number; settings: Settings | null; syncedAt: string | null;
  source: string; page: number; pages: number; total: number; rows: ViewRow[]; sort: Sort;
};
type SearchRes = { mode: "search"; q: string; summary: string; rows: ViewRow[]; syncedAt: string | null; page: number; pages: number; total: number; sort: Sort | null };
type Extras = {
  subscriptionId: string | null;
  stripe: { found: boolean; status: string | null; cancelAtPeriodEnd: boolean | null; cancelAt: string | null; currentPeriodEnd: string | null; unitAmount: number | null; card: string | null; error: string | null };
  lastPaid: { cents: number; at: string } | null;
  stored: { failedAt?: string | null; failedAmountCents?: number | null; nextRetryAt?: string | null; cancelAt?: string | null; cancelAtPeriodEnd?: boolean | null; currentPeriodEnd?: string | null; endReadAt?: string | null } | null;
  comment: { text: string | null; by: string | null; at: string | null };
};
export type StrikeLog = { id: number | null; userMatchId: number | null; penaltyPoint: number; active: boolean; reason: string | null; matchName: string | null; when: string | null; hoursBefore: number | null };
export type Profile = {
  membership: { id: number | null; statusRaw: string | null; stripeSubscriptionId: string | null; price: number | null; canceledAt: string | null; renews: string | null } | null;
  strikes: { activeCount: number; isSuspended: boolean; suspendedTo: string | null; expiredAt: string | null; logs: StrikeLog[] };
};
export type Result = { title: string; facts: Fact[]; allGood: boolean; note?: string };

export default function MembersView() {
  const { appUser } = useAuth();
  const canMember = canEditMemberships(appUser);   // courtesy only — every route re-checks
  const isAdmin = isOpsAdmin(appUser);       // courtesy only — the city routes re-check
  const canManage = canManagePlayers(appUser);      // courtesy only — the strikes route re-checks (MANAGE PLAYERS)
  const badge = envBadge(ENV);

  const [city, setCity] = useState<string>(ALL_CITIES);   // remembered per viewer below; All cities by default
  const [tab, setTab] = useState<Tab>("current");
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState<Sort | null>(null);        // null: the tab's own default order
  const [qSort, setQSort] = useState<Sort | null>(null);      // null: search relevance order
  const [qPage, setQPage] = useState(1);
  const [list, setList] = useState<ListRes | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState("");
  const [search, setSearch] = useState<SearchRes | null>(null);
  const [sel, setSel] = useState<ViewRow | null>(null);
  const [dlg, setDlg] = useState<null | "plan" | "fine">(null);
  const [result, setResult] = useState<Result | null>(null);
  const reqRef = useRef(0);
  /* WARSAW: its own members, money and routes (WarsawMembers). `warsaw` is null until its route answers and while
   * the MatchDay backend does not have it yet, and then there is no button. The US page never waits for it. */
  const [onWarsaw, setOnWarsaw] = useState(false);
  const [warsaw, setWarsaw] = useState<number | null>(null);
  useEffect(() => {
    let on = true;
    authFetch(`/api/membership/warsaw?env=${ENV}&status=1`).then(async (r) => {
      const j = await r.json().catch(() => null);
      if (on && r.ok && j?.live) setWarsaw(j.count as number); else if (on) setOnWarsaw(false);
    }).catch(() => { if (on) setOnWarsaw(false); });
    return () => { on = false; };
  }, []);

  useEffect(() => { try { const c = window.localStorage.getItem(CITY_KEY); if (c === WARSAW_KEY) setOnWarsaw(true); else if (c) setCity(c); } catch { /* storage blocked */ } }, []);

  const load = useCallback(async (fresh = false) => {
    const my = ++reqRef.current;
    setLoading(true); setLoadErr(null);
    try {
      const r = await authFetch(`/api/membership/members?env=${ENV}&city=${encodeURIComponent(city)}&tab=${tab}&page=${page}${sortQs(sort)}${fresh ? "&fresh=1" : ""}`);
      const j = await r.json();
      if (my !== reqRef.current) return;
      if (!r.ok) { setLoadErr(j.error ?? `HTTP ${r.status}`); return; }
      const lr = j as ListRes;
      setList(lr);
      if (lr.confinedTo && lr.confinedTo !== city) setCity(lr.confinedTo);
      // A remembered city with no Current members has no pill; fall back to All cities rather than
      // show a selection nobody can see.
      else if (!lr.confinedTo && city !== ALL_CITIES && !lr.pills.cities.some((c) => c.identifier === city)) pickCity(ALL_CITIES);
    } catch (e) { if (my === reqRef.current) setLoadErr(e instanceof Error ? e.message : String(e)); }
    finally { if (my === reqRef.current) setLoading(false); }
  }, [city, tab, page, sort]);
  useEffect(() => { void load(); }, [load]);

  // SEARCH — every city, every status; the picker does not move (frame 6).
  useEffect(() => {
    const t = q.trim();
    if (t.length < SEARCH_MIN) { setSearch(null); return; }
    const h = setTimeout(async () => {
      const r = await authFetch(`/api/membership/members?env=${ENV}&city=${encodeURIComponent(city)}&q=${encodeURIComponent(t)}&page=${qPage}${sortQs(qSort)}&settings=0`);
      const j = await r.json().catch(() => ({}));
      if (r.ok) setSearch(j as SearchRes); else setLoadErr(j.error ?? `HTTP ${r.status}`);
    }, 250);
    return () => clearTimeout(h);
  }, [q, city, qPage, qSort]);
  // A new search text starts on its first page.
  useEffect(() => { setQPage(1); }, [q]);

  function pickWarsaw() {
    setOnWarsaw(true); setSel(null);
    try { window.localStorage.setItem(CITY_KEY, WARSAW_KEY); } catch { /* storage blocked */ }
  }
  function pickCity(c: string) {
    setOnWarsaw(false); setCity(c); setPage(1); setSel(null);
    try { window.localStorage.setItem(CITY_KEY, c); } catch { /* storage blocked */ }
  }
  const searchFresh = !!search && search.q === q.trim() && search.page === qPage;
  const searching = q.trim().length >= SEARCH_MIN;
  const isAll = city === ALL_CITIES;
  const cityName = list?.city === city ? list.cityName : isAll ? "All US cities" : city;
  const s = list?.settings ?? null;

  const downloadCsv = async () => {
    const what = searching ? `q=${encodeURIComponent(q.trim())}${sortQs(qSort)}` : `tab=${tab}${sortQs(sort)}`;
    const r = await authFetch(`/api/membership/members?env=${ENV}&city=${encodeURIComponent(city)}&${what}&format=csv&settings=1`);
    if (!r.ok) { setLoadErr((await r.json().catch(() => ({}))).error ?? `CSV failed (HTTP ${r.status})`); return; }
    const blob = await r.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${searching ? "members-search" : `members-${isAll ? "all-cities" : city}-${tab}`}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };

  const afterWrite = (res: Result) => { setResult(res); void load(true); };

  const cityButtons = (
    <div className="mbr-pills" role="tablist" aria-label="City" data-testid="members-cities">
      {list && !list.confinedTo && (
        <button role="tab" aria-selected={isAll && !onWarsaw} className={`mbr-tab${isAll && !onWarsaw ? " on" : ""}`} data-testid="city-ALL" onClick={() => pickCity(ALL_CITIES)}>
          All US cities<span>{list.pills.all.toLocaleString()}</span>
        </button>
      )}
      {(list?.pills.cities ?? []).map((c) => (
        <button key={c.identifier} role="tab" aria-selected={city === c.identifier && !onWarsaw} className={`mbr-tab${city === c.identifier && !onWarsaw ? " on" : ""}`}
          data-testid={`city-${c.identifier}`} onClick={() => pickCity(c.identifier)}>
          {c.name}<span>{c.count.toLocaleString()}</span>
        </button>
      ))}
      {!list && <span className="mbr-tab">Loading cities…</span>}
      {list && !list.confinedTo && warsaw != null && <>
        <span className="mbr-div" aria-hidden />
        <button role="tab" aria-selected={onWarsaw} className={`mbr-tab${onWarsaw ? " on" : ""}`} data-testid="city-WAW" onClick={pickWarsaw}>
          Warsaw<span>{warsaw.toLocaleString()}</span>
        </button>
      </>}
    </div>
  );
  if (onWarsaw && warsaw != null) return <WarsawMembers cityButtons={cityButtons} onCount={setWarsaw} />;

  return (
    <div className="mbr" data-testid="members-page">
      <style>{CSS}</style>
      <div className="mbr-main">
        <div className="mbr-head">
          <h1>Members</h1>
          {badge && <span className="mbr-env" title="Every read and write on this page goes to this environment">{badge.label}</span>}
          <span className="mbr-sp" />
          <button className="mbr-btn" data-testid="members-csv" onClick={downloadCsv} disabled={!list || loading}>Download CSV</button>
        </div>

        {/* CITY PILLS — each count is that city's Current tab count (cityPills). A confined account
          * gets its own city only, and no All cities. Scrolls sideways at phone width. */}
        {cityButtons}

        <div className="mbr-settings" data-testid="members-settings">
          {!isAll && <><div className="mbr-set">
            <div className="mbr-k">MEMBER PRICE</div>
            <div className="mbr-v">{s?.planCents != null ? `${usd(s.planCents)}/mo` : "—"}
              {isAdmin && s?.planCents != null && <button className="mbr-link" data-testid="edit-plan" onClick={() => setDlg("plan")}>Edit</button>}
            </div>
            <div className="mbr-sub">{s?.taxRatePct ? `plus ${trimPct(s.taxRatePct)}% tax · ` : ""}new signups only</div>
          </div>
          <div className="mbr-set">
            <div className="mbr-k">STRIKE FINE</div>
            <div className="mbr-v">{s?.fineCents != null ? `$${(s.fineCents / 100).toFixed(s.fineCents % 100 ? 2 : 0)}` : "—"}
              {isAdmin && s?.fineCents != null && <button className="mbr-link" data-testid="edit-fine" onClick={() => setDlg("fine")}>Edit</button>}
            </div>
            <div className="mbr-sub" data-testid="fine-tax">{strikeFineTaxLine(s?.taxRatePct ?? null)}</div>
          </div></>}
          {isAll && <div className="mbr-sub">Member price and strike fine are set per city. Pick a city to see or edit them.</div>}
          <span className="mbr-sp" />
          <div className="mbr-set">
            <div className="mbr-k">MEMBERS</div>
            <div className="mbr-v" data-testid="members-paying">{list && list.city === city ? list.payingCount.toLocaleString() : "—"}</div>
            <div className="mbr-sub">paying this month{list && list.city === city ? ` · ${list.cityName}` : ""}</div>
          </div>
          {s?.errors?.length ? <div className="mbr-err" role="alert">Could not read {s.errors.join("; ")}</div> : null}
        </div>

        <div className="mbr-tabs">
          {TABS.map((t) => (
            <button key={t.tab} className={`mbr-tab${tab === t.tab && q.trim().length < SEARCH_MIN ? " on" : ""}`} data-testid={`tab-${t.tab}`}
              onClick={() => { setTab(t.tab); setPage(1); setSort(null); setQ(""); }}>
              {t.label}<span>{list ? list.counts[t.tab].toLocaleString() : "…"}</span>
            </button>
          ))}
          <span className="mbr-sp" />
          <input className="mbr-search" data-testid="members-search" value={q} onChange={(e) => setQ(e.target.value)}
            placeholder="Search all US cities: name, email or phone" aria-label="Search members in every city" />
        </div>

        {loadErr && <div className="mbr-err" role="alert">{loadErr}</div>}

        {searching ? (
          <div className="mbr-card" data-testid="search-results">
            {/* ONLY RESULTS FOR THE TEXT ON SCREEN ARE CLICKABLE. While a new search is in flight the
              * old hits are not shown: clicking one opened the previous query's member. */}
            <div className="mbr-qline" data-testid="search-summary">{searchFresh ? search!.summary : "Searching…"}</div>
            {searchFresh && search!.rows.length === 0 && <div className="mbr-empty">No member matches “{q.trim()}” in any city.</div>}
            {searchFresh && search!.rows.length > 0 && (
              <MembersTable rows={search!.rows} sort={search!.sort} sel={sel} onSel={setSel} showCity pickedCity={city} rowTestId="search-hit"
                onSort={(k) => { setQSort(nextSort(search!.sort, k)); setQPage(1); }}
                page={search!.page} pages={search!.pages} total={search!.total} onPage={setQPage} />
            )}
            <div className="mbr-note">Search always covers every city and every status. Clicking a result opens their panel without changing the city you&apos;re on.</div>
          </div>
        ) : (
          <div className="mbr-card" data-testid="members-table">
            {list && list.tab === "pastdue" && list.atRisk && (
              <div className="mbr-qline" data-testid="past-due-at-risk">
                <b>At risk: {usd0(list.atRisk.planCents)}/mo in plans</b> · {usd0(list.atRisk.dueCents)} due incl. tax · {list.atRisk.members.toLocaleString()} member{list.atRisk.members === 1 ? "" : "s"}, {list.atRisk.lowPlan.toLocaleString()} on a $1 plan
                {list.atRisk.staffLeftOut ? ` · ${list.atRisk.staffLeftOut} staff left out` : ""}
              </div>
            )}
            {list && list.rows.length === 0 && <div className="mbr-empty" data-testid="members-empty">No members on this tab in {isAll ? "any city" : cityName}.</div>}
            {list && list.rows.length > 0 && (
              <MembersTable rows={list.rows} sort={list.sort} sel={sel} onSel={setSel} rowTestId="member-row"
                cityCol={list.city === ALL_CITIES} cancelCols={CANCEL_COL_TABS.includes(list.tab)} lowPlanTag={list.tab === "pastdue" || list.tab === "retriesended"}
                onSort={(k) => { setSort(nextSort(list.sort, k)); setPage(1); }}
                page={list.page} pages={list.pages} total={list.total} onPage={setPage} />
            )}
          </div>
        )}
        <p className="mbr-fine">
          {isAll ? "All US cities shows each price in whole dollars with no Custom price chip, because the city plan prices are only read for a picked city. " : ""}
          {list?.source === "mirror" ? `From our copy of MatchDay's member list, synced ${list.syncedAt ? `${dayCT(list.syncedAt)} ${new Date(list.syncedAt).toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" })} CT` : "at an unknown time"}. ` : list ? "Read live from the staging member list. " : ""}
          The list knows prices in whole dollars only; a member at the city plan&apos;s dollars is shown at the plan price, and the panel shows each member&apos;s exact amount.
          {" "}Paid since start is every membership charge for this membership, tax included, less refunds and chargebacks. Staff marks @playmatchday.com accounts, which do not count as paying. @matchday.com accounts are fake players and are left out entirely.
        </p>
      </div>

      {sel && <MemberPanel key={sel.membershipId} row={sel} canMember={canMember} canManage={canManage} onClose={() => setSel(null)} onResult={afterWrite} />}

      {dlg === "plan" && s && <PlanDialog city={city} cityName={cityName} settings={s} currentMembers={list?.counts.current ?? 0} onClose={() => setDlg(null)} onResult={(r) => { setDlg(null); afterWrite(r); }} />}
      {dlg === "fine" && s && <FineDialog city={city} cityName={cityName} settings={s} onClose={() => setDlg(null)} onResult={(r) => { setDlg(null); afterWrite(r); }} />}
      {result && <ResultDialog r={result} onClose={() => setResult(null)} />}
    </div>
  );
}

export const sortQs = (s: Sort | null) => (s ? `&sort=${s.key}&dir=${s.dir}` : "");
/** A click on the sorted column flips it; a click on another sorts it ascending. */
export const nextSort = (cur: Sort | null, key: SortKey): Sort => (cur?.key === key ? { key, dir: cur.dir === "asc" ? "desc" : "asc" } : { key, dir: "asc" });

type Col = { key: SortKey; label: string; cls: string; w: string };
const COL: Record<SortKey, Col> = {
  member: { key: "member", label: "Member", cls: "c-m", w: "minmax(180px,2.6fr)" },
  city: { key: "city", label: "City", cls: "c-c", w: "minmax(80px,1fr)" },
  phone: { key: "phone", label: "Phone", cls: "c-p", w: "minmax(100px,1.2fr)" },
  since: { key: "since", label: "Since", cls: "c-s", w: "minmax(84px,1fr)" },
  duration: { key: "duration", label: "Duration", cls: "c-d", w: "minmax(64px,.8fr)" },
  price: { key: "price", label: "Price", cls: "c-r", w: "minmax(60px,.7fr)" },
  next: { key: "next", label: "Next payment", cls: "c-n", w: "minmax(96px,1.2fr)" },
  paid: { key: "paid", label: "Paid since start", cls: "c-y", w: "minmax(84px,1fr)" },
  strikes: { key: "strikes", label: "Strikes", cls: "c-k", w: "minmax(52px,.6fr)" },
  canceled: { key: "canceled", label: "Cancel date", cls: "c-x", w: "minmax(84px,1fr)" },
  reason: { key: "reason", label: "Cancel reason", cls: "c-why", w: "minmax(96px,1.3fr)" },
  comment: { key: "comment", label: "Comment", cls: "c-cm", w: "minmax(110px,1.6fr)" },
};
/** City only in All cities. On Cancelling and Past, the three cancel columns go on the end and Phone
 *  goes (still in the panel and the CSV) so the rest are not squeezed (Ryan, 2026-11-16). */
function columnsFor(cityCol: boolean, cancelCols: boolean): Col[] {
  const keys: SortKey[] = ["member", ...(cityCol ? ["city" as const] : []), ...(cancelCols ? [] : ["phone" as const]),
    "since", "duration", "price", "next", "paid", "strikes", ...(cancelCols ? ["canceled" as const, "reason" as const, "comment" as const] : [])];
  return keys.map((k) => COL[k]);
}

/* ═══ THE TABLE — every tab and the search results alike ════════════════════════════════════════
 * Sorting and paging happen on the server over the whole tab or search; this draws one page. */
export function MembersTable({ rows, sort, sel, onSel, onSort, page, pages, total, onPage, showCity, pickedCity, rowTestId, cityCol = false, cancelCols = false, lowPlanTag = false, leaveOut }: {
  rows: ViewRow[]; sort: Sort | null; sel: ViewRow | null; onSel: (r: ViewRow) => void; onSort: (k: SortKey) => void;
  page: number; pages: number; total: number; onPage: (p: number) => void; showCity?: boolean; pickedCity?: string; rowTestId: string;
  cityCol?: boolean; cancelCols?: boolean; lowPlanTag?: boolean; leaveOut?: SortKey;
}) {
  const cols = columnsFor(cityCol, cancelCols).filter((c) => c.key !== leaveOut);
  const grid = { gridTemplateColumns: cols.map((c) => c.w).join(" ") };
  const cell = (r: ViewRow, k: SortKey) => {
    switch (k) {
      case "member": return (
        <span key={k} className="c-m">
          <span className="mbr-nm"><b>{r.name}</b>
            {r.tag && <span className={`mbr-chip ${r.tag === "Staff" ? "staff" : "test"}`} data-testid="person-tag">{r.tag}</span>}
            {r.blik && <span className="mbr-chip warn" data-testid="blik-chip">BLIK month</span>}
            {r.chip && <ChipView c={r.chip} />}
            {lowPlanTag && r.priceDollars != null && r.priceDollars <= LOW_PLAN_MAX_DOLLARS && <span className="mbr-chip info" data-testid="low-plan">$1 plan</span>}
            {r.custom && r.chip?.label !== "Custom price" && <span className="mbr-chip info">Custom price</span>}
            {showCity && <span className={`mbr-chip ${r.city === pickedCity ? "city" : "info"}`} data-testid="search-city">{r.cityName}</span>}
            {r.hasComment && !cancelCols && <span title="Has a comment">💬</span>}
          </span>
          <small>{r.email ?? "—"}</small>
        </span>);
      case "city": return <span key={k} className="c-c" data-testid="city-cell">{r.cityName}</span>;
      case "phone": return <span key={k} className="c-p">{r.phone ?? "—"}</span>;
      case "since": return <span key={k} className="c-s">{r.sinceLabel ?? dateCT(r.activationDate)}</span>;
      case "duration": return <span key={k} className="c-d">{r.duration}</span>;
      case "price": return <span key={k} className="c-r">{r.listPrice ?? "—"}</span>;
      case "next": return <span key={k} className={`c-n t-${r.next.tone}`}>{r.next.main}{r.next.sub && <small>{r.next.sub}</small>}</span>;
      case "paid": return <span key={k} className={`c-y${r.paidCents ? "" : " dim"}`}>{r.paidCents != null ? usd(r.paidCents) : "—"}</span>;
      case "strikes": return <span key={k} className={`c-k${r.strikePoints > 0 ? " hot" : " dim"}`}>{strikesLabel(r.strikePoints)}</span>;
      case "canceled": return <span key={k} className={`c-x${r.canceledAt ? "" : " dim"}`} data-testid="cancel-date">{r.cancelLabel ?? (r.canceledAt ? dateCT(r.canceledAt) : "—")}</span>;
      case "reason": return <span key={k} className={`c-why one${r.cancelReason?.trim() ? "" : " dim"}`} title={r.cancelReason?.trim() || undefined} data-testid="cancel-reason">{r.cancelReason?.trim() || "—"}</span>;
      case "comment": return <span key={k} className={`c-cm one${r.comment?.trim() ? "" : " dim"}`} title={r.comment?.trim() || undefined} data-testid="cancel-comment">{r.comment?.trim() || "—"}</span>;
    }
  };
  return (
    <>
      <div className="mbr-tr mbr-th" style={grid} data-testid="members-head">
        {cols.map((c) => {
          const on = sort?.key === c.key;
          return (
            <button key={c.key} type="button" className={`mbr-sorth ${c.cls}${on ? " on" : ""}`} data-testid={`sort-${c.key}`}
              aria-sort={on ? (sort!.dir === "asc" ? "ascending" : "descending") : "none"} onClick={() => onSort(c.key)}>
              {c.label}<i aria-hidden>{on ? (sort!.dir === "asc" ? "▲" : "▼") : ""}</i>
            </button>
          );
        })}
      </div>
      {rows.map((r) => (
        <button key={r.membershipId} className={`mbr-tr${sel?.membershipId === r.membershipId ? " sel" : ""}`} style={grid} data-testid={rowTestId} onClick={() => onSel(r)}>
          {cols.map((c) => cell(r, c.key))}
        </button>
      ))}
      <div className="mbr-foot" data-testid="members-pager">
        <span data-testid="members-range">{rangeLabel(page, total)}</span>
        <span className="mbr-sp" />
        <button className="mbr-pg" disabled={page <= 1} onClick={() => onPage(page - 1)} aria-label="Previous page">‹ Previous</button>
        {pageList(page, pages).map((n, i) => n == null
          ? <span key={`gap${i}`} className="mbr-gap">…</span>
          : <button key={n} className={`mbr-pg num${n === page ? " on" : ""}`} aria-current={n === page ? "page" : undefined} onClick={() => onPage(n)}>{n}</button>)}
        <button className="mbr-pg" disabled={page >= pages} onClick={() => onPage(page + 1)} aria-label="Next page">Next ›</button>
      </div>
    </>
  );
}

export function ChipView({ c }: { c: NonNullable<Chip> }) {
  return <span className={`mbr-chip ${c.tone}`}>{c.label}</span>;
}

/* ═══ THE MEMBER PANEL (frame 1, right) ═══════════════════════════════════════════════════════ */
function MemberPanel({ row, canMember, canManage, onClose, onResult }: { row: ViewRow; canMember: boolean; canManage: boolean; onClose: () => void; onResult: (r: Result) => void }) {
  const [extras, setExtras] = useState<Extras | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [dlg, setDlg] = useState<null | "price" | "end">(null);
  const [comment, setComment] = useState(row.comment ?? "");
  const [savingComment, setSavingComment] = useState(false);
  const past = row.status.toUpperCase() === "CANCELED";
  const [readKey, setReadKey] = useState(0); // bumped after a strike removal so the panel re-reads the player

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const [p, x] = await Promise.all([
          authFetch(`/api/lookup/${ENV}?id=${row.userId}`).then(async (r) => (r.ok ? r.json() : Promise.reject(new Error((await r.json().catch(() => ({}))).error ?? `player read HTTP ${r.status}`)))),
          authFetch(`/api/membership/members/${row.membershipId}?env=${ENV}`).then(async (r) => (r.ok ? r.json() : Promise.reject(new Error((await r.json().catch(() => ({}))).error ?? `member read HTTP ${r.status}`)))),
        ]);
        if (!live) return;
        setProfile((p.profile ?? p) as Profile);
        setExtras(x as Extras);
        // THE COMMENT BOX IS NEVER FILLED FROM THE PLAYER READ. It comes from the list row, which
        // carries the stored comment whether or not the player read includes this membership.
      } catch (e) { if (live) setErr(e instanceof Error ? e.message : String(e)); }
    })();
    return () => { live = false; };
  }, [row.userId, row.membershipId, readKey]);

  /* IS THIS MEMBERSHIP ON MATCHDAY'S PLAYER RECORD? The price and end routes key their read-back on
   * it, and GET /admin/players/{id} keeps only ACTIVE memberships with an unexpired period. */
  const onRecord = profile?.membership?.id === row.membershipId;
  const exactCents = onRecord ? profile?.membership?.price ?? null : null;
  const cancelling = row.status.toUpperCase() === "ACTIVE" && !!row.canceledAt;
  const pastDue = row.status.toUpperCase() === "PAST_DUE";
  const stripeEnd = extras ? (extras.stripe.found
    ? (extras.stripe.cancelAt ?? (extras.stripe.cancelAtPeriodEnd ? extras.stripe.currentPeriodEnd : null))
    : scheduledEnd(extras.stored ?? undefined)) : null;
  // The current period's end: Stripe's live read, else what the nightly job stored.
  const periodEnd = extras ? (extras.stripe.found ? extras.stripe.currentPeriodEnd : extras.stored?.currentPeriodEnd ?? null) : null;
  const scheduled = extras?.stripe.found ? !!(extras.stripe.cancelAt || extras.stripe.cancelAtPeriodEnd) : false;

  const blocked = !canMember ? "You do not hold EDIT MEMBERSHIPS."
    : !profile ? "Reading the player…"
    : !onRecord ? "MatchDay's player record does not include this membership (it only keeps current paid periods), so it can't be changed from here."
    : null;

  const saveComment = async () => {
    setSavingComment(true);
    try {
      const r = await authFetch(`/api/matchday/${ENV}/memberships/${row.membershipId}/comment`, {
        method: "PUT", body: JSON.stringify({ playerId: row.userId, comment, playerName: row.name, source: "Members" }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { onResult({ title: "Comment not saved", facts: [{ who: "MatchDay", state: "bad", text: j.error ?? `HTTP ${r.status}` }], allGood: false }); return; }
      const f = twoFacts("comment", j.row === "moved" ? "moved" : j.row === "unchanged" ? "unchanged" : "unknown", "absent", null);
      onResult(j.row === "unknown" ? { ...f, note: "MatchDay does not return this membership on the player record, so the saved comment could not be read back. Logged to Change Log as UNKNOWN." } : f);
    } finally { setSavingComment(false); }
  };
  const commentWhy = commentRefusal(comment, row.comment);

  return (
    <aside className="mbr-panel" data-testid="member-panel">
      <div className="mbr-ps">
        <div className="mbr-ph"><h2>{row.name}</h2><span className="mbr-sp" /><button className="mbr-x" onClick={onClose} aria-label="Close">✕</button></div>
        <div className="mbr-sub2">{[row.email, row.phone].filter(Boolean).join(" · ")}</div>
        <div className="mbr-chips">
          {row.tag && <span className={`mbr-chip ${row.tag === "Staff" ? "staff" : "test"}`}>{row.tag}</span>}
          {row.chip && <ChipView c={row.chip} />}
          {row.slug && <span className="mbr-chip muted">{row.slug}</span>}
          <span className="mbr-chip city">{row.cityName}</span>
          <a className="mbr-link" href={`/match-ops/player-lookup?id=${row.userId}`}>Open in Player Lookup →</a>
        </div>
      </div>

      <div className="mbr-ps">
        <div className="mbr-k">MEMBERSHIP</div>
        {err && <div className="mbr-err" role="alert">{err}</div>}
        {cancelling && (
          <div className="mbr-call warn" data-testid="cancel-callout">
            <b>Cancelled in the app on {dayCT(row.canceledAt)}</b>
            <span>
              {/* THE FINAL CHARGE, NOT THE LAST PAID ONE: a Dec 31 end has a Dec 1 renewal still to come. */}
              {finalChargeLine(finalCharge(stripeEnd, periodEnd, extras?.stripe.unitAmount ?? exactCents, extras?.lastPaid ?? null))}
              {" · "}{stripeEnd ? `Ends ${dayCT(stripeEnd)}` : "End date not set yet"}
              {" · "}{stripeLine(extras, scheduled)}
            </span>
          </div>
        )}
        {row.pastDue ? (
          /* STRIPE'S FACTS (lib/pastDue): reason, attempts, the next retry or that retries have ended. */
          <div className="mbr-call bad" data-testid="past-due-callout">
            <b>{row.pastDue.state === "retrying" ? "Payment failed" : "Payment failed, retries ended"} {dayCT(row.pastDue.failedAt)}{row.canceledAt ? " · was cancelling" : ""}</b>
            <span>
              {failureReason(row.pastDue.failureCode)}{row.pastDue.failureCode ? ` (${row.pastDue.failureCode})` : ""}
              {" · "}{attemptsLabel(row.pastDue.attempts)}
              {row.pastDue.amountCents != null ? ` · ${usd(row.pastDue.amountCents)} due` : ""}
              {" · "}{row.pastDue.nextRetryAt ? `Stripe retries ${dayCT(row.pastDue.nextRetryAt)}` : stripePastDueLine(row.pastDue)}
              {row.phone ? <>{" · "}<a className="mbr-link" href={`tel:${row.phone}`}>{row.phone}</a></> : null}
            </span>
          </div>
        ) : pastDue && (
          <div className="mbr-call bad">
            <b>Payment failed{extras?.stored?.failedAt ? ` ${dayCT(extras.stored.failedAt)}` : ""}</b>
            <span>{extras?.stored?.failedAmountCents != null ? `${usd(extras.stored.failedAmountCents)} due` : "Amount not synced"}{extras?.stored?.nextRetryAt ? ` · Stripe retries ${dayCT(extras.stored.nextRetryAt)}` : " · no retry scheduled"}</span>
          </div>
        )}
        <Fact k="Price" v={exactCents != null ? `${usd(exactCents)}/mo (+ tax)` : row.priceDollars != null ? `$${row.priceDollars}/mo (+ tax), whole dollars` : "—"} />
        <Fact k="Member since" v={`${dateCT(row.activationDate)} · ${row.duration}`} />
        <Fact k="Paid since start" v={row.paidCents != null ? `${usd(row.paidCents)} (incl. tax, net of refunds and chargebacks)` : "—"} />
        {past && <Fact k="Ended" v={row.next.main.replace(/^Ended /, "")} />}
        <Fact k="Card" v={!extras ? "…" : extras.stripe.card ?? (extras.stripe.error ? "Stripe unreadable" : "—")} />
        <Fact k="Absent owed" v={row.absentOwed > 0 ? `$${row.absentOwed} · free spots marked no-show` : "—"} />
        {/* OUR INVOICE TABLES FIRST, THEN THE PLAYER READ — staging memberships are in neither of
          * our Stripe tables, and a comp is in neither place because it has no subscription. */}
        <Fact k="Stripe" v={(() => {
          const id = extras?.subscriptionId ?? profile?.membership?.stripeSubscriptionId ?? null;
          if (id) return <a className="mbr-link" href={`https://dashboard.stripe.com/subscriptions/${id}`} target="_blank" rel="noreferrer">{short(id)} ↗</a>;
          return extras && profile ? "No subscription on file" : "…";
        })()} />
      </div>

      <StrikesSection row={row} profile={profile} canManage={canManage}
        onResult={(r) => { setReadKey((k) => k + 1); onResult(r); }} />

      <div className="mbr-ps">
        <div className="mbr-kh"><span className="mbr-k">COMMENT</span><span className="mbr-sp" />
          <span className="mbr-meta">{extras?.comment.by ? `Saved by ${extras.comment.by.split("@")[0]} · ${dayCT(extras.comment.at)}` : row.comment ? "Saved before Clubhouse" : ""}</span>
        </div>
        <textarea className="mbr-ta" data-testid="comment-box" value={comment} maxLength={COMMENT_MAX} rows={3}
          disabled={!canMember || savingComment} onChange={(e) => setComment(e.target.value)} placeholder={canMember ? "Add a note for staff" : "No comment"} />
        {canMember && (
          <div className="mbr-row">
            <span className="mbr-hint">{comment.trim() && commentWhy && comment.trim() !== (row.comment ?? "").trim() ? commentWhy : ""}</span>
            <span className="mbr-sp" />
            <button className="mbr-btn sm" data-testid="comment-save" disabled={!!commentWhy || savingComment} title={commentWhy ?? undefined} onClick={saveComment}>
              {savingComment ? "Saving…" : "Save comment"}
            </button>
          </div>
        )}
      </div>

      {!past && (
        <div className="mbr-ps">
          <div className="mbr-k">ACTIONS</div>
          <div className="mbr-row">
            <button className="mbr-btn grow" data-testid="act-price" disabled={!!blocked} title={blocked ?? undefined} onClick={() => setDlg("price")}>Change price</button>
          </div>
          <button className="mbr-btn danger full" data-testid="act-end" disabled={!!blocked} title={blocked ?? undefined} onClick={() => setDlg("end")}>End membership now</button>
          <p className="mbr-fine">Ending now cancels in Stripe immediately with no refund. To follow the 5th rule, use the app.</p>
          {blocked && profile && <p className="mbr-fine" data-testid="actions-blocked">{blocked}</p>}
        </div>
      )}

      {dlg === "price" && profile?.membership && (
        <PriceDialog row={row} current={profile.membership.price} onClose={() => setDlg(null)} onResult={(r) => { setDlg(null); onResult(r); }} />
      )}
      {dlg === "end" && (
        <EndDialog row={row} cancelling={cancelling} end={stripeEnd} onClose={() => setDlg(null)} onResult={(r) => { setDlg(null); onResult(r); }} />
      )}
    </aside>
  );
}

/* WHAT STRIPE SAID, AND ONLY WHAT IT SAID. "Not scheduled" is a claim about a subscription we read;
 * with no id on file nothing was read, and the line says that instead (staging, or a member with no
 * paid invoice in our tables). NO REASON IS GIVEN FOR "not scheduled": since the Nov 13 2026 backend
 * release an in-app cancel reaches Stripe at once (Ryan), so for a new cancel it is an anomaly, and for
 * an older one it was the old next-invoice rule. Saying which would be a guess. */
function stripeLine(extras: Extras | null, scheduled: boolean): string {
  if (!extras) return "reading Stripe…";
  if (!extras.subscriptionId) return "Stripe not checked (no subscription id on file)";
  if (extras.stripe.error) return "Stripe unreadable";
  if (!extras.stripe.found) return `Stripe has no subscription ${extras.subscriptionId}`;
  return scheduled ? "Stripe scheduled ✓" : "Stripe not scheduled";
}

const short = (id: string) => (id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-3)}` : id);

export function Fact({ k, v }: { k: string; v: React.ReactNode }) {
  return <div className="mbr-fact"><span>{k}</span><b>{v}</b></div>;
}

/* ── STRIKES — the list, with Remove behind STRIKE_BACKEND_FIX_LIVE and MANAGE PLAYERS ──────────────
 * Remove goes through the existing strikes route (the one Player Lookup uses): MANAGE PLAYERS, a
 * required reason, and the route's own read-back. Off when the switch is off; the route refuses then
 * too, before any MatchDay call. */
export function StrikesSection({ row, profile, canManage, onResult, day = dayCT }: { row: ViewRow; profile: Profile | null; canManage: boolean; onResult: (r: Result) => void; day?: (iso: string | null) => string }) {
  const st = profile?.strikes;
  const logs = (st?.logs ?? []).filter((l) => l.penaltyPoint > 0 || l.active);
  const [pending, setPending] = useState<StrikeLog | null>(null);
  return (
    <div className="mbr-ps" data-testid="strikes">
      <div className="mbr-kh"><span className="mbr-k">STRIKES</span><span className="mbr-sp" />
        <span className="mbr-meta">{st ? `${st.activeCount} of ${STRIKE_LIMIT}${st.expiredAt && st.activeCount > 0 ? ` · resets ${day(st.expiredAt)}` : ""}${st.isSuspended && st.suspendedTo ? ` · suspended to ${day(st.suspendedTo)}` : ""}` : strikesLabel(row.strikePoints)}</span>
      </div>
      {!profile && <div className="mbr-fine">Reading strikes…</div>}
      {profile && logs.length === 0 && <div className="mbr-fine">No strikes.</div>}
      {logs.map((l, i) => {
        const ctl = membersStrikeControl(strikeControl({ id: l.id, penaltyPoint: l.penaltyPoint, active: l.active }, st?.expiredAt ?? null));
        const why = l.reason ? strikeReasonLabel(l.reason) : "Strike";
        const blocked = !ctl.enabled ? ctl.why : !canManage ? "Removing a strike needs MANAGE PLAYERS" : null;
        return (
          <div key={l.id ?? i} className="mbr-strike" data-testid="strike-row">
            <span className="mbr-who"><b>{why}{l.hoursBefore != null && l.reason === "CANCEL_W_IN_SOME_HOURS" ? ` (${fmtHours(l.hoursBefore)} before)` : ""}</b>
              <small>{[l.matchName, l.when ? dateCT(l.when) : null].filter(Boolean).join(" · ")}</small></span>
            <span className="mbr-sp" />
            <b className="mbr-pts">+{l.penaltyPoint}</b>
            <button className="mbr-link" data-testid="strike-remove" disabled={!ctl.enabled || !canManage} title={blocked ?? undefined}
              onClick={() => setPending(l)}>{ctl.label}</button>
          </div>
        );
      })}
      {!STRIKE_BACKEND_FIX_LIVE && logs.length > 0 && <p className="mbr-fine" data-testid="strike-off">{STRIKE_REMOVE_OFF_REASON}</p>}
      {pending && st && (
        <StrikeRemoveDialog row={row} log={pending} activeCount={st.activeCount} isSuspended={st.isSuspended}
          onClose={() => setPending(null)} onResult={(r) => { setPending(null); onResult(r); }} />
      )}
    </div>
  );
}

function StrikeRemoveDialog({ row, log, activeCount, isSuspended, onClose, onResult }: {
  row: ViewRow; log: StrikeLog; activeCount: number; isSuspended: boolean; onClose: () => void; onResult: (r: Result) => void;
}) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const eff = removalEffect(activeCount, log.penaltyPoint, isSuspended, STRIKE_LIMIT);
  const go = async () => {
    if (!reason.trim() || log.id == null) return;
    setBusy(true);
    try {
      const r = await authFetch(`/api/matchday/${ENV}/strikes/${log.id}`, {
        method: "DELETE",
        body: JSON.stringify({ playerId: row.userId, userMatchId: log.userMatchId, reason: reason.trim(), playerName: row.name, source: "Members" }),
      });
      const j = await r.json().catch(() => ({}));
      onResult(strikeRemoveFacts(r.ok, j));
    } finally { setBusy(false); }
  };
  return (
    <Modal title={`Remove ${row.name}'s strike?`} onClose={onClose} testid="strike-dialog">
      <div className="mbr-box">{eff.sentence}</div>
      <label className="mbr-lbl">Reason (required)</label>
      <input className="mbr-in" data-testid="strike-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why this penalty is being reversed" autoFocus />
      {!reason.trim() && <p className="mbr-fine" data-testid="strike-why">A reason is required.</p>}
      <div className="mbr-acts"><button className="mbr-btn" onClick={onClose}>Keep it</button>
        <button className="mbr-btn dark" data-testid="strike-go" disabled={!reason.trim() || busy} onClick={go}>{busy ? "Removing…" : "Remove strike"}</button></div>
    </Modal>
  );
}
const fmtHours = (h: number) => { const m = Math.round(h * 60); return `${Math.floor(m / 60)}h ${m % 60}m`; };

/* ═══ DIALOGS ═══════════════════════════════════════════════════════════════════════════════════ */
export function Modal({ title, children, onClose, testid }: { title: string; children: React.ReactNode; onClose: () => void; testid: string }) {
  return (
    <div className="mbr-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="mbr-modal" role="dialog" aria-modal="true" aria-label={title} data-testid={testid}>
        <h3>{title}</h3>
        {children}
      </div>
    </div>
  );
}

/** Change one member's price — the existing Player Lookup route and its two-fact read-back. */
function PriceDialog({ row, current, onClose, onResult }: { row: ViewRow; current: number | null; onClose: () => void; onResult: (r: Result) => void }) {
  const [v, setV] = useState(current != null ? dollarsFromCents(current) : "");
  const [busy, setBusy] = useState(false);
  const cents = centsFromDollars(v);
  const why = cents == null ? "Enter dollars and cents, like 59.00." : priceRefusal({ id: row.membershipId, statusRaw: row.mirrorStatus ?? row.status, stripeSubscriptionId: null, canceledAt: row.canceledAt, price: current }, cents);
  const go = async () => {
    if (why || cents == null) return;
    setBusy(true);
    try {
      const r = await authFetch(`/api/matchday/${ENV}/memberships/${row.membershipId}/price`, { method: "PATCH", body: JSON.stringify({ playerId: row.userId, cents, playerName: row.name, source: "Members" }) });
      const j = await r.json().catch(() => ({}));
      onResult(r.ok ? factsFromVerdict("price", j, { cents }) : { title: "Price not changed", facts: [{ who: "MatchDay", state: j.ambiguous ? "unknown" : "bad", text: j.error ?? `HTTP ${r.status}` }], allGood: false });
    } finally { setBusy(false); }
  };
  return (
    <Modal title={`${row.name}'s price`} onClose={onClose} testid="price-dialog">
      <label className="mbr-lbl">Monthly price before tax</label>
      <input className="mbr-in" data-testid="price-input" value={v} onChange={(e) => setV(e.target.value)} inputMode="decimal" autoFocus />
      <div className="mbr-box">From the next charge. The current month is not re-charged or refunded (Stripe proration off).</div>
      <p className="mbr-fine" data-testid="price-why">{v.trim() ? why ?? `Sends ${cents} cents.` : ""}</p>
      <div className="mbr-acts"><button className="mbr-btn" onClick={onClose}>Cancel</button>
        <button className="mbr-btn dark" data-testid="price-go" disabled={!!why || busy} onClick={go}>{busy ? "Saving…" : "Save price"}</button></div>
    </Modal>
  );
}

/** End now — frame 4. A reason is required; immediate, no refund, said in words. */
export const END_REASONS = ["Requested by player", "Moving", "Duplicate membership", "Payment issue", "Staff account", "Removed for conduct"];
function EndDialog({ row, cancelling, end, onClose, onResult }: { row: ViewRow; cancelling: boolean; end: string | null; onClose: () => void; onResult: (r: Result) => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const why = endRefusal({ id: row.membershipId, statusRaw: row.mirrorStatus ?? row.status, stripeSubscriptionId: null, canceledAt: row.canceledAt, price: null }, reason);
  const go = async () => {
    if (why) return;
    setBusy(true);
    try {
      const r = await authFetch(`/api/matchday/${ENV}/memberships/${row.membershipId}/end`, { method: "POST", body: JSON.stringify({ playerId: row.userId, reason: reason.trim(), playerName: row.name, source: "Members" }) });
      const j = await r.json().catch(() => ({}));
      onResult(r.ok ? factsFromVerdict("end", j, { reason }) : { title: "Membership not ended", facts: [{ who: j.stripeRefused ? "Stripe" : "MatchDay", state: j.ambiguous ? "unknown" : "bad", text: j.error ?? `HTTP ${r.status}` }], allGood: false });
    } finally { setBusy(false); }
  };
  return (
    <Modal title={`End ${row.name}'s membership now?`} onClose={onClose} testid="end-dialog">
      <div className="mbr-box bad">{endConfirmCopy(row.name, cancelling, end)}</div>
      {(row.status.toUpperCase() === "PAST_DUE" || row.pastDue) && <div className="mbr-box bad" data-testid="end-pastdue">{PAST_DUE_END}</div>}
      <label className="mbr-lbl">Reason (required)</label>
      <input className="mbr-in" data-testid="end-reason" list="mbr-end-reasons" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Pick or type a reason" autoFocus />
      <datalist id="mbr-end-reasons">{END_REASONS.map((x) => <option key={x} value={x} />)}</datalist>
      {!reason.trim() && <p className="mbr-fine" data-testid="end-why">A reason is required.</p>}
      <div className="mbr-acts"><button className="mbr-btn" onClick={onClose}>Keep it</button>
        <button className="mbr-btn dangerfill" data-testid="end-go" disabled={!!why || busy} onClick={go}>{busy ? "Ending…" : "End now"}</button></div>
    </Modal>
  );
}

/** City member price — frame 2. New signups only. */
function PlanDialog({ city, cityName, settings, currentMembers, onClose, onResult }: { city: string; cityName: string; settings: Settings; currentMembers: number; onClose: () => void; onResult: (r: Result) => void }) {
  const [v, setV] = useState(settings.planCents != null ? dollarsFromCents(settings.planCents) : "");
  const [busy, setBusy] = useState(false);
  const cents = centsFromDollars(v);
  const why = planPriceRefusal(cents, settings.planCents);
  const go = async () => {
    if (why || cents == null) return;
    setBusy(true);
    try {
      const r = await authFetch(`/api/matchday/${ENV}/memberships/city/${city}/price`, { method: "POST", body: JSON.stringify({ cents }) });
      const j = await r.json().catch(() => ({}));
      onResult(r.ok && j.facts ? j.facts : { title: "Member price not changed", facts: [{ who: "MatchDay", state: j.ambiguous ? "unknown" : "bad", text: j.error ?? `HTTP ${r.status}` }], allGood: false });
    } finally { setBusy(false); }
  };
  return (
    <Modal title={`${cityName} member price`} onClose={onClose} testid="plan-dialog">
      <label className="mbr-lbl">Monthly price before tax</label>
      <input className="mbr-in" data-testid="plan-input" value={v} onChange={(e) => setV(e.target.value)} inputMode="decimal" autoFocus />
      <div className="mbr-box">New signups only. The {currentMembers.toLocaleString()} current members keep their price. To change one member, use Change price on their panel.</div>
      <p className="mbr-fine">Was {settings.planCents != null ? usd(settings.planCents) : "—"}{settings.taxRatePct ? ` · plus ${trimPct(settings.taxRatePct)}% tax` : ""} · changes the Stripe plan for {cityName}</p>
      {v.trim() && why && <p className="mbr-fine bad" data-testid="plan-why">{why}</p>}
      <div className="mbr-acts"><button className="mbr-btn" onClick={onClose}>Cancel</button>
        <button className="mbr-btn dark" data-testid="plan-go" disabled={!!why || busy} onClick={go}>{busy ? "Saving…" : "Save price"}</button></div>
    </Modal>
  );
}

/** City strike fine — whole dollars, $1 to $100, validated here and on the server. */
function FineDialog({ city, cityName, settings, onClose, onResult }: { city: string; cityName: string; settings: Settings; onClose: () => void; onResult: (r: Result) => void }) {
  const [v, setV] = useState(settings.fineCents != null ? String(Math.round(settings.fineCents / 100)) : "");
  const [busy, setBusy] = useState(false);
  const { why } = strikeFineRefusal(v, settings.fineCents);
  const go = async () => {
    if (why) return;
    setBusy(true);
    try {
      const r = await authFetch(`/api/matchday/${ENV}/memberships/city/${city}/strike-fine`, { method: "POST", body: JSON.stringify({ dollars: v.trim() }) });
      const j = await r.json().catch(() => ({}));
      onResult(r.ok && j.facts ? j.facts : { title: "Strike fine not changed", facts: [{ who: "MatchDay", state: j.ambiguous ? "unknown" : "bad", text: j.error ?? `HTTP ${r.status}` }], allGood: false });
    } finally { setBusy(false); }
  };
  return (
    <Modal title={`${cityName} strike fine`} onClose={onClose} testid="fine-dialog">
      <label className="mbr-lbl">Fine in whole dollars</label>
      <input className="mbr-in" data-testid="fine-input" value={v} onChange={(e) => setV(e.target.value)} inputMode="numeric" autoFocus />
      <div className="mbr-box">What a suspended player pays to clear their strikes and suspension. Charged at the amount current when they pay; {strikeFineTaxLine(settings.taxRatePct).split(" · ")[0]}.</div>
      {v.trim() && why && <p className="mbr-fine bad" data-testid="fine-why">{why}</p>}
      <div className="mbr-acts"><button className="mbr-btn" onClick={onClose}>Cancel</button>
        <button className="mbr-btn dark" data-testid="fine-go" disabled={!!why || busy} onClick={go}>{busy ? "Saving…" : "Save fine"}</button></div>
    </Modal>
  );
}

/** Frame 5 — two facts, never one verdict. */
export function ResultDialog({ r, onClose }: { r: Result; onClose: () => void }) {
  return (
    <Modal title={r.title} onClose={onClose} testid="result-dialog">
      {r.facts.map((f) => (
        <div key={f.who} className={`mbr-factbox ${f.state}`} data-testid={`fact-${f.who.toLowerCase()}`} data-state={f.state}>
          <span className="mbr-tick">{f.state === "ok" ? "✓" : f.state === "absent" ? "–" : f.state === "unknown" ? "?" : "✕"}</span>
          <span className="mbr-who"><b>{f.who}</b><small>{f.text}</small></span>
        </div>
      ))}
      <p className="mbr-fine">{r.note ?? (r.allGood ? "Logged to Change Log." : "Logged to Change Log. Anything marked ✕ or ? needs a look by hand.")}</p>
      <div className="mbr-acts"><button className="mbr-btn dark" data-testid="result-done" onClick={onClose}>Done</button></div>
    </Modal>
  );
}

/* ═══ STYLE — frame 1's tokens ═════════════════════════════════════════════════════════════════ */
export const CSS = [
  ".mbr{display:flex;gap:18px;align-items:flex-start;color:#0b2e22;font-size:13px}",
  ".mbr-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:16px}",
  ".mbr-head{display:flex;gap:10px;align-items:center}",
  ".mbr-head h1{font-size:22px;font-weight:700;margin:0}",
  ".mbr-sp{flex:1 1 auto}",
  ".mbr-env{font-size:11px;font-weight:600;background:#fff4cf;color:#8a6a12;border-radius:10px;padding:3px 8px}",
  ".mbr-btn{background:#fff;border:1px solid #e0e0db;border-radius:8px;padding:8px 14px;font-weight:600;font-size:13px;color:#0b2e22;cursor:pointer}",
  ".mbr-btn:disabled{opacity:.45;cursor:not-allowed}",
  ".mbr-btn.dark{background:#063d2c;border-color:#063d2c;color:#fff}",
  ".mbr-btn.danger{border-color:#f0c4bd;color:#a33a2a}",
  ".mbr-btn.dangerfill{background:#a33a2a;border-color:#a33a2a;color:#fff}",
  ".mbr-btn.sm{padding:6px 12px;font-size:12px}",
  ".mbr-btn.grow{flex:1 1 0}",
  ".mbr-btn.full{width:100%}",
  ".mbr-link{background:none;border:0;padding:0;color:#16794a;font-weight:600;font-size:12px;cursor:pointer;text-decoration:none}",
  ".mbr-link:disabled{color:#8aa59a;cursor:not-allowed}",
  ".mbr-settings{display:flex;gap:28px;align-items:center;flex-wrap:wrap;background:#fff;border:1px solid #e0e0db;border-radius:12px;padding:14px 16px}",
  ".mbr-set{display:flex;flex-direction:column;gap:3px}",
  ".mbr-k{font-size:10px;font-weight:600;letter-spacing:.6px;color:#8aa59a}",
  ".mbr-v{font-size:16px;font-weight:700;display:flex;gap:8px;align-items:center}",
  ".mbr-sub{font-size:11px;color:#5d7a6f}",
  ".mbr-sub2{font-size:12px;color:#5d7a6f}",
  ".mbr-tabs{display:flex;gap:6px;align-items:center;flex-wrap:nowrap}",
  ".mbr-pills{display:flex;gap:6px;align-items:center;flex-wrap:nowrap;overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:none;padding-bottom:2px}",
  ".mbr-pills::-webkit-scrollbar{display:none}",
  ".mbr-div{flex:none;width:1px;height:20px;background:#c9d3ce;margin:0 5px}",
  ".mbr-tr>span.one{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
  ".mbr-tab{flex:none;white-space:nowrap;display:flex;gap:6px;align-items:center;background:#fff;border:1px solid #e0e0db;border-radius:20px;padding:7px 12px;font-weight:600;font-size:13px;color:#0b2e22;cursor:pointer}",
  ".mbr-tab span{font-weight:500;font-size:12px;color:#5d7a6f}",
  ".mbr-tab.on{background:#063d2c;border-color:#063d2c;color:#fff}",
  ".mbr-tab.on span{color:#2cdb87}",
  ".mbr-search{flex:0 1 280px;min-width:180px;background:#fff;border:1px solid #e0e0db;border-radius:8px;padding:8px 12px;font-size:13px}",
  ".mbr-search:focus,.mbr-in:focus,.mbr-ta:focus{outline:none;border-color:#2cdb87}",
  ".mbr-card{background:#fff;border:1px solid #e0e0db;border-radius:12px;overflow:hidden;display:flex;flex-direction:column}",
  ".mbr-tr{display:grid;grid-template-columns:minmax(180px,2.6fr) minmax(100px,1.2fr) minmax(84px,1fr) minmax(64px,.8fr) minmax(60px,.7fr) minmax(96px,1.2fr) minmax(84px,1fr) minmax(52px,.6fr);column-gap:12px;align-items:center;padding:12px 16px;border:0;border-top:1px solid #e0e0db;background:#fff;text-align:left;font:inherit;color:inherit;cursor:pointer;width:100%;box-sizing:border-box}",
  ".mbr-tr:hover{background:#f6f8f7}",
  ".mbr-tr.sel{background:#f0fbf5;box-shadow:inset 3px 0 0 #2cdb87}",
  ".mbr-th{background:#eef2ef;border-top:0;padding:8px 16px;cursor:default}",
  ".mbr-sorth{background:none;border:0;padding:2px 0;font:inherit;font-size:10px;line-height:1.25;font-weight:600;letter-spacing:.6px;text-transform:uppercase;color:#8aa59a;cursor:pointer;text-align:left;display:flex;gap:4px;align-items:center;min-width:0}",
  ".mbr-sorth:hover,.mbr-sorth.on{color:#0b2e22}",
  ".mbr-sorth i{font-style:normal;font-size:9px}",
  ".mbr-th:hover{background:#eef2ef}",
  ".mbr-tr>span{display:flex;flex-direction:column;gap:2px;overflow:hidden}",
  ".mbr-tr small,.mbr-who small{font-size:11px;color:#5d7a6f;font-weight:400}",
  ".mbr-tr .c-m small{font-size:12px}",
  ".mbr-tr>span>small,.mbr-tr .mbr-nm b{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}",
  ".mbr-tr>span{min-width:0}",
  ".mbr-nm{display:flex;flex-wrap:wrap;gap:4px 6px;align-items:center;min-width:0}",
  ".mbr-tr .mbr-nm b{flex:0 1 auto;min-width:0}",
  ".mbr-chip.staff{background:#e8e3fb;color:#4b3a9c}.mbr-chip.test{background:#eef2ef;color:#5d7a6f;border:1px dashed #b9c8c0}",
  ".mbr-nm b,.mbr-who b{font-weight:600}",
  ".dim{color:#8aa59a}.hot{color:#a33a2a;font-weight:600}",
  ".t-warn{color:#8a6a12}.t-bad{color:#a33a2a;font-weight:600}.t-muted{color:#5d7a6f}",
  ".mbr-chip{display:inline-block;border-radius:10px;padding:3px 8px;font-size:11px;font-weight:600;white-space:nowrap}",
  ".mbr-chip.warn{background:#fff4cf;color:#8a6a12}.mbr-chip.bad{background:#fdecea;color:#a33a2a}",
  ".mbr-chip.info{background:#e6f4ff;color:#1f5f99}.mbr-chip.muted{background:#eef2ef;color:#5d7a6f}",
  ".mbr-chip.city{background:#e6efea;color:#16794a}",
  ".mbr-foot{display:flex;gap:8px;align-items:center;padding:10px 16px;border-top:1px solid #e0e0db;font-size:12px;color:#5d7a6f}",
  ".mbr-pg{background:none;border:0;font-size:12px;color:#5d7a6f;cursor:pointer;padding:3px 6px;border-radius:6px}",
  ".mbr-pg.num.on{background:#063d2c;color:#fff;font-weight:600}",
  ".mbr-gap{padding:0 2px}",
  ".mbr-pg:disabled{opacity:.35;cursor:default}",
  ".mbr-empty{padding:18px 16px;color:#5d7a6f;border-top:1px solid #e0e0db}",
  ".mbr-qline{padding:12px 16px;font-size:12px;color:#5d7a6f}",
  ".mbr-hit{display:flex;gap:12px;align-items:center;padding:12px 16px;border:0;border-top:1px solid #e0e0db;background:#fff;font:inherit;color:inherit;text-align:left;cursor:pointer;width:100%}",
  ".mbr-hit:hover{background:#f6f8f7}.mbr-hit.sel{background:#f0fbf5}",
  ".mbr-hit .mbr-who{flex:1 1 auto;display:flex;flex-wrap:wrap;gap:2px 6px;align-items:center}",
  ".mbr-hit .mbr-who small{flex-basis:100%;font-size:12px}",
  ".mbr-hnext{font-size:12px;color:#5d7a6f;white-space:nowrap}",
  ".mbr-note{padding:10px 16px 12px;font-size:12px;color:#5d7a6f}",
  ".mbr-fine{font-size:11px;color:#5d7a6f;margin:0}",
  ".mbr-fine.bad{color:#a33a2a}",
  ".mbr-err{background:#fdecea;color:#a33a2a;border-radius:8px;padding:8px 12px;font-size:12px}",
  ".mbr-panel{position:fixed;right:16px;top:76px;bottom:16px;width:min(400px,calc(100vw - 32px));z-index:40;background:#fff;border:1px solid #e0e0db;border-radius:12px;overflow-y:auto;box-shadow:0 12px 32px rgba(6,61,44,.18)}",
  ".mbr-ps{padding:16px 20px;display:flex;flex-direction:column;gap:10px;border-top:1px solid #e0e0db}",
  ".mbr-ps:first-child{border-top:0}",
  ".mbr-ph{display:flex;align-items:center;gap:8px}.mbr-ph h2{font-size:18px;font-weight:700;margin:0}",
  ".mbr-x{background:none;border:0;font-size:14px;color:#5d7a6f;cursor:pointer}",
  ".mbr-chips{display:flex;gap:6px;align-items:center;flex-wrap:wrap}",
  ".mbr-call{border-radius:8px;padding:10px 12px;display:flex;flex-direction:column;gap:2px;font-size:12px}",
  ".mbr-call b{font-size:13px;font-weight:600}",
  ".mbr-call.warn{background:#fff4cf;color:#8a6a12}.mbr-call.bad{background:#fdecea;color:#a33a2a}",
  ".mbr-fact{display:flex;font-size:13px}.mbr-fact>span{width:120px;flex:none;color:#5d7a6f}.mbr-fact>b{font-weight:500}",
  ".mbr-kh{display:flex;align-items:center;gap:8px}",
  ".mbr-meta{font-size:11px;color:#8aa59a}",
  ".mbr-strike{display:flex;align-items:center;gap:8px;background:#f6f8f7;border-radius:8px;padding:10px 12px}",
  ".mbr-strike .mbr-who{display:flex;flex-direction:column;gap:2px}",
  ".mbr-pts{color:#a33a2a;font-weight:700}",
  ".mbr-ta{width:100%;box-sizing:border-box;border:1px solid #e0e0db;border-radius:8px;padding:10px 12px;font:inherit;font-size:13px;resize:vertical}",
  ".mbr-row{display:flex;gap:8px;align-items:center}",
  ".mbr-hint{font-size:11px;color:#a33a2a}",
  ".mbr-scrim{position:fixed;inset:0;background:rgba(6,61,44,.28);display:flex;align-items:center;justify-content:center;z-index:60;padding:16px}",
  ".mbr-modal{background:#fff;border:1px solid #e0e0db;border-radius:14px;padding:22px 24px;width:440px;max-width:100%;display:flex;flex-direction:column;gap:16px;box-sizing:border-box}",
  ".mbr-modal h3{font-size:17px;font-weight:700;margin:0}",
  ".mbr-lbl{font-size:12px;font-weight:600;color:#5d7a6f;margin-bottom:-10px}",
  ".mbr-in{border:1px solid #e0e0db;border-radius:8px;padding:9px 12px;font-size:13px}",
  ".mbr-box{background:#eef2ef;border-radius:8px;padding:10px 12px;font-size:12px}",
  ".mbr-box.bad{background:#fdecea;color:#a33a2a}",
  ".mbr-acts{display:flex;gap:8px;justify-content:flex-end}",
  ".mbr-factbox{display:flex;gap:10px;align-items:center;border-radius:8px;padding:10px 12px;background:#e8f8ef}",
  ".mbr-factbox.bad{background:#fdecea}.mbr-factbox.unknown{background:#fff4cf}.mbr-factbox.absent{background:#eef2ef}",
  ".mbr-factbox .mbr-who{display:flex;flex-direction:column;gap:2px}",
  ".mbr-tick{font-weight:700;color:#16794a;width:12px}.mbr-factbox.bad .mbr-tick{color:#a33a2a}.mbr-factbox.unknown .mbr-tick{color:#8a6a12}",
  "@media (max-width:1100px){.mbr{flex-direction:column}.mbr-main{max-width:none;width:100%}}",
].join("\n");
