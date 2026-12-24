import "server-only";
// Disputes page: "Stage in Stripe" (Ryan, 2026-12-16). The ONLY Stripe write in the Clubhouse's dispute code.
//
//   - submit is ALWAYS false. Nothing here can submit evidence to the bank: staff review the draft in
//     Stripe and click Submit there. There is no code path that sends submit: true.
//   - ONE staging per click: an in-process lock per dispute refuses a second click while one runs, and
//     nothing retries (maxNetworkRetries: 0 on every call). The files are uploaded first, one at a time,
//     then ONE disputes.update carries the text fields that changed and every file field.
//   - THE DIFF IS THE REQUEST BODY: a text field equal to what Stripe holds is not sent; a field Stripe holds
//     that the packet does not fill is not touched (never cleared), with ONE exception (Ryan, 2026-12-17): a file
//     field OUR latest staging filled that the plan now leaves out (a record toggled off) is cleared in the same
//     update, so the draft matches the plan. Stripe's own fields are still never cleared.
//   - Through recordWrite (change_log): who, which dispute, which fields, how many files. Never the
//     evidence, never an IP, never a message body.
//   - A 2xx is not trusted: the dispute is read back and each sent field compared. LANDED only when every
//     field Stripe now holds equals what was sent.
//   - Stripe's own hosts are fixed in its SDK (api.stripe.com, files.stripe.com); the MatchDay host guard
//     does not apply here. The dispute must be on our list (US account, last year) before anything is sent.

import Stripe from "stripe";
import { randomUUID } from "node:crypto";
import { getStripe } from "@/lib/stripePayments";
import { recordWrite, supabaseLogStore } from "@/lib/changeLog";
import { STAGE_SOURCE, WITHDRAW_SOURCE, stagedState, type Staged } from "@/lib/disputeStaged";
import { diffEvidence, textFieldLabel, fileFieldLabel, isFileField, lockOf, type StripeEvidenceNow, type DiffRow } from "@/lib/disputePacketModel";
import type { Packet } from "@/lib/disputePacket";

export type StripeDisputeNow = {
  id: string; status: string; dueBy: string | null; pastDue: boolean; submissionCount: number; hasEvidence: boolean;
  evidence: StripeEvidenceNow; brand: string | null; submissionMethod: string | null;
};

const FILE_KEYS = ["cancellation_policy", "customer_communication", "customer_signature", "duplicate_charge_documentation",
  "receipt", "refund_policy", "service_documentation", "shipping_documentation", "uncategorized_file"];

export function flatten(d: Stripe.Dispute): StripeDisputeNow {
  const ev: StripeEvidenceNow = {};
  for (const [k, v] of Object.entries(d.evidence ?? {})) {
    if (v == null || v === "") continue;
    if (typeof v === "string") ev[k] = v;
    else if (typeof v === "object" && "id" in (v as object) && FILE_KEYS.includes(k)) ev[k] = String((v as { id: string }).id);
  }
  const pmd = (d as unknown as { payment_method_details?: { card?: { brand?: string } } }).payment_method_details;
  return {
    id: d.id, status: d.status, dueBy: d.evidence_details?.due_by ? new Date(d.evidence_details.due_by * 1000).toISOString() : null,
    pastDue: !!d.evidence_details?.past_due, submissionCount: d.evidence_details?.submission_count ?? 0,
    hasEvidence: !!d.evidence_details?.has_evidence, evidence: ev, brand: pmd?.card?.brand ?? null,
    // Not in this SDK's types; read raw (docs.stripe.com/api/disputes/object).
    submissionMethod: (d as unknown as { intended_submission_method?: string | null }).intended_submission_method ?? null,
  };
}

