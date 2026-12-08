"use client";

// PLAYER PROFILES — what players picked on their Player Card, by account city (Ryan, 2026-12-06).
// v2 (Ryan, 2026-12-08), to the Figma frame "Clubhouse · Player Profiles v2" (22443:45): a summary row,
// match formats as % of the players who answered (overall bars and a by-city grid shaded by %), nations
// and clubs as searchable ranked lists (top 8, "Show all"), one city dropdown that filters every section.
//
// One view, two routes: /lifecycle/player-profiles (all our cities) and /city/player-profiles (a city
// manager's own). The SERVER decides the scope (/api/lifecycle/player-profiles); a confined account gets
// one city and the dropdown is locked to it. Every number opens an info box with the rows behind it,
// fetched from the same route with the same predicate that counted them.

import { useCallback, useEffect, useMemo, useState } from "react";
import styles from "@/components/growth/growth.module.css";
import { supabase } from "@/lib/supabase";
import { nationFlag } from "@/lib/nations";

type Count = { key: string; label: string; count: number };
type Summary = {
  players: number; formatAnswered: number; formats: Count[]; nationPicked: number; countries: number;
  nations: Count[]; clubPicked: number; noClub: number; clubs: Count[];
};
type City = Summary & { code: string; label: string };
type Resp = {
  ready: boolean; scope: string | null; active: boolean; activeDays: number; activeCutoff: string;
  cardsReadAt: string | null; playedAsOf: string | null;
  excluded: { staffEmail: number; fakeFlag: number; notRead: number };
  total: Summary | null; cities: City[];
};
type Row = { id: number; name: string; city: string; formats: string; nation: string; club: string };
type Metric = "players" | "formatAnswered" | "format" | "nationPicked" | "nation" | "clubPicked" | "noClub" | "club";
type InfoInput = { title: string; count: number; city: string | null; metric: Metric; value?: string };
type Info = InfoInput & { line: string };
type Open = (i: InfoInput) => void;

// The design's palette (Figma 22443:45)
const C = {
  ink: "#14301f", muted: "#6b7a72", green: "#2e9e5b", line: "#e3e6e0", page: "#f4f3ee", track: "#eef0eb",
  error: "#b4321f",
};
const n = (v: number) => v.toLocaleString("en-US");
const pctNum = (v: number, of: number) => (of > 0 ? Math.round((v / of) * 100) : 0);
const pctText = (v: number, of: number) => (of > 0 ? `${pctNum(v, of)}%` : "–");
const TOP = 8;

/** The by-city grid's shading, as the design steps it: 60%+, 40–59, 20–39, under 20. */
function shade(p: number): { bg: string; fg: string } {
  if (p >= 60) return { bg: "#2e9e5b", fg: "#ffffff" };
  if (p >= 40) return { bg: "#5ed38f", fg: C.ink };
  if (p >= 20) return { bg: "#bfe8cf", fg: C.ink };
  return { bg: "#f0f2ee", fg: C.ink };
}

async function authHeaders(): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  return data.session ? { Authorization: `Bearer ${data.session.access_token}` } : {};
}

const chicago = (iso: string | null) => iso
  ? new Date(iso).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
  : "unknown";

