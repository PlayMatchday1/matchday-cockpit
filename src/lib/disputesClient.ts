"use client";
// Disputes page: the browser side's shared helpers (an authed fetch and a signed direct upload to the private bucket).
import { supabase } from "@/lib/supabase";

export async function authFetch(path: string, init?: RequestInit): Promise<Response> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  return fetch(path, { ...init, headers: { ...(init?.headers ?? {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, cache: "no-store" });
}

export async function postJson<T = Record<string, unknown>>(path: string, body: unknown): Promise<{ ok: boolean; status: number; j: T & { error?: string } }> {
  const r = await authFetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  return { ok: r.ok, status: r.status, j };
}

/** Sign (the route picks the path), send the bytes straight to storage, return the path for "commit". */
export async function uploadSigned(signPath: string, signBody: Record<string, unknown>, file: Blob): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const s = await postJson<{ path: string; token: string; contentType: string }>(signPath, signBody);
  if (!s.ok) return { ok: false, error: s.j.error ?? `HTTP ${s.status}` };
  const up = await supabase.storage.from("dispute-evidence").uploadToSignedUrl(s.j.path, s.j.token, file, { contentType: s.j.contentType });
  if (up.error) return { ok: false, error: `The upload did not finish: ${up.error.message}. Nothing was saved.` };
  return { ok: true, path: s.j.path };
}

/** Opens a PNG or file the page fetched with auth, in a new tab. */
export async function openBlob(path: string): Promise<string | null> {
  const r = await authFetch(path);
  if (!r.ok) { const j = await r.json().catch(() => ({})); return (j as { error?: string }).error ?? `HTTP ${r.status}`; }
  const url = URL.createObjectURL(await r.blob());
  window.open(url, "_blank", "noopener");
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return null;
}
