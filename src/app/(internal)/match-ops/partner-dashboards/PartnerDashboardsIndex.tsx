"use client";

// Match Ops → Partner Dashboards. The index IS the dashboard: a switcher strip
// of every partner + the selected partner's full dashboard underneath, no click
// into a detail view. Admin controls sit ABOVE a labelled seam; below the seam
// the preview renders the SAME component the public /partners/<slug> page renders
// (PartnerDashboardV14 / PartnerMonthlyView) from the SAME server derivation
// (buildPartnerDashboardData, via the admin /preview endpoint) — so the panel can
// never show a different page than the partner's real one. "View as … sees it"
// zero-heights ALL Clubhouse chrome (not
// visibility:hidden) by portalling the preview to <body> and hiding every other
// body child — so the "no MatchDay navigation" promise is literally true.
//
// The switcher's owed amount is derived from deriveOwed(derivePeriodRows(...)) —
// the SAME rows the table below renders — so index and detail can't disagree.

import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { partnerDashboardsChanged } from "@/lib/usePartnerDashboardsCount";
import { supabase } from "@/lib/supabase";
import { generateSlug } from "@/lib/partnerSlug";
import type { PartnerStats, PartnerPaymentInfo, PartnerPaymentCadence, PartnerRevenueModel } from "@/lib/partnerStats";
import { deriveOwed, derivePeriodRows, stateLine, headerLine, todayYmd, money, dfull, partitionPayments, isDiverged, type PartnerOwed, type PeriodRow } from "@/lib/partnerDashboardView";
import type { PartnerDashboardData } from "@/lib/partnerDashboardData";
import PartnerDashboardV14 from "@/app/partners/[slug]/PartnerDashboardV14";
import PartnerMonthlyView from "@/app/partners/[slug]/PartnerMonthlyView";
import PartnerRentalView, { type RentalAdmin } from "@/app/partners/[slug]/PartnerRentalView";
import PartnerSimpleView from "@/app/partners/[slug]/PartnerSimpleView";

type AdminPartner = {
  id: string; slug: string; partnerName: string; venue: string; city: string | null;
  launchDate: string | null; cadence: PartnerPaymentCadence; revenueModel: PartnerRevenueModel;
  revenueSharePct: number; enabled: boolean; createdAt: string; stats: PartnerStats; payment: PartnerPaymentInfo;
};

const C = {
  forestDeep: "#072a20", forest: "#0d3b2e", accent: "#35c77f", mint: "#e0f2e7", amount: "#e2502b",
  ink: "#12241d", muted: "#6d7b74", ok: "#12704a", chipBg: "#eef3f0", chipLine: "#e2eae5",
  line: "#e6ebe8", surface: "#ffffff", railB: "#f6f9f7", canvas: "#eef2ef",
};
/* THE FOUR PAYOUT MODELS, named for a person rather than for the enum. Keyed off the union so a
 * fifth model cannot be added without this map noticing. */
const MODEL_LABEL: Record<string, string> = {
  RENTAL_FLOOR_PROFIT_SHARE: "Rental floor + profit share",
  RENTAL_PLUS_PROFIT_SHARE: "Rental + profit share",
  PER_MATCH_MINUS_MANAGER: "Per match − manager",
  REVENUE_SHARE: "Revenue share",
};

const PARTNER_BASE = "matchday-clubhouse.vercel.app/partners/";

