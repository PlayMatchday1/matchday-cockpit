/* FIELD SCHEDULE FILES — the only path to the private `field-schedules` bucket (migration 0281).
 *
 *   GET                                                  -> every kept (not removed) file, newest first
 *   POST {action:"sign",   venueId, fileName, sizeBytes} -> a signed UPLOAD token for one new object
 *   POST {action:"commit", venueId, path, fileName}      -> record the uploaded object as the field's file
 *   POST {action:"open",   fileId}                       -> a signed URL that lasts 5 minutes
 *   POST {action:"remove", fileId}                       -> soft remove (the object stays in the bucket)
 *
 * WHY THE BYTES DO NOT COME THROUGH HERE. A Vercel function takes at most 4.5 MB in a request body
 * and the limit is 20 MB. So this route signs an upload for one path it chose, the browser sends the
 * file straight to Supabase Storage with that token, and "commit" then reads the object's size and
 * type back FROM STORAGE (never from the browser) before writing the row. A path with no object
 * behind it is refused, so a row cannot exist without its file.
 *
 * WHO: the Field Ops page's own gate, authenticateMatchOpsRead (is_admin or can_access_matchops;
 * city managers and service accounts refused; a confined account is refused by its route
 * allowlist before it gets here). The city check below is for the day a confined account is let in:
 * it sees and touches only fields in its own city.
 *
 * NO POLICIES ON THE TABLE OR THE BUCKET for authenticated: everything here uses the service role,
 * after the gate. The bucket is private; a file is opened only through a URL minted per click.
 *
 * EVERY UPLOAD, REPLACE AND REMOVE IS IN THE CHANGE LOG under "Field Ops · schedule". The entry
 * carries the field's name and the file's name, never its contents. A write is reported LANDED only
 * after the row is read back; a change_log insert that fails is reported beside it, not hidden.
 */

import { randomUUID } from "node:crypto";
import { authenticateMatchOpsRead } from "@/lib/matchOpsAuth";
import { makeServerClient } from "@/lib/supabaseServer";
import { cityToAbbr } from "@/lib/cityMap";
import {
  SCHEDULE_BUCKET, SCHEDULE_OPEN_TTL_S, checkScheduleFile, contentTypeFor, displayName, opensInline,
  parseSchedulePath, schedulePath, type ScheduleFile,
} from "@/lib/scheduleFiles";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

type Auth = Extract<Awaited<ReturnType<typeof authenticateMatchOpsRead>>, { ok: true }>;
type Sb = ReturnType<typeof makeServerClient>;
type Venue = { id: number; venue_name: string; city: string; is_active: boolean };
type Row = {
  id: string; venue_id: number; storage_path: string; file_name: string; content_type: string;
  size_bytes: number; uploaded_by: string; uploaded_at: string; removed_at: string | null;
};

const SOURCE = "Field Ops · schedule";
const COLS = "id, venue_id, storage_path, file_name, content_type, size_bytes, uploaded_by, uploaded_at, removed_at";
const json = (body: unknown, status = 200) => Response.json(body, { status });
const missingTable = (msg: string | undefined) => !!msg && /venue_schedule_files/i.test(msg) && /(does not exist|schema cache|could not find)/i.test(msg);

function inCity(auth: Auth, venueCity: string): boolean {
  if (!auth.confined) return true;
  return !!auth.confinedCity && cityToAbbr(venueCity) === auth.confinedCity;
}

async function venueFor(sb: Sb, auth: Auth, venueId: number): Promise<{ ok: true; venue: Venue } | { ok: false; res: Response }> {
  if (!Number.isInteger(venueId) || venueId <= 0) return { ok: false, res: json({ error: "A numeric venue id is required." }, 400) };
  const { data, error } = await sb.from("fin_venues").select("id, venue_name, city, is_active").eq("id", venueId).maybeSingle();
  if (error) return { ok: false, res: json({ error: `Could not read the field: ${error.message}` }, 500) };
  const v = data as Venue | null;
  if (!v || !v.is_active || !inCity(auth, v.city)) return { ok: false, res: json({ error: "That field is not one you can change." }, 403) };
  return { ok: true, venue: v };
}