const nowCache = new Map<string, { at: number; value: StripeDisputeNow }>();
/** The dispute as Stripe holds it now. Cached 30 s for the page; `fresh` for the write path. */
export async function readStripeDispute(id: string, fresh = false): Promise<StripeDisputeNow> {
  const hit = nowCache.get(id);
  if (!fresh && hit && Date.now() - hit.at < 30_000) return hit.value;
  const d = await getStripe().disputes.retrieve(id, {}, { maxNetworkRetries: 0 });
  const value = flatten(d);
  nowCache.set(id, { at: Date.now(), value });
  return value;
}

export type HeldFile = { field: string; fileId: string; filename: string | null; sizeBytes: number | null; type: string | null; error?: string };
/** File details for each file field Stripe holds. One read at a time, no retries. */
export async function readHeldFiles(ev: StripeEvidenceNow): Promise<HeldFile[]> {
  const out: HeldFile[] = [];
  for (const [field, id] of Object.entries(ev)) {
    if (!id || !FILE_KEYS.includes(field)) continue;
    try {
      const f = await getStripe().files.retrieve(id, {}, { maxNetworkRetries: 0 });
      out.push({ field, fileId: id, filename: f.filename ?? null, sizeBytes: f.size ?? null, type: f.type ?? null });
    } catch (e) {
      out.push({ field, fileId: id, filename: null, sizeBytes: null, type: null, error: e instanceof Error ? noKey(e.message).slice(0, 120) : "unreadable" });
    }
  }
  return out;
}

export function planDiff(now: StripeDisputeNow, pk: Packet, ours: string[] = []): { rows: DiffRow[]; kept: string[] } {
  return diffEvidence(now.evidence, pk.text, pk.files, ours);
}

const running = new Set<string>();

export type StageResult = {
  outcome: "landed" | "failed" | "notapplied" | "unknown";
  logged: boolean;
  error?: string;
  sent: string[];
  /** File fields our earlier staging filled that this plan leaves out, cleared in the same update. */
  cleared?: string[];
  fileCount: number;
  readback: StripeDisputeNow | null;
  files: HeldFile[];
};

// stripe-node 22.1.0 does not multipart-encode files.create: it labels the body multipart/form-data but sends
// it form-encoded (file[data][0]=37&...), and Stripe answers "Invalid request (check your POST parameters)".
// Measured 2026-12-16 with a capturing httpClient; the first real staging of papi Ade failed on it, nothing
// uploaded. So the upload is posted here as real multipart. Fixed host, one try, no retries; the key goes only in
// the Authorization header and never into an error.
/** Stripe's errors can name the API key (masked, e.g. rk_live_...abcd). No key text goes in our errors or logs. */
const noKey = (m: string) => m.replace(/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9._]*/g, "[API key]");
const FILES_URL = "https://files.stripe.com/v1/files";
async function uploadEvidenceFile(pdf: Uint8Array, name: string): Promise<string> {
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key) throw new Error("STRIPE_SECRET_KEY is not set");
  const form = new FormData();
  form.append("purpose", "dispute_evidence");
  form.append("file", new Blob([Buffer.from(pdf)], { type: "application/pdf" }), name);
  const r = await fetch(FILES_URL, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Stripe-Version": Stripe.API_VERSION }, body: form, cache: "no-store" });
  const j = (await r.json().catch(() => null)) as { id?: unknown; error?: { message?: unknown } } | null;
  if (r.ok && typeof j?.id === "string" && j.id.startsWith("file_")) return j.id;
  const msg = `File upload (${name}): ${r.status} ${typeof j?.error?.message === "string" ? noKey(j.error.message).slice(0, 300) : "no message"}`;
  const e = new Error(msg);
  // A 4xx is a definite refusal (FAILED); anything else stays NO ANSWER.
  if (r.status >= 400 && r.status < 500) e.name = "WriteFailedError";
  throw e;
}

