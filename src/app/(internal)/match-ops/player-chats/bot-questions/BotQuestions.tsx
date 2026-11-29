"use client";

// BOT QUESTIONS (Figma 22234:44, Ryan 2026-11-29). The list of what the bot asked: Open, Answered, Saved.
// Answering happens in the chat itself (Open chat ›): Ryan replies to the player there and ticks "Save as
// the bot's answer". This page saves an answered reply later, and edits and deletes saved answers.
// Below 1024px: one pane at a time, the list, then the question with a back arrow.

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronLeft, RotateCw } from "lucide-react";
import { freshAccessToken } from "@/lib/crmSession";
import { answeredLabel, escalatesText, escalationTrend, type WeekStrip } from "@/lib/botQuestions";
import { awaitingAgeLabel } from "@/lib/awaitingReply";

type Tab = "open" | "answered" | "saved";
type QRow = {
  id: string; thread_id: string; question: string; best_guess: string | null; checked: string | null; status: "open" | "answered" | "escalated";
  escalate_at: string; created_at: string; answered_at: string | null; saved_answer_id: string | null; escalation_note: string | null;
  player_name: string; city_code: string | null; is_member: boolean; player_said: string | null; sent_text: string | null;
};
type SRow = { id: string; question: string; answer: string; created_at: string; updated_at: string };
type Resp = { tab: Tab; can_teach_bot: boolean; week: WeekStrip | null; counts: { open: number; answered: number; saved: number }; rows: (QRow | SRow)[]; error?: string; not_ready?: boolean };

const INK = "#13241d", MUTED = "#6b7772", FAINT = "#9aa39f", LINE = "#e3e3db";

async function call(path: string, init?: RequestInit) {
  const token = await freshAccessToken();
  if (!token) throw new Error("No active session. Sign in again.");
  const res = await fetch(path, { ...init, headers: { Authorization: `Bearer ${token}`, "content-type": "application/json", ...(init?.headers ?? {}) }, cache: "no-store" });
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw Object.assign(new Error(String(j.error ?? `HTTP ${res.status}`)), { body: j });
  return j;
}

