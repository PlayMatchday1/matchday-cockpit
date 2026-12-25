"use client";

/* THE 1.93 PAGE (Admin > 1.93 switches). Admin only.
 *
 * 1.93 IS ON IN EVERY CITY AT ONCE: one master switch on the backend (APP_WAITLISTS_193). This page SHOWS
 * whether it is on, read from the backend, and cannot change it. There is no per-city 1.93 switch any more
 * (Ryan, 2026-12-24): the backend stopped reading it on 2026-12-19.
 *
 * KEEP TODAY'S PAYMENTS (NO HOLDS), one switch per city (Ryan, 2026-12-19): on means the city's useHolds is
 * false, so its 1.93 matches charge at the join and give credit if cancelled short, as today. It changes new
 * matches only. The switch moves only when the server confirms it moved (LANDED), and each flip asks first.
 *
 * APPLY TO EXISTING MATCHES (the backend's stamp), per city: a dry run first, showing exactly what would
 * change, and only a second press runs it for real. Offered after a landed payments change and from each
 * row's own button. On an API without 1.93 (production before it ships) both controls are disabled, with the
 * reason.
 * Route: /api/admin/release-193/[env]/cities. */

import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { FULL_EDITOR_ENV } from "@/lib/matchEnv";

type CityRow = { id: number; name: string; abbr: string | null; isActive: boolean; ownStripe: boolean; holdsPresent: boolean; keepPayments: boolean };
type StampMatch = { id: number; name: string; startDateUtc: string };
type Stamp = { dryRun: boolean; stamped: StampMatch[]; keptOnTodaysRules: StampMatch[]; skippedWouldCancel?: StampMatch[]; fakeBookingsRemoved: number; useHolds: boolean; modeChanged?: StampMatch[] };
/* The apply-to-existing step for one city: asked, dry run shown, or running. */
type Apply = { city: CityRow; phase: "ask" | "dry" | "busy"; stamp?: Stamp };

function when(iso: string): string {
  // startDateUtc is TRUE UTC (the stamp answer), shown in Central like every other staff time here.
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

async function bearer(): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  const t = data.session?.access_token;
  return t ? { Authorization: `Bearer ${t}` } : {};
}

