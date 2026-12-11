/* FIELD OPS WRITES: every change the Field Ops page makes, through one gate, each in the Change Log.
 *
 *   POST { action: "owner",  venueId, ownerUserId | null }       -> assign, change or clear the owner
 *   POST { action: "mark",   venueId }                           -> mark the schedule "No document"
 *   POST { action: "unmark", venueId }                           -> undo it
 *   POST { action: "ends",   venueId, date | null, indefinite }  -> the reservation end
 *   POST { action: "update", venueId, form }                     -> edit the field record
 *   POST { action: "add",    form }                              -> add a field
 *   POST { action: "remove", venueId }                           -> remove (is_active = false, never a delete)
 *
 * WHO. authenticateMatchOpsRead admits the caller (a city manager through CITY_MANAGER_MATCH_ROUTES).
 * Then fieldOpsWriteRules: owner and the mark for anyone admitted; the record, add, remove and the
 * end date for an admin or a city manager. A confined account acts only on fields whose city
 * resolves to the session's city, checked on the venue row read here, and may not move a field
 * to another city or add one elsewhere.
 *
 * EVERY WRITE IS READ BACK and reported LANDED / NOT APPLIED / FAILED, and each one that changed
 * something writes one change_log row under "Field Ops · ...". A field contact's name and number
 * appear in that row as "changed", never by value. Nothing retries.
 */

import { randomUUID } from "node:crypto";
import { authenticateMatchOpsRead } from "@/lib/matchOpsAuth";
import { makeServerClient } from "@/lib/supabaseServer";
import { cityToAbbr } from "@/lib/cityMap";
import { buildFieldPayload, resolveDeleteAction, type FieldFormInput } from "@/lib/fieldsAdmin";
import { isOwnerCandidate, staffName, ownerChangeWords } from "@/lib/fieldOwners";
import { canEditFieldRecords, fieldChanges, diffPayload, type FieldChange } from "@/lib/fieldOpsWriteRules";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

type Auth = Extract<Awaited<ReturnType<typeof authenticateMatchOpsRead>>, { ok: true }>;
type Sb = ReturnType<typeof makeServerClient>;
type VenueRow = Record<string, unknown> & { id: number; venue_name: string; city: string; is_active: boolean };

const RECORD_COLS = "id, venue_name, city, contact_name, contact_number, min_players, max_players, schedule_url, neighborhood, is_active";
const json = (body: unknown, status = 200) => Response.json(body, { status });
const NOT_YOURS = "That field is not one you can change.";

function inScope(auth: Auth, city: string): boolean {
  if (!auth.confined) return true;
  return !!auth.confinedCity && cityToAbbr(city) === auth.confinedCity;
}

async function venueFor(sb: Sb, auth: Auth, venueId: unknown): Promise<{ ok: true; v: VenueRow } | { ok: false; res: Response }> {
  const id = Number(venueId);
  if (!Number.isInteger(id) || id <= 0) return { ok: false, res: json({ error: "A numeric field id is required." }, 400) };
  const { data, error } = await sb.from("fin_venues").select(RECORD_COLS).eq("id", id).maybeSingle();
  if (error) return { ok: false, res: json({ error: `Could not read the field: ${error.message}` }, 500) };
  const v = data as VenueRow | null;
  if (!v || !v.is_active || !inScope(auth, v.city)) return { ok: false, res: json({ error: NOT_YOURS }, 403) };
  return { ok: true, v };
}

async function logIt(sb: Sb, auth: Auth, actor: string, source: string, v: { venue_name: string; city: string }, endpoint: string, changes: FieldChange[]): Promise<boolean> {
  const { error } = await sb.from("change_log").insert({
    save_id: randomUUID(), actor_name: actor, actor_email: auth.email, source, env: "production",
    match_id: null, match_name: `${v.venue_name} · ${v.city}`, method: "POST", endpoint, request_body: {},
    outcome: "landed", server_said: null, changes,
  });
  if (error) console.error(`[field-ops/write] change_log insert failed (the write already landed): ${error.message}`);
  return !error;
}

