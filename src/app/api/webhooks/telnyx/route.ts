// POST /api/webhooks/telnyx — inbound SMS webhook for the CRM MVP.
//
// Flow:
//   1. Read raw body + verify Ed25519 signature via Telnyx SDK
//      (TELNYX_PUBLIC_KEY = base64 key from Mission Control).
//   2. Parse the event. Only `message.received` is handled; everything
//      else (DLRs, status updates) gets a 200 and is ignored.
//   3. Normalize the `from.phone_number` to E.164. If
//      libphonenumber rejects it, log and return 200 — do NOT create
//      a thread, do NOT 4xx (Telnyx would retry indefinitely).
//   4. Match mdapi_users by phone_number: try E.164 first, fall back
//      to bare 10-digit national (mdapi_users.phone_number is a mix
//      of both shapes). Tiebreak by NEWEST created_at (the code below;
//      this line said "oldest" until 2026-10-21 and was wrong). If >1
//      candidate, set match_ambiguous=true on the thread so the UI
//      can flag it.
//   5. Upsert crm_threads keyed on phone_number. Insert crm_messages
//      with direction=inbound, telnyx_message_id (deduped by partial
//      unique index — replays are a no-op). Update thread
//      last_message_at + last_message_preview (first 80 chars).
//   6. Return 200 fast.
//   7. After the answer has gone, a stored message is sent on to the
//      backend so it can record STOP and START (src/lib/telnyxForward).
//      Off when BACKEND_TELNYX_WEBHOOK_URL is empty.
//
// Auth: signature verification is the ONLY auth — no bearer header,
// no shared secret beyond the public key. Reject with 401 on any
// signature failure.
//
// Logging: every hit is logged to console for the first week so we
// can see what is actually flowing. Format: "[crm:webhook] ...".

import { TelnyxWebhook, TelnyxWebhookVerificationError } from "telnyx";
import { createClient } from "@supabase/supabase-js";
import { after } from "next/server";
import { normalizePhone, toNationalDigits } from "@/lib/phone";
import { accountCityCode } from "@/lib/crmThreadCity";
import { notifyInboundChatMessage } from "@/lib/crmPushNotify";
import { writeThreadStatusLog } from "@/lib/crmThreadStatus";
import { forwardTelnyxWebhook } from "@/lib/telnyxForward";

export const runtime = "nodejs";
export const maxDuration = 10;

// Shape of the Telnyx inbound webhook (just the fields we read).
// Full schema:
// https://developers.telnyx.com/api/messaging/webhooks
type TelnyxInboundEvent = {
  data?: {
    event_type?: string;
    id?: string;
    payload?: {
      id?: string;
      text?: string;
      from?: { phone_number?: string };
    };
  };
};

const PREVIEW_LIMIT = 80;

