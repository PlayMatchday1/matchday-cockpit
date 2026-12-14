// LAST WEEK BY CITY, THE NOTES WRITE (Ryan, 2026-12-14). One note per city per week (city_week_notes, 0283).
//
// PUT { city, weekStart, body }: saves the note (insert or replace); an empty body deletes it. The same text
// as stored is a no-op: nothing is written and nothing is logged.
//
// ACCESS: the Match Ops gate. A city manager writes their own city's note only; the city comes from the
// session, never from the body. Clubhouse's own table, no MatchDay call, so there is no read-back: the
// database answering without an error is the verdict, logged as LANDED in change_log under
// "Slate Review · note" with who made it (the label Slate Review's notes have always used). The note is staff text about a
// city's week, never a message to a player.

import { authenticateMatchOpsRead } from "@/lib/matchOpsAuth";
import { makeServerClient } from "@/lib/supabaseServer";
import { CITY_SCOPES } from "@/lib/cityScope";
import { supabaseLogStore } from "@/lib/changeLog";
import { lwScopeOf, notesTableMissing, NOTES_TABLE } from "@/lib/lastWeekByCityAccess";
import { dowOfYmd, type LwNote } from "@/lib/lastWeekByCityView";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const MAX = 4000;

export async function PUT(req: Request) {
  const auth = await authenticateMatchOpsRead(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const scope = lwScopeOf(auth);
  if (scope === undefined) return Response.json({ error: "This account is confined to a city Clubhouse does not recognise." }, { status: 403 });

  const b = (await req.json().catch(() => null)) as { city?: string; weekStart?: string; body?: string } | null;
  const city = (b?.city ?? "").trim();
  const weekStart = (b?.weekStart ?? "").trim();
  const body = (b?.body ?? "").trim();
  if (!CITY_SCOPES.some((c) => c.name === city)) return Response.json({ error: "Unknown city." }, { status: 400 });
  if (scope && city !== scope) return Response.json({ error: "That city is not yours." }, { status: 403 });
  if (!YMD.test(weekStart) || dowOfYmd(weekStart) !== 1) return Response.json({ error: "weekStart must be a Monday, YYYY-MM-DD" }, { status: 400 });
  if (body.length > MAX) return Response.json({ error: `A note is at most ${MAX} characters.` }, { status: 400 });

  const sb = makeServerClient();
  const prev = await sb.from(NOTES_TABLE).select("body").eq("city", city).eq("week_start", weekStart).maybeSingle();
  if (prev.error) {
    if (notesTableMissing(prev.error)) return Response.json({ error: "Notes need migration 0283 (city_week_notes), which is not applied yet. Nothing was saved." }, { status: 503 });
    return Response.json({ error: prev.error.message }, { status: 500 });
  }
  const before = prev.data ? String(prev.data.body) : null;
  if ((before ?? "") === body) return Response.json({ ok: true, unchanged: true, note: null });

  let note: LwNote | null = null;
  if (!body) {
    const { error } = await sb.from(NOTES_TABLE).delete().eq("city", city).eq("week_start", weekStart);
    if (error) return Response.json({ error: error.message }, { status: 500 });
  } else {
    const { data, error } = await sb.from(NOTES_TABLE)
      .upsert({ city, week_start: weekStart, body, updated_by: auth.email, updated_at: new Date().toISOString() }, { onConflict: "city,week_start" })
      .select("city, week_start, body, updated_by, updated_at").single();
    if (error) return Response.json({ error: error.message }, { status: 500 });
    note = { city: String(data.city), weekStart: String(data.week_start).slice(0, 10), body: String(data.body), updatedBy: String(data.updated_by), updatedAt: String(data.updated_at) };
  }

  try {
    await supabaseLogStore().insert({
      saveId: crypto.randomUUID(), at: new Date().toISOString(), actorName: auth.email, actorEmail: auth.email,
      source: "Slate Review · note", env: "production", matchId: null,
      matchName: `Slate Review · ${city} · week of ${weekStart}`,
      method: body ? "PUT" : "DELETE", endpoint: `/last-week-by-city/notes/${encodeURIComponent(city)}/${weekStart}`, body: {}, outcome: "landed", serverSaid: null,
      changes: [{ key: "note", field: "Note", before, after: body || null }],
    });
  } catch (e) {
    console.error("[last-week-by-city/notes] change_log insert failed (note write already applied):", e);
  }
  return Response.json({ ok: true, note });
}
