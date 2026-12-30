"use client";

// Shared pieces of the Automated posts page, sized from the Figma frames (Clubhouse · Automated posts):
// a 36 x 20 switch, the white card, the 10px table head and the 13px rows.

import type { ReactNode } from "react";
import { supabase } from "@/lib/supabase";

export async function bearerHeaders(): Promise<Record<string, string> | null> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) return null;
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

/** One request, one attempt. Returns the parsed body or throws the server's own words. */
export async function api<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const headers = await bearerHeaders();
  if (!headers) throw new Error("Not signed in.");
  const res = await fetch(path, { method: init?.method ?? "GET", headers, body: init?.body === undefined ? undefined : JSON.stringify(init.body), cache: "no-store" });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status}).`);
  return json;
}

export function Switch({ on, onChange, disabled, label, testId }: { on: boolean; onChange: (next: boolean) => void; disabled?: boolean; label: string; testId?: string }) {
  return (
    <button
      type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled} data-testid={testId}
      onClick={() => onChange(!on)}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${on ? "bg-mint" : "bg-[#d9dad4]"}`}
    >
      <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-[left] ${on ? "left-[18px]" : "left-0.5"}`} />
    </button>
  );
}

export function Card({ title, right, children, testId }: { title: string; right?: ReactNode; children: ReactNode; testId?: string }) {
  return (
    <section data-testid={testId} className="w-full overflow-hidden rounded-xl border border-[#e8e8e2] bg-white">
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <h2 className="m-0 text-[15px] font-bold text-deep-green">{title}</h2>
        {right ? <div className="flex items-center gap-2">{right}</div> : null}
      </div>
      {children}
    </section>
  );
}

export const headRow = "flex items-center gap-3 bg-[#f7f7f3] px-4 py-2 text-[10px] font-semibold uppercase text-[#7a8278]";
export const bodyRow = "flex items-center gap-3 border-t border-[#e8e8e2] px-4 py-2.5 text-[13px] text-deep-green";
export const outlineBtn = "inline-flex items-center rounded-lg border border-[#dcdcd4] bg-white px-3 py-[7px] text-[12px] font-semibold text-deep-green transition hover:border-mint disabled:opacity-50";
export const solidBtn = "inline-flex items-center rounded-lg border border-deep-green bg-deep-green px-3 py-[7px] text-[12px] font-semibold text-white transition hover:bg-deep-green-hover disabled:opacity-50";
export const inputCls = "w-full rounded-lg border border-[#dcdcd4] bg-white px-2.5 py-1.5 text-[13px] text-deep-green outline-none focus:border-mint";

export function Pill({ tone, children, testId }: { tone: "green" | "amber" | "red" | "grey"; children: ReactNode; testId?: string }) {
  const cls = tone === "green" ? "bg-[#e2f5ea] text-[#1c7a4d]" : tone === "amber" ? "bg-[#fdf1dc] text-[#9a6a12]" : tone === "red" ? "bg-[#fdeae4] text-[#b5452a]" : "bg-[#eeefea] text-[#7a8278]";
  return <span data-testid={testId} className={`inline-flex items-center whitespace-nowrap rounded-full px-[9px] py-[3px] text-[11px] font-semibold ${cls}`}>{children}</span>;
}

/** A panel over the page for one row's settings. Closes on the backdrop and on Escape via the Close button. */
export function Sheet({ title, onClose, children, testId }: { title: string; onClose: () => void; children: ReactNode; testId?: string }) {
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/30 p-4 pt-[10vh]" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={title} data-testid={testId} className="w-full max-w-[560px] rounded-xl border border-[#e8e8e2] bg-white p-5 shadow-xl">
        <div className="mb-4 flex items-center justify-between gap-3">
          <h3 className="m-0 text-[16px] font-bold text-deep-green">{title}</h3>
          <button type="button" className={outlineBtn} onClick={onClose}>Close</button>
        </div>
        {children}
      </div>
    </div>
  );
}
