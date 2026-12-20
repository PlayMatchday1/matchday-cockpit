import "server-only";
// Disputes page: the shared bits of the two upload routes (staff files on a dispute, the app screen library).
// Bytes never pass through a function: the route signs an upload for a path IT chose, the browser sends the file
// straight to the private dispute-evidence bucket, and "commit" reads the object's size back FROM STORAGE before
// it writes the row. Change-log rows carry who, which dispute or library slot, which field and what action:
// never a file name (it can carry a player's name) and never the contents.
import { randomUUID } from "node:crypto";
import { makeServerClient } from "@/lib/supabaseServer";
import { EVIDENCE_BUCKET } from "@/lib/disputePacket";

export type Sb = ReturnType<typeof makeServerClient>;
export const json = (body: unknown, status = 200) => Response.json(body, { status });

export async function objectSize(sb: Sb, path: string): Promise<number | null> {
  const dir = path.slice(0, path.lastIndexOf("/"));
  const key = path.slice(path.lastIndexOf("/") + 1);
  const { data, error } = await sb.storage.from(EVIDENCE_BUCKET).list(dir, { limit: 10 });
  if (error) return null;
  const obj = (data ?? []).find((o) => o.name === key);
  return Number((obj?.metadata as { size?: number } | undefined)?.size ?? 0);
}

export async function signUpload(sb: Sb, path: string): Promise<{ ok: true; token: string } | { ok: false; error: string }> {
  const { data, error } = await sb.storage.from(EVIDENCE_BUCKET).createSignedUploadUrl(path);
  if (error || !data?.token) return { ok: false, error: `Could not start the upload: ${error?.message ?? "no token"}. Nothing was saved.` };
  return { ok: true, token: data.token };
}

export async function openUrl(sb: Sb, path: string): Promise<string | null> {
  const { data } = await sb.storage.from(EVIDENCE_BUCKET).createSignedUrl(path, 300);
  return data?.signedUrl ?? null;
}

export async function logFileEvent(sb: Sb, a: { email: string; name: string; source: string; endpoint: string; method: string; body: Record<string, unknown>; field: string; before: string | null; after: string | null }): Promise<boolean> {
  const { error } = await sb.from("change_log").insert({
    save_id: randomUUID(), actor_name: a.name, actor_email: a.email, source: a.source, env: "production",
    match_id: null, match_name: null, method: a.method, endpoint: a.endpoint, request_body: a.body, outcome: "landed",
    server_said: null, changes: [{ key: "evidence_file", field: a.field, before: a.before, after: a.after }],
  });
  if (error) console.error("[dispute files] change_log insert failed (the write already landed):", error.message);
  return !error;
}

export async function actorName(sb: Sb, appUserId: string, email: string): Promise<string> {
  const { data } = await sb.from("app_users").select("full_name").eq("id", appUserId).maybeSingle();
  return (data?.full_name as string | null) || email;
}

export { randomUUID };