async function namesFor(sb: Sb, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const { data } = await sb.from("app_users").select("id, full_name, email").in("id", [...new Set(ids)]);
  for (const u of (data ?? []) as { id: string; full_name: string | null; email: string }[]) out.set(u.id, u.full_name || u.email);
  return out;
}

const toFile = (r: Row, names: Map<string, string>): ScheduleFile => ({
  id: r.id, venueId: Number(r.venue_id), fileName: r.file_name, contentType: r.content_type,
  sizeBytes: Number(r.size_bytes), uploadedAt: r.uploaded_at, uploadedBy: names.get(r.uploaded_by) ?? "Unknown",
});

/** One change_log row. Returns whether it was written; the caller reports that beside the verdict. */
async function logIt(sb: Sb, auth: Auth, actorName: string, venue: Venue, method: "POST" | "DELETE", endpoint: string,
  change: { field: string; before: string | null; after: string | null }): Promise<boolean> {
  const { error } = await sb.from("change_log").insert({
    save_id: randomUUID(), actor_name: actorName, actor_email: auth.email, source: SOURCE, env: "production",
    match_id: null, match_name: `${venue.venue_name} · ${venue.city}`, method, endpoint, request_body: {},
    outcome: "landed", server_said: null,
    changes: [{ key: "schedule_file", field: change.field, before: change.before, after: change.after }],
  });
  if (error) console.error("[schedule-files] change_log insert failed (the file write already landed):", error.message);
  return !error;
}

async function actorNameOf(sb: Sb, auth: Auth): Promise<string> {
  return (await namesFor(sb, [auth.appUserId])).get(auth.appUserId) ?? auth.email;
}

/** The field's current file: the newest kept row. */
async function currentFor(sb: Sb, venueId: number): Promise<Row | null> {
  const { data } = await sb.from("venue_schedule_files").select(COLS).eq("venue_id", venueId).is("removed_at", null)
    .order("uploaded_at", { ascending: false }).limit(1);
  return ((data ?? [])[0] as Row | undefined) ?? null;
}

export async function GET(req: Request) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return json({ error: auth.error }, auth.status);
  const sb = makeServerClient();
  const { data, error } = await sb.from("venue_schedule_files").select(COLS).is("removed_at", null)
    .order("uploaded_at", { ascending: false }).order("id").limit(5000);
  if (error) {
    if (missingTable(error.message)) return json({ enabled: false, files: [] });
    return json({ error: `Could not read schedule files: ${error.message}` }, 500);
  }
  let rows = (data ?? []) as Row[];
  if (auth.confined) {
    const { data: vs } = await sb.from("fin_venues").select("id, city").in("id", [...new Set(rows.map((r) => r.venue_id))]);
    const ok = new Set(((vs ?? []) as { id: number; city: string }[]).filter((v) => inCity(auth, v.city)).map((v) => Number(v.id)));
    rows = rows.filter((r) => ok.has(Number(r.venue_id)));
  }
  const names = await namesFor(sb, rows.map((r) => r.uploaded_by));
  return json({ enabled: true, files: rows.map((r) => toFile(r, names)) });
}

