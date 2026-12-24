/* Files staff add to ONE dispute (Ryan, 2026-12-16). Admins only. Private bucket dispute-evidence, table
 * dispute_uploads (migration 0284). The list itself comes with the packet plan (GET .../packet).
 *
 *   POST {action:"sign",   fileName, sizeBytes, type}                -> a signed UPLOAD token for a path this route picks
 *   POST {action:"commit", path, fileName, field, caption?}          -> record the uploaded object on the dispute
 *   POST {action:"update", fileId, field?, caption?}                 -> change its Stripe field or caption
 *   POST {action:"move",   fileId, dir: -1 | 1}                      -> reorder within the dispute
 *   POST {action:"remove", fileId}                                   -> soft remove (the object stays)
 *   POST {action:"open",   fileId}                                   -> a signed URL for 5 minutes
 *
 * Editing stops once the dispute is view only (submitted, closed, or past its due date), read fresh from Stripe.
 */
import { authenticateOpsAdmin } from "@/lib/adminAuth";
import { makeServerClient } from "@/lib/supabaseServer";
import { checkUpload, isFileField, isUploadPathFor, uploadPath, fileFieldLabel, lockOf } from "@/lib/disputePacketModel";
import { readStripeDispute } from "@/lib/disputeStage";
import { json, objectSize, signUpload, openUrl, logFileEvent, actorName, randomUUID, type Sb } from "@/lib/disputeFilesServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const SOURCE = "Disputes · files";
const missing = (m: string | undefined) => !!m && /dispute_uploads/i.test(m) && /(does not exist|schema cache|could not find)/i.test(m);

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateOpsAdmin(req);
  if (!auth.ok) return json({ error: auth.error }, auth.status);
  const { id } = await ctx.params;
  if (!/^(dp|du)_[A-Za-z0-9]+$/.test(id)) return json({ error: "not a dispute id" }, 400);
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return json({ error: "A JSON body is required." }, 400);
  const sb = makeServerClient();
  const action = body.action;

  if (action !== "open") {
    try {
      const lock = lockOf(await readStripeDispute(id));
      if (lock.locked) return json({ error: `${lock.why} Files can no longer be changed.` }, 409);
    } catch { return json({ error: "Stripe could not be read, so files cannot be changed right now." }, 502); }
  }

  if (action === "sign") {
    const name = typeof body.fileName === "string" ? body.fileName : "";
    const c = checkUpload(name, Number(body.sizeBytes), typeof body.type === "string" ? body.type : "");
    if (!c.ok) return json({ error: c.error }, 400);
    const path = uploadPath(id, randomUUID(), name || "pasted", c.contentType);
    const s = await signUpload(sb, path);
    if (!s.ok) return json({ error: s.error }, 502);
    return json({ path, token: s.token, contentType: c.contentType });
  }

  if (action === "commit") {
    const path = typeof body.path === "string" ? body.path : "";
    if (!isUploadPathFor(path, id)) return json({ error: "That upload path is not one this page made for this dispute." }, 400);
    const field = String(body.field ?? "");
    if (!isFileField(field)) return json({ error: "Pick a Stripe evidence field." }, 400);
    const name = (typeof body.fileName === "string" ? body.fileName : "").replace(/.*[\\/]/, "").trim().slice(0, 200) || "Pasted image";
    const caption = typeof body.caption === "string" && body.caption.trim() ? body.caption.trim().slice(0, 300) : null;
    const ext = path.split(".").pop();
    const contentType = ext === "pdf" ? "application/pdf" : ext === "png" ? "image/png" : "image/jpeg";
    const size = await objectSize(sb, path);
    if (size === null) return json({ outcome: "unknown", error: "The file may be uploaded but could not be checked. Reload before trying again." }, 502);
    if (size <= 0) return json({ outcome: "notapplied", error: "The upload did not reach storage. Nothing was saved." }, 409);
    const { data: last } = await sb.from("dispute_uploads").select("position").eq("dispute_id", id).is("removed_at", null).order("position", { ascending: false }).limit(1);
    const position = ((last?.[0]?.position as number | undefined) ?? -1) + 1;
    const { data: ins, error } = await sb.from("dispute_uploads").insert({
      dispute_id: id, evidence_field: field, caption, position, storage_path: path, file_name: name, content_type: contentType,
      size_bytes: size, uploaded_by: auth.appUserId,
    }).select("id").maybeSingle();
    if (error) return json({ outcome: "failed", error: missing(error.message) ? "Uploads are not set up yet (migration 0284)." : `The file is stored but was not recorded: ${error.message}` }, 500);
    const { data: back } = await sb.from("dispute_uploads").select("id").eq("id", (ins as { id: string }).id).is("removed_at", null).maybeSingle();
    const landed = !!back;
    const logged = landed ? await logFileEvent(sb, { email: auth.email, name: await actorName(sb, auth.appUserId, auth.email), source: SOURCE, method: "POST",
      endpoint: `stripe:disputes/${id}/files`, body: { disputeId: id, field, action: "added file" }, field: `File added: ${fileFieldLabel(field)}`, before: null, after: "1 file" }) : false;
    return json({ outcome: landed ? "landed" : "unknown", logged, id: (ins as { id: string }).id }, landed ? 200 : 500);
  }

  const fileId = typeof body.fileId === "string" ? body.fileId : "";
  if (!/^[0-9a-f-]{36}$/.test(fileId)) return json({ error: "A file id is required." }, 400);
  const { data: row, error: re } = await sb.from("dispute_uploads").select("id, dispute_id, evidence_field, caption, position, storage_path, removed_at").eq("id", fileId).maybeSingle();
  if (re) return json({ error: `Could not read the file: ${re.message}` }, 500);
  const r = row as { id: string; dispute_id: string; evidence_field: string; caption: string | null; position: number; storage_path: string; removed_at: string | null } | null;
  if (!r || r.removed_at || r.dispute_id !== id) return json({ error: "That file is not on this dispute." }, 404);

  if (action === "open") {
    const url = await openUrl(sb, r.storage_path);
    return url ? json({ url }) : json({ error: "Could not open the file." }, 502);
  }
  const name = await actorName(sb, auth.appUserId, auth.email);
  const log = (field: string, before: string | null, after: string | null, act: string) => logFileEvent(sb, { email: auth.email, name, source: SOURCE, method: "PATCH",
    endpoint: `stripe:disputes/${id}/files`, body: { disputeId: id, action: act }, field, before, after });

  if (action === "update") {
    const patch: Record<string, unknown> = {};
    if (body.field !== undefined) { if (!isFileField(String(body.field))) return json({ error: "Pick a Stripe evidence field." }, 400); if (body.field !== r.evidence_field) patch.evidence_field = body.field; }
    if (body.caption !== undefined) { const c = typeof body.caption === "string" && body.caption.trim() ? body.caption.trim().slice(0, 300) : null; if (c !== r.caption) patch.caption = c; }
    if (!Object.keys(patch).length) return json({ outcome: "landed", logged: false, unchanged: true });
    const { error } = await sb.from("dispute_uploads").update(patch).eq("id", fileId);
    if (error) return json({ outcome: "failed", error: error.message }, 500);
    const { data: b } = await sb.from("dispute_uploads").select("evidence_field, caption").eq("id", fileId).maybeSingle();
    const landed = !!b && Object.entries(patch).every(([k, v]) => (b as Record<string, unknown>)[k] === v);
    const logged = landed ? await log(patch.evidence_field ? "File moved to another field" : "Caption changed",
      patch.evidence_field ? fileFieldLabel(r.evidence_field) : r.caption ? "a caption" : "no caption",
      patch.evidence_field ? fileFieldLabel(String(patch.evidence_field)) : patch.caption ? "a caption" : "no caption", "changed file") : false;
    return json({ outcome: landed ? "landed" : "notapplied", logged }, landed ? 200 : 500);
  }

  if (action === "move") {
    const dir = Number(body.dir) < 0 ? -1 : 1;
    const { data: all } = await sb.from("dispute_uploads").select("id, position").eq("dispute_id", id).is("removed_at", null).order("position").order("uploaded_at");
    const list = (all ?? []) as { id: string; position: number }[];
    const i = list.findIndex((x) => x.id === fileId), j = i + dir;
    if (i < 0 || j < 0 || j >= list.length) return json({ outcome: "landed", logged: false, unchanged: true });
    [list[i], list[j]] = [list[j], list[i]];
    for (let k = 0; k < list.length; k++) await sb.from("dispute_uploads").update({ position: k }).eq("id", list[k].id);
    const { data: back } = await sb.from("dispute_uploads").select("id").eq("dispute_id", id).is("removed_at", null).order("position");
    const landed = (back ?? []).map((x) => x.id).join() === list.map((x) => x.id).join();
    const logged = landed ? await log("File order changed", null, null, "reordered files") : false;
    return json({ outcome: landed ? "landed" : "unknown", logged }, landed ? 200 : 500);
  }

  if (action === "remove") {
    const { error } = await sb.from("dispute_uploads").update({ removed_at: new Date().toISOString(), removed_by: auth.appUserId }).eq("id", fileId).is("removed_at", null);
    if (error) return json({ outcome: "failed", error: error.message }, 500);
    const { data: b } = await sb.from("dispute_uploads").select("removed_at").eq("id", fileId).maybeSingle();
    const landed = !!(b as { removed_at: string | null } | null)?.removed_at;
    const logged = landed ? await log(`File removed: ${fileFieldLabel(r.evidence_field)}`, "1 file", null, "removed file") : false;
    return json({ outcome: landed ? "landed" : "unknown", logged }, landed ? 200 : 500);
  }
  return json({ error: 'action must be "sign", "commit", "update", "move", "remove" or "open".' }, 400);
}

export type { Sb };
