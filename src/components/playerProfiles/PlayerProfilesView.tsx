"use client";

// PLAYER PROFILES — what players picked on their Player Card, by account city (Ryan, 2026-12-06).
// One view, two routes: /lifecycle/player-profiles (all our cities) and /city/player-profiles (a city
// manager's own). The SERVER decides the scope (/api/lifecycle/player-profiles); this only draws what
// it is sent. Minimal by request: no explainer text on the page. Every number opens an info box with
// the rows behind it, fetched from the same route with the same predicate that counted them.

import { useCallback, useEffect, useMemo, useState } from "react";
import styles from "@/components/growth/growth.module.css";
import { supabase } from "@/lib/supabase";

type Count = { key: string; label: string; count: number };
type Summary = {
  players: number; formats: Count[]; nationPicked: number; countries: number; nations: Count[];
  clubPicked: number; noClub: number; clubs: Count[];
};
type City = Summary & { code: string; label: string };
type Resp = {
  ready: boolean; scope: string | null; active: boolean; activeDays: number; activeCutoff: string;
  cardsReadAt: string | null; playedAsOf: string | null;
  excluded: { staffEmail: number; fakeFlag: number; notRead: number };
  total: Summary | null; cities: City[];
};
type Row = { id: number; name: string; city: string; formats: string; nation: string; club: string };
type Metric = "players" | "format" | "nationPicked" | "nation" | "clubPicked" | "noClub" | "club";
type InfoInput = { title: string; count: number; city: string | null } & (
  | { kind: "rows"; metric: Metric; value?: string }
  | { kind: "list"; items: Count[] }
);
type Info = InfoInput & { line: string };

const C = { ink: "#12241d", forest: "#0d3b2e", muted: "#626f68", line: "#e6ebe8", hair: "#eff3f1", mint: "#e0f2e7" };
const n = (v: number) => v.toLocaleString("en-US");
const pctOf = (v: number, of: number) => (of > 0 ? `${Math.round((v / of) * 100)}%` : "–");
const TOP = 3;

async function authHeaders(): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  return data.session ? { Authorization: `Bearer ${data.session.access_token}` } : {};
}

const chicago = (iso: string | null) => iso
  ? new Date(iso).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
  : "unknown";

export default function PlayerProfilesView() {
  const [active, setActive] = useState(false);
  const [data, setData] = useState<Resp | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cityOpen, setCityOpen] = useState<City | null>(null);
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

  // The line every info box carries: who is counted, and how fresh it is.
  const baseLine = useCallback((cityLabel: string | null) => {
    if (!data) return "";
    const who = `${cityLabel ?? "All cities"} · ${active ? `played since ${data.activeCutoff}` : "all accounts"}`;
    return `${who} · card picks as of ${chicago(data.cardsReadAt)}${active ? ` · played as of ${chicago(data.playedAsOf)}` : ""}`;
  }, [data, active]);

  const open = useCallback((i: InfoInput) => setInfo({ ...i, line: baseLine(i.city ? (data?.cities.find((c) => c.code === i.city)?.label ?? i.city) : null) }), [baseLine, data]);

  return (
    <div className={styles.dash} data-testid="player-profiles">
      <div className={styles.header} style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: 16, flexWrap: "wrap" }}>
        <div className={styles.titleRow}><h1 className={styles.title}>Player Profiles</h1></div>
        <Toggle active={active} setActive={setActive} days={data?.activeDays ?? 90} />
      </div>

      {error ? <p className="text-[14px]" style={{ color: "#b4321f" }} data-testid="pp-error">{error}</p>
        : !data ? <p className="text-[14px]" style={{ color: C.muted }}>Loading…</p>
        : !data.ready || !data.total ? <p className="text-[14px]" style={{ color: C.muted }} data-testid="pp-waiting">Waiting on backend data</p>
        : <Sections data={data} open={open} openCity={setCityOpen} />}

      {cityOpen && data?.total && <CityPanel city={cityOpen} open={open} onClose={() => setCityOpen(null)} />}
      {info && data && <InfoBox info={info} data={data} active={active} onClose={() => setInfo(null)} />}
    </div>
  );
}