export default function BotQuestions() {
  const [tab, setTab] = useState<Tab>("open");
  const [data, setData] = useState<Resp | null>(null);
  const [error, setError] = useState<{ text: string; notReady: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNowMs(Date.now()), 30_000); return () => clearInterval(t); }, []);

  const load = useCallback(async (t: Tab) => {
    setLoading(true);
    try {
      const j = (await call(`/api/crm/bot-questions?tab=${t}`)) as unknown as Resp;
      setData(j);
      setError(null);
    } catch (e) {
      const body = (e as { body?: { not_ready?: boolean } }).body;
      setError({ text: e instanceof Error ? e.message : "error", notReady: body?.not_ready === true });
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(tab); }, [tab, load]);

  const rows = data?.tab === tab ? data.rows : [];
  const selected = rows.find((r) => r.id === selectedId) ?? null;
  const counts = data?.counts ?? { open: 0, answered: 0, saved: 0 };
  const answeredThisWeek = useMemo(() => tab === "answered" ? (rows as QRow[]).filter((r) => r.answered_at && nowMs - Date.parse(r.answered_at) < 7 * 86400e3).length : 0, [rows, tab, nowMs]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 lg:pl-[var(--mo-rail-w)]" style={{ background: "#fafaf7" }} data-testid="bot-questions">
      {/* the list */}
      <div className={`${selected ? "hidden lg:flex" : "flex"} min-h-0 w-full flex-col border-r bg-white lg:w-[360px] lg:shrink-0`} style={{ borderColor: LINE }}>
        <div className="flex flex-col gap-3 px-[18px] pb-3 pt-[18px]">
          <div className="flex items-center gap-2">
            <h1 className="flex-1 text-[20px] font-bold" style={{ color: INK }}>Bot Questions</h1>
            <button type="button" aria-label="Refresh" onClick={() => void load(tab)} className="rounded-full p-1 text-[#5e6b66] hover:bg-[#f3f3ef]"><RotateCw aria-hidden className="h-[18px] w-[18px]" /></button>
          </div>
          <div className="flex gap-1 rounded-[10px] bg-[#f3f3ef] p-1" role="tablist">
            {([["open", "Open", counts.open], ["answered", "Answered", counts.answered], ["saved", "Saved", counts.saved]] as const).map(([k, label, n]) => (
              <button key={k} type="button" role="tab" aria-selected={tab === k} data-testid={`bq-tab-${k}`} onClick={() => { setTab(k); setSelectedId(null); }}
                className={`flex flex-1 items-center justify-center gap-1.5 rounded-[8px] py-[7px] text-[13px] ${tab === k ? "bg-white font-semibold" : "font-medium"}`} style={{ color: tab === k ? INK : "#5e6b66" }}>
                {label}
                {k !== "saved" ? (
                  <span className="rounded-full px-1.5 py-px text-[11px] font-semibold" style={k === "open" && n > 0 ? { background: "#d64531", color: "#fff" } : { background: LINE, color: "#5e6b66" }}>{n}</span>
                ) : <span>{n}</span>}
              </button>
            ))}
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto" data-testid="bq-list">
          {error ? (
            <p className="px-[18px] py-6 text-[13px]" style={{ color: error.notReady ? MUTED : "#a82a18" }}>
              {error.notReady ? "Bot Questions isn't switched on yet: migration 0277 hasn't been applied." : `Couldn't load: ${error.text}`}
            </p>
          ) : loading && !data ? (
            <p className="px-[18px] py-6 text-[12px]" style={{ color: FAINT }}>Loading…</p>
          ) : rows.length === 0 ? (
            <p className="px-[18px] py-8 text-center text-[13px]" style={{ color: FAINT }}>
              {tab === "open" ? "No open questions. The bot isn't waiting on you." : tab === "answered" ? "Nothing answered yet." : "No saved answers yet."}
            </p>
          ) : (
            <>
              {tab === "answered" && <p className="px-[18px] pb-[6px] pt-[14px] text-[11px] font-semibold tracking-[0.06em]" style={{ color: "#7a8580" }}>ANSWERED THIS WEEK · {answeredThisWeek}</p>}
              {rows.map((r) => tab === "saved" ? (
                <Row key={r.id} active={r.id === selectedId} onClick={() => setSelectedId(r.id)} title={(r as SRow).question} sub={(r as SRow).answer} />
              ) : (
                <Row key={r.id} active={r.id === selectedId} onClick={() => setSelectedId(r.id)} title={(r as QRow).question}
                  right={tab === "open" ? awaitingAgeLabel((r as QRow).created_at, nowMs) : undefined}
                  sub={[(r as QRow).player_name, (r as QRow).city_code, (r as QRow).is_member ? "Member" : null, tab === "answered" ? answeredLabel(r as QRow) : null].filter(Boolean).join(" · ")}
                  third={tab === "open" ? escalatesText(r as QRow, nowMs) : undefined} dim={tab === "answered"} />
              ))}
            </>
          )}
        </div>
      </div>

      {/* the question */}
      <section className={`${selected ? "flex" : "hidden lg:flex"} min-h-0 min-w-0 flex-1 flex-col overflow-y-auto`}>
        <div className="flex flex-col gap-5 px-4 py-6 min-[900px]:px-10 min-[900px]:py-8">
          {selected && (
            <button type="button" onClick={() => setSelectedId(null)} className="-ml-1 flex items-center gap-1 text-[13px] font-semibold lg:hidden" style={{ color: INK }}>
              <ChevronLeft aria-hidden className="h-4 w-4" /> Bot Questions
            </button>
          )}
          {!selected ? (
            <p className="hidden py-16 text-center text-[13px] lg:block" style={{ color: FAINT }}>Pick a question from the list.</p>
          ) : tab === "saved" ? (
            <SavedEditor key={selected.id} row={selected as SRow} canTeach={data?.can_teach_bot === true} onChanged={() => { setSelectedId(null); void load("saved"); }} />
          ) : (
            <QuestionView key={selected.id} q={selected as QRow} nowMs={nowMs} canTeach={data?.can_teach_bot === true} onSaved={() => void load(tab)} />
          )}
          {data?.week && <WeekBar week={data.week} />}
        </div>
      </section>
    </div>
  );
}

function Row({ title, sub, third, right, active, dim, onClick }: { title: string; sub: string; third?: string; right?: string; active: boolean; dim?: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} data-testid="bq-row"
      className={`flex w-full flex-col gap-1 px-[18px] py-3 text-left ${active ? "" : "hover:bg-[#fafaf7]"} ${dim && !active ? "opacity-60" : ""}`}
      style={active ? { background: "#eaf7f0", boxShadow: "inset 3px 0 0 #2cdb87" } : undefined}>
      <span className="flex w-full items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[14px] font-semibold" style={{ color: INK }}>{title}</span>
        {right && <span className="shrink-0 text-[12px] font-semibold text-[#c27a00]">{right}</span>}
      </span>
      <span className="block w-full truncate text-[12px]" style={{ color: MUTED }}>{sub}</span>
      {third && <span className="block text-[12px]" style={{ color: FAINT }}>{third}</span>}
    </button>
  );
}

