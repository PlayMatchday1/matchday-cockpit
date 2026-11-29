// POST /api/crm/bot-questions/[id]/answer — close a bot question with a person's answer (0277).
//
//   { message_id, save }   from the chat: the reply Ryan just sent. save true also makes it a saved answer.
//   { text, save: true }   from the Bot Questions page: save an answered question's reply later (edited).
//
// TEACH THE BOT only (can_teach_bot, read fresh). This route never sends anything: the reply went out
// through /api/crm/send already. Logged in change_log with ids and lengths, never the text.
import { authenticateCrm } from "@/lib/crmAuth";
import { answerToSave, questionToSave } from "@/lib/botQuestions";
import { loggedWrite, must, sbRow } from "@/lib/botQuestionsServer";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateCrm(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  if (!auth.canTeachBot) return Response.json({ error: "Teaching the bot needs the TEACH THE BOT right." }, { status: 403 });
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { message_id?: unknown; save?: unknown; text?: unknown };
  const save = body.save === true;
  const sb = auth.supabase;

  const q = await sb.from("crm_bot_questions").select("id, thread_id, question, status, answered_at, sent_message_id, saved_answer_id").eq("id", id).maybeSingle();
  if (q.error) return Response.json({ error: q.error.message }, { status: 500 });
  if (!q.data) return Response.json({ error: "No such question" }, { status: 404 });
  if (save && q.data.saved_answer_id) return Response.json({ error: "This answer is saved already." }, { status: 409 });

  // The reply: a message in THIS chat that a person sent. From the chat it must be the viewer's own.
  let messageId = (q.data.sent_message_id as string | null) ?? null;
  let sentText: string | null = null;
  if (typeof body.message_id === "string") {
    const m = await sb.from("crm_messages").select("id, thread_id, direction, sent_by_user_id, body, sent_at").eq("id", body.message_id).maybeSingle();
    if (m.error || !m.data) return Response.json({ error: "That message wasn't found." }, { status: 400 });
    if (m.data.thread_id !== q.data.thread_id || m.data.direction !== "outbound" || m.data.sent_by_user_id !== auth.appUserId) {
      return Response.json({ error: "That message isn't your reply in this chat." }, { status: 400 });
    }
    messageId = m.data.id as string;
    sentText = (m.data.body as string | null) ?? null;
  }
  const answerText = typeof body.text === "string" && body.text.trim() ? body.text : sentText;
  if (save && !answerText?.trim()) return Response.json({ error: "There's no answer text to save." }, { status: 400 });

  const path = `/api/crm/bot-questions/${id}/answer`;
  let savedId: string | null = null;
  if (save) {
    const answer = answerToSave(answerText!);
    const r = await loggedWrite(sb, {
      actorEmail: auth.email, path, method: "POST", field: "Bot saved answer",
      summary: `Saved for next time (${answer.length} characters)`, body: { question_id: id, answer_length: answer.length },
      read: async () => (savedId ? sbRow(sb, "crm_bot_answers", savedId) : {}),
      write: async () => {
        const ins = must(await sb.from("crm_bot_answers").insert({
          question: questionToSave(q.data!.question as string), answer, source_question_id: id,
          created_by_user_id: auth.appUserId, updated_by_user_id: auth.appUserId,
        }).select("id").single());
        savedId = ins.data!.id as string;
      },
      landed: (after) => after.id === savedId,
    });
    if (!r.landed) return Response.json({ error: `The answer wasn't saved: ${r.error ?? "no read-back"}` }, { status: 502 });
  }

  const patch: Record<string, unknown> = {};
  if (!q.data.answered_at) Object.assign(patch, { status: "answered", answered_at: new Date().toISOString(), answered_by_user_id: auth.appUserId });
  if (messageId && !q.data.sent_message_id) patch.sent_message_id = messageId;
  if (savedId) patch.saved_answer_id = savedId;
  if (Object.keys(patch).length) {
    const r = await loggedWrite(sb, {
      actorEmail: auth.email, path, method: "PATCH", field: "Bot question", summary: savedId ? "Answered and saved" : "Answered, not saved",
      body: { question_id: id, saved: !!savedId, message_id: messageId },
      read: () => sbRow(sb, "crm_bot_questions", id),
      write: async () => { must(await sb.from("crm_bot_questions").update(patch).eq("id", id)); },
      landed: (after) => (savedId ? after.saved_answer_id === savedId : after.status === "answered"),
    });
    if (!r.landed) return Response.json({ error: `The question wasn't closed: ${r.error ?? "no read-back"}`, saved_answer_id: savedId }, { status: 502 });
  }
  return Response.json({ ok: true, saved_answer_id: savedId });
}
