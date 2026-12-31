"use client";

// BOT QUESTIONS (Figma 23785:45, Ryan 2026-12-30; it was 22234:44). What the bot asked, and the answer box
// on the question itself: Ryan answers here, the answer is remembered for the bot unless he unticks it, and
// the player is messaged ONLY when "Also send to the player" is ticked. Questions that ask the same thing
// are one row; one answer closes them all. "Not needed" closes without teaching the bot. After either, the
// next question opens. Saved answers are edited and removed here, and a new or edited answer that conflicts
// with a saved one or the playbook is shown beside it before anything is saved.
// Below 1024px: one pane at a time, the list, then the question with a back arrow.

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronLeft, RotateCw } from "lucide-react";
import { freshAccessToken } from "@/lib/crmSession";
import { answeredLabel, askedByText, escalationTrend, sendOption, REMEMBER_LABEL, SEND_LABEL, type WeekStrip } from "@/lib/botQuestions";
import { awaitingAgeLabel } from "@/lib/awaitingReply";

type Tab = "open" | "answered" | "saved" | "expired";
type QRow = {
  id: string; thread_id: string; question: string; best_guess: string | null; checked: string | null;
  status: "open" | "answered" | "escalated" | "not_needed" | "expired";
  created_at: string; answered_at: string | null; saved_answer_id: string | null; sent_message_id: string | null; escalation_note: string | null;
  group_id?: string | null; match_ends_at?: string | null;
  player_name: string; city_code: string | null; is_member: boolean; player_said: string | null; sent_text: string | null; can_send: boolean;
};
type SRow = { id: string; question: string; answer: string; created_at: string; updated_at: string };
type Resp = { tab: Tab; can_teach_bot: boolean; can_send: boolean; migrated: boolean; week: WeekStrip | null; counts: { open: number; answered: number; saved: number; expired: number }; rows: (QRow | SRow)[]; error?: string; not_ready?: boolean };
type Conflict = { source: "saved" | "playbook"; saved_answer_id: string | null; saved_question: string | null; says: string; why: string };
type Group = { key: string; rows: QRow[] };

// The frame's colours.
const INK = "#13241d", MUTED = "#7a8278", LINE = "#e4e6e0", GREEN = "#0e3b2c", LINK = "#1c7a4d";

async function call(path: string, init?: RequestInit) {
  const token = await freshAccessToken();
  if (!token) throw new Error("No active session. Sign in again.");
  const res = await fetch(path, { ...init, headers: { Authorization: `Bearer ${token}`, "content-type": "application/json", ...(init?.headers ?? {}) }, cache: "no-store" });
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw Object.assign(new Error(String(j.error ?? `HTTP ${res.status}`)), { body: j, status: res.status });
  return j;
}

/** Open questions as the list draws them: one row per group, in the order the oldest of each was asked. */
function groupsOf(rows: QRow[]): Group[] {
  const by = new Map<string, QRow[]>();
  for (const r of rows) { const k = r.group_id || r.id; by.set(k, [...(by.get(k) ?? []), r]); }
  return [...by].map(([key, rs]) => ({ key, rows: [...rs].sort((a, b) => a.created_at.localeCompare(b.created_at)) }))
    .sort((a, b) => a.rows[0].created_at.localeCompare(b.rows[0].created_at));
}
const who = (r: QRow) => [r.player_name, r.city_code].filter(Boolean).join(" · ");

