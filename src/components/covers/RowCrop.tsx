"use client";

/* ROW CROP, under a field's Default cover. The photo with the app's row window on it (372 x 72, scaled to the
 * photo's width), dragged up and down; beside it the row as the app draws it (photo plus the left-to-right gradient).
 * The window's centre is the field's coverFocusY. Save sends it; Reset puts it back to centered (saved as null).
 * Geometry: src/lib/coverRowCrop.ts, the app's own bandCrop. Default cover only. */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ROW_GRADIENT, ROW_HEIGHT, ROW_RADIUS, ROW_WIDTH, COVER_FOCUS_NOT_READY, COVER_FOCUS_WRITE,
  bandCrop, focusFromWindowTop, focusYOf, windowOnPhoto, type Size,
} from "@/lib/coverRowCrop";
import { coversWrite } from "./coversClient";

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el); setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

export default function RowCrop({ fieldId, url, saved, canEdit, noEditReason, onSaved }: {
  fieldId: number; url: string; saved: number | null; canEdit: boolean; noEditReason: string; onSaved: (v: number | null) => void;
}) {
  const [natural, setNatural] = useState<Size | null>(null);
  const [focus, setFocus] = useState(focusYOf(saved));
  const [centred, setCentred] = useState(saved === null);  // Reset: saved as null (the backend's "centered")
  const [base, setBase] = useState<number | null>(saved);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [photoRef, photoW] = useWidth<HTMLDivElement>();
  const [rowRef, rowW] = useWidth<HTMLDivElement>();
  const drag = useRef<{ offset: number } | null>(null);

  useEffect(() => { setFocus(focusYOf(saved)); setCentred(saved === null); setBase(saved); setMsg(null); }, [saved, url]);

  const shown: Size | null = natural && photoW > 0 ? { width: photoW, height: (photoW * natural.height) / natural.width } : null;
  const win = shown ? windowOnPhoto(shown, focus) : null;

  const moveTo = useCallback((top: number) => {
    if (!shown || !win) return;
    setFocus(focusFromWindowTop(top, win.height, shown.height)); setCentred(false); setMsg(null);
  }, [shown, win]);

  function onDown(e: React.PointerEvent<HTMLDivElement>) {
    if (!shown || !win) return;
    const y = e.clientY - e.currentTarget.getBoundingClientRect().top;
    const inside = y >= win.top && y <= win.top + win.height;
    drag.current = { offset: inside ? y - win.top : win.height / 2 };
    e.currentTarget.setPointerCapture(e.pointerId);
    if (!inside) moveTo(y - win.height / 2);
  }
  function onMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!drag.current) return;
    moveTo(e.clientY - e.currentTarget.getBoundingClientRect().top - drag.current.offset);
  }
  function onKey(e: React.KeyboardEvent) {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    const step = (e.shiftKey ? 0.05 : 0.01) * (e.key === "ArrowUp" ? -1 : 1);
    setFocus((f) => Math.round(Math.min(1, Math.max(0, f + step)) * 1000) / 1000); setCentred(false); setMsg(null);
  }

  const next = centred ? null : focus;
  const dirty = next !== base;
  const saveBlocked = !COVER_FOCUS_WRITE ? COVER_FOCUS_NOT_READY : !canEdit ? noEditReason : null;

  async function save() {
    if (busy || !dirty || saveBlocked) return;
    setBusy(true);
    try {
      const res = await coversWrite(`/api/covers/fields/${fieldId}/focus`, { method: "PUT", json: { coverFocusY: next } },
        next === null ? "the row crop set back to centered" : "the row crop saved");
      setMsg({ text: res.line, ok: res.verdict === "LANDED" });
      if (res.verdict === "LANDED") { setBase(next); onSaved(next); }
    } finally { setBusy(false); }
  }

  const rowH = rowW > 0 ? (rowW * ROW_HEIGHT) / ROW_WIDTH : 0;
  const crop = natural && rowW > 0 ? bandCrop({ width: rowW, height: rowH }, natural, focus) : null;

  return (
    <div className="fc-rc" data-testid="fc-row-crop" data-focus={focus} data-saved={base ?? "null"}>
      <div className="fc-sub fc-sub0">ROW CROP</div>
      <p className="fc-note">Drag to choose what shows in the app&rsquo;s match rows</p>
      <div className="fc-rc-grid">
        <div ref={photoRef} className="fc-rc-photo" data-testid="fc-rc-photo"
          onPointerDown={onDown} onPointerMove={onMove} onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={url} alt="" draggable={false} onLoad={(e) => setNatural({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })} />
          {win && (
            <div className="fc-rc-win" data-testid="fc-rc-window" role="slider" tabIndex={0} aria-label="Row crop"
              aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(focus * 100)} onKeyDown={onKey}
              style={{ top: win.top, height: win.height, left: Math.max(0, win.left), width: Math.min(win.width, shown!.width) }} />
          )}
        </div>
        <div>
          <div ref={rowRef} className="fc-rc-row" data-testid="fc-rc-preview"
            style={{ height: rowH || undefined, borderRadius: rowW ? (ROW_RADIUS * rowW) / ROW_WIDTH : ROW_RADIUS }}>
            {crop && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={url} alt="" draggable={false} style={{ left: crop.left, top: crop.top, width: crop.width, height: crop.height }} />
            )}
            <div className="fc-rc-grad" style={{ background: ROW_GRADIENT }} />
          </div>
          <div className="fc-rc-acts">
            <button type="button" className="fc-btn pri" data-testid="fc-rc-save" disabled={busy || !dirty || !!saveBlocked}
              title={saveBlocked ?? undefined} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</button>
            <button type="button" className="fc-btn" data-testid="fc-rc-reset" disabled={busy || (centred && focus === 0.5)}
              onClick={() => { setFocus(0.5); setCentred(true); setMsg(null); }}>Reset</button>
          </div>
          {saveBlocked && <p className="fc-why" data-testid="fc-rc-blocked">{saveBlocked}</p>}
          {msg && <p className={"fc-verdict" + (msg.ok ? " ok" : " bad")} data-testid="fc-rc-msg">{msg.text}</p>}
        </div>
      </div>
    </div>
  );
}