function Toggle({ active, setActive, days }: { active: boolean; setActive: (v: boolean) => void; days: number }) {
  const opt = (on: boolean, label: string) => (
    <button type="button" onClick={() => setActive(on)} aria-pressed={active === on}
      className="rounded-full px-3 py-1.5 text-[13px] font-semibold"
      style={active === on ? { background: C.forest, color: "#fff" } : { color: C.forest }}>
      {label}
    </button>
  );
  return (
    <div className="flex rounded-full border p-0.5" style={{ borderColor: C.line }} data-testid="pp-toggle">
      {opt(false, "All accounts")}
      {opt(true, `Played in last ${days} days`)}
    </div>
  );
}

type Open = (i: InfoInput) => void;

/** A number that opens its info box. */
function Num({ v, of, onClick, testId }: { v: number; of?: number; onClick: () => void; testId?: string }) {
  return (
    <button type="button" onClick={onClick} data-testid={testId}
      className="text-left tabular-nums underline decoration-dotted underline-offset-4 hover:decoration-solid"
      style={{ color: C.ink, textDecorationColor: "#b9c4be" }}>
      <span className="font-semibold">{n(v)}</span>
      {of !== undefined && <span className="ml-1 text-[12px]" style={{ color: C.muted }}>{pctOf(v, of)}</span>}
    </button>
  );
}