export default function BotQuestions() {
  const [tab, setTab] = useState<Tab>("open");
  const [data, setData] = useState<Resp | null>(null);
  const [error, setError] = useState<{ text: string; notReady: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNowMs(Date.now()), 30_000); return () => clearInterval(t); }, []);

  const load = useCallback(async (t: Tab): Promise<Resp | null> => {
    setLoading(true);
    try {
      const j = (await call(`/api/crm/bot-questions?tab=${t}`)) as unknown as Resp;
      setData(j);
      setError(null);
      return j;
    } catch (e) {
      const body = (e as { body?: { not_ready?: boolean } }).body;
      setError({ text: e instanceof Error ? e.message : "error", notReady: body?.not_ready === true });
      return null;
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(tab); }, [tab, load]);

  const rows = useMemo(() => (data?.tab === tab ? data.rows : []), [data, tab]);
  const groups = useMemo(() => (tab === "open" ? groupsOf(rows as QRow[]) : []), [rows, tab]);
  const counts = data?.counts ?? { open: 0, answered: 0, saved: 0, expired: 0 };
  const canTeach = data?.can_teach_bot === true;

  // The first open question is open when the page loads on a wide screen, as in the frame.
  useEffect(() => {
    if (tab !== "open" || selectedId || !groups.length) return;
    if (typeof window !== "undefined" && window.matchMedia("(min-width: 1024px)").matches) setSelectedId(groups[0].key);
  }, [tab, groups, selectedId]);

  const selectedGroup = tab === "open" ? groups.find((g) => g.key === selectedId) ?? null : null;
  const selectedRow = tab !== "open" ? rows.find((r) => r.id === selectedId) ?? null : null;
  const hasSelection = !!selectedGroup || !!selectedRow;

  // AFTER AN ANSWER OR "NOT NEEDED": the next question in the list opens.
  const afterResolve = useCallback(async (doneKey: string, note: string) => {
    const before = groups.map((g) => g.key);
    const next = before[before.indexOf(doneKey) + 1] ?? before[before.indexOf(doneKey) - 1] ?? null;
    setFlash(note);
    const j = await load("open");
    const left = j ? groupsOf(j.rows as QRow[]).map((g) => g.key) : [];
    setSelectedId(next && left.includes(next) ? next : left[0] ?? null);
  }, [groups, load]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 lg:pl-[var(--mo-rail-w)]" style={{ background: "#fafaf6" }} data-testid="bot-questions">
      {/* the list */}
      <div className={`${hasSelection ? "hidden lg:flex" : "flex"} min-h-0 w-full flex-col border-r bg-white pt-[18px] lg:w-[380px] lg:shrink-0`} style={{ borderColor: LINE }}>
        <div className="flex flex-col gap-3 px-[18px] pb-3">
          <div className="flex items-center gap-2">
            <h1 className="flex-1 text-[20px] font-bold" style={{ color: INK }}>Bot Questions</h1>
            <button type="button" aria-label="Refresh" onClick={() => void load(tab)} className="rounded-full p-1 hover:bg-[#eef0eb]" style={{ color: MUTED }}><RotateCw aria-hidden className="h-[16px] w-[16px]" /></button>
          </div>
          <div className="flex self-start rounded-[9px] bg-[#eef0eb] p-[3px]" role="tablist">
            {([["open", "Open", counts.open], ["answered", "Answered", counts.answered], ["saved", "Saved", counts.saved], ["expired", "Expired", counts.expired]] as const).map(([k, label, n]) => (
              <button key={k} type="button" role="tab" aria-selected={tab === k} data-testid={`bq-tab-${k}`} onClick={() => { setTab(k); setSelectedId(null); setFlash(null); }}
                className={`whitespace-pre rounded-[7px] px-[13px] py-[7px] text-[12.5px] ${tab === k ? "bg-white font-semibold" : "font-medium"}`} style={{ color: tab === k ? INK : MUTED }}>
                {`${label}  ${n}`}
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
            <p className="px-[18px] py-6 text-[12px]" style={{ color: MUTED }}>Loading…</p>
          ) : rows.length === 0 ? (
            <p className="px-[18px] py-8 text-center text-[13px]" style={{ color: MUTED }}>
              {tab === "open" ? "No open questions. The bot isn't waiting on you." : tab === "answered" ? "Nothing answered yet." : tab === "saved" ? "No saved answers yet." : "Nothing has expired. A question about one match moves here once that match is over."}
            </p>
          ) : tab === "open" ? (
            groups.map((g, i) => (
              <Row key={g.key} first={i === 0} active={g.key === selectedId} onClick={() => { setSelectedId(g.key); setFlash(null); }} title={g.rows[0].question}
                sub={askedByText(g.rows.length) || who(g.rows[0])} right={awaitingAgeLabel(g.rows[0].created_at, nowMs)} />
            ))
          ) : tab === "saved" ? (
            (rows as SRow[]).map((r, i) => <Row key={r.id} first={i === 0} active={r.id === selectedId} onClick={() => setSelectedId(r.id)} title={r.question} sub={r.answer} />)
          ) : (
            (rows as QRow[]).map((r, i) => (
              <Row key={r.id} first={i === 0} active={r.id === selectedId} onClick={() => setSelectedId(r.id)} title={r.question}
                sub={[who(r), answeredLabel(r)].filter(Boolean).join(" · ")} />
            ))
          )}
        </div>
      </div>

      {/* the question */}
      <section className={`${hasSelection ? "flex" : "hidden lg:flex"} min-h-0 min-w-0 flex-1 flex-col overflow-y-auto`}>
        <div className="flex flex-col gap-[14px] px-4 pb-9 pt-5 min-[900px]:px-9 min-[900px]:pt-[26px]">
          {hasSelection && (
            <button type="button" onClick={() => setSelectedId(null)} className="-ml-1 flex items-center gap-1 text-[13px] font-semibold lg:hidden" style={{ color: INK }}>
              <ChevronLeft aria-hidden className="h-4 w-4" /> Bot Questions
            </button>
          )}
          {flash && <p className="rounded-[9px] bg-[#eaf6ee] px-[13px] py-2 text-[12.5px] font-medium" style={{ color: GREEN }} data-testid="bq-flash">{flash}</p>}
          {selectedGroup ? (
            <OpenQuestion key={selectedGroup.key} group={selectedGroup} canTeach={canTeach} canSend={data?.can_send === true} migrated={data?.migrated === true}
              onDone={(note) => void afterResolve(selectedGroup.key, note)} onOpenSaved={(id) => { setTab("saved"); setSelectedId(id); }} />
          ) : selectedRow && tab === "saved" ? (
            <SavedEditor key={selectedRow.id} row={selectedRow as SRow} canTeach={canTeach} onChanged={() => { setSelectedId(null); void load("saved"); }} />
          ) : selectedRow ? (
            <ClosedQuestion key={selectedRow.id} q={selectedRow as QRow} canTeach={canTeach} onSaved={() => void load(tab)} />
          ) : (
            <p className="hidden py-16 text-center text-[13px] lg:block" style={{ color: MUTED }}>Pick a question from the list.</p>
          )}
          {data?.week && <WeekBar week={data.week} />}
        </div>
      </section>
    </div>
  );
}

function Row({ title, sub, right, active, first, onClick }: { title: string; sub: string; right?: string; active: boolean; first: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} data-testid="bq-row"
      className={`flex w-full items-start gap-[10px] py-[11px] pr-[18px] text-left ${active ? "pl-[14px]" : "pl-[18px] hover:bg-[#fafaf6]"}`}
      style={active ? { background: "#eaf6ee", borderLeft: "4px solid #2cdb87" } : first ? undefined : { borderTop: `1px solid ${LINE}` }}>
      <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
        <span className="text-[13px] font-semibold leading-snug" style={{ color: INK }}>{title}</span>
        <span className="truncate text-[11.5px]" style={{ color: MUTED }}>{sub}</span>
      </span>
      {right && <span className="shrink-0 text-[11.5px] font-semibold text-[#a8701a]">{right}</span>}
    </button>
  );
}

