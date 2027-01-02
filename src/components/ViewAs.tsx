"use client";

// VIEW AS ON THE WEBSITE (Ryan, 2027-01-02; Figma 23839:62 and 23839:403). The pink bar that stays on every page until
// Exit, and the list of people in the menu under an admin's name. The server decides everything: lib/viewAs.ts.
import { useEffect, useState, useSyncExternalStore } from "react";
import { supabase } from "@/lib/supabase";
import { firstAllowedPath, type AppUser } from "@/lib/useAuth";
import { startViewing, stopViewing, viewingAs, type Viewing } from "@/lib/viewAsBrowser";

const still = () => () => {};
export const useViewing = (): Viewing | null => useSyncExternalStore(still, viewingAs, () => null);

export function ViewAsBar() {
  const viewing = useViewing();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!viewing) return null;
  return (
    <div role="status" data-testid="view-as-bar" className="sticky top-0 z-[9999] flex items-center justify-center gap-3.5 bg-[#c71585] px-4 text-[13px] font-semibold text-white"
      style={{ height: "var(--va-h)", paddingTop: "env(safe-area-inset-top, 0px)" }}>
      <span className="min-w-0 truncate" title={err ?? undefined}>{err ? `Could not exit: ${err}` : `Viewing as ${viewing.label} · read only`}</span>
      <button type="button" data-testid="view-as-exit" disabled={busy}
        onClick={() => { setBusy(true); setErr(null); stopViewing("exit").catch((e: unknown) => { setErr(e instanceof Error ? e.message : String(e)); setBusy(false); }); }}
        className="h-6 shrink-0 rounded-full bg-white px-[13px] text-xs font-semibold text-[#c71585] disabled:opacity-60">{busy ? "Exiting…" : "Exit"}</button>
    </div>
  );
}

type Person = { id: string; name: string; city: string | null; role: string };
async function bearer(): Promise<string> { return (await supabase.auth.getSession()).data.session?.access_token ?? ""; }

/** Everyone with a Clubhouse account but yourself. Picking one starts the View as on their own first page. */
export function ViewAsList() {
  const [people, setPeople] = useState<Person[] | null>(null);
  const [q, setQ] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [starting, setStarting] = useState<string | null>(null);
  useEffect(() => {
    let on = true;
    void (async () => {
      const r = await fetch("/api/view-as?people=1", { headers: { Authorization: `Bearer ${await bearer()}` } }).catch(() => null);
      const j = (await r?.json().catch(() => null)) as { users?: Person[]; error?: string } | null;
      if (on) { if (r?.ok && j?.users) setPeople(j.users); else setErr(j?.error ?? "The list could not be read."); }
    })();
    return () => { on = false; };
  }, []);
  const t = q.trim().toLowerCase();
  const shown = (people ?? []).filter((p) => !t || `${p.name} ${p.city ?? ""} ${p.role}`.toLowerCase().includes(t));
  const pick = async (p: Person) => {
    setStarting(p.id); setErr(null);
    try { const { appUser } = await startViewing(p.id, await bearer()); window.location.assign(firstAllowedPath(appUser as AppUser)); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); setStarting(null); }
  };
  return (
    <div data-testid="view-as-list" className="pb-[5px] pt-2">
      <div className="px-2 pb-[5px]">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people" aria-label="Search people" autoFocus data-testid="view-as-search"
          className="h-[30px] w-full rounded border border-[#dde5e1] px-2.5 text-[13px] text-[#163026] outline-none placeholder:text-[#96a59f] focus:border-[#82948d]" />
      </div>
      <div className="max-h-[320px] overflow-y-auto">
        {shown.map((p) => (
          <button key={p.id} type="button" role="menuitem" data-testid="view-as-person" disabled={starting != null} onClick={() => void pick(p)}
            className="flex h-8 w-full items-center justify-between gap-3 px-[13px] text-left text-sm text-[#163026] hover:bg-[#e8f7ef] focus:bg-[#e8f7ef] focus:outline-none disabled:opacity-60">
            <span className="truncate">{p.name}</span>
            <span className="shrink-0 text-xs text-[#82948d]">{starting === p.id ? "Starting…" : p.city ?? p.role}</span>
          </button>
        ))}
        {people && !shown.length && <p className="px-[13px] py-1.5 text-xs text-[#82948d]">Nobody matches.</p>}
        {!people && !err && <p className="px-[13px] py-1.5 text-xs text-[#82948d]">Loading…</p>}
      </div>
      {err && <p className="px-[13px] py-1.5 text-xs text-[#a63a2b]" data-testid="view-as-error">{err}</p>}
    </div>
  );
}
