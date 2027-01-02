"use client";

// useCrmUnreadCount — total unread customer-chat threads for the current
// viewer, for the "Chats" nav badge.
//
// POLLING ONLY — no Supabase realtime. A prior attempt mounted realtime
// channels in the global nav (TopNav + MobileBottomNav) with a duplicate
// channel name and no error isolation; it took down every page. This hook
// deliberately uses NO supabase.channel() — it refetches on a 30s timer
// and on tab focus. Every failure path returns 0 / keeps the last value
// and never throws, so the badge can fail without affecting the page.
// Returns 0 for non-admins (the consumer hides the badge at 0).

import { pollWhileVisible } from "@/lib/pollWhileVisible";
import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { freshAccessToken } from "@/lib/crmSession";
import { sharedFetch } from "@/lib/sharedBadgeFetch";
import { useAuth, isOpsAdmin } from "@/lib/useAuth";

const POLL_MS = 30_000;
const HIDDEN_MS = 5 * 60_000; // the tab icon\'s dot and the app icon keep moving while the tab is behind

export function useCrmUnreadCount(): number {
  const { appUser } = useAuth();
  const isAdmin = isOpsAdmin(appUser);
  const userId = appUser?.id ?? null;
  const [count, setCount] = useState(0);

  const refetch = useCallback(async (force = false) => {
    if (!isAdmin || !userId) {
      setCount(0);
      return;
    }
    try {
      const token = await freshAccessToken();
      if (!token) return;
      /* SHARED. TopNav and useFaviconUnreadDot both want this number and both used to fetch it.
       * sharedFetch collapses concurrent callers into one request; a non-OK still leaves the count
       * alone, because the throw below is caught by this function's own catch. */
      const json = await sharedFetch("crm:unread", async () => {
        const res = await fetch("/api/crm/threads/unread-count", {
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        // Non-OK (including a forced 500) → leave the count as-is. No throw
        // reaches the badge; the next poll reconciles.
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json()) as { count?: number };
      }, force);
      if (typeof json.count === "number" && Number.isFinite(json.count)) {
        setCount(Math.max(0, json.count));
      }
    } catch {
      // Network / parse / anything else — keep the current count silently.
    }
  }, [isAdmin, userId]);

  // Initial fetch + 30s polling. Cleared on unmount / identity change.
  useEffect(() => {
    if (!isAdmin || !userId) {
      setCount(0);
      return;
    }
    void refetch();
    const stop = pollWhileVisible(() => void refetch(), POLL_MS, HIDDEN_MS);
    return () => stop();
  }, [isAdmin, userId, refetch]);

  // Snap back when a backgrounded tab regains focus.
  useEffect(() => {
    function onVisible() {
      if (document.visibilityState === "visible") void refetch();
    }
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refetch]);

  return count;
}
