"use client";

/* WARSAW ON THE MEMBERS PAGE. Figma 9TgSk4sYqq4nNoTH73wRRs, page "Clubhouse · Members": 23838:44 (from the US page),
 * 23839:403 (the Warsaw account: no city buttons) and dialogs 23838:365, :379, :393, :406.
 *
 * Drawn with the US page's own parts (MembersView). The rules are in lib/warsawMembers; the reads and writes are
 * /api/membership/warsaw, which reads the MatchDay backend and never Stripe. Strikes come from the player read and
 * the strikes route, as for any member. */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useAuth, canManagePlayers } from "@/lib/useAuth";
import { FULL_EDITOR_ENV as ENV } from "@/lib/matchEnv";
import { envBadge } from "@/lib/matchEnvBadge";
import { commentRefusal, COMMENT_MAX, SEARCH_MIN, type Sort } from "@/lib/membersPageModel";
import { NO_WARSAW_EDIT } from "@/lib/warsawMembersAccess";
import {
  day, dayNear, endCopy, endResult, fineRefusalW, grosze, isPastW, isWaiting, priceRefusalW, shortId, typed, W_TABS, zl,
  type WarsawView, type WResult, type WTab,
} from "@/lib/warsawMembers";
import {
  authFetch, ChipView, CSS, END_REASONS, Fact, MembersTable, Modal, nextSort, ResultDialog, sortQs, StrikesSection, type Profile, type ViewRow,
} from "./MembersView";

type Settings = { planCents: number | null; off: boolean; fineCents: number | null; noFine: boolean; errors: string[] };
type Page = { page: number; pages: number; total: number; rows: WarsawView[] };
type ListRes = Page & { tab: WTab; counts: Record<WTab, number>; split: { card: number; blik: number }; sort: Sort; readAt: string; canEdit: boolean; settings: Settings };
type SearchRes = Page & { q: string; summary: string; sort: Sort | null };
type Dialog = "plan" | "fine";
const API = `/api/membership/warsaw?env=${ENV}`;

/** One change. Anything that is not a clear answer is reported as unknown, never as done. */
async function act(body: Record<string, unknown>, failed: string): Promise<WResult> {
  try {
    const r = await authFetch("/api/membership/warsaw/actions", { method: "POST", body: JSON.stringify({ env: ENV, ...body }) });
    const j = await r.json();
    if (r.ok) return j as WResult;
    return { title: j.ambiguous ? "Not known if it landed" : failed, allGood: false, facts: [{ who: "MatchDay", state: j.ambiguous ? "unknown" : "bad", text: j.error ?? `HTTP ${r.status}` }], ...(r.status < 500 && !j.ambiguous ? { note: "Nothing was changed." } : {}) };
  } catch {
    return { title: "Not known if it landed", allGood: false, facts: [{ who: "MatchDay", state: "unknown", text: "No answer came back. Reload and check before trying again." }] };
  }
}

