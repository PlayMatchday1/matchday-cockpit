"use client";
// Disputes › App screens (Ryan, 2026-12-16). One signup charge sheet and one cancel sheet per terms version (and,
// if needed, an app version range). Every dispute whose signup terms row carries that version uses them; a screen
// for another version is never used. Admins only, like the whole page.
import { useCallback, useEffect, useState } from "react";
import { authFetch, postJson, uploadSigned } from "@/lib/disputesClient";
import { rangeLabel, checkUpload, APP_VERSION_RE, type AppScreen, type ScreenKind } from "@/lib/disputePacketModel";

const C = { ink: "#0f2a22", muted: "#6b7d74", line: "#e3e9e5", dark: "#0f3d2e", green: "#1f7a4d", red: "#b42318" };

export default function DisputeAppScreens() {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<{ enabled: boolean; screens: AppScreen[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<{ kind: ScreenKind; termsVersion: string; appMin: string; appMax: string; file: File | null }>({ kind: "signup", termsVersion: "", appMin: "", appMax: "", file: null });

  const load = useCallback(async () => {
    setErr(null);
    const r = await authFetch("/api/admin/disputes/screens");
    const j = await r.json().catch(() => ({}));
    if (!r.ok) setErr(j.error ?? `HTTP ${r.status}`); else setData(j);
  }, []);
  useEffect(() => { if (open && !data) void load(); }, [open, data, load]);

  const add = async () => {
    const f = form.file;
    if (!f) return;
    if (!form.termsVersion.trim()) { setMsg("Enter the terms version."); return; }
    if ((form.appMin && !APP_VERSION_RE.test(form.appMin)) || (form.appMax && !APP_VERSION_RE.test(form.appMax))) { setMsg("App versions look like 1.92 or 1.92.1."); return; }
    const c = checkUpload(f.name, f.size, f.type);
    if (!c.ok || c.contentType === "application/pdf") { setMsg(c.ok ? "An app screen must be a PNG or JPEG screenshot." : c.error); return; }
    setBusy(true); setMsg(null);
    const up = await uploadSigned("/api/admin/disputes/screens", { action: "sign", kind: form.kind, fileName: f.name, sizeBytes: f.size, type: f.type }, f);
    if (!up.ok) { setMsg(up.error); setBusy(false); return; }
    const r = await postJson("/api/admin/disputes/screens", { action: "commit", kind: form.kind, path: up.path, fileName: f.name, termsVersion: form.termsVersion, appMin: form.appMin, appMax: form.appMax });
    setBusy(false);
    if (!r.ok) { setMsg(r.j.error ?? "Not saved."); return; }
    setMsg(r.j.logged === false ? "Saved, but NOT recorded in the change log." : "Saved.");
    setForm((x) => ({ ...x, file: null }));
    await load();
  };
  const act = async (action: "open" | "remove", s: AppScreen) => {
    if (action === "remove" && !window.confirm(`Remove the ${s.kind} screen for terms ${s.termsVersion}?`)) return;
    const r = await postJson<{ url?: string }>("/api/admin/disputes/screens", { action, screenId: s.id });
    if (!r.ok) { setMsg(r.j.error ?? "Failed."); return; }
    if (action === "open" && r.j.url) window.open(r.j.url, "_blank", "noopener");
    if (action === "remove") await load();
  };

  return (
    <div className="mb-[16px] rounded-[12px] border bg-white" style={{ borderColor: C.line }}>
      <button onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-[10px] px-[16px] py-[11px] text-left">
        <span className="text-[14px] font-semibold" style={{ color: C.dark }}>App screens</span>
        <span className="text-[12.5px]" style={{ color: C.muted }}>The signup sheet, the Membership Terms pages and the cancel sheet for each terms version, added to every matching dispute</span>
        <span className="ml-auto text-[12px]" style={{ color: C.muted }}>{open ? "Hide" : "Show"}</span>
      </button>
      {open && (
        <div className="border-t px-[16px] py-[12px] text-[13px]" style={{ borderColor: C.line }}>
          {err && <div style={{ color: C.red }}>{err}</div>}
          {data && !data.enabled && <div style={{ color: C.red }}>The screen library is not set up yet: migration 0284 has not been applied. Uploads are off until it is.</div>}
          {data?.enabled && (
            <>
              <table className="mb-[12px] w-full text-left">
                <thead><tr className="text-[10.5px] uppercase tracking-[0.08em]" style={{ color: C.muted }}><th className="py-[4px]">Screen</th><th>Terms version</th><th>App versions</th><th>Added</th><th /></tr></thead>
                <tbody>
                  {data.screens.length === 0 && <tr><td colSpan={5} className="py-[6px]" style={{ color: C.muted }}>No screens yet. Without one, a dispute's checklist says the screen is missing.</td></tr>}
                  {data.screens.map((s) => (
                    <tr key={s.id} className="border-t" style={{ borderColor: C.line }}>
                      <td className="py-[6px]">{s.kind === "signup" ? "Signup charge sheet" : s.kind === "terms" ? `Membership Terms (${s.fileName})` : "Cancel sheet"}</td>
                      <td>{s.termsVersion}</td>
                      <td>{rangeLabel(s)}</td>
                      <td style={{ color: C.muted }}>{new Date(s.uploadedAt).toLocaleDateString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric" })} · {s.uploadedBy}</td>
                      <td className="whitespace-nowrap text-right">
                        <button onClick={() => void act("open", s)} className="mr-[10px] underline">Open</button>
                        <button onClick={() => void act("remove", s)} className="underline" style={{ color: C.red }}>Remove</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="flex flex-wrap items-end gap-[8px]">
                <label className="flex flex-col text-[11.5px]" style={{ color: C.muted }}>Screen
                  <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as ScreenKind })} className="rounded-[7px] border px-[6px] py-[5px] text-[13px]" style={{ borderColor: C.line, color: C.ink }}>
                    <option value="signup">Signup charge sheet</option><option value="cancel">Cancel sheet</option><option value="terms">Membership Terms page</option>
                  </select></label>
                <label className="flex flex-col text-[11.5px]" style={{ color: C.muted }}>Terms version
                  <input value={form.termsVersion} onChange={(e) => setForm({ ...form, termsVersion: e.target.value })} placeholder="as the app records it" className="w-[150px] rounded-[7px] border px-[7px] py-[5px] text-[13px]" style={{ borderColor: C.line, color: C.ink }} /></label>
                <label className="flex flex-col text-[11.5px]" style={{ color: C.muted }}>From app (optional)
                  <input value={form.appMin} onChange={(e) => setForm({ ...form, appMin: e.target.value })} placeholder="1.92" className="w-[90px] rounded-[7px] border px-[7px] py-[5px] text-[13px]" style={{ borderColor: C.line, color: C.ink }} /></label>
                <label className="flex flex-col text-[11.5px]" style={{ color: C.muted }}>To app (optional)
                  <input value={form.appMax} onChange={(e) => setForm({ ...form, appMax: e.target.value })} placeholder="1.93" className="w-[90px] rounded-[7px] border px-[7px] py-[5px] text-[13px]" style={{ borderColor: C.line, color: C.ink }} /></label>
                <label className="flex flex-col text-[11.5px]" style={{ color: C.muted }}>Screenshot (PNG or JPEG)
                  <input type="file" accept="image/png,image/jpeg" onChange={(e) => setForm({ ...form, file: e.target.files?.[0] ?? null })} className="text-[12.5px]" /></label>
                <button onClick={() => void add()} disabled={busy || !form.file} className="rounded-[9px] px-[14px] py-[7px] text-[13px] font-semibold text-white disabled:opacity-45" style={{ background: C.dark }}>{busy ? "Saving…" : "Add screen"}</button>
              </div>
              <div className="mt-[6px] text-[12px]" style={{ color: C.muted }}>Signup sheet and Terms pages: by the signup terms version (signups before 1.90 get the 2026-11 Terms pages). Cancel sheet: by the app version on the cancel record. Terms pages show in file name order, so name them 1-, 2-, 3-.</div>
            </>
          )}
          {msg && <div className="mt-[8px] text-[12.5px]" style={{ color: msg.startsWith("Saved.") ? C.green : C.red }}>{msg}</div>}
        </div>
      )}
    </div>
  );
}
