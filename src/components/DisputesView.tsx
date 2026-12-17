"use client";

// Disputes: Match Ops › Daily Ops › Disputes (Ryan, 2026-11-18; Figma "Disputes · open dispute selected").
// Stripe chargebacks on the US account, matched to members, with the evidence we hold for the SELECTED
// dispute only. "Copy evidence" puts a plain-text packet on the clipboard and records the copy in the change
// log. The Packet panel (DisputePacketPanel, 2026-12-16) adds files and STAGES a draft in Stripe (submit false);
// "Open in Stripe" is where staff submit. Nothing in the Clubhouse submits evidence to the bank.
//
// THE EVIDENCE COLUMN IS FILLED ONLY FOR DISPUTES OPENED IN THIS VISIT. The design shows a verdict on
// every row, but a verdict needs the backend evidence read, and that read is made for the selected dispute
// alone (no fan-out per row). Rows not yet opened say "Open to check", not a guess.

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  memberTitle, otherEmail, cardLabel, stripePaymentUrl, type AccountTrace,
  checklist, matchFeeChecklist, fraudChecklist, isFraud, verdictOf, adviceOf, evidenceText, reasonLabel, money, centralDay, daysUntil, ymdLabel, STATUS_LABEL, CLAIM_CHANNELS,
  type DisputeRow, type DisputeEvidence, type DisputeBucket, type Verdict, type MatchFeeEvidence, type CheckItem,
} from "@/lib/disputesModel";
import { authFetch } from "@/lib/disputesClient";
import DisputeAppScreens from "@/components/DisputeAppScreens";
import DisputePacketPanel from "@/components/DisputePacketPanel";
import { postJson } from "@/lib/disputesClient";
import { submissionNote } from "@/lib/disputePacketModel";

type ListResp = {
  readAt: string;
  tabs: Record<DisputeBucket, DisputeRow[]>;
  cards: { needsResponse: number; nextDueBy: string | null; urgent?: number; underReview: number; won90: { count: number; cents: number }; lost90: { count: number; cents: number } };
};
type Detail = { row: DisputeRow; evidence: DisputeEvidence | null; matchFee: MatchFeeEvidence | null; screenNotes?: { kind: "signup" | "cancel" | "terms"; found: boolean; text: string }[];
  alert?: { provider: boolean; rows: { dueBy: string; outcome: string; at: string }[] } | null; logged: boolean };

const C = { ink: "#0f2a22", muted: "#6b7d74", line: "#e3e9e5", dark: "#0f3d2e", green: "#1f7a4d", red: "#b42318", amber: "#9a6b00" };
const STRIPE = "https://dashboard.stripe.com";


const TABS: { key: DisputeBucket; label: string }[] = [
  { key: "needs_response", label: "Needs response" },
  { key: "under_review", label: "Under review" },
  { key: "closed", label: "Closed" },
];

function dueText(r: DisputeRow): { main: string; sub: string; color: string } {
  if (r.bucket === "closed") return { main: STATUS_LABEL[r.status] ?? r.status, sub: centralDay(r.createdAt), color: r.status === "won" ? C.green : r.status === "lost" ? C.red : C.ink };
  if (!r.dueBy) return { main: r.bucket === "under_review" ? "Bank deciding" : "No due date", sub: "", color: C.ink };
  const n = daysUntil(r.dueBy);
  const main = r.bucket === "under_review" ? "Bank deciding" : n < 0 ? "Past due" : n === 0 ? "Due today" : n === 1 ? "Tomorrow" : `In ${n} days`;
  const color = r.bucket === "under_review" ? C.ink : n <= 3 ? C.red : n <= 7 ? C.amber : C.ink;
  return { main, sub: r.bucket === "under_review" ? `submitted · was due ${centralDay(r.dueBy)}` : centralDay(r.dueBy), color };
}

