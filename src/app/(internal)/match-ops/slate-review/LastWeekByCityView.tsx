"use client";

// SLATE REVIEW (Ryan, 2026-12-14): the "Last Week by City" report, live, under the Slate Review name. The numbers are the script's
// (scripts/last-week-by-city.mts and this page both run src/lib/lastWeekByCity.ts), and the cards are its
// markup and CSS (lastWeekByCityView.ts), so the page, the script's file and the PDF cannot drift apart.
//
// One card per city, alphabetical. Top to bottom: head (dot, pills, Last 4 weeks), Revenue and Net over the
// last 4 weeks (2026-12-21; two more columns end Money by Field), Notes (editable, saves
// on blur), Watch, Cancels, Player Reviews, Money by Field. Then, collapsed, Cancel patterns (the old page's
// one section that stays).
//
// ALL CITIES (Ryan, 2026-12-29): one card above the first city, the city strips added up week by week
// (allCitiesCardHtml). Only when the city filter is All cities and the account is not confined to a city; the
// PDF carries it under the same rule.
//
// A CITY MANAGER sees their own city's card only, Money by Field included, and edits that city's note. The
// route filters on the server; the hidden city filter here is a courtesy.
//
// DOWNLOAD PDF prints the same standalone page the script writes (with the Notes, one city per page) from a
// hidden frame; the browser's print dialog saves it as a PDF (Letter landscape is set by the page's CSS).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "@/lib/supabase";
import { useAuth, isCityManager } from "@/lib/useAuth";
import { normalizeCity } from "@/lib/cityMap";
import { shortWho } from "@/lib/notes";
import {
  addDaysYmd, allCitiesCardHtml, cardRowsHtml, noteBodyHtml, offerLines, offerLinesHtml, cardTopHtml, lastFullWeekStart, lwCss, lwNotesCss, lwPageHtml, lwTrendCss, moneyTableHtml, rangeLabel, trendStripHtml,
  type LwCity, type LwNote, type LwReport,
} from "@/lib/lastWeekByCityView";
import CancelPatterns from "./CancelPatterns";

const S = ".lwbc ";
const chicagoToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
const mondayOf = (ymd: string) => { const dow = new Date(`${ymd}T12:00:00Z`).getUTCDay(); return addDaysYmd(ymd, -((dow + 6) % 7)); };
const fmtWhen = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

async function authFetch(path: string, init?: RequestInit): Promise<Response> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  return fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init?.headers ?? {}) },
    cache: "no-store",
  });
}

type Payload = { report: LwReport; notes: LwNote[]; notesAvailable: boolean; scope: string | null };

/* The page's own bits on top of the script's CSS: the controls bar, the editable Notes box, the collapsed
 * Cancel patterns section. Scoped under .lwbc like the rest.
 * MONEY BY FIELD WITHOUT SIDEWAYS SCROLL (Ryan, 2026-12-14): the page is 1180px wide instead of the file's
 * 780px, which fits all sixteen columns on a laptop; on a narrower screen the table still scrolls inside
 * the card, with the Field column pinned so every row keeps its name. The PDF and the script's file keep
 * their own print widths. */