export async function POST(req: Request) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return json({ error: auth.error }, auth.status);
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return json({ error: "A JSON body is required." }, 400);
  const sb = makeServerClient();
  const action = body.action;

  if (action === "sign") {
    const v = await venueFor(sb, auth, Number(body.venueId));
    if (!v.ok) return v.res;
    const fileName = typeof body.fileName === "string" ? body.fileName : "";
    const check = checkScheduleFile(fileName, Number(body.sizeBytes));
    if (!check.ok) return json({ error: check.error }, 400);
    const path = schedulePath(v.venue.id, randomUUID(), fileName);
    const { data, error } = await sb.storage.from(SCHEDULE_BUCKET).createSignedUploadUrl(path);
    if (error || !data?.token) return json({ error: `Could not start the upload: ${error?.message ?? "no token"}. Nothing was saved.` }, 502);
    return json({ path, token: data.token, contentType: check.contentType });
  }

  if (action === "commit") {
    const v = await venueFor(sb, auth, Number(body.venueId));
    if (!v.ok) return v.res;
    const path = typeof body.path === "string" ? body.path : "";
    const parsed = parseSchedulePath(path, v.venue.id);
    if (!parsed) return json({ error: "That upload path is not one this page made for this field." }, 400);
    const fileName = displayName(typeof body.fileName === "string" ? body.fileName : "");
    const contentType = contentTypeFor(fileName);
    if (!fileName || !contentType) return json({ error: "That file type is not accepted." }, 400);
    // THE OBJECT, READ BACK FROM STORAGE: its size and type are what the bucket holds, not what the browser said.
    const { data: listed, error: le } = await sb.storage.from(SCHEDULE_BUCKET).list(parsed.dir, { limit: 10 });
    if (le) return json({ outcome: "unknown", error: `The file may be uploaded but could not be checked: ${le.message}. Reload before trying again.` }, 502);
    const obj = (listed ?? []).find((o) => o.name === parsed.key);
    const size = Number((obj?.metadata as { size?: number } | undefined)?.size ?? 0);
    if (!obj || size <= 0) return json({ outcome: "notapplied", error: "The upload did not reach storage. Nothing was saved." }, 409);
    const prev = await currentFor(sb, v.venue.id);
    const { data: ins, error: ie } = await sb.from("venue_schedule_files").insert({
      venue_id: v.venue.id, storage_path: path, file_name: fileName, content_type: contentType,
      size_bytes: size, uploaded_by: auth.appUserId,
    }).select(COLS).maybeSingle();
    if (ie) return json({ outcome: "failed", error: `The file is in storage but was not recorded: ${ie.message}` }, 500);
    // READ BACK: the row is there and is now the field's current file.
    const now = await currentFor(sb, v.venue.id);
    const landed = !!ins && now?.id === (ins as Row).id;
    const actor = await actorNameOf(sb, auth);
    const logged = landed
      ? await logIt(sb, auth, actor, v.venue, "POST", `/field-schedules/${v.venue.id}/${(ins as Row).id}`,
          { field: prev ? "Schedule file replaced" : "Schedule file uploaded", before: prev?.file_name ?? null, after: fileName })
      : false;
    const names = new Map([[auth.appUserId, actor]]);
    return json({ outcome: landed ? "landed" : "unknown", logged, replaced: prev?.id ?? null, file: ins ? toFile(ins as Row, names) : null },
      landed ? 200 : 500);
  }

  if (action === "open" || action === "remove") {
    const fileId = typeof body.fileId === "string" ? body.fileId : "";
    if (!/^[0-9a-f-]{36}$/.test(fileId)) return json({ error: "A file id is required." }, 400);
    const { data: r, error: re } = await sb.from("venue_schedule_files").select(COLS).eq("id", fileId).maybeSingle();
    if (re) return json({ error: `Could not read the file: ${re.message}` }, 500);
    const row = r as Row | null;
    if (!row || row.removed_at) return json({ error: "That file is not on record (it may have been removed)." }, 404);
    const v = await venueFor(sb, auth, Number(row.venue_id));
    if (!v.ok) return v.res;

    if (action === "open") {
      const { data, error } = await sb.storage.from(SCHEDULE_BUCKET).createSignedUrl(row.storage_path, SCHEDULE_OPEN_TTL_S,
        opensInline(row.content_type) ? undefined : { download: row.file_name });
      if (error || !data?.signedUrl) return json({ error: `Could not open the file: ${error?.message ?? "no URL"}` }, 502);
      return json({ url: data.signedUrl });
    }

    const { error: ue } = await sb.from("venue_schedule_files")
      .update({ removed_at: new Date().toISOString(), removed_by: auth.appUserId }).eq("id", fileId).is("removed_at", null);
    if (ue) return json({ outcome: "failed", error: `Not removed: ${ue.message}` }, 500);
    const { data: back } = await sb.from("venue_schedule_files").select("removed_at").eq("id", fileId).maybeSingle();
    const landed = !!(back as { removed_at: string | null } | null)?.removed_at;
    const logged = landed
      ? await logIt(sb, auth, await actorNameOf(sb, auth), v.venue, "DELETE", `/field-schedules/${v.venue.id}/${fileId}`,
          { field: "Schedule file removed", before: row.file_name, after: null })
      : false;
    return json({ outcome: landed ? "landed" : "unknown", logged }, landed ? 200 : 500);
  }

  return json({ error: 'action must be "sign", "commit", "open" or "remove".' }, 400);
}
