/* App screen library for dispute evidence (Ryan, 2026-12-16). Admins only. One signup charge sheet and one cancel
 * sheet per terms_version (optionally per app version range). Every dispute whose signup terms row carries that
 * terms_version uses them; a different version's screen is never used. Table dispute_app_screens (migration 0284),
 * private bucket dispute-evidence.
 *
 *   GET                                                                -> the library (enabled false before 0284)
 *   POST {action:"sign",   kind, fileName, sizeBytes, type}            -> a signed UPLOAD token (PNG or JPEG only)
 *   POST {action:"commit", kind, path, fileName, termsVersion, appMin?, appMax?}
 *   POST {action:"remove", screenId}                                   -> soft remove
 *   POST {action:"open",   screenId}                                   -> a signed URL for 5 minutes
 */
import { authenticateOpsAdmin } from "@/lib/adminAuth";
import { makeServerClient } from "@/lib/supabaseServer";
import { readScreens } from "@/lib/disputePacket";
import { checkUpload, isScreenPathFor, screenPath, APP_VERSION_RE, compareVersions, rangeLabel } from "@/lib/disputePacketModel";
import { json, objectSize, signUpload, openUrl, logFileEvent, actorName, randomUUID } from "@/lib/disputeFilesServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;
const SOURCE = "Disputes · app screens";

export async function GET(req: Request) {
  const auth = await authenticateOpsAdmin(req);
  if (!auth.ok) return json({ error: auth.error }, auth.status);
  try {
    const { enabled, screens } = await readScreens();
    return json({ enabled, screens: screens.map(({ storagePath: _p, ...s }) => s) });
  } catch (e) { return json({ error: e instanceof Error ? e.message : "read failed" }, 500); }
}

export async function POST(req: Request) {
  const auth = await authenticateOpsAdmin(req);
  if (!auth.ok) return json({ error: auth.error }, auth.status);
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return json({ error: "A JSON body is required." }, 400);
  const sb = makeServerClient();
  const kind = body.kind === "signup" || body.kind === "cancel" || body.kind === "terms" ? body.kind : null;

  if (body.action === "sign") {
    if (!kind) return json({ error: "Pick signup, cancel or terms." }, 400);
    const name = typeof body.fileName === "string" ? body.fileName : "";
    const c = checkUpload(name, Number(body.sizeBytes), typeof body.type === "string" ? body.type : "");
    if (!c.ok) return json({ error: c.error }, 400);
    if (c.contentType === "application/pdf") return json({ error: "An app screen must be a PNG or JPEG screenshot." }, 400);
    const path = screenPath(kind, randomUUID(), name || "screen", c.contentType);
    const s = await signUpload(sb, path);
    return s.ok ? json({ path, token: s.token, contentType: c.contentType }) : json({ error: s.error }, 502);
  }

  if (body.action === "commit") {
    if (!kind) return json({ error: "Pick signup, cancel or terms." }, 400);
    const path = typeof body.path === "string" ? body.path : "";
    if (!isScreenPathFor(path, kind)) return json({ error: "That upload path is not one this page made." }, 400);
    const tv = typeof body.termsVersion === "string" ? body.termsVersion.trim() : "";
    if (!tv || tv.length > 40) return json({ error: "The terms version is required (as the app records it)." }, 400);
    const v = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
    const appMin = v(body.appMin), appMax = v(body.appMax);
    if ((appMin && !APP_VERSION_RE.test(appMin)) || (appMax && !APP_VERSION_RE.test(appMax))) return json({ error: "App versions look like 1.92 or 1.92.1." }, 400);
    if (appMin && appMax && compareVersions(appMin, appMax) > 0) return json({ error: "The first app version is after the last one." }, 400);
    const size = await objectSize(sb, path);
    if (size === null) return json({ outcome: "unknown", error: "The file may be uploaded but could not be checked. Reload before trying again." }, 502);
    if (size <= 0) return json({ outcome: "notapplied", error: "The upload did not reach storage. Nothing was saved." }, 409);
    const name = (typeof body.fileName === "string" ? body.fileName : "").replace(/.*[\\/]/, "").trim().slice(0, 200) || "Screen";
    const { data: ins, error } = await sb.from("dispute_app_screens").insert({
      kind, terms_version: tv, app_min: appMin, app_max: appMax, storage_path: path, file_name: name,
      content_type: path.endsWith(".png") ? "image/png" : "image/jpeg", size_bytes: size, uploaded_by: auth.appUserId,
    }).select("id").maybeSingle();
    if (error) return json({ outcome: "failed", error: /kind_check/.test(error.message) ? "Membership Terms screens need migration 0286 first." : /dispute_app_screens/.test(error.message) ? "The library is not set up yet (migration 0284)." : error.message }, 500);
    const { data: back } = await sb.from("dispute_app_screens").select("id").eq("id", (ins as { id: string }).id).maybeSingle();
    const landed = !!back;
    const logged = landed ? await logFileEvent(sb, { email: auth.email, name: await actorName(sb, auth.appUserId, auth.email), source: SOURCE, method: "POST",
      endpoint: "clubhouse:dispute-app-screens", body: { kind, termsVersion: tv, appMin, appMax, action: "added screen" },
      field: `${kind === "signup" ? "Signup" : kind === "terms" ? "Membership Terms" : "Cancel"} screen, terms ${tv}, ${rangeLabel({ appMin, appMax })}`, before: null, after: "added" }) : false;
    return json({ outcome: landed ? "landed" : "unknown", logged }, landed ? 200 : 500);
  }

  const screenId = typeof body.screenId === "string" ? body.screenId : "";
  if (!/^[0-9a-f-]{36}$/.test(screenId)) return json({ error: "A screen id is required." }, 400);
  const { data: r } = await sb.from("dispute_app_screens").select("id, kind, terms_version, app_min, app_max, storage_path, removed_at").eq("id", screenId).maybeSingle();
  const row = r as { kind: string; terms_version: string; app_min: string | null; app_max: string | null; storage_path: string; removed_at: string | null } | null;
  if (!row || row.removed_at) return json({ error: "That screen is not in the library." }, 404);
  if (body.action === "open") {
    const url = await openUrl(sb, row.storage_path);
    return url ? json({ url }) : json({ error: "Could not open the screen." }, 502);
  }
  if (body.action === "remove") {
    const { error } = await sb.from("dispute_app_screens").update({ removed_at: new Date().toISOString(), removed_by: auth.appUserId }).eq("id", screenId).is("removed_at", null);
    if (error) return json({ outcome: "failed", error: error.message }, 500);
    const { data: b } = await sb.from("dispute_app_screens").select("removed_at").eq("id", screenId).maybeSingle();
    const landed = !!(b as { removed_at: string | null } | null)?.removed_at;
    const logged = landed ? await logFileEvent(sb, { email: auth.email, name: await actorName(sb, auth.appUserId, auth.email), source: SOURCE, method: "DELETE",
      endpoint: "clubhouse:dispute-app-screens", body: { kind: row.kind, termsVersion: row.terms_version, action: "removed screen" },
      field: `${row.kind === "signup" ? "Signup" : row.kind === "terms" ? "Membership Terms" : "Cancel"} screen, terms ${row.terms_version}, ${rangeLabel({ appMin: row.app_min, appMax: row.app_max })}`, before: "on file", after: "removed" }) : false;
    return json({ outcome: landed ? "landed" : "unknown", logged }, landed ? 200 : 500);
  }
  return json({ error: 'action must be "sign", "commit", "remove" or "open".' }, 400);
}