const PAGE_CSS = `${S}.wrap{max-width:1180px}
${S}.money th.f,${S}.money td.f{position:sticky;left:0;z-index:1;background:#fff;box-shadow:1px 0 0 #f0ece2}
${S}.bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 14px}
${S}.bar button,${S}.bar select,${S}.bar input{font:inherit;font-size:13px;border:1px solid #d9d2c2;background:#fff;border-radius:10px;padding:6px 10px;color:#15241f;min-height:34px}
${S}.bar button:disabled{opacity:.45;cursor:not-allowed}
${S}.bar .wk{font-weight:700;color:#003326;font-size:14px;padding:0 4px}
${S}.bar .sp{flex:1}
${S}.bar .pdf{background:#003326;color:#f4eee1;border-color:#003326;font-weight:600}
${S}.meta{font-size:11.5px;color:#6b7a75;margin:-6px 0 12px}
${S}.meta button{font:inherit;color:#1d4fb8;background:none;border:0;padding:0;cursor:pointer;text-decoration:underline}
${S}.note textarea{width:100%;box-sizing:border-box;font:inherit;font-weight:400;color:inherit;font-size:inherit;line-height:1.45;border:1px dashed transparent;border-radius:8px;padding:2px 6px;margin:-3px -7px;background:transparent;resize:none;overflow:hidden}
${S}.note textarea:hover{border-color:#e6e0d2}
${S}.note textarea:focus{outline:none;border-color:#003326;border-style:solid;background:#fffdf7}
${S}.note textarea::placeholder{font-weight:400;color:#9aa6a1}
${S}.note .shown{cursor:text;border:1px dashed transparent;border-radius:8px;padding:2px 6px;margin:-3px -7px;white-space:normal}
${S}.note .shown:hover{border-color:#e6e0d2}
${S}.note .shown:focus{outline:none;border-color:#003326}
${S}.note .who{font-size:11px;color:#6b7a75;font-weight:400;margin-top:2px}
${S}.note .who.err{color:#d93a25}
${S}.empty{background:#fff;border-radius:16px;padding:22px;color:#4a5a55;font-size:14px}
${S}details.cxp{background:#fff;border-radius:16px;padding:14px 20px;margin-top:22px}
${S}details.cxp summary{cursor:pointer;font-weight:700;color:#003326;font-size:15px}
${S}details.cxp .cxp-city{display:flex;gap:8px;align-items:center;margin:12px 0;font-size:13px}
${S}details.cxp select{font:inherit;font-size:13px;border:1px solid #d9d2c2;border-radius:8px;padding:4px 8px}`;

