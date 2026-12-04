// GET  /api/match-promotion?week=YYYY-MM-DD — a week of matches joined to their promotion plan.
// POST /api/match-promotion                 — save one match's pushes, or mark one push sent.
//
// ONE ROUTE, TWO BODIES, NOT TWO ROUTES. A mark-sent is `{ pushId, pushed }`; a save is
// `{ matchApiId, pushes }`. Both go through the same capability check and the same fin_change_log
// audit, because a second write path for one boolean is a second place for the audit to be
// forgotten. Migration 0176.
//
// THE WRITE IS HERE AND NOWHERE ELSE. A client-side supabase write against a table with RLS returns
// 204 with error: null and changes nothing — indistinguishable from success. That has shipped four
// times in this app. match_promotion_plan is service-role-only precisely so a browser CANNOT write
// it, which makes this route the only path and makes a stray client call fail visibly.
//
// Reads mdapi_matches read-only. Reaches the MatchDay API nowhere.
import type { SupabaseClient } from "@supabase/supabase-js";
import { authenticateCapability } from "@/lib/capabilityAuth";
import { fetchPromoWeek, CHANNEL_KEYS, normalizePromoCode, type ChannelKey } from "@/lib/matchPromotion";
import { TAG_META, isTagKey } from "@/lib/promoTags";
import { isConfined, CONFINED_ERROR } from "@/lib/cityConfinement";
import { assertMatchInScope } from "@/lib/matchOpsAuth";
import { CITY_CODE_TO_DISPLAY } from "@/lib/scheduleReconcile";
import { supabaseLogStore } from "@/lib/changeLog";

/* ── THE CITY BOUNDARY (2026-12-03) ───────────────────────────────────────────────────────────
 * A city manager reaches this route on the desktop (cityManagerMatchAccess.ts) as a confined
 * account. The week is read for their city only, and every write is checked against it before
 * anything is written: a match push by the match's city (assertMatchInScope, the same check every
 * match write uses), a general push by its city header, a field tag by a match of that field in
 * their city. An unconfined account is unaffected. A confined account whose city does not
 * resolve is refused, never treated as every city. */
type ScopeOf = { confined: boolean; code: string | null; display: string | null };
function scopeOf(auth: { row: Record<string, unknown>; confinedCity: string | null }): ScopeOf {
  const confined = isConfined(auth.row);
  const code = auth.confinedCity;
  return { confined, code, display: code ? CITY_CODE_TO_DISPLAY[code] ?? null : null };
}
async function fieldInCity(sb: SupabaseClient, fieldId: number, code: string): Promise<boolean> {
  const { data, error } = await sb.from("mdapi_matches").select("api_id")
    .eq("field_id", fieldId).eq("city_identifier", code).limit(1);
  return !error && (data ?? []).length > 0;
}
async function writeRefusal(sb: SupabaseClient, sc: ScopeOf, body: SaveBody): Promise<string | null> {
  if (!sc.confined) return null;
  if (!sc.code || !sc.display) return CONFINED_ERROR;
  const notYours = "That is not in your city. Nothing was written.";
  const byMatch = async (id: unknown) => {
    const r = await assertMatchInScope(sb, sc.code, Number(id), "production");
    return r.ok ? null : r.error;
  };
  const byPushRow = async (pushId: unknown) => {
    const { data, error } = await sb.from("match_promotion_push")
      .select("scope, match_api_id, scope_city, scope_field_id").eq("id", Number(pushId)).maybeSingle();
    if (error) return error.message;
    if (!data) return null; // the write path answers "no longer exists" itself
    if (data.scope === "match") return byMatch(data.match_api_id);
    return data.scope_city === sc.display ? null : notYours;
  };
  if (typeof body.pushed === "boolean" || typeof body.skipped === "boolean") return byPushRow(body.pushId);
  if (body.tag) {
    const t = body.tag;
    if (!isTagKey(t.tag)) return null; // refused as unknown by saveTag
    return TAG_META[t.tag].scope === "match"
      ? byMatch(t.matchId)
      : (await fieldInCity(sb, Number(t.fieldId), sc.code)) ? null : notYours;
  }
  if (body.general) {
    const g = body.general;
    if (g.remove) return byPushRow(g.id);
    if (Number.isInteger(Number(g.id)) && Number(g.id) > 0) {
      const existing = await byPushRow(g.id);
      if (existing) return existing;
    }
    if (String(g.city ?? "").trim() !== sc.display) return notYours;
    if (g.scope === "field" && !(await fieldInCity(sb, Number(g.fieldId), sc.code))) return notYours;
    return null;
  }
  return byMatch(body.matchApiId);
}

/* ── IN THE CHANGE LOG, WITH WHO DID IT (2026-12-03) ──────────────────────────────────────────
 * This route's audit has always gone to fin_change_log, which the Change Log page does not read,
 * so promotion changes were invisible there. Each audited write is now ALSO written to change_log,
 * source "Match Promotion". A push or a tag carries no player PII (a channel, a time, a topic, a
 * promo code), so the before and after rows are recorded whole. Best effort, never over the write. */
async function mirrorToChangeLog(
  email: string | null, table: string, rowId: number | null, action: "insert" | "update" | "delete",
  matchId: number | null, note: string, before: unknown, after: unknown,
): Promise<void> {
  try {
    await supabaseLogStore().insert({
      saveId: crypto.randomUUID(), at: new Date().toISOString(), actorName: email ?? "unknown", actorEmail: email,
      source: "Match Promotion", env: "production", matchId, matchName: null,
      method: action === "insert" ? "POST" : action === "delete" ? "DELETE" : "PATCH",
      endpoint: `/${table}/${rowId ?? ""}`, body: {}, outcome: "landed", serverSaid: null,
      changes: [{ key: table, field: note, before: before ?? null, after: after ?? null }],
    });
  } catch (e) {
    console.error("[match-promotion] change_log mirror failed (write already applied):", e);
  }
}
const matchIdOf = (r: unknown): number | null => {
  const v = r && typeof r === "object" ? (r as Record<string, unknown>).match_api_id : null;
  return typeof v === "number" ? v : null;
};

