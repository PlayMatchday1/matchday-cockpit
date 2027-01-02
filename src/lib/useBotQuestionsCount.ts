"use client";

// The Match Ops "Bot Questions" rail badge: bot questions nobody has answered yet (0277). Admins only.
// Same polling contract as useDisputesCount: 60 s timer + tab focus, a failure keeps the last value and
// never throws, and the rail hides the badge at zero (0 before 0277 is applied).

import { pollWhileVisible } from "@/lib/pollWhileVisible";
import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { sharedFetch } from "@/lib/sharedBadgeFetch";
import { useAuth, isOpsAdmin } from "@/lib/useAuth";

const POLL_MS = 60_000;

export function useBotQuestionsCount(): number {
  const { appUser } = useAuth();
  const enabled = isOpsAdmin(appUser);
  const [count, setCount] = useState(0);

  const refetch = useCallback(async (force = false) => {
    if (!enabled) { setCount(0); return; }
    try {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (!token) return;
      const json = await sharedFetch("bot-questions:count", async () => {
        const res = await fetch("/api/crm/bot-questions/count", { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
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