export default function PlayerProfilesView() {
  const [active, setActive] = useState(false);
  const [city, setCity] = useState<string | null>(null);
  const [data, setData] = useState<Resp | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<Info | null>(null);

  useEffect(() => {
    let live = true;
    setData(null); setError(null);
    void (async () => {
      try {
        const res = await fetch(`/api/lifecycle/player-profiles?active=${active ? 1 : 0}`, { headers: await authHeaders(), cache: "no-store" });
        const j = await res.json().catch(() => ({}));
        if (!live) return;
        if (!res.ok) { setError(j?.error ?? `HTTP ${res.status}`); return; }
        setData(j as Resp);
      } catch (e) {
        if (live) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { live = false; };
  }, [active]);

  // A confined account (a city manager) is locked to the one city the server sent.
  const locked = data?.scope ?? null;
  const cityCode = locked ?? city;

  // The line every info box carries: who is counted, and how fresh it is.
  const baseLine = useCallback((code: string | null) => {
    if (!data) return "";
    const where = code ? (data.cities.find((c) => c.code === code)?.label ?? code) : "All cities";
    const who = `${where} · ${active ? `played since ${data.activeCutoff}` : "all accounts"}`;
    return `${who} · card picks as of ${chicago(data.cardsReadAt)}${active ? ` · played as of ${chicago(data.playedAsOf)}` : ""}`;
  }, [data, active]);

  const open = useCallback<Open>((i) => setInfo({ ...i, line: baseLine(i.city) }), [baseLine]);

  return (
    <div className={styles.dash} data-testid="player-profiles">
      <div className="flex flex-wrap items-center gap-4">
        <h1 className="m-0 text-[36px] font-bold leading-tight" style={{ color: C.ink }}>Player Profiles</h1>
        <div className="flex-1" />
        <CitySelect data={data} value={cityCode} locked={locked} onChange={setCity} />
        <Toggle active={active} setActive={setActive} days={data?.activeDays ?? 90} />
      </div>

      <div className="mt-7">
        {error ? <p className="text-[14px]" style={{ color: C.error }} data-testid="pp-error">{error}</p>
          : !data ? <p className="text-[14px]" style={{ color: C.muted }}>Loading…</p>
          : !data.ready || !data.total ? <p className="text-[14px]" style={{ color: C.muted }} data-testid="pp-waiting">Waiting on backend data</p>
          : <Sections data={data} cityCode={cityCode} open={open} pickCity={locked ? undefined : setCity} />}
      </div>

      {info && data && <InfoBox info={info} data={data} active={active} onClose={() => setInfo(null)} />}
    </div>
  );
}

function CitySelect({ data, value, locked, onChange }: { data: Resp | null; value: string | null; locked: string | null; onChange: (c: string | null) => void }) {
  return (
    <label className="relative flex items-center rounded-full border bg-white" style={{ borderColor: C.line }}>
      <span className="sr-only">City</span>
      <select
        value={value ?? ""} disabled={!!locked || !data?.cities.length}
        onChange={(e) => onChange(e.target.value || null)}
        className="cursor-pointer appearance-none rounded-full bg-transparent py-2.5 pl-4 pr-9 text-[14px] font-semibold outline-none disabled:cursor-default"
        style={{ color: C.ink }} data-testid="pp-city-select">
        {!locked && <option value="">All cities</option>}
        {(data?.cities ?? []).map((c) => <option key={c.code} value={c.code}>{c.label}</option>)}
      </select>
      {!locked && <span className="pointer-events-none absolute right-4 text-[12px] font-bold" style={{ color: C.muted }}>▾</span>}
    </label>
  );
}

function Toggle({ active, setActive, days }: { active: boolean; setActive: (v: boolean) => void; days: number }) {
  const opt = (on: boolean, label: string) => (
    <button type="button" onClick={() => setActive(on)} aria-pressed={active === on}
      className="whitespace-nowrap rounded-full px-4 py-2 text-[14px] font-semibold"
      style={active === on ? { background: C.ink, color: "#fff" } : { color: C.ink }}>
      {label}
    </button>
  );
  return (
    <div className="flex gap-1 rounded-full border bg-white p-1" style={{ borderColor: C.line }} data-testid="pp-toggle">
      {opt(false, "All accounts")}
      {opt(true, `Played in last ${days} days`)}
    </div>
  );
}

/** A number that opens its info box. */
function Num({ children, onClick, className, style, testId, title }: {
  children: React.ReactNode; onClick: () => void; className?: string; style?: React.CSSProperties; testId?: string; title?: string;
}) {
  return (
    <button type="button" onClick={onClick} data-testid={testId} title={title ?? "Show the players behind this number"}
      className={`tabular-nums underline decoration-dotted decoration-1 underline-offset-4 hover:decoration-solid ${className ?? ""}`}
      style={{ textDecorationColor: "#b9c4be", ...style }}>
      {children}
    </button>
  );
}

function Sections({ data, cityCode, open, pickCity }: { data: Resp; cityCode: string | null; open: Open; pickCity?: (c: string) => void }) {
  const sel: Summary = cityCode ? (data.cities.find((c) => c.code === cityCode) ?? data.total!) : data.total!;
  const label = cityCode ? (data.cities.find((c) => c.code === cityCode)?.label ?? cityCode) : "All cities";
  const t = (s: string) => `${label} · ${s}`;

  return (
    <div className="flex flex-col gap-7">
      {/* SUMMARY */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4" data-testid="pp-summary">
        <Stat label="Players">
          <Num onClick={() => open({ metric: "players", city: cityCode, title: t("Players"), count: sel.players })} testId="pp-stat-players">{n(sel.players)}</Num>
        </Stat>
        <Stat label="Answered formats" note={`${pctText(sel.formatAnswered, sel.players)} of players`}>
          <Num onClick={() => open({ metric: "formatAnswered", city: cityCode, title: t("Answered formats"), count: sel.formatAnswered })} testId="pp-stat-answered">{n(sel.formatAnswered)}</Num>
        </Stat>
        <Stat label="Picked a nation" note={pctText(sel.nationPicked, sel.players)}>
          <Num onClick={() => open({ metric: "nationPicked", city: cityCode, title: t("Picked a nation"), count: sel.nationPicked })}>{n(sel.nationPicked)}</Num>
        </Stat>
        <Stat label="Picked a club" note={<>
          {pctText(sel.clubPicked, sel.players)} ·{" "}
          <Num onClick={() => open({ metric: "noClub", city: cityCode, title: t("No club"), count: sel.noClub })} style={{ color: C.green }}>{n(sel.noClub)} no club</Num>
        </>}>
          <Num onClick={() => open({ metric: "clubPicked", city: cityCode, title: t("Picked a club"), count: sel.clubPicked })}>{n(sel.clubPicked)}</Num>
        </Stat>
      </div>

      <Formats data={data} sel={sel} cityCode={cityCode} label={label} open={open} pickCity={pickCity} />

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Nations" sub={`${n(sel.nationPicked)} ${sel.nationPicked === 1 ? "player" : "players"} picked a nation, from ${n(sel.countries)} ${sel.countries === 1 ? "country" : "countries"}.`} testId="pp-nations">
          <RankList
            items={sel.nations} noun={["country", "countries"]} searchLabel="Search nations"
            flag={(k) => nationFlag(k)}
            onCount={(x) => open({ metric: "nation", value: x.key, city: cityCode, title: t(x.label), count: x.count })}
          />
        </Card>
        <Card title="Clubs" sub={`${n(sel.clubPicked)} ${sel.clubPicked === 1 ? "player" : "players"} picked a club.`} testId="pp-clubs">
          <RankList
            items={sel.clubs} noun={["club", "clubs"]} searchLabel="Search clubs"
            onCount={(x) => open({ metric: "club", value: x.key, city: cityCode, title: t(x.label), count: x.count })}
            footer={
              <div className="flex items-center gap-2 rounded-[10px] px-3.5 py-2.5 text-[14px]" style={{ background: C.page }} data-testid="pp-no-club">
                <span className="flex-1 font-medium" style={{ color: C.muted }}>No club, I just play</span>
                <Num onClick={() => open({ metric: "noClub", city: cityCode, title: t("No club"), count: sel.noClub })} className="font-bold" style={{ color: C.ink }}>{n(sel.noClub)}</Num>
              </div>
            }
          />
        </Card>
      </div>
    </div>
  );
}

function Stat({ label, note, children }: { label: string; note?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1 rounded-xl px-[18px] py-3.5" style={{ background: C.page }}>
      <div className="text-[12px] font-semibold uppercase" style={{ color: C.muted }}>{label}</div>
      <div className="flex items-end gap-2">
        <span className="text-[26px] font-bold leading-none" style={{ color: C.ink }}>{children}</span>
        {note !== undefined && <span className="text-[14px] font-medium" style={{ color: C.green }}>{note}</span>}
      </div>
    </div>
  );
}

function Card({ title, sub, children, testId }: { title: string; sub?: string; children: React.ReactNode; testId?: string }) {
  return (
    <section className="flex min-w-0 flex-col gap-5 rounded-2xl border bg-white p-7" style={{ borderColor: C.line }} data-testid={testId}>
      <div className="flex flex-col gap-1.5">
        <h2 className="m-0 text-[22px] font-bold" style={{ color: C.ink }}>{title}</h2>
        {sub && <p className="m-0 text-[14px]" style={{ color: C.muted }}>{sub}</p>}
      </div>
      {children}
    </section>
  );
}

function Formats({ data, sel, cityCode, label, open, pickCity }: {
  data: Resp; sel: Summary; cityCode: string | null; label: string; open: Open; pickCity?: (c: string) => void;
}) {
  // Most-picked first, by the selected scope; the grid's columns keep the all-cities order so they
  // line up from city to city.
  const bars = [...sel.formats].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  const columns = [...data.total!.formats].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  // Cities with answers A to Z (the server's order), then those with none, as the design lists them
  const rows = (cityCode ? data.cities.filter((c) => c.code === cityCode) : data.cities)
    .map((c, i) => ({ c, i })).sort((a, b) => Number(a.c.formatAnswered === 0) - Number(b.c.formatAnswered === 0) || a.i - b.i)
    .map(({ c }) => c);
  const fmt = (s: Summary, key: string) => s.formats.find((f) => f.key === key)?.count ?? 0;

  return (
    <Card title="Match formats" testId="pp-formats"
      sub={`Share of the ${n(sel.formatAnswered)} ${sel.formatAnswered === 1 ? "player" : "players"} who picked at least one format. Players can pick several, so these add up to more than 100%.`}>
      {sel.formatAnswered === 0 ? (
        <p className="m-0 text-[14px]" style={{ color: C.muted }}>No answers yet</p>
      ) : (
        <div className="flex flex-col gap-3" data-testid="pp-format-bars">
          {bars.map((f) => {
            const p = pctNum(f.count, sel.formatAnswered);
            return (
              <div key={f.key} className="flex items-center gap-4">
                <span className="w-[120px] shrink-0 text-[15px] font-semibold" style={{ color: C.ink }}>{f.label}</span>
                <div className="relative h-3 min-w-[80px] flex-1 overflow-hidden rounded-md" style={{ background: C.track }}>
                  <div className="absolute inset-y-0 left-0 rounded-md" style={{ width: `${p}%`, background: C.green }} />
                </div>
                <span className="w-14 shrink-0 text-right text-[15px] font-bold tabular-nums" style={{ color: C.ink }}>{p}%</span>
                <Num onClick={() => open({ metric: "format", value: f.key, city: cityCode, title: `${label} · ${f.label}`, count: f.count })}
                  className="w-[92px] shrink-0 text-left text-[13px]" style={{ color: C.muted }}>
                  {n(f.count)} {f.count === 1 ? "player" : "players"}
                </Num>
              </div>
            );
          })}
        </div>
      )}

      <h3 className="m-0 text-[15px] font-bold" style={{ color: C.ink }}>By city</h3>
      <div className="overflow-x-auto rounded-xl border" style={{ borderColor: C.line }}>
        <table className="w-full border-collapse text-[13px]" data-testid="pp-format-grid">
          <thead>
            <tr style={{ background: C.page }}>
              <th className="h-12 w-[170px] px-4 text-left font-semibold uppercase" style={{ color: C.muted }}>City</th>
              <th className="w-[110px] px-2 text-left font-semibold uppercase" style={{ color: C.muted }}>Answered</th>
              {columns.map((f) => (
                <th key={f.key} className="w-[112px] px-2 text-center font-semibold uppercase whitespace-nowrap" style={{ color: C.muted }}>{f.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.code} className="bg-white" data-testid={`pp-grid-${c.code}`}>
                <td className="h-11 px-4 font-semibold whitespace-nowrap" style={{ color: C.ink }}>
                  {pickCity
                    ? <button type="button" onClick={() => pickCity(c.code)} className="font-semibold hover:underline" style={{ color: C.ink }} title={`Show ${c.label} only`}>{c.label}</button>
                    : c.label}
                </td>
                {c.formatAnswered === 0 ? (
                  <td colSpan={columns.length + 1} className="px-2" style={{ color: C.muted }}>No answers yet</td>
                ) : (
                  <>
                    <td className="px-2 font-medium whitespace-nowrap">
                      <Num onClick={() => open({ metric: "formatAnswered", city: c.code, title: `${c.label} · Answered formats`, count: c.formatAnswered })} style={{ color: C.ink }}>
                        {n(c.formatAnswered)} {c.formatAnswered === 1 ? "player" : "players"}
                      </Num>
                    </td>
                    {columns.map((f) => {
                      const v = fmt(c, f.key);
                      const p = pctNum(v, c.formatAnswered);
                      const s = shade(p);
                      return (
                        <td key={f.key} className="px-2 text-center">
                          <button type="button" title={`${n(v)} of ${n(c.formatAnswered)} players`}
                            onClick={() => open({ metric: "format", value: f.key, city: c.code, title: `${c.label} · ${f.label}`, count: v })}
                            className="inline-block w-16 rounded-md px-2.5 py-[5px] text-[13px] font-bold tabular-nums"
                            style={{ background: s.bg, color: s.fg }}>
                            {p}%
                          </button>
                        </td>
                      );
                    })}
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/** A ranked list with a search box: the top 8, then "Show all". Bars are against the first. */
function RankList({ items, noun, searchLabel, flag, onCount, footer }: {
  items: Count[]; noun: [string, string]; searchLabel: string; flag?: (key: string) => string | null;
  onCount: (x: Count) => void; footer?: React.ReactNode;
}) {
  const [q, setQ] = useState("");
  const [all, setAll] = useState(false);
  const max = items[0]?.count ?? 0;
  const ranked = useMemo(() => items.map((x, i) => ({ ...x, rank: i + 1 })), [items]);
  const needle = q.trim().toLowerCase();
  const hits = needle ? ranked.filter((x) => x.label.toLowerCase().includes(needle) || x.key.toLowerCase() === needle) : ranked;
  const shown = needle || all ? hits : hits.slice(0, TOP);
  const plural = (v: number) => `${n(v)} ${v === 1 ? noun[0] : noun[1]}`;

  return (
    <>
      <div className="flex items-center gap-2 rounded-[10px] px-3.5 py-2.5" style={{ background: C.page }}>
        <span aria-hidden className="text-[14px]" style={{ color: C.muted }}>🔍</span>
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={searchLabel} aria-label={searchLabel}
          className="min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-[#6b7a72]" style={{ color: C.ink }} />
        <span className="shrink-0 text-[13px] font-semibold" style={{ color: C.muted }}>
          {needle ? `${n(hits.length)} of ${plural(items.length)}` : plural(items.length)}
        </span>
      </div>

      <div className="flex flex-col gap-2.5" data-testid="pp-rank-rows">
        {shown.length === 0 && <p className="m-0 text-[14px]" style={{ color: C.muted }}>{items.length === 0 ? "None picked yet" : "No match"}</p>}
        {shown.map((x) => {
          const f = flag?.(x.key);
          return (
            <div key={x.key} className="flex items-center gap-3">
              <span className="w-6 shrink-0 text-[13px] font-semibold tabular-nums" style={{ color: C.muted }}>{x.rank}</span>
              {flag && <span className="w-6 shrink-0 text-[18px] leading-none" aria-hidden>{f ?? ""}</span>}
              <span className="min-w-0 flex-1 truncate text-[15px] font-semibold" style={{ color: C.ink }} title={x.label}>{x.label}</span>
              <div className="relative h-2 w-[180px] max-w-[35%] shrink-0 overflow-hidden rounded" style={{ background: C.track }}>
                <div className="absolute inset-y-0 left-0 rounded" style={{ width: `${max > 0 ? (x.count / max) * 100 : 0}%`, background: C.green }} />
              </div>
              <Num onClick={() => onCount(x)} className="w-12 shrink-0 text-right text-[15px] font-bold" style={{ color: C.ink }}>{n(x.count)}</Num>
            </div>
          );
        })}
      </div>

      {footer}

      {!needle && items.length > TOP && (
        <button type="button" onClick={() => setAll((v) => !v)} aria-expanded={all}
          className="w-full rounded-[10px] border py-2.5 text-center text-[14px] font-semibold" style={{ borderColor: C.line, color: C.green }}
          data-testid="pp-show-all">
          {all ? "Show top 8 ▴" : `Show all ${plural(items.length)} ▾`}
        </button>
      )}
    </>
  );
}

function Modal({ title, onClose, children, testId }: { title: string; onClose: () => void; children: React.ReactNode; testId: string }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto p-4 sm:p-10" style={{ background: "rgba(20,48,31,.28)" }} onClick={onClose}>
      <div className="w-full max-w-[860px] rounded-2xl bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()} data-testid={testId} role="dialog" aria-label={title}>
        <div className="mb-3 flex items-start justify-between gap-4">
          <h2 className="m-0 text-[18px] font-bold" style={{ color: C.ink }}>{title}</h2>
          <button type="button" onClick={onClose} className="rounded-lg px-2 py-1 text-[13px] font-semibold" style={{ color: C.ink }} aria-label="Close">Close</button>
        </div>
        {children}
      </div>
    </div>
  );
}

const SHOW_ROWS = 300;

/** The rows behind one number. */
function InfoBox({ info, data, active, onClose }: { info: Info; data: Resp; active: boolean; onClose: () => void }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      const q = new URLSearchParams({ active: active ? "1" : "0", rows: info.metric });
      if (info.city) q.set("city", info.city);
      if (info.value) q.set("value", info.value);
      try {
        const res = await fetch(`/api/lifecycle/player-profiles?${q}`, { headers: await authHeaders(), cache: "no-store" });
        const j = await res.json().catch(() => ({}));
        if (!live) return;
        if (!res.ok) setErr(j?.error ?? `HTTP ${res.status}`); else setRows((j.rows ?? []) as Row[]);
      } catch (e) { if (live) setErr(e instanceof Error ? e.message : String(e)); }
    })();
    return () => { live = false; };
  }, [info, active]);

  const csv = useMemo(() => {
    if (!rows) return null;
    const esc = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
    const lines = [["Player id", "Name", "City", "Formats", "Nation", "Club"].map(esc).join(",")]
      .concat(rows.map((r) => [r.id, r.name, r.city, r.formats, r.nation, r.club].map(esc).join(",")));
    return URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
  }, [rows]);
  useEffect(() => () => { if (csv) URL.revokeObjectURL(csv); }, [csv]);

  const mismatch = rows && rows.length !== info.count;
  return (
    <Modal title={info.title} onClose={onClose} testId="pp-info">
      <div className="mb-1 text-[22px] font-bold tabular-nums" style={{ color: C.ink }}>{n(info.count)}</div>
      <div className="mb-3 text-[12px]" style={{ color: C.muted }}>
        {info.line}
        {info.metric === "players" && info.city === null && (
          <> · accounts not counted: {n(data.excluded.staffEmail)} @matchday.com or @playmatchday.com, {n(data.excluded.fakeFlag)} flagged fake, {n(data.excluded.notRead)} not yet read from the backend</>
        )}
      </div>

      {err ? (
        <p className="text-[13px]" style={{ color: C.error }}>{err}</p>
      ) : !rows ? (
        <p className="text-[13px]" style={{ color: C.muted }}>Loading rows…</p>
      ) : (
        <>
          <div className="mb-2 flex items-center justify-between gap-3 text-[12px]" style={{ color: C.muted }}>
            <span data-testid="pp-info-rowcount">
              {n(rows.length)} rows{rows.length > SHOW_ROWS ? `, first ${SHOW_ROWS} shown` : ""}
              {mismatch && <span style={{ color: C.error }}> · does not match {n(info.count)}: the data changed since the page loaded</span>}
            </span>
            {csv && <a href={csv} download={`${info.title.replace(/[^A-Za-z0-9]+/g, "-")}.csv`} className="font-semibold" style={{ color: C.ink }}>Download CSV</a>}
          </div>
          <RowsTable head={["Player id", "Name", "City", "Formats", "Nation", "Club"]}
            rows={rows.slice(0, SHOW_ROWS).map((r) => [String(r.id), r.name, r.city, r.formats, r.nation, r.club])} />
        </>
      )}
    </Modal>
  );
}

function RowsTable({ head, rows }: { head: string[]; rows: string[][] }) {
  return (
    <div className="max-h-[60vh] overflow-auto rounded-xl border" style={{ borderColor: C.line }}>
      <table className="w-full border-collapse text-[12px]">
        <thead className="sticky top-0 bg-white">
          <tr>{head.map((h) => <th key={h} className="whitespace-nowrap px-2.5 py-1.5 text-left font-semibold" style={{ color: C.muted, borderBottom: `1px solid ${C.line}` }}>{h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>{r.map((v, j) => <td key={j} className="px-2.5 py-1" style={{ borderBottom: `1px solid #eef0eb`, color: C.ink }}>{v}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
