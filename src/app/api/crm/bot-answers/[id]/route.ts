// PATCH /api/crm/bot-answers/[id] { question?, answer? } — edit a saved answer.
// DELETE /api/crm/bot-answers/[id] — delete it: it stops reaching the bot at once (soft delete, kept for
// the record). TEACH THE BOT only (can_teach_bot, read fresh). Logged with lengths, never the text.
import { authenticateCrm } from "@/lib/crmAuth";
import { answerToSave, questionToSave } from "@/lib/botQuestions";
import { loggedWrite, must, sbRow } from "@/lib/botQuestionsServer";

async function gate(req: Request) {
  const auth = await authenticateCrm(req);
  if (!auth.ok) return { res: Response.json({ error: auth.error }, { status: auth.status }) };
  if (!auth.canTeachBot) return { res: Response.json({ error: "Teaching the bot needs the TEACH THE BOT right." }, { status: 403 }) };
  return { auth };
}

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const g = await gate(req);
  if (!g.auth) return g.res;
  const { id } = await ctx.params;
  const b = (await req.json().catch(() => ({}))) as { question?: unknown; answer?: unknown };
  const patch: Record<string, unknown> = {};
  if (typeof b.question === "string" && b.question.trim()) patch.question = questionToSave(b.question);
  if (typeof b.answer === "string" && b.answer.trim()) patch.answer = answerToSave(b.answer);
  if (!Object.keys(patch).length) return Response.json({ error: "Nothing to change." }, { status: 400 });
  Object.assign(patch, { updated_at: new Date().toISOString(), updated_by_user_id: g.auth.appUserId });
  const sb = g.auth.supabase;
  const r = await loggedWrite(sb, {
    actorEmail: g.auth.email, path: `/api/crm/bot-answers/${id}`, method: "PATCH", field: "Bot saved answer",
    summary: `Edited (${String(patch.answer ?? "").length || "question only"} characters)`, body: { answer_id: id, fields: Object.keys(patch).filter((k) => k === "question" || k === "answer") },
    read: () => sbRow(sb, "crm_bot_answers", id),
    write: async () => { must(await sb.from("crm_bot_answers").update(patch).eq("id", id).is("deleted_at", null)); },
    landed: (after) => (patch.answer == null || after.answer === patch.answer) && (patch.question == null || after.question === patch.question),
  });
  return r.landed ? Response.json({ ok: true }) : Response.json({ error: `Not saved: ${r.error ?? "the read-back didn't match"}` }, { status: 502 });
}

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const g = await gate(req);
  if (!g.auth) return g.res;
  const { id } = await ctx.params;
  const sb = g.auth.supabase;
  const r = await loggedWrite(sb, {
    actorEmail: g.auth.email, path: `/api/crm/bot-answers/${id}`, method: "DELETE", field: "Bot saved answer", summary: "Deleted",
    body: { answer_id: id },
    read: () => sbRow(sb, "crm_bot_answers", id),
    write: async () => { must(await sb.from("crm_bot_answers").update({ deleted_at: new Date().toISOString(), deleted_by_user_id: g.auth.appUserId }).eq("id", id).is("deleted_at", null)); },
    landed: (after) => after.deleted_at != null,
  });
  return r.landed ? Response.json({ ok: true }) : Response.json({ error: `Not deleted: ${r.error ?? "the read-back didn't match"}` }, { status: 502 });
}
