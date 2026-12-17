"use client";
// Disputes › open dispute › Packet (Ryan, 2026-12-16). Everything that goes to Stripe for THIS dispute, in Stripe
// field order: generated records, matching app screens and staff files. Drop or paste (Cmd+V) images and PDFs,
// pick a field for each, reorder, caption, remove. "Stage in Stripe" saves a DRAFT (submit false) after a summary
// of what changes; staff submit in Stripe. "Download packet (PDF)" is for a hand submission.
//
// The plan is read for the selected dispute only. Nothing here can submit to the bank.
import { useCallback, useEffect, useRef, useState } from "react";
import { authFetch, postJson, uploadSigned, openBlob } from "@/lib/disputesClient";
import {
  FILE_FIELDS, fileFieldLabel, textFieldLabel, checkUpload, mb, STRIPE_LIMITS, UPLOAD_ACCEPT, deadlineLabel,
  type PacketItem, type DiffRow, type PacketTotals, type FileField,
} from "@/lib/disputePacketModel";
import { centralDay } from "@/lib/disputesModel";

const C = { ink: "#0f2a22", muted: "#6b7d74", line: "#e3e9e5", dark: "#0f3d2e", green: "#1f7a4d", red: "#b42318", amber: "#9a6b00" };
const STATE: Record<string, string> = { landed: "LANDED", failed: "FAILED", notapplied: "NOT APPLIED", unknown: "UNKNOWN" };

type Upload = { id: string; field: FileField; caption: string | null; position: number; fileName: string; contentType: string; sizeBytes: number; uploadedAt: string; uploadedBy: string };
type Plan = {
  hash: string; items: PacketItem[]; itemErrors: Record<string, string>;
  files: { field: FileField; items: string[]; pages: number; bytes: number }[];
  text: Record<string, string>; totals: PacketTotals; level: number;
  screenNotes: { kind: string; found: boolean; text: string }[];
  uploadsEnabled: boolean; screensEnabled: boolean; uploads: Upload[];
  stripe: { status: string; dueBy: string | null; submissionCount: number; hasEvidence: boolean; fields: string[] } | null;
  stripeErr: string | null; diff: { rows: DiffRow[]; kept: string[] } | null;
  lock: { locked: false } | { locked: true; why: string };
  verdict?: { label: string; tone: string; action: "fight" | "accept" | "consider"; advice: string };
  staged?: { at: string; by: string | null; fields: string[]; replaced: string[] } | null; stagedErr?: string | null;
};
type WithdrawRes = { outcome: string; logged: boolean; error?: string; cleared: string[]; readback: Readback | null; files: Held[] };
type Held = { field: string; fileId: string; filename: string | null; sizeBytes: number | null; type: string | null; error?: string };
type Readback = { status: string; submissionCount: number; hasEvidence: boolean; evidence: Record<string, string | null> };
type StageRes = { outcome: string; logged: boolean; error?: string; sent: string[]; fileCount: number; readback: Readback | null; files: Held[] };
type Pending = { key: string; file: File; field: FileField | ""; caption: string; error?: string; busy?: boolean };

const FILE_KEYS = new Set(["cancellation_policy", "customer_communication", "customer_signature", "duplicate_charge_documentation", "receipt", "refund_policy", "service_documentation", "shipping_documentation", "uncategorized_file"]);

