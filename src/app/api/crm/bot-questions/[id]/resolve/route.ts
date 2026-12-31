// POST /api/crm/bot-questions/[id]/resolve — answer or close a bot question from the Bot Questions page
// (Ryan, 2026-12-30; Figma 23785:45). It acts on the question AND every open question grouped with it:
// one answer closes them all.
//
//   { action: "answer", text, remember, send_to_player, confirm? }
//   { action: "not_needed" }                closes it and teaches the bot nothing (needs 0296)
//
// remember (on unless it is false) saves the answer for the bot. Before it is saved the answer is checked
// against the saved answers and the playbook: a conflict comes back as 409 with both sides and NOTHING is
// written. The same request with confirm: true saves it anyway.
//
// send_to_player sends the text to each player, through the ordinary send route with the caller's own
// session, so every rule of a person's send applies. IT IS SENT ONLY WHEN send_to_player IS EXACTLY true
// (resolveRequest): answering never messages a player otherwise. A chat whose WhatsApp window is closed is
// skipped and named in the answer. Sends go one at a time and are never retried.
//
// TEACH THE BOT only. Logged in change_log with ids and lengths, never the text.
import { authenticateCrm } from "@/lib/crmAuth";
import { answerToSave, questionToSave, resolveRequest, WINDOW_CLOSED_WHY } from "@/lib/botQuestions";
import { loggedWrite, must, sbRow, savedConflicts } from "@/lib/botQuestionsServer";
import { whatsappWindowExpired } from "@/lib/crmWindow";
import { POST as sendPOST } from "@/app/api/crm/send/route";

export const runtime = "nodejs";
export const maxDuration = 60;

