"use client";

// REVIEWS 2.0 (Ryan, 2026-12-03). Two tabs, Pulse and Managers, from the Figma page
// "Clubhouse · Reviews 2.0" (Pulse 22396:45, Managers 22398:51).
//
// NOTHING IS AGGREGATED HERE. Every figure comes from GET /api/reviews/pulse, which reads the
// caller's scoped reviews on the server and returns the answer (src/lib/reviewsPulse.ts holds every
// rule). The page this replaces paginated every review ever into the browser; this one receives a
// few kilobytes.
//
// TAB, PERIOD, SCOPE, HEATMAP UNIT, COMMENT TAB, FIELD VIEW AND MANAGER LIVE IN THE URL, so a link
// opens the same view.
//
// ONE PAGE, TWO CALLERS, as before: /city/reviews passes `lockedCity` for a city manager. The lock is
// a label; the scope is decided by /api/reviews from the session.
//
// REPLY MARKS keep the old path: useReviewReplies writes review_replies (RLS-gated), and the server's
// counts are re-read after every mark.

import { createContext, Suspense, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/lib/useAuth";
import { useReviewReplies } from "@/lib/useReviewReplies";

const C = {
  forest: "#0d3b2e", forestDeep: "#072a20", accent: "#35c77f", mint: "#e0f2e7",
  ink: "#12241d", muted: "#6d7b74", muted2: "#9aa8a1", page: "#f4f1ea",
  warnBg: "#fdf1d0", warnInk: "#8a6300", critBg: "#fdeae4", critInk: "#a8391a", critLine: "#f0bda9",
  ok: "#12704a", okBg: "#e3f4ea", line: "#e6e2d8", hair: "#efece4", surface: "#ffffff", chip: "#efede6",
};
const TONE = {
  green: { bg: "#dff3e7", ink: "#12704a", line: "#1f9d5c" },
  amber: { bg: "#fbefc9", ink: "#8a6300", line: "#b8860b" },
  red: { bg: "#fbe3dc", ink: "#b3341a", line: "#c8452b" },
  none: { bg: "#f1efe9", ink: "#9aa8a1", line: "#c9c4b8" },
};
const PILL_GREEN = 4.6, PILL_AMBER = 4.3;
const tone = (a: number | null | undefined) => (a == null ? "none" : a >= PILL_GREEN ? "green" : a >= PILL_AMBER ? "amber" : "red") as keyof typeof TONE;
const PRESETS: [string, string][] = [["this-week", "This week"], ["last-week", "Last week"], ["this-month", "This month"], ["last-month", "Last month"], ["last-90", "Last 90 days"]];

// ── API shapes (src/lib/reviewsPulse.ts) ────────────────────────────────────────────────────────
type Period = { key: string; name: string; from: string; to: string; through: string | null; prevName: string; label: string; unit: "week" | "month" | "days" };
type Stat = { avg: number | null; prevAvg: number | null; change: number | null; reviews: number; matches: number; under: number; trend: (number | null)[]; topIssue: string | null; thin: boolean };
type Place = Stat & { name: string; city: string };
type TagCount = { tag: string; label: string; count: number; issue: boolean };
type Comment = { id: number; stars: number; text: string | null; player: string; field: string; city: string; when: string; manager: string | null; owed: boolean; tags: string[] };
type CTab = "needs" | "all" | "low" | "praise";
type Pulse = {
  kpis: { avg: number | null; prevAvg: number | null; change: number | null; reviews: number; matches: number; perMatch: number | null; hiPct: number | null; hiChangePts: number | null; loPct: number | null; loCount: number; loChangePts: number | null; under: number; underNote: string; comments: number; needReply: number };
  cities: (Place & { fields: Place[] })[];
  heat: { unit: "week" | "month"; cols: { key: string; label: string; partial: boolean }[]; rows: { name: string; city: string; field: string | null; cells: { avg: number | null; reviews: number }[] }[] };
  look: { field: string; city: string; avg: number; change: number | null; why: string }[];
  issues: TagCount[];
  comments: { counts: Record<CTab, number>; tab: CTab; total: number; items: Comment[] };
  sentence: string;
};
type Mgr = Stat & { key: string; name: string; city: string; ranked: boolean; topTag: TagCount | null };
type Managers = {
  kpis: { rated: number; ranked: number; avg: number | null; prevAvg: number | null; change: number | null; best: { key: string; name: string; city: string; avg: number; reviews: number } | null; talk: { key: string; name: string; avg: number; why: string } | null; late: number; lateNote: string };
  ranked: Mgr[]; unranked: Mgr[]; unattributed: { reviews: number; matches: number; avg: number } | null;
};
type Detail = {
  key: string; name: string; city: string; mainField: string; avg: number; prevAvg: number | null; change: number | null; why: string; reviews: number;
  matches: { key: string; when: string; field: string; reviews: number; avg: number }[]; tags: TagCount[]; comments: Comment[]; email: string | null; payWeek: string;
};
type Resp = {
  tab: "pulse" | "managers"; today: string; period: Period; scope: { city: string | null; field: string | null }; locked: boolean;
  universe: string[]; fields: Record<string, string[]>; syncedAt: string | null;
  pulse?: Pulse; managers?: Managers; detail?: Detail | null;
};

/* ONE read of review_replies for the page, shared by every comment card. */
type Replies = ReturnType<typeof useReviewReplies>;
const RepliesCtx = createContext<Replies | null>(null);
function RepliesProvider({ children }: { children: React.ReactNode }) {
  const r = useReviewReplies();
  return <RepliesCtx.Provider value={r}>{children}</RepliesCtx.Provider>;
}

export default function ReviewsClient({ lockedCity = null }: { lockedCity?: string | null } = {}) {
  return (
    <Suspense fallback={<div className="p-8 text-sm" style={{ color: C.muted }}>Loading reviews…</div>}>
      <RepliesProvider><Reviews lockedCity={lockedCity} /></RepliesProvider>
    </Suspense>
  );
}

function Reviews({ lockedCity }: { lockedCity: string | null }) {
  const pathname = usePathname();
  const sp = useSearchParams();
  const tab = sp.get("tab") === "managers" ? "managers" : "pulse";
  const p = sp.get("p") ?? "this-week";
  const city = sp.get("city");
  const field = sp.get("field");
  const heat = sp.get("heat") === "months" ? "months" : "weeks";
  const ctab = (["needs", "all", "low", "praise"].includes(sp.get("ctab") ?? "") ? sp.get("ctab") : "needs") as CTab;
  const flat = sp.get("view") === "fields";
  const mgr = sp.get("mgr");
  const [climit, setClimit] = useState(8);
  const [nonce, setNonce] = useState(0);
  const [data, setData] = useState<Resp | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [share, setShare] = useState(false);

  const set = useCallback((patch: Record<string, string | null>) => {
    const q = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) { if (v == null || v === "") q.delete(k); else q.set(k, v); }
    /* history.replaceState, NOT router.replace: on a prerendered route router.replace to the same
     * path with new search params does not navigate in production (FinanceShell.tsx records the
     * measurement). useSearchParams reacts to replaceState. */
    const qs = q.toString();
    window.history.replaceState(null, "", qs ? `${pathname}?${qs}` : pathname);
  }, [sp, pathname]);

  useEffect(() => { setClimit(8); }, [p, city, field, ctab]);

  useEffect(() => {
    let live = true;
    setLoading(true);
    void (async () => {
      const q = new URLSearchParams({ tab, p, heat, ctab, climit: String(climit) });
      if (city) q.set("city", city);
      if (field) q.set("field", field);
      if (mgr && tab === "managers") q.set("mgr", mgr);
      try {
        const { data: s } = await supabase.auth.getSession();
        const res = await fetch(`/api/reviews/pulse?${q.toString()}`, {
          headers: s.session ? { Authorization: `Bearer ${s.session.access_token}` } : {}, cache: "no-store",
        });
        const j = await res.json().catch(() => ({}));
        if (!live) return;
        if (!res.ok) { setError(j?.error ?? `HTTP ${res.status}`); setLoading(false); return; }
        setData(j as Resp); setError(null); setLoading(false);
      } catch (e) {
        if (live) { setError(e instanceof Error ? e.message : String(e)); setLoading(false); }
      }
    })();
    return () => { live = false; };
  }, [tab, p, city, field, heat, ctab, climit, mgr, nonce]);

  if (!data && loading) return <div className="p-8 text-sm" style={{ color: C.muted }}>Loading reviews…</div>;
  if (!data) return <Err>{error ?? "Could not load reviews."}</Err>;

  const scopeCity = data.scope.city;
  const scopeName = data.scope.field ?? scopeCity ?? "All cities";
  const isCustom = !PRESETS.some(([k]) => k === data.period.key);

  return (
    <div className="min-h-full px-8 pb-12 pt-7" style={{ background: C.page, color: C.ink }}>
      {/* header */}
      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="m-0 text-[30px] font-[800] tracking-[-0.5px]" style={{ color: C.forestDeep }}>Reviews</h1>
          <div className="mt-0.5 text-[13.5px]" style={{ color: C.muted }}>
            {tab === "pulse" ? "Live pulse on every city and field. Pick a period, drill into a city, read what players said." : "How each match manager is rated. Same period and scope as Pulse."}
          </div>
        </div>
        {tab === "managers" && (
          <button type="button" onClick={() => setShare(true)} className="h-[38px] rounded-[10px] border px-4 text-[13px] font-semibold" style={{ background: C.surface, borderColor: C.line, color: C.forest }}>Share leaderboard</button>
        )}
        <div className="flex rounded-[12px] p-1" style={{ background: C.chip }}>
          {PRESETS.map(([k, l]) => (
            <SegBtn key={k} on={data.period.key === k} onClick={() => set({ p: k === "this-week" ? null : k, mgr: null })}>{l}</SegBtn>
          ))}
          {isCustom && <SegBtn on onClick={() => {}}>{data.period.name}</SegBtn>}
        </div>
      </div>

      {/* tabs */}
      <div className="mt-5 flex gap-7">
        {(["pulse", "managers"] as const).map((t) => (
          <button key={t} type="button" onClick={() => set({ tab: t === "pulse" ? null : t })}
            className="pb-1.5 text-[16px] font-semibold" style={{ color: tab === t ? C.forest : C.muted2, borderBottom: `3px solid ${tab === t ? C.accent : "transparent"}` }}>
            {t === "pulse" ? "Pulse" : "Managers"}
          </button>
        ))}
      </div>

      {/* scope */}
      <div className="mt-4 flex flex-wrap items-center gap-2 text-[12.5px]">
        <span style={{ color: C.muted }}>Scope</span>
        {!data.locked && <Crumb on={!scopeCity} onClick={() => set({ city: null, field: null, mgr: null })}>All cities</Crumb>}
        {(data.locked || scopeCity) && !data.locked && <span style={{ color: C.muted2 }}>›</span>}
        {data.locked ? <Crumb on={!data.scope.field} onClick={() => set({ field: null, mgr: null })}>{scopeCity ?? lockedCity}</Crumb> : (
          <CrumbSelect value={scopeCity ?? ""} placeholder="Pick a city" options={data.universe} on={!!scopeCity && !data.scope.field}
            onChange={(v) => set({ city: v || null, field: null, mgr: null })} />
        )}
        {scopeCity && (<>
          <span style={{ color: C.muted2 }}>›</span>
          <CrumbSelect value={data.scope.field ?? ""} placeholder="All fields" options={data.fields[scopeCity] ?? []} on={!!data.scope.field} allLabel="All fields"
            onChange={(v) => set({ field: v || null, mgr: null })} />
        </>)}
        <span className="ml-2" style={{ color: C.muted }}>{data.period.label}</span>
        {data.syncedAt && <span style={{ color: C.muted2 }}>· reviews synced {syncedLabel(data.syncedAt)}</span>}
        {loading && <span style={{ color: C.muted2 }}>· updating…</span>}
      </div>
      {error && <Err>{error}</Err>}
      <ReplyError />

      <div style={{ opacity: loading ? 0.6 : 1, transition: "opacity .15s" }}>
        {tab === "pulse" && data.pulse && (
          <PulseView d={data} pu={data.pulse} scopeName={scopeName} flat={flat} heatUnit={heat} ctab={ctab}
            set={set} onMore={() => setClimit((n) => n + 20)} onMarked={() => setNonce((n) => n + 1)} />
        )}
        {tab === "managers" && data.managers && (
          <ManagersView d={data} m={data.managers} detail={data.detail ?? null} selected={mgr} set={set}
            lockedCity={data.locked} onMarked={() => setNonce((n) => n + 1)} />
        )}
      </div>
      {share && <ShareModal onClose={() => setShare(false)} period={data.period} scope={scopeName} m={data.managers ?? null} />}
    </div>
  );
}

