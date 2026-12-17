"use client";

/* FIELD MAP AND WALKING STEPS, the field panel's last section (Figma 9TgSk4sYqq4nNoTH73wRRs, node 23077:44, Dec 16).
 * 1.93, local backend only until 1.93 ships: renders nothing unless the backend sends the field's mapSteps.
 *
 *   Map photo   field.map; Replace uploads through /api/covers/fields/{id}/map/image (the covers' upload, the
 *               256-colour guard included). The FIELD badge is each match's fieldNumber, so there is no label box.
 *   Steps       up to 6 cards: drag handle (or arrow keys on it), number (the last in neon), title, optional detail,
 *               a live count on each box (60 max, an emoji is one), trash. "Save steps" sends the whole list; an empty
 *               list clears it. A refusal about one step is shown on that step's card.
 *   Preview     the app's bottom sheet, live as staff type: FIELD badge from the next upcoming match's field number
 *               ("FIELD" alone when there is none), the venue, the numbered steps with their line, GET DIRECTIONS.
 *
 * Edit controls are hidden, not greyed, where the account may not edit (no EDIT MATCHES, or a city manager on another
 * city's field): the route says which, and refuses the write itself either way. */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { MAP_STEPS_MAX, MAP_STEP_TEXT_MAX, sameSteps, stepChars, stepProblems, stepsForSave, type DraftStep, type MapStep } from "@/lib/fieldMapSteps";
import { coverFileProblem } from "@/lib/fieldCovers";
import { coversGetJson, coversWrite, useCoversStatus } from "./coversClient";
import { COVER_CSS } from "./coverCss";

type MapRead = { available: boolean; map: string | null; steps: MapStep[] | null; venue: string; fieldNumber: string | null;
  canEdit: boolean; noEditReason: string | null };

let seq = 0;
const draftOf = (steps: MapStep[] | null): DraftStep[] => (steps ?? []).map((s) => ({ key: `s${++seq}`, title: s.title, detail: s.detail ?? "" }));

const NEON = "#2CDB87";
const DARK = "#003326";

