"use client";

// Resolution marks for the Reviews page — two ways a review can be "handled":
//   kind='replied'          → we answered the player (green "Replied").
//   kind='no_reply_needed'  → deliberately nothing to answer (neutral chip),
//                             optional short note for the reason.
//   (no row)                → still open; the only state counted as owed.
//
// Stored in review_replies (0089, 0093), keyed by the review's api_id (PK: one mark per review, so a
// double-click can't duplicate). Read and written through /api/reviews/replies since 2027-01-02: this
// page is open to one-city accounts, and the table carries every city's marks. Optimistic writes;
// replied_at is a server default, never a browser timestamp.

import { readStaff } from "@/lib/staffClient";
import { useCallback, useEffect, useState } from "react";
import { supabase } from "./supabase";
import { useAuth } from "./useAuth";

export type MarkKind = "replied" | "no_reply_needed";
export type ReplyMark = {
  byId: string;
  by: string;
  on: string;
  kind: MarkKind;
  note: string | null;
};

export type ReviewRepliesState = {
  replies: Map<number, ReplyMark>;
  enabled: boolean; // false → review_replies table missing (pre-0089)
  noReplyNeededEnabled: boolean; // false → kind column missing (pre-0093)
  loading: boolean;
};

async function call(method: "GET" | "POST" | "DELETE", body?: unknown): Promise<Response> {
  const { data } = await supabase.auth.getSession();
  return fetch("/api/reviews/replies", { method, headers: { Authorization: `Bearer ${data.session?.access_token ?? ""}`, ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
}

export function useReviewReplies() {
  const { appUser } = useAuth();
  const [state, setState] = useState<ReviewRepliesState>({
    replies: new Map(),
    enabled: true,
    noReplyNeededEnabled: true,
    loading: true,
  });
  const [writeError, setWriteError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await call("GET").catch(() => null);
    if (!res?.ok) { setState({ replies: new Map(), enabled: false, noReplyNeededEnabled: false, loading: false }); return; }
    const rows = ((await res.json()) as { replies: Record<string, unknown>[] }).replies;

    const ids = [...new Set(rows.map((r) => r.replied_by as string))];
    const names = new Map<string, string>();
    if (ids.length) {
      for (const u of await readStaff().catch(() => [])) if (u.full_name || u.email) names.set(u.id, u.full_name || u.email);
    }
    const m = new Map<number, ReplyMark>();
    for (const r of rows) {
      m.set(Number(r.review_id), {
        byId: r.replied_by as string,
        by: names.get(r.replied_by as string) || "Admin",
        on: String(r.replied_at).slice(0, 10),
        kind: (r.kind as MarkKind) ?? "replied",
        note: (r.note as string | null) ?? null,
      });
    }
    setState({ replies: m, enabled: true, noReplyNeededEnabled: true, loading: false });
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Set one review to a resolved state. Optimistic; reverts + reloads on error.
  // Insert-from-open only (the UI shows the two actions only when there is no
  // mark), so an upsert with ignoreDuplicates makes a double-click a no-op rather
  // than a PK-conflict error. replied_at is the server default — never sent.
  const setMark = useCallback(
    async (reviewId: number, kind: MarkKind, note?: string) => {
      if (!appUser?.id) return;
      const optimistic = new Map(state.replies);
      optimistic.set(reviewId, {
        byId: appUser.id,
        by: appUser.full_name || appUser.email,
        on: new Date().toISOString().slice(0, 10), // optimistic display only; server stamps the row
        kind,
        note: note?.trim() ? note.trim() : null,
      });
      setState((s) => ({ ...s, replies: optimistic }));
      setWriteError(null);

      const res = await call("POST", { reviewId, kind, note: note?.trim() || null }).catch(() => null);
      if (!res?.ok) {
        setWriteError("Couldn’t save that mark — it was undone. You may not have permission.");
        void load();
      }
    },
    [appUser, state.replies, load],
  );

  // Undo any mark → back to open. Attribution of the undo is the delete itself.
  const clear = useCallback(
    async (reviewId: number) => {
      if (!appUser?.id) return;
      const optimistic = new Map(state.replies);
      optimistic.delete(reviewId);
      setState((s) => ({ ...s, replies: optimistic }));
      setWriteError(null);
      const res = await call("DELETE", { reviewId }).catch(() => null);
      if (!res?.ok) {
        setWriteError("Couldn’t undo that mark — it was restored. You may not have permission.");
        void load();
      }
    },
    [appUser, state.replies, load],
  );

  return { ...state, setMark, clear, reload: load, error: writeError, clearError: () => setWriteError(null) };
}
