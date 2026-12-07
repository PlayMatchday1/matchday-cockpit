/* POST /api/admin/finance/cancel-charge  { matchId, charged: true | false | null, reason }  ->  { verdict, ... }
 *
 * Field Costs' per-match one-off (Ryan, 2026-12-07): "Field didn't charge this one" (false), "Field
 * charged this one" (true), or back to the rule (null). The rule is src/lib/cancelCharge.ts; the
 * row lives in fin_match_charge_overrides (0280) and never touches the venue's own setting.
 *
 * Admins only. One write, no retry, read back before LANDED. Two logs, as /api/admin/fields/exclude
 * documents: change_log holds the verdict, fin_change_log (the Finance Change Log page) holds the
 * history, with the venue, the match and the reason in the note. Only cancelled matches: a match
 * that ran is not offered a one-off here. */

import { randomUUID } from "node:crypto";
import { authenticateAdmin } from "@/lib/adminAuth";
import { recordWrite, supabaseLogStore } from "@/lib/changeLog";
import { REASON_LABEL } from "@/lib/cancelReasons";
import { cancelIsCharged, chargeReasonProblem, type CancelChargeInfo } from "@/lib/cancelCharge";
import { CANCELLED_COLS, CHARGE_TABLE, reasonsFor, tableMissing, toCancelled, toOverride, type OverrideRow } from "@/lib/cancelChargeServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(req: Request) {
  const auth = await authenticateAdmin(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const body = (await req.json().catch(() => null)) as { matchId?: unknown; charged?: unknown; reason?: unknown } | null;
  const matchId = Number(body?.matchId);
  if (!Number.isInteger(matchId) || matchId <= 0) return Response.json({ error: "A numeric matchId is required." }, { status: 400 });
  /* STRICT. true, false or null (clear); the string "false" must never read as a yes. */
  const next = body?.charged === null ? null : typeof body?.charged === "boolean" ? body.charged : undefined;
  if (next === undefined) return Response.json({ error: "`charged` must be true, false or null." }, { status: 400 });
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if (next !== null) {
    const problem = chargeReasonProblem(reason);
    if (problem) return Response.json({ error: problem }, { status: 400 });
  }

  const sb = auth.supabase;
  const m = await sb.from("mdapi_matches").select(`${CANCELLED_COLS}, field_id, field_title, start_date, is_cancelled, deleted_at`).eq("api_id", matchId).maybeSingle();
  if (m.error) return Response.json({ error: `Couldn't read the match: ${m.error.message}` }, { status: 502 });
  if (!m.data || m.data.deleted_at) return Response.json({ error: `Match ${matchId} is not in our copy of MatchDay.` }, { status: 404 });
  if (m.data.is_cancelled !== true) return Response.json({ error: `Match ${matchId} is not cancelled. Only a cancelled match can be marked here.` }, { status: 400 });

  const read = async (): Promise<OverrideRow | null> => {
    const r = await sb.from(CHARGE_TABLE).select("*").eq("match_api_id", matchId).maybeSingle();
    if (r.error) throw new Error(tableMissing(r.error) ? "This database has not run migration 0280 yet, so a one-off cannot be saved." : r.error.message);
    return (r.data as OverrideRow | null) ?? null;
  };
  let before: OverrideRow | null;
  try { before = await read(); }
  catch (e) { return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 }); }
  if (next === null && !before) return Response.json({ verdict: "LANDED", noop: true, matchId, override: null });
  if (next !== null && before && before.charged === next && before.reason === reason) return Response.json({ verdict: "LANDED", noop: true, matchId, override: toOverride(before) });

  // What the rule says without a one-off, for the log's sentence.
  let ruleInfo: CancelChargeInfo | null = null;
  try { ruleInfo = (await reasonsFor(sb, [toCancelled(m.data as Record<string, unknown>)])).charges[String(matchId)] ?? null; }
  catch { ruleInfo = null; }
  const link = await sb.from("fin_venue_fields").select("*").eq("mdapi_field_id", Number(m.data.field_id)).maybeSingle();
  const venueId = (link.data?.fin_venue_id as number | undefined) ?? null;
  const venue = venueId != null ? await sb.from("fin_venues").select("id, venue_name, city").eq("id", venueId).maybeSingle() : null;
  const venueName = (venue?.data?.venue_name as string | undefined) ?? String(m.data.field_title ?? "");
  const when = String(m.data.start_date ?? "").slice(0, 16).replace("T", " "); // wall clock as stored; never re-parsed

  const says = (c: boolean) => (c ? "charged" : "not charged");
  const stateOf = (o: OverrideRow | null) => (o ? `${says(o.charged)} (one-off: ${o.reason})` : "by the rule");
  let writeErr: string | null = null;
  const { outcome, error, logged } = await recordWrite(
    {
      env: "production", source: "Field Costs · cancelled match charge",
      actorName: auth.email, actorEmail: auth.email,
      saveId: randomUUID(), matchId: null, matchName: `Match ${matchId}`,
      method: next === null ? "DELETE" : "PUT", path: `${CHARGE_TABLE}?match_api_id=eq.${matchId}`,
      body: { match_api_id: matchId, charged: next, reason: next === null ? null : reason },
      keys: [], label: (k) => k,
      changes: [{ key: "charged", field: "Field charge for a cancelled match", before: stateOf(before), after: next === null ? "by the rule" : `${says(next)} (one-off: ${reason})` }],
      applied: (_b, a) => {
        const row = (a as { row: OverrideRow | null }).row;
        return next === null ? row === null : row !== null && row.charged === next && row.reason === reason;
      },
    },
    {
      readResource: async () => ({ row: await read() }),
      write: async () => {
        if (next === null) {
          const r = await sb.from(CHARGE_TABLE).delete().eq("match_api_id", matchId).select("match_api_id");
          if (r.error) { writeErr = r.error.message; throw new Error(r.error.message); }
          return r.data;
        }
        const r = await sb.from(CHARGE_TABLE).upsert({
          match_api_id: matchId, charged: next, reason, set_by_email: auth.email ?? "unknown",
          set_by_app_user_id: auth.appUserId ?? null, updated_at: new Date().toISOString(),
        }, { onConflict: "match_api_id" }).select("*").maybeSingle();
        if (r.error) { writeErr = r.error.message; throw new Error(r.error.message); }
        if (!r.data) { writeErr = "the write returned no row"; throw new Error("the write returned no row"); }
        return r.data;
      },
      now: () => new Date().toISOString(),
    },
    supabaseLogStore(),
  );
  if (error) return Response.json({ verdict: "FAILED", matchId, outcome, logRecorded: logged, error: writeErr ?? error.message }, { status: 502 });

  let after: OverrideRow | null = null; let readBack = true;
  try { after = await read(); } catch { readBack = false; }
  const landed = readBack && (next === null ? after === null : after !== null && after.charged === next && after.reason === reason);
  const verdict = !readBack ? "UNKNOWN" : landed ? "LANDED" : "NOT APPLIED";

  let finLogRecorded = false;
  if (landed) {
    const rule = ruleInfo ? `${REASON_LABEL[ruleInfo.reason]}, so the rule says ${says(cancelIsCharged({ ...ruleInfo, override: null }))}` : "cancel reason not read";
    const note = next === null
      ? `${venueName}: cancelled match ${matchId} (${when}) goes back to the rule (${rule}). The one-off was: ${before ? `${says(before.charged)}, "${before.reason}"` : "none"}.`
      : `${venueName}: cancelled match ${matchId} (${when}) marked ${next ? "CHARGED by the field" : "NOT CHARGED by the field"}. Reason: ${reason}. Cancel reason: ${rule}.`;
    try {
      const { error: fe } = await sb.from("fin_change_log").insert({
        table_name: CHARGE_TABLE, row_id: matchId, action: next === null ? "delete" : before ? "update" : "insert",
        changed_by: auth.email ?? "unknown",
        before_json: before ? { match_api_id: matchId, fin_venue_id: venueId, charged: before.charged, reason: before.reason } : null,
        after_json: next === null ? null : { match_api_id: matchId, fin_venue_id: venueId, charged: next, reason },
        note,
      });
      if (fe) throw new Error(fe.message);
      finLogRecorded = true;
    } catch (e) { console.error("fin_change_log insert failed (write already applied):", e); }
  }
  return Response.json({ verdict, matchId, override: after ? toOverride(after) : null, outcome, logRecorded: logged, finLogRecorded });
}