/** The cardholder as Stripe shows them, under the app name (Ryan, 2026-12-17): "mbappë · Khoa Nguyen · email". */
function ListWho({ r }: { r: DisputeRow }) {
  const title = r.member ? memberTitle(r.member) : null;
  const s = r.stripe;
  const name = s?.name && s.name !== title ? s.name : null;
  const ours = otherEmail(r);
  const sub = [cardLabel(r), r.member?.deleted && "Deleted account", r.member?.city].filter(Boolean).join(" · ");
  return (
    <>
      <div className="break-words">
        {title ? <span className="font-semibold">{title}</span> : <span style={{ color: C.muted }}>Not matched to a member</span>}
        {[name, s?.email].filter(Boolean).map((x) => <span key={x as string} className="text-[12.5px]" style={{ color: C.muted }}> · {x}</span>)}
      </div>
      {ours && <div className="break-words text-[12px]" style={{ color: C.amber }}>MatchDay email: {ours}</div>}
      {sub && <div className="text-[12px]" style={{ color: r.member?.deleted ? C.amber : C.muted }}>{sub}</div>}
    </>
  );
}

/** Fight whatever the checks say (Ryan, 2026-12-17): a staff decision with a one-line reason, kept in the change log. */
function OverrideBox({ r, computedFight, onSaved }: { r: DisputeRow; computedFight: boolean; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const o = r.override;
  if (!o && computedFight) return null;
  const send = async (advice: "fight" | "clear") => {
    setBusy(true); setMsg(null);
    try {
      const res = await authFetch(`/api/admin/disputes/${encodeURIComponent(r.id)}/override`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ advice, reason }) });
      const j = await res.json().catch(() => null) as { outcome?: string; error?: string } | null;
      if (res.ok && j?.outcome === "landed") { setOpen(false); setReason(""); onSaved(); }
      else setMsg(j?.error ?? "Not saved.");
    } catch { setMsg("Not saved: the request did not reach the server."); }
    finally { setBusy(false); }
  };
  return (
    <div className="mt-[8px] text-[12.5px]">
      {o ? (
        <div className="rounded-[10px] px-[12px] py-[8px]" style={{ background: "#e3f4ea", color: C.green }}>
          <span className="font-bold">Fight: staff decision</span> by {o.by}, {centralDay(o.at)}{o.reason ? `: ${o.reason}` : ""}.{" "}
          <span style={{ color: C.muted }}>The checks above are unchanged.</span>{" "}
          <button type="button" disabled={busy} onClick={() => send("clear")} className="underline disabled:opacity-50" style={{ color: C.muted }}>Undo</button>
        </div>
      ) : open ? (
        <div className="flex flex-col gap-[6px] rounded-[10px] border px-[12px] py-[8px]" style={{ borderColor: C.line }}>
          <label className="font-semibold" htmlFor={`why-${r.id}`}>Why fight it? (one line, goes in the change log)</label>
          <input id={`why-${r.id}`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} className="rounded-[8px] border px-[8px] py-[5px]" style={{ borderColor: C.line }} />
          <div className="flex gap-[8px]">
            <button type="button" disabled={busy || !reason.trim()} onClick={() => send("fight")} className="rounded-[8px] px-[10px] py-[5px] font-semibold text-white disabled:opacity-50" style={{ background: C.dark }}>Fight it</button>
            <button type="button" disabled={busy} onClick={() => { setOpen(false); setMsg(null); }} className="rounded-[8px] border bg-white px-[10px] py-[5px]" style={{ borderColor: C.line }}>Cancel</button>
          </div>
        </div>
      ) : (
        <button type="button" onClick={() => setOpen(true)} className="rounded-[8px] border bg-white px-[10px] py-[5px] font-semibold" style={{ borderColor: C.line }}>Fight anyway</button>
      )}
      {msg && <div className="mt-[4px]" style={{ color: C.red }}>{msg}</div>}
    </div>
  );
}

function CopyEmail({ email }: { email: string }) {
  const [done, setDone] = useState<null | boolean>(null);
  return (
    <button type="button" onClick={async () => { try { await navigator.clipboard.writeText(email); setDone(true); } catch { setDone(false); } setTimeout(() => setDone(null), 1600); }}
      className="ml-[6px] rounded-[6px] border bg-white px-[6px] py-[1px] text-[11.5px] font-semibold" style={{ borderColor: C.line, color: done === false ? C.red : C.ink }}>
      {done === true ? "Copied" : done === false ? "Could not copy" : "Copy"}
    </button>
  );
}