export async function POST(req: Request) {
  const startedAt = Date.now();

  const publicKey = process.env.TELNYX_PUBLIC_KEY;
  if (!publicKey) {
    console.error("[crm:webhook] TELNYX_PUBLIC_KEY not configured");
    return Response.json({ error: "Server not configured" }, { status: 500 });
  }

  // Read once as text — the SDK verifies against the raw payload string,
  // so we cannot use req.json() here.
  const raw = await req.text();

  // Convert Headers to Record for the SDK's verify method.
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => {
    headers[k] = v;
  });

  try {
    const verifier = new TelnyxWebhook(publicKey);
    await verifier.verify(raw, headers);
  } catch (err) {
    if (err instanceof TelnyxWebhookVerificationError) {
      console.warn("[crm:webhook] signature verification failed", err.message);
      return Response.json({ error: "Invalid signature" }, { status: 401 });
    }
    console.error("[crm:webhook] verify threw unexpected error", err);
    return Response.json({ error: "Verification error" }, { status: 401 });
  }

  let evt: TelnyxInboundEvent;
  try {
    evt = JSON.parse(raw) as TelnyxInboundEvent;
  } catch {
    console.warn("[crm:webhook] payload not JSON");
    return Response.json({ error: "Bad payload" }, { status: 400 });
  }

  const eventType = evt.data?.event_type ?? "(none)";
  const eventId = evt.data?.id ?? "(none)";
  console.log(`[crm:webhook] hit event=${eventType} id=${eventId}`);

  // Telnyx sends many event types (message.sent, message.finalized,
  // message.failed). Phase 0 only cares about inbound — silently 200
  // the rest so Telnyx doesn't retry.
  if (eventType !== "message.received") {
    return Response.json({ ok: true, ignored: eventType }, { status: 200 });
  }

  const payload = evt.data?.payload;
  const fromRaw = payload?.from?.phone_number ?? "";
  const body = payload?.text ?? "";
  const telnyxMessageId = payload?.id ?? null;

  const phone = normalizePhone(fromRaw);
  if (!phone) {
    console.warn(
      `[crm:webhook] dropped: unparseable from=${JSON.stringify(fromRaw)}`,
    );
    // 200 so Telnyx doesn't retry — there's nothing actionable.
    return Response.json({ ok: true, dropped: "bad-phone" }, { status: 200 });
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceKey) {
    console.error("[crm:webhook] Supabase env not configured");
    return Response.json({ error: "Server not configured" }, { status: 500 });
  }
  const sb = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // ---------------- match against mdapi_users ----------------
  // Two candidate keys: E.164 ("+15125550123") and bare national
  // ("5125550123"). Order by created_at DESC — newest signup wins.
  //
  // NEWEST WINS IS A GUESS, NOT A FACT (measured 2026-10-21). This comment used to say duplicates
  // are "historical artifacts" and the newest row is "always the right active account". On the 20
  // phones then on two accounts, the account that booked most recently was the newest in 12 and the
  // OLDEST in 8, and the two accounts had different first names in 11: family phones, two live
  // people. Newest-wins stays because it is the better of the two tiebreaks and changing it would
  // move 18 existing links. What makes it safe is that a shared phone is not trusted: Claude drafts
  // ask for the account's phone number until a person confirms the account with "Link to account"
  // (crm_threads.account_confirmed_at, migration 0228). match_ambiguous means "we don't know which
  // player this is" until then.
  const candidates: { id: number }[] = [];
  const national = toNationalDigits(phone);

  const e164Hit = await sb
    .from("mdapi_users")
    .select("id, created_at")
    .eq("phone_number", phone)
    .order("created_at", { ascending: false });
  if (!e164Hit.error && e164Hit.data) {
    for (const r of e164Hit.data) candidates.push({ id: r.id as number });
  }

  if (national) {
    const natHit = await sb
      .from("mdapi_users")
      .select("id, created_at")
      .eq("phone_number", national)
      .order("created_at", { ascending: false });
    if (!natHit.error && natHit.data) {
      for (const r of natHit.data) {
        // Dedupe in case a user appears in both lookups (unlikely
        // but safe).
        if (!candidates.find((c) => c.id === r.id)) {
          candidates.push({ id: r.id as number });
        }
      }
    }
  }

  const playerId = candidates[0]?.id ?? null;
  const ambiguous = candidates.length > 1;