const LABEL = "text-[10px] font-semibold tracking-[0.06em]";
const BTN = "rounded-[8px] border px-[13px] py-2 text-[12.5px] font-semibold disabled:opacity-40";

function Tick({ checked, disabled, onChange, label, testId, title }: { checked: boolean; disabled?: boolean; onChange: (v: boolean) => void; label: string; testId: string; title?: string }) {
  return (
    <label className={`flex items-center gap-[7px] ${disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`} title={title}>
      <input type="checkbox" className="sr-only" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} data-testid={testId} />
      <span aria-hidden className="flex size-4 items-center justify-center rounded-[4px] border" style={checked ? { background: LINK, borderColor: LINK } : { background: "#fff", borderColor: "#c9cec6" }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {checked && <img alt="" src="/bot-questions-tick.svg" width={10} height={10} />}
      </span>
      <span className="whitespace-nowrap text-[12.5px] font-medium" style={{ color: INK }}>{label}</span>
    </label>
  );
}

function ConflictPanel({ conflicts, checkFailed, mine, busy, onSaveAnyway, onBack, onOpenSaved }: {
  conflicts: Conflict[]; checkFailed: string | null; mine: string; busy: boolean; onSaveAnyway: () => void; onBack: () => void; onOpenSaved?: (id: string) => void;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-[9px] border border-[#e2c58f] bg-[#fff8ea] px-[13px] py-3" data-testid="bq-conflict">
      <p className="text-[13px] font-semibold" style={{ color: INK }}>
        {checkFailed ? "This answer couldn't be checked against what the bot already knows." : "This doesn't match what the bot already knows. Nothing has been saved."}
      </p>
      {checkFailed && <p className="text-[12.5px]" style={{ color: MUTED }}>{checkFailed}</p>}
      {conflicts.map((c, i) => (
        <div key={i} className="flex flex-col gap-1 rounded-[8px] bg-white px-3 py-[10px]" style={{ border: `1px solid ${LINE}` }}>
          <span className={LABEL} style={{ color: MUTED }}>{c.source === "saved" ? "A SAVED ANSWER SAYS" : "THE PLAYBOOK SAYS"}</span>
          {c.saved_question && <p className="text-[12.5px]" style={{ color: MUTED }}>{c.saved_question}</p>}
          <p className="text-[14px]" style={{ color: INK }}>{c.says}</p>
          {c.why && <p className="text-[12px]" style={{ color: MUTED }}>{c.why}</p>}
          {c.source === "saved" && c.saved_answer_id && onOpenSaved && (
            <button type="button" onClick={() => onOpenSaved(c.saved_answer_id!)} className="self-start text-[12.5px] font-semibold" style={{ color: LINK }}>Edit that saved answer</button>
          )}
        </div>
      ))}
      <div className="flex flex-col gap-1 rounded-[8px] bg-white px-3 py-[10px]" style={{ border: `1px solid ${LINE}` }}>
        <span className={LABEL} style={{ color: MUTED }}>YOUR NEW ANSWER SAYS</span>
        <p className="text-[14px]" style={{ color: INK }}>{mine}</p>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onBack} disabled={busy} className={`${BTN} bg-white`} style={{ borderColor: "#d8dbd4", color: INK }}>Go back and edit</button>
        <button type="button" onClick={onSaveAnyway} disabled={busy} data-testid="bq-save-anyway" className={`${BTN} text-white`} style={{ background: GREEN, borderColor: GREEN }}>{busy ? "Saving…" : "Save my answer anyway"}</button>
      </div>
    </div>
  );
}

