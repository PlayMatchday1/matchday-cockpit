"use client";

// The Match Ops "Disputes" rail badge: Stripe disputes needing a response. Admins only (the route is
// authenticateAdmin). Served from the server's cached dispute list, so most polls are not a Stripe read.
// Same polling contract as usePartnerDashboardsCount: a timer while the tab is being looked at (5 min) + tab focus, a failure keeps the last
// value and never throws; the rail hides the badge at zero.

import { pollWhileVisible } from "@/lib/pollWhileVisible";
import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { sharedFetch } from "@/lib/sharedBadgeFetch";
import { useAuth, isOpsAdmin } from "@/lib/useAuth";

const POLL_MS = 5 * 60_000;

/** The badge number: disputes due in 3 days or less (shown red) when there are any, else every dispute needing a
 *  response (shown grey). Ryan, 2026-12-16. `urgent` says which one it is. */
export function useDisputesBadge(): { count: number; urgent: boolean } {
  const { appUser } = useAuth();
  const enabled = isOpsAdmin(appUser);
  const [v, setV] = useState({ count: 0, urgent: false });
  const refetch = useCallback(async (force = false) => {
    if (!enabled) { setV({ count: 0, urgent: false }); return; }
    try {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (!token) return;
      const json = await sharedFetch("disputes:count", async () => {
        const res = await fetch("/api/admin/disputes/count", { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json()) as { count?: number; urgent?: number };
      }, force);
      const urgent = typeof json.urgent === "number" && json.urgent > 0 ? json.urgent : 0;
      if (typeof json.count === "number" && Number.isFinite(json.count)) setV(urgent ? { count: urgent, urgent: true } : { count: Math.max(0, json.count), urgent: false });
    } catch { /* keep last value */ }
  }, [enabled]);
  useEffect(() => {
    if (!enabled) { setV({ count: 0, urgent: false }); return; }
    void refetch();
    const stop = pollWhileVisible(() => void refetch(), POLL_MS);
    const onVisible = () => { if (document.visibilityState === "visible") void refetch(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { stop(); document.removeEventListener("visibilitychange", onVisible); };
  }, [enabled, refetch]);
  return v;
}

export function useDisputesCount(): number {
  const { appUser } = useAuth();
  const enabled = isOpsAdmin(appUser);
  const [count, setCount] = useState(0);

  const refetch = useCallback(async (force = false) => {
    if (!enabled) { setCount(0); return; }
    try {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (!token) return;
      const json = await sharedFetch("disputes:count", async () => {
        const res = await fetch("/api/admin/disputes/count", { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json()) as { count?: number };
      }, force);
      if (typeof json.count === "number" && Number.isFinite(json.count)) setCount(Math.max(0, json.count));
    } catch {
      // keep last value silently
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) { setCount(0); return; }
    void refetch();
    const stop = pollWhileVisible(() => void refetch(), POLL_MS);
    const onVisible = () => { if (document.visibilityState === "visible") void refetch(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { stop(); document.removeEventListener("visibilitychange", onVisible); };
  }, [enabled, refetch]);

  return count;
}