/** The detail header's who line: Stripe's name and email (copy button), ours when different, the card. */
function HeaderWho({ r }: { r: DisputeRow }) {
  const s = r.stripe;
  const title = r.member ? memberTitle(r.member) : null;
  const name = s?.name && s.name !== title ? s.name : null;
  const ours = otherEmail(r);
  const card = cardLabel(r);
  return (
    <div className="mt-[4px] text-[13px]" style={{ color: C.muted }}>
      {(name || s?.email) && (
        <div className="flex flex-wrap items-center">
          <span>{ours ? "Stripe: " : ""}{[name, s?.email].filter(Boolean).join(" · ")}</span>
          {s?.email && <CopyEmail email={s.email} />}
        </div>
      )}
      {ours && <div className="mt-[2px] flex flex-wrap items-center" style={{ color: C.amber }}><span>MatchDay: {ours}</span><CopyEmail email={ours} /></div>}
      {card && <div className="mt-[2px]">{card}</div>}
    </div>
  );
}

function Pill({ tone, children }: { tone: Verdict["tone"] | "muted"; children: React.ReactNode }) {
  const s = tone === "strong" ? { background: "#e3f4ea", color: C.green }
    : tone === "error" || tone === "weak" ? { background: "#fbe4e2", color: C.red }
    : { background: "#eef1ef", color: C.muted };
  return <span className="inline-block whitespace-nowrap rounded-full px-[8px] py-[2px] text-[11.5px] font-semibold" style={s}>{children}</span>;
}

