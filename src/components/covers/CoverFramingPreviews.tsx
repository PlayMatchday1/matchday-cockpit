"use client";

/* COVER FRAMING, beside one cover (Figma "Clubhouse · field cover framing (Dec 20)", 23198:2984): the app's three
 * placements at their real sizes, "This week row" 372 x 72 with the row's gradient, "Home card" 300 x 170 and
 * "Field card" 180 x 190. Drag the photo inside a preview to frame it there (no zoom); letting go saves that one
 * placement after a short pause (src/lib/framingSaver.ts), and the result reads beside that preview, not under all
 * three where it was off the bottom of the drawer (2026-12-28). Arrow keys nudge it (Shift for bigger steps). Reset framing puts all three
 * back to centered. Rules and geometry: src/lib/coverFraming.ts. */

import { useEffect, useRef, useState } from "react";
import {
  FRAMING_KEYS, PLACEMENTS, allCentred, focusCrop, labelOf, pointAfterDrag, pointOf,
  type CoverFraming, type FocusPoint, type FramingKey, type Size,
} from "@/lib/coverFraming";
import { createFramingSaver, type FramingSaver, type FramingStatus } from "@/lib/framingSaver";
import type { FieldCovers } from "@/lib/fieldCovers";
import { coversWrite } from "./coversClient";

type Props = {
  fieldId: number; coverId: number | null; coverName: string; url: string; framing: CoverFraming | null | undefined;
  canEdit: boolean; noEditReason: string; onCovers: (covers: FieldCovers) => void;
};