export default function PartnerDashboardsIndex() {
  const [partners, setPartners] = useState<AdminPartner[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [viewAs, setViewAs] = useState(false);
  const [busy, setBusy] = useState(false);
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const load = useCallback(async () => {
    const { data: sess } = await supabase.auth.getSession();
    const token = sess.session?.access_token;
    if (!token) { setError("Sign in to view partner dashboards."); return; }
    const res = await fetch("/api/partner-dashboards", { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) { setError(json?.error ?? `HTTP ${res.status}`); return; }
    setPartners(json.partners as AdminPartner[]);
    setError(null);
  }, []);
  useEffect(() => { void load(); }, [load]);

  const today = todayYmd();
  const owedByPartner = useMemo<Record<string, PartnerOwed>>(() => {
    const m: Record<string, PartnerOwed> = {};
    for (const p of partners ?? []) m[p.slug] = deriveOwed(derivePeriodRows(p.payment, today));
    return m;
  }, [partners, today]);

  // The preview renders the SAME component + data path as the public page
  // (buildPartnerDashboardData via /preview), so "view as the partner" is exactly
  // what the partner sees — never a similar-looking older component.
  const selectedSlug = (partners?.find((p) => p.slug === sel) ?? partners?.[0])?.slug ?? null;
  const [previewData, setPreviewData] = useState<PartnerDashboardData | null>(null);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  useEffect(() => {
    if (!selectedSlug) return;
    let alive = true;
    setPreviewData(null); setPreviewErr(null);
    (async () => {
      const { data: sess } = await supabase.auth.getSession();
      const token = sess.session?.access_token;
      if (!token) { setPreviewErr("Sign in to preview."); return; }
      const res = await fetch(`/api/partner-dashboards/preview?slug=${encodeURIComponent(selectedSlug)}`, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
      if (!alive) return;
      if (!res.ok) { setPreviewErr(`Preview failed: HTTP ${res.status}`); return; }
      setPreviewData((await res.json()) as PartnerDashboardData);
    })();
    return () => { alive = false; };
  }, [selectedSlug, partners]); // refetch on partner switch AND after any settle/refresh (partners ref changes)

  // View-as: hide every OTHER <body> child so only the portalled preview has
  // height. Enumerated by walking the DOM, not a hardcoded id list — the nav bar
  // that survived the mockup's first pass was exactly the one nobody listed.
  useEffect(() => {
    if (!viewAs) return;
    const kids = Array.from(document.body.children) as HTMLElement[];
    const prev = kids.map((el) => el.style.display);
    kids.forEach((el) => { if (!el.hasAttribute("data-partner-preview")) el.style.display = "none"; });
    return () => { kids.forEach((el, i) => { el.style.display = prev[i]; }); };
  }, [viewAs]);

  if (error) return <div className="m-4 rounded-xl border p-4 text-sm" style={{ borderColor: "#f0bda9", background: "#fdeae4", color: "#a8391a" }}>{error}</div>;
  if (!partners) return <div className="p-8 text-sm" style={{ color: C.muted }}>Loading partner dashboards…</div>;
  if (partners.length === 0) return <div className="p-8 text-sm" style={{ color: C.muted }}>No partner dashboards yet.</div>;

  const selected = partners.find((p) => p.slug === sel) ?? partners[0];

  const refresh = async () => { setBusy(true); await load(); setBusy(false); partnerDashboardsChanged(); };
  const doUpdate = async (id: string, patch: Record<string, unknown>) => {
    setBusy(true);
    const { error: e } = await supabase.from("partner_dashboards").update(patch).eq("id", id);
    if (e) { alert(`Update failed: ${e.message}`); setBusy(false); return; }
    await load(); setBusy(false); partnerDashboardsChanged();
  };
  const doDelete = async (p: AdminPartner) => {
    if (!confirm(`Delete ${p.partnerName}? Their link will 404 immediately.`)) return;
    setBusy(true);
    const { error: e } = await supabase.from("partner_dashboards").delete().eq("id", p.id);
    if (e) { alert(`Delete failed: ${e.message}`); setBusy(false); return; }
    setSel(null); await load(); setBusy(false); partnerDashboardsChanged();
  };
  const addPartner = async () => {
    const name = prompt("Partner name?"); if (!name?.trim()) return;
    const venueIdStr = prompt("Venue id (fin_venues.id)?"); const venueId = Number(venueIdStr);
    if (!Number.isFinite(venueId)) { alert("Invalid venue id"); return; }
    setBusy(true);
    const { error: e } = await supabase.from("partner_dashboards").insert({ slug: generateSlug(name.trim()), venue_id: venueId, partner_name: name.trim(), enabled: true, payment_cadence: "monthly" });
    if (e) { alert(`Add failed: ${e.message}`); setBusy(false); return; }
    await load(); setBusy(false); partnerDashboardsChanged();
  };
  // Mark ONE period paid / undo. The API snapshots the amount server-side; we just
  // send which period and which direction, then reload so the seam view + switcher
  // owed total update from the same recompute.
  const doMarkPaid = async (partnerId: string, weekStartDate: string, action: "paid" | "unpaid", paidAmount?: number | null) => {
    setBusy(true);
    const { data: sess } = await supabase.auth.getSession();
    const token = sess.session?.access_token;
    if (!token) { alert("Session expired — sign in again."); setBusy(false); return; }
    const res = await fetch("/api/partner-dashboards", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      /* WHAT ACTUALLY MOVED, when the operator overtyped it. Undefined on an ordinary month, and
       * the server stores null then — so the column keeps meaning "this one was different". */
      body: JSON.stringify({ partnerId, weekStartDate, action, paidAmount: paidAmount ?? undefined }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) { alert(`Failed: ${json?.error ?? `HTTP ${res.status}`}`); setBusy(false); return; }
    await load(); setBusy(false); partnerDashboardsChanged();
  };

  /* THE CANCELLATION DECISION — one POST, never retried, logged with the operator's name. It
   * decides whether a real venue is paid a $160 rental on a date nobody played, so it goes to the
   * server and comes back through a reload rather than being held in this component. */
  const doCancellation = async (partnerId: string, matchApiId: number, rentalCharged: boolean | null, reason: string) => {
    setBusy(true);
    const { data: sess } = await supabase.auth.getSession();
    const token = sess.session?.access_token;
    if (!token) { alert("Session expired — sign in again."); setBusy(false); return; }
    const res = await fetch("/api/partner-dashboards/cancellation-override", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ partnerId, matchApiId, rentalCharged, reason }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) { alert(`Failed: ${json?.error ?? `HTTP ${res.status}`}`); setBusy(false); return; }
    await load(); setBusy(false); partnerDashboardsChanged();
  };

  const preview = (
    <div data-partner-preview data-testid="viewas-root" style={{ position: "fixed", inset: 0, overflowY: "auto", background: C.canvas, zIndex: 9999 }}>
      <div data-testid="preview-bar" style={{ background: C.mint, borderBottom: "1px solid #bfe0cd", padding: "10px 16px", display: "flex", alignItems: "center", gap: 11, fontSize: 12.5, fontWeight: 700, color: C.forestDeep }}>
        <span>This is {selected.partnerName}&rsquo;s page as they see it — no admin panel, no other partner, no MatchDay navigation. Their link opens straight to this.</span>
        <span style={{ marginLeft: "auto" }} />
        <button type="button" onClick={() => setViewAs(false)} style={btnDark}>Back to admin view</button>
      </div>
      <div style={{ maxWidth: 1220, margin: "0 auto", padding: "18px 22px 40px" }}>
        <PreviewDashboard data={previewData} err={previewErr} admin={selected ? { partnerId: selected.id, busy, onMark: doMarkPaid, onCancellation: doCancellation } : undefined} />
      </div>
    </div>
  );

  return (
    <div className="min-w-0" style={{ color: C.ink }} data-testid="partner-page">
      <style>{`.pd-tiles{grid-template-columns:repeat(5,1fr)}@media(max-width:1420px){.pd-tiles{grid-template-columns:repeat(3,1fr)}}`}</style>

      {/* page header */}
      <div className="mb-3 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="m-0 text-[27px] font-[900] tracking-[-0.4px]" style={{ color: C.forestDeep }}>Partner Dashboards</h1>
          <p className="mt-1.5 max-w-[760px] text-[13px] font-semibold" style={{ color: C.muted }} data-testid="header-line">
            {plural(partners.length, "venue partner")} {partners.length === 1 ? "has" : "have"} a live dashboard. {headerLine(Object.values(owedByPartner), partners.length)}
          </p>
        </div>
        <button type="button" onClick={addPartner} disabled={busy} style={btnAddLight}>+ Add partner</button>
      </div>

      {/* ── admin layer (stripped from the partner's page) ── */}
      <div className="mb-3.5 rounded-[13px] p-[13px_14px_12px]" data-testid="admin-panel" style={{ background: C.forestDeep, color: "#dceade" }}>
        <div className="mb-2.5 flex items-center gap-2.5">
          <span className="rounded-[5px] px-2 py-[3px] text-[9.5px] font-[900] tracking-[1.1px]" style={{ background: C.accent, color: "#04281d" }}>ADMIN</span>
          <span className="text-[11.5px] font-bold" style={{ color: "#9fbfae" }}>Everything in this panel is stripped out of the partner&rsquo;s page. They see only what is below the line.</span>
          <span className="ml-auto" />
          <button type="button" onClick={() => setViewAs(true)} style={btnQuiet}>View as {selected.partnerName} sees it</button>
        </div>

        {/* switcher */}
        <div className="grid grid-cols-1 gap-2.5 min-[1180px]:grid-cols-3">
          {partners.map((p) => {
            const o = owedByPartner[p.slug];
            const on = p.slug === selected.slug;
            return (
              <button key={p.slug} type="button" data-testid="switcher-card" data-slug={p.slug} onClick={() => setSel(p.slug)}
                className="min-h-[74px] rounded-[10px] border p-[9px_11px_10px] text-left"
                style={on ? { background: C.surface, borderColor: C.surface, color: C.ink } : { background: "rgba(255,255,255,.055)", borderColor: "rgba(255,255,255,.14)", color: "#eaf5ec" }}>
                <div className="flex items-center gap-[7px] text-[14px] font-[800]">
                  <span className="h-[7px] w-[7px] flex-none rounded-full" style={{ background: p.enabled ? C.accent : "#7f8f88" }} />
                  {p.partnerName}
                </div>
                <div className="mt-0.5 text-[11.5px] font-semibold" style={{ color: on ? "#566a60" : "#9fbfae" }}>{p.city ? `${p.city} · ` : ""}{p.venue} · paid {p.cadence}</div>
                {/* selected + owed uses a DARKER red than C.amount on the white chip: #e2502b was
                    3.87:1 on white (below 4.5) at this 11.5px/800 size — #bf3d1c is 5.4:1. */}
                <div data-testid="switcher-state" className="mt-[7px] text-[11.5px] font-[800]" style={{ color: o.owed > 0 ? (on ? "#bf3d1c" : "#ffc79a") : (on ? C.ok : "#8fd9b4") }}>{stateLine(o)}</div>
              </button>
            );
          })}
        </div>

        {/* controls for the selected partner */}
        <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t pt-2.5" style={{ borderTopColor: "rgba(255,255,255,.13)" }}>
          <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap rounded-[8px] border px-2.5 py-1.5 font-mono text-[12px]" style={{ background: "rgba(0,0,0,.28)", borderColor: "rgba(255,255,255,.14)", color: "#bfe0cd" }} data-testid="partner-url">{PARTNER_BASE}{selected.slug}</span>
          <button type="button" style={btnQuiet} onClick={() => navigator.clipboard?.writeText(`https://${PARTNER_BASE}${selected.slug}`)}>Copy link</button>
          <a href={`/partners/${selected.slug}`} target="_blank" rel="noreferrer" style={{ ...btnQuiet, display: "inline-flex", alignItems: "center", textDecoration: "none" }}>Open ↗</a>
          <select value={selected.cadence} disabled={busy} onChange={(e) => doUpdate(selected.id, { payment_cadence: e.target.value })} style={{ ...btnQuiet, cursor: "pointer" }} aria-label="Payment cadence">
            <option value="weekly">Cadence: weekly</option>
            <option value="monthly">Cadence: monthly</option>
          </select>
          <button type="button" style={btnWarn} disabled={busy} onClick={() => { if (confirm("Regenerate the link? The old link 404s immediately.")) doUpdate(selected.id, { slug: generateSlug(selected.partnerName) }); }}>Regenerate link</button>
          <button type="button" style={btnWarn} disabled={busy} onClick={() => doUpdate(selected.id, { enabled: !selected.enabled })}>{selected.enabled ? "Disable" : "Enable"}</button>
          <button type="button" style={btnWarn} disabled={busy} onClick={() => doDelete(selected)}>Delete</button>
        </div>
        {/* payments — on WHITE (the rows are unreadable on the dark panel). What
            needs action is visible; everything settled folds away, and the fold
            says what is inside it. Admin-only; never on the partner's page.
            key=slug so the fold resets when you switch partners. */}
        <PaymentsCard key={selected.slug} partner={selected} today={today} busy={busy} onMark={doMarkPaid} />
      </div>

      {/* seam */}
      <div className="mb-3 flex items-center gap-3" data-testid="seam">
        <div className="text-[10.5px] font-[800] tracking-[1.1px]" style={{ color: C.muted }}>BELOW THIS LINE IS EXACTLY WHAT {selected.partnerName.toUpperCase()} SEES AT THEIR LINK</div>
        {/* WHICH FORMULA PRODUCED THE FIGURES BELOW. It used to sit on the partner's own page,
            which is the one place it is no use: PopStroke is paid by a contract, not by a model
            name. It is worth having HERE, above the seam, because two rental formulas are live and
            switching between them is one UPDATE with no deploy — after a switch, a figure that
            does not say which formula made it cannot be checked against anything.
            Read from the PREVIEW payload, not from the admin partner row: the admin list carries
            deliberate pre-0123 defaults for payoutModel, so it would confidently name the wrong
            one. This is the model the numbers underneath were actually computed with. */}
        {previewData?.kind === "rental" && (
          <span data-testid="admin-model" data-model={previewData.rental.payoutModel}
            className="rounded-[5px] px-2 py-[3px] text-[9.5px] font-[900] tracking-[1.1px] whitespace-nowrap"
            style={{ background: "rgba(0,0,0,.07)", color: C.muted }}>
            {MODEL_LABEL[previewData.rental.payoutModel] ?? previewData.rental.payoutModel}
          </span>
        )}
        <div className="h-px flex-1" style={{ background: C.line }} />
      </div>

      {/* the identical partner-facing component */}
      <div data-testid="dashboard-below-seam">
        <PreviewDashboard data={previewData} err={previewErr} admin={selected ? { partnerId: selected.id, busy, onMark: doMarkPaid, onCancellation: doCancellation } : undefined} />
      </div>

      {viewAs && mounted && createPortal(preview, document.body)}
    </div>
  );
}

function plural(n: number, one: string, many?: string): string {
  return `${n} ${Math.abs(n) === 1 ? one : many ?? one + "s"}`;
}

const btnDark: React.CSSProperties = { background: C.forest, color: "#fff", border: 0, borderRadius: 8, fontWeight: 700, fontSize: 12.5, padding: "7px 12px", cursor: "pointer", minHeight: 30 };
const btnQuiet: React.CSSProperties = { background: "rgba(255,255,255,.09)", color: "#eaf5ec", border: "1px solid rgba(255,255,255,.19)", borderRadius: 8, fontWeight: 700, fontSize: 12.5, padding: "7px 12px", cursor: "pointer", minHeight: 30 };
const btnWarn: React.CSSProperties = { ...btnQuiet, borderColor: "rgba(240,189,169,.5)", color: "#ffd9cb" };
// "+ Add partner" sits on the light page header. Outline, NOT solid forest — the
// only filled-dark button in the whole view is "Mark paid" (the one thing to do).
const btnAddLight: React.CSSProperties = { background: "#fff", color: C.forest, border: `1px solid ${C.line}`, borderRadius: 8, fontWeight: 700, fontSize: 12.5, padding: "7px 12px", cursor: "pointer", minHeight: 30 };

// ── the payments card ────────────────────────────────────────────────────────
// Three sections on WHITE, inside the dark admin panel: (1) AWAITING PAYMENT —
// every not-yet-paid closed period, amber, with the ONLY filled-dark "Mark paid"
// button (or a quiet "Nothing owed" line); (2) THE LATEST SETTLED PAYMENT — one
// plain row; (3) EVERYTHING OLDER — a fold that STATES its count, its total, and
// how many inside need a look, so it is never a mystery you must open to check.
// A paid period whose figures moved after payment carries a coral pill naming
// both numbers, and if it is hidden the fold bar says how many are flagged.
const PAY = {
  paper: "#ffffff", line: "#E3E8E0", slot: "#F7F9F6", forest: "#003326", muted: "#5C6B62",
  amber: "#FFF6D6", amberEdge: "#F0DC9B", amberInk: "#7A5200",
  coral: "#FDE9E5", coralEdge: "#F3C4BB", coralInk: "#A83120",
  mintInk: "#046B45", mintEdge: "#A8E7C9",
};

function PaymentsCard({ partner, today, busy, onMark }: {
  partner: AdminPartner; today: string; busy: boolean;
  onMark: (partnerId: string, weekStartDate: string, action: "paid" | "unpaid") => void;
}) {
  const [open, setOpen] = useState(false);
  const [zeroOpen, setZeroOpen] = useState(false);
  const { awaiting, nothing, settled, latest, older, foldTotal, flaggedInFold } = partitionPayments(derivePeriodRows(partner.payment, today));
  const summary = `${settled.length} settled · ${awaiting.length ? `${awaiting.length} awaiting` : "nothing awaiting"}${nothing.length ? ` · ${nothing.length} at $0` : ""}`;
  /* A CLOSED $0 PERIOD IS SHOWN, NOT DROPPED (Ryan, 2026-10-05) — a missing figure must be visible.
   * The newest three are listed; any more are behind one line, so a weekly partner with a quiet
   * stretch (PAC Global: 9) does not bury the payments that matter. */
  const ZERO_SHOWN = 3;
  const zeroRows = zeroOpen ? nothing : nothing.slice(0, ZERO_SHOWN);

  const rowBase: React.CSSProperties = { display: "flex", alignItems: "center", gap: 13, padding: "12px 17px", borderTop: `1px solid #EDF1EC` };
  const rp: React.CSSProperties = { fontSize: 13, fontWeight: 900, minWidth: 132 };
  const ra: React.CSSProperties = { fontSize: 13, fontWeight: 900, fontVariantNumeric: "tabular-nums", minWidth: 62 };
  const pill: React.CSSProperties = { fontSize: 9, fontWeight: 900, letterSpacing: ".7px", textTransform: "uppercase", borderRadius: 99, padding: "3px 8px", whiteSpace: "nowrap" };
  const btn: React.CSSProperties = { fontSize: 11.5, fontWeight: 900, borderRadius: 8, padding: "7px 13px", cursor: "pointer", border: `1px solid ${PAY.line}`, background: "#fff", color: PAY.muted };
  const btnGo: React.CSSProperties = { ...btn, background: PAY.forest, borderColor: PAY.forest, color: "#fff" };
  const coralPill: React.CSSProperties = { ...pill, background: PAY.coral, color: PAY.coralInk, border: `1px solid ${PAY.coralEdge}` };

  const awaitingRow = (r: PeriodRow) => {
    const disputed = r.state === "disputed";
    return (
      <div key={r.pw.weekStartDate} data-testid="pay-awaiting-row" data-week={r.pw.weekStartDate} data-disputed={disputed ? "1" : "0"} style={{ ...rowBase, background: PAY.amber, borderTopColor: PAY.amberEdge }}>
        <span style={{ ...rp, color: PAY.amberInk }}>{r.label}</span>
        <span style={{ ...ra, color: PAY.amberInk }}>{money(r.payment ?? 0)}</span>
        {disputed
          ? <span style={coralPill}>Disputed</span>
          : <span style={{ ...pill, background: "#fff", color: PAY.amberInk, border: `1px solid ${PAY.amberEdge}` }}>Not paid yet</span>}
        <span style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
          {/* A disputed period needs resolving, not a one-click pay — it is
              surfaced (amber + coral pill) but carries no loud primary button, so
              "Mark paid" stays the one thing to do on the page. */}
          {disputed
            ? <span style={{ fontSize: 11, fontWeight: 800, color: PAY.coralInk }}>needs resolving</span>
            : <button type="button" data-testid="mark-paid-btn" style={btnGo} disabled={busy} onClick={() => onMark(partner.id, r.pw.weekStartDate, "paid")}>Mark paid</button>}
        </span>
      </div>
    );
  };

  const settledRow = (r: PeriodRow, testid: string) => {
    const diverged = isDiverged(r);
    return (
      <div key={r.pw.weekStartDate} data-testid={testid} data-week={r.pw.weekStartDate} data-diverged={diverged ? "1" : "0"} style={rowBase}>
        <span style={{ ...rp, color: PAY.forest }}>{r.label}</span>
        <span style={{ ...ra, color: PAY.forest }}>{money(r.payment ?? 0)}</span>
        <span style={{ fontSize: 11.5, fontWeight: 800, color: PAY.muted }}>{r.paidOn ? `paid ${dfull(r.paidOn)}` : "settled"}</span>
        <span style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
          {/* A pre-system opening settlement predates the payment system; the API
              rejects marking/unmarking it, so it carries a label, not a dead button. */}
          {r.state === "presystem"
            ? <span style={{ fontSize: 11, fontWeight: 800, color: PAY.muted }}>opening settlement</span>
            : <button type="button" style={btn} disabled={busy} onClick={() => onMark(partner.id, r.pw.weekStartDate, "unpaid")}>Undo</button>}
        </span>
      </div>
    );
  };

  const foldBar = (isOpen: boolean) => (
    <button type="button" data-testid="pay-fold" data-open={isOpen ? "1" : "0"} data-count={older.length} data-total={foldTotal} data-flagged={flaggedInFold}
      onClick={() => setOpen(!isOpen)}
      style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", textAlign: "left", background: PAY.slot, border: 0, borderTop: `1px solid ${PAY.line}`, padding: "12px 17px", cursor: "pointer" }}>
      <span aria-hidden style={{ color: PAY.mintInk, fontSize: 10, fontWeight: 900 }}>{isOpen ? "▼" : "▶"}</span>
      <span data-testid="pay-fold-count" style={{ fontSize: 11.5, fontWeight: 850, color: PAY.muted }}>{older.length} earlier payments{isOpen ? "" : " hidden"}</span>
      <span data-testid="pay-fold-total" style={{ fontSize: 11.5, fontWeight: 850, color: PAY.mintInk }}>{money(foldTotal)}</span>
      {!isOpen && flaggedInFold > 0 && <span data-testid="pay-fold-flagged" style={coralPill}>{flaggedInFold} need a look</span>}
      <span style={{ marginLeft: "auto", fontSize: 11, fontWeight: 900, color: PAY.mintInk, background: "#fff", border: `1px solid ${PAY.mintEdge}`, borderRadius: 99, padding: "4px 12px" }}>{isOpen ? "Hide" : "Show"}</span>
    </button>
  );

  return (
    <div data-testid="payments-card" style={{ background: PAY.paper, borderRadius: 14, marginTop: 14, overflow: "hidden" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 11, padding: "13px 17px", borderBottom: `1px solid ${PAY.line}` }}>
        <b style={{ fontSize: 9.5, fontWeight: 900, letterSpacing: "1px", textTransform: "uppercase", color: PAY.muted }}>Payments</b>
        <span data-testid="pay-summary" style={{ marginLeft: "auto", fontSize: 11.5, fontWeight: 800, color: PAY.muted }}>{summary}</span>
      </div>

      {/* 1 · AWAITING PAYMENT */}
      {awaiting.length
        ? awaiting.map(awaitingRow)
        : <div data-testid="pay-none" style={{ padding: "15px 17px", fontSize: 12, color: PAY.muted }}><b style={{ color: PAY.mintInk, fontWeight: 900 }}>Nothing owed.</b> Every closed period has been settled.</div>}

      {/* 1b · CLOSED PERIODS THAT CAME TO $0 */}
      {zeroRows.map((r) => (
        <div key={r.pw.weekStartDate} data-testid="pay-zero-row" data-week={r.pw.weekStartDate} style={rowBase}>
          <span style={{ ...rp, color: PAY.muted }}>{r.label}</span>
          <span style={{ ...ra, color: PAY.muted }}>$0</span>
          <span style={{ fontSize: 11.5, fontWeight: 800, color: PAY.muted }}>nothing owed</span>
        </div>
      ))}
      {nothing.length > ZERO_SHOWN && (
        <button type="button" data-testid="pay-zero-fold" onClick={() => setZeroOpen((v) => !v)}
          style={{ display: "block", width: "100%", textAlign: "left", background: "transparent", border: 0, borderTop: "1px solid #EDF1EC", padding: "9px 17px", fontSize: 11.5, fontWeight: 850, color: PAY.muted, cursor: "pointer" }}>
          {zeroOpen ? "Show fewer $0 periods" : `${nothing.length - ZERO_SHOWN} more $0 period${nothing.length - ZERO_SHOWN === 1 ? "" : "s"}`}
        </button>
      )}

      {/* 2 · THE LATEST SETTLED PAYMENT */}
      {latest && settledRow(latest, "pay-latest-row")}

      {/* 3 · EVERYTHING OLDER — folded, count + total + flag stated on the bar */}
      {older.length > 0 && (open ? <>{older.map((r) => settledRow(r, "pay-older-row"))}{foldBar(true)}</> : foldBar(false))}

      <div style={{ padding: "13px 17px", borderTop: `1px solid ${PAY.line}`, background: PAY.slot, fontSize: 11, color: PAY.muted, lineHeight: 1.6 }}>
        Anyone holding the link can open this page — it is the only key, there is no login on it, and it shows this venue and no other. Disabling returns 404 immediately and regenerating does the same to the old link, so both break whatever the partner has bookmarked. The link has been live since {new Date(partner.createdAt).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}.
      </div>
    </div>
  );
}

// Renders the EXACT public component from the /preview data path. No fallback to a
// different component: the preview is the partner's page or it is a loading/error state.
function PreviewDashboard({ data, err, admin }: { data: PartnerDashboardData | null; err: string | null; admin?: RentalAdmin }) {
  if (err) return <div style={{ padding: 24, fontSize: 13, color: "#a8391a" }}>{err}</div>;
  if (!data) return <div style={{ padding: 24, fontSize: 13, color: "#6d7b74" }}>Loading the partner’s page…</div>;
  // The preview renders the SAME component the partner gets, including the rental model — the
  // whole point of this path is that admin and partner cannot see different pages.
  //
  // ONE DIFFERENCE, AND IT IS PASSED IN: `admin`. The public route omits it, so Mark paid / Undo
  // are absent from the partner's markup rather than hidden in it.
  if (data.kind === "rental") return <PartnerRentalView {...data.rental} admin={admin} />;
  if (data.kind === "simple") return <PartnerSimpleView {...data.simple} />;
  return data.kind === "monthly" ? <PartnerMonthlyView {...data.monthly} /> : <PartnerDashboardV14 {...data.weekly} />;
}
