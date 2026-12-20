"use client";

/* COVER FRAMING, beside one cover (Figma "Clubhouse · field cover framing (Dec 20)", 23198:2984): the app's three
 * placements at their real sizes, "This week row" 372 x 72 with the row's gradient, "Home card" 300 x 170 and
 * "Field card" 180 x 190. Drag the photo inside a preview to frame it there (no zoom); letting go saves that one
 * placement. Arrow keys nudge it (Shift for bigger steps) and save after a short pause. Reset framing puts all three
 * back to centered. Rules and geometry: src/lib/coverFraming.ts. */

import { useEffect, useRef, useState } from "react";
import {
  PLACEMENTS, allCentred, focusCrop, framingBody, labelOf, pointAfterDrag, pointOf, samePoint,
  type CoverFraming, type FocusPoint, type FramingKey, type Size,
} from "@/lib/coverFraming";
import type { FieldCovers } from "@/lib/fieldCovers";
import { coversWrite } from "./coversClient";

type Props = {
  fieldId: number; coverId: number | null; coverName: string; url: string; framing: CoverFraming | null | undefined;
  canEdit: boolean; noEditReason: string; onCovers: (covers: FieldCovers) => void;
};

export default function CoverFramingPreviews({ fieldId, coverId, coverName, url, framing, canEdit, noEditReason, onCovers }: Props) {
  const [natural, setNatural] = useState<Size | null>(null);
  // What each preview shows while dragging or saving; null = the saved framing.
  const [live, setLive] = useState<Partial<Record<FramingKey, FocusPoint>>>({});
  const [busy, setBusy] = useState<FramingKey | "reset" | null>(null);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  // The drag's latest point is kept here too: a release can arrive before React has drawn the last move.
  const drag = useRef<{ key: FramingKey; x: number; y: number; start: FocusPoint; last: FocusPoint | null } | null>(null);
  const nudge = useRef<ReturnType<typeof setTimeout> | null>(null);

  // A new photo (Replace clears the framing on the backend) or a fresh read: show what is saved.
  useEffect(() => { setLive({}); setMsg(null); }, [url]);
  // A saved framing read back: the previews follow it, and the save's own line stays on screen.
  useEffect(() => { setLive({}); }, [framing]);
  useEffect(() => () => { if (nudge.current) clearTimeout(nudge.current); }, []);

  const shown = (k: FramingKey) => live[k] ?? pointOf(framing, k);
  const what = coverId === null ? "the Default cover" : `"${coverName}"`;

  async function save(key: FramingKey | null, p?: FocusPoint) {
    setBusy(key ?? "reset"); setMsg(null);
    try {
      const res = await coversWrite(`/api/covers/fields/${fieldId}/framing`, { method: "PUT", json: { coverId, ...framingBody(key, p) } },
        key === null ? `${what} framing set back to centered` : `${what} framed for the ${labelOf(key)} placement`);
      setMsg({ text: res.line, ok: res.verdict === "LANDED" });
      if (res.body.covers) onCovers(res.body.covers as FieldCovers);
      // Whatever happened, the previews go back to what the read-back says is saved.
      setLive({});
    } finally { setBusy(null); }
  }

  function onDown(key: FramingKey, e: React.PointerEvent<HTMLDivElement>) {
    if (!canEdit || busy || !natural) return;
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
    drag.current = null;
    if (!d || d.key !== key) return;
    const p = d.last;
    if (p && !samePoint(p, pointOf(framing, key))) void save(key, p);
    else setLive((l) => { const n = { ...l }; delete n[key]; return n; });
  }
  function onKey(key: FramingKey, box: Size, e: React.KeyboardEvent) {
    const dirs: Record<string, [number, number]> = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
    const d = dirs[e.key];
    if (!d || !canEdit || busy || !natural) return;
    e.preventDefault();
    const step = e.shiftKey ? 10 : 2;
    const next = pointAfterDrag(box, natural, shown(key), d[0] * step, d[1] * step);
    setLive((l) => ({ ...l, [key]: next }));
    if (nudge.current) clearTimeout(nudge.current);
    nudge.current = setTimeout(() => { if (!samePoint(next, pointOf(framing, key))) void save(key, next); }, 700);
  }

  return (
    <div className="fc-fr" data-testid="fc-framing" data-cover-id={coverId ?? "default"}>
      {/* The photo's real size, for the crop math; never shown. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={url} alt="" hidden onLoad={(e) => setNatural({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })} />
      {PLACEMENTS.map((pl) => {
        const box = { width: pl.width, height: pl.height };
        const p = shown(pl.key);
        const crop = natural ? focusCrop(box, natural, p) : null;
        return (
          <div key={pl.key} className="fc-fr-item">
            <div className="fc-fr-lbl"><b>{pl.label}</b>{canEdit && <span>Drag to frame</span>}</div>
            <div className={"fc-fr-box" + (canEdit ? " can" : "") + (busy === pl.key ? " busy" : "")} data-testid={`fc-fr-${pl.key}`}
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
          </div>
        );
      })}
      <div className="fc-fr-acts">
        <button type="button" className="fc-btn" data-testid="fc-fr-reset" title={canEdit ? undefined : noEditReason}
          disabled={!canEdit || !!busy || allCentred(framing)} onClick={() => void save(null)}>
          {busy === "reset" ? "Resetting…" : "Reset framing"}</button>
        {busy && busy !== "reset" && <span className="fc-why">Saving the {labelOf(busy)} framing…</span>}
      </div>
      {msg && <p className={"fc-verdict" + (msg.ok ? " ok" : " bad")} data-testid="fc-fr-msg">{msg.text}</p>}
    </div>
  );
}