export default function CoverFramingPreviews({ fieldId, coverId, coverName, url, framing, canEdit, noEditReason, onCovers }: Props) {
  const [natural, setNatural] = useState<Size | null>(null);
  // What each preview shows while dragging, waiting or saving; no entry = the saved framing.
  const [live, setLive] = useState<Partial<Record<FramingKey, FocusPoint>>>({});
  const [status, setStatus] = useState<Partial<Record<FramingKey, FramingStatus | null>>>({});
  const [resetting, setResetting] = useState(false);
  const [resetMsg, setResetMsg] = useState<{ text: string; ok: boolean } | null>(null);
  // The drag's latest point is kept here too: a release can arrive before React has drawn the last move.
  const drag = useRef<{ key: FramingKey; x: number; y: number; start: FocusPoint; last: FocusPoint | null } | null>(null);
  const saver = useRef<FramingSaver | null>(null);
  const what = coverId === null ? "the Default cover" : `"${coverName}"`;

  async function write(change: CoverFraming | null, label: string) {
    const res = await coversWrite(`/api/covers/fields/${fieldId}/framing`, { method: "PUT", json: { coverId, coverFraming: change } }, label);
    const covers = res.body.covers as FieldCovers | undefined;
    if (covers) onCovers(covers);
    const after = !covers ? undefined : coverId === null ? covers.default?.coverFraming : covers.covers?.find((c) => c.id === coverId)?.coverFraming;
    return { ok: res.verdict === "LANDED", line: res.line, framing: after };
  }
  // The saver outlives a render, so it calls the newest write.
  const writeRef = useRef(write);
  useEffect(() => { writeRef.current = write; });

  useEffect(() => {
    const s = createFramingSaver({
      saved: undefined,
      send: (change) => writeRef.current(change, `${what} framed for the ${(Object.keys(change) as FramingKey[]).map(labelOf).join(" and ")} placement`),
      onStatus: (key, st) => {
        setStatus((m) => ({ ...m, [key]: st }));
        // Settled: the preview goes back to what is saved, unless it is being dragged again right now.
        if (st?.state !== "saving" && drag.current?.key !== key) setLive((l) => { const n = { ...l }; delete n[key]; return n; });
      },
    });
    saver.current = s;
    // Closing the drawer straight after a drag still saves it.
    return () => { s.flush(); };
  }, [fieldId, coverId, what]);
  useEffect(() => { saver.current?.setSaved(framing); }, [framing]);
  // A new photo (Replace clears the framing on the backend): nothing dragged on the old one applies.
  const lastUrl = useRef(url);
  useEffect(() => {
    if (lastUrl.current === url) return;
    lastUrl.current = url;
    drag.current = null; saver.current?.cancel(); setLive({}); setResetMsg(null);
  }, [url]);

  const shown = (k: FramingKey) => live[k] ?? pointOf(framing, k);
  const saving = FRAMING_KEYS.some((k) => status[k]?.state === "saving");

  async function reset() {
    setResetting(true); setResetMsg(null); saver.current?.cancel();
    try {
      const r = await write(null, `${what} framing set back to centered`);
      setResetMsg(r.ok ? { text: "Saved \u2713 All three are centered.", ok: true } : { text: r.line, ok: false });
    } finally { setResetting(false); }
  }

  function onDown(key: FramingKey, e: React.PointerEvent<HTMLDivElement>) {
    if (!canEdit || resetting || !natural) return;
    saver.current?.hold();
    setResetMsg(null);
    drag.current = { key, x: e.clientX, y: e.clientY, start: shown(key), last: null };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function onMove(key: FramingKey, box: Size, e: React.PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.key !== key || !natural) return;
    const p = pointAfterDrag(box, natural, d.start, e.clientX - d.x, e.clientY - d.y);
    d.last = p;
    setLive((l) => ({ ...l, [key]: p }));
  }
  function onUp(key: FramingKey) {
    const d = drag.current;
    if (!d || d.key !== key) return;
    drag.current = null;
    saver.current?.release(key, d.last);
  }
  function onKey(key: FramingKey, box: Size, e: React.KeyboardEvent) {
    const dirs: Record<string, [number, number]> = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
    const d = dirs[e.key];
    if (!d || !canEdit || resetting || !natural) return;
    e.preventDefault();
    const step = e.shiftKey ? 10 : 2;
    const next = pointAfterDrag(box, natural, shown(key), d[0] * step, d[1] * step);
    setLive((l) => ({ ...l, [key]: next }));
    saver.current?.release(key, next);
  }

  return (
    <div className="fc-fr" data-testid="fc-framing" data-cover-id={coverId ?? "default"}>
      {/* The photo's real size, for the crop math; never shown. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={url} alt="" hidden onLoad={(e) => setNatural({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })} />
      {PLACEMENTS.map((pl) => {
        const box = { width: pl.width, height: pl.height };
        const p = shown(pl.key);
        const st = status[pl.key];
        const crop = natural ? focusCrop(box, natural, p) : null;
        return (
          <div key={pl.key} className="fc-fr-item">
            <div className="fc-fr-lbl"><b>{pl.label}</b>{canEdit && <span>Drag to frame, saves when you let go</span>}
              <span className={"fc-fr-st" + (st?.state === "saved" ? " ok" : "")} role="status" data-testid={`fc-fr-st-${pl.key}`}>
                {st?.state === "saving" ? "Saving\u2026" : st?.state === "saved" ? "Saved \u2713" : ""}</span></div>
            <div className={"fc-fr-box" + (canEdit ? " can" : "")} data-testid={`fc-fr-${pl.key}`}
              data-x={p.x} data-y={p.y} role="group" tabIndex={canEdit ? 0 : -1}
              aria-label={`${pl.label} framing, ${p.x} across, ${p.y} down`} title={canEdit ? undefined : noEditReason}
              style={{ width: pl.width, height: pl.height, borderRadius: pl.radius }}
              onPointerDown={(e) => onDown(pl.key, e)} onPointerMove={(e) => onMove(pl.key, box, e)}
              onPointerUp={() => onUp(pl.key)} onPointerCancel={() => onUp(pl.key)} onKeyDown={(e) => onKey(pl.key, box, e)}>
              {crop && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={url} alt="" draggable={false} style={{ left: crop.left, top: crop.top, width: crop.width, height: crop.height }} />
              )}
              {pl.gradient && <div className="fc-fr-grad" style={{ background: pl.gradient }} />}
            </div>
            {st?.state === "error" && <p className="fc-verdict bad" role="alert" data-testid={`fc-fr-err-${pl.key}`}>{st.text}</p>}
          </div>
        );
      })}
      <div className="fc-fr-acts">
        <button type="button" className="fc-btn" data-testid="fc-fr-reset" title={canEdit ? undefined : noEditReason}
          disabled={!canEdit || resetting || saving || allCentred(framing)} onClick={() => void reset()}>
          {resetting ? "Resetting…" : "Reset framing"}</button>
      </div>
      {resetMsg && <p className={"fc-verdict" + (resetMsg.ok ? " ok" : " bad")} data-testid="fc-fr-msg">{resetMsg.text}</p>}
    </div>
  );
}