function QuestionView({ q, nowMs, canTeach, onSaved }: { q: QRow; nowMs: number; canTeach: boolean; onSaved: () => void }) {
  const [text, setText] = useState(q.sent_text ?? "");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const when = escalatesText(q, nowMs);
  const asked = awaitingAgeLabel(q.created_at, nowMs);
  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await call(`/api/crm/bot-questions/${q.id}/answer`, { method: "POST", body: JSON.stringify({ text, save: true }) });
      setMsg({ ok: true, text: "Saved. The bot uses it from the next reply on." });
      onSaved();
    } catch (e) {
      setMsg({ ok: false, text: `Not saved: ${e instanceof Error ? e.message : "error"}` });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-[6px]">
          <span className="text-[11px] font-bold text-[#1f9e62]">BOT QUESTION</span>
          <h2 className="text-[24px] font-bold leading-tight" style={{ color: INK }} data-testid="bq-question">{q.question}</h2>
          <span className="text-[13px]" style={{ color: MUTED }}>{[q.player_name, q.city_code, q.is_member ? "Member" : null, asked ? `asked ${asked} ago` : null].filter(Boolean).join(" · ")}</span>
        </div>
        {when && <span className="rounded-full bg-[#fff4dc] px-3 py-[7px] text-[12px] font-semibold text-[#8a5a00]">{q.status === "open" ? `${when} if unanswered` : when}</span>}
        <Link href={`/match-ops/player-chats?threadId=${encodeURIComponent(q.thread_id)}`} data-testid="bq-open-chat"
          className="rounded-[8px] border border-[#d9d9d0] bg-white px-[14px] py-2 text-[13px] font-semibold" style={{ color: INK }}>Open chat ›</Link>
      </div>
      <Card label="WHAT THE PLAYER SAID"><p className="text-[15px]" style={{ color: INK }}>{q.player_said ? `"${q.player_said}"` : <i style={{ color: FAINT }}>(no text, see the chat)</i>}</p></Card>
      <div className="flex flex-col gap-2 rounded-[12px] border border-dashed bg-[#f4f4ef] px-5 py-4" style={{ borderColor: LINE }}>
        <span className="text-[11px] font-bold" style={{ color: "#7a8580" }}>WHAT THE BOT THINKS</span>
        <p className="text-[15px]" style={{ color: INK }}>{q.best_guess || <i style={{ color: FAINT }}>(no guess)</i>}</p>
        {q.checked && <p className="text-[12px]" style={{ color: "#7a8580" }}>Checked: {q.checked}</p>}
        {q.escalation_note && <p className="text-[12px]" style={{ color: "#7a8580" }}>{q.escalation_note}</p>}
      </div>
      {q.status !== "answered" ? (
        <Card label="YOUR ANSWER">
          <p className="text-[14px]" style={{ color: INK }}>Answer in the chat: open it, reply to the player, and leave <b>Save as the bot&apos;s answer</b> ticked so the bot knows next time.</p>
        </Card>
      ) : q.saved_answer_id ? (
        <Card label="YOUR ANSWER · SAVED"><p className="text-[15px]" style={{ color: INK }}>{q.sent_text ?? "Saved."}</p></Card>
      ) : (
        <div className="flex flex-col gap-3 rounded-[12px] border-[1.5px] bg-white px-5 py-4" style={{ borderColor: INK }}>
          <span className="text-[11px] font-bold" style={{ color: "#7a8580" }}>WHAT WAS SENT · NOT SAVED</span>
          {canTeach ? (
            <>
              <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} data-testid="bq-save-text"
                className="w-full resize-y rounded-[8px] border px-3 py-2 text-base outline-none focus:border-[#0e3b2c] min-[900px]:text-[15px]" style={{ borderColor: LINE, color: INK }} />
              <div className="flex flex-wrap items-center gap-3">
                <p className="min-w-0 flex-1 text-[12px]" style={{ color: MUTED }}>Save it and the bot uses it for anyone who asks something similar. This doesn&apos;t message the player again.</p>
                <button type="button" onClick={() => void save()} disabled={busy || !text.trim()} data-testid="bq-save"
                  className="rounded-[8px] bg-[#2cdb87] px-[18px] py-[10px] text-[14px] font-bold text-[#0b2e22] disabled:opacity-40">{busy ? "Saving…" : "Save for next time"}</button>
              </div>
            </>
          ) : <p className="text-[15px]" style={{ color: INK }}>{q.sent_text ?? "(not shown)"}</p>}
          {msg && <p className={`text-[12px] font-semibold ${msg.ok ? "text-[#0e3b2c]" : "text-[#a82a18]"}`}>{msg.text}</p>}
        </div>
      )}
    </>
  );
}

