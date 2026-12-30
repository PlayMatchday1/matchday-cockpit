// POST /api/veo/inbound — ingest a Veo "ready to watch" email and either post
// the final video link into the matched match's Cockpit thread or file a
// review item. Called by the Google Apps Script running on the Gmail account
// (see scripts/veo-gmail-forwarder.gs).
//
// Auth: a shared secret (VEO_INBOUND_SECRET), sent as `Authorization: Bearer
// <secret>` or `x-veo-secret: <secret>`, constant-time compared. No user
// session — this is machine-to-machine.
//
// Body (JSON): {
//   subject:    string   // e.g. "SC | Jul 24 | 8:00PM is ready to watch!"
//   videoUrl:   string   // the "Watch your video" href (preferred)
//   bodyHtml?:  string   // raw HTML fallback if videoUrl wasn't extracted
//   from?:      string   // "service@veo.co"
//   receivedAt?:string   // ISO timestamp
//   messageId?: string   // Gmail message id (debug only)
// }
//
// Idempotency: the recording id (trailing segment of the URL slug) is UNIQUE.
// We INSERT a claim row FIRST; a duplicate email collides (23505) and returns
// a no-op, so the same recording can never post twice.

import { timingSafeEqual } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { extractRecordingRef, isFinalReadyEmail } from "@/lib/veo";
import { decideAndAct, fetchVeoRecord, recordLookupHealth } from "@/lib/veoIngest";

export const runtime = "nodejs";
export const maxDuration = 30;