export const runtime = "nodejs";
export const maxDuration = 30;

/** ?week=YYYY-MM-DD parsed as a LOCAL date so it lands in the intended week whatever the server tz. */
function weekRefFrom(url: string): Date {
  const raw = new URL(url).searchParams.get("week");
  const m = raw?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date();
}

export async function GET(req: Request) {
  const auth = await authenticateCapability(req, "matchops");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  try {
    const sc = scopeOf(auth);
    if (sc.confined && (!sc.code || !sc.display)) return Response.json({ error: CONFINED_ERROR }, { status: 403 });
    const week = await fetchPromoWeek(auth.supabase, new Date(), weekRefFrom(req.url), sc.confined ? sc.code : null);
    // General pushes carry their city header; a confined account sees its own city's only.
    if (sc.confined) week.generals = week.generals.filter((g) => g.city === sc.display);
    return Response.json(week, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[api/match-promotion] GET failed", e);
    return Response.json({ error: "Failed to load the promotion week" }, { status: 500 });
  }
}

/** One push as the editor sends it. `id` present = an existing row; absent = a new one. */
type PushIn = {
  id?: number;
  channel?: string;
  /** ISO instant, or null = the channel is chosen and the time is not settled. */
  at?: string | null;
  topic?: string | null;
  promoCode?: string | null;
  /** 0238. Only send if the match is still low. Absent = false, a regular push. */
  checkFirst?: boolean;
};

type SaveBody = {
  matchApiId?: number;
  /** THE WHOLE MATCH'S PUSHES, every channel. Rows not in this list are DELETED — that is what
   *  turning a channel off means, and it is why the client always sends the complete set. */
  pushes?: PushIn[];
  /* ── MARK SENT ────────────────────────────────────────────────────────────────────────────
   * Addressed to ONE push by id, never to a match. Marking one push of a match must leave its
   * siblings overdue. `pushed` is true to mark, false to un-mark. */
  pushId?: number;
  pushed?: boolean;
  /* ── SKIP (0249) ──────────────────────────────────────────────────────────────────────────
   * `{ pushId, skipped }`. A check-first push somebody checked and decided not to send. Its own
   * stamp, never pushed_at: skipped did not go out. `skipped` false undoes it. */
  skipped?: boolean;
  /* ── A GENERAL PUSH ───────────────────────────────────────────────────────────────────────
   * Scoped to a CITY or a FIELD, belonging to no match. Same table as the match pushes, so the
   * queue and the tiles stay one projection of one set; see 0191 for why not two tables. */
  general?: {
    id?: number; scope?: "city" | "field"; channel?: string; at?: string | null;
    topic?: string | null; promoCode?: string | null; city?: string;
    fieldId?: number | null; audience?: string | null; remove?: boolean; checkFirst?: boolean;
  };
  /* ── A FIELD TAG, TOGGLED ─────────────────────────────────────────────────────────────────
   * Keyed on the FIELD. `on` false removes it; the unique constraint makes the toggle safe. */
  /* ── A TAG, AT ONE OF TWO SCOPES ──────────────────────────────────────────────────────────
   * priority carries matchId; key_field and starting_11 carry fieldId. THE SCOPE IS NOT TRUSTED
   * FROM THE CLIENT: it is re-derived from the tag via TAG_META, and 0193's promo_tags_scope_ck is
   * the backstop if this route is ever wrong. */
  /* startsOn / endsOn (0207): YYYY-MM-DD, starting_11 only. Turning Starting 11 on requires
   * startsOn; endsOn empty = still live. `on: true` on a tag that is already set EDITS its dates. */
  tag?: { fieldId?: number; matchId?: number; tag?: string; on?: boolean; startsOn?: string | null; endsOn?: string | null };
};

/** "" and whitespace collapse to NULL. An empty string is not a value, it is a cleared field. */
const nullable = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
};

/** The audit, through the finance recorder's own table and columns. Migration 0176 widens
 *  fin_change_log's table_name CHECK to accept match_promotion_push — the third time that
 *  allowlist has had to be widened, and the failure is loud rather than silent. */
type LogRow = { row_id: number; action: "insert" | "update" | "delete"; before: unknown; after: unknown };
async function recordPushes(
  sb: SupabaseClient, email: string | null, rows: LogRow[], note: string,
): Promise<string> {
  if (rows.length === 0) return "nothing to record";
  const { error } = await sb.from("fin_change_log").insert(rows.map((r) => ({
    table_name: "match_promotion_push",
    row_id: r.row_id,
    action: r.action,
    changed_by: email ?? "unknown",
    before_json: r.before ?? null,
    after_json: r.after ?? null,
    note,
  })));
  for (const r of rows) {
    await mirrorToChangeLog(email, "match_promotion_push", r.row_id, r.action, matchIdOf(r.after) ?? matchIdOf(r.before), note, r.before, r.after);
  }
  return error ? `not recorded: ${error.message}` : "recorded";
}

/** The message that names the migration rather than leaving a 42P01 nobody can read. */
function missingTableError(msg: string): string | null {
  if (/match_promotion_push/.test(msg) && /does not exist|schema cache|relation/i.test(msg)) {
    return "match_promotion_push does not exist yet — apply migration 0176 before saving a plan.";
  }
  if (/fin_change_log_table_name_check/.test(msg)) {
    return "The audit allowlist does not accept match_promotion_push yet — apply migration 0176.";
  }
  return null;
}