export async function stageInStripe(pk: Packet, actor: { name: string; email: string }, verdict: { label: string; notFightConfirmed: boolean }): Promise<StageResult> {
  const id = pk.detail.row.id;
  if (running.has(id)) return { outcome: "failed", logged: false, error: "A staging for this dispute is already running. Wait for it.", sent: [], fileCount: 0, readback: null, files: [] };
  running.add(id);
  try {
    const now = await readStripeDispute(id, true);
    const lock = lockOf(now);
    if (lock.locked) return { outcome: "failed", logged: false, error: lock.why, sent: [], fileCount: 0, readback: now, files: [] };
    // File fields our latest staging sent that this plan no longer fills, and Stripe still holds: cleared.
    const prev = (await stagedState([id])).get(id) ?? null;
    const { rows } = planDiff(now, pk, prev?.fields ?? []);
    const dropped = rows.filter((r) => r.action === "remove").map((r) => r.field);
    const textSend: Record<string, string> = {};
    for (const r of rows) if (r.kind === "text" && r.action !== "same") textSend[r.field] = pk.text[r.field];
    const fileFields = pk.files.map((f) => f.field);
    const sentFields = [...Object.keys(textSend), ...fileFields];
    // Field NAMES only: which fields held something before we wrote. Withdraw clears what we sent, and says
    // which of those had Stripe's own text first (that text cannot be put back).
    const replaced = sentFields.filter((f) => !!now.evidence[f]);
    if (!sentFields.length && !dropped.length) return { outcome: "failed", logged: false, error: "Nothing to change: Stripe already holds this packet.", sent: [], fileCount: 0, readback: now, files: [] };

    const stripe = getStripe();
    const uploaded: Record<string, string> = {};
    let last: StripeDisputeNow | null = null;
    const res = await recordWrite({
      env: "production", source: STAGE_SOURCE, actorName: actor.name, actorEmail: actor.email, saveId: randomUUID(),
      matchId: null, matchName: null, method: "POST", path: `stripe:disputes/${id}`,
      body: { disputeId: id, submit: false, fields: sentFields, replaced, ...(dropped.length ? { cleared: dropped } : {}), fileCount: fileFields.length, verdict: verdict.label, notFightConfirmed: verdict.notFightConfirmed },
      keys: [], label: (k) => k,
      changes: sentFields.map((f) => ({ key: f, field: isFileField(f) ? `File: ${fileFieldLabel(f)}` : textFieldLabel(f),
        before: now.evidence[f] ? (isFileField(f) ? "a file" : "text") : "empty", after: isFileField(f) ? "new file (draft)" : "new text (draft)" })).concat(
        dropped.map((f) => ({ key: f, field: `File: ${fileFieldLabel(f)}`, before: "a file", after: "empty (left out of the plan)" }))),
      applied: () => {
        if (!last) return "unknown";
        const ok = sentFields.filter((f) => (isFileField(f) ? last!.evidence[f] === uploaded[f] : last!.evidence[f] === textSend[f]))
          .concat(dropped.filter((f) => !last!.evidence[f]));
        const all = sentFields.length + dropped.length;
        return ok.length === all ? true : ok.length === 0 ? false : "unknown";
      },
    }, {
      // A read that fails leaves `last` null, so the verdict is UNKNOWN rather than NOT APPLIED.
      readResource: async () => { last = null; last = await readStripeDispute(id, true); return { ...last.evidence }; },
      write: async () => { try {
        for (const f of pk.files) {
          uploaded[f.field] = await uploadEvidenceFile(f.pdf, `${f.field}.pdf`);
        }
        return await stripe.disputes.update(id, { evidence: { ...textSend, ...uploaded, ...Object.fromEntries(dropped.map((f) => [f, ""])) } as Stripe.DisputeUpdateParams.Evidence, submit: false }, { maxNetworkRetries: 0 });
      } catch (e) {
        // A 4xx from Stripe is a definite refusal: FAILED. Anything else (network, 5xx) stays NO ANSWER.
        const code = e instanceof Stripe.errors.StripeError ? e.statusCode ?? 0 : 0;
        if (code >= 400 && code < 500) { const w = new Error(noKey(e instanceof Error ? e.message : String(e))); w.name = "WriteFailedError"; throw w; }
        throw e;
      } },
      now: () => new Date().toISOString(),
    }, supabaseLogStore());
    const err = res.error ? `Stripe said: ${noKey(res.error.message).slice(0, 300)}` : undefined;
    const readback = last as StripeDisputeNow | null;
    const files = readback ? await readHeldFiles(readback.evidence) : [];
    return { outcome: res.outcome, logged: res.logged, error: err, sent: sentFields, cleared: dropped, fileCount: Object.keys(uploaded).length, readback, files };
  } finally {
    running.delete(id);
  }
}