export default function LastWeekByCityView() {
  const { appUser } = useAuth();
  const confined = isCityManager(appUser) && !appUser?.is_admin;
  const latest = useMemo(() => lastFullWeekStart(chicagoToday()), []);
  const [week, setWeek] = useState(latest);
  const [cityFilter, setCityFilter] = useState<string>("");
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const reqId = useRef(0);

  const load = useCallback(async (w: string, fresh = false) => {
    const id = ++reqId.current;
    setLoading(true); setError(null);
    try {
      const res = await authFetch(`/api/last-week-by-city?week=${w}${fresh ? "&fresh=1" : ""}`);
      const j = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      if (id !== reqId.current) return;
      if (!res.ok) { setError(j.error ?? `HTTP ${res.status}`); setData(null); }
      else setData(j as Payload);
    } catch (e) {
      if (id === reqId.current) { setError(e instanceof Error ? e.message : String(e)); setData(null); }
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  }, []);
  useEffect(() => { void load(week); }, [week, load]);

  const notesBy = useMemo(() => new Map((data?.notes ?? []).map((n) => [n.city, n])), [data]);
  const setNote = (city: string, n: LwNote | null) => setData((d) => d && ({ ...d, notes: [...d.notes.filter((x) => x.city !== city), ...(n ? [n] : [])] }));

  const report = data?.report.weekStart === week ? data.report : null;
  const shown = useMemo(() => (report?.cities ?? []).filter((c) => !cityFilter || c.key === cityFilter), [report, cityFilter]);
  /* All cities: the filter is on All cities, and the report is every city's (a city manager's is one city). */
  const allCities = !!report && !cityFilter && !confined && !data?.scope;
  const moneyBy = useMemo(() => new Map((report?.money ?? []).map((m) => [m.key, m])), [report]);

  /* PDF: the script's standalone page plus the Notes, one city per page, printed from a hidden frame. */
  const downloadPdf = () => {
    if (!report) return;
    const notes: Record<string, string> = {};
    for (const n of data?.notes ?? []) notes[n.city] = n.body;
    const html = lwPageHtml({ range: report.range, cities: shown, money: report.money },
      { notes, onePerPage: true, trendWeeks: report.weeks, allCities, title: "Slate Review", docTitle: `Slate Review, ${report.range}${cityFilter ? `, ${shown[0]?.label ?? ""}` : ""}` });
    const frame = document.createElement("iframe");
    frame.setAttribute("aria-hidden", "true");
    Object.assign(frame.style, { position: "fixed", right: "0", bottom: "0", width: "0", height: "0", border: "0" });
    document.body.appendChild(frame);
    const doc = frame.contentDocument!;
    doc.open(); doc.write(html); doc.close();
    const prevTitle = document.title;
    // Chrome names the saved PDF after the top document's title.
    document.title = doc.title;
    const done = () => { document.title = prevTitle; setTimeout(() => frame.remove(), 1000); };
    setTimeout(() => {
      frame.contentWindow?.addEventListener("afterprint", done, { once: true });
      frame.contentWindow?.focus();
      frame.contentWindow?.print();
      setTimeout(done, 60_000);
    }, 250);
  };

  const canNext = week < latest;
  return (
    <div className="lwbc">
      <style>{`${lwCss(S)}\n${lwNotesCss(S)}\n${lwTrendCss(S)}\n${PAGE_CSS}`}</style>
      <div className="wrap">
        <header><h1>Slate Review</h1><p>{rangeLabel(week)} · Cancels are low players only. Weather and facility cancels are left out.</p></header>

        <div className="bar">
          <button type="button" aria-label="Previous week" onClick={() => setWeek(addDaysYmd(week, -7))}>◀</button>
          <span className="wk">{rangeLabel(week)}</span>
          <button type="button" aria-label="Next week" disabled={!canNext} onClick={() => setWeek(addDaysYmd(week, 7))}>▶</button>
          <input type="date" aria-label="Pick a week" value={week} max={addDaysYmd(latest, 6)}
            onChange={(e) => { if (e.target.value) { const m = mondayOf(e.target.value); setWeek(m > latest ? latest : m); } }} />
          {!confined && (
            <select aria-label="City" value={cityFilter} onChange={(e) => setCityFilter(e.target.value)}>
              <option value="">All cities</option>
              {(report?.cities ?? []).map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
            </select>
          )}
          <span className="sp" />
          <button type="button" className="pdf" onClick={downloadPdf} disabled={!report || loading || shown.length === 0}
            title="Opens the print dialog with one city per page. Choose Save as PDF.">Download PDF</button>
        </div>
        {report && (
          <div className="meta">
            Built {fmtWhen(report.builtAt)} from Clubhouse&apos;s copy of MatchDay. {loading ? "Loading…" : <button type="button" onClick={() => void load(week, true)}>Rebuild now</button>}
          </div>
        )}

        {error && <div className="empty">Could not load the report: {error}</div>}
        {!error && !report && <div className="empty">{loading ? "Building the report for this week. The first load of a week takes about 15 seconds." : "No report."}</div>}
        {report && shown.length === 0 && <div className="empty">No city had a match this week.</div>}
        {report && allCities && <div style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: allCitiesCardHtml(shown, report.money, report.weeks) }} />}
        {report && shown.map((c) => (
          <CityCard key={c.key} c={c} money={moneyBy.get(c.key) ? moneyTableHtml(moneyBy.get(c.key)!, "hover", true) : ""} week={week}
            trend={trendStripHtml(moneyBy.get(c.key), report.weeks)}
            offers={offerLines(moneyBy.get(c.key))} offersError={data?.report.offersError ?? null}
            note={notesBy.get(c.key) ?? null} notesAvailable={data?.notesAvailable ?? false} onSaved={(n) => setNote(c.key, n)} />
        ))}

        <CancelPatternsSection cities={report?.cities ?? []} pick={cityFilter || (confined ? report?.cities[0]?.key ?? "" : "")} lockCity={confined} />
      </div>
    </div>
  );
}

function CityCard({ c, money, trend, week, note, notesAvailable, onSaved, offers, offersError }: {
  c: LwCity; money: string; trend: string; week: string; note: LwNote | null; notesAvailable: boolean; onSaved: (n: LwNote | null) => void;
  offers: { place: string; line: string }[]; offersError: string | null;
}) {
  return (
    <section className={`card ${c.colour}`} data-city={c.key}>
      <div style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: cardTopHtml(c) + trend }} />
      <NotesRow city={c.key} week={week} note={note} available={notesAvailable} onSaved={onSaved} offers={offers} offersError={offersError} />
      <div style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: cardRowsHtml(c) + money }} />
    </section>
  );
}

