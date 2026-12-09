"use client";

// Field schedule FILES for Field Ops (migration 0281). Every call goes through
// /api/field-ops/schedule-files; the browser never reads the table or the bucket directly.
//
// UPLOAD IS THREE STEPS and the middle one goes straight to Supabase Storage, because a Vercel
// function will not take a 20 MB body: sign (the route picks the path), upload with the signed token,
// commit (the route reads the object back from storage and writes the row). A failure at any step is
// reported in the words of the step that failed; nothing is retried.
//
// DEGRADE: before 0281 is applied the route answers enabled:false, and the card offers no upload.

import { useCallback, useEffect, useState } from "react";
import { supabase } from "./supabase";
import { SCHEDULE_BUCKET, checkScheduleFile, type ScheduleFile } from "./scheduleFiles";

const ROUTE = "/api/field-ops/schedule-files";

async function call(init?: RequestInit): Promise<{ ok: boolean; status: number; j: Record<string, unknown> }> {
  const { data } = await supabase.auth.getSession();
  const t = data.session?.access_token;
  const res = await fetch(ROUTE, {
    ...init,
    headers: { ...(init?.headers ?? {}), ...(t ? { Authorization: `Bearer ${t}` } : {}), ...(init?.body ? { "Content-Type": "application/json" } : {}) },
  });
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, status: res.status, j };
}
const post = (body: Record<string, unknown>) => call({ method: "POST", body: JSON.stringify(body) });

export type UploadResult = { ok: true; logged: boolean } | { ok: false; error: string };

export function useScheduleFiles() {
  // venue id -> kept files, newest first. [0] is the current file.
  const [byVenue, setByVenue] = useState<Map<number, ScheduleFile[]>>(new Map());
  const [enabled, setEnabled] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  // true once a read has ANSWERED successfully; a failed read leaves it false, so no field is called schedule-less on a guess.
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async () => {
    const r = await call();
    if (!r.ok) { setLoadError(String(r.j.error ?? `Could not load schedule files (${r.status}).`)); setEnabled(false); return; }
    setLoadError(null);
    setEnabled(r.j.enabled === true);
    const m = new Map<number, ScheduleFile[]>();
    for (const f of (r.j.files ?? []) as ScheduleFile[]) {
      const arr = m.get(f.venueId) ?? [];
      arr.push(f);
      m.set(f.venueId, arr);
    }
    for (const arr of m.values()) arr.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
    setByVenue(m);
    setLoaded(true);
  }, []);

  useEffect(() => { void load(); }, [load]);

  const upload = useCallback(async (venueId: number, file: File): Promise<UploadResult> => {
    const check = checkScheduleFile(file.name, file.size);
    if (!check.ok) return { ok: false, error: check.error };
    const s = await post({ action: "sign", venueId, fileName: file.name, sizeBytes: file.size });
    if (!s.ok) return { ok: false, error: String(s.j.error ?? `Could not start the upload (${s.status}). Nothing was saved.`) };
    const path = String(s.j.path), token = String(s.j.token), contentType = String(s.j.contentType);
    const up = await supabase.storage.from(SCHEDULE_BUCKET).uploadToSignedUrl(path, token, file, { contentType });
    if (up.error) return { ok: false, error: `The upload failed: ${up.error.message}. Nothing was saved.` };
    const c = await post({ action: "commit", venueId, path, fileName: file.name });
    await load();
    if (!c.ok || c.j.outcome !== "landed") return { ok: false, error: String(c.j.error ?? `The file was uploaded but could not be confirmed (${c.status}). Reload to see what was saved.`) };
    return { ok: true, logged: c.j.logged === true };
  }, [load]);

  /** Opens in a tab that is created inside the click, so a popup blocker lets it through. */
  const open = useCallback(async (fileId: string): Promise<string | null> => {
    const w = window.open("", "_blank");
    const r = await post({ action: "open", fileId });
    if (!r.ok || typeof r.j.url !== "string") { w?.close(); return String(r.j.error ?? `Could not open the file (${r.status}).`); }
    if (w) { w.opener = null; w.location.href = r.j.url; } else window.location.href = r.j.url;
    return null;
  }, []);

  const remove = useCallback(async (fileId: string): Promise<string | null> => {
    const r = await post({ action: "remove", fileId });
    await load();
    if (!r.ok || r.j.outcome !== "landed") return String(r.j.error ?? `Could not confirm the removal (${r.status}).`);
    return null;
  }, [load]);

  return { byVenue, enabled, loaded, loadError, upload, open, remove, reload: load };
}
