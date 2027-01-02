"use client";
import { useEffect, useMemo, useState } from "react";
import { supabase } from "./supabase";
import { unpackHistory, type CancelHistory } from "./cancelHistory";

const kept = new Map<string, Promise<CancelHistory>>();
function read(key: string): Promise<CancelHistory> {
  const had = kept.get(key); if (had) return had;
  const p = (async () => {
    const { data } = await supabase.auth.getSession();
    const r = await fetch(`/api/matchops/cancel-history?${key}`, { headers: { Authorization: `Bearer ${data.session?.access_token ?? ""}` } });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
    return j as CancelHistory;
  })();
  kept.set(key, p); p.catch(() => kept.delete(key));
  return p;
}

/** Match slots between two dates (YYYY-MM-DD), for one city (a cockpit name) or all. Null dates: nothing is read yet. */
export function useCancelHistory(from: string | null, to: string | null, city: string | null = null) {
  const key = from && to ? new URLSearchParams({ from, to, ...(city ? { city } : {}) }).toString() : null;
  const [s, setS] = useState<{ key: string | null; data: CancelHistory | null; error: string | null }>({ key: null, data: null, error: null });
  useEffect(() => {
    if (!key) return;
    let on = true;
    read(key).then((data) => on && setS({ key, data, error: null }), (e) => on && setS({ key, data: null, error: e instanceof Error ? e.message : String(e) }));
    return () => { on = false; };
  }, [key]);
  const now = s.key === key ? s : null;
  const lists = useMemo(() => unpackHistory(now?.data?.slots ?? []), [now?.data]);
  const aliases = useMemo(() => new Map(now?.data?.aliases ?? []), [now?.data]);
  return { ...lists, aliases, loading: !now, error: now?.error ?? null };
}