function constantTimeMatch(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function readSecret(req: Request): string | null {
  const header = req.headers.get("authorization") ?? "";
  if (header.startsWith("Bearer ")) return header.slice("Bearer ".length).trim();
  const x = req.headers.get("x-veo-secret");
  return x ? x.trim() : null;
}

type InboundBody = {
  subject?: unknown;
  videoUrl?: unknown;
  bodyHtml?: unknown;
  from?: unknown;
  receivedAt?: unknown;
  messageId?: unknown;
};

const asStr = (v: unknown): string | null => (typeof v === "string" ? v : null);

// Pull the shareable href out of raw HTML when the caller didn't extract it.
function hrefFromHtml(html: string | null): string | null {
  if (!html) return null;
  const m = /https?:\/\/app\.veo\.co\/matches\/[^\s"'<>)]+/i.exec(html);
  return m ? m[0] : null;
}

function serviceClient(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceKey) return null;
  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export async function POST(req: Request) {
  const secret = process.env.VEO_INBOUND_SECRET;
  if (!secret) {
    console.error("[veo:inbound] VEO_INBOUND_SECRET not configured");
    return Response.json({ error: "Not configured" }, { status: 500 });
  }
  const provided = readSecret(req);
  if (!provided || !constantTimeMatch(provided, secret)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: InboundBody;
  try {
    body = (await req.json()) as InboundBody;
  } catch {
    return Response.json({ error: "Body must be JSON" }, { status: 400 });
  }

  const subject = asStr(body.subject);
  if (!subject) {
    return Response.json({ error: "subject required" }, { status: 400 });
  }

  // Gate: only the FINAL "ready to watch" email. Preview / early-access
  // emails are acknowledged (200) so the Apps Script marks them done, but
  // never ingested.
  if (!isFinalReadyEmail(subject)) {
    return Response.json({ ok: true, ignored: "not_final_email" }, { status: 200 });
  }

  const videoUrl = asStr(body.videoUrl) ?? hrefFromHtml(asStr(body.bodyHtml));
  if (!videoUrl) {
    return Response.json(
      { error: "videoUrl (or bodyHtml with a Veo link) required" },
      { status: 400 },
    );
  }
  const ref = extractRecordingRef(videoUrl);
  if (!ref) {
    return Response.json(
      { error: "Could not extract recording id from videoUrl" },
      { status: 400 },
    );
  }

  const supabase = serviceClient();
  if (!supabase) {
    console.error("[veo:inbound] Supabase env not configured");
    return Response.json({ error: "Not configured" }, { status: 500 });
  }

  const receivedAt = asStr(body.receivedAt);
  const raw = {
    subject,
    from: asStr(body.from),
    videoUrl,
    messageId: asStr(body.messageId),
    receivedAt,
  };

  /* Look the film up on Veo, then decide and act (lib/veoIngest.ts, shared with the retry job).
   * While camera matching is off this is the title decision exactly as before: classifyVeo, the same
   * fields written, the same post. The Veo lookup is bounded at 6 seconds and a failure of it never
   * holds a film back while camera matching is off. The two-message post is an atomic batch keyed on
   * deterministic doc ids, so re-driving a not-yet-'posted' recording safely re-attempts it. */
  const runDecision = async (rowId: string, attempts: number): Promise<Response> => {
    const lookup = await fetchVeoRecord(ref.slug, 6000);
    await recordLookupHealth(supabase, lookup.outcome !== "failed", lookup.detail);
    const out = await decideAndAct(supabase, { id: rowId, recordingId: ref.recordingId, slug: ref.slug, subject, videoUrl }, lookup, attempts);
    return Response.json(
      out.status === "posted"
        ? { ok: true, status: "posted", matched_api_id: out.matched_api_ids?.[0] ?? null, matched_api_ids: out.matched_api_ids ?? [] }
        : { ok: true, status: "queued", queue_reason: out.queue_reason },
      { status: 200 },
    );
  };

  // ---------- Claim the recording (idempotency) ----------
  const claim = await supabase
    .from("veo_recordings")
    .insert({
      recording_id: ref.recordingId,
      match_path_slug: ref.slug,
      video_url: videoUrl,
      email_subject: subject,
      email_from: asStr(body.from),
      received_at: receivedAt,
      status: "queued",
      raw,
    })
    .select("id")
    .maybeSingle();

  if (!claim.error) {
    return runDecision(claim.data!.id as string, 1);
  }
  if (claim.error.code !== "23505") {
    console.error("[veo:inbound] claim insert failed", claim.error);
    return Response.json({ error: "DB error" }, { status: 500 });
  }

  /* Already claimed by a prior email. If it's fully handled ('posted' / 'dismissed'), no-op.
   *
   * A QUEUED ROW IS NOT RE-DRIVEN UNLESS ITS QUEUE REASON IS post_failed, AND THAT NARROWING IS
   * THE POINT. The self-heal was written for one case — a post that threw between the copy line
   * and the URL — and re-driving any OTHER queued row means re-deciding a recording somebody has
   * already dealt with. There are 170 queued rows, and the films for most of them were posted into
   * their chats BY HAND. A parser or resolver change that turns one of those decisions from
   * "queue" into "post" would put a second copy of a link into a chat real players read, months
   * after the fact, triggered by nothing more than the same email arriving twice.
   *
   * The Gmail forwarder labels a handled thread and excludes it from its own search, so this path
   * is not expected to fire at all. "Not expected to fire" is not the same as "cannot", and the
   * cost if it does is measured in player-visible messages. Every parser improvement from here
   * applies to NEW recordings; the queue stays as it is. */
  const existing = await supabase
    .from("veo_recordings")
    .select("id, status, queue_reason, veo_lookup_attempts")
    .eq("recording_id", ref.recordingId)
    .maybeSingle();
  if (existing.error || !existing.data) {
    console.log(`[veo:inbound] duplicate recording=${ref.recordingId} — no-op`);
    return Response.json({ ok: true, deduped: true }, { status: 200 });
  }
  if (existing.data.status === "posted" || existing.data.status === "dismissed") {
    return Response.json(
      { ok: true, deduped: true, status: existing.data.status },
      { status: 200 },
    );
  }
  if (existing.data.queue_reason !== "post_failed") {
    console.log(
      `[veo:inbound] recording=${ref.recordingId} already queued (${existing.data.queue_reason}) — NOT re-driven`,
    );
    return Response.json(
      { ok: true, deduped: true, status: existing.data.status, queue_reason: existing.data.queue_reason },
      { status: 200 },
    );
  }
  console.log(
    `[veo:inbound] recording=${ref.recordingId} re-driving a post_failed row`,
  );
  return runDecision(existing.data.id as string, Number(existing.data.veo_lookup_attempts ?? 0) + 1);
}