export async function POST(req: Request) {
  const auth = await authenticateCapability(req, "matchops");
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });

  let body: SaveBody;
  try { body = (await req.json()) as SaveBody; }
  catch { return Response.json({ outcome: "FAILED", error: "Body is not JSON — nothing written." }, { status: 400 }); }

  /* ── BRANCH ONE: MARK ONE PUSH SENT ───────────────────────────────────────────────────────── */
  {
    const refused = await writeRefusal(auth.supabase, scopeOf(auth), body);
    if (refused) return Response.json({ outcome: "NOT APPLIED", error: refused }, { status: 403 });
  }

  if (typeof body.pushed === "boolean") return markSent(auth, body);

  /* ── BRANCH 1a: SKIP ONE CHECK-FIRST PUSH (0249) ──────────────────────────────────────────── */
  if (typeof body.skipped === "boolean") return markSkipped(auth, body);

  /* ── BRANCH 1b: A FIELD TAG ───────────────────────────────────────────────────────────────── */
  if (body.tag) return saveTag(auth, body.tag);

  /* ── BRANCH 1c: A GENERAL PUSH ────────────────────────────────────────────────────────────── */
  if (body.general) return saveGeneral(auth, body.general);

  const id = Number(body.matchApiId);
  if (!Number.isInteger(id) || id <= 0) {
    return Response.json({ outcome: "FAILED", error: "matchApiId is required." }, { status: 400 });
  }

  /* ── BRANCH TWO: SAVE THIS MATCH'S PUSHES ─────────────────────────────────────────────────
   * A FULL REPLACE, SCOPED TO ONE MATCH. The client sends every push for every channel; rows that
   * are no longer in the list are deleted, which is exactly what turning a channel off means.
   *
   * IDS SURVIVE THE REPLACE. A row that is edited keeps its id, so its pushed_at survives too —
   * delete-all-and-reinsert would un-send every push on the match every time somebody fixed a
   * typo in a topic. */
  /* ── A BODY WITH NO `pushes` KEY IS A STALE TAB, AND IT IS REFUSED ────────────────────────
   * AN EMPTY ARRAY AND A MISSING FIELD ARE NOT THE SAME THING. `pushes: []` is a real request —
   * every channel turned off — and it deletes this match's rows. `pushes` ABSENT is a browser
   * still running the pre-0176 bundle, posting { channels, pushAt, promoCode }; treated as an
   * empty replace it would wipe every push on the match, and the person would watch their own
   * Save do it. Nobody can hold a tab open across a deploy safely otherwise. */
  if (!Array.isArray(body.pushes)) {
    return Response.json({
      outcome: "FAILED",
      error: "This page is out of date. Reload it and make the change again. Nothing was written.",
    }, { status: 409 });
  }
  const incoming = body.pushes;
  const parsed: { id: number | null; channel: ChannelKey; push_at: string | null; topic: string | null; promo_code: string | null; check_first: boolean }[] = [];
  for (const raw of incoming) {
    const channel = String(raw?.channel ?? "");
    if (!(CHANNEL_KEYS as readonly string[]).includes(channel)) {
      return Response.json({ outcome: "FAILED", error: `Unknown channel "${channel}" — nothing written.` }, { status: 400 });
    }
    // push_at null is a REAL VALUE: the channel is chosen and the time is not settled. An empty
    // string must land as NULL and never as "".
    const at = parsePushInstant(raw.at);
    if (at instanceof Response) return at;
    const rid = Number(raw.id);
    parsed.push({
      id: Number.isInteger(rid) && rid > 0 ? rid : null,
      channel: channel as ChannelKey,
      push_at: at,
      topic: nullable(raw.topic),
      /* NORMALISED AT ENTRY, NOT GENERATED. Measured on production: 6,514 codes, 83
       * case-insensitive collisions and 486 mixing case. Upper-casing and stripping whitespace
       * kills that class going forward. Generating instead would be worse, not better: a promo
       * code only works if it exists in MatchDay, and this planner does not create them, so a
       * generated string would render on the tile, go to players and redeem nothing. */
      promo_code: normalizePromoCode(raw.promoCode ?? null),
      /* === true, so a tab still running the pre-0238 bundle (no key) saves regular pushes, which
       * is what every push was before. */
      check_first: raw.checkFirst === true,
    });
  }

  /* ── A SHARED CODE IS NO LONGER REFUSED ────────────────────────────────────────────────────
   * A refusal stood here: the same code on two channels of one match returned 400 and wrote
   * nothing, on the reasoning that a redemption attributable to both channels defeats the point of
   * a per-channel code.
   *
   * THE REASONING WAS RIGHT AND THE REFUSAL WAS STILL WRONG. Teresa runs one campaign code across
   * WhatsApp and SMS on purpose — she is not trying to split bookings by channel, she is trying to
   * send one offer twice. The refusal made a legitimate plan unsaveable to protect a report nobody
   * had asked for, and it was not even enforcing a real invariant: THE DATABASE HAS NEVER HAD A
   * CONSTRAINT HERE, and production already holds three (match, code) pairs spanning two channels
   * -- 18686 and 18663 both carry "50% FOR TUESDAY" on wa and dm, 19371 carries "100" on
   * klaviyo_sms and wa. The route was refusing to write what the table was already storing.
   *
   * WHAT REPLACES IT IS A NOTE, NOT A BLOCK. The editor says "Also used on <channel>. Bookings with
   * this code can't be split by channel." under the field, so the consequence is stated where the
   * decision is made and the operator decides. See codeAlsoOnChannels in matchPromotion.
   *
   * NOTHING IS CHECKED HERE ANY MORE. Normalisation at entry (above) is the only thing this route
   * does to a code. */

  const sb = auth.supabase;
  const stamp = { updated_by: auth.email ?? null, updated_at: new Date().toISOString() };
  try {
    // BEFORE, for the audit. Read first so a change can be reconstructed from the log alone.
    const { data: before, error: readErr } = await sb
      .from("match_promotion_push").select("*").eq("match_api_id", id);
    if (readErr) {
      const named = missingTableError(readErr.message);
      return Response.json({ outcome: "FAILED", error: named ?? readErr.message }, { status: named ? 503 : 500 });
    }
    const existing = new Map((before ?? []).map((r) => [r.id as number, r]));

    /* AN ID THAT IS NOT THIS MATCH'S IS REFUSED, not silently re-parented. The editor never sends
     * one; a confused retry or a stale tab could. */
    for (const p of parsed) {
      if (p.id != null && !existing.has(p.id)) {
        return Response.json({
          outcome: "FAILED",
          error: "A push in this save belongs to a different match, or was removed by someone else. Reload and try again.",
        }, { status: 409 });
      }
    }

    /* ── A CANCELLED MATCH TAKES NO NEW PUSHES (Ryan, 2026-10-05) ────────────────────────────
     * The panel now opens on a cancelled match so its planned pushes can be removed or marked sent
     * (STAR, cancelled after its pushes were planned, could not be cleaned up). Adding one is still
     * refused — here as well as in the panel, because a UI check is not a rule. Removing and editing
     * existing rows is allowed and goes through the same audit below. */
    if (parsed.some((p) => p.id == null)) {
      const { data: mrow, error: mErr } = await sb.from("mdapi_matches").select("is_cancelled").eq("api_id", id).maybeSingle();
      if (mErr) return Response.json({ outcome: "FAILED", error: `Could not check the match: ${mErr.message}. Nothing was written.` }, { status: 500 });
      if (mrow?.is_cancelled === true) {
        return Response.json({
          outcome: "NOT APPLIED",
          error: "This match was cancelled, so new pushes can't be added. Existing pushes can still be removed or marked. Nothing was written.",
        }, { status: 409 });
      }
    }

    const log: LogRow[] = [];

    // 1. UPDATE the rows that survive. pushed_at and pushed_by are NOT touched here: editing a
    //    push is not un-sending it.
    for (const p of parsed) {
      if (p.id == null) continue;
      const wasRow = existing.get(p.id)!;
      const same = (wasRow.push_at ?? null) === p.push_at && (wasRow.topic ?? null) === p.topic
        && (wasRow.promo_code ?? null) === p.promo_code && wasRow.channel === p.channel
        && (wasRow.check_first === true) === p.check_first;
      if (same) continue;
      /* A SKIP ONLY MEANS SOMETHING ON A CHECK-FIRST PUSH (0249). Turned back to regular, the push
       * is owed again, so the skip is cleared. Named only when the row already carries one, so a
       * save before 0249 is applied never names a column that does not exist. */
      const unskip = wasRow.skipped_at && !p.check_first ? { skipped_at: null, skipped_by: null } : {};
      const { data: after, error } = await sb.from("match_promotion_push")
        .update({ channel: p.channel, push_at: p.push_at, topic: p.topic, promo_code: p.promo_code, check_first: p.check_first, ...unskip, ...stamp })
        .eq("id", p.id).select("*").maybeSingle();
      if (error) {
        const named = missingTableError(error.message);
        return Response.json({ outcome: "FAILED", error: named ?? error.message }, { status: named ? 503 : 500 });
      }
      log.push({ row_id: p.id, action: "update", before: wasRow, after });
    }

    // 2. INSERT the new ones.
    const fresh = parsed.filter((p) => p.id == null);
    if (fresh.length > 0) {
      const { data: added, error } = await sb.from("match_promotion_push")
        .insert(fresh.map((p) => ({
          match_api_id: id, channel: p.channel, push_at: p.push_at,
          topic: p.topic, promo_code: p.promo_code, check_first: p.check_first, ...stamp,
        })))
        .select("*");
      if (error) {
        const named = missingTableError(error.message);
        return Response.json({ outcome: "FAILED", error: named ?? error.message }, { status: named ? 503 : 500 });
      }
      for (const r of added ?? []) log.push({ row_id: r.id, action: "insert", before: null, after: r });
    }

    // 3. DELETE what is gone. THIS is what turning a channel off does, and it is why the client
    //    always sends the complete set rather than a diff.
    const keep = new Set(parsed.map((p) => p.id).filter((x): x is number => x != null));
    const gone = (before ?? []).filter((r) => !keep.has(r.id as number));
    if (gone.length > 0) {
      const { error } = await sb.from("match_promotion_push").delete().in("id", gone.map((r) => r.id));
      if (error) return Response.json({ outcome: "FAILED", error: error.message }, { status: 500 });
      for (const r of gone) log.push({ row_id: r.id as number, action: "delete", before: r, after: null });
    }

    /* THE PARENT ROW, FOR WHO LAST TOUCHED THIS MATCH. Its six booleans, push_at, promo_code,
     * pushed_at and pushed_by are inert from 0176 and are NOT written: a column nothing reads and
     * something still writes is the drift this migration exists to end. */
    await sb.from("match_promotion_plan")
      .upsert({ match_api_id: id, ...stamp }, { onConflict: "match_api_id" });

    // READ BACK from a fresh query, not from the writes' own echoes.
    const { data: back } = await sb.from("match_promotion_push").select("*").eq("match_api_id", id);
    const rows = back ?? [];
    if (rows.length !== parsed.length) {
      return Response.json({
        outcome: "NOT APPLIED",
        error: `The save reported success but ${rows.length} pushes read back where ${parsed.length} were sent. Nothing was retried.`,
      }, { status: 409 });
    }

    const audit = await recordPushes(sb, auth.email ?? null, log, "match promotion push saved");
    return Response.json({ outcome: "LANDED", pushes: rows, audit }, { status: 200 });
  } catch (e) {
    console.error("[api/match-promotion] POST failed", e);
    return Response.json({ outcome: "FAILED", error: "Nothing was written." }, { status: 500 });
  }
}