export default function CitySwitches193() {
  const [rows, setRows] = useState<CityRow[] | null>(null);
  const [has193, setHas193] = useState(false);
  /* The master switch as the backend reports it: true, false, or null when it could not be told (with why). */
  const [master, setMaster] = useState<{ on: boolean | null; note: string | null } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [askPay, setAskPay] = useState<CityRow | null>(null);
  const [apply, setApply] = useState<Apply | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const url = `/api/admin/release-193/${FULL_EDITOR_ENV}/cities`;

  const load = useCallback(async () => {
    setErr(null);
    const r = await fetch(url, { headers: await bearer(), cache: "no-store" });
    const j = (await r.json().catch(() => ({}))) as { cities?: CityRow[]; backendHas193?: boolean; master?: boolean | null; masterNote?: string | null; error?: string };
    if (!r.ok) { setErr(j.error ?? `HTTP ${r.status}`); return; }
    setRows(j.cities ?? []); setHas193(!!j.backendHas193);
    setMaster({ on: typeof j.master === "boolean" ? j.master : null, note: j.masterNote ?? null });
  }, [url]);
  useEffect(() => { void load(); }, [load]);

  async function post(body: Record<string, unknown>) {
    const r = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json", ...(await bearer()) },
      body: JSON.stringify({ ...body, saveId: crypto.randomUUID() }),
    });
    const j = (await r.json().catch(() => ({}))) as { status?: string; error?: string; ambiguous?: boolean; city?: CityRow | null; stamp?: Stamp | null; stillWaiting?: number[] | null };
    return { r, j };
  }

  /* MASTER SWITCH OFF: the backend refuses every stamp, dry run included (hold-rules.service.ts:99, :113).
   * Only a read that said OFF counts; an unreadable switch leaves the button to MatchDay's own answer. */
  const masterOff = master?.on === false;
  const STAMP_OFF = "1.93 is switched off";

  async function flipPayments(c: CityRow) {
    setAskPay(null); setBusy(c.id); setErr(null); setResult(null);
    const on = !c.keepPayments;
    try {
      const { r, j } = await post({ cityId: c.id, setting: "keepPayments", on });
      if (!r.ok) { setErr(j.ambiguous ? `UNKNOWN: ${j.error} Do not press it again; reload and check.` : `FAILED: ${j.error ?? `HTTP ${r.status}`}`); return; }
      setResult(`${c.name}, keep today's payments: ${j.status}${j.status === "LANDED" ? ` (now ${on ? "on: charged at the join, no holds" : "off: card holds"})` : j.status === "NOT APPLIED" ? ", the API answered but the city did not change" : ", reload and check"}`);
      // Only a landed flip is offered on existing matches. A city with its own Stripe account has no 1.93
      // matches to move (the backend refuses its stamp), so it is not asked.
      const city = j.city ?? null;
      if (j.status === "LANDED" && city) {
        // With the master switch off MatchDay refuses every stamp, dry run included: say so, do not offer it.
        if (masterOff && !city.ownStripe) setResult((m) => `${m ?? ""} New matches take it. Existing matches can be moved once 1.93 is switched on.`);
        else if (!city.ownStripe) setApply({ city, phase: "ask" });
        else setResult((m) => `${m ?? ""} New matches take it.`);
      }
    } finally { setBusy(null); await load(); }
  }

  async function runStamp(dryRun: boolean) {
    if (!apply) return;
    const city = apply.city;
    setApply({ ...apply, phase: "busy" }); setErr(null);
    const { r, j } = await post({ cityId: city.id, action: "stamp", dryRun });
    if (!r.ok) {
      setApply(null);
      setErr(j.ambiguous ? `UNKNOWN: ${j.error} Do not run it again; reload and check.` : `FAILED: ${j.error ?? `HTTP ${r.status}`}`);
      return;
    }
    if (dryRun) { setApply({ city, phase: "dry", stamp: j.stamp ?? undefined }); return; }
    setApply(null);
    const s = j.stamp;
    setResult(`${city.name}, existing matches: ${j.status}` + (s ? `. ${s.stamped.length} moved onto 1.93, ${(s.modeChanged ?? []).length} changed payment mode, ${s.fakeBookingsRemoved} fake bookings removed, ${s.keptOnTodaysRules.length} kept as they were.` : ".")
      + (j.stillWaiting && j.stillWaiting.length ? ` Still waiting to move: ${j.stillWaiting.join(", ")} (a player may have joined).` : ""));
    await load();
  }

  const active = (rows ?? []).filter((c) => c.isActive);
  const hidden = (rows ?? []).filter((c) => !c.isActive);
  const keepCount = (rows ?? []).filter((c) => c.keepPayments).length;

  const Row = ({ c }: { c: CityRow }) => {
    const reason = !c.holdsPresent ? "Not on this API yet" : c.ownStripe ? "Own Stripe account: not on 1.93, cards can't be held" : null;
    return (
      <div className="flex items-center justify-between gap-4 border-b border-cream-line py-2.5 last:border-b-0" data-testid="city193-row" data-city={c.id} data-keep={c.keepPayments ? "1" : "0"}>
        <div>
          <div className="text-sm font-semibold text-deep-green">{c.name}{c.abbr ? <span className="ml-1.5 text-xs font-medium text-deep-green/50">{c.abbr}</span> : null}</div>
          {reason ? <div className="text-xs text-deep-green/55">{reason}</div> : null}
        </div>
        <div className="flex shrink-0 items-center gap-5">
          {c.holdsPresent ? (
            <label className="flex items-center gap-2 text-xs font-medium text-deep-green/70">
              Keep today&apos;s payments (no holds)
              <button type="button" role="switch" aria-checked={c.keepPayments} aria-label={`Keep today's payments for ${c.name}`}
                data-testid={`city193-pay-${c.id}`} disabled={busy === c.id}
                title={c.keepPayments ? "On: players pay when they join and get credit if the match is cancelled, as today" : "Off: 1.93 card holds"}
                onClick={() => setAskPay(c)}
                className={`relative h-6 w-11 shrink-0 rounded-full ring-1 ring-inset transition disabled:cursor-not-allowed disabled:opacity-40 ${c.keepPayments ? "bg-mint ring-mint-hover" : "bg-cream-soft ring-cream-line"}`}>
                <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${c.keepPayments ? "left-[22px]" : "left-0.5"}`} />
              </button>
            </label>
          ) : null}
          {/* THE STAMP, from the row: it opens on the question, then a dry run. Disabled where the backend would
              refuse it (no 1.93 on this API, the city's own Stripe account, or the master switch off), with the reason. */}
          {!reason && masterOff ? <span className="text-xs text-deep-green/55" data-testid={`city193-stamp-off-${c.id}`}>{STAMP_OFF}</span> : null}
          <button type="button" data-testid={`city193-stamp-${c.id}`}
            disabled={!!reason || masterOff || busy === c.id} title={reason ?? (masterOff ? `${STAMP_OFF}: MatchDay refuses this until it is on` : null) ?? "Dry run first: see what would change before anything does"}
            onClick={() => { setErr(null); setResult(null); setApply({ city: c, phase: "ask" }); }}
            className="rounded-lg px-2.5 py-1 text-xs font-semibold text-deep-green ring-1 ring-cream-line disabled:cursor-not-allowed disabled:opacity-40">
            Apply to existing matches
          </button>
        </div>
      </div>
    );
  };

  return (
    <section className="rounded-2xl bg-white p-5 ring-1 ring-cream-line" data-testid="city193">
      <h2 className="text-sm font-semibold text-deep-green">Waitlists and new charging (app 1.93)</h2>
      {/* THE MASTER SWITCH, INFORMATION ONLY: what the backend reports, never a control. */}
      <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-deep-green" data-testid="city193-master" data-master={master?.on === true ? "on" : master?.on === false ? "off" : "unknown"}>
        <span className="font-semibold">1.93 master switch:</span>
        {master === null ? <span className="text-deep-green/55">reading…</span>
          : master.on === true ? <span className="rounded-full bg-mint/30 px-2 py-0.5 text-xs font-bold">ON in every city</span>
          : master.on === false ? <span className="rounded-full bg-cream-soft px-2 py-0.5 text-xs font-bold ring-1 ring-cream-line">OFF in every city</span>
          : <span className="rounded-full bg-cream-soft px-2 py-0.5 text-xs font-bold ring-1 ring-cream-line">UNKNOWN</span>}
        {master && master.on === null && master.note ? <span className="text-xs text-deep-green/60">{master.note}</span> : null}
      </div>
      <p className="mt-2 max-w-3xl text-xs leading-relaxed text-deep-green/65">
        1.93 is on in every city at once or in none. It is one switch on the MatchDay backend (APP_WAITLISTS_193), shown here as the
        backend reports it; this page cannot change it. On: every new match in a city on the default Stripe account uses the 1.93
        rules (the waitlist with auto-confirm, tournaments, and a card hold at join that is charged when the match makes its
        minimum). Off: new matches use today&apos;s rules and existing matches cannot be moved. Matches already on 1.93 finish on 1.93.
      </p>
      <p className="mt-1 max-w-3xl text-xs leading-relaxed text-deep-green/65">
        Keep today&apos;s payments (no holds), per city: the city gets the 1.93 features, but players pay when they join and get
        MatchDay credit if the match is cancelled for too few players, as today. It applies to new matches.
      </p>
      <p className="mt-1 max-w-3xl text-xs leading-relaxed text-deep-green/65">
        Apply to existing matches, per city: moves the city&apos;s future matches that have no real players yet onto the 1.93 rules
        and the city&apos;s payment mode. You always see a dry run first; nothing changes until you confirm it.
      </p>
      {!has193 && rows ? (
        <div className="mt-3 rounded-xl bg-cream-soft px-3 py-2 text-xs text-deep-green/75 ring-1 ring-cream-line" data-testid="city193-absent">
          The MatchDay API this Clubhouse talks to has no 1.93 city settings yet. They arrive with the 1.93 backend; until then every control here is disabled.
        </div>
      ) : null}
      {err ? <div className="mt-3 rounded-xl bg-coral/10 px-3 py-2 text-xs font-semibold text-coral-hover" data-testid="city193-error">{err}</div> : null}
      {result ? <div className="mt-3 rounded-xl bg-mint/20 px-3 py-2 text-xs font-semibold text-deep-green" data-testid="city193-result">{result}</div> : null}
      {rows === null && !err ? <div className="mt-4 text-xs text-deep-green/55">Loading cities…</div> : null}
      {rows ? (
        <>
          <div className="mt-3 text-xs text-deep-green/60" data-testid="city193-count">{keepCount} of {rows.length} cities keep today&apos;s payments</div>
          <div className="mt-2">{active.map((c) => <Row key={c.id} c={c} />)}</div>
          {hidden.length ? (
            <details className="mt-3">
              <summary className="cursor-pointer text-xs font-semibold text-deep-green/60">Hidden cities ({hidden.length})</summary>
              <div className="mt-1">{hidden.map((c) => <Row key={c.id} c={c} />)}</div>
            </details>
          ) : null}
        </>
      ) : null}

      {askPay ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-deep-green/40 p-4" data-testid="city193-pay-confirm">
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl">
            <h3 className="text-base font-bold text-deep-green">{askPay.keepPayments ? `Use card holds in ${askPay.name}?` : `Keep today's payments in ${askPay.name}?`}</h3>
            <p className="mt-2 text-sm leading-relaxed text-deep-green/80">
              {askPay.keepPayments
                ? `New 1.93 matches in ${askPay.name} will hold the player's card at join and charge it only when the match makes its minimum.`
                : `New 1.93 matches in ${askPay.name} will charge players when they join, with no card holds, and give MatchDay credit if the match is cancelled for too few players, as today.`}
              {" "}Matches that already exist keep their rules unless you apply it to them in the next step.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" className="rounded-lg px-3 py-1.5 text-sm font-semibold text-deep-green ring-1 ring-cream-line" onClick={() => setAskPay(null)} data-testid="city193-pay-no">Cancel</button>
              <button type="button" className="rounded-lg bg-deep-green px-3 py-1.5 text-sm font-bold text-white" onClick={() => void flipPayments(askPay)} data-testid="city193-pay-yes">
                {askPay.keepPayments ? "Use card holds" : "Keep today's payments"}</button>
            </div>
          </div>
        </div>
      ) : null}

      {apply ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-deep-green/40 p-4" data-testid="city193-apply">
          <div className="max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-5 shadow-xl">
            {apply.phase === "ask" ? (
              <>
                <h3 className="text-base font-bold text-deep-green">Apply it to {apply.city.name}&apos;s existing empty matches now?</h3>
                <p className="mt-2 text-sm leading-relaxed text-deep-green/80">
                  This moves the city&apos;s future matches that have no real players yet onto the 1.93 rules and the city&apos;s payment mode. First you&apos;ll see a dry run
                  of exactly what would change; nothing changes until you confirm it.
                </p>
                <div className="mt-4 flex justify-end gap-2">
                  <button type="button" className="rounded-lg px-3 py-1.5 text-sm font-semibold text-deep-green ring-1 ring-cream-line" onClick={() => setApply(null)} data-testid="city193-apply-no">Not now</button>
                  <button type="button" className="rounded-lg bg-deep-green px-3 py-1.5 text-sm font-bold text-white" onClick={() => void runStamp(true)} data-testid="city193-apply-dry">Show me what would change</button>
                </div>
              </>
            ) : apply.phase === "busy" ? (
              <div className="text-sm text-deep-green/70">Asking MatchDay…</div>
            ) : (() => {
              const s = apply.stamp;
              const moved = s?.stamped ?? [], mode = s?.modeChanged ?? [], kept = s?.keptOnTodaysRules ?? [];
              const nothing = !moved.length && !mode.length;
              const List = ({ title, rows, id }: { title: string; rows: StampMatch[]; id: string }) => rows.length ? (
                <div className="mt-3" data-testid={`city193-dry-${id}`}>
                  <div className="text-xs font-semibold uppercase tracking-wide text-deep-green/60">{title} ({rows.length})</div>
                  <ul className="mt-1 space-y-0.5 text-sm text-deep-green">
                    {rows.map((m) => <li key={m.id}><span className="text-deep-green/50">{m.id}</span> {m.name} <span className="text-deep-green/50">{when(m.startDateUtc)}</span></li>)}
                  </ul>
                </div>
              ) : null;
              return (
                <>
                  <h3 className="text-base font-bold text-deep-green">Dry run for {apply.city.name}: nothing has changed yet</h3>
                  <p className="mt-1 text-xs text-deep-green/65">Payment mode these matches get: {s?.useHolds === false ? "today's payments (no holds)" : "card holds"}.</p>
                  <List title="Moved onto the 1.93 rules" rows={moved} id="stamped" />
                  <List title="Already on 1.93, payment mode changed" rows={mode} id="mode" />
                  {moved.length ? <p className="mt-3 text-sm text-deep-green/80" data-testid="city193-dry-fakes">Fake player bookings removed from the moved matches: {s?.fakeBookingsRemoved ?? 0}</p> : null}
                  <List title="Kept as they are (a real player is on them)" rows={kept} id="kept" />
                  <List title="Kept as they are (past their minimum deadline; moving them would cancel them)" rows={s?.skippedWouldCancel ?? []} id="skipped" />
                  {nothing ? <p className="mt-3 text-sm text-deep-green/80" data-testid="city193-dry-none">No existing match would change.</p> : null}
                  <div className="mt-4 flex justify-end gap-2">
                    <button type="button" className="rounded-lg px-3 py-1.5 text-sm font-semibold text-deep-green ring-1 ring-cream-line" onClick={() => setApply(null)} data-testid="city193-apply-cancel">{nothing ? "Close" : "Cancel"}</button>
                    {!nothing ? (
                      <button type="button" className="rounded-lg bg-deep-green px-3 py-1.5 text-sm font-bold text-white" onClick={() => void runStamp(false)} data-testid="city193-apply-run">
                        Apply to {moved.length + mode.length} match{moved.length + mode.length === 1 ? "" : "es"}</button>
                    ) : null}
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      ) : null}

    </section>
  );
}