// ── PULSE ────────────────────────────────────────────────────────────────────────────────────────
function PulseView({ d, pu, scopeName, flat, heatUnit, ctab, set, onMore, onMarked }: {
  d: Resp; pu: Pulse; scopeName: string; flat: boolean; heatUnit: "weeks" | "months"; ctab: CTab;
  set: (p: Record<string, string | null>) => void; onMore: () => void; onMarked: () => void;
}) {
  const k = pu.kpis;
  const pct = (x: number | null) => (x == null ? "–" : `${Math.round(x * 100)}%`);
  return (
    <>
      <div className="mt-5 flex items-start gap-3 rounded-[12px] px-5 py-4 text-[14.5px] leading-[1.5]" style={{ background: C.forestDeep, color: "#fff" }}>
        <span className="mt-[2px] shrink-0 rounded-full px-2 py-[1px] text-[10.5px] font-bold tracking-[0.06em]" style={{ background: C.accent, color: C.forestDeep }}>PULSE</span>
        <span data-rv="pulse-line">{pu.sentence}</span>
      </div>

      <div className="mt-4 grid grid-cols-6 gap-3">
        <Kpi label="AVG RATING" value={k.avg == null ? "–" : k.avg.toFixed(2)} change={k.change} sub={k.prevAvg == null ? "nothing to compare" : `vs ${k.prevAvg.toFixed(2)} ${prevWord(d.period)}`} />
        <Kpi label="REVIEWS" value={k.reviews.toLocaleString()} sub={`${k.matches} matches${k.perMatch != null ? ` · ${k.perMatch} per match` : ""}`} />
        <Kpi label="4 TO 5 STARS" value={pct(k.hiPct)} pts={k.hiChangePts} good="up" sub="of reviews" />
        <Kpi label="1 TO 2 STARS" value={pct(k.loPct)} valueTone={k.loPct && k.loPct >= 0.05 ? "red" : undefined} pts={k.loChangePts} good="down" sub={`${k.loCount} reviews`} />
        <Kpi label="MATCHES UNDER 3.5" value={String(k.under)} valueTone={k.under ? "red" : undefined} sub={k.under ? k.underNote : "3+ reviews each"} />
        <Kpi label="COMMENTS" value={String(k.comments)} sub={`${k.needReply} need a reply`} />
      </div>

      <div className="mt-4 grid gap-4" style={{ gridTemplateColumns: "minmax(0,1fr) 440px" }}>
        <div className="flex min-w-0 flex-col gap-4">
          <CityTable d={d} pu={pu} flat={flat} set={set} />
          <Heatmap d={d} pu={pu} unit={heatUnit} set={set} />
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <CommentsPanel d={d} pu={pu} scopeName={scopeName} ctab={ctab} set={set} onMore={onMore} onMarked={onMarked} />
          <Card>
            <h3 className="m-0 text-[16px] font-bold" style={{ color: C.forestDeep }}>Needs a look</h3>
            <div className="mt-0.5 text-[11.5px]" style={{ color: C.muted }}>Fields under 3.5, or down 0.3 or more vs {prevWord(d.period)}. 3+ reviews.</div>
            {pu.look.length === 0 ? <div className="mt-3 text-[13px]" style={{ color: C.ok }}>Nothing under 3.5 or down 0.3 this period.</div> : (
              <div className="mt-2">
                {pu.look.map((x) => (
                  <button key={`${x.city}::${x.field}`} type="button" onClick={() => set({ city: x.city, field: x.field })}
                    className="flex w-full items-start gap-3 border-b py-2.5 text-left last:border-b-0" style={{ borderColor: C.hair }}>
                    <div className="min-w-0 flex-1">
                      <div className="text-[13.5px] font-semibold">{x.field} · {x.city}</div>
                      {x.why && <div className="text-[11.5px]" style={{ color: C.muted }}>{x.why}</div>}
                    </div>
                    <div className="shrink-0 text-[14px] font-bold" style={{ color: TONE[tone(x.avg)].ink }}>
                      {x.avg.toFixed(2)} ★{x.change != null && <span className="ml-1">{arrow(x.change)}{Math.abs(x.change).toFixed(2)}</span>}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}

type SortKey = "name" | "avg" | "change" | "reviews" | "matches" | "under";
function CityTable({ d, pu, flat, set }: { d: Resp; pu: Pulse; flat: boolean; set: (p: Record<string, string | null>) => void }) {
  const [sort, setSort] = useState<{ k: SortKey; desc: boolean }>({ k: "avg", desc: false });
  const sel = d.scope;
  const allFields = useMemo(() => pu.cities.flatMap((c) => c.fields), [pu.cities]);
  const sorted = useMemo(() => {
    const v = (x: Place) => (sort.k === "name" ? x.name : (x[sort.k] as number | null) ?? -99);
    return [...allFields].sort((a, b) => {
      if (a.thin !== b.thin) return a.thin ? 1 : -1;
      const x = v(a), y = v(b);
      const c = typeof x === "string" ? x.localeCompare(y as string) : (x as number) - (y as number);
      return sort.desc ? -c : c;
    });
  }, [allFields, sort]);
  const th = (k: SortKey, l: string) => flat
    ? <button type="button" onClick={() => setSort((s) => ({ k, desc: s.k === k ? !s.desc : k !== "name" && k !== "avg" }))} className="font-semibold">{l}{sort.k === k ? (sort.desc ? " ↓" : " ↑") : ""}</button>
    : l;
  return (
    <Card>
      <div className="flex items-center">
        <h3 className="m-0 flex-1 text-[16px] font-bold" style={{ color: C.forestDeep }}>{flat ? "All fields · click a column to sort" : "By city · tap a city to see its fields"}</h3>
        <MiniSeg value={flat ? "fields" : "cities"} options={[["cities", "Cities"], ["fields", "All fields"]]} onChange={(v) => set({ view: v === "fields" ? "fields" : null })} />
      </div>
      <table className="mt-3 w-full border-collapse text-[13.5px]">
        <thead>
          <tr className="text-left text-[10.5px] tracking-[0.06em]" style={{ color: C.muted }}>
            <th className="py-2 font-semibold">{th("name", flat ? "FIELD" : "CITY")}</th>
            {flat && <th className="py-2 font-semibold">CITY</th>}
            <th className="py-2 font-semibold">{th("avg", "AVG ★")}</th>
            <th className="py-2 font-semibold">{th("reviews", "REVIEWS")}</th>
            <th className="py-2 font-semibold">{th("matches", "MATCHES")}</th>
            <th className="py-2 font-semibold">{th("under", "UNDER 3.5")}</th>
            <th className="py-2 font-semibold">8 WEEKS</th>
            <th className="py-2 font-semibold">TOP ISSUE</th>
          </tr>
        </thead>
        <tbody>
          {flat ? sorted.map((f) => (
            <PlaceTr key={`${f.city}::${f.name}`} x={f} cityCol={f.city} on={sel.city === f.city && sel.field === f.name}
              onClick={() => set({ city: f.city, field: f.name, view: "fields" })} />
          )) : pu.cities.map((c) => {
            const open = sel.city === c.city;
            return [
              <PlaceTr key={c.city} x={c} caret={open ? "▾" : "▸"} strong on={open && !sel.field}
                onClick={() => set(open && !sel.field && !d.locked ? { city: null, field: null } : { city: c.city, field: null })} />,
              ...(open ? c.fields.map((f) => (
                <PlaceTr key={`${c.city}::${f.name}`} x={f} indent on={sel.field === f.name}
                  onClick={() => set({ city: c.city, field: sel.field === f.name ? null : f.name })} />
              )) : []),
            ];
          })}
        </tbody>
      </table>
      {(flat ? sorted : pu.cities.find((c) => c.city === sel.city)?.fields ?? []).some((f) => f.thin) && (
        <div className="mt-2 text-[11.5px]" style={{ color: C.muted }}>Greyed: under 3 reviews this period, left out of Needs a look.</div>
      )}
    </Card>
  );
}

function PlaceTr({ x, onClick, on, caret, strong, indent, cityCol }: { x: Place; onClick: () => void; on?: boolean; caret?: string; strong?: boolean; indent?: boolean; cityCol?: string }) {
  return (
    <tr onClick={onClick} className="cursor-pointer border-t" title={x.thin ? "Under 3 reviews this period" : undefined}
      style={{ borderColor: C.hair, background: on ? "#f5f2ea" : indent ? "#fbfaf6" : undefined, opacity: x.thin ? 0.45 : 1 }}>
      <td className="py-3" style={{ paddingLeft: indent ? 22 : 0 }}>
        {caret && <span className="mr-1.5 inline-block w-2 text-[10px]" style={{ color: C.muted }}>{caret}</span>}
        <span className={strong ? "font-semibold" : ""}>{x.name}</span>
      </td>
      {cityCol !== undefined && <td className="py-3" style={{ color: C.muted }}>{cityCol}</td>}
      <td className="py-3 whitespace-nowrap"><AvgPill avg={x.avg} change={x.change} /></td>
      <td className="py-3">{x.reviews}</td>
      <td className="py-3">{x.matches}</td>
      <td className="py-3 font-semibold" style={{ color: x.under ? TONE.red.ink : C.muted2 }}>{x.under}</td>
      <td className="py-2"><Spark v={x.trend} avg={x.avg} /></td>
      <td className="py-3" style={{ color: x.topIssue ? C.ink : C.muted2 }}>{x.topIssue ?? "None"}</td>
    </tr>
  );
}

function Heatmap({ d, pu, unit, set }: { d: Resp; pu: Pulse; unit: "weeks" | "months"; set: (p: Record<string, string | null>) => void }) {
  const h = pu.heat;
  const word = h.unit === "month" ? "month" : "week";
  return (
    <Card>
      <div className="flex items-center">
        <h3 className="m-0 flex-1 text-[16px] font-bold" style={{ color: C.forestDeep }}>
          {h.unit === "month" ? "Month by month" : "Week by week"} · average stars{d.scope.city ? ` · ${d.scope.city} fields` : ""}
        </h3>
        <MiniSeg value={unit} options={[["weeks", "Weeks"], ["months", "Months"]]} onChange={(v) => set({ heat: v === "months" ? "months" : null })} />
      </div>
      <div className="mt-3 overflow-x-auto">
        <div className="grid gap-1.5 text-[13px]" style={{ gridTemplateColumns: `150px repeat(${h.cols.length}, minmax(64px,1fr))` }}>
          <div />
          {h.cols.map((c) => <div key={c.key} className="pb-1 text-[11px]" style={{ color: C.muted }}>{c.label}{c.partial ? "*" : ""}</div>)}
          {h.rows.map((r) => [
            <div key={`${r.name}-n`} className="flex items-center truncate pr-2 text-[12.5px] font-semibold" title={r.name}>{r.name}</div>,
            ...r.cells.map((cell, i) => {
              const t = TONE[tone(cell.avg)];
              const col = h.cols[i];
              return (
                <button key={`${r.name}-${col.key}`} type="button" disabled={!cell.reviews}
                  title={cell.reviews ? `${r.name}, ${col.label}: ${cell.avg!.toFixed(2)} from ${cell.reviews} reviews` : `${r.name}, ${col.label}: no reviews`}
                  onClick={() => set({ city: r.city, field: r.field, p: col.key, mgr: null })}
                  className="h-[34px] rounded-[6px] text-[12.5px] font-semibold"
                  style={{ background: t.bg, color: t.ink, opacity: col.partial ? 0.6 : 1, cursor: cell.reviews ? "pointer" : "default" }}>
                  {cell.avg == null ? "–" : cell.avg.toFixed(2)}
                </button>
              );
            }),
          ])}
        </div>
      </div>
      <div className="mt-3 text-[11.5px]" style={{ color: C.muted }}>
        Green 4.6+, amber 4.3 to 4.6, red under 4.3. * partial {word}. Click a cell to open that {word}{d.scope.city ? " for that field" : " for that city"}.
      </div>
    </Card>
  );
}

function CommentsPanel({ d, pu, scopeName, ctab, set, onMore, onMarked }: {
  d: Resp; pu: Pulse; scopeName: string; ctab: CTab; set: (p: Record<string, string | null>) => void; onMore: () => void; onMarked: () => void;
}) {
  const c = pu.comments;
  const maxIssue = Math.max(1, ...pu.issues.map((i) => i.count));
  return (
    <Card>
      <div className="flex items-baseline">
        <h3 className="m-0 flex-1 text-[16px] font-bold" style={{ color: C.forestDeep }}>What players said · {scopeName}</h3>
        <span className="text-[11.5px]" style={{ color: C.muted }}>{d.period.name}</span>
      </div>
      <div className="mt-2.5 flex flex-wrap gap-1.5">
        {([["needs", "Needs reply"], ["all", "All"], ["low", "Low ★"], ["praise", "Praise"]] as [CTab, string][]).map(([k, l]) => (
          <button key={k} type="button" onClick={() => set({ ctab: k === "needs" ? null : k })}
            className="rounded-full px-2.5 py-[3px] text-[12px] font-semibold"
            style={ctab === k ? { background: C.forestDeep, color: "#fff" } : { background: C.chip, color: C.ink }}>
            {l} {c.counts[k]}
          </button>
        ))}
      </div>
      {pu.issues.length > 0 && (
        <div className="mt-3">
          <div className="text-[10.5px] font-semibold tracking-[0.06em]" style={{ color: C.muted }}>TOP ISSUES · {d.period.name.toUpperCase()}</div>
          {pu.issues.map((i) => (
            <div key={i.tag} className="mt-1.5 flex items-center gap-2 text-[12.5px]">
              <span className="w-[150px] shrink-0 truncate">{i.label}</span>
              <span className="h-[8px] flex-1 overflow-hidden rounded-full" style={{ background: "#efebe3" }}>
                <span className="block h-full rounded-full" style={{ width: `${(i.count / maxIssue) * 100}%`, background: TONE.red.line }} />
              </span>
              <span className="w-6 text-right font-semibold">{i.count}</span>
            </div>
          ))}
        </div>
      )}
      <div className="mt-3 flex flex-col gap-2.5">
        {c.items.length === 0 && <div className="py-3 text-[13px]" style={{ color: C.muted }}>{ctab === "needs" ? "Nothing waiting on a reply." : "No comments here."}</div>}
        {c.items.map((x) => <CommentCard key={x.id} c={x} onMarked={onMarked} />)}
      </div>
      {c.total > 0 && (
        <div className="mt-3 text-[12.5px] font-semibold" style={{ color: C.ok }}>
          Showing {c.items.length} of {c.total}
          {c.items.length < c.total && <> · <button type="button" onClick={onMore} className="font-semibold underline-offset-2 hover:underline">Show more ›</button></>}
        </div>
      )}
    </Card>
  );
}

/* ONE COMMENT. The actions are the old page's, through the same hook: Mark replied and No reply
 * needed on a comment owed a reply (3 stars or less, no mark), Undo on a marked one. */
function CommentCard({ c, onMarked, showField = true }: { c: Comment; onMarked: () => void; showField?: boolean }) {
  const { appUser } = useAuth();
  const { replies, enabled, noReplyNeededEnabled, setMark, clear } = useContext(RepliesCtx)!;
  const mark = replies.get(c.id);
  const owesReply = c.stars <= 3;
  const t = c.stars <= 2 ? TONE.red : c.stars === 3 ? TONE.amber : TONE.green;
  const bg = c.stars <= 2 ? "#fdf1ed" : c.stars === 3 ? "#fdf8ea" : "#eef8f2";
  const canAct = enabled && !!appUser;
  const badge = mark ? (mark.kind === "replied" ? "REPLIED" : "NO REPLY NEEDED") : owesReply ? "REPLY DUE" : "NO REPLY NEEDED";
  const act = async (fn: () => Promise<void>) => { await fn(); onMarked(); };
  return (
    <div className="rounded-[10px] px-3.5 py-3" style={{ background: bg }}>
      <div className="flex items-center">
        <span className="rounded-full px-2 py-[1px] text-[11px] tracking-[1px]" style={{ background: t.bg, color: t.ink }}>{"★".repeat(c.stars)}{"☆".repeat(5 - c.stars)}</span>
        <span className="ml-auto rounded-full px-2 py-[1px] text-[10px] font-bold tracking-[0.05em]"
          style={badge === "REPLY DUE" ? { background: "#fbe3dc", color: TONE.red.ink } : badge === "REPLIED" ? { background: TONE.green.bg, color: TONE.green.ink } : { background: "#ecebe5", color: C.muted }}
          title={mark ? `${mark.kind === "replied" ? "Replied" : "No reply needed"}: ${mark.by}, ${mark.on}` : undefined}>{badge}</span>
      </div>
      <div className="mt-1.5 text-[13.5px] leading-[1.4]">{c.text ?? <span style={{ color: C.muted }}>No words, {c.stars} star{c.stars === 1 ? "" : "s"}.</span>}</div>
      <div className="mt-1 text-[11.5px]" style={{ color: C.muted }}>
        {[c.player, showField ? c.field : null, c.when, c.manager ? `Mgr ${c.manager}` : "No manager listed"].filter(Boolean).join(" · ")}
      </div>
      {canAct && owesReply && !mark && (
        <div className="mt-2 flex gap-2">
          <button type="button" onClick={() => act(() => setMark(c.id, "replied"))} className="h-7 rounded-[7px] px-2.5 text-[12px] font-semibold" style={{ background: C.forest, color: "#fff" }} title="Mark once you have answered this player">Mark replied</button>
          <button type="button" onClick={() => act(() => setMark(c.id, "no_reply_needed"))} disabled={!noReplyNeededEnabled} className="h-7 rounded-[7px] border px-2.5 text-[12px] font-semibold" style={{ borderColor: C.line, background: C.surface, color: C.forest }} title="Deliberately needs no reply. One click, no reason asked">No reply needed</button>
        </div>
      )}
      {canAct && mark && (
        <div className="mt-2"><button type="button" onClick={() => act(() => clear(c.id))} className="h-7 rounded-[7px] border px-2.5 text-[12px] font-semibold" style={{ borderColor: C.line, background: C.surface, color: C.muted }} title={`${mark.by}, ${mark.on}. Click to undo`}>Undo</button></div>
      )}
      {!enabled && owesReply && <div className="mt-1.5 text-[11px]" style={{ color: C.muted }}>Reply tracking is not available, so this cannot be marked.</div>}
    </div>
  );
}

// ── MANAGERS ─────────────────────────────────────────────────────────────────────────────────────
function ManagersView({ d, m, detail, selected, set, lockedCity, onMarked }: {
  d: Resp; m: Managers; detail: Detail | null; selected: string | null; set: (p: Record<string, string | null>) => void; lockedCity: boolean; onMarked: () => void;
}) {
  const [sort, setSort] = useState<"avg" | "reviews" | "change">("avg");
  const k = m.kpis;
  const rankOf = new Map(m.ranked.map((x, i) => [x.key, i + 1]));
  const ranked = [...m.ranked].sort((a, b) => sort === "avg" ? 0 : sort === "reviews" ? b.reviews - a.reviews : (a.change ?? 99) - (b.change ?? 99));
  return (
    <>
      <div className="mt-5 grid grid-cols-5 gap-3">
        <Kpi label="MANAGERS RATED" value={String(k.rated)} sub={`${k.ranked} ranked at 10+ reviews`} />
        <Kpi label="AVG MANAGER RATING" value={k.avg == null ? "–" : k.avg.toFixed(2)} change={k.change} sub={k.prevAvg == null ? "nothing to compare" : `vs ${k.prevAvg.toFixed(2)} ${prevWord(d.period)}`} />
        <Kpi label="BEST" value={k.best ? `${k.best.name} ${k.best.avg.toFixed(2)}` : "Nobody ranked"} small sub={k.best ? `${k.best.city} · ${k.best.reviews} reviews` : "needs 10+ reviews"} onClick={k.best ? () => set({ mgr: k.best!.key }) : undefined} />
        <Kpi label="NEEDS A TALK" value={k.talk ? `${k.talk.name} ${k.talk.avg.toFixed(2)}` : "Nobody"} valueTone={k.talk ? "red" : undefined} small sub={k.talk ? k.talk.why || "lowest ranked, under 4.3" : "no ranked manager under 4.3"} onClick={k.talk ? () => set({ mgr: k.talk!.key }) : undefined} />
        <Kpi label="NO-SHOW / LATE TAGS" value={String(k.late)} valueTone={k.late ? "red" : undefined} sub={k.late ? `${k.lateNote} · "Manager was late"` : '"Manager was late" tags'} />
      </div>

      <div className="mt-4 grid gap-4" style={{ gridTemplateColumns: "minmax(0,1fr) 460px" }}>
        <Card>
          <div className="flex items-center">
            <h3 className="m-0 flex-1 text-[16px] font-bold" style={{ color: C.forestDeep }}>Manager leaderboard · ranked at 10+ reviews</h3>
            <label className="text-[11.5px]" style={{ color: C.muted }}>Sort:{" "}
              <select value={sort} onChange={(e) => setSort(e.target.value as typeof sort)} className="bg-transparent text-[11.5px] font-semibold" style={{ color: C.ink }}>
                <option value="avg">Avg ★</option><option value="reviews">Reviews</option><option value="change">Change</option>
              </select>
            </label>
          </div>
          <table className="mt-3 w-full border-collapse text-[13.5px]">
            <thead>
              <tr className="text-left text-[10.5px] tracking-[0.06em]" style={{ color: C.muted }}>
                <th className="w-8 py-2 font-semibold">#</th><th className="py-2 font-semibold">MANAGER</th><th className="py-2 font-semibold">AVG ★</th>
                <th className="py-2 font-semibold">REVIEWS</th><th className="py-2 font-semibold">MATCHES</th><th className="py-2 font-semibold">UNDER 3.5</th>
                <th className="py-2 font-semibold">8 WEEKS</th><th className="py-2 font-semibold">TOP TAG</th>
              </tr>
            </thead>
            <tbody>
              {ranked.length === 0 && <tr><td colSpan={8} className="py-4 text-[13px]" style={{ color: C.muted }}>Nobody has 10 reviews in this period and scope yet.</td></tr>}
              {ranked.map((x) => <MgrTr key={x.key} x={x} rank={rankOf.get(x.key)!} on={selected === x.key} onClick={() => set({ mgr: selected === x.key ? null : x.key })} />)}
              {m.unranked.length > 0 && (
                <tr><td colSpan={8} className="pb-1 pt-4 text-[10.5px] font-semibold tracking-[0.06em]" style={{ color: C.muted }}>NOT ENOUGH REVIEWS TO RANK · UNDER 10</td></tr>
              )}
              {m.unranked.map((x) => <MgrTr key={x.key} x={x} rank={null} on={selected === x.key} onClick={() => set({ mgr: selected === x.key ? null : x.key })} />)}
            </tbody>
          </table>
          {m.unattributed && (
            <div className="mt-3 text-[11.5px]" style={{ color: C.muted }}>
              {m.unattributed.reviews} reviews on {m.unattributed.matches} {m.unattributed.matches === 1 ? "match" : "matches"} had no manager listed (avg {m.unattributed.avg.toFixed(2)}). They count in Pulse, not here.
            </div>
          )}
        </Card>
        <MgrDetail d={d} detail={detail} selected={selected} lockedCity={lockedCity} onMarked={onMarked} />
      </div>
    </>
  );
}

function MgrTr({ x, rank, on, onClick }: { x: Mgr; rank: number | null; on: boolean; onClick: () => void }) {
  const red = x.avg != null && x.avg < PILL_AMBER;
  return (
    <tr onClick={onClick} className="cursor-pointer border-t" style={{ borderColor: C.hair, background: on ? "#f5f2ea" : red && rank ? "#fdf5f2" : undefined, opacity: rank ? 1 : x.thin ? 0.35 : 0.5 }}>
      <td className="py-2.5" style={{ color: C.muted }}>{rank ?? "–"}</td>
      <td className="py-2.5"><div className="font-semibold">{x.name}</div><div className="text-[11.5px]" style={{ color: C.muted }}>{x.city}</div></td>
      <td className="py-2.5 whitespace-nowrap"><AvgPill avg={x.avg} change={rank ? x.change : null} /></td>
      <td className="py-2.5">{x.reviews}</td>
      <td className="py-2.5">{x.matches}</td>
      <td className="py-2.5 font-semibold" style={{ color: x.under ? TONE.red.ink : C.muted2 }}>{x.under}</td>
      <td className="py-1.5">{rank ? <Spark v={x.trend} avg={x.avg} /> : null}</td>
      <td className="py-2.5" style={{ color: x.topTag?.issue ? TONE.red.ink : C.ink }}>{rank ? x.topTag?.label ?? "None" : ""}</td>
    </tr>
  );
}

function MgrDetail({ d, detail, selected, lockedCity, onMarked }: { d: Resp; detail: Detail | null; selected: string | null; lockedCity: boolean; onMarked: () => void }) {
  if (!selected) return <Card><div className="py-8 text-center text-[13px]" style={{ color: C.muted }}>Click a manager to see their matches, tags and comments.</div></Card>;
  if (!detail) return <Card><div className="py-8 text-center text-[13px]" style={{ color: C.muted }}>No reviews for this manager in this period and scope.</div></Card>;
  const down = detail.change != null && detail.change < 0;
  const t = TONE[tone(detail.avg)];
  const subject = `Your MatchDay player ratings, ${d.period.name.toLowerCase()}`;
  const payHref = lockedCity
    ? "/city/manager-pay"
    : `/match-ops/manager-pay?week=${detail.payWeek}&manager=${encodeURIComponent(detail.email ?? detail.name)}`;
  const nMatches = detail.matches.length;
  return (
    <Card>
      <div className="flex items-start">
        <div className="min-w-0 flex-1">
          <h3 className="m-0 text-[19px] font-bold" style={{ color: C.forestDeep }}>{detail.name}</h3>
          <div className="text-[12.5px]" style={{ color: C.muted }}>{detail.city} · {detail.mainField} · {nMatches} {nMatches === 1 ? "match" : "matches"} {d.period.name.toLowerCase()}</div>
        </div>
        <span className="rounded-full px-2.5 py-[2px] text-[14px] font-bold" style={{ background: t.bg, color: t.ink }}>{detail.avg.toFixed(2)} ★</span>
      </div>
      <div className="mt-3 rounded-[8px] px-3 py-2 text-[12.5px]" style={down ? { background: "#fbe3dc", color: TONE.red.ink } : { background: "#f1efe9", color: C.ink }}>{detail.why}</div>

      <Sub>MATCHES</Sub>
      {detail.matches.map((x) => (
        <div key={x.key} className="flex items-center border-t py-2.5" style={{ borderColor: C.hair }}>
          <div className="min-w-0 flex-1"><div className="text-[13.5px] font-semibold">{x.when}</div><div className="text-[11.5px]" style={{ color: C.muted }}>{x.field} · {x.reviews} {x.reviews === 1 ? "review" : "reviews"}</div></div>
          <span className="rounded-full px-2 py-[1px] text-[12px] font-semibold" style={{ background: TONE[tone(x.avg)].bg, color: TONE[tone(x.avg)].ink }}>{x.avg.toFixed(2)}</span>
        </div>
      ))}

      {detail.tags.length > 0 && (<>
        <Sub>TAGS FROM PLAYERS</Sub>
        <div className="flex flex-wrap gap-1.5">
          {detail.tags.map((x) => (
            <span key={x.tag} className="rounded-full px-2 py-[2px] text-[11.5px] font-semibold" style={x.issue ? { background: "#fbe3dc", color: TONE.red.ink } : { background: TONE.green.bg, color: TONE.green.ink }}>{x.label} {x.count}</span>
          ))}
        </div>
      </>)}

      <Sub>WHAT PLAYERS SAID</Sub>
      {detail.comments.length === 0 ? <div className="text-[12.5px]" style={{ color: C.muted }}>No comments in this period.</div> : (
        <div className="flex max-h-[420px] flex-col gap-2 overflow-auto">{detail.comments.map((c) => <CommentCard key={c.id} c={c} onMarked={onMarked} />)}</div>
      )}

      <div className="mt-4 flex gap-2">
        {detail.email
          ? <a href={`mailto:${detail.email}?subject=${encodeURIComponent(subject)}`} className="inline-flex h-9 items-center rounded-[9px] px-3.5 text-[13px] font-semibold" style={{ background: C.forest, color: "#fff" }}>Message manager</a>
          : <button type="button" disabled title="No email on this manager's matches in this period" className="h-9 cursor-not-allowed rounded-[9px] px-3.5 text-[13px] font-semibold opacity-50" style={{ background: C.forest, color: "#fff" }}>Message manager</button>}
        <a href={payHref} className="inline-flex h-9 items-center rounded-[9px] border px-3.5 text-[13px] font-semibold" style={{ borderColor: C.line, background: C.surface, color: C.forest }}>Open in Manager Pay</a>
      </div>
    </Card>
  );
}

function ShareModal({ onClose, period, scope, m }: { onClose: () => void; period: Period; scope: string; m: Managers | null }) {
  const ranked = m?.ranked ?? [];
  const head = `MatchDay · Manager Reviews · ${period.name}${scope !== "All cities" ? ` · ${scope}` : ""}`;
  const lines = [head, ""];
  if (ranked.length) {
    ranked.forEach((x, i) => lines.push(`${i + 1}. ${x.name}: ${x.avg!.toFixed(2)}* (${x.reviews} reviews, ${x.city})`));
    lines.push("", "Ranked among managers with 10+ reviews.");
    if (m?.unranked.length) lines.push(`${m.unranked.length} manager(s) had too few reviews to rank.`);
  } else lines.push("Nobody reached 10 reviews in this period.");
  const text = lines.join("\n");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center p-6" style={{ background: "rgba(7,42,32,.42)" }} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="max-h-[88vh] w-[min(560px,100%)] overflow-auto rounded-[14px]" style={{ background: C.surface, boxShadow: "0 22px 60px rgba(7,42,32,.28)" }}>
        <div className="flex items-center gap-2.5 border-b px-5 py-4" style={{ borderColor: C.hair }}>
          <h3 className="m-0 text-[16px]" style={{ color: C.forestDeep }}>Leaderboard · {period.name}</h3>
          <button type="button" onClick={onClose} className="ml-auto h-8 w-8 rounded-lg text-[20px]" style={{ color: C.muted }}>×</button>
        </div>
        <div className="px-5 py-4">
          <div className="overflow-hidden rounded-[12px] border" style={{ borderColor: C.line }}>
            <div className="px-4 py-3.5" style={{ background: C.forest, color: "#fff" }}>
              <b className="block text-[15px]">MatchDay · Manager Reviews</b>
              <span className="text-[11.5px]" style={{ color: "#a9cfc0" }}>{period.label} · {scope} · ranked among managers with 10+ reviews</span>
            </div>
            {ranked.length ? ranked.map((x, i) => (
              <div key={x.key} className="flex items-center gap-2.5 border-b px-4 py-2.5 last:border-b-0" style={{ borderColor: C.hair }}>
                <div className="w-[22px] text-[13px] font-[800]" style={{ color: i === 0 ? "#b8860b" : C.muted }}>{i + 1}</div>
                <div><div className="font-bold">{x.name}</div><div className="text-[11.5px]" style={{ color: C.muted }}>{x.city}</div></div>
                <div className="ml-auto font-[800]" style={{ color: TONE[tone(x.avg)].ink }}>{x.avg!.toFixed(2)}★</div>
                <div className="w-[74px] text-right text-[11px]" style={{ color: C.muted }}>{x.reviews} reviews</div>
              </div>
            )) : <div className="px-4 py-4 text-[13px]" style={{ color: C.muted }}>Nobody has reached 10 reviews in this period yet, so there is nothing to share.</div>}
          </div>
          <label className="mb-1.5 mt-3.5 block text-[10.5px] font-bold tracking-[0.08em]" style={{ color: C.muted }}>PLAIN TEXT, PASTE INTO WHATSAPP</label>
          <textarea readOnly value={text} onClick={(e) => e.currentTarget.select()} className="h-[158px] w-full rounded-[10px] border p-3 font-mono text-[12.5px] leading-[1.55]" style={{ borderColor: C.line, background: "#faf9f5", color: C.ink }} />
        </div>
        <div className="flex items-center gap-2.5 px-5 pb-4 pt-1">
          <button type="button" onClick={() => { navigator.clipboard?.writeText(text).catch(() => {}); setCopied(true); setTimeout(() => setCopied(false), 1200); }}
            className="h-9 rounded-[9px] px-[14px] text-[13px] font-bold" style={{ background: C.accent, color: "#06281d" }}>{copied ? "Copied" : "Copy text"}</button>
          <button type="button" onClick={onClose} className="h-9 rounded-[9px] border px-[14px] text-[13px] font-bold" style={{ background: C.surface, borderColor: C.line, color: C.forest }}>Close</button>
        </div>
      </div>
    </div>
  );
}

function ReplyError() {
  const r = useContext(RepliesCtx);
  if (!r?.error) return null;
  return <div className="mt-3 rounded-[10px] border px-4 py-2.5 text-[12.5px]" style={{ borderColor: C.critLine, background: C.critBg, color: C.critInk }}>{r.error} <button type="button" onClick={r.clearError} className="ml-2 underline">Dismiss</button></div>;
}

// ── bits ─────────────────────────────────────────────────────────────────────────────────────────
const arrow = (d: number) => (d < 0 ? "▼" : d > 0 ? "▲" : "±");
const prevWord = (p: Period) => (p.unit === "days" ? "the 90 days before" : p.unit === "week" && (p.key === "this-week" || p.key === "last-week") ? "the week before" : p.prevName);
function syncedLabel(iso: string): string {
  const d = new Date(iso);
  const t = d.toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" });
  const day = d.toLocaleDateString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric" });
  const today = new Date().toLocaleDateString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric" });
  return day === today ? t : `${day}, ${t}`;
}

function Card({ children }: { children: React.ReactNode }) {
  return <div className="rounded-[14px] border p-5" style={{ background: C.surface, borderColor: C.line }}>{children}</div>;
}
function Sub({ children }: { children: React.ReactNode }) {
  return <div className="mb-1.5 mt-4 text-[10.5px] font-semibold tracking-[0.06em]" style={{ color: C.muted }}>{children}</div>;
}
function Err({ children }: { children: React.ReactNode }) {
  return <div className="m-6 rounded-xl border p-4 text-sm" style={{ borderColor: C.critLine, background: C.critBg, color: C.critInk }}>{children}</div>;
}
function SegBtn({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return <button type="button" onClick={onClick} className="h-[34px] rounded-[9px] px-3.5 text-[13px] font-semibold" style={on ? { background: C.forestDeep, color: "#fff" } : { color: C.ink }}>{children}</button>;
}
function MiniSeg({ value, options, onChange }: { value: string; options: [string, string][]; onChange: (v: string) => void }) {
  return (
    <div className="flex rounded-[9px] p-[3px]" style={{ background: C.chip }}>
      {options.map(([k, l]) => (
        <button key={k} type="button" onClick={() => onChange(k)} className="h-[26px] rounded-[7px] px-3 text-[12px] font-semibold"
          style={value === k ? { background: C.surface, color: C.ink, boxShadow: "0 1px 2px rgba(0,0,0,.08)" } : { color: C.muted }}>{l}</button>
      ))}
    </div>
  );
}
function Crumb({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return <button type="button" onClick={onClick} className="rounded-full px-2.5 py-[3px] font-semibold" style={on ? { background: C.forestDeep, color: "#fff" } : { background: C.surface, color: C.ink }}>{children}</button>;
}
function CrumbSelect({ value, options, onChange, on, placeholder, allLabel }: { value: string; options: string[]; onChange: (v: string) => void; on: boolean; placeholder: string; allLabel?: string }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className="max-w-[260px] cursor-pointer appearance-none rounded-full px-2.5 py-[3px] font-semibold"
      style={on ? { background: C.forestDeep, color: "#fff" } : { background: C.surface, color: value ? C.ink : C.muted }}>
      <option value="">{allLabel ?? placeholder}</option>
      {options.map((o) => <option key={o} value={o}>{o}</option>)}
    </select>
  );
}
function AvgPill({ avg, change }: { avg: number | null; change: number | null }) {
  const t = TONE[tone(avg)];
  return (
    <span className="inline-flex items-center gap-2">
      <span className="rounded-full px-2 py-[1px] text-[12.5px] font-semibold" style={{ background: t.bg, color: t.ink }}>{avg == null ? "–" : avg.toFixed(2)}</span>
      {change != null && <span className="text-[12px] font-semibold" style={{ color: change < 0 ? TONE.red.ink : change > 0 ? TONE.green.ink : C.muted }}>{arrow(change)} {Math.abs(change).toFixed(2)}</span>}
    </span>
  );
}
function Spark({ v, avg }: { v: (number | null)[]; avg: number | null }) {
  const pts = v.map((y, i) => (y == null ? null : { x: 2 + i * (92 / Math.max(1, v.length - 1)), y }));
  const ys = pts.filter(Boolean).map((p) => p!.y);
  if (ys.length < 2) return <span className="text-[11px]" style={{ color: C.muted2 }}>{ys.length ? "1 week" : "–"}</span>;
  const lo = Math.min(...ys, 4), hi = Math.max(...ys, 5);
  const Y = (y: number) => 22 - ((y - lo) / Math.max(0.01, hi - lo)) * 20;
  // A week with no reviews breaks the line rather than being drawn as a zero.
  const segs: string[] = [];
  let cur = "";
  for (const p of pts) { if (!p) { if (cur) segs.push(cur); cur = ""; continue; } cur += `${cur ? "L" : "M"}${p.x.toFixed(1)},${Y(p.y).toFixed(1)}`; }
  if (cur) segs.push(cur);
  return (
    <svg width="96" height="24" viewBox="0 0 96 24" aria-label={`8 weeks: ${v.map((y) => (y == null ? "none" : y.toFixed(2))).join(", ")}`}>
      {segs.map((s, i) => <path key={i} d={s} fill="none" stroke={TONE[tone(avg)].line} strokeWidth="1.6" strokeLinejoin="round" />)}
    </svg>
  );
}
function Kpi({ label, value, sub, change, pts, good, valueTone, small, onClick }: {
  label: string; value: string; sub: string; change?: number | null; pts?: number | null; good?: "up" | "down"; valueTone?: "red"; small?: boolean; onClick?: () => void;
}) {
  const ptsColor = pts == null || pts === 0 ? C.muted : (pts > 0) === (good === "up") ? TONE.green.ink : TONE.red.ink;
  return (
    <div onClick={onClick} className={`rounded-[14px] border px-5 py-4 ${onClick ? "cursor-pointer" : ""}`} style={{ background: C.surface, borderColor: C.line }}>
      <div className="text-[10.5px] font-semibold tracking-[0.06em]" style={{ color: C.muted }}>{label}</div>
      <div className="mt-1 flex items-baseline gap-2">
        <span className={`${small ? "text-[20px]" : "text-[28px]"} truncate font-[800] tracking-[-0.5px]`} style={{ color: valueTone === "red" ? TONE.red.ink : C.forestDeep }}>{value}</span>
        {change != null && <span className="text-[12.5px] font-semibold" style={{ color: change < 0 ? TONE.red.ink : change > 0 ? TONE.green.ink : C.muted }}>{arrow(change)} {Math.abs(change).toFixed(2)}</span>}
        {pts != null && <span className="text-[12.5px] font-semibold" style={{ color: ptsColor }}>{arrow(pts)} {Math.abs(pts)} pt{Math.abs(pts) === 1 ? "" : "s"}</span>}
      </div>
      <div className="mt-1 truncate text-[11.5px]" style={{ color: C.muted }} title={sub}>{sub}</div>
    </div>
  );
}