/**
 * MARK ONE PUSH SENT, OR UN-MARK IT.
 *
 * ADDRESSED TO A PUSH, NOT A MATCH. A match with three pushes has three independent sent states:
 * marking the WhatsApp one must leave the Klaviyo one overdue, which is the whole reason 0176 moved
 * the stamp down onto the child row.
 *
 * pushed_by IS A HUMAN SAYING IT HAPPENED, not the system observing it. It takes the same identity
 * updated_by takes, through the same route and the same fin_change_log audit.
 */
async function markSent(
  auth: { supabase: SupabaseClient; email?: string | null },
  body: SaveBody,
): Promise<Response> {
  const pushId = Number(body.pushId);
  if (!Number.isInteger(pushId) || pushId <= 0) {
    return Response.json({ outcome: "FAILED", error: "pushId is required to mark a push sent." }, { status: 400 });
  }
  const sb = auth.supabase;
  try {
    const { data: before, error: readErr } = await sb
      .from("match_promotion_push").select("*").eq("id", pushId).maybeSingle();
    if (readErr) {
      const named = missingTableError(readErr.message);
      return Response.json({ outcome: "FAILED", error: named ?? readErr.message }, { status: named ? 503 : 500 });
    }
    if (!before) {
      return Response.json({ outcome: "NOT APPLIED", error: "That push no longer exists. Reload the week." }, { status: 409 });
    }

    /* A PUSH WITH NO push_at CANNOT BE MARKED SENT. 0128 is explicit that NULL means "needs a
     * decision", which is not "done", and a sent stamp must not blur the two: there is nothing to
     * have sent. The UI renders no control at all; this refuses it anyway, because a UI check is
     * not a rule. */
    if (body.pushed === true && (before.push_at ?? null) === null) {
      return Response.json({
        outcome: "FAILED",
        error: "This push has no time yet, so there is nothing to mark sent. Set a date first.",
      }, { status: 400 });
    }

    const { data: after, error } = await sb.from("match_promotion_push")
      .update({
        pushed_at: body.pushed ? new Date().toISOString() : null,
        pushed_by: body.pushed ? auth.email ?? null : null,
        updated_by: auth.email ?? null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", pushId).select("*").maybeSingle();
    if (error) {
      const named = missingTableError(error.message);
      return Response.json({ outcome: "FAILED", error: named ?? error.message }, { status: named ? 503 : 500 });
    }
    if (!after || (!!after.pushed_at) !== body.pushed) {
      return Response.json({
        outcome: "NOT APPLIED",
        error: "The mark reported success but read back different. Nothing was retried.",
      }, { status: 409 });
    }

    const audit = await recordPushes(sb, auth.email ?? null, [{ row_id: pushId, action: "update", before, after }],
      body.pushed ? "push marked sent" : "push un-marked");
    return Response.json({ outcome: "LANDED", push: after, audit }, { status: 200 });
  } catch (e) {
    console.error("[api/match-promotion] markSent failed", e);
    return Response.json({ outcome: "FAILED", error: "Nothing was written." }, { status: 500 });
  }
}

/* ── SKIP A CHECK-FIRST PUSH (0249) ──────────────────────────────────────────────────────────
 * Teresa: check-first pushes on today's list went red "past due" with only Mark sent, so a push
 * somebody checked and rightly did not send looked like a missed one. Skip records that decision.
 *
 * ONLY ON A CHECK-FIRST PUSH, ONLY WHEN NOT SENT. A regular push always goes out, so there is no
 * decision to record; a sent push already went out, so skipping it would be false. The UI only
 * offers it there; the route refuses it anyway, because a UI check is not a rule. Undo is always
 * allowed. One write, no retry, read back before LANDED, logged to fin_change_log like Mark sent.
 */
async function markSkipped(
  auth: { supabase: SupabaseClient; email?: string | null },
  body: SaveBody,
): Promise<Response> {
  const pushId = Number(body.pushId);
  if (!Number.isInteger(pushId) || pushId <= 0) {
    return Response.json({ outcome: "FAILED", error: "pushId is required to skip a push." }, { status: 400 });
  }
  const sb = auth.supabase;
  try {
    const { data: before, error: readErr } = await sb
      .from("match_promotion_push").select("*").eq("id", pushId).maybeSingle();
    if (readErr) return Response.json({ outcome: "FAILED", error: readErr.message }, { status: 500 });
    if (!before) {
      return Response.json({ outcome: "NOT APPLIED", error: "That push no longer exists. Reload the week." }, { status: 409 });
    }
    /* select("*") returns every column, so a row with no skipped_at key means 0249 is not applied. */
    if (!("skipped_at" in before)) {
      return Response.json({ outcome: "FAILED", error: "Skip needs migration 0249. Apply it in the Supabase SQL Editor. Nothing was written." }, { status: 503 });
    }
    if (body.skipped === true) {
      if (before.check_first !== true) {
        return Response.json({ outcome: "FAILED", error: "Only a check-first push can be skipped. Nothing was written." }, { status: 400 });
      }
      if (before.pushed_at) {
        return Response.json({ outcome: "FAILED", error: "This push is already marked sent, so it can't be skipped. Nothing was written." }, { status: 400 });
      }
    }
    const nowIso = new Date().toISOString();
    const { data: after, error } = await sb.from("match_promotion_push")
      .update({
        skipped_at: body.skipped ? nowIso : null,
        skipped_by: body.skipped ? auth.email ?? null : null,
        updated_by: auth.email ?? null,
        updated_at: nowIso,
      })
      .eq("id", pushId).select("*").maybeSingle();
    if (error) return Response.json({ outcome: "FAILED", error: error.message }, { status: 500 });
    if (!after || (!!after.skipped_at) !== body.skipped) {
      return Response.json({
        outcome: "NOT APPLIED",
        error: "The skip reported success but read back different. Nothing was retried.",
      }, { status: 409 });
    }
    const audit = await recordPushes(sb, auth.email ?? null, [{ row_id: pushId, action: "update", before, after }],
      body.skipped ? "check-first push skipped" : "skip undone");
    return Response.json({ outcome: "LANDED", push: after, audit }, { status: 200 });
  } catch (e) {
    console.error("[api/match-promotion] markSkipped failed", e);
    return Response.json({ outcome: "FAILED", error: "Nothing was written." }, { status: 500 });
  }
}

/* ── A FIELD TAG, TOGGLED ────────────────────────────────────────────────────────────────────
 * Keyed on the FIELD, so a pitch reads the same on every tile it appears on. The unique
 * constraint from 0190 is what makes the toggle safe: two operators pressing PARTNER at once
 * cannot produce two rows, and the second insert simply reports the conflict. */
async function saveTag(
  auth: { supabase: SupabaseClient; email?: string | null },
  t: NonNullable<SaveBody["tag"]>,
): Promise<Response> {
  if (!isTagKey(t.tag)) {
    return Response.json({ outcome: "FAILED", error: `Unknown tag ${JSON.stringify(t.tag)} - nothing written.` }, { status: 400 });
  }
  /* THE SCOPE COMES FROM THE TAG, NOT FROM THE CALLER. A client sending a fieldId for `priority`
   * would otherwise write a field-scoped priority row, the exact shape 0193 exists to forbid; here
   * it cannot be attempted. The database still checks, because a route is not a constraint. */
  const scope = TAG_META[t.tag].scope;
  const id = Number(scope === "match" ? t.matchId : t.fieldId);
  if (!Number.isInteger(id) || id <= 0) {
    return Response.json({
      outcome: "FAILED",
      error: scope === "match" ? "A match tag needs a match." : "A field tag needs a field.",
    }, { status: 400 });
  }
  const col: "match_id" | "field_id" = scope === "match" ? "match_id" : "field_id";
  const sb = auth.supabase;
  try {
    if (t.on === false) {
      /* .select() SO THE AUDIT CAN NAME THE ROW. A delete by predicate knows what it matched only
       * if it asks. */
      const { data, error } = await sb.from("promo_tags").delete().eq(col, id).eq("tag", t.tag).select("id");
      if (error) {
        const named = missingTableError(error.message);
        return Response.json({ outcome: "FAILED", error: named ?? error.message }, { status: named ? 503 : 500 });
      }
      await auditTag(sb, "delete", data?.[0]?.id ?? null, t.tag, col, id, auth.email ?? null);
      return Response.json({ outcome: "LANDED", scope, id, tag: t.tag, on: false });
    }
    /* ── INSERT, NOT UPSERT, AND THE REASON IS STRUCTURAL ───────────────────────────────────
     * THIS SHIPPED BROKEN AND FAILED IN PRODUCTION: "there is no unique or exclusion constraint
     * matching the ON CONFLICT specification". 0193 replaced UNIQUE (field_id, tag) with two PARTIAL
     * unique indexes, one per scope, and a partial index CANNOT BE INFERRED by ON CONFLICT unless the
     * statement repeats the index predicate. PostgREST's on_conflict takes column names only, so it
     * has no way to express one. The upsert could never have worked against this schema.
     *
     * AND A TAG TOGGLE WAS NEVER AN UPSERT. The row is (scope id, tag) and there is no column to
     * update except set_at, so the operation is: insert when absent, delete when present. An upsert
     * here was expressing "write this row, whatever is there" for a row that has nothing to write.
     *
     * 23505 IS TREATED AS ALREADY-ON rather than read-then-insert. Reading first leaves a window two
     * operators can both pass through, and the loser sees an error for a tag that is in the state
     * they asked for. The constraint is the arbiter; the duplicate is not a failure, it is the
     * answer. */
    /* ── STARTING 11 CARRIES DATES (0207) ─────────────────────────────────────────────────
     * A start date is required to turn it on; the end is optional (empty = still live) and may not
     * come before the start. Other tags take no dates. */
    const YMD = /^\d{4}-\d{2}-\d{2}$/;
    const dated = t.tag === "starting_11";
    const startsOn = dated && typeof t.startsOn === "string" && YMD.test(t.startsOn) ? t.startsOn : null;
    const endsOn = dated && typeof t.endsOn === "string" && YMD.test(t.endsOn) ? t.endsOn : null;
    if (dated && !startsOn) {
      return Response.json({ outcome: "FAILED", error: "Starting 11 needs a start date. Nothing written." }, { status: 400 });
    }
    if (startsOn && endsOn && endsOn < startsOn) {
      return Response.json({ outcome: "FAILED", error: "The end date is before the start date. Nothing written." }, { status: 400 });
    }
    const row: Record<string, unknown> = { [col]: id, tag: t.tag, set_by: auth.email ?? null, ...(dated ? { starts_on: startsOn, ends_on: endsOn } : {}) };
    const { data, error } = await sb.from("promo_tags").insert(row).select("id");
    if (error) {
      // 23505 = unique_violation. The row already exists, which is the state the caller wanted.
      if (error.code === "23505") {
        if (!dated) return Response.json({ outcome: "LANDED", scope, id, tag: t.tag, on: true, already: true });
        /* ALREADY ON: THIS IS A DATE EDIT. Read the row, write only the dates, read back, audit. */
        const { data: before, error: rErr } = await sb.from("promo_tags").select("*").eq(col, id).eq("tag", t.tag).maybeSingle();
        if (rErr || !before) return Response.json({ outcome: "FAILED", error: rErr?.message ?? "The tag row could not be read." }, { status: 500 });
        if ((before.starts_on ?? null) === startsOn && (before.ends_on ?? null) === endsOn) {
          return Response.json({ outcome: "LANDED", scope, id, tag: t.tag, on: true, already: true });
        }
        const { data: after, error: uErr } = await sb.from("promo_tags").update({ starts_on: startsOn, ends_on: endsOn })
          .eq("id", before.id).select("*").maybeSingle();
        if (uErr) return Response.json({ outcome: "FAILED", error: uErr.message }, { status: 500 });
        if (!after || (after.starts_on ?? null) !== startsOn || (after.ends_on ?? null) !== endsOn) {
          return Response.json({ outcome: "NOT APPLIED", error: "The dates read back different. Nothing was retried." }, { status: 409 });
        }
        await auditTag(sb, "update", Number(before.id), t.tag, col, id, auth.email ?? null,
          { starts_on: before.starts_on ?? null, ends_on: before.ends_on ?? null }, { starts_on: startsOn, ends_on: endsOn });
        return Response.json({ outcome: "LANDED", scope, id, tag: t.tag, on: true, startsOn, endsOn });
      }
      const named = missingTableError(error.message);
      return Response.json({ outcome: "FAILED", error: named ?? error.message }, { status: named ? 503 : 500 });
    }
    await auditTag(sb, "insert", data?.[0]?.id ?? null, t.tag, col, id, auth.email ?? null, null,
      { [col]: id, tag: t.tag, ...(dated ? { starts_on: startsOn, ends_on: endsOn } : {}) });
    return Response.json({ outcome: "LANDED", scope, id, tag: t.tag, on: true, ...(dated ? { startsOn, endsOn } : {}) });
  } catch (e) {
    return Response.json({ outcome: "FAILED", error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}

/* ── THE AUDIT, WHICH WAS MISSING ─────────────────────────────────────────────────────────────
 * 0190 widened fin_change_log's table_name allowlist FOR A CALL THAT WAS NEVER WIRED: this route had
 * zero audit calls, so every tag write since has gone unlogged against the standing rule that every
 * write goes through the change log. My gap, from 0190. 0193 permits 'promo_tags'.
 *
 * BEST EFFORT, AND IT NEVER THROWS OVER THE WRITE. The write already happened; a logging outage must
 * not turn a landed edit into an error the operator retries into a duplicate. Same contract as
 * finLog in api/admin/fields/assign and financeAudit.logChange in the browser.
 *
 * A THIRD COPY, KNOWINGLY. One shared helper would mean editing financeAudit (browser, anon client)
 * and the fields/assign route (a money path with its own testing bar) for an audit refactor nobody
 * asked for. The three agree on the contract and each says so. If a fourth appears, extract then.
 *
 * A TAG CARRIES NO PLAYER PII, so the row is logged whole.
 */
async function auditTag(
  sb: SupabaseClient, action: "insert" | "delete" | "update", rowId: number | null,
  tag: string, col: "match_id" | "field_id", id: number, email: string | null,
  before: Record<string, unknown> | null = null, after: Record<string, unknown> | null = null,
): Promise<void> {
  try {
    const { error } = await sb.from("fin_change_log").insert({
      table_name: "promo_tags",
      row_id: rowId,
      action,
      changed_by: email ?? "unknown",
      before_json: before,
      after_json: action === "delete" ? null : after ?? { [col]: id, tag },
      note: `promo tag ${tag} ${action === "delete" ? "cleared" : action === "update" ? "dates changed" : "set"} on ${col} ${id}`,
    });
    if (error) throw new Error(error.message);
  } catch (e) {
    console.error("fin_change_log insert failed (tag write already applied):", e);
  }
  await mirrorToChangeLog(email, "promo_tags", rowId, action, col === "match_id" ? id : null,
    `promo tag ${tag} ${action === "delete" ? "cleared" : action === "update" ? "dates changed" : "set"} on ${col} ${id}`,
    before, action === "delete" ? null : after ?? { [col]: id, tag });
}

/* ── A PUSH TIME, PARSED ONCE FOR BOTH SHAPES ────────────────────────────────────────────────
 *
 * AN INSTANT OR NOTHING. A string with no `Z` and no `±hh:mm` is refused, not guessed at. Until
 * 2026-10-16 this was `new Date(raw)`, and `new Date("2026-10-18T11:30")` on Vercel is 11:30 UTC
 * — Node reads a bare date-time as the process's own zone, which is UTC in production and whatever
 * the laptop is set to in development. The general-push sheet posted exactly that bare string, so
 * Miguel's 11:30 AM Atlanta push saved as 7:30 AM, and every re-save shifted it again. The
 * per-match editor never hit this because it converts in the browser (fromInputValue), which is
 * what the sheet does now too. Rejecting here is what stops the next bare string landing silently.
 *
 * Empty / null / undefined → null, a REAL value: the channel is chosen and the time is not settled.
 * Returns the normalised ISO string, null, or the FAILED Response to send back. */
const HAS_ZONE = /(Z|[+-]\d{2}:?\d{2})$/i;
function parsePushInstant(raw: unknown): string | null | Response {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const s = raw.trim();
  if (!HAS_ZONE.test(s)) {
    return Response.json({
      outcome: "FAILED",
      error: "The push time arrived without a timezone, so it would have saved hours off. Nothing was written - reload the page and try again.",
    }, { status: 400 });
  }
  const t = new Date(s);
  if (Number.isNaN(t.getTime())) {
    return Response.json({ outcome: "FAILED", error: "The push time is not a date - nothing written." }, { status: 400 });
  }
  return t.toISOString();
}

/* ── A GENERAL PUSH ──────────────────────────────────────────────────────────────────────────
 * Written into match_promotion_push with a scope, so the day queue reads ONE table and the tile's
 * coverage is a projection of the same rows. 0191's shape CHECK is the backstop: a malformed
 * combination is refused by the database rather than stored and reasoned about later. */
async function saveGeneral(
  auth: { supabase: SupabaseClient; email?: string | null },
  g: NonNullable<SaveBody["general"]>,
): Promise<Response> {
  const sb = auth.supabase;
  /* ── LOGGED LIKE A MATCH PUSH (Ryan, 2026-10-28) ─────────────────────────────────────────────
   * General pushes were written with no fin_change_log row at all. They now go through the same
   * recordPushes as a match save, whole row before and after, so check_first is in the log too.
   * Same contract as the match save: the write has already landed, so a logging failure is
   * reported in `audit` and never turned into an error the operator would retry. */
  if (g.remove && Number.isInteger(Number(g.id))) {
    const { data: gone, error } = await sb.from("match_promotion_push").delete()
      .eq("id", Number(g.id)).neq("scope", "match").select("*");
    if (error) return Response.json({ outcome: "FAILED", error: error.message }, { status: 500 });
    const audit = await recordPushes(sb, auth.email ?? null,
      (gone ?? []).map((r) => ({ row_id: r.id as number, action: "delete" as const, before: r, after: null })),
      "general push deleted");
    return Response.json({ outcome: "LANDED", removed: Number(g.id), audit });
  }
  const scope = g.scope === "field" ? "field" : "city";
  const channel = String(g.channel ?? "");
  if (!(CHANNEL_KEYS as readonly string[]).includes(channel)) {
    return Response.json({ outcome: "FAILED", error: `Unknown channel ${JSON.stringify(channel)} - nothing written.` }, { status: 400 });
  }
  const city = String(g.city ?? "").trim();
  if (!city) return Response.json({ outcome: "FAILED", error: "A general push needs a city." }, { status: 400 });
  const fieldId = scope === "field" ? Number(g.fieldId) : null;
  if (scope === "field" && (!Number.isInteger(fieldId) || (fieldId as number) <= 0)) {
    return Response.json({ outcome: "FAILED", error: "A field push needs a field." }, { status: 400 });
  }
  /* AN UNDATED GENERAL PUSH COVERS NOTHING, and the page says so rather than silently covering the
   * whole week. It is still a legal row - the channel is chosen and the time is not settled, which
   * is 0176's own state - so it is stored and simply carries no coverage until it has a date. */
  const at = parsePushInstant(g.at);
  if (at instanceof Response) return at;
  const row = {
    scope, channel, push_at: at, topic: nullable(g.topic),
    promo_code: normalizePromoCode(g.promoCode ?? null),
    scope_city: city, scope_field_id: fieldId, audience: nullable(g.audience),
    check_first: g.checkFirst === true,
    match_api_id: null,
    updated_by: auth.email ?? null, updated_at: new Date().toISOString(),
  };
  const editId = Number.isInteger(Number(g.id)) && Number(g.id) > 0 ? Number(g.id) : null;
  try {
    // BEFORE, for the audit, read the same way the match save reads it.
    let before: Record<string, unknown> | null = null;
    if (editId != null) {
      const { data, error } = await sb.from("match_promotion_push").select("*")
        .eq("id", editId).neq("scope", "match").maybeSingle();
      if (error) {
        const named = missingTableError(error.message);
        return Response.json({ outcome: "FAILED", error: named ?? error.message }, { status: named ? 503 : 500 });
      }
      if (!data) {
        return Response.json({ outcome: "NOT APPLIED", error: "That general push no longer exists. Reload the week." }, { status: 409 });
      }
      before = data;
    }
    const res = editId != null
      ? await sb.from("match_promotion_push")
        /* Same rule as a match push (0249): back to regular clears a skip. */
        .update({ ...row, ...(before?.skipped_at && !row.check_first ? { skipped_at: null, skipped_by: null } : {}) })
        .eq("id", editId).neq("scope", "match").select("*").maybeSingle()
      : await sb.from("match_promotion_push").insert(row).select("*").maybeSingle();
    if (res.error) {
      const named = missingTableError(res.error.message);
      return Response.json({ outcome: "FAILED", error: named ?? res.error.message }, { status: named ? 503 : 500 });
    }
    const after = res.data as Record<string, unknown> | null;
    if (!after || (after.check_first === true) !== row.check_first) {
      return Response.json({
        outcome: "NOT APPLIED",
        error: "The save reported success but read back different. Nothing was retried.",
      }, { status: 409 });
    }
    const audit = await recordPushes(sb, auth.email ?? null,
      [{ row_id: after.id as number, action: editId != null ? "update" : "insert", before, after }],
      editId != null ? "general push saved" : "general push added");
    return Response.json({ outcome: "LANDED", id: after.id ?? null, audit });
  } catch (e) {
    return Response.json({ outcome: "FAILED", error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