export default function DisputePacketPanel({ disputeId }: { disputeId: string }) {
  const [plan, setPlan] = useState<Plan | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [toggles, setToggles] = useState<Record<string, boolean>>({});
  const [pending, setPending] = useState<Pending[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [notFight, setNotFight] = useState(false);
  const [withdrawing, setWithdrawing] = useState<"no" | "ask" | "busy">("no");
  const [wd, setWd] = useState<WithdrawRes | null>(null);
  const [staging, setStaging] = useState(false);
  const [stage, setStage] = useState<StageRes | null>(null);
  const [held, setHeld] = useState<{ readback: Readback; files: Held[] } | null>(null);
  const [showText, setShowText] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [drag, setDrag] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async (t: Record<string, boolean>) => {
    setLoading(true); setErr(null);
    try {
      const r = await authFetch(`/api/admin/disputes/${encodeURIComponent(disputeId)}/packet?t=${encodeURIComponent(JSON.stringify(t))}`);
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      setPlan(j as Plan);
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setLoading(false); }
  }, [disputeId]);
  useEffect(() => { setPlan(null); setToggles({}); setPending([]); setStage(null); setHeld(null); setConfirming(false); setNotFight(false); setWithdrawing("no"); setWd(null); setMsg(null); void load({}); }, [disputeId, load]);

  const locked = !plan || plan.lock.locked;
  const isStaged = !!plan?.staged && (plan.stripe?.fields.length ?? 0) > 0 && plan.stripe?.status !== undefined && plan.stripe.submissionCount === 0;
  const notFightGate = !!plan?.verdict && plan.verdict.action !== "fight";
  const canUpload = !!plan && plan.uploadsEnabled && !plan.lock.locked;

  const addFiles = useCallback((files: File[]) => {
    const add: Pending[] = files.map((f, i) => {
      const c = checkUpload(f.name || "pasted.png", f.size, f.type);
      return { key: `${Date.now()}-${i}`, file: f, field: "", caption: "", error: c.ok ? undefined : c.error };
    });
    setPending((p) => [...p, ...add]);
  }, []);

  // Cmd+V anywhere on the page (not inside a text box) adds pasted images or PDFs to this dispute.
  useEffect(() => {
    if (!canUpload) return;
    const onPaste = (e: ClipboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const files = [...(e.clipboardData?.files ?? [])];
      if (!files.length) return;
      e.preventDefault();
      addFiles(files.map((f, i) => (f.name && f.name !== "image.png" ? f : new File([f], `pasted-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}-${i + 1}.${f.type === "image/jpeg" ? "jpg" : f.type === "application/pdf" ? "pdf" : "png"}`, { type: f.type }))));
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [canUpload, addFiles]);

  const commit = async (p: Pending) => {
    if (!p.field) return;
    setPending((xs) => xs.map((x) => (x.key === p.key ? { ...x, busy: true, error: undefined } : x)));
    const base = `/api/admin/disputes/${encodeURIComponent(disputeId)}/files`;
    const up = await uploadSigned(base, { action: "sign", fileName: p.file.name, sizeBytes: p.file.size, type: p.file.type }, p.file);
    if (!up.ok) { setPending((xs) => xs.map((x) => (x.key === p.key ? { ...x, busy: false, error: up.error } : x))); return; }
    const r = await postJson(base, { action: "commit", path: up.path, fileName: p.file.name, field: p.field, caption: p.caption });
    if (!r.ok) { setPending((xs) => xs.map((x) => (x.key === p.key ? { ...x, busy: false, error: r.j.error ?? "Not saved." } : x))); return; }
    setPending((xs) => xs.filter((x) => x.key !== p.key));
    if (r.j.logged === false) setMsg("A file was saved but NOT recorded in the change log.");
    setStage(null); setConfirming(false);
    await load(toggles);
  };

  const fileAct = async (body: Record<string, unknown>) => {
    const r = await postJson<{ url?: string }>(`/api/admin/disputes/${encodeURIComponent(disputeId)}/files`, body);
    if (!r.ok) { setMsg(r.j.error ?? "Failed."); return; }
    if (body.action === "open") { if (r.j.url) window.open(r.j.url, "_blank", "noopener"); return; }
    setStage(null); setConfirming(false);
    await load(toggles);
  };
  const openScreen = async (screenId: string) => {
    const r = await postJson<{ url?: string }>("/api/admin/disputes/screens", { action: "open", screenId });
    if (r.ok && r.j.url) window.open(r.j.url, "_blank", "noopener"); else setMsg(r.j.error ?? "Could not open.");
  };
  const toggle = async (key: string, on: boolean) => { const t = { ...toggles, [key]: on }; setToggles(t); setStage(null); setConfirming(false); await load(t); };

  const runStage = async () => {
    if (!plan) return;
    setStaging(true); setMsg(null);
    try {
      const r = await postJson<StageRes>(`/api/admin/disputes/${encodeURIComponent(disputeId)}/stage`, { hash: plan.hash, toggles, notFightConfirmed: notFight });
      setStage({ ...(r.j as StageRes), outcome: (r.j as StageRes).outcome ?? "failed" });
      setConfirming(false); setNotFight(false);
      if (r.j.readback) setHeld({ readback: r.j.readback, files: r.j.files ?? [] });
    } catch (e) { setStage({ outcome: "unknown", logged: false, error: `No answer from the server (${e instanceof Error ? e.message : "error"}). Read what Stripe holds before trying again.`, sent: [], fileCount: 0, readback: null, files: [] }); }
    finally { setStaging(false); await load(toggles); }
  };
  const runWithdraw = async () => {
    setWithdrawing("busy"); setWd(null);
    try {
      const r = await postJson<WithdrawRes>(`/api/admin/disputes/${encodeURIComponent(disputeId)}/withdraw`, {});
      const j = r.j as WithdrawRes;
      setWd({ ...j, outcome: j.outcome ?? "failed", cleared: j.cleared ?? [] });
      if (j.readback) setHeld({ readback: j.readback, files: j.files ?? [] });
    } catch (e) { setWd({ outcome: "unknown", logged: false, error: `No answer from the server (${e instanceof Error ? e.message : "error"}). Read what Stripe holds before trying again.`, cleared: [], readback: null, files: [] }); }
    finally { setWithdrawing("no"); setStage(null); await load(toggles); }
  };
  const readHeld = async () => {
    const r = await authFetch(`/api/admin/disputes/${encodeURIComponent(disputeId)}/stripe`);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) setMsg(j.error ?? "Stripe could not be read."); else setHeld(j);
  };
  const download = async () => {
    setDownloading(true); setMsg(null);
    try {
      const r = await authFetch(`/api/admin/disputes/${encodeURIComponent(disputeId)}/packet`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ toggles }) });
      if (!r.ok) { const j = await r.json().catch(() => ({})); setMsg(j.error ?? `HTTP ${r.status}`); return; }
      const logged = r.headers.get("X-Logged") === "1";
      const url = URL.createObjectURL(await r.blob());
      const a = document.createElement("a"); a.href = url; a.download = `dispute-${disputeId}-packet.pdf`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      if (!logged) setMsg("Downloaded, but the download was NOT recorded in the change log.");
    } finally { setDownloading(false); }
  };

  if (err) return <Section><div className="text-[12.5px]" style={{ color: C.red }}>The packet could not be built: {err}</div><button onClick={() => void load(toggles)} className="mt-[6px] text-[12.5px] underline">Try again</button></Section>;
  if (!plan) return <Section><div className="text-[12.5px]" style={{ color: C.muted }}>Building the packet…</div></Section>;

  const t = plan.totals;
  const byField = FILE_FIELDS.map((f) => ({ ...f, items: plan.items.filter((i) => i.field === f.key) })).filter((f) => f.items.length);
  const uploadOf = (key: string) => plan.uploads.find((u) => `upload:${u.id}` === key);
  const uploadIds = plan.uploads.map((u) => u.id);
  const over = t.over.length > 0;
  const changed = plan.diff?.rows.filter((r) => r.action !== "same") ?? [];

  return (
    <Section>
      <div className="mb-[8px] flex items-baseline gap-[8px]">
        <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em]" style={{ color: C.muted }}>Packet</span>
        {loading && <span className="text-[11.5px]" style={{ color: C.muted }}>updating…</span>}
      </div>

      <div className="mb-[10px] rounded-[10px] px-[12px] py-[9px] text-[12.5px]" style={{ background: over ? "#fdf1f0" : "#f3f6f4", color: over ? C.red : C.ink }}>
        <div className="font-semibold tabular-nums">{mb(t.bytes)} of {mb(t.maxBytes)} · {t.pages} of {t.maxPages} pages{t.mastercard ? " (Mastercard)" : ""}</div>
        <div className="mt-[4px] h-[5px] overflow-hidden rounded-full" style={{ background: "#dfe7e2" }}>
          <div className="h-full" style={{ width: `${Math.min(100, (t.bytes / t.maxBytes) * 100)}%`, background: over ? C.red : C.green }} />
        </div>
        <div className="mt-[4px]" style={{ color: over ? C.red : C.muted }}>
          {over ? t.over.join(" ") : `Text fields ${t.textChars.toLocaleString("en-US")} of ${STRIPE_LIMITS.maxTextChars.toLocaleString("en-US")} characters.${plan.level > 0 ? " Images were compressed further to fit." : ""} Stripe takes PDF, PNG and JPEG; each field becomes one PDF.`}
        </div>
      </div>

      {plan.screenNotes.length > 0 && (
        <div className="mb-[10px] flex flex-col gap-[4px]">
          {plan.screenNotes.map((n) => (
            <div key={n.kind} className="text-[12px]" style={{ color: n.found ? C.green : C.amber }}>{n.found ? "✓" : "○"} {n.text}</div>
          ))}
        </div>
      )}

      <div className="flex flex-col gap-[10px]">
        {byField.map((f) => (
          <div key={f.key}>
            <div className="text-[12.5px] font-semibold">{f.label} <span className="font-normal" style={{ color: C.muted }}>· {f.key}{plan.files.find((x) => x.field === f.key) ? ` · ${plan.files.find((x) => x.field === f.key)!.pages} pp` : ""}</span></div>
            <div className="mt-[4px] flex flex-col gap-[5px]">
              {f.items.map((i) => {
                const u = i.source === "upload" ? uploadOf(i.key) : undefined;
                const kind = i.key.split(":")[1];
                const pos = u ? uploadIds.indexOf(u.id) : -1;
                return (
                  <div key={i.key} className="rounded-[9px] border px-[10px] py-[7px] text-[12.5px]" style={{ borderColor: C.line, opacity: i.included ? 1 : 0.6 }}>
                    <div className="flex items-center gap-[8px]">
                      {i.source === "record" && <input type="checkbox" checked={i.included} disabled={locked} onChange={(e) => void toggle(i.key, e.target.checked)} title="Include this record" />}
                      <span className="min-w-0 flex-1 truncate font-semibold">{i.title}</span>
                      <span className="whitespace-nowrap" style={{ color: C.muted }}>{i.source === "record" ? "record" : i.source === "screen" ? "app screen" : "upload"}{i.included ? ` · ${i.pages} pp` : ""}</span>
                    </div>
                    {i.caption && <div className="mt-[2px]" style={{ color: C.muted }}>{i.caption}</div>}
                    {i.excludedWhy && !i.included && <div className="mt-[2px]" style={{ color: C.amber }}>{i.excludedWhy}</div>}
                    {plan.itemErrors[i.key] && <div className="mt-[2px]" style={{ color: C.red }}>{plan.itemErrors[i.key]}</div>}
                    <div className="mt-[4px] flex flex-wrap items-center gap-[10px]" style={{ color: C.muted }}>
                      {i.source === "record" && <button className="underline" onClick={async () => { const e = await openBlob(`/api/admin/disputes/${encodeURIComponent(disputeId)}/record?kind=${kind}&page=1`); if (e) setMsg(e); }}>View page 1</button>}
                      {i.source === "screen" && <button className="underline" onClick={() => void openScreen(kind)}>Open</button>}
                      {u && <>
                        <button className="underline" onClick={() => void fileAct({ action: "open", fileId: u.id })}>Open</button>
                        {!locked && <>
                          <select value={u.field} onChange={(e) => void fileAct({ action: "update", fileId: u.id, field: e.target.value })} className="rounded-[6px] border px-[4px] py-[2px] text-[12px]" style={{ borderColor: C.line, color: C.ink }}>
                            {FILE_FIELDS.map((ff) => <option key={ff.key} value={ff.key}>{ff.label}</option>)}
                          </select>
                          <button disabled={pos <= 0} onClick={() => void fileAct({ action: "move", fileId: u.id, dir: -1 })} className="disabled:opacity-30" title="Move up">↑</button>
                          <button disabled={pos < 0 || pos >= uploadIds.length - 1} onClick={() => void fileAct({ action: "move", fileId: u.id, dir: 1 })} className="disabled:opacity-30" title="Move down">↓</button>
                          <button className="underline" style={{ color: C.red }} onClick={() => void fileAct({ action: "remove", fileId: u.id })}>Remove</button>
                        </>}
                      </>}
                    </div>
                    {u && !locked && (
                      <input defaultValue={u.caption ?? ""} placeholder="Caption (optional, printed above the file)" maxLength={300}
                        onBlur={(e) => { if ((e.target.value.trim() || null) !== (u.caption ?? null)) void fileAct({ action: "update", fileId: u.id, caption: e.target.value }); }}
                        className="mt-[5px] w-full rounded-[6px] border px-[6px] py-[3px] text-[12px]" style={{ borderColor: C.line, color: C.ink }} />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
        {!byField.length && <div className="text-[12.5px]" style={{ color: C.muted }}>No files yet.</div>}
      </div>

      {plan.uploadsEnabled ? (!plan.lock.locked && (
        <div onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
          onDrop={(e) => { e.preventDefault(); setDrag(false); addFiles([...e.dataTransfer.files]); }}
          className="mt-[10px] rounded-[10px] border-2 border-dashed px-[12px] py-[12px] text-center text-[12.5px]"
          style={{ borderColor: drag ? C.green : C.line, background: drag ? "#eef8f1" : undefined, color: C.muted }}>
          Drop or paste (Cmd+V) screenshots and PDFs here, or{" "}
          <button className="underline" onClick={() => fileInput.current?.click()}>choose files</button>
          <input ref={fileInput} type="file" multiple accept={UPLOAD_ACCEPT} className="hidden" onChange={(e) => { addFiles([...(e.target.files ?? [])]); e.target.value = ""; }} />
        </div>
      )) : <div className="mt-[10px] text-[12px]" style={{ color: C.amber }}>Adding files is off until migration 0284 is applied.</div>}

      {pending.map((p) => (
        <div key={p.key} className="mt-[6px] rounded-[9px] border px-[10px] py-[7px] text-[12.5px]" style={{ borderColor: p.error ? "#f3c1bc" : C.line }}>
          <div className="flex items-center gap-[8px]"><span className="min-w-0 flex-1 truncate font-semibold">{p.file.name}</span><span style={{ color: C.muted }}>{mb(p.file.size)}</span>
            <button className="underline" style={{ color: C.muted }} onClick={() => setPending((xs) => xs.filter((x) => x.key !== p.key))}>Drop</button></div>
          {!checkUpload(p.file.name, p.file.size, p.file.type).ok ? <div style={{ color: C.red }}>{p.error}</div> : <>
            <select value={p.field} onChange={(e) => setPending((xs) => xs.map((x) => (x.key === p.key ? { ...x, field: e.target.value as FileField } : x)))}
              className="mt-[5px] w-full rounded-[6px] border px-[4px] py-[4px] text-[12.5px]" style={{ borderColor: C.line, color: C.ink }}>
              <option value="">Which Stripe field?</option>
              {FILE_FIELDS.map((ff) => <option key={ff.key} value={ff.key}>{ff.label} ({ff.hint.toLowerCase()})</option>)}
            </select>
            <input value={p.caption} onChange={(e) => setPending((xs) => xs.map((x) => (x.key === p.key ? { ...x, caption: e.target.value } : x)))} maxLength={300}
              placeholder="Caption (optional)" className="mt-[5px] w-full rounded-[6px] border px-[6px] py-[3px] text-[12px]" style={{ borderColor: C.line, color: C.ink }} />
            <button disabled={!p.field || p.busy} onClick={() => void commit(p)} className="mt-[6px] rounded-[8px] px-[10px] py-[5px] text-[12.5px] font-semibold text-white disabled:opacity-45" style={{ background: C.dark }}>{p.busy ? "Adding…" : "Add to packet"}</button>
            {p.error && <div className="mt-[4px]" style={{ color: C.red }}>{p.error}</div>}
          </>}
        </div>
      ))}

      <button onClick={() => setShowText((s) => !s)} className="mt-[12px] text-[12.5px] underline" style={{ color: C.muted }}>
        {showText ? "Hide" : "Show"} text fields ({Object.keys(plan.text).length})
      </button>
      {showText && (
        <div className="mt-[6px] flex flex-col gap-[6px]">
          {Object.entries(plan.text).map(([k, v]) => (
            <div key={k} className="rounded-[8px] px-[10px] py-[6px] text-[12px]" style={{ background: "#f3f6f4" }}>
              <div className="font-semibold">{textFieldLabel(k)} <span className="font-normal" style={{ color: C.muted }}>· {k}</span></div>
              <div className="whitespace-pre-wrap break-words" style={{ color: C.muted }}>{v}</div>
            </div>
          ))}
        </div>
      )}

      <div className="mt-[14px] rounded-[10px] border px-[12px] py-[10px]" style={{ borderColor: C.line }}>
        <div className="text-[12.5px]" style={{ color: C.muted }}>
          {plan.stripeErr ? <span style={{ color: C.red }}>Stripe could not be read: {plan.stripeErr}</span>
            : plan.stripe ? <>Stripe holds {plan.stripe.fields.length} evidence {plan.stripe.fields.length === 1 ? "field" : "fields"} now{plan.stripe.submissionCount ? `, submitted ${plan.stripe.submissionCount}×` : ", nothing submitted"}. <button className="underline" onClick={() => void readHeld()}>Read what Stripe holds</button></> : null}
        </div>
        {plan.lock.locked && <div className="mt-[6px] text-[12.5px] font-semibold" style={{ color: C.amber }}>{plan.lock.why}</div>}
        {isStaged && plan.staged && plan.stripe?.dueBy && (
          <div className="mt-[8px] rounded-[9px] px-[10px] py-[8px] text-[12.5px]" style={{ background: "#eef7f1", color: C.green }}>
            <span className="font-semibold">Staged. Stripe will send this at the deadline ({deadlineLabel(plan.stripe.dueBy)}) if nobody submits it first.</span>
            <span style={{ color: C.muted }}> Staged {centralDay(plan.staged.at)}{plan.staged.by ? ` by ${plan.staged.by.split(" ")[0]}` : ""}.</span>
            {!plan.lock.locked && withdrawing === "no" && <> <button className="underline" style={{ color: C.ink }} onClick={() => { setWithdrawing("ask"); setWd(null); }}>Withdraw draft</button></>}
          </div>
        )}
        {withdrawing !== "no" && plan.staged && (
          <div className="mt-[8px] text-[12.5px]">
            <div className="font-semibold">Withdraw clears these fields in Stripe, so nothing of ours goes out at the deadline:</div>
            <ul className="mt-[4px] flex flex-col gap-[2px]">
              {plan.staged.fields.filter((f) => plan.stripe?.fields.includes(f)).map((f) => (
                <li key={f}>Clear · {FILE_KEYS.has(f) ? fileFieldLabel(f) : textFieldLabel(f)}{plan.staged!.replaced.includes(f) ? " (Stripe had filled this itself before; that text is cleared too and cannot be put back)" : ""}</li>
              ))}
            </ul>
            <div className="mt-[4px]" style={{ color: C.muted }}>One write, no retries, read back after. Stripe&apos;s docs do not say what it sends at the deadline once the draft is cleared.</div>
            <div className="mt-[8px] flex gap-[8px]">
              <button disabled={withdrawing === "busy"} onClick={() => void runWithdraw()} className="flex-1 rounded-[9px] px-[12px] py-[8px] font-semibold text-white disabled:opacity-45" style={{ background: C.red }}>{withdrawing === "busy" ? "Withdrawing…" : "Withdraw draft now"}</button>
              <button disabled={withdrawing === "busy"} onClick={() => setWithdrawing("no")} className="rounded-[9px] border bg-white px-[12px] py-[8px] font-semibold" style={{ borderColor: C.line }}>Cancel</button>
            </div>
          </div>
        )}
        {wd && (
          <div className="mt-[8px] text-[12.5px]" style={{ color: wd.outcome === "landed" ? C.green : C.red }}>
            <span className="font-semibold">{STATE[wd.outcome] ?? wd.outcome}</span>
            {wd.outcome === "landed" ? `: Stripe now holds none of the ${wd.cleared.length} fields we had staged.` : wd.error ? `: ${wd.error}` : ""}
            {wd.logged === false && wd.cleared.length > 0 && <div>The withdrawal was NOT recorded in the change log.</div>}
          </div>
        )}
        {!plan.lock.locked && !confirming && withdrawing === "no" && (
          notFightGate && !notFight ? (
            <div className="mt-[8px] rounded-[9px] border px-[10px] py-[8px] text-[12.5px]" style={{ borderColor: "#f0d9a8", background: "#fdf8ec" }}>
              <div className="font-semibold">Staging is for disputes we fight. This one is {plan.verdict!.label} ({plan.verdict!.advice}).</div>
              <div style={{ color: C.muted }}>A staged packet is sent by Stripe at the deadline if nobody submits it first, so staging here means responding with it.</div>
              <button disabled={over || staging || !plan.diff} onClick={() => { setNotFight(true); setConfirming(true); }} className="mt-[6px] rounded-[8px] border bg-white px-[10px] py-[5px] font-semibold disabled:opacity-45" style={{ borderColor: C.line }}>Stage anyway</button>
            </div>
          ) : (
          <button disabled={over || staging || !plan.diff} onClick={() => setConfirming(true)}
            className="mt-[8px] w-full rounded-[9px] px-[12px] py-[9px] text-[13.5px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-45" style={{ background: C.dark }}>
            {isStaged ? "Stage again (replaces the draft)" : "Stage in Stripe"}
          </button>
          )
        )}
        {confirming && plan.diff && (
          <div className="mt-[8px] text-[12.5px]">
            {notFight && <div className="mb-[4px] font-semibold" style={{ color: C.red }}>Second confirm: you are staging a dispute whose verdict is {plan.verdict?.label}. The change log records that.</div>}
            <div className="font-semibold">This saves a draft on the dispute. Stripe will send it at the deadline{plan.stripe?.dueBy ? ` (${deadlineLabel(plan.stripe.dueBy)})` : ""} if nobody submits it first.</div>
            <ul className="mt-[4px] flex flex-col gap-[2px]">
              {plan.diff.rows.map((r) => (
                <li key={r.field} style={{ color: r.action === "same" ? C.muted : C.ink }}>
                  {r.action === "add" ? "Add" : r.action === "replace" ? "Replace" : r.action === "remove" ? "Remove" : "Same, not sent"} · {r.label}
                  {r.action === "remove" ? " (our earlier file, now left out of the packet: cleared from the draft)" : r.kind === "text" ? ` (${r.newChars} characters${r.action === "replace" ? `, now ${r.nowChars}` : ""})` : ` (${r.newPages} ${r.newPages === 1 ? "page" : "pages"}${r.action === "replace" ? ", replaces the file Stripe holds" : ""})`}
                </li>
              ))}
            </ul>
            {plan.diff.kept.length > 0 && <div className="mt-[4px]" style={{ color: C.muted }}>Left as Stripe holds them: {plan.diff.kept.map((k) => (FILE_KEYS.has(k) ? fileFieldLabel(k) : textFieldLabel(k))).join(", ")}.</div>}
            <div className="mt-[4px]" style={{ color: C.muted }}>{changed.length} {changed.length === 1 ? "field" : "fields"} sent, {plan.files.length} {plan.files.length === 1 ? "file" : "files"} uploaded. One write, no retries.</div>
            <div className="mt-[8px] flex gap-[8px]">
              <button disabled={staging || !changed.length} onClick={() => void runStage()} className="flex-1 rounded-[9px] px-[12px] py-[8px] font-semibold text-white disabled:opacity-45" style={{ background: C.dark }}>{staging ? "Staging…" : "Stage draft now"}</button>
              <button disabled={staging} onClick={() => { setConfirming(false); setNotFight(false); }} className="rounded-[9px] border bg-white px-[12px] py-[8px] font-semibold" style={{ borderColor: C.line }}>Cancel</button>
            </div>
          </div>
        )}
        {stage && (
          <div className="mt-[8px] text-[12.5px]" style={{ color: stage.outcome === "landed" ? C.green : C.red }}>
            <span className="font-semibold">{STATE[stage.outcome] ?? stage.outcome}</span>
            {stage.outcome === "landed" ? `: Stripe holds the draft (${stage.sent.length} fields, ${stage.fileCount} files). Stripe sends it at the deadline unless someone submits it first.` : stage.error ? `: ${stage.error}` : ""}
            {stage.logged === false && stage.sent.length > 0 && <div>The staging was NOT recorded in the change log.</div>}
          </div>
        )}
        <div className="mt-[6px] text-[11.5px]" style={{ color: C.muted }}>The Clubhouse never submits. With Stripe&apos;s default setting (prefer manual) a staged draft is sent at the deadline; submit it in Stripe sooner if it is ready.</div>
        {plan.stagedErr && <div className="mt-[4px] text-[11.5px]" style={{ color: C.red }}>Could not read whether this dispute is staged: {plan.stagedErr}</div>}
        <div className="mt-[8px] flex gap-[8px]">
          <button disabled={downloading} onClick={() => void download()} className="flex-1 rounded-[9px] border bg-white px-[12px] py-[8px] text-[13px] font-semibold disabled:opacity-45" style={{ borderColor: C.line }}>{downloading ? "Building…" : "Download packet (PDF)"}</button>
        </div>
      </div>

      {held && (
        <div className="mt-[10px] rounded-[10px] px-[12px] py-[9px] text-[12px]" style={{ background: "#f3f6f4" }}>
          <div className="font-semibold">What Stripe holds (read back) · {held.readback.status.replace(/_/g, " ")}{held.readback.submissionCount ? ` · submitted ${held.readback.submissionCount}×` : " · not submitted"}</div>
          <ul className="mt-[4px] flex flex-col gap-[2px]">
            {Object.entries(held.readback.evidence).filter(([k]) => !FILE_KEYS.has(k)).map(([k, v]) => <li key={k}>{textFieldLabel(k)} · {(v ?? "").length} characters</li>)}
            {held.files.map((f) => <li key={f.field}>{fileFieldLabel(f.field)} · {f.error ? `file ${f.fileId} (could not read: ${f.error})` : `${f.filename ?? f.fileId}, ${f.sizeBytes != null ? mb(f.sizeBytes) : "size unknown"}, ${f.type ?? ""}`}</li>)}
            {!Object.keys(held.readback.evidence).length && <li style={{ color: C.muted }}>No evidence on the dispute.</li>}
          </ul>
        </div>
      )}
      {msg && <div className="mt-[8px] text-[12.5px]" style={{ color: C.red }}>{msg}</div>}
    </Section>
  );
}

function Section({ children }: { children: React.ReactNode }) {
  return <div className="border-b p-[20px]" style={{ borderColor: C.line }}>{children}</div>;
}