export default function WarsawMembers({ cityButtons = null, onCount }: { cityButtons?: ReactNode; onCount?: (n: number) => void }) {
  const { appUser } = useAuth();
  const badge = envBadge(ENV);
  const [tab, setTab] = useState<WTab>("current");
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState<Sort | null>(null);
  const [list, setList] = useState<ListRes | null>(null);
  const [live, setLive] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState("");
  const [qPage, setQPage] = useState(1);
  const [qSort, setQSort] = useState<Sort | null>(null);
  const [found, setFound] = useState<SearchRes | null>(null);
  const [sel, setSel] = useState<WarsawView | null>(null);
  const [dlg, setDlg] = useState<Dialog | null>(null);
  const [result, setResult] = useState<WResult | null>(null);
  const reqRef = useRef(0), searchRef = useRef(0);
  const text = q.trim(), searching = text.length >= SEARCH_MIN;

  const load = useCallback(async (fresh = false) => {
    const my = ++reqRef.current;
    setLoading(true); setErr(null);
    try {
      const r = await authFetch(`${API}&tab=${tab}&page=${page}${sortQs(sort)}${fresh ? "&fresh=1" : ""}`);
      const j = await r.json();
      if (my !== reqRef.current) return;
      if (!r.ok) setErr(j.error ?? `HTTP ${r.status}`);
      else if (!j.live) setLive(false);
      else { setLive(true); setList(j as ListRes); onCount?.((j as ListRes).counts.current); }
    } catch (e) { if (my === reqRef.current) setErr(e instanceof Error ? e.message : String(e)); }
    finally { if (my === reqRef.current) setLoading(false); }
  }, [tab, page, sort, onCount]);
  useEffect(() => { void load(); }, [load]);

  const runSearch = useCallback(async () => {
    const my = ++searchRef.current;
    const r = await authFetch(`${API}&q=${encodeURIComponent(text)}&page=${qPage}${sortQs(qSort)}`);
    const j = await r.json().catch(() => ({}));
    if (my !== searchRef.current) return;
    if (r.ok) setFound(j as SearchRes); else setErr(j.error ?? `HTTP ${r.status}`);
  }, [text, qPage, qSort]);
  useEffect(() => {
    if (!searching) { searchRef.current++; setFound(null); return; }
    const h = setTimeout(() => void runSearch(), 250);
    return () => clearTimeout(h);
  }, [searching, runSearch]);
  const fresh = !!found && found.q === text && found.page === qPage;

  const downloadCsv = async () => {
    const r = await authFetch(`${API}&${searching ? `q=${encodeURIComponent(text)}${sortQs(qSort)}` : `tab=${tab}${sortQs(sort)}`}&format=csv`);
    if (!r.ok) { setErr((await r.json().catch(() => ({}))).error ?? `CSV failed (HTTP ${r.status})`); return; }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(await r.blob());
    a.download = `members-${searching ? "search-WAW" : `WAW-${tab}`}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
  // After a change the panel closes: its row is from before it.
  const after = (r: WResult) => { setDlg(null); setSel(null); setResult(r); void load(true).then(() => { if (searching) void runSearch(); }); };

  const s = list?.settings ?? null, canEdit = list?.canEdit === true;
  const edit = (d: Dialog, unset: boolean, label: string) => s && (
    <button className="mbr-link" data-testid={`edit-${d}`} disabled={!canEdit} title={canEdit ? undefined : NO_WARSAW_EDIT} onClick={() => setDlg(d)}>{unset ? label : "Edit"}</button>
  );
  const table = { sel: sel as ViewRow | null, onSel: (r: ViewRow) => setSel(r as WarsawView), leaveOut: "paid" as const };

  return (
    <div className="mbr" data-testid="warsaw-members">
      <style>{CSS}</style>
      <div className="mbr-main">
        <div className="mbr-head">
          <h1>Members</h1>
          {badge && <span className="mbr-env" title="Every read and write on this page goes to this environment">{badge.label}</span>}
          <span className="mbr-sp" />
          <button className="mbr-btn" data-testid="members-csv" onClick={downloadCsv} disabled={!list || loading}>Download CSV</button>
        </div>
        {cityButtons}
        {!live ? <div className="mbr-card"><div className="mbr-empty" data-testid="warsaw-not-live">Warsaw memberships are not in the MatchDay backend yet. This page fills in by itself once they are.</div></div> : <>
          <div className="mbr-settings" data-testid="members-settings">
            <div className="mbr-set">
              <div className="mbr-k">MEMBER PRICE</div>
              <div className="mbr-v">{s?.planCents != null ? `${zl(s.planCents)}/mo` : s?.off ? "Not set" : "—"}
                {(s?.planCents != null || s?.off) && edit("plan", s.off, "Turn on membership")}</div>
              <div className="mbr-sub">{s?.off ? "membership is off, nothing is sold" : "new signups and BLIK months only"}</div>
            </div>
            <div className="mbr-set">
              <div className="mbr-k">STRIKE FINE</div>
              <div className="mbr-v">{s?.fineCents != null ? zl(s.fineCents) : s?.noFine ? "Not set" : "—"}
                {(s?.fineCents != null || s?.noFine) && edit("fine", s.noFine, "Set fine")}</div>
              <div className="mbr-sub">clears strikes and suspension</div>
            </div>
            <span className="mbr-sp" />
            <div className="mbr-set">
              <div className="mbr-k">MEMBERS</div>
              <div className="mbr-v" data-testid="members-paying">{list ? list.counts.current.toLocaleString() : "—"}</div>
              <div className="mbr-sub">{list ? `${list.split.card.toLocaleString()} card · ${list.split.blik.toLocaleString()} BLIK` : ""}</div>
            </div>
            {s?.errors.length ? <div className="mbr-err" role="alert">Could not read {s.errors.join("; ")}</div> : null}
          </div>

          <div className="mbr-tabs">
            {W_TABS.map((t) => (
              <button key={t.tab} className={`mbr-tab${tab === t.tab && !searching ? " on" : ""}`} data-testid={`tab-${t.tab}`}
                onClick={() => { setTab(t.tab); setPage(1); setSort(null); setQ(""); }}>
                {t.label}<span>{list ? list.counts[t.tab].toLocaleString() : "…"}</span>
              </button>
            ))}
            <span className="mbr-sp" />
            <input className="mbr-search" data-testid="members-search" value={q} onChange={(e) => { setQ(e.target.value); setQPage(1); }}
              placeholder="Search Warsaw: name, email or phone" aria-label="Search members in Warsaw" />
          </div>
          {err && <div className="mbr-err" role="alert">{err}</div>}

          {searching ? (
            <div className="mbr-card" data-testid="search-results">
              <div className="mbr-qline" data-testid="search-summary">{fresh ? found!.summary : "Searching…"}</div>
              {fresh && found!.rows.length === 0 && <div className="mbr-empty">No Warsaw member matches “{text}”.</div>}
              {fresh && found!.rows.length > 0 && <MembersTable {...table} rows={found!.rows} sort={found!.sort} rowTestId="search-hit"
                onSort={(k) => { setQSort(nextSort(found!.sort, k)); setQPage(1); }} page={found!.page} pages={found!.pages} total={found!.total} onPage={setQPage} />}
              <div className="mbr-note">Search covers every Warsaw member, past ones too.</div>
            </div>
          ) : (
            <div className="mbr-card" data-testid="members-table">
              {!list && !err && <div className="mbr-empty">Loading Warsaw&apos;s members…</div>}
              {list && list.rows.length === 0 && <div className="mbr-empty" data-testid="members-empty">No members on this tab in Warsaw.</div>}
              {list && list.rows.length > 0 && <MembersTable {...table} rows={list.rows} sort={list.sort} rowTestId="member-row" cancelCols={list.tab === "past"}
                onSort={(k) => { setSort(nextSort(list.sort, k)); setPage(1); }} page={list.page} pages={list.pages} total={list.total} onPage={setPage} />}
            </div>
          )}
          <p className="mbr-fine">
            {list ? `Read live from MatchDay${ENV === "staging" ? "'s staging" : ""} at ${new Date(list.readAt).toLocaleTimeString("en-US", { timeZone: "Europe/Warsaw", hour: "numeric", minute: "2-digit" })} Warsaw time. ` : ""}
            Warsaw is billed on the Polish Stripe account and is not in any US total. What a card member has paid since they started is not shown, because MatchDay does not send it yet.
          </p>
        </>}
      </div>
      {sel && <WarsawPanel key={sel.membershipId} row={sel} canEdit={canEdit} canManage={canManagePlayers(appUser)} onClose={() => setSel(null)} onResult={after} />}
      {dlg === "plan" && s && <PriceDialog settings={s} onClose={() => setDlg(null)} onResult={after} />}
      {dlg === "fine" && s && <FineDialog current={s.fineCents} onClose={() => setDlg(null)} onResult={after} />}
      {result && <ResultDialog r={result} onClose={() => setResult(null)} />}
    </div>
  );
}

/* ═══ THE PANEL ═════════════════════════════════════════════════════════════════════════════════ */
type Extras = { onRecord: boolean; stripeId: string | null; months: { label: string; paid: string } | null; comment: { by: string | null; at: string | null } };
function WarsawPanel({ row, canEdit, canManage, onClose, onResult }: { row: WarsawView; canEdit: boolean; canManage: boolean; onClose: () => void; onResult: (r: WResult) => void }) {
  const [extras, setExtras] = useState<Extras | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [errs, setErrs] = useState<string[]>([]);
  const [dlg, setDlg] = useState<null | "price" | "end">(null);
  const [comment, setComment] = useState(row.comment ?? "");
  const [saving, setSaving] = useState(false);
  const [now] = useState(() => Date.now());
  useEffect(() => {
    let on = true;
    const read = async <T,>(path: string, what: string, set: (v: T) => void) => {
      try {
        const r = await authFetch(path), j = await r.json();
        if (!on) return;
        if (r.ok) set(j as T); else setErrs((e) => [...e, `${what}: ${j.error ?? `HTTP ${r.status}`}`]);
      } catch { if (on) setErrs((e) => [...e, `${what}: no answer`]); }
    };
    void read<Extras>(`/api/membership/warsaw/${row.membershipId}?env=${ENV}`, "Membership", setExtras);
    void read<{ profile?: Profile } & Profile>(`/api/lookup/${ENV}?id=${row.userId}`, "Strikes", (p) => setProfile((p.profile ?? p) as Profile));
    return () => { on = false; };
  }, [row.membershipId, row.userId]);

  const d = (iso: string | null) => dayNear(iso, row.timeZone, now);
  const past = isPastW(row), price = row.listPrice ?? "—";
  const blocked = !canEdit ? NO_WARSAW_EDIT : !extras ? "Reading the membership…" : !extras.onRecord ? "MatchDay does not list this membership as one that can be changed." : null;
  const why = commentRefusal(comment, row.comment);
  const ids = { membershipId: row.membershipId, playerId: row.userId, playerName: row.name };
  const saveComment = async () => { setSaving(true); const r = await act({ action: "comment", ...ids, comment }, "Comment not saved"); setSaving(false); onResult(r); };

  return (
    <aside className="mbr-panel" data-testid="member-panel">
      <div className="mbr-ps">
        <div className="mbr-ph"><h2>{row.name}</h2><span className="mbr-sp" /><button className="mbr-x" onClick={onClose} aria-label="Close">✕</button></div>
        <div className="mbr-sub2">{[row.email, row.phone].filter(Boolean).join(" · ")}</div>
        <div className="mbr-chips">
          {row.tag && <span className="mbr-chip staff">{row.tag}</span>}
          {row.blik && <span className="mbr-chip warn">BLIK month</span>}
          {row.chip && <ChipView c={row.chip} />}
          {row.slug && <span className="mbr-chip muted">{row.slug}</span>}
          <span className="mbr-chip city">{row.cityName}</span>
          <a className="mbr-link" href={`/match-ops/player-lookup?id=${row.userId}`}>Open in Player Lookup →</a>
        </div>
      </div>

      <div className="mbr-ps">
        <div className="mbr-k">MEMBERSHIP</div>
        {errs.length > 0 && <div className="mbr-err" role="alert">{errs.join("; ")}</div>}
        {isWaiting(row) && <div className="mbr-call bad" data-testid="waiting-callout"><b>Waiting on the bank</b>
          <span>The player has to confirm this month&apos;s payment with their bank{row.waitingUntil ? ` by ${d(row.waitingUntil)}` : ""}. They stay a member until then.</span></div>}
        {row.chip?.label === "Past due" && <div className="mbr-call bad"><b>Payment failed</b><span>The last charge did not go through.</span></div>}
        <Fact k="Price" v={row.blik ? `${price} for one month` : `${price}/mo`} />
        {past ? <Fact k="Ended" v={row.next.main.replace(/^Ended ?/, "") || "—"} />
          : row.blik ? <Fact k="Ends on" v={`${d(row.periodEnd)} · does not renew`} />
          : row.renewalOff ? <Fact k="Ends on" v={`${d(row.periodEnd)} · renewal is off`} />
          : <Fact k="Next charge" v={row.nextChargeAt ? `${d(row.nextChargeAt)}${row.nextChargeCents != null ? ` · ${zl(row.nextChargeCents)}` : ""}` : "None set"} />}
        <Fact k="Member since" v={`${day(row.activationDate, row.timeZone, true)} · ${row.duration}`} />
        {row.blik && <Fact k="Months paid" v={extras?.months ? extras.months.label : errs.length ? "—" : "…"} />}
        {row.blik && <Fact k="Paid since start" v={extras?.months ? extras.months.paid : errs.length ? "—" : "…"} />}
        <Fact k="Payment" v={row.blik ? "BLIK" : "Card"} />
        <Fact k="Absent owed" v={row.absentOwed > 0 ? `${row.absentOwed} zł · free spots marked no-show` : "—"} />
        {!row.blik && !past && extras?.stripeId && <Fact k="Stripe" v={`${shortId(extras.stripeId)} · Polish account`} />}
      </div>

      <StrikesSection row={row} profile={profile} canManage={canManage} day={d} onResult={onResult} />

      <div className="mbr-ps">
        <div className="mbr-kh"><span className="mbr-k">COMMENT</span><span className="mbr-sp" />
          <span className="mbr-meta">{extras?.comment.by ? `Saved by ${extras.comment.by.split("@")[0]} · ${d(extras.comment.at)}` : ""}</span></div>
        <textarea className="mbr-ta" data-testid="comment-box" value={comment} maxLength={COMMENT_MAX} rows={3} disabled={!canEdit || saving}
          onChange={(e) => setComment(e.target.value)} placeholder={canEdit ? "Add a note for staff" : "No comment"} />
        {canEdit && <div className="mbr-row"><span className="mbr-sp" />
          <button className="mbr-btn sm" data-testid="comment-save" disabled={!!why || saving} title={why ?? undefined} onClick={saveComment}>{saving ? "Saving…" : "Save comment"}</button></div>}
      </div>

      {!past && (
        <div className="mbr-ps">
          <div className="mbr-k">ACTIONS</div>
          {!row.blik && <div className="mbr-row"><button className="mbr-btn grow" data-testid="act-price" disabled={!!blocked} title={blocked ?? undefined} onClick={() => setDlg("price")}>Change price</button></div>}
          <button className="mbr-btn danger full" data-testid="act-end" disabled={!!blocked} title={blocked ?? undefined} onClick={() => setDlg("end")}>End membership now</button>
          <p className="mbr-fine">{row.blik ? "Ends today with no automatic refund. To refund, refund the month in full in Stripe." : "Ending now cancels in Stripe immediately with no refund."}</p>
          {blocked && extras && <p className="mbr-fine" data-testid="actions-blocked">{blocked}</p>}
        </div>
      )}
      {dlg === "price" && <AmountDialog title={`${row.name}'s price`} label="Monthly price in zł" current={row.amountCents} refusal={priceRefusalW} testid="price"
        box="From the next charge. The current month is not charged again or refunded." save="Save price" onClose={() => setDlg(null)}
        go={(cents) => act({ action: "price", ...ids, cents }, "Price not changed").then(onResult)} />}
      {dlg === "end" && <EndDialog row={row} now={now} onClose={() => setDlg(null)} go={(reason) => act({ action: "end", ...ids, reason }, endResult({ kind: "nothing" }, { blik: row.blik, stripeId: null }).title).then(onResult)} />}
    </aside>
  );
}