function OpenQuestion({ group, canTeach, canSend, migrated, onDone, onOpenSaved }: { group: Group; canTeach: boolean; canSend: boolean; migrated: boolean; onDone: (note: string) => void; onOpenSaved: (id: string) => void }) {
  const q = group.rows[0];
  const n = group.rows.length;
  const guess = group.rows.find((r) => r.best_guess)?.best_guess ?? "";
  const [text, setText] = useState("");
  const [remember, setRemember] = useState(true);
  const [send, setSend] = useState(false);
  const [busy, setBusy] = useState<"answer" | "not_needed" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ conflicts: Conflict[]; checkFailed: string | null } | null>(null);
  const option = sendOption(group.rows);
  const sendOff = !canSend ? "You don't have permission to send messages." : !option.enabled ? option.note : null;

  const run = async (action: "answer" | "not_needed", confirm = false) => {
    setBusy(action);
    setErr(null);
    try {
      const j = await call(`/api/crm/bot-questions/${q.id}/resolve`, {
        method: "POST",
        body: JSON.stringify(action === "not_needed" ? { action } : { action, text, remember, send_to_player: send && !sendOff, confirm }),
      }) as { closed?: number; sent?: { sent: boolean; why: string | null }[] };
      const closed = Number(j.closed ?? 0);
      const went = (j.sent ?? []).filter((s) => s.sent).length, notSent = (j.sent ?? []).filter((s) => !s.sent);
      const parts = [
        action === "not_needed" ? `Closed as not needed${closed > 1 ? ` (${closed} questions)` : ""}. The bot was taught nothing.`
          : `${closed > 1 ? `${closed} questions answered` : "Answered"}${remember ? ", and the bot will use it from its next reply" : ", not saved for the bot"}.`,
        action === "answer" && send && !sendOff ? `Sent to ${went} of ${(j.sent ?? []).length} ${(j.sent ?? []).length === 1 ? "player" : "players"}.` : action === "answer" ? "No player was messaged." : "",
        notSent.length ? `Not sent: ${[...new Set(notSent.map((s) => s.why ?? "unknown reason"))].join(" ")}` : "",
      ];
      onDone(parts.filter(Boolean).join(" "));
    } catch (e) {
      const b = (e as { body?: { conflicts?: Conflict[]; check_failed?: string }; status?: number }).body;
      if ((e as { status?: number }).status === 409 && (b?.conflicts?.length || b?.check_failed)) setConflict({ conflicts: b.conflicts ?? [], checkFailed: b.check_failed ?? null });
      else setErr(e instanceof Error ? e.message : "error");
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <div className="flex items-start gap-6">
        <div className="flex min-w-0 flex-1 flex-col gap-[5px]">
          <h2 className="text-[22px] font-bold leading-tight" style={{ color: INK }} data-testid="bq-question">{q.question}</h2>
          <p className="text-[12.5px]" style={{ color: MUTED }}>{group.rows.map((r, i) => (i ? who(r).replace(/^Number ending/, "number ending") : who(r))).join(", ")}</p>
        </div>
        <Link href={`/match-ops/player-chats?threadId=${encodeURIComponent(q.thread_id)}`} data-testid="bq-open-chat" className={`${BTN} shrink-0 bg-white`} style={{ borderColor: "#d8dbd4", color: INK }}>Open chat</Link>
      </div>

      <div className="flex flex-col gap-3 rounded-[12px] bg-white p-4" style={{ border: `1.5px solid ${GREEN}` }} data-testid="bq-answer-card">
        <div className="flex items-center justify-between">
          <span className={LABEL} style={{ color: MUTED }}>YOUR ANSWER</span>
          {canTeach && guess && (
            <button type="button" onClick={() => { setText(guess); setConflict(null); }} data-testid="bq-use-guess" className="text-[12.5px] font-semibold" style={{ color: LINK }}>Use the bot&apos;s guess</button>
          )}
        </div>
        {!canTeach ? (
          <p className="text-[14px]" style={{ color: INK }}>Only someone with the Teach the bot right can answer the bot.</p>
        ) : conflict ? (
          <ConflictPanel conflicts={conflict.conflicts} checkFailed={conflict.checkFailed} mine={text} busy={busy != null}
            onSaveAnyway={() => void run("answer", true)} onBack={() => setConflict(null)} onOpenSaved={onOpenSaved} />
        ) : (
          <>
            <textarea value={text} onChange={(e) => setText(e.target.value)} data-testid="bq-answer-text" aria-label="Your answer" placeholder="Write the answer the bot should give."
              className="min-h-[92px] w-full resize-y rounded-[9px] border bg-[#fbfcfa] px-[13px] py-3 text-base outline-none focus:border-[#0e3b2c] min-[900px]:text-[14px]" style={{ borderColor: LINE, color: INK }} />
            <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-3">
              <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
                <Tick checked={remember} onChange={setRemember} label={REMEMBER_LABEL} testId="bq-remember" />
                <Tick checked={send && !sendOff} disabled={!!sendOff} onChange={setSend} label={n > 1 ? "Also send to the players" : SEND_LABEL} testId="bq-send" title={sendOff ?? undefined} />
              </div>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => void run("not_needed")} disabled={busy != null || !migrated} data-testid="bq-not-needed"
                  title={migrated ? undefined : "Not needed can't be used until migration 0296 is applied."} className={`${BTN} bg-white`} style={{ borderColor: "#d8dbd4", color: INK }}>
                  {busy === "not_needed" ? "Closing…" : "Not needed"}
                </button>
                <button type="button" onClick={() => void run("answer")} disabled={busy != null || !text.trim() || (!remember && !(send && !sendOff))} data-testid="bq-answer"
                  title={!remember && !(send && !sendOff) ? "Tick one of the boxes, or use Not needed." : undefined} className={`${BTN} text-white`} style={{ background: GREEN, borderColor: GREEN }}>
                  {busy === "answer" ? "Saving…" : "Answer the bot"}
                </button>
              </div>
            </div>
            {(sendOff || option.note) && <p className="text-[12px]" style={{ color: MUTED }} data-testid="bq-send-note">{sendOff ?? option.note}</p>}
            {send && !sendOff && <p className="text-[12px] font-medium text-[#a8701a]">{n > 1 ? "This text goes to the players exactly as written." : "This text goes to the player exactly as written."}</p>}
            {!migrated && <p className="text-[12px]" style={{ color: MUTED }}>Not needed is off until migration 0296 is applied.</p>}
            {n > 1 && <p className="text-[12px]" style={{ color: MUTED }}>{`One answer closes all ${n} questions.`}</p>}
          </>
        )}
        {err && <p className="text-[12.5px] font-semibold text-[#a82a18]" data-testid="bq-error">{err}</p>}
      </div>

      <div className="flex flex-col gap-[7px] rounded-[12px] bg-white px-4 py-[14px]" style={{ border: `1px solid ${LINE}` }}>
        <span className={LABEL} style={{ color: MUTED }}>{n > 1 ? "WHAT THE PLAYERS SAID" : "WHAT THE PLAYER SAID"}</span>
        {group.rows.map((r) => (
          <div key={r.id} className="flex flex-col gap-[2px]">
            {n > 1 && <Link href={`/match-ops/player-chats?threadId=${encodeURIComponent(r.thread_id)}`} className="self-start text-[11.5px] font-semibold" style={{ color: LINK }}>{who(r)}</Link>}
            <p className="text-[14px]" style={{ color: INK }}>{r.player_said ? `"${r.player_said}"` : <i style={{ color: MUTED }}>(no text, see the chat)</i>}</p>
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-[7px] rounded-[12px] bg-[#f1f2ed] px-4 py-[14px]">
        <span className={LABEL} style={{ color: MUTED }}>WHAT THE BOT THINKS</span>
        <p className="text-[14px]" style={{ color: INK }}>{guess || <i style={{ color: MUTED }}>(no guess)</i>}</p>
        {q.checked && <p className="text-[12px]" style={{ color: MUTED }}>Checked: {q.checked}</p>}
      </div>
    </>
  );
}

// An answered, not needed or expired question. One that was answered in the chat and not saved can still be
// saved for the bot from here (the route that always did that: /answer with save).
function ClosedQuestion({ q, canTeach, onSaved }: { q: QRow; canTeach: boolean; onSaved: () => void }) {
  const [text, setText] = useState(q.sent_text ?? "");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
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
  const canSaveLater = q.status === "answered" && !q.saved_answer_id && canTeach;
  return (
    <>
      <div className="flex items-start gap-6">
        <div className="flex min-w-0 flex-1 flex-col gap-[5px]">
          <h2 className="text-[22px] font-bold leading-tight" style={{ color: INK }} data-testid="bq-question">{q.question}</h2>
          <p className="text-[12.5px]" style={{ color: MUTED }}>{[who(q), answeredLabel(q)].filter(Boolean).join(" · ")}</p>
        </div>
        <Link href={`/match-ops/player-chats?threadId=${encodeURIComponent(q.thread_id)}`} data-testid="bq-open-chat" className={`${BTN} shrink-0 bg-white`} style={{ borderColor: "#d8dbd4", color: INK }}>Open chat</Link>
      </div>
      {q.status === "expired" && <p className="rounded-[12px] bg-[#f1f2ed] px-4 py-[14px] text-[14px]" style={{ color: INK }}>This was about one match, and that match is over. It is kept here and was never answered.</p>}
      {q.status === "not_needed" && <p className="rounded-[12px] bg-[#f1f2ed] px-4 py-[14px] text-[14px]" style={{ color: INK }}>Closed as not needed. The bot was taught nothing.</p>}
      {canSaveLater ? (
        <div className="flex flex-col gap-3 rounded-[12px] bg-white p-4" style={{ border: `1.5px solid ${GREEN}` }}>
          <span className={LABEL} style={{ color: MUTED }}>{q.sent_text ? "WHAT WAS SENT · NOT SAVED" : "NOT SAVED FOR THE BOT"}</span>
          <textarea value={text} onChange={(e) => setText(e.target.value)} data-testid="bq-save-text" aria-label="Answer to save"
            className="min-h-[92px] w-full resize-y rounded-[9px] border bg-[#fbfcfa] px-[13px] py-3 text-base outline-none focus:border-[#0e3b2c] min-[900px]:text-[14px]" style={{ borderColor: LINE, color: INK }} />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="min-w-0 flex-1 text-[12px]" style={{ color: MUTED }}>Save it and the bot uses it for anyone who asks something similar. This doesn&apos;t message the player.</p>
            <button type="button" onClick={() => void save()} disabled={busy || !text.trim()} data-testid="bq-save" className={`${BTN} text-white`} style={{ background: GREEN, borderColor: GREEN }}>{busy ? "Saving…" : "Save for next time"}</button>
          </div>
          {msg && <p className={`text-[12.5px] font-semibold ${msg.ok ? "text-[#0e3b2c]" : "text-[#a82a18]"}`}>{msg.text}</p>}
        </div>
      ) : q.sent_text ? (
        <div className="flex flex-col gap-[7px] rounded-[12px] bg-white px-4 py-[14px]" style={{ border: `1px solid ${LINE}` }}>
          <span className={LABEL} style={{ color: MUTED }}>WHAT WAS SENT</span>
          <p className="text-[14px]" style={{ color: INK }}>{q.sent_text}</p>
        </div>
      ) : null}
      <div className="flex flex-col gap-[7px] rounded-[12px] bg-white px-4 py-[14px]" style={{ border: `1px solid ${LINE}` }}>
        <span className={LABEL} style={{ color: MUTED }}>WHAT THE PLAYER SAID</span>
        <p className="text-[14px]" style={{ color: INK }}>{q.player_said ? `"${q.player_said}"` : <i style={{ color: MUTED }}>(no text, see the chat)</i>}</p>
      </div>
      <div className="flex flex-col gap-[7px] rounded-[12px] bg-[#f1f2ed] px-4 py-[14px]">
        <span className={LABEL} style={{ color: MUTED }}>WHAT THE BOT THINKS</span>
        <p className="text-[14px]" style={{ color: INK }}>{q.best_guess || <i style={{ color: MUTED }}>(no guess)</i>}</p>
        {q.checked && <p className="text-[12px]" style={{ color: MUTED }}>Checked: {q.checked}</p>}
        {q.escalation_note && <p className="text-[12px]" style={{ color: MUTED }}>{q.escalation_note}</p>}
      </div>
    </>
  );
}

function SavedEditor({ row, canTeach, onChanged }: { row: SRow; canTeach: boolean; onChanged: () => void }) {
  const [question, setQuestion] = useState(row.question);
  const [answer, setAnswer] = useState(row.answer);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ conflicts: Conflict[]; checkFailed: string | null } | null>(null);
  const changed = question.trim() !== row.question || answer.trim() !== row.answer;
  const run = async (method: "PATCH" | "DELETE", confirm = false) => {
    setBusy(true);
    setMsg(null);
    try {
      await call(`/api/crm/bot-answers/${row.id}`, method === "PATCH" ? { method, body: JSON.stringify({ question, answer, confirm }) } : { method });
      onChanged();
    } catch (e) {
      const b = (e as { body?: { conflicts?: Conflict[]; check_failed?: string }; status?: number }).body;
      if (method === "PATCH" && (e as { status?: number }).status === 409 && (b?.conflicts?.length || b?.check_failed)) setConflict({ conflicts: b.conflicts ?? [], checkFailed: b.check_failed ?? null });
      else setMsg(`${method === "PATCH" ? "Not saved" : "Not removed"}: ${e instanceof Error ? e.message : "error"}`);
    } finally {
      setBusy(false);
    }
  };
  const field = "w-full rounded-[9px] border bg-[#fbfcfa] px-[13px] py-[10px] text-base outline-none focus:border-[#0e3b2c] min-[900px]:text-[14px]";
  return (
    <div className="flex flex-col gap-3 rounded-[12px] bg-white p-4" style={{ border: `1.5px solid ${GREEN}` }} data-testid="bq-saved-editor">
      <span className={LABEL} style={{ color: MUTED }}>SAVED ANSWER</span>
      {conflict ? (
        <ConflictPanel conflicts={conflict.conflicts} checkFailed={conflict.checkFailed} mine={answer} busy={busy} onSaveAnyway={() => void run("PATCH", true)} onBack={() => setConflict(null)} />
      ) : (
        <>
          <label className={LABEL} style={{ color: MUTED }} htmlFor="bq-saved-q">QUESTION</label>
          <input id="bq-saved-q" value={question} onChange={(e) => setQuestion(e.target.value)} disabled={!canTeach} className={field} style={{ borderColor: LINE, color: INK }} />
          <label className={LABEL} style={{ color: MUTED }} htmlFor="bq-saved-a">ANSWER</label>
          <textarea id="bq-saved-a" value={answer} onChange={(e) => setAnswer(e.target.value)} rows={4} disabled={!canTeach} className={`${field} min-h-[92px] resize-y`} style={{ borderColor: LINE, color: INK }} />
          {canTeach ? (
            <div className="flex flex-wrap items-center gap-2">
              {confirmDelete ? (
                <>
                  <span className="text-[12.5px] font-semibold text-[#a3301f]">The bot stops using it right away.</span>
                  <button type="button" onClick={() => void run("DELETE")} disabled={busy} data-testid="bq-saved-remove-yes" className={`${BTN} text-white`} style={{ background: "#a3301f", borderColor: "#a3301f" }}>Remove it</button>
                  <button type="button" onClick={() => setConfirmDelete(false)} className={`${BTN} bg-white`} style={{ borderColor: "#d8dbd4", color: INK }}>Keep it</button>
                </>
              ) : (
                <button type="button" onClick={() => setConfirmDelete(true)} data-testid="bq-saved-remove" className={`${BTN} bg-white text-[#a3301f]`} style={{ borderColor: "#d8dbd4" }}>Remove</button>
              )}
              <span className="flex-1" />
              <button type="button" onClick={() => void run("PATCH")} disabled={busy || !changed || !question.trim() || !answer.trim()} data-testid="bq-saved-update" className={`${BTN} text-white`} style={{ background: GREEN, borderColor: GREEN }}>{busy ? "Saving…" : "Save changes"}</button>
            </div>
          ) : <p className="text-[12px]" style={{ color: MUTED }}>Only someone with the Teach the bot right can change saved answers.</p>}
        </>
      )}
      {msg && <p className="text-[12.5px] font-semibold text-[#a82a18]">{msg}</p>}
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
