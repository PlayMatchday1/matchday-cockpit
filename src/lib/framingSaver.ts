// SAVING A COVER'S FRAMING WHEN THE DRAG ENDS (Ryan, 2026-12-28). Client-safe, no React: scripts/framing-saver-test.ts.
//
//   One write at a time. A release waits FRAMING_SAVE_DELAY_MS; another drag inside that time replaces it, so moving
//   the photo a few times in a row is one write. A drag made while a write is on its way is KEPT and sent after it (it
//   used to be ignored). Placements waiting together go in one body, which the backend takes.
//   Never retried: a failed save is reported on its placement and the caller shows what is saved.
//   flush() sends what is waiting at once: closing the drawer straight after a drag must not lose it.
import { FRAMING_KEYS, pointOf, samePoint, type CoverFraming, type FocusPoint, type FramingKey } from "./coverFraming";

export const FRAMING_SAVE_DELAY_MS = 400;

export type FramingStatus = { state: "saving" } | { state: "saved" } | { state: "error"; text: string };
/** `framing`: what the read-back says is saved; undefined when nothing could be read. */
export type FramingSent = { ok: boolean; line: string; framing?: CoverFraming | null };

export type FramingSaver = {
  hold: () => void;
  release: (key: FramingKey, point: FocusPoint | null) => void;
  setSaved: (framing: CoverFraming | null | undefined) => void;
  cancel: () => void;
  flush: () => void;
};

export function createFramingSaver(opts: {
  saved: CoverFraming | null | undefined;
  send: (change: CoverFraming) => Promise<FramingSent>;
  /** null: nothing waiting and nothing to say. Any answer but "saving" means the preview can show what is saved. */
  onStatus: (key: FramingKey, status: FramingStatus | null) => void;
  delay?: number;
}): FramingSaver {
  let saved = opts.saved;
  const waiting = new Map<FramingKey, FocusPoint>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let held = false;
  let sending = false;

  const stop = () => { if (timer) clearTimeout(timer); timer = null; };
  const later = () => { stop(); if (!held && !sending && waiting.size) timer = setTimeout(() => void run(), opts.delay ?? FRAMING_SAVE_DELAY_MS); };

  async function run(): Promise<void> {
    stop();
    if (sending) return;
    // Dragged back to where it already is: nothing to send.
    for (const [k, p] of [...waiting]) if (samePoint(p, pointOf(saved, k))) { waiting.delete(k); opts.onStatus(k, null); }
    if (!waiting.size) return;
    const change = Object.fromEntries(waiting) as CoverFraming;
    const keys = [...waiting.keys()];
    waiting.clear();
    sending = true;
    for (const k of keys) opts.onStatus(k, { state: "saving" });
    let r: FramingSent;
    try { r = await opts.send(change); }
    catch (e) { r = { ok: false, line: `UNKNOWN: ${e instanceof Error ? e.message : String(e)}. Refresh before trying again.` }; }
    sending = false;
    if (r.framing !== undefined) saved = r.framing;
    // A placement moved again meanwhile stays "saving": its newer position goes next.
    for (const k of keys) if (!waiting.has(k)) opts.onStatus(k, r.ok ? { state: "saved" } : { state: "error", text: r.line });
    later();
  }

  return {
    /** A drag has started: nothing is sent until it ends. */
    hold: () => { held = true; stop(); },
    /** The drag ended at `point`; null when the photo did not move. */
    release: (key, point) => {
      held = false;
      if (point) { waiting.set(key, point); opts.onStatus(key, { state: "saving" }); }
      later();
    },
    setSaved: (f) => { saved = f; },
    cancel: () => { stop(); waiting.clear(); held = false; for (const k of FRAMING_KEYS) opts.onStatus(k, null); },
    flush: () => { held = false; void run(); },
  };
}