type Q = { id: string; thread_id: string; question: string; status: string; answered_at: string | null; group_id?: string | null };

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await authenticateCrm(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  if (!auth.canTeachBot) return Response.json({ error: "Teaching the bot needs the TEACH THE BOT right." }, { status: 403 });
  const { id } = await ctx.params;
  const plan = resolveRequest(await req.json().catch(() => ({})));
  if ("error" in plan) return Response.json({ error: plan.error }, { status: 400 });
  const sb = auth.supabase;

  const q = await sb.from("crm_bot_questions").select("*").eq("id", id).maybeSingle();
  if (q.error) return Response.json({ error: q.error.message }, { status: 500 });
  if (!q.data) return Response.json({ error: "No such question" }, { status: 404 });
  const first = q.data as Q;
  const isOpen = (x: Q) => (x.status === "open" || x.status === "escalated") && !x.answered_at;
  if (!isOpen(first)) return Response.json({ error: "This question is already closed." }, { status: 409 });
  let members: Q[] = [first];
  if (first.group_id) {
    const g = await sb.from("crm_bot_questions").select("*").eq("group_id", first.group_id);
    if (g.error) return Response.json({ error: g.error.message }, { status: 500 });
    members = [first, ...((g.data ?? []) as Q[]).filter((x) => x.id !== first.id && isOpen(x))];
  }
  const path = `/api/crm/bot-questions/${id}/resolve`;
  const at = new Date().toISOString();

  if (plan.action === "not_needed") {
    let closed = 0;
    for (const m of members) {
      const r = await loggedWrite(sb, {
        actorEmail: auth.email, path, method: "PATCH", field: "Bot question", summary: "Not needed", body: { question_id: m.id, action: "not_needed" },
        read: () => sbRow(sb, "crm_bot_questions", m.id),
        write: async () => { must(await sb.from("crm_bot_questions").update({ status: "not_needed", closed_at: at, closed_by_user_id: auth.appUserId }).eq("id", m.id)); },
        landed: (after) => after.status === "not_needed",
      });
      if (!r.landed) {
        const why = /status_check|closed_at|closed_by_user_id/.test(r.error ?? "") ? "Not needed can't be used until migration 0296 is applied." : `The question wasn't closed: ${r.error ?? "no read-back"}`;
        return Response.json({ error: why, closed }, { status: 502 });
      }
      closed++;
    }
    return Response.json({ ok: true, closed });
  }

  if (plan.send && !auth.canSendMessages) return Response.json({ error: "You don't have permission to send messages." }, { status: 403 });

  // THE CONFLICT CHECK, before anything is written.
  if (plan.remember && !plan.confirm) {
    const c = await savedConflicts(sb, { question: first.question, answer: answerToSave(plan.text), exceptId: null });
    if (c.failed) return Response.json({ error: "conflict_check_failed", check_failed: c.failed }, { status: 409 });
    if (c.conflicts.length) return Response.json({ error: "conflict", conflicts: c.conflicts }, { status: 409 });
  }

  let savedId: string | null = null;
  if (plan.remember) {
    const answer = answerToSave(plan.text);
    const r = await loggedWrite(sb, {
      actorEmail: auth.email, path, method: "POST", field: "Bot saved answer",
      summary: `Saved for next time (${answer.length} characters)`, body: { question_id: id, answer_length: answer.length, questions_closed: members.length },
      read: async () => (savedId ? sbRow(sb, "crm_bot_answers", savedId) : {}),
      write: async () => {
        const ins = must(await sb.from("crm_bot_answers").insert({
          question: questionToSave(first.question), answer, source_question_id: id,
          created_by_user_id: auth.appUserId, updated_by_user_id: auth.appUserId,
        }).select("id").single());
        savedId = ins.data!.id as string;
      },
      landed: (after) => after.id === savedId,
    });
    if (!r.landed) return Response.json({ error: `The answer wasn't saved: ${r.error ?? "no read-back"}` }, { status: 502 });
  }

  // TO THE PLAYERS, only because the box was ticked. One at a time, never retried.
  const sent: { question_id: string; sent: boolean; why: string | null; message_id: string | null }[] = [];
  if (plan.send) {
    const seen = new Set<string>();
    for (const m of members) {
      if (seen.has(m.thread_id)) { sent.push({ question_id: m.id, sent: false, why: "Already sent to this player for another question.", message_id: null }); continue; }
      seen.add(m.thread_id);
      const [t, li] = await Promise.all([
        sb.from("crm_threads").select("channel").eq("id", m.thread_id).maybeSingle(),
        sb.from("crm_messages").select("sent_at").eq("thread_id", m.thread_id).eq("direction", "inbound").order("sent_at", { ascending: false }).limit(1).maybeSingle(),
      ]);
      if (t.error || !t.data) { sent.push({ question_id: m.id, sent: false, why: "The chat couldn't be read.", message_id: null }); continue; }
      if (whatsappWindowExpired((t.data.channel as string | null) ?? "sms", (li.data?.sent_at as string | undefined) ?? null, Date.now())) {
        sent.push({ question_id: m.id, sent: false, why: WINDOW_CLOSED_WHY, message_id: null });
        continue;
      }
      const res = await sendPOST(new Request(new URL("/api/crm/send", req.url), {
        method: "POST", headers: { authorization: req.headers.get("authorization") ?? "", "content-type": "application/json" },
        body: JSON.stringify({ thread_id: m.thread_id, body: plan.text }),
      }));
      const j = (await res.json().catch(() => ({}))) as { message?: { id?: string }; error?: unknown; send_error?: unknown };
      sent.push(res.ok ? { question_id: m.id, sent: true, why: null, message_id: j.message?.id ?? null }
        : { question_id: m.id, sent: false, why: String(j.send_error ?? j.error ?? `HTTP ${res.status}`).slice(0, 200), message_id: null });
    }
  }

  let closed = 0;
  for (const m of members) {
    const messageId = sent.find((s) => s.question_id === m.id)?.message_id ?? null;
    const patch = { status: "answered", answered_at: at, answered_by_user_id: auth.appUserId, saved_answer_id: savedId, sent_message_id: messageId };
    const r = await loggedWrite(sb, {
      actorEmail: auth.email, path, method: "PATCH", field: "Bot question", summary: savedId ? "Answered and saved" : "Answered, not saved",
      body: { question_id: m.id, saved: !!savedId, message_id: messageId, sent_to_player: !!messageId },
      read: () => sbRow(sb, "crm_bot_questions", m.id),
      write: async () => { must(await sb.from("crm_bot_questions").update(patch).eq("id", m.id)); },
      landed: (after) => after.status === "answered",
    });
    if (!r.landed) return Response.json({ error: `A question wasn't closed: ${r.error ?? "no read-back"}`, closed, saved_answer_id: savedId, sent }, { status: 502 });
    closed++;
  }
  return Response.json({ ok: true, closed, saved_answer_id: savedId, sent });
}
