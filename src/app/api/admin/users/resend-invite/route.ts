// Phase 30 — re-send a sign-in link.
//
// Before this, a silently-undelivered invite had NO recovery path inside Clubhouse: the auth
// identity already exists, so inviteUserByEmail refuses it as "already registered", and the only
// way to get someone in was the Supabase dashboard.
//
// This uses the SAME call the login screen makes (signInWithOtp with the anon key), because that
// is the one path that both works for an existing identity and actually delivers. It reports what
// it knows and nothing more: ACCEPTED at a timestamp, delivery unconfirmed.

import { authenticateAdmin } from "@/lib/adminAuth";
import { readySignIn, sendSignInCode } from "@/lib/staffSignIn";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const auth = await authenticateAdmin(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });

  const body = (await req.json().catch(() => null)) as { email?: string } | null;
  const email = (body?.email ?? "").trim().toLowerCase();
  if (!email || !email.includes("@")) return Response.json({ error: "Valid email required" }, { status: 400 });

  // The target must already be a cockpit user — this route sends mail, so it may not be pointed at
  // an arbitrary address.
  const known = await auth.supabase.from("app_users").select("id").eq("email", email).maybeSingle();
  if (!known.data) return Response.json({ error: "That email is not a cockpit user." }, { status: 404 });

  // With sign-ups off, a sign-in that was never confirmed cannot get a code: confirm it (or make it) first.
  const ready = await readySignIn(auth.supabase, email);
  if (!ready.ok) return Response.json({ ok: false, status: "send-failed", email, emailAccepted: false, deliveryConfirmed: false, error: `Their sign-in could not be prepared: ${ready.error}. Nothing was sent.` }, { status: 502 });

  const acceptedAt = new Date().toISOString();
  const error = await sendSignInCode(email);

  if (error) {
    const msg = error.message ?? "";
    const rateLimited = /rate limit|too many|429/i.test(msg) || error.status === 429;
    return Response.json({
      ok: false,
      status: rateLimited ? "rate-limited" : "send-failed",
      email, emailAccepted: false, deliveryConfirmed: false,
      error: rateLimited
        ? `Refused by the auth email quota: ${msg}. Nothing was sent — wait and try again.`
        : `Send failed: ${msg}`,
    }, { status: rateLimited ? 429 : 502 });
  }

  return Response.json({
    ok: true, status: "accepted", email,
    emailAccepted: true, acceptedAt, deliveryConfirmed: false,
    message: `Supabase accepted a sign-in link at ${acceptedAt}. Delivery is NOT confirmed — this row shows Signed in only once they actually arrive.`,
  });
}
