"use client";

// useVeoReviewCount — the number of Veo items in the review queue, for the
// "Automated posts" button badge on Match Chats. Reads the SAME number the Veo
// page's Needs you tab shows (/api/veo/recent → counts.needs), scoped the same way.
// IT USED TO READ /api/veo → queue.length, and /api/veo stopped returning a queue
// when it became the Master Schedule week (df3fc5e), so the badge sat at 0. Fails safe to 0 (non-admins get 403 → no badge). Refetches on
// mount and on tab focus.

import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";

export function useVeoReviewCount(): number {
  const [count, setCount] = useState(0);

  const refetch = useCallback(async () => {
    try {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (!token) return;
      const res = await fetch("/api/veo/recent?tab=needs&limit=1", {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      if (!res.ok) return; // 403 for non-admins etc. → keep 0
      const json = (await res.json()) as { counts?: { needs?: number } };
      if (typeof json.counts?.needs === "number") setCount(json.counts.needs);
    } catch {
      // keep last value
    }
  }, []);

  useEffect(() => {
    void refetch();
    const onVisible = () => {
      if (document.visibilityState === "visible") void refetch();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refetch]);

  return count;
}