export default function DisputesView() {
  const [list, setList] = useState<ListResp | null>(null);
  const [listErr, setListErr] = useState<string | null>(null);
  const [tab, setTab] = useState<DisputeBucket>("needs_response");
  const [selected, setSelected] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, Detail>>({});
  const [detailErr, setDetailErr] = useState<string | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [copyState, setCopyState] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const load = useCallback(async (fresh = false) => {
    setListErr(null);
    try {
      const r = await authFetch(`/api/admin/disputes${fresh ? "?fresh=1" : ""}`);
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      setList(j as ListResp);
    } catch (e) { setListErr(e instanceof Error ? e.message : String(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  // ?d=dp_… (the Change Log's link) selects that dispute and its tab once the list is in.
  useEffect(() => {
    if (!list) return;
    const want = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("d") : null;
    const all = [...list.tabs.needs_response, ...list.tabs.under_review, ...list.tabs.closed];
    const hit = want ? all.find((r) => r.id === want) : null;
    if (hit) { setTab(hit.bucket); setSelected(hit.id); return; }
    if (!selected) {
      const first = list.tabs.needs_response[0] ?? list.tabs.under_review[0] ?? null;
      if (first) { setTab(first.bucket); setSelected(first.id); }
    }
  }, [list]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!selected || details[selected]) return;
    let gone = false;
    setLoadingDetail(true); setDetailErr(null); setCopyState(null);
    (async () => {
      try {
        const r = await authFetch(`/api/admin/disputes/${encodeURIComponent(selected)}`);
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
        if (!gone) setDetails((d) => ({ ...d, [selected]: j as Detail }));
      } catch (e) { if (!gone) setDetailErr(e instanceof Error ? e.message : String(e)); }
      finally { if (!gone) setLoadingDetail(false); }
    })();
    return () => { gone = true; };
  }, [selected, reloadKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const rows = list?.tabs[tab] ?? [];
  const detail = selected ? details[selected] : undefined;
  const selRow = detail?.row ?? (selected && list ? [...list.tabs.needs_response, ...list.tabs.under_review, ...list.tabs.closed].find((r) => r.id === selected) : undefined);

  const copy = async () => {
    if (!detail?.evidence && !detail?.matchFee) return;
    const text = evidenceText(detail.row, detail.evidence, detail.matchFee);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      setCopyState("The browser would not copy. Nothing was logged."); return;
    }
    setCopyState("Copied. Paste each section into its field in Stripe.");
    try {
      const r = await authFetch(`/api/admin/disputes/${encodeURIComponent(detail.row.id)}/copy`, { method: "POST" });
      if (!r.ok) setCopyState("Copied, but the copy was NOT recorded in the change log.");
    } catch { setCopyState("Copied, but the copy was NOT recorded in the change log."); }
  };

  return (
    <div className="flex flex-col gap-[18px] p-[16px] lg:flex-row lg:items-start lg:p-[24px]" style={{ color: C.ink }}>
      <div className="min-w-0 flex-1">
        <div className="mb-[16px] flex flex-wrap items-center gap-[14px]">
          <h1 className="text-[24px] font-bold" style={{ color: C.dark }}>Disputes</h1>
          <a href={`${STRIPE}/disputes`} target="_blank" rel="noreferrer" className="rounded-[9px] border bg-white px-[14px] py-[7px] text-[13.5px] font-semibold" style={{ borderColor: C.line }}>Open in Stripe ↗</a>
          <button onClick={() => void load(true)} className="ml-auto text-[12.5px] underline" style={{ color: C.muted }}>
            {list ? `Read ${new Date(list.readAt).toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" })} · refresh` : "Refresh"}
          </button>
        </div>

        <DisputeAppScreens />

        {listErr && <div className="mb-[14px] rounded-[10px] border px-[14px] py-[10px] text-[13px]" style={{ borderColor: "#f3c1bc", background: "#fdf1f0", color: C.red }}>Could not read disputes from Stripe: {listErr}</div>}

        <div className="mb-[16px] grid grid-cols-2 gap-[16px] rounded-[12px] border bg-white px-[16px] py-[14px] sm:grid-cols-5" style={{ borderColor: C.line }}>
          {[
            { k: "Urgent · 3 days or less", v: list?.cards.urgent, s: list ? (list.cards.urgent ? "due in 3 days or less" : "none") : "", c: list?.cards.urgent ? C.red : C.ink },
            { k: "Needs a response", v: list?.cards.needsResponse, s: list?.cards.nextDueBy ? `next due ${(() => { const n = daysUntil(list.cards.nextDueBy); return n <= 0 ? "today" : n === 1 ? "tomorrow" : `in ${n} days`; })()}` : list ? "none due" : "", c: C.ink },
            { k: "Under review", v: list?.cards.underReview, s: "bank deciding", c: C.ink },
            { k: "Won · 90 days", v: list?.cards.won90.count, s: list ? money(list.cards.won90.cents) : "", c: C.green },
            { k: "Lost · 90 days", v: list?.cards.lost90.count, s: list ? money(list.cards.lost90.cents) : "", c: C.muted },
          ].map((x) => (
            <div key={x.k}>
              <div className="text-[10.5px] font-semibold uppercase tracking-[0.08em]" style={{ color: C.muted }}>{x.k}</div>
              <div className="text-[20px] font-bold tabular-nums" style={{ color: x.c }}>{x.v ?? "–"}</div>
              <div className="text-[12px]" style={{ color: C.muted }}>{x.s}</div>
            </div>
          ))}
        </div>

        <div className="mb-[12px] flex flex-wrap gap-[8px]">
          {TABS.map((t) => {
            const on = tab === t.key;
            return (
              <button key={t.key} onClick={() => setTab(t.key)} className="rounded-full border px-[13px] py-[6px] text-[13.5px] font-semibold"
                style={on ? { background: C.dark, color: "#fff", borderColor: C.dark } : { background: "#fff", borderColor: C.line }}>
                {t.label} <span className="ml-[4px] font-medium" style={{ color: on ? "#7fe0ab" : C.muted }}>{list ? list.tabs[t.key].length : ""}</span>
              </button>
            );
          })}
        </div>

        <div className="overflow-x-auto rounded-[12px] border bg-white" style={{ borderColor: C.line }}>
          <table className="w-full min-w-[640px] text-left text-[13.5px]">
            <thead>
              <tr className="text-[10.5px] uppercase tracking-[0.08em]" style={{ color: C.muted, background: "#eef2ef" }}>
                <th className="px-[16px] py-[10px] font-semibold">{tab === "closed" ? "Outcome" : "Due"}</th>
                <th className="px-[12px] py-[10px] font-semibold">Member</th>
                <th className="px-[12px] py-[10px] font-semibold">Charge</th>
                <th className="px-[12px] py-[10px] font-semibold">Reason</th>
                <th className="px-[12px] py-[10px] font-semibold">Evidence</th>
              </tr>
            </thead>
            <tbody>
              {!list && !listErr && <tr><td colSpan={5} className="px-[16px] py-[18px]" style={{ color: C.muted }}>Reading Stripe…</td></tr>}
              {list && rows.length === 0 && <tr><td colSpan={5} className="px-[16px] py-[18px]" style={{ color: C.muted }}>Nothing here.</td></tr>}
              {rows.map((r) => {
                const on = r.id === selected;
                const d = dueText(r);
                const seen = details[r.id];
                const v = seen ? verdictOf(seen.row, seen.evidence, seen.matchFee) : null;
                const adv = v && r.bucket === "needs_response" ? adviceOf(r, v) : null;
                return (
                  <tr key={r.id} onClick={() => setSelected(r.id)} className="cursor-pointer border-t" style={{ borderColor: C.line, background: on ? "#eef8f1" : undefined, boxShadow: on ? "inset 3px 0 0 #35c77f" : undefined }}>
                    <td className="px-[16px] py-[10px]"><div className="font-semibold" style={{ color: d.color }}>{d.main}</div><div className="text-[12px]" style={{ color: C.muted }}>{d.sub}</div>
                      {r.cameBack && <div className="mt-[2px]"><Pill tone="error">Came back</Pill></div>}
                      {r.stagedAt && <div className="mt-[2px]"><Pill tone="strong">Staged</Pill></div>}
                      {r.bucket !== "closed" && (r.submissionMethod === "smart_disputes" || r.submissionMethod === "prefer_smart_disputes") && <div className="mt-[2px]"><Pill tone="muted">Stripe auto-submits</Pill></div>}
                    </td>
                    <td className="px-[12px] py-[10px]">
                      <ListWho r={r} />
                      {!r.member && <a onClick={(e) => e.stopPropagation()} href={stripePaymentUrl(r)} target="_blank" rel="noreferrer" className="text-[12px] underline" style={{ color: C.muted }}>Open in Stripe ↗</a>}
                    </td>
                    <td className="px-[12px] py-[10px]"><div className="tabular-nums">{money(r.amountCents)}</div><div className="text-[12px]" style={{ color: C.muted }}>{r.chargedAt ? `charged ${centralDay(r.chargedAt)}` : ""}</div></td>
                    <td className="px-[12px] py-[10px]">{reasonLabel(r.reason)}</td>
                    <td className="px-[12px] py-[10px]">{v ? <><Pill tone={v.tone}>{v.label}</Pill>{adv && adv.action !== "consider" && <div className="mt-[2px] text-[11.5px] font-semibold" style={{ color: adv.action === "fight" ? C.green : C.red }}>{adv.label}</div>}</> : <span className="text-[12px]" style={{ color: C.muted }}>Open to check</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <aside className="w-full rounded-[14px] border bg-white lg:sticky lg:top-[16px] lg:w-[460px] lg:flex-none" style={{ borderColor: C.line }}>
        {!selRow ? (
          <div className="p-[20px] text-[13.5px]" style={{ color: C.muted }}>{list ? "Pick a dispute." : "…"}</div>
        ) : (
          <DetailPanel row={selRow} detail={detail} loading={loadingDetail && !detail} err={detail ? null : detailErr} onCopy={copy} copyState={copyState}
            onReload={() => { if (selected) { setDetails((d) => { const n = { ...d }; delete n[selected]; return n; }); setReloadKey((k) => k + 1); } }} />
        )}
      </aside>
    </div>
  );
}

function ClaimBox({ disputeId, claim, onSaved }: { disputeId: string; claim: { date: string; channel: string; note: string | null; setBy: string | null; setAt: string | null } | null; onSaved: () => void }) {
  const [edit, setEdit] = useState(false);
  const [date, setDate] = useState(claim?.date ?? "");
  const [channel, setChannel] = useState(claim?.channel ?? "");
  const [note, setNote] = useState(claim?.note ?? "");
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setDate(claim?.date ?? ""); setChannel(claim?.channel ?? ""); setNote(claim?.note ?? ""); setEdit(false); setMsg(null); }, [disputeId, claim?.date, claim?.channel, claim?.note]);
  const save = async () => {
    setBusy(true); setMsg(null);
    const res = await postJson(`/api/admin/disputes/${encodeURIComponent(disputeId)}/claim`, { date, channel, note });
    setBusy(false);
    if (!res.ok) { setMsg(res.j.error ?? "Not saved."); return; }
    if (res.j.logged === false) setMsg("Saved, but NOT recorded in the change log.");
    setEdit(false); onSaved();
  };
  return (
    <div className="mt-[10px] rounded-[10px] border px-[12px] py-[9px] text-[12.5px]" style={{ borderColor: claim ? C.line : "#f0d9a8", background: claim ? undefined : "#fdf8ec" }}>
      <div className="font-semibold">Cardholder says they cancelled on</div>
      {!edit && (claim
        ? <div>{ymdLabel(claim.date)} · {CLAIM_CHANNELS[claim.channel] ?? claim.channel}{claim.note ? ` · ${claim.note}` : ""} <span style={{ color: C.muted }}>({claim.setBy ?? "staff"}{claim.setAt ? `, ${centralDay(claim.setAt)}` : ""})</span> <button className="underline" onClick={() => setEdit(true)}>Change</button></div>
        : <div style={{ color: C.muted }}>Not filled in. Read it off the bank&apos;s claim in Stripe; we keep it because Stripe deletes those documents later. <button className="underline" style={{ color: C.ink }} onClick={() => setEdit(true)}>Fill in</button></div>)}
      {edit && (
        <div className="mt-[6px] flex flex-wrap items-center gap-[6px]">
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="rounded-[6px] border px-[6px] py-[3px]" style={{ borderColor: C.line }} />
          <select value={channel} onChange={(e) => setChannel(e.target.value)} className="rounded-[6px] border px-[4px] py-[4px]" style={{ borderColor: C.line }}>
            <option value="">How?</option>
            {Object.entries(CLAIM_CHANNELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="Note (optional)" className="min-w-[140px] flex-1 rounded-[6px] border px-[6px] py-[3px]" style={{ borderColor: C.line }} />
          <button disabled={busy || !date || !channel} onClick={() => void save()} className="rounded-[8px] px-[10px] py-[4px] font-semibold text-white disabled:opacity-45" style={{ background: C.dark }}>{busy ? "Saving…" : "Save"}</button>
          <button onClick={() => setEdit(false)} className="underline" style={{ color: C.muted }}>Cancel</button>
        </div>
      )}
      {msg && <div className="mt-[4px]" style={{ color: C.red }}>{msg}</div>}
    </div>
  );
}

function DetailPanel({ row, detail, loading, err, onCopy, copyState, onReload }: {
  row: DisputeRow; detail: Detail | undefined; loading: boolean; err: string | null; onCopy: () => void; copyState: string | null; onReload: () => void;
}) {
  const ev = detail?.evidence ?? null;
  const mf = detail?.matchFee ?? null;
  const r = detail?.row ?? row;
  const verdict = detail ? verdictOf(r, ev, mf) : null;
  const notes = detail?.screenNotes;
  const items = useMemo((): CheckItem[] => [
    ...(ev ? (isFraud(r) && r.isMembershipCharge ? fraudChecklist(r, ev) : checklist(ev)) : mf ? matchFeeChecklist(mf) : []),
    ...(notes ?? []).map((n) => ({ key: `screen-${n.kind}`, found: n.found, title: n.kind === "signup" ? "App screen at signup" : "App screen at cancel", detail: n.text })),
  ], [ev, mf, notes, r]);
  const hasPacket = !!(ev || mf);
  const found = items.filter((i) => i.found).length;
  const due = r.dueBy && r.bucket === "needs_response" ? `Due ${centralDay(r.dueBy)}` : STATUS_LABEL[r.status] ?? r.status;
  const vStyle = verdict?.tone === "strong" ? { background: "#e3f4ea", color: C.green }
    : verdict?.tone === "error" || verdict?.tone === "weak" ? { background: "#fdf1f0", color: C.red }
    : { background: "#f1f4f2", color: C.muted };

  return (
    <div>
      <div className="border-b p-[20px]" style={{ borderColor: C.line }}>
        <div className="flex flex-wrap items-center gap-[10px]">
          <h2 className="text-[20px] font-bold" style={{ color: C.dark }}>{r.member ? memberTitle(r.member) : "Not matched to a member"}</h2>
          <Pill tone={r.bucket === "needs_response" ? "error" : "muted"}>{due}</Pill>
          <a href={stripePaymentUrl(r)} target="_blank" rel="noreferrer" className="ml-auto rounded-[9px] border bg-white px-[10px] py-[5px] text-[12.5px] font-semibold" style={{ borderColor: C.line, color: C.ink }}>Open in Stripe ↗</a>
        </div>
        <HeaderWho r={r} />
        <div className="mt-[4px] text-[13px]" style={{ color: C.muted }}>
          {money(r.amountCents)}{r.chargedAt ? ` charged ${centralDay(r.chargedAt)}` : ""} · Reason: {reasonLabel(r.reason).toLowerCase()}
        </div>
        {loading && <div className="mt-[12px] text-[13px]" style={{ color: C.muted }}>Reading the evidence…</div>}
        {err && <div className="mt-[12px] text-[13px]" style={{ color: C.red }}>{err}</div>}
        {verdict && (
          <div className="mt-[12px] rounded-[10px] px-[12px] py-[10px]" style={vStyle}>
            <div className="text-[14px] font-bold">{verdict.title}</div>
            <div className="text-[12.5px]">{verdict.body}</div>
          </div>
        )}
        {verdict && r.bucket === "needs_response" && (() => { const a = adviceOf(r, verdict); return (
          <div className="mt-[8px] rounded-[10px] border px-[12px] py-[8px] text-[12.5px]" style={{ borderColor: C.line }}>
            <span className="font-bold" style={{ color: a.action === "fight" ? C.green : a.action === "accept" ? C.red : C.ink }}>{a.label}</span>
            <span style={{ color: C.muted }}>{a.action === "accept" ? " (accept in Stripe)" : ""} · {a.cost}</span>
          </div>); })()}
        {verdict && r.bucket === "needs_response" && <OverrideBox r={r} computedFight={verdict.tone === "strong"} onSaved={onReload} />}
        {r.cameBack && <div className="mt-[8px] rounded-[10px] px-[12px] py-[8px] text-[12.5px]" style={{ background: "#fdf1f0", color: C.red }}>
          The bank came back after our response{r.submissionCount ? ` (we responded ${r.submissionCount}×)` : ""}. This is not lost: it needs a new response{r.dueBy ? ` by ${centralDay(r.dueBy)}` : ""}. Read the bank&apos;s new claim in Stripe and update the claimed date below.
        </div>}
        {(() => { const n = r.bucket !== "closed" ? submissionNote(r.submissionMethod) : null; return n ? <div className="mt-[8px] text-[12px]" style={{ color: n.tone === "warn" ? C.amber : C.muted }}>{n.text}</div> : null; })()}
        {detail?.alert && r.bucket === "needs_response" && <div className="mt-[6px] text-[11.5px]" style={{ color: C.muted }}>
          3-day email: {detail.alert.rows[0] ? (detail.alert.rows[0].outcome === "sent" ? `sent ${centralDay(detail.alert.rows[0].at)}` : detail.alert.rows[0].outcome === "not_sent_no_provider" ? "due but NOT sent (SENDGRID_API_KEY is not set)" : "failed") : detail.alert.provider ? "not sent yet" : "off until SENDGRID_API_KEY is set"}
        </div>}
        {ev?.backendNote && <div className="mt-[8px] text-[12px]" style={{ color: C.amber }}>{ev.backendNote}</div>}
        {(ev?.account ?? mf?.account) && <AccountBox t={(ev?.account ?? mf?.account)!} userId={r.member?.userId ?? null} />}
        {hasPacket && <ClaimBox disputeId={r.id} claim={ev?.claim ?? mf?.claim ?? null} onSaved={onReload} />}
      </div>

      {hasPacket && (
        <div className="border-b p-[20px]" style={{ borderColor: C.line }}>
          <div className="mb-[10px] text-[10.5px] font-semibold uppercase tracking-[0.08em]" style={{ color: C.muted }}>{mf ? "Match fee evidence" : "Evidence"} <span className="ml-[10px] normal-case tracking-normal">{found} of {items.length} found</span></div>
          <div className="flex flex-col gap-[8px]">
            {items.map((i) => (
              <div key={i.key} className="flex gap-[10px] rounded-[10px] px-[12px] py-[10px]" style={i.found ? { background: "#f3f6f4" } : { border: `1px solid ${C.line}` }}>
                <span className="w-[12px] flex-none font-bold" style={{ color: i.found ? (i.partial ? C.amber : C.green) : C.muted }}>{i.found ? "✓" : "○"}</span>
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold">{i.title}</div>
                  <div className="break-words text-[12.5px]" style={{ color: C.muted }}>{i.detail}</div>
                  {i.key === "terms" && ev?.terms && (ev.terms.ipAddress || ev.terms.userAgent) && (
                    <div className="mt-[2px] break-all text-[11.5px]" style={{ color: C.muted }}>{[ev.terms.ipAddress && `IP ${ev.terms.ipAddress}`, ev.terms.userAgent].filter(Boolean).join(" · ")}</div>
                  )}
                  {i.key === "cancel" && ev?.cancel && (ev.cancel.ipAddress || ev.cancel.userAgent) && (
                    <div className="mt-[2px] break-all text-[11.5px]" style={{ color: C.muted }}>{[ev.cancel.ipAddress && `IP ${ev.cancel.ipAddress}`, ev.cancel.userAgent].filter(Boolean).join(" · ")}</div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {hasPacket && <DisputePacketPanel disputeId={r.id} />}

      <div className="p-[20px]">
        <div className="mb-[6px] text-[10.5px] font-semibold uppercase tracking-[0.08em]" style={{ color: C.muted }}>Respond</div>
        <div className="mb-[12px] text-[12.5px]" style={{ color: C.muted }}>
          {hasPacket ? "Copy evidence puts the text fields on the clipboard. Stage in Stripe (above) fills Stripe for you. Either way you submit in Stripe."
            : "No evidence to copy for this dispute. Respond from Stripe."}
        </div>
        <div className="flex gap-[10px]">
          <button onClick={onCopy} disabled={!hasPacket} title={hasPacket ? undefined : "Copy evidence needs a matched member and charge"}
            className="flex-1 rounded-[9px] border bg-white px-[12px] py-[9px] text-[13.5px] font-semibold disabled:cursor-not-allowed disabled:opacity-45" style={{ borderColor: C.line }}>
            Copy evidence
          </button>
          <a href={stripePaymentUrl(r)} target="_blank" rel="noreferrer" className="flex-1 rounded-[9px] px-[12px] py-[9px] text-center text-[13.5px] font-semibold text-white" style={{ background: C.dark }}>Open in Stripe ↗</a>
        </div>
        {copyState && <div className="mt-[8px] text-[12px]" style={{ color: copyState.startsWith("Copied.") ? C.green : C.red }}>{copyState}</div>}
      </div>
    </div>
  );
}

/** A deleted account: who it was, when it went, and any other account the same person holds (Ryan, 2026-12-16). */
function AccountBox({ t, userId }: { t: AccountTrace; userId: number | null }) {
  const d = t.deleted;
  const line = (label: string, v: (string | null | undefined)[]) => {
    const x = v.filter(Boolean);
    return x.length ? <div><span style={{ color: C.muted }}>{label}: </span>{x.join(" · ")}</div> : null;
  };
  return (
    <div className="mt-[10px] rounded-[10px] border px-[12px] py-[10px] text-[12.5px]" style={{ borderColor: C.line }}>
      <div className="font-bold" style={{ color: C.amber }}>Deleted account{d?.deletedAt ? ` (deleted ${centralDay(d.deletedAt)}, ${new Date(d.deletedAt).getUTCFullYear()})` : " (deletion date not found)"}</div>
      {userId != null && <div style={{ color: C.muted }}>MatchDay player {userId}</div>}
      {line("On the Stripe customer", [d?.stripe?.name, d?.stripe?.email, d?.stripe?.phone])}
      {line("Last known in MatchDay", [d?.last?.name, d?.last?.email, d?.last?.phone])}
      {t.linked.length === 0
        ? <div className="mt-[4px]" style={{ color: C.muted }}>No other account with the same card, email or phone.</div>
        : t.linked.map((l) => (
          <div key={l.userId} className="mt-[6px] rounded-[8px] px-[10px] py-[6px]" style={{ background: "#f3f6f4" }}>
            <div className="font-semibold">{l.via.includes("card") ? "Same card" : `Same ${l.via.join(" and ")}`} used by player {l.userId}{l.name ? ` (${l.name})` : ""}{l.deleted ? ", also deleted" : ""}</div>
            <div style={{ color: C.muted }}>
              {[l.createdAt && `joined ${centralDay(l.createdAt)}, ${new Date(l.createdAt).getUTCFullYear()}`,
                l.bookingsTotal != null && `${l.bookingsTotal} ${l.bookingsTotal === 1 ? "booking" : "bookings"}`,
                l.lastBookedAt && `last booked ${centralDay(l.lastBookedAt)}`,
                l.periodMatches && `${l.periodMatches.length} in the charged period${l.periodMatches.length ? ` (${l.periodMatches.filter((m) => m.checkedIn).length} checked in)` : ""}`,
                `matched by ${l.via.join(", ")}`].filter(Boolean).join(" · ")}
            </div>
          </div>))}
      <div className="mt-[4px] text-[11.5px]" style={{ color: C.muted }}>Card search: {t.cardSearch}.{d?.notes.length ? ` ${d.notes.join(" ")}` : ""}</div>
    </div>
  );
}