/* ═══ DIALOGS ═══════════════════════════════════════════════════════════════════════════════════ */
function AmountDialog({ title, label, current, refusal, box, foot, save, testid, go, onClose }: {
  title: string; label: string; current: number | null; refusal: (g: number | null, current: number | null) => string | null; box: string; foot?: string; save: string; testid: string;
  go: (cents: number) => Promise<void> | void; onClose: () => void;
}) {
  const [v, setV] = useState(typed(current));
  const [busy, setBusy] = useState(false);
  const cents = grosze(v), why = refusal(cents, current);
  const send = async () => { if (why || cents == null) return; setBusy(true); await go(cents); setBusy(false); };
  return (
    <Modal title={title} onClose={onClose} testid={`${testid}-dialog`}>
      <label className="mbr-lbl" htmlFor={`${testid}-zl`}>{label}</label>
      <input id={`${testid}-zl`} className="mbr-in" data-testid={`${testid}-input`} value={v} onChange={(e) => setV(e.target.value)} inputMode="decimal" autoFocus />
      <div className="mbr-box">{box}</div>
      {foot && <p className="mbr-fine">{foot}</p>}
      {v.trim() && why && <p className="mbr-fine bad" data-testid={`${testid}-why`}>{why}</p>}
      <div className="mbr-acts"><button className="mbr-btn" onClick={onClose}>Cancel</button>
        <button className="mbr-btn dark" data-testid={`${testid}-go`} disabled={!!why || busy} onClick={send}>{busy ? "Saving…" : save}</button></div>
    </Modal>
  );
}