function SavedEditor({ row, canTeach, onChanged }: { row: SRow; canTeach: boolean; onChanged: () => void }) {
  const [question, setQuestion] = useState(row.question);
  const [answer, setAnswer] = useState(row.answer);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const changed = question.trim() !== row.question || answer.trim() !== row.answer;
  const run = async (method: "PATCH" | "DELETE") => {
    setBusy(true);
    setMsg(null);
    try {
      await call(`/api/crm/bot-answers/${row.id}`, method === "PATCH" ? { method, body: JSON.stringify({ question, answer }) } : { method });
      onChanged();
    } catch (e) {
      setMsg({ ok: false, text: `${method === "PATCH" ? "Not saved" : "Not deleted"}: ${e instanceof Error ? e.message : "error"}` });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-3 rounded-[12px] border bg-white px-5 py-4" style={{ borderColor: LINE }} data-testid="bq-saved-editor">
      <span className="text-[11px] font-bold text-[#1f9e62]">SAVED ANSWER</span>
      <label className="text-[11px] font-bold" style={{ color: "#7a8580" }}>QUESTION</label>
      <input value={question} onChange={(e) => setQuestion(e.target.value)} disabled={!canTeach}
        className="w-full rounded-[8px] border px-3 py-2 text-base outline-none focus:border-[#0e3b2c] min-[900px]:text-[15px]" style={{ borderColor: LINE, color: INK }} />
      <label className="text-[11px] font-bold" style={{ color: "#7a8580" }}>ANSWER</label>
      <textarea value={answer} onChange={(e) => setAnswer(e.target.value)} rows={4} disabled={!canTeach}
        className="w-full resize-y rounded-[8px] border px-3 py-2 text-base outline-none focus:border-[#0e3b2c] min-[900px]:text-[15px]" style={{ borderColor: LINE, color: INK }} />
      {canTeach && (
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={() => void run("PATCH")} disabled={busy || !changed || !question.trim() || !answer.trim()} data-testid="bq-saved-update"
            className="rounded-[8px] bg-[#2cdb87] px-[18px] py-[10px] text-[14px] font-bold text-[#0b2e22] disabled:opacity-40">Save changes</button>
          <span className="flex-1" />
          {confirmDelete ? (
            <>
              <span className="text-[12px] font-semibold text-[#a3301f]">The bot stops using it right away.</span>
              <button type="button" onClick={() => void run("DELETE")} disabled={busy} className="rounded-[8px] bg-[#a3301f] px-3 py-2 text-[13px] font-semibold text-white">Delete it</button>
              <button type="button" onClick={() => setConfirmDelete(false)} className="rounded-[8px] border px-3 py-2 text-[13px] font-semibold" style={{ borderColor: LINE, color: INK }}>Keep it</button>
            </>
          ) : (
            <button type="button" onClick={() => setConfirmDelete(true)} className="rounded-[8px] border px-3 py-2 text-[13px] font-semibold text-[#a3301f]" style={{ borderColor: LINE }}>Delete</button>
          )}
        </div>
      )}
      {!canTeach && <p className="text-[12px]" style={{ color: MUTED }}>Only someone with the Teach the bot right can change saved answers.</p>}
      {msg && <p className="text-[12px] font-semibold text-[#a82a18]">{msg.text}</p>}
    </div>
  );
}

function Card({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-2 rounded-[12px] border bg-white px-5 py-4" style={{ borderColor: LINE }}>
      <span className="text-[11px] font-bold" style={{ color: "#7a8580" }}>{label}</span>
      {children}
    </div>
  );
}

function WeekBar({ week }: { week: WeekStrip }) {
  const cell = (n: number, label: string) => (
    <span className="flex items-baseline gap-1.5 whitespace-nowrap"><b className="text-[18px] text-white">{n}</b><span className="text-[12px] text-[#cfe3da]">{label}</span></span>
  );
  return (
    <div className="flex flex-wrap items-center gap-x-7 gap-y-2 rounded-[12px] bg-[#0f3b2e] px-5 py-[14px]" data-testid="bq-week">
      <span className="text-[11px] font-bold text-[#8fd9b3]">LAST 7 DAYS</span>
      {cell(week.now.answeredByBot, "answered by the bot")}
      {cell(week.now.askedYou, "asked you")}
      {cell(week.now.escalated, "escalated to a person")}
      <span className="flex-1" />
      <span className="text-[12px] font-semibold text-[#2cdb87]">{escalationTrend(week)}</span>
    </div>
  );
}