export async function POST(req: Request) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return json({ error: auth.error }, auth.status);
  if (auth.confined && !auth.confinedCity) return json({ error: "Your account's city is not one the Clubhouse recognises. Ask an admin to fix it." }, 403);
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return json({ error: "A JSON body is required." }, 400);
  const sb = makeServerClient();
  const meRes = await sb.from("app_users").select("id, email, full_name, is_admin, is_city_manager").eq("id", auth.appUserId).maybeSingle();
  if (meRes.error || !meRes.data) return json({ error: "Could not read your account." }, 500);
  const me = meRes.data as { id: string; email: string; full_name: string | null; is_admin: boolean | null; is_city_manager: boolean | null };
  const actor = staffName(me);
  const mayEditRecord = canEditFieldRecords({ isAdmin: me.is_admin === true, isCityManager: me.is_city_manager === true });
  const action = body.action;

  // ── OWNER ──
  if (action === "owner") {
    const g = await venueFor(sb, auth, body.venueId);
    if (!g.ok) return g.res;
    const want = body.ownerUserId == null || body.ownerUserId === "" ? null : String(body.ownerUserId);
    let wantName: string | null = null;
    if (want) {
      const u = await sb.from("app_users").select("id, email, full_name, is_service_account").eq("id", want).maybeSingle();
      if (u.error) return json({ error: `Could not read that person: ${u.error.message}` }, 500);
      if (!u.data || !isOwnerCandidate(u.data)) return json({ error: "That person cannot own a field." }, 400);
      wantName = staffName(u.data);
    }
    const cur = await sb.from("venue_owners").select("owner_user_id").eq("venue_id", g.v.id).maybeSingle();
    if (cur.error) return json({ error: `Could not read the current owner: ${cur.error.message}` }, 500);
    const curId = cur.data ? String(cur.data.owner_user_id) : null;
    if (curId === want) return json({ outcome: "notapplied", reason: "That is already the owner." });
    let curName: string | null = null;
    if (curId) {
      const cu = await sb.from("app_users").select("email, full_name").eq("id", curId).maybeSingle();
      curName = cu.data ? staffName(cu.data) : "Unknown";
    }
    const w = want
      ? await sb.from("venue_owners").upsert({ venue_id: g.v.id, owner_user_id: want, assigned_by: auth.appUserId, assigned_at: new Date().toISOString() }, { onConflict: "venue_id" })
      : await sb.from("venue_owners").delete().eq("venue_id", g.v.id);
    if (w.error) return json({ outcome: "failed", error: `The owner did not save: ${w.error.message}` }, 500);
    const back = await sb.from("venue_owners").select("owner_user_id").eq("venue_id", g.v.id).maybeSingle();
    if (back.error) return json({ outcome: "unknown", error: `Saved, but the read-back failed: ${back.error.message}` }, 500);
    const got = back.data ? String(back.data.owner_user_id) : null;
    if (got !== want) return json({ outcome: "failed", error: "The owner reads back differently from what was asked." }, 500);
    const words = ownerChangeWords(curName, wantName);
    const logged = await logIt(sb, auth, actor, "Field Ops · owner", g.v, "/api/field-ops/write",
      [{ key: "owner", field: "Owner", before: words.before, after: words.after }]);
    return json({ outcome: "landed", ownerId: got, logged });
  }

  // ── NO DOCUMENT ──
  if (action === "mark" || action === "unmark") {
    const g = await venueFor(sb, auth, body.venueId);
    if (!g.ok) return g.res;
    const cur = await sb.from("venue_schedule_marks").select("venue_id").eq("venue_id", g.v.id).maybeSingle();
    if (cur.error) return json({ error: `Could not read the mark: ${cur.error.message}` }, 500);
    const has = !!cur.data;
    if ((action === "mark") === has) return json({ outcome: "notapplied" });
    const w = action === "mark"
      ? await sb.from("venue_schedule_marks").insert({ venue_id: g.v.id, marked_by: auth.appUserId })
      : await sb.from("venue_schedule_marks").delete().eq("venue_id", g.v.id);
    if (w.error) return json({ outcome: "failed", error: `It did not save: ${w.error.message}` }, 500);
    const back = await sb.from("venue_schedule_marks").select("venue_id").eq("venue_id", g.v.id).maybeSingle();
    if (back.error || (!!back.data) !== (action === "mark")) return json({ outcome: "unknown", error: "Saved, but the read-back did not match." }, 500);
    const logged = await logIt(sb, auth, actor, "Field Ops · no document", g.v, "/api/field-ops/write",
      [{ key: "no_document", field: "Schedule", before: has ? "No document" : "Needs a schedule", after: action === "mark" ? "No document" : "Needs a schedule" }]);
    return json({ outcome: "landed", logged });
  }

  // Everything below changes the field record itself.
  if (!mayEditRecord) return json({ error: "Changing a field's details takes an admin or a city manager." }, 403);

  // ── SCHEDULE ENDS ──
  if (action === "ends") {
    const g = await venueFor(sb, auth, body.venueId);
    if (!g.ok) return g.res;
    const indefinite = body.indefinite === true;
    const date = indefinite ? null : typeof body.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : null;
    if (!indefinite && body.date != null && !date) return json({ error: "The end date must be YYYY-MM-DD." }, 400);
    const before = await sb.from("fin_venues").select("schedule_end_date, schedule_indefinite").eq("id", g.v.id).maybeSingle();
    if (before.error) return json({ error: `Could not read the end date: ${before.error.message}` }, 500);
    const b = before.data as { schedule_end_date: string | null; schedule_indefinite: boolean | null };
    if ((b.schedule_end_date ?? null) === date && !!b.schedule_indefinite === indefinite) return json({ outcome: "notapplied" });
    const w = await sb.from("fin_venues").update({ schedule_end_date: date, schedule_indefinite: indefinite, schedule_end_updated_by: auth.appUserId }).eq("id", g.v.id).select("id");
    if (w.error) return json({ outcome: "failed", error: `It did not save: ${w.error.message}` }, 500);
    const back = await sb.from("fin_venues").select("schedule_end_date, schedule_indefinite").eq("id", g.v.id).maybeSingle();
    const a = back.data as { schedule_end_date: string | null; schedule_indefinite: boolean | null } | null;
    if (back.error || !a || (a.schedule_end_date ?? null) !== date || !!a.schedule_indefinite !== indefinite) return json({ outcome: "unknown", error: "Saved, but the read-back did not match." }, 500);
    const word = (d: string | null, ind: boolean) => (ind ? "Standing reservation" : d ?? "Not set");
    const logged = await logIt(sb, auth, actor, "Field Ops · schedule end", g.v, "/api/field-ops/write",
      [{ key: "schedule_end", field: "Schedule ends", before: word(b.schedule_end_date, !!b.schedule_indefinite), after: word(date, indefinite) }]);
    return json({ outcome: "landed", logged });
  }

  // ── EDIT / ADD ──
  if (action === "update" || action === "add") {
    const form = body.form as FieldFormInput | undefined;
    if (!form || typeof form !== "object") return json({ error: "The field's details are required." }, 400);
    const city = String(form.city ?? "").trim();
    // A confined account keeps a field in its own city: the city it names must resolve to the scope.
    if (auth.confined && cityToAbbr(city) !== auth.confinedCity) return json({ error: "A field can only be in your own city." }, 403);
    const built = buildFieldPayload(form, [city]);
    if (!built.ok) return json({ error: built.error }, 400);

    if (action === "add") {
      const ins = await sb.from("fin_venues").insert(built.payload).select(RECORD_COLS).maybeSingle();
      if (ins.error || !ins.data) return json({ outcome: "failed", error: `The field was not added: ${ins.error?.message ?? "no row came back"}` }, 500);
      const row = ins.data as VenueRow;
      const logged = await logIt(sb, auth, actor, "Field Ops · field", row, "/api/field-ops/write",
        [{ key: "added", field: "Field", before: null, after: "Added" }, ...fieldChanges({}, row)]);
      return json({ outcome: "landed", venueId: row.id, logged });
    }

    const g = await venueFor(sb, auth, body.venueId);
    if (!g.ok) return g.res;
    const diff = diffPayload(g.v, built.payload);
    if (Object.keys(diff).length === 0) return json({ outcome: "notapplied", reason: "Nothing changed." });
    const w = await sb.from("fin_venues").update(diff).eq("id", g.v.id).select("id");
    if (w.error) return json({ outcome: "failed", error: errorWords(w.error.message) }, 500);
    const back = await sb.from("fin_venues").select(RECORD_COLS).eq("id", g.v.id).maybeSingle();
    if (back.error || !back.data) return json({ outcome: "unknown", error: "Saved, but the read-back failed." }, 500);
    const after = back.data as VenueRow;
    const changes = fieldChanges(g.v, after);
    const askedLanded = Object.keys(diff).every((k) => String(after[k] ?? "") === String((diff as Record<string, unknown>)[k] ?? ""));
    const logged = changes.length ? await logIt(sb, auth, actor, "Field Ops · field", after, "/api/field-ops/write", changes) : true;
    /* THE AREA ALSO GOES TO fin_change_log, as it did from the browser: it is public copy on the website. */
    if ("neighborhood" in diff) {
      const f = await sb.from("fin_change_log").insert({ table_name: "fin_venues", row_id: g.v.id, action: "update", changed_by: auth.email,
        before_json: { neighborhood: g.v.neighborhood ?? null }, after_json: { neighborhood: after.neighborhood ?? null }, note: null });
      if (f.error) console.error(`[field-ops/write] fin_change_log for area failed (venue saved): ${f.error.message}`);
    }
    return json({ outcome: askedLanded ? "landed" : "failed", error: askedLanded ? undefined : "A value reads back differently from what was sent.", logged });
  }

  // ── REMOVE ──
  if (action === "remove") {
    const g = await venueFor(sb, auth, body.venueId);
    if (!g.ok) return g.res;
    const { patch } = resolveDeleteAction();
    const w = await sb.from("fin_venues").update(patch).eq("id", g.v.id).select("id");
    if (w.error) return json({ outcome: "failed", error: `The field was not removed: ${w.error.message}` }, 500);
    const back = await sb.from("fin_venues").select("is_active").eq("id", g.v.id).maybeSingle();
    if (back.error || back.data?.is_active !== false) return json({ outcome: "unknown", error: "Removed, but the read-back did not confirm it." }, 500);
    const logged = await logIt(sb, auth, actor, "Field Ops · field", g.v, "/api/field-ops/write",
      [{ key: "removed", field: "Field", before: "Active", after: "Removed" }]);
    return json({ outcome: "landed", logged });
  }

  return json({ error: `Unknown action ${JSON.stringify(action)}.` }, 400);
}

function errorWords(msg: string): string {
  if (/duplicate key|unique/i.test(msg)) return "Another field in that city already has that name.";
  return `It did not save: ${msg}`;
}