export type WithdrawResult = { outcome: StageResult["outcome"]; logged: boolean; error?: string; cleared: string[]; readback: StripeDisputeNow | null; files: HeldFile[] };

/**
 * "Withdraw draft": clear, in ONE disputes.update (submit false), every evidence field our latest staging sent.
 * Stripe unsets a field given an empty string. Fields Stripe had filled itself before we replaced them are cleared
 * too (we never stored their values: they carry the player's name, email, IP and address). Change-logged with the
 * field names, then read back: LANDED only when every cleared field reads empty.
 */
export async function withdrawDraft(id: string, staged: Staged, actor: { name: string; email: string }): Promise<WithdrawResult> {
  if (running.has(id)) return { outcome: "failed", logged: false, error: "A Stripe write for this dispute is already running. Wait for it.", cleared: [], readback: null, files: [] };
  running.add(id);
  try {
    const now = await readStripeDispute(id, true);
    const lock = lockOf({ ...now, submissionMethod: null });
    if (lock.locked) return { outcome: "failed", logged: false, error: lock.why, cleared: [], readback: now, files: [] };
    const cleared = staged.fields.filter((f) => !!now.evidence[f]);
    if (!cleared.length) return { outcome: "failed", logged: false, error: "Stripe holds none of the fields we staged. Nothing to withdraw.", cleared: [], readback: now, files: [] };
    const send: Record<string, string> = Object.fromEntries(cleared.map((f) => [f, ""]));
    let last: StripeDisputeNow | null = null;
    const res = await recordWrite({
      env: "production", source: WITHDRAW_SOURCE, actorName: actor.name, actorEmail: actor.email, saveId: randomUUID(),
      matchId: null, matchName: null, method: "POST", path: `stripe:disputes/${id}`,
      body: { disputeId: id, submit: false, cleared, stagedAt: staged.at },
      keys: [], label: (k) => k,
      changes: cleared.map((f) => ({ key: f, field: isFileField(f) ? `File: ${fileFieldLabel(f)}` : textFieldLabel(f), before: isFileField(f) ? "a file" : "text", after: "empty" })),
      applied: () => {
        if (!last) return "unknown";
        const ok = cleared.filter((f) => !last!.evidence[f]);
        return ok.length === cleared.length ? true : ok.length === 0 ? false : "unknown";
      },
    }, {
      readResource: async () => { last = null; last = await readStripeDispute(id, true); return { ...last.evidence }; },
      write: async () => { try {
        return await getStripe().disputes.update(id, { evidence: send as Stripe.DisputeUpdateParams.Evidence, submit: false }, { maxNetworkRetries: 0 });
      } catch (e) {
        const code = e instanceof Stripe.errors.StripeError ? e.statusCode ?? 0 : 0;
        if (code >= 400 && code < 500) { const w = new Error(noKey(e instanceof Error ? e.message : String(e))); w.name = "WriteFailedError"; throw w; }
        throw e;
      } },
      now: () => new Date().toISOString(),
    }, supabaseLogStore());
    const readback = last as StripeDisputeNow | null;
    return { outcome: res.outcome, logged: res.logged, error: res.error ? `Stripe said: ${noKey(res.error.message).slice(0, 300)}` : undefined, cleared, readback, files: readback ? await readHeldFiles(readback.evidence) : [] };
  } finally {
    running.delete(id);
  }
}