export default function FieldMapSection({ fieldId }: { fieldId: number }) {
  const status = useCoversStatus();
  const [data, setData] = useState<MapRead | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [draft, setDraft] = useState<DraftStep[]>([]);
  const [saved, setSaved] = useState<MapStep[] | null>(null);
  const [errors, setErrors] = useState<Map<number, string>>(new Map());
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [mapMsg, setMapMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [mapBusy, setMapBusy] = useState(false);
  const [drag, setDrag] = useState<string | null>(null);
  const dragKey = useRef<string | null>(null);
  const stepsRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async () => {
    const r = await coversGetJson<MapRead>(`/api/covers/fields/${fieldId}/map`);
    if (!r.ok) { setErr(r.error); return; }
    setErr(null); setData(r.data); setSaved(r.data.steps); setDraft(draftOf(r.data.steps)); setErrors(new Map());
  }, [fieldId]);
  useEffect(() => { if (status?.available) void load(); }, [status?.available, load]);

  if (!status?.available) return null;
  if (err) return <Shell><p className="fc-verdict bad" data-testid="fm-load-error">Couldn&rsquo;t load the field map: {err}</p></Shell>;
  if (!data) return <Shell><p className="fc-note">Loading the field map…</p></Shell>;
  if (!data.available) return null;

  const canEdit = data.canEdit;
  const dirty = !sameSteps(stepsForSave(draft), saved);
  const full = draft.length >= MAP_STEPS_MAX;

  const edit = (fn: (d: DraftStep[]) => DraftStep[]) => { setDraft((d) => fn(d)); setJustSaved(false); setMsg(null); setErrors(new Map()); };
  const setField = (i: number, k: "title" | "detail", v: string) => edit((d) => d.map((s, j) => (j === i ? { ...s, [k]: v } : s)));
  const move = (from: number, to: number) => {
    if (to < 0 || to >= draft.length || from === to) return;
    edit((d) => { const n = d.slice(); const [s] = n.splice(from, 1); n.splice(to, 0, s); return n; });
  };

  /* POINTER DRAG, not HTML5 drag and drop: a mouse, a pen and touch alike. Listened for on the WINDOW while it lasts:
   * reordering moves the card's DOM node, which drops pointer capture, so the handle would stop hearing the pointer.
   * Tracked by the step's KEY, never its index: several moves can arrive before React renders the last one. */
  function startDrag(key: string) {
    dragKey.current = key; setDrag(key);
    const onMove = (ev: PointerEvent) => {
      const from = dragKey.current;
      if (!from) return;
      const cards = Array.from(stepsRef.current?.querySelectorAll<HTMLElement>("[data-key]") ?? []);
      const over = cards.find((c) => { const r = c.getBoundingClientRect(); return ev.clientY >= r.top && ev.clientY <= r.bottom; })?.dataset.key;
      if (!over || over === from) return;
      edit((d) => {
        const a = d.findIndex((x) => x.key === from), b = d.findIndex((x) => x.key === over);
        if (a < 0 || b < 0) return d;
        const n = d.slice(); const [m] = n.splice(a, 1); n.splice(b, 0, m); return n;
      });
    };
    const stop = () => {
      dragKey.current = null; setDrag(null);
      window.removeEventListener("pointermove", onMove); window.removeEventListener("pointerup", stop); window.removeEventListener("pointercancel", stop);
    };
    window.addEventListener("pointermove", onMove); window.addEventListener("pointerup", stop); window.addEventListener("pointercancel", stop);
  }

  async function save() {
    if (busy || !canEdit) return;
    const problems = stepProblems(draft);
    if (problems.size) { setErrors(problems); setMsg({ text: "Not saved: fix the step marked below.", ok: false }); return; }
    setBusy(true); setMsg(null);
    try {
      const body = stepsForSave(draft);
      const res = await coversWrite(`/api/covers/fields/${fieldId}/map`, { method: "PUT", json: { mapSteps: body } },
        body.length ? "the walking steps saved" : "the walking steps cleared");
      const step = typeof res.body.step === "number" ? res.body.step : null;
      if (step && res.verdict === "FAILED") {
        const why = String(res.body.error ?? "Refused.").replace(/^Step \d+:\s*/, "");
        setErrors(new Map([[step, why.charAt(0).toUpperCase() + why.slice(1) + (/[.!?]$/.test(why) ? "" : ".")]]));
        setMsg({ text: `Not saved: step ${step} was refused. Nothing changed.`, ok: false });
        return;
      }
      if (res.verdict === "LANDED") {
        const after = (res.body.steps as MapStep[] | null | undefined) ?? null;
        setSaved(after); setDraft(draftOf(after)); setErrors(new Map()); setJustSaved(true);
        setMsg({ text: after?.length ? "Saved. Players see these steps now (read back from the API)." : "Cleared. This field has no walking steps now (read back from the API).", ok: true });
      } else setMsg({ text: res.line, ok: false });
    } finally { setBusy(false); }
  }

  async function replaceMap(file: File) {
    const problem = coverFileProblem(file);
    if (problem) { setMapMsg({ text: problem, ok: false }); return; }
    setMapBusy(true); setMapMsg(null);
    try {
      const form = new FormData();
      form.set("file", file);
      const res = await coversWrite(`/api/covers/fields/${fieldId}/map/image`, { method: "PUT", form }, "the map photo replaced");
      if (res.verdict === "LANDED" && typeof res.body.map === "string") setData((d) => (d ? { ...d, map: res.body.map as string } : d));
      setMapMsg({ text: res.line, ok: res.verdict === "LANDED" });
    } finally { setMapBusy(false); if (fileRef.current) fileRef.current.value = ""; }
  }

  const preview = stepsForSave(draft).filter((s) => s.title);

  return (
    <Shell>
      <div className="fm-grid">
        <div className="fm-left">
          <div className="fm-map" data-testid="fm-map">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            {data.map ? <img src={data.map} alt="Field map" data-testid="fm-map-img" /> : <div className="fm-nomap">No map</div>}
            <div>
              <b className="fm-h">Map photo</b>
              {canEdit && <>
                <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp" hidden data-testid="fm-map-file"
                  onChange={(e) => { const f = e.target.files?.[0]; if (f) void replaceMap(f); }} />
                <button type="button" className="fc-btn pri fm-rep" disabled={mapBusy} data-testid="fm-map-replace"
                  onClick={() => fileRef.current?.click()}>{mapBusy ? "Uploading…" : data.map ? "Replace" : "Add map"}</button>
              </>}
              <p className="fc-why">The FIELD badge comes from each match&rsquo;s field number.</p>
              {mapMsg && <p className={"fc-verdict " + (mapMsg.ok ? "ok" : "bad")} data-testid="fm-map-msg">{mapMsg.text}</p>}
            </div>
          </div>

          <div className="fm-sh"><b className="fm-h">Walking steps</b> <span data-testid="fm-count">{draft.length} of {MAP_STEPS_MAX}</span></div>

          {draft.length === 0 && <p className="fc-note" data-testid="fm-none">No walking steps. Players see the map alone.</p>}
          <div className="fm-steps" data-testid="fm-steps" ref={stepsRef}>
            {draft.map((s, i) => {
              const last = i === draft.length - 1;
              const e = errors.get(i + 1);
              return (
                <div key={s.key} data-key={s.key} data-testid="fm-step" data-step={i + 1}
                  className={"fm-step" + (e ? " bad" : "") + (drag === s.key ? " dragging" : "")}>
                  {canEdit ? (
                    <button type="button" className="fm-handle" aria-label={`Move step ${i + 1} (arrow keys)`} title="Drag to reorder"
                      data-testid="fm-handle"
                      /* startDrag: the card moves live to whichever card the pointer is over */
                      onPointerDown={(ev) => { ev.preventDefault(); startDrag(s.key); }}
                      onKeyDown={(ev) => {
                        if (ev.key === "ArrowUp") { ev.preventDefault(); move(i, i - 1); }
                        if (ev.key === "ArrowDown") { ev.preventDefault(); move(i, i + 1); }
                      }}>
                      <svg width="10" height="16" viewBox="0 0 10 16" aria-hidden="true">{[2, 8, 14].flatMap((y) => [2, 8].map((x) => <circle key={`${x}${y}`} cx={x} cy={y} r="1.6" fill="currentColor" />))}</svg>
                    </button>
                  ) : <span className="fm-handle-off" />}
                  <span className="fm-num" style={{ background: last ? NEON : DARK, color: last ? DARK : "#fff" }}>{i + 1}</span>
                  <div className="fm-boxes">
                    <Box value={s.title} placeholder="Title, e.g. Park in the main lot" readOnly={!canEdit} testid="fm-title"
                      onChange={(v) => setField(i, "title", v)} />
                    <Box value={s.detail} placeholder="Detail (optional)" readOnly={!canEdit} light testid="fm-detail"
                      onChange={(v) => setField(i, "detail", v)} />
                    {e && <span className="fc-bad" data-testid="fm-step-error">{e}</span>}
                  </div>
                  {canEdit && (
                    <button type="button" className="fm-trash" aria-label={`Remove step ${i + 1}`} title="Remove step" data-testid="fm-trash"
                      onClick={() => edit((d) => d.filter((_, j) => j !== i))}>
                      <svg width="16" height="18" viewBox="0 0 16 18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                        <path d="M1.5 4h13M6 4V2.2h4V4M3 4l.8 12h8.4L13 4M6.3 7v6M9.7 7v6" />
                      </svg>
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {canEdit && <>
            <button type="button" className="fm-add" disabled={full} data-testid="fm-add"
              onClick={() => edit((d) => [...d, { key: `s${++seq}`, title: "", detail: "" }])}>{full ? `${MAP_STEPS_MAX} steps max` : "+ Add step"}</button>
            <div className="fm-save">
              <button type="button" className="fc-btn pri" disabled={busy || !dirty} data-testid="fm-save" onClick={() => void save()}>
                {busy ? "Saving…" : justSaved && !dirty ? "Saved ✓" : "Save steps"}</button>
              <span className="fc-why">Up to {MAP_STEPS_MAX} steps. Detail line is optional. Changes show in the app right away.</span>
            </div>
          </>}
          {!canEdit && data.noEditReason && <p className="fc-why" data-testid="fm-no-edit">{data.noEditReason}</p>}
          {msg && <p className={"fc-verdict " + (msg.ok ? "ok" : "bad")} data-testid="fm-msg">{msg.text}</p>}
        </div>

        <div className="fm-right">
          <div className="fc-sub fm-see">WHAT PLAYERS SEE</div>
          <div className="fm-sheet" data-testid="fm-preview">
            <div className="fm-top">
              <span className="fm-badge" data-testid="fm-badge">{data.fieldNumber != null ? `FIELD ${data.fieldNumber}` : "FIELD"}</span>
              <span className="fm-venue">{data.venue}</span>
            </div>
            {preview.length > 0 && (
              <ol className="fm-psteps">
                {preview.map((s, i) => {
                  const last = i === preview.length - 1;
                  return (
                    <li key={i}>
                      <span className="fm-rail">
                        <span className="fm-pnum" style={{ background: last ? NEON : DARK, color: last ? DARK : "#fff" }}>{i + 1}</span>
                        {!last && <span className="fm-line" />}
                      </span>
                      <span className="fm-ptext"><b>{s.title}</b>{s.detail && <small>{s.detail}</small>}</span>
                    </li>
                  );
                })}
              </ol>
            )}
            <div className="fm-dir">GET DIRECTIONS</div>
          </div>
        </div>
      </div>
    </Shell>
  );
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="fc fc-sec fm" data-testid="fm-section">
      <style>{COVER_CSS}</style>
      <div className="fc-lb">FIELD MAP AND WALKING STEPS</div>
      <p className="fc-note">Players see this when they tap the field map on a match. Steps take them from parking to the field.</p>
      {children}
    </div>
  );
}

function Box({ value, placeholder, readOnly, light, testid, onChange }: {
  value: string; placeholder: string; readOnly: boolean; light?: boolean; testid: string; onChange: (v: string) => void;
}) {
  const n = stepChars(value);
  return (
    <label className={"fm-box" + (light ? " light" : "")}>
      <input value={value} placeholder={placeholder} readOnly={readOnly} data-testid={testid} onChange={(e) => onChange(e.target.value)} />
      <span className={"fm-cnt" + (n > MAP_STEP_TEXT_MAX ? " over" : "")} data-testid={`${testid}-count`}>{n} / {MAP_STEP_TEXT_MAX}</span>
    </label>
  );
}