/** Notes: the first row of the card, regular weight. Shows the note as text (lines as bullets); a click
 *  opens the box. Saves on blur; shows who saved it and when. */
function NotesRow({ city, week, note, available, onSaved, offers, offersError }: { city: string; week: string; note: LwNote | null; available: boolean; onSaved: (n: LwNote | null) => void;
  offers: { place: string; line: string }[]; offersError: string | null }) {
  const [text, setText] = useState(note?.body ?? "");
  const [state, setState] = useState<{ saving: boolean; err: string | null }>({ saving: false, err: null });
  const [editing, setEditing] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { setText(note?.body ?? ""); setState({ saving: false, err: null }); }, [note?.body, week, city]);
  const fit = () => { const el = ref.current; if (el) { el.style.height = "auto"; el.style.height = `${el.scrollHeight}px`; } };
  useEffect(fit, [text, editing]);
  useEffect(() => { if (editing) ref.current?.focus(); }, [editing]);
  const open = () => { if (available && !state.saving) setEditing(true); };

  const save = async () => {
    const body = text.trim();
    if (body === (note?.body ?? "")) return;
    setState({ saving: true, err: null });
    try {
      const res = await authFetch("/api/last-week-by-city/notes", { method: "PUT", body: JSON.stringify({ city, weekStart: week, body }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { setState({ saving: false, err: j.error ?? `Not saved (HTTP ${res.status}).` }); return; }
      setState({ saving: false, err: null });
      if (!j.unchanged) onSaved(j.note ?? null);
    } catch (e) {
      setState({ saving: false, err: `Not saved: ${e instanceof Error ? e.message : String(e)}` });
    }
  };

  return (
    <div className="row note">
      <div className="k">Notes</div>
      <div className="v" style={{ flex: 1, minWidth: 0 }}>
        {/* The field's offers that week (2026-12-17): drawn from the report, not part of the note, not editable. */}
        {offers.length > 0 && <div dangerouslySetInnerHTML={{ __html: offerLinesHtml(offers) }} />}
        {offersError && <div className="who err">Offers could not be read for this report, so none are listed and Free shows no offer names ({offersError}).</div>}
        {!editing && text.trim()
          ? <div className="shown" role="button" tabIndex={available ? 0 : -1} aria-label={`Edit notes for ${city}, week of ${week}`}
              onClick={open} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); open(); } }}
              dangerouslySetInnerHTML={{ __html: noteBodyHtml(text) }} />
          : <textarea ref={ref} rows={1} value={text} disabled={!available || state.saving} maxLength={4000}
              placeholder={available ? "Add a note for this week" : "Notes wait on migration 0283"}
              aria-label={`Notes for ${city}, week of ${week}`}
              onFocus={() => setEditing(true)}
              onChange={(e) => setText(e.target.value)} onBlur={() => { setEditing(false); void save(); }} />}
        {state.err ? <div className="who err">{state.err}</div>
          : state.saving ? <div className="who">Saving…</div>
          : note ? <div className="who">{shortWho(note.updatedBy)}, {fmtWhen(note.updatedAt)}</div> : null}
      </div>
    </div>
  );
}

/** The old page's Cancel patterns, collapsed. Mounts (and reads) only when opened. */
function CancelPatternsSection({ cities, pick, lockCity }: { cities: LwCity[]; pick: string; lockCity: boolean }) {
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState("");
  const key = pick || chosen || cities[0]?.key || "";
  const cockpit = normalizeCity(key);
  return (
    <details className="cxp" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary>Cancel patterns</summary>
      {open && (
        <>
          {!pick && !lockCity && cities.length > 0 && (
            <div className="cxp-city">City
              <select value={key} onChange={(e) => setChosen(e.target.value)}>
                {cities.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
              </select>
            </div>
          )}
          {pick && <div className="cxp-city">{cities.find((c) => c.key === key)?.label ?? key}</div>}
          {cockpit ? <CancelPatterns city={cockpit} /> : <p style={{ fontSize: 13 }}>No city to show.</p>}
        </>
      )}
    </details>
  );
}
