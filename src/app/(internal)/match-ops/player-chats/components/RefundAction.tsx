"use client";

// THE ONE BUTTON LEFT FROM THE SUGGESTED REPLY BOX (Ryan, 2026-11-29: the box is gone). A membership
// refund the rule says is eligible (playbook rule 22) still needs a person with EDIT MEMBERSHIPS to press
// it: there is no other refund button in Clubhouse. It runs the same /ai-draft/action write as before,
// then puts the "we've refunded" reply in the box. It never sends: Send stays the one path out.

import { useState } from "react";
import { fmtUsd } from "@/lib/creditsModel";
import { freshAccessToken } from "@/lib/crmSession";

export default function RefundAction({ threadId, refund, onFilled }: {
  threadId: string;
  refund: { draft_id: string; amount_cents: number | null };
  onFilled: (text: string, draftId: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [done, setDone] = useState(false);
  const press = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const token = await freshAccessToken();
      if (!token) throw new Error("No active session.");
      const res = await fetch(`/api/crm/threads/${threadId}/ai-draft/action`, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ draft_id: refund.draft_id }),
      });
      const j = (await res.json().catch(() => ({}))) as { ok?: boolean; text?: string; message?: string; error?: string };
      if (j.ok === true && typeof j.text === "string") {
        setDone(true);
        setMsg({ ok: true, text: j.message ?? "Refunded. Nothing sent yet, press Send." });
        onFilled(j.text, refund.draft_id);
      } else {
        setMsg({ ok: false, text: j.message ?? j.error ?? `The refund didn't go through (HTTP ${res.status}). Nothing was sent.` });
      }
    } catch (e) {
      setMsg({ ok: false, text: `The refund didn't go through (${e instanceof Error ? e.message : "error"}). Nothing was sent.` });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-testid="crm-refund-action" className="flex flex-wrap items-center gap-[10px] rounded-[10px] border border-[#e3e3db] bg-[#f7f7f3] px-3 py-2 text-[12px] text-[#13241d]">
      <span className="font-semibold">Membership refund eligible: {fmtUsd(refund.amount_cents ?? 0)}</span>
      {!done && (
        <button type="button" onClick={() => void press()} disabled={busy}
          className="rounded-[8px] bg-[#0e3b2c] px-3 py-[5px] text-[12px] font-semibold text-white disabled:opacity-50">
          {busy ? "Refunding…" : `Refund ${fmtUsd(refund.amount_cents ?? 0)} and end membership`}
        </button>
      )}
      {msg && <span className={msg.ok ? "text-[#0e3b2c]" : "font-semibold text-[#a82a18]"}>{msg.text}</span>}
    </div>
  );
}