// THE THREAD'S CITY at the first link (0250): the one account's city. Several accounts on the number:
// no city here, the draft or a person sets it. A failed read sets nothing and never fails the webhook.
  const linkCity = playerId != null && !ambiguous ? await accountCityCode(sb, playerId) : null;

  // ---------------- upsert thread ----------------
  const preview = body.slice(0, PREVIEW_LIMIT);
  const nowIso = new Date().toISOString();

  // Read-then-update because we need different update behavior for
  // existing vs new rows: existing threads shouldn't have their
  // player_id silently flipped to null on a future unmatched lookup
  // (e.g. a temporary mdapi_users sync gap).
  const existing = await sb
    .from("crm_threads")
    .select("id, player_id, match_ambiguous, status, city_code")
    .eq("phone_number", phone)
    .eq("channel", "sms")
    .maybeSingle();

  let threadId: string;
  let didAutoReopen = false;
  if (existing.error && existing.error.code !== "PGRST116") {
    console.error("[crm:webhook] thread lookup failed", existing.error);
    return Response.json({ error: "DB error" }, { status: 500 });
  }

  if (existing.data) {
    threadId = existing.data.id as string;
    const patch: Record<string, unknown> = {
      last_message_at: nowIso,
      last_message_preview: preview,
      // Inbound = customer spoke last → thread now awaits our reply.
      last_message_direction: "inbound",
      last_message_is_template: false,
    };
    // Only flip player_id if the thread was previously unlinked and
    // we now have a candidate. Never overwrite a known player.
    if (existing.data.player_id == null && playerId != null) {
      patch.player_id = playerId;
      if (linkCity && existing.data.city_code == null) { patch.city_code = linkCity; patch.city_source = "account"; }
    }
    // Sticky once true: once ambiguous, stays ambiguous until corp
    // resolves it (no UI for that in MVP — column carries the flag).
    if (ambiguous && !existing.data.match_ambiguous) {
      patch.match_ambiguous = true;
    }
    // Auto-reopen: a customer replying on a closed thread pulls it
    // back into the Open inbox so the reply is never lost in the
    // closed archive. Star state is independent and untouched.
    if (((existing.data.status as string | null) ?? "open") === "closed") {
      patch.status = "open";
      patch.closed_at = null;
      patch.closed_by_user_id = null;
      didAutoReopen = true;
    }
    const upd = await sb.from("crm_threads").update(patch).eq("id", threadId);
    if (upd.error) {
      console.error("[crm:webhook] thread update failed", upd.error);
      return Response.json({ error: "DB error" }, { status: 500 });
    }
    if (didAutoReopen) {
      await writeThreadStatusLog(sb, {
        threadId,
        action: "auto_reopen",
        performedByUserId: null,
      });
    }
  } else {
    const ins = await sb
      .from("crm_threads")
      .insert({
        phone_number: phone,
        player_id: playerId,
        match_ambiguous: ambiguous,
        ...(linkCity ? { city_code: linkCity, city_source: "account" } : {}),
        last_message_at: nowIso,
        last_message_preview: preview,
        // First message on a brand-new thread is inbound → awaiting.
        last_message_direction: "inbound",
        last_message_is_template: false,
      })
      .select("id")
      .single();
    if (ins.error || !ins.data) {
      console.error("[crm:webhook] thread insert failed", ins.error);
      return Response.json({ error: "DB error" }, { status: 500 });
    }
    threadId = ins.data.id as string;
  }

  // ---------------- insert inbound message ----------------
  const msgInsert = await sb.from("crm_messages").insert({
    thread_id: threadId,
    direction: "inbound",
    body,
    sent_at: nowIso,
    telnyx_message_id: telnyxMessageId,
  });
  if (msgInsert.error) {
    // 23505 = unique_violation on telnyx_message_id (replay).
    if (msgInsert.error.code === "23505") {
      console.log(
        `[crm:webhook] dedupe: telnyx_message_id=${telnyxMessageId} already stored`,
      );
      return Response.json({ ok: true, deduped: true }, { status: 200 });
    }
    console.error("[crm:webhook] message insert failed", msgInsert.error);
    return Response.json({ error: "DB error" }, { status: 500 });
  }

  // STOP and START for the backend. after() runs this once Telnyx has its answer, so a slow or
  // failed backend cannot hold up the chat or the 200. Only a message stored just now is sent on: a
  // repeat delivery returned above. The try is for after() itself; the forward never throws.
  try {
    after(() => forwardTelnyxWebhook({
      raw, signature: headers["telnyx-signature-ed25519"], timestamp: headers["telnyx-timestamp"], eventId,
    }));
  } catch {
    console.warn(`[crm:webhook] forward to backend, event=${eventId}: could not be scheduled`);
  }

  // Web Push fan-out. notifyInboundChatMessage self-bounds at 2s
  // internally so a slow push service can't stall the Telnyx ack.
  // Errors logged but never thrown — webhook ack must succeed
  // regardless.
  await notifyInboundChatMessage({
    threadId,
    phoneNumber: phone,
    playerId,
    body,
    mediaKind: null,
    mediaFilename: null,
    supabase: sb,
  });
  // The staff app's push is not sent here: it follows Needs a human, from the auto-send tick
  // (src/lib/appPushHuman).

  const elapsed = Date.now() - startedAt;
  console.log(
    `[crm:webhook] stored phone=${phone} player_id=${playerId ?? "-"} ambiguous=${ambiguous} candidates=${candidates.length} elapsed=${elapsed}ms`,
  );

  return Response.json(
    { ok: true, thread_id: threadId, ambiguous },
    { status: 200 },
  );
}