/** The city's price. The first one starts selling, so it is asked twice, the second time with the amount in words. */
function PriceDialog({ settings, onClose, onResult }: { settings: Settings; onClose: () => void; onResult: (r: WResult) => void }) {
  const [first, setFirst] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const save = (cents: number, firstPrice: boolean) => act({ action: "plan", cents, firstPrice }, firstPrice ? "Membership not turned on" : "Member price not changed").then(onResult);
  if (first != null) return (
    <Modal title={`Start selling at ${zl(first)} a month?`} onClose={onClose} testid="turn-on-confirm">
      <div className="mbr-box bad">This turns on Warsaw membership for everyone. Players can buy it and be charged {zl(first)} straight away, by card or BLIK. It can&apos;t be turned off from here.</div>
      <div className="mbr-acts"><button className="mbr-btn" onClick={() => setFirst(null)}>Go back</button>
        <button className="mbr-btn dark" data-testid="turn-on-go" disabled={busy} onClick={async () => { setBusy(true); await save(first, true); setBusy(false); }}>{busy ? "Turning on…" : "Yes, start selling"}</button></div>
    </Modal>
  );
  const on = settings.planCents != null;
  return <AmountDialog title={on ? "Warsaw member price" : "Turn on Warsaw membership"} label="Monthly price in zł" current={settings.planCents} refusal={priceRefusalW} testid="plan"
    box={on ? "New signups and new BLIK months only. Current card members keep their price. To change one, use Change price on their panel." : "Warsaw players can buy a membership as soon as you save, by card or BLIK."}
    foot={on ? `Was ${zl(settings.planCents!)} · changes the plan on the Polish Stripe account` : "No price set yet · creates the plan on the Polish Stripe account"}
    save={on ? "Save price" : "Turn on"} onClose={onClose} go={(cents) => (on ? save(cents, false) : setFirst(cents))} />;
}
function FineDialog({ current, onClose, onResult }: { current: number | null; onClose: () => void; onResult: (r: WResult) => void }) {
  return <AmountDialog title="Warsaw strike fine" label="Fine in zł" current={current} refusal={fineRefusalW} testid="fine"
    box="What a suspended player pays to clear their strikes and suspension. Charged at the amount current when they pay."
    foot={current == null ? "No fine set yet" : `Was ${zl(current)}`} save="Save fine" onClose={onClose} go={(cents) => act({ action: "fine", cents }, "Strike fine not changed").then(onResult)} />;
}
function EndDialog({ row, now, onClose, go }: { row: WarsawView; now: number; onClose: () => void; go: (reason: string) => Promise<void> }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const send = async () => { if (!reason.trim()) return; setBusy(true); await go(reason.trim()); setBusy(false); };
  return (
    <Modal title={`End ${row.name}'s membership now?`} onClose={onClose} testid="end-dialog">
      <div className="mbr-box bad" data-testid="end-copy">{endCopy(row, row.name, now)}</div>
      <label className="mbr-lbl" htmlFor="end-why">Reason (required)</label>
      <input id="end-why" className="mbr-in" data-testid="end-reason" list="mbr-end-reasons" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Pick or type a reason" autoFocus />
      <datalist id="mbr-end-reasons">{END_REASONS.map((x) => <option key={x} value={x} />)}</datalist>
      <div className="mbr-acts"><button className="mbr-btn" onClick={onClose}>Keep it</button>
        <button className="mbr-btn dangerfill" data-testid="end-go" disabled={!reason.trim() || busy} onClick={send}>{busy ? "Ending…" : "End now"}</button></div>
    </Modal>
  );
}
