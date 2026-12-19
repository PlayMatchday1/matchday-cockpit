"use client";

/* THE 1.93 CITY SWITCH (waitlists and the new charging rules), one per city. Admin only.
 *
 * Every city stays OFF until launch day. The switch moves only when the server confirms it moved
 * (LANDED), and each flip asks first, naming the city and what changes. On an API without the
 * switch (production before 1.93) every row is shown and every control is disabled, with the reason.
 *
 * KEEP TODAY'S PAYMENTS (NO HOLDS), the second switch on each row (Ryan, 2026-12-19): on means the
 * city's useHolds is false, so its 1.93 matches charge at the join and give credit if cancelled short,
 * as today. It changes new matches only. After it lands, the page asks whether to apply it to the
 * city's existing empty matches now; yes runs the backend's stamp as a dry run first, shows what it
 * would do, and only a second press runs it for real.
 * Route: /api/admin/release-193/[env]/cities. */

import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { FULL_EDITOR_ENV } from "@/lib/matchEnv";

type CityRow = { id: number; name: string; abbr: string | null; isActive: boolean; present: boolean; on: boolean; ownStripe: boolean; holdsPresent: boolean; keepPayments: boolean };
type StampMatch = { id: number; name: string; startDateUtc: string };
type Stamp = { dryRun: boolean; stamped: StampMatch[]; keptOnTodaysRules: StampMatch[]; fakeBookingsRemoved: number; useHolds: boolean; modeChanged?: StampMatch[] };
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
  const [hasSwitch, setHasSwitch] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [ask, setAsk] = useState<CityRow | null>(null);
  const [askPay, setAskPay] = useState<CityRow | null>(null);
  const [apply, setApply] = useState<Apply | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const url = `/api/admin/release-193/${FULL_EDITOR_ENV}/cities`;

  const load = useCallback(async () => {
    setErr(null);
    const r = await fetch(url, { headers: await bearer(), cache: "no-store" });
    const j = (await r.json().catch(() => ({}))) as { cities?: CityRow[]; backendHasSwitch?: boolean; error?: string };
    if (!r.ok) { setErr(j.error ?? `HTTP ${r.status}`); return; }
    setRows(j.cities ?? []); setHasSwitch(!!j.backendHasSwitch);
  }, [url]);
  useEffect(() => { void load(); }, [load]);

  async function flip(c: CityRow) {
    setAsk(null); setBusy(c.id); setErr(null); setResult(null);
    try {
      const r = await fetch(url, {
        method: "POST", headers: { "Content-Type": "application/json", ...(await bearer()) },
        body: JSON.stringify({ cityId: c.id, on: !c.on, saveId: crypto.randomUUID() }),
      });
      const j = (await r.json().catch(() => ({}))) as { status?: string; error?: string; ambiguous?: boolean };
      if (!r.ok) setErr(j.ambiguous ? `UNKNOWN: ${j.error} Do not press it again; reload and check.` : `FAILED: ${j.error ?? `HTTP ${r.status}`}`);
      else setResult(`${c.name}: ${j.status}${j.status === "LANDED" ? ` (now ${!c.on ? "on" : "off"})` : j.status === "NOT APPLIED" ? ", the API answered but the city did not change" : ", reload and check"}`);
      await load();
    } finally { setBusy(null); }
  }

  async function post(body: Record<string, unknown>) {
    const r = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json", ...(await bearer()) },
      body: JSON.stringify({ ...body, saveId: crypto.randomUUID() }),
    });
    const j = (await r.json().catch(() => ({}))) as { status?: string; error?: string; ambiguous?: boolean; city?: CityRow | null; stamp?: Stamp | null; stillWaiting?: number[] | null };
    return { r, j };
  }

  async function flipPayments(c: CityRow) {
    setAskPay(null); setBusy(c.id); setErr(null); setResult(null);
    const on = !c.keepPayments;
    try {
      const { r, j } = await post({ cityId: c.id, setting: "keepPayments", on });
      if (!r.ok) { setErr(j.ambiguous ? `UNKNOWN: ${j.error} Do not press it again; reload and check.` : `FAILED: ${j.error ?? `HTTP ${r.status}`}`); return; }
      setResult(`${c.name}, keep today's payments: ${j.status}${j.status === "LANDED" ? ` (now ${on ? "on: charged at the join, no holds" : "off: card holds"})` : j.status === "NOT APPLIED" ? ", the API answered but the city did not change" : ", reload and check"}`);
      // Only a landed flip is offered on existing matches, and only where the backend can move them.
      const city = j.city ?? null;
      if (j.status === "LANDED" && city) {
        if (city.on && !city.ownStripe) setApply({ city, phase: "ask" });
        else setResult((m) => `${m ?? ""} New matches take it. Existing matches can only be moved while the city's 1.93 switch is on.`);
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
  const onCount = (rows ?? []).filter((c) => c.on).length;

  const Row = ({ c }: { c: CityRow }) => {
    const reason = !c.present ? "Not on this API yet" : c.ownStripe ? "Own Stripe account: cards can't be held" : null;
    return (
      <div className="flex items-center justify-between gap-4 border-b border-cream-line py-2.5 last:border-b-0" data-testid="city193-row" data-city={c.id} data-on={c.on ? "1" : "0"}>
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
        <label className="flex items-center gap-2 text-xs font-medium text-deep-green/70">
        1.93
        <button type="button" role="switch" aria-checked={c.on} aria-label={`1.93 rules for ${c.name}`}
          data-testid={`city193-switch-${c.id}`}
          disabled={!!reason || busy === c.id || (c.ownStripe && !c.on)}
          title={reason ?? (c.on ? "On: new matches here use the 1.93 rules" : "Off: today's rules")}
          onClick={() => setAsk(c)}
          className={`relative h-6 w-11 shrink-0 rounded-full ring-1 ring-inset transition disabled:cursor-not-allowed disabled:opacity-40 ${c.on ? "bg-mint ring-mint-hover" : "bg-cream-soft ring-cream-line"}`}>
          <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${c.on ? "left-[22px]" : "left-0.5"}`} />
        </button>
        </label>
        </div>
      </div>
    );
  };

  return (
    <section className="rounded-2xl bg-white p-5 ring-1 ring-cream-line" data-testid="city193">
      <h2 className="text-sm font-semibold text-deep-green">Waitlists and new charging (app 1.93), per city</h2>
      <p className="mt-1 max-w-3xl text-xs leading-relaxed text-deep-green/65">
        On: every match created in the city from then on uses the 1.93 rules (a card hold at join, charged when the match makes its minimum,
        the waitlist with auto-confirm, tournament spots). Off: today&apos;s rules. Existing matches do not move when a city is turned on, and
        matches already on 1.93 finish on 1.93 when it is turned off.
        Every city stays off until launch day.
      </p>
      <p className="mt-1 max-w-3xl text-xs leading-relaxed text-deep-green/65">
        Keep today&apos;s payments (no holds): the city gets the 1.93 features, but players pay when they join and get MatchDay credit
        if the match is cancelled for too few players, as today. It applies to new matches; after a change you can apply it to the
        city&apos;s existing matches that have no real players yet.
      </p>
      {!hasSwitch && rows ? (
        <div className="mt-3 rounded-xl bg-cream-soft px-3 py-2 text-xs text-deep-green/75 ring-1 ring-cream-line" data-testid="city193-absent">
          The MatchDay API this Clubhouse talks to has no 1.93 city switch yet. It arrives with the 1.93 backend; until then every switch is disabled.
        </div>
      ) : null}
      {err ? <div className="mt-3 rounded-xl bg-coral/10 px-3 py-2 text-xs font-semibold text-coral-hover" data-testid="city193-error">{err}</div> : null}
      {result ? <div className="mt-3 rounded-xl bg-mint/20 px-3 py-2 text-xs font-semibold text-deep-green" data-testid="city193-result">{result}</div> : null}
      {rows === null && !err ? <div className="mt-4 text-xs text-deep-green/55">Loading cities…</div> : null}
      {rows ? (
        <>
          <div className="mt-3 text-xs text-deep-green/60" data-testid="city193-count">{onCount} of {rows.length} on</div>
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
                  This moves the city&apos;s future matches that have no real players yet onto the city&apos;s rules. First you&apos;ll see a dry run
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

      {ask ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-deep-green/40 p-4" data-testid="city193-confirm">
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl">
            <h3 className="text-base font-bold text-deep-green">Turn 1.93 {ask.on ? "off" : "on"} for {ask.name}?</h3>
            <p className="mt-2 text-sm leading-relaxed text-deep-green/80">
              {ask.on
                ? `New matches in ${ask.name} will be created on today's rules. Matches already on 1.93 keep their holds and finish on 1.93.`
                : `Every new match in ${ask.name} will hold the player's card at join and charge it when the match makes its minimum, with the waitlist and tournament spots. Matches that already exist stay on today's rules; moving them is a separate step this page does not take.`}
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" className="rounded-lg px-3 py-1.5 text-sm font-semibold text-deep-green ring-1 ring-cream-line" onClick={() => setAsk(null)} data-testid="city193-confirm-no">Keep it {ask.on ? "on" : "off"}</button>
              <button type="button" className="rounded-lg bg-deep-green px-3 py-1.5 text-sm font-bold text-white" onClick={() => void flip(ask)} data-testid="city193-confirm-yes">Turn it {ask.on ? "off" : "on"}</button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
