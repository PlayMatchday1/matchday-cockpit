"use client";

/* THE 1.93 CITY SWITCH (waitlists and the new charging rules), one per city. Admin only.
 *
 * Every city stays OFF until launch day. The switch moves only when the server confirms it moved
 * (LANDED), and each flip asks first, naming the city and what changes. On an API without the
 * switch (production before 1.93) every row is shown and every control is disabled, with the reason.
 * Route: /api/admin/release-193/[env]/cities. */

import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { FULL_EDITOR_ENV } from "@/lib/matchEnv";

type CityRow = { id: number; name: string; abbr: string | null; isActive: boolean; present: boolean; on: boolean; ownStripe: boolean };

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
        <button type="button" role="switch" aria-checked={c.on} aria-label={`1.93 rules for ${c.name}`}
          data-testid={`city193-switch-${c.id}`}
          disabled={!!reason || busy === c.id || (c.ownStripe && !c.on)}
          title={reason ?? (c.on ? "On: new matches here use the 1.93 rules" : "Off: today's rules")}
          onClick={() => setAsk(c)}
          className={`relative h-6 w-11 shrink-0 rounded-full ring-1 ring-inset transition disabled:cursor-not-allowed disabled:opacity-40 ${c.on ? "bg-mint ring-mint-hover" : "bg-cream-soft ring-cream-line"}`}>
          <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${c.on ? "left-[22px]" : "left-0.5"}`} />
        </button>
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