function Sections({ data, open, openCity }: { data: Resp; open: Open; openCity: (c: City) => void }) {
  const t = data.total!;
  const formatKeys = t.formats.map((f) => f.key);
  const fmtOf = (s: Summary, key: string) => s.formats.find((f) => f.key === key)?.count ?? 0;
  const label = (key: string) => t.formats.find((f) => f.key === key)?.label ?? key;
  const playersNum = (s: Summary, city: string | null, cityLabel: string) => (
    <Num v={s.players} onClick={() => open({ kind: "rows", metric: "players", city, title: `${cityLabel} · Players`, count: s.players })} />
  );
  const top = (s: Summary, list: "nations" | "clubs", city: string | null, cityLabel: string, k = TOP) => (
    <span className="flex flex-wrap gap-x-3 gap-y-1">
      {s[list].slice(0, k).map((x) => (
        <span key={x.key} className="whitespace-nowrap">
          <span style={{ color: C.ink }}>{x.label}</span>{" "}
          <Num v={x.count} onClick={() => open({ kind: "rows", metric: list === "nations" ? "nation" : "club", value: x.key, city, title: `${cityLabel} · ${x.label}`, count: x.count })} />
        </span>
      ))}
      {s[list].length === 0 && <span style={{ color: C.muted }}>–</span>}
    </span>
  );
  const cityCell = (c: City) => (
    <button type="button" onClick={() => openCity(c)} className="font-semibold hover:underline" style={{ color: C.forest }} data-testid={`pp-city-${c.code}`}>{c.label}</button>
  );

  return (
    <div className="flex flex-col gap-8">
      {/* MATCH FORMATS */}
      <Section title="Match formats">
        <Totals>
          <Tile label="Players">{playersNum(t, null, "All cities")}</Tile>
          {t.formats.map((f) => (
            <Tile key={f.key} label={f.label}>
              <Num v={f.count} of={t.players} onClick={() => open({ kind: "rows", metric: "format", value: f.key, city: null, title: `All cities · ${f.label}`, count: f.count })} />
            </Tile>
          ))}
        </Totals>
        <Table head={["City", "Players", ...formatKeys.map(label)]}>
          {data.cities.map((c) => (
            <tr key={c.code}>
              <Td>{cityCell(c)}</Td>
              <Td>{playersNum(c, c.code, c.label)}</Td>
              {formatKeys.map((k) => (
                <Td key={k}><Num v={fmtOf(c, k)} of={c.players} onClick={() => open({ kind: "rows", metric: "format", value: k, city: c.code, title: `${c.label} · ${label(k)}`, count: fmtOf(c, k) })} /></Td>
              ))}
            </tr>
          ))}
        </Table>
      </Section>

      {/* NATIONS */}
      <Section title="Nations">
        <Totals>
          <Tile label="Picked a nation"><Num v={t.nationPicked} of={t.players} onClick={() => open({ kind: "rows", metric: "nationPicked", city: null, title: "All cities · Picked a nation", count: t.nationPicked })} /></Tile>
          <Tile label="Countries"><Num v={t.countries} onClick={() => open({ kind: "list", items: t.nations, city: null, title: "All cities · Countries", count: t.countries })} /></Tile>
          <Tile label="Top nations" wide>{top(t, "nations", null, "All cities", 5)}</Tile>
        </Totals>
        <Table head={["City", "Players", "Picked a nation", "Countries", "Top nations"]}>
          {data.cities.map((c) => (
            <tr key={c.code}>
              <Td>{cityCell(c)}</Td>
              <Td>{playersNum(c, c.code, c.label)}</Td>
              <Td><Num v={c.nationPicked} of={c.players} onClick={() => open({ kind: "rows", metric: "nationPicked", city: c.code, title: `${c.label} · Picked a nation`, count: c.nationPicked })} /></Td>
              <Td><Num v={c.countries} onClick={() => open({ kind: "list", items: c.nations, city: c.code, title: `${c.label} · Countries`, count: c.countries })} /></Td>
              <Td>{top(c, "nations", c.code, c.label)}</Td>
            </tr>
          ))}
        </Table>
      </Section>

      {/* CLUBS */}
      <Section title="Clubs">
        <Totals>
          <Tile label="Picked a club"><Num v={t.clubPicked} of={t.players} onClick={() => open({ kind: "rows", metric: "clubPicked", city: null, title: "All cities · Picked a club", count: t.clubPicked })} /></Tile>
          <Tile label="No club"><Num v={t.noClub} of={t.players} onClick={() => open({ kind: "rows", metric: "noClub", city: null, title: "All cities · No club", count: t.noClub })} /></Tile>
          <Tile label="Top clubs" wide>{top(t, "clubs", null, "All cities", 5)}</Tile>
        </Totals>
        <Table head={["City", "Players", "Picked a club", "No club", "Top clubs"]}>
          {data.cities.map((c) => (
            <tr key={c.code}>
              <Td>{cityCell(c)}</Td>
              <Td>{playersNum(c, c.code, c.label)}</Td>
              <Td><Num v={c.clubPicked} of={c.players} onClick={() => open({ kind: "rows", metric: "clubPicked", city: c.code, title: `${c.label} · Picked a club`, count: c.clubPicked })} /></Td>
              <Td><Num v={c.noClub} of={c.players} onClick={() => open({ kind: "rows", metric: "noClub", city: c.code, title: `${c.label} · No club`, count: c.noClub })} /></Td>
              <Td>{top(c, "clubs", c.code, c.label)}</Td>
            </tr>
          ))}
        </Table>
      </Section>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="m-0 text-[16px] font-bold" style={{ color: C.forest }}>{title}</h2>
      {children}
    </section>
  );
}
function Totals({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-wrap gap-2">{children}</div>;
}
function Tile({ label, children, wide }: { label: string; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="rounded-xl border bg-white px-3 py-2" style={{ borderColor: C.line, minWidth: wide ? 260 : 96, flex: wide ? "1 1 260px" : undefined }}>
      <div className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: C.muted }}>{label}</div>
      <div className="mt-0.5 text-[15px]">{children}</div>
    </div>
  );
}
function Table({ head, children }: { head: string[]; children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto rounded-xl border bg-white" style={{ borderColor: C.line }}>
      <table className="w-full border-collapse text-[13px]">
        <thead>
          <tr>{head.map((h) => (
            <th key={h} className="whitespace-nowrap px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wide" style={{ color: C.muted, borderBottom: `1px solid ${C.line}` }}>{h}</th>
          ))}</tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
function Td({ children }: { children: React.ReactNode }) {
  return <td className="px-3 py-2 align-top" style={{ borderBottom: `1px solid ${C.hair}` }}>{children}</td>;
}

function Modal({ title, onClose, children, testId }: { title: string; onClose: () => void; children: React.ReactNode; testId: string }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto p-4 sm:p-10" style={{ background: "rgba(13,59,46,.28)" }} onClick={onClose}>
      <div className="w-full max-w-[860px] rounded-2xl bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()} data-testid={testId} role="dialog" aria-label={title}>
        <div className="mb-3 flex items-start justify-between gap-4">
          <h2 className="m-0 text-[18px] font-bold" style={{ color: C.forest }}>{title}</h2>
          <button type="button" onClick={onClose} className="rounded-lg px-2 py-1 text-[13px] font-semibold" style={{ color: C.forest }} aria-label="Close">Close</button>
        </div>
        {children}
      </div>
    </div>
  );
}

/** Every format, every nation, every club for one city. */
function CityPanel({ city, open, onClose }: { city: City; open: Open; onClose: () => void }) {
  const list = (items: Count[], metric: Metric, of: number | undefined) => (
    <div className="flex flex-col">
      {items.length === 0 && <span className="text-[13px]" style={{ color: C.muted }}>–</span>}
      {items.map((x) => (
        <div key={x.key} className="flex items-baseline justify-between gap-3 py-1 text-[13px]" style={{ borderBottom: `1px solid ${C.hair}` }}>
          <span style={{ color: C.ink }}>{x.label}</span>
          <Num v={x.count} of={of} onClick={() => open({ kind: "rows", metric, value: x.key, city: city.code, title: `${city.label} · ${x.label}`, count: x.count })} />
        </div>
      ))}
    </div>
  );
  return (
    <Modal title={city.label} onClose={onClose} testId="pp-city-panel">
      <div className="mb-4 text-[13px]" style={{ color: C.muted }}>
        Players <Num v={city.players} onClick={() => open({ kind: "rows", metric: "players", city: city.code, title: `${city.label} · Players`, count: city.players })} />
      </div>
      <div className="grid gap-6 sm:grid-cols-3">
        <div><h3 className="mb-1 mt-0 text-[13px] font-bold" style={{ color: C.forest }}>Match formats</h3>{list(city.formats, "format", city.players)}</div>
        <div><h3 className="mb-1 mt-0 text-[13px] font-bold" style={{ color: C.forest }}>Nations · {n(city.countries)}</h3>{list(city.nations, "nation", undefined)}</div>
        <div><h3 className="mb-1 mt-0 text-[13px] font-bold" style={{ color: C.forest }}>Clubs · {n(city.clubs.length)}</h3>{list(city.clubs, "club", undefined)}</div>
      </div>
    </Modal>
  );
}

const SHOW_ROWS = 300;

/** The rows behind one number. */
function InfoBox({ info, data, active, onClose }: { info: Info; data: Resp; active: boolean; onClose: () => void }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (info.kind !== "rows") return;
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
        {info.kind === "rows" && info.metric === "players" && info.city === null && (
          <> · accounts not counted: {n(data.excluded.staffEmail)} @matchday.com or @playmatchday.com, {n(data.excluded.fakeFlag)} flagged fake, {n(data.excluded.notRead)} not yet read from the backend</>
        )}
      </div>

      {info.kind === "list" ? (
        <RowsTable head={["Nation", "Players"]} rows={info.items.map((x) => [x.label, n(x.count)])} />
      ) : err ? (
        <p className="text-[13px]" style={{ color: "#b4321f" }}>{err}</p>
      ) : !rows ? (
        <p className="text-[13px]" style={{ color: C.muted }}>Loading rows…</p>
      ) : (
        <>
          <div className="mb-2 flex items-center justify-between gap-3 text-[12px]" style={{ color: C.muted }}>
            <span data-testid="pp-info-rowcount">
              {n(rows.length)} rows{rows.length > SHOW_ROWS ? `, first ${SHOW_ROWS} shown` : ""}
              {mismatch && <span style={{ color: "#b4321f" }}> · does not match {n(info.count)}: the data changed since the page loaded</span>}
            </span>
            {csv && <a href={csv} download={`${info.title.replace(/[^A-Za-z0-9]+/g, "-")}.csv`} className="font-semibold" style={{ color: C.forest }}>Download CSV</a>}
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
            <tr key={i}>{r.map((v, j) => <td key={j} className="px-2.5 py-1" style={{ borderBottom: `1px solid ${C.hair}`, color: C.ink }}>{v}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
