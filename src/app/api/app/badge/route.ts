// Staff app: HOW MANY CHATS ARE WAITING ON ME (Ryan, 2027-01-01). One number for the icon and every red number in
// the app, and the same function every push counts its badge with (src/lib/crmNeedsHuman.ts waitingFor).
//
//   GET  ?threads=<id>,<id>   { count, done, hold }: the count, which of the asked chats are finished with for this
//                             person, so the app can clear those delivered notifications. Only ids the phone
//                             already has are ever answered about: no list of chats leaves here. `hold` is true
//                             when the count is 0 but an alert that is not a chat is open and unread for them: the
//                             app then leaves its icon as it is (src/lib/unreadAlerts.ts).
//   POST { token, badge }     the app set its own icon to this number: written on that phone's row, so the minute
//                             sync (appPush.syncAppBadges) does not send it again and does send the next change.
//
// A count that cannot be read exactly is a 503, never a 0: the app then leaves the icon and its notifications alone.
// While an admin views as somebody the GET answers for that person, and the POST is refused (viewAs.ts).
import { authenticateApp } from "@/lib/appAuth";
import { rememberBadges } from "@/lib/appPush";
import { doneThreads, waitingFor } from "@/lib/crmNeedsHuman";
import { reviewMasked } from "@/lib/reviewAccount";
import { zeroHeld } from "@/lib/unreadAlerts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 10;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ASKED = 100;

async function getRoute(req: Request) {
  const auth = await authenticateApp(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const asked = (new URL(req.url).searchParams.get("threads") ?? "").split(",").filter((x) => UUID.test(x)).slice(0, MAX_ASKED);
  try {
    const waiting = (await waitingFor(auth.supabase, [auth.appUserId]))?.get(auth.appUserId);
    if (!waiting) return Response.json({ error: "The count could not be read." }, { status: 503 });
    const done = await doneThreads(auth.supabase, auth.appUserId, asked, new Set(waiting.map((t) => t.id)));
    const hold = waiting.length === 0 && (await zeroHeld(auth.supabase, [auth.appUserId])).has(auth.appUserId);
    return Response.json({ count: waiting.length, done, hold }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[app:badge] failed", e instanceof Error ? e.message : e);
    return Response.json({ error: "The count could not be read." }, { status: 503 });
  }
}

export const GET = reviewMasked(getRoute);

export async function POST(req: Request) {
  const auth = await authenticateApp(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const b = (await req.json().catch(() => null)) as { token?: unknown; badge?: unknown } | null;
  if (typeof b?.token !== "string" || !Number.isInteger(b.badge) || (b.badge as number) < 0) return Response.json({ error: "token and badge (a whole number) required" }, { status: 400 });
  // Only this person's own phone, never another account's.
  const mine = await auth.supabase.from("app_push_tokens").select("token").eq("token", b.token).eq("app_user_id", auth.appUserId).maybeSingle();
  if (mine.error) return Response.json({ error: mine.error.message }, { status: 500 });
  if (!mine.data) return Response.json({ stored: false });
  return Response.json({ stored: (await rememberBadges(auth.supabase, [{ token: b.token, badge: b.badge as number }])) === null });
}
