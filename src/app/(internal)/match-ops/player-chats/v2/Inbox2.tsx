"use client";

// PLAYER CHATS 2.0 (Figma 9TgSk4sYqq4nNoTH73wRRs, page "Clubhouse · Player Chats 2.0").
//
// Two panes, queue and conversation; Player details docks on the right at 400px and collapses the
// queue to a column of faces (frame 2). Below 1024px: one pane at a time — the queue, then the
// conversation with a back arrow, then details with a back arrow.
//
// A FRONT-END REBUILD. The data layer is the same CrmConversationProvider (one realtime channel,
// mounted in the Match Ops layout), and every read and write is a route the old page already used:
// the list, the conversation, mark-read, send / send-media / send-template (inside Composer), the
// draft card, the thread actions (useThreadActions), the context read (useThreadContext), the
// credit write (GiveCreditPanel / CreditBox), App activity. Shown per browser behind
// src/lib/chatsInboxChoice.ts; the old page stays for everyone else.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { CircleDollarSign, X as XIcon, XCircle } from "lucide-react";
import { useAuth, canEditCredits, canViewActivity, isOpsAdmin } from "@/lib/useAuth";
import { useCrmConversation, markThreadRead, type ThreadListRow, type ThreadDetail } from "@/lib/crmConversation";
import { whatsappWindowExpired, whatsappWindowRemainingMs } from "@/lib/crmWindow";
import { isAwaitingReply } from "@/lib/awaitingReply";
import { rowAttention, overdueBanner, markDoneWarning } from "@/lib/crmAttention";
import { questionBanner, escalatesText, SAVE_TICK_LABEL } from "@/lib/botQuestions";
import { freshAccessToken } from "@/lib/crmSession";
import { FULL_EDITOR_ENV } from "@/lib/matchEnv";
import { useAppActivity } from "@/components/AppActivityCard";
import { annotate } from "@/lib/appActivity";
import { botHoldText, appendLine, bucket, dayDivider, detailsPrefKey, nextMatch, readDetailsPref, waitingCount, type Inbox2Tab, type Section } from "@/lib/inbox2Model";
import type { CrmChannel } from "@/components/ChannelChip";
import MessageBubble, { type ConversationMessage } from "../components/MessageBubble";
import Composer from "../components/Composer";
import ChatStats from "./ChatStats";
import AutoSendPanel from "../components/AutoSendPanel";
import { ThreadCityPicker } from "../CrmClient";
import Queue2, { FacesColumn, NO_FILTERS, cityCodeOf, filtersActive, fullNameOf, type Filters } from "./Queue2";
import PlayerStrip, { type MenuItem } from "./PlayerStrip";
import DetailsPanel, { type ActivityState, type DetailsTab } from "./DetailsPanel";
import GiveCreditPanel from "./GiveCreditPanel";
import { useThreadContext } from "./useThreadContext";
import { useThreadActions } from "./useThreadActions";

const INK = "#13241d", MUTED = "#5e6b66", FAINT = "#7c8782", LINE = "#e3e3db", DEEP = "#0e3b2c";

export default function Inbox2({ onUseOld }: { onUseOld: () => void }) {
  const { appUser } = useAuth();
  const searchParams = useSearchParams();
  const {
    threads, setThreads, threadsError, threadsLoading, setThreadsLoading, counts, operators,
    detail, setDetail, detailError, detailLoading, realtimeOk,
    selectedThreadId: selectedId, selectThread, view, nowMs,
    loadThreads, loadDetail, loadOperators, onSent, dockThread, dockedThreadId, drafts, setDraft,
  } = useCrmConversation();
  const actions = useThreadActions();
  const appUserId = appUser?.id ?? null;
  const canSendMessages = appUser?.can_send_messages === true;
  const canManageStatus = isOpsAdmin(appUser) || appUser?.can_access_chats === true;
  const canActivity = canViewActivity(appUser);

  // ── tabs, on the URL: Done = ?view=closed, Waiting = ?tab=waiting, Needs reply = neither. The old
  // page's ?view=mine / starred / awaiting still load; they show as "Showing: …" with Clear.
  const tab: Inbox2Tab = view === "closed" ? "done" : searchParams.get("tab") === "waiting" ? "waiting" : "needs";
  const legacyView = view === "mine" ? "Mine" : view === "starred" ? "Starred" : view === "awaiting" ? "Awaiting" : null;
  // THE TABS WRITE THE URL WITH history.replaceState, NOT router.replace (2026-11-07). In a production
  // build, router.replace to "?threadId=…&tab=waiting" committed "?threadId=…" — the tab param was
  // dropped and the click did nothing (seen on a local `next start` and on production; `next dev` was
  // fine). replaceState is the same mechanism the provider uses for ?threadId, Next 16 folds it into
  // useSearchParams, and it is not a navigation. Read from window.location so ?threadId survives.
  // THE STATE ARGUMENT MUST BE null, NOT window.history.state: Next's patched replaceState
  // (next/dist/client/components/app-router.js) passes a state carrying its own __NA marker straight
  // through WITHOUT syncing the router, so useSearchParams never saw the new ?tab= (the URL changed,
  // the page didn't — seen on a local `next start`). With null, Next copies its marker in and syncs.
  const go = useCallback((next: { view?: string | null; tab?: string | null }) => {
    const url = new URL(window.location.href);
    for (const [k, v] of Object.entries(next)) { if (v) url.searchParams.set(k, v); else url.searchParams.delete(k); }
    window.history.replaceState(null, "", `${url.pathname}${url.search}`);
  }, []);
  const setTab = (t: Inbox2Tab) => go(t === "done" ? { view: "closed", tab: null } : { view: null, tab: t === "waiting" ? "waiting" : null });

  // ── the same orchestration as the old page ──
  useEffect(() => { void loadOperators(); }, [loadOperators]);
  useEffect(() => { setThreadsLoading(true); void loadThreads(); }, [view, loadThreads]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === "visible") void loadThreads(); }, 30_000);
    return () => clearInterval(t);
  }, [loadThreads]);
  useEffect(() => {
    document.documentElement.classList.add("app-shell-locked");
    document.body.classList.add("app-shell-locked");
    return () => { document.documentElement.classList.remove("app-shell-locked"); document.body.classList.remove("app-shell-locked"); };
  }, []);
  useEffect(() => {
    const nav = navigator as Navigator & { setAppBadge?: (n: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    if (typeof nav.setAppBadge !== "function") return;
    const n = threads.reduce((k, t) => k + (t.is_unread ? 1 : 0), 0);
    if (n === 0) nav.clearAppBadge?.call(navigator).catch(() => {}); else nav.setAppBadge.call(navigator, n).catch(() => {});
  }, [threads]);
  // Opening a thread loads it and marks it read (optimistic, then the server).
  useEffect(() => {
    if (!selectedId) { setDetail(null); return; }
    void loadDetail(selectedId);
    setThreads((prev) => prev.map((t) => (t.id === selectedId ? { ...t, is_unread: false } : t)));
    void markThreadRead(selectedId);
  }, [selectedId, loadDetail]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── the bot question (0277, Ryan 2026-11-29) ──
  // "Save as the bot's answer" is ticked by default whenever the chat has an unanswered question. Sending
  // sends as always; then the reply closes the question, and with the box ticked becomes a saved answer.
  const [saveAnswer, setSaveAnswer] = useState(true);
  const [saveError, setSaveError] = useState<string | null>(null);
  const questionId = detail?.bot_question?.id ?? null;
  const canTeach = detail?.can_teach_bot === true;
  useEffect(() => { setSaveAnswer(true); setSaveError(null); }, [questionId]);
  const onSentAnswer = useCallback((m: ConversationMessage) => {
    onSent(m);
    if (!questionId || !canTeach || m.direction !== "outbound") return;
    const save = saveAnswer;
    void (async () => {
      try {
        const token = await freshAccessToken();
        if (!token) throw new Error("no session");
        const res = await fetch(`/api/crm/bot-questions/${questionId}/answer`, {
          method: "POST", headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ message_id: m.id, save }),
        });
        const j = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
        setSaveError(null);
        if (selectedId) void loadDetail(selectedId);
      } catch (e) {
        setSaveError(`Your reply went to the player, but ${save ? "it wasn't saved" : "the question wasn't closed"} (${e instanceof Error ? e.message : "error"}). You can save it from Bot Questions.`);
      }
    })();
  }, [onSent, questionId, canTeach, saveAnswer, selectedId, loadDetail]);

  // ── the bot's pending reply (Ryan, 2026-11-29): "Bot replying in 0:45 · Stop" above the composer ──
  // Read every 8 seconds while a chat is open; Stop, typing, sending, or assigning stops it (the last two
  // on the server too). The hold can't be shown from the list alone: it starts after the player's message.
  const [pending, setPending] = useState<{ status: "holding" | "sending"; hold_until: string | null } | null>(null);
  const [holdNote, setHoldNote] = useState<string | null>(null);
  const [clock, setClock] = useState(() => Date.now());
  const stopping = useRef(false);
  useEffect(() => {
    setPending(null); setHoldNote(null);
    if (!selectedId) return;
    let live = true;
    const read = async () => {
      const token = await freshAccessToken().catch(() => null);
      if (!token || !live) return;
      const res = await fetch(`/api/crm/threads/${selectedId}/auto-send/status`, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" }).catch(() => null);
      const j = res?.ok ? ((await res.json().catch(() => null)) as { pending?: { status: "holding" | "sending"; hold_until: string | null } | null } | null) : null;
      if (live && j) setPending(j.pending ?? null);
    };
    void read();
    const t = setInterval(() => void read(), 8000);
    return () => { live = false; clearInterval(t); };
  }, [selectedId]);
  useEffect(() => { if (!pending) return; const t = setInterval(() => setClock(Date.now()), 1000); return () => clearInterval(t); }, [pending]);
  const stopBotReply = useCallback(async (why: "stop" | "typing") => {
    if (!selectedId || stopping.current) return;
    stopping.current = true;
    try {
      const token = await freshAccessToken();
      if (!token) throw new Error("no session");
      const res = await fetch(`/api/crm/threads/${selectedId}/auto-send/cancel`, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ why }),
      });
      const j = (await res.json().catch(() => ({}))) as { cancelled?: boolean; error?: string };
      setPending(null);
      setHoldNote(j.cancelled ? "Bot reply stopped. Nothing was sent." : j.error ?? "It had already gone.");
      void loadThreads();
    } catch {
      setHoldNote("The bot reply couldn't be stopped. Check the chat.");
    } finally {
      stopping.current = false;
    }
  }, [selectedId, loadThreads]);
  const holdText = botHoldText(pending, clock);
  const holdLine = holdText ? (
    <div data-testid="crm-bot-hold" className="flex items-center gap-2 rounded-[8px] bg-[#f0faf5] px-3 py-[7px] text-[12px] font-semibold text-[#0e3b2c]">
      <span aria-live="polite">{holdText}</span>
      {pending?.status === "holding" && <>
        <span aria-hidden>·</span>
        <button type="button" data-testid="crm-bot-hold-stop" onClick={() => void stopBotReply("stop")} className="underline">Stop</button>
      </>}
    </div>
  ) : holdNote ? <div data-testid="crm-bot-hold-note" className="px-1 text-[12px] font-semibold text-[#5e6b66]">{holdNote}</div> : null;

  // ── the queue ──
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const sectionOf = useCallback((t: ThreadListRow): Section => rowAttention({ ...t, awaiting: isAwaitingReply(t) })?.section ?? null, []);
  const filtered = useMemo(() => {
    const needle = filters.search.trim().toLowerCase();
    return threads.filter((t) => {
      // Each tab holds its own status. Switching between Done and the open tabs reloads the list;
      // until it lands, the other view's rows are still in memory and must not be bucketed here.
      if (tab === "done" ? t.status !== "closed" : t.status !== "open" && view !== "starred") return false;
      if (view === "starred" && !t.is_follow_up) return false;
      if (view === "awaiting" && !isAwaitingReply(t)) return false;
      if (filters.cities.size > 0 && !filters.cities.has(cityCodeOf(t))) return false;
      if (filters.starred && !t.is_follow_up) return false;
      if (filters.assigned && t.assigned_to_user_id !== appUserId) return false;
      if (filters.members && t.player?.is_member !== true) return false;
      if (needle && ![fullNameOf(t), t.phone_number, t.last_message_preview ?? ""].join(" ").toLowerCase().includes(needle)) return false;
      return true;
    }).map((t) => ({ ...t, awaiting: isAwaitingReply(t) }));
  }, [threads, view, tab, filters, appUserId]);
  const live = useMemo(() => bucket(filtered, tab, sectionOf, Date.now()), [filtered, tab, sectionOf]);
  // Rows hold still while a pointer is down over the list, so a realtime reorder can't eat a tap.
  const [frozen, setFrozen] = useState<typeof live | null>(null);
  const groups = frozen ?? live;
  // Needs reply's red count: the threads a person owes, from the open list (unfiltered). The Done tab
  // loads the closed list instead, so the last open count is held while it shows.
  const openNeeds = useMemo(() => threads.filter((t) => t.status === "open" && sectionOf({ ...t, awaiting: isAwaitingReply(t) }) === "human").length, [threads, sectionOf]);
  const lastNeeds = useRef(0);
  if (view !== "closed" && !threadsLoading) lastNeeds.current = openNeeds;
  const needsCount = view === "closed" ? lastNeeds.current : openNeeds;
  const waitN = waitingCount(counts);

  // MULTISELECT (Ryan, 2026-12-11): a checkbox on each row of Needs you and Waiting, Select all for the
  // tab as filtered, shift-click for a range, and a bar with Mark done (N) and Assign. Open chats only.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const anchor = useRef<string | null>(null);
  useEffect(() => { setSelectedIds(new Set()); anchor.current = null; }, [tab]);
  // The order a range follows: the rows as drawn (auto-sending ones first when that group is open).
  const orderIds = useMemo(() => [...groups.auto, ...groups.rows].map((t) => t.id), [groups]);
  // Select all takes the tab's rows as filtered; the auto-sending group (a bot reply on its way) is left to a tick.
  const allIds = useMemo(() => groups.rows.map((t) => t.id), [groups]);
  // A chat that leaves the list (closed, filtered out) leaves the selection.
  useEffect(() => {
    setSelectedIds((p) => { if (p.size === 0) return p; const keep = new Set(orderIds); const n = new Set([...p].filter((id) => keep.has(id))); return n.size === p.size ? p : n; });
  }, [orderIds]);
  const toggleSelected = useCallback((id: string, shift: boolean) => {
    setSelectedIds((p) => {
      const n = new Set(p);
      const on = !p.has(id);
      const a = anchor.current, i = orderIds.indexOf(id), j = a ? orderIds.indexOf(a) : -1;
      if (shift && i >= 0 && j >= 0) for (const x of orderIds.slice(Math.min(i, j), Math.max(i, j) + 1)) { if (on) n.add(x); else n.delete(x); }
      else if (on) n.add(id); else n.delete(id);
      return n;
    });
    anchor.current = id;
  }, [orderIds]);
  const [assignNote, setAssignNote] = useState<string | null>(null);

  // ── the conversation ──
  const selectedThread = threads.find((t) => t.id === selectedId) ?? detail?.thread ?? null;
  const ctx = useThreadContext(selectedId);
  const prof = ctx.data?.profile ?? null;
  const name = selectedThread ? fullNameOf(selectedThread) : "";
  const firstName = (selectedThread?.player?.first_name ?? prof?.player.name.split(" ")[0] ?? "").trim();
  const channel = ((detail?.thread.channel ?? selectedThread?.channel) ?? "sms") as CrmChannel;
  const expired = detail ? whatsappWindowExpired(detail.thread.channel, detail.latest_inbound_at, nowMs) : false;
  const remainingMs = detail ? whatsappWindowRemainingMs(detail.thread.channel, detail.latest_inbound_at, nowMs) : null;
  const threadStatus = (detail?.thread.status ?? selectedThread?.status ?? "open") as "open" | "closed";

  // One App activity read per player, shared by the strip's line and the Activity tab.
  const activityPlayer = canActivity ? (selectedThread?.player_id ?? prof?.player.id ?? null) : null;
  const act = useAppActivity(FULL_EDITOR_ENV, activityPlayer, 30);
  const activity: ActivityState = activityPlayer == null ? null
    : act.state.phase === "ok" ? { phase: "ok", items: annotate(act.state.data.rows), matches: act.state.data.matches }
    : act.state.phase === "error" ? { phase: "error", error: act.state.error } : { phase: "loading" };

  // Player details: docked on the right; opening it collapses the queue to faces.
  // OPEN OR CLOSED IS REMEMBERED PER BROWSER (Ryan 2026-11-07), keyed on the staff id like the old
  // page's crm:contextOpen:v1:<id>. Restored and saved at 1024px and wider only: below that the
  // panel is a full-screen page, and reopening a thread straight into it would hide the conversation.
  const [detailsOpen, setDetailsOpenState] = useState(false);
  const isWide = () => typeof window !== "undefined" && window.matchMedia("(min-width: 1024px)").matches;
  useEffect(() => {
    if (!appUserId || !isWide()) return;
    try { setDetailsOpenState(readDetailsPref(window.localStorage.getItem(detailsPrefKey(appUserId)))); } catch { /* private mode */ }
  }, [appUserId]);
  const setDetailsOpen = useCallback((next: boolean | ((o: boolean) => boolean)) => {
    setDetailsOpenState((prev) => {
      const v = typeof next === "function" ? next(prev) : next;
      if (appUserId && isWide()) { try { window.localStorage.setItem(detailsPrefKey(appUserId), v ? "1" : "0"); } catch { /* private mode */ } }
      return v;
    });
  }, [appUserId]);
  const [detailsTab, setDetailsTab] = useState<DetailsTab>("activity");
  const openDetails = (t?: DetailsTab) => { if (t) setDetailsTab(t); setDetailsOpen((o) => (t ? true : !o)); };

  const [creditOpen, setCreditOpen] = useState(false);
  useEffect(() => { setCreditOpen(false); }, [selectedId]);

  const [lightbox, setLightbox] = useState<string | null>(null);
  // Escape closes the image viewer wherever focus is.
  useEffect(() => {
    if (!lightbox) return;
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") setLightbox(null); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [lightbox]);
  const [statsOpen, setStatsOpen] = useState(false);
  const [autoSendOpen, setAutoSendOpen] = useState(false);

  const next = prof ? nextMatch(prof.matches) : null;
  const canCredit = canEditCredits(appUser);
  const qa = "inline-flex h-[26px] items-center gap-1.5 rounded-[8px] bg-[#f3f3ef] px-[10px] text-[12px] font-medium text-[#13241d] transition hover:bg-[#e9ebe4] disabled:cursor-not-allowed disabled:opacity-45";
  const quickActions = (
    <>
      <button type="button" data-testid="crm-qa-credit" className={qa} aria-pressed={creditOpen}
        disabled={!prof?.player.id} onClick={() => setCreditOpen((o) => !o)}
        title={!prof?.player.id ? (ctx.data ? "No account details for this number, so there is no balance to credit" : "Loading the account…") : !canCredit ? "Giving credit needs EDIT CREDITS" : "Give credit"}>
        <CircleDollarSign aria-hidden className="h-3.5 w-3.5" strokeWidth={1.8} /> <span className="max-[519px]:sr-only">Give credit</span>
      </button>
      {/* CANCEL SPOT IS A LINK (Ryan 2026-11-06, Q3): the match panel for the player's next match,
          where Remove and its paid-spot warning live. Nothing is written from the chat. */}
      {next?.matchId != null ? (
        <a href={`/match-ops/match-panel/${next.matchId}`} data-testid="crm-qa-cancel" className={qa} title={`Open ${next.name} to remove this player`}>
          <XCircle aria-hidden className="h-3.5 w-3.5" strokeWidth={1.8} /> <span className="max-[519px]:sr-only">Cancel spot</span>
        </a>
      ) : (
        <button type="button" data-testid="crm-qa-cancel" className={qa} disabled
          title={prof ? "No upcoming match booked" : "No account details for this number"}>
          <XCircle aria-hidden className="h-3.5 w-3.5" strokeWidth={1.8} /> <span className="max-[519px]:sr-only">Cancel spot</span>
        </button>
      )}
    </>
  );

  // HAND BACK TO THE BOT (Ryan, 2026-12-10): once a person replies, the bot stays out of the chat until it's
  // marked done or handed back here.
  const [handbackNote, setHandbackNote] = useState<{ ok: boolean; text: string } | null>(null);
  const handBack = async (threadId: string) => {
    setHandbackNote(null);
    try {
      const token = await freshAccessToken();
      if (!token) throw new Error("Your session ended. Sign in again.");
      const res = await fetch(`/api/crm/threads/${threadId}/bot-handback`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
      setHandbackNote({ ok: true, text: "Handed back. The bot answers this player again until a person replies." });
    } catch (e) {
      setHandbackNote({ ok: false, text: e instanceof Error ? e.message : "The hand-back failed." });
    }
  };
  useEffect(() => { setHandbackNote(null); }, [selectedId]);
  const menu: MenuItem[] = selectedId && selectedThread ? [
    { key: "follow", label: selectedThread.is_follow_up ? "Remove the follow-up star" : "Star for follow-up", onClick: () => void actions.onToggleFollowUp(selectedId, !selectedThread.is_follow_up) },
    ...(threadStatus === "open" ? [selectedThread.no_reply_needed_at
      ? { key: "reply-anyway", label: "Reply anyway (back to Needs reply)", onClick: () => void actions.onSetNoReply(selectedId, "reactivate") }
      : { key: "no-reply", label: "Done · no reply needed", onClick: () => void actions.onSetNoReply(selectedId, "dismiss"), disabled: !isAwaitingReply(selectedThread), title: isAwaitingReply(selectedThread) ? undefined : "Nothing is owed on this thread" }] : []),
    ...(canManageStatus && selectedThread.status === "open" ? [{ key: "handback", label: "Hand back to the bot", title: "The bot answers this player again until a person replies here", onClick: () => void handBack(selectedId) }] : []),
    { key: "dock", label: dockedThreadId === selectedId ? "Docked: follows you across Match Ops" : "Dock this chat", onClick: () => dockThread(selectedId), disabled: dockedThreadId === selectedId },
    { key: "stats", label: "Chat stats", onClick: () => setStatsOpen(true) },
    ...(isOpsAdmin(appUser) ? [{ key: "autosend", label: "Auto-send settings", onClick: () => setAutoSendOpen(true) }] : []),
    { key: "city", node: (
      <span className="flex items-center justify-between gap-2 text-[13px]" style={{ color: INK }}>
        City of this thread
        <ThreadCityPicker threadId={selectedId} code={detail?.thread.city_code ?? null} source={detail?.thread.city_source ?? null} />
      </span>
    ) },
    { key: "old", label: "Back to the old inbox", onClick: onUseOld },
  ] : [];

  // ── the empty state. Its "This week: N chats · median" line is gone (Ryan 2026-11-08): one number,
  // the support agent's weekly line (AgentScoreLine) above the tabs. ──
  const needsEmpty = tab === "needs" && !filtersActive(filters) && !legacyView && !threadsLoading && !threadsError && live.rows.length === 0 && live.auto.length === 0;
  const empty = needsEmpty ? (
    <div data-testid="queue-empty" className="mx-[18px] mt-2 flex flex-col items-center gap-[10px] rounded-[12px] border bg-white px-4 py-7 text-center" style={{ borderColor: LINE }}>
      <span className="flex h-11 w-11 items-center justify-center rounded-full bg-[#e3f7ed]">
        <svg viewBox="0 0 24 24" className="h-[22px] w-[22px]" fill="none" stroke={DEEP} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
      </span>
      <span className="text-[15px] font-bold" style={{ color: INK }}>Nobody is waiting</span>
      <span className="text-[13px]" style={{ color: MUTED }}>{waitN} conversation{waitN === 1 ? " is" : "s are"} waiting on the player.</span>
    </div>
  ) : !threadsLoading && !threadsError && live.rows.length === 0 && live.auto.length === 0 ? (
    <div className="px-[18px] py-8 text-center text-[12px]" style={{ color: FAINT }}>
      {filtersActive(filters) ? (
        <>No conversations match those filters.<br />
          <button type="button" onClick={() => setFilters(NO_FILTERS)} className="mt-3 rounded-full border px-3 py-1 font-semibold" style={{ borderColor: LINE, color: INK }}>Clear filters</button></>
      ) : tab === "done" ? "No closed conversations." : tab === "waiting" ? "Nothing is waiting on a player." : "Nothing here."}
    </div>
  ) : null;
  const shownOpen = threads.filter((t) => t.status === "open").length;
  const listNote = tab === "waiting" && !filtersActive(filters) && waitN > live.rows.length && shownOpen >= 100
    ? `Showing the ${live.rows.length} most recent of ${waitN}. The list loads the latest 100 open conversations.` : null;

  const showQueueMobile = !selectedId;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 lg:pl-[var(--mo-rail-w)]" style={{ background: "#fbfbf9" }} data-testid="inbox2">
      {/* the queue, or its faces while details is open (desktop) */}
      <div className={`${showQueueMobile ? "flex" : "hidden"} min-h-0 min-w-0 flex-1 lg:flex lg:flex-none`}>
        {detailsOpen && selectedId ? (
          <>
            <FacesColumn rows={[...groups.auto, ...groups.rows]} needsCount={needsCount} selectedId={selectedId} tab={tab} nowMs={nowMs}
              onExpand={() => setDetailsOpen(false)} onPick={(id) => { selectThread(id); setDetailsOpen(false); }} />
          </>
        ) : (
          <Queue2 tab={tab} onTab={setTab} needsCount={needsCount} waitingCount={waitN}
            auto={groups.auto} rows={groups.rows} selectedId={selectedId} onSelect={(id) => selectThread(id)}
            nowMs={nowMs} appUserId={appUserId} filters={filters} setFilters={setFilters}
            legacyView={legacyView} onClearLegacy={() => go({ view: null })}
            loading={threadsLoading} error={threadsError} realtimeOk={realtimeOk} onRefresh={() => void loadThreads()}
            selectable={canManageStatus && tab !== "done"} selectedIds={selectedIds} allIds={allIds}
            onToggleSelected={toggleSelected}
            onSelectAll={(on) => { setSelectedIds(on ? new Set(allIds) : new Set()); anchor.current = null; }}
            onCloseSelected={() => { void actions.onBulkClose([...selectedIds]); setSelectedIds(new Set()); anchor.current = null; }}
            onExitSelect={() => { setSelectedIds(new Set()); anchor.current = null; setAssignNote(null); }}
            operators={operators}
            onAssignSelected={async (userId) => {
              const ids = [...selectedIds];
              setAssignNote(`Assigning ${ids.length}…`);
              const r = await actions.onBulkAssign(ids, userId);
              setAssignNote(r.failed ? `${r.ok} assigned, ${r.failed} could not be assigned` : null);
              if (!r.failed) { setSelectedIds(new Set()); anchor.current = null; }
            }}
            assignNote={assignNote}
            onHoldChanged={() => void loadThreads()} empty={empty} listNote={listNote} onUseOld={onUseOld}
            freeze={() => setFrozen((p) => p ?? live)} thaw={() => setFrozen(null)} />
        )}
      </div>

      {/* the conversation */}
      <section className={`min-w-0 flex-col bg-[#fbfbf9] lg:static lg:z-auto lg:flex lg:flex-1 ${selectedId ? "fixed inset-0 z-40 flex" : "hidden lg:flex"}`}>
        {!selectedId ? (
          <div className="hidden flex-1 items-center justify-center lg:flex">
            <div className="text-center">
              <div className="text-[14px] font-semibold" style={{ color: INK }}>Select a conversation</div>
              <div className="mt-1 text-[12px]" style={{ color: FAINT }}>Pick a player from the queue to read and reply.</div>
            </div>
          </div>
        ) : (
          <>
            <PlayerStrip detail={detail} name={name} ctx={ctx} operators={operators}
              onAssign={(u) => void actions.onAssign(selectedId, u)} onBack={() => { setDetailsOpen(false); selectThread(null); }}
              threadStatus={threadStatus} canManageStatus={canManageStatus} onSetStatus={(a) => void actions.onSetStatus(selectedId, a)}
              menu={menu} onOpenDetails={openDetails} detailsOpen={detailsOpen} activity={activity} canActivity={canActivity} nowMs={nowMs} />
            {detail?.bot_question
              ? <BotQuestionBanner question={detail.bot_question} nowMs={nowMs} saveError={saveError} />
              : <OverdueBanner attention={detail?.attention ?? null} messages={detail?.messages ?? []} nowMs={nowMs} />}
            <Messages selectedId={selectedId} messages={(detail?.messages ?? []) as ConversationMessage[]} loading={detailLoading} error={detailError} onOpenImage={setLightbox} />
            <Composer
              variant="v2"
              threadId={selectedId}
              appUserId={appUserId}
              canSendMessages={canSendMessages}
              channel={channel}
              whatsappWindowExpired={expired}
              windowClosesInMs={remainingMs}
              latestInboundAt={detail?.latest_inbound_at ?? null}
              customerName={firstName}
              onSent={onSentAnswer}
              bodyValue={drafts[selectedId] ?? ""}
              onBodyChange={(text) => { setDraft(selectedId, text); if (text.trim() && pending?.status === "holding") void stopBotReply("typing"); }}
              refundAction={detail?.attention?.refund ?? null}
              beforeSend={detail?.bot_question && detail.can_teach_bot ? (
                <label data-testid="crm-save-answer" className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] font-semibold text-[#13241d]">
                  <input type="checkbox" checked={saveAnswer} onChange={(e) => setSaveAnswer(e.target.checked)} className="h-4 w-4 accent-[#0e3b2c]" />
                  {SAVE_TICK_LABEL}
                </label>
              ) : null}
              quickActions={quickActions}
              aboveBox={<>
                {holdLine}
                {creditOpen && prof?.player.id != null ? (
                  <GiveCreditPanel playerId={prof.player.id} playerName={prof.player.name} firstName={firstName}
                    balanceCents={ctx.credits ?? 0} account={prof.player.account} canCredit={canCredit} onBalance={ctx.setLiveCredits}
                    onAddLine={(line) => setDraft(selectedId, appendLine(drafts[selectedId] ?? "", line))}
                    onClose={() => setCreditOpen(false)} />
                ) : null}
              </>}
            />
          </>
        )}
      </section>

      {detailsOpen && selectedId && selectedThread && (
        <DetailsPanel threadId={selectedId} phone={selectedThread.phone_number} playerId={selectedThread.player_id ?? null} name={name}
          ctx={ctx} tab={detailsTab} onTab={setDetailsTab} onClose={() => setDetailsOpen(false)} activity={activity} />
      )}

      {lightbox && (
        <div role="dialog" aria-label="Image" data-testid="crm-lightbox" className="fixed inset-0 z-[60] flex items-center justify-center bg-[rgba(9,20,15,.82)] p-6"
          onClick={() => setLightbox(null)} onKeyDown={(e) => { if (e.key === "Escape") setLightbox(null); }} tabIndex={-1}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={lightbox} alt="Attachment" className="max-h-[88vh] max-w-[92vw] rounded-[8px] object-contain" onClick={(e) => e.stopPropagation()} />
          <div className="absolute right-4 top-4 flex gap-2">
            <a href={lightbox} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} className="rounded-full bg-white/90 px-3 py-1 text-[12px] font-semibold" style={{ color: INK }}>Open original</a>
            <button type="button" aria-label="Close image" onClick={() => setLightbox(null)} className="flex h-8 w-8 items-center justify-center rounded-full bg-white/90"><XIcon aria-hidden className="h-4 w-4" /></button>
          </div>
        </div>
      )}
      {statsOpen && (
        <Modal title="Chat stats" onClose={() => setStatsOpen(false)}>
          <ChatStats />
        </Modal>
      )}
      {autoSendOpen && isOpsAdmin(appUser) && (
        <Modal title="Auto-send settings" onClose={() => setAutoSendOpen(false)}>
          <AutoSendPanel />
        </Modal>
      )}
      {handbackNote && (
        <div role="status" aria-live="polite" data-testid="handback-toast" className="pointer-events-none fixed inset-x-0 bottom-16 z-[70] flex justify-center px-4" style={{ marginBottom: "var(--safe-area-bottom)" }}>
          <div className="pointer-events-auto flex items-center gap-3 rounded-full px-4 py-2 text-sm text-white shadow-lg" style={{ background: handbackNote.ok ? DEEP : "#a3301f" }}>
            <span className="font-medium">{handbackNote.text}</span>
            <button type="button" aria-label="Dismiss" onClick={() => setHandbackNote(null)} className="px-1 text-white/60">✕</button>
          </div>
        </div>
      )}
      {actions.closeToast && (
        <div role="status" aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-4 z-[70] flex justify-center px-4" style={{ marginBottom: "var(--safe-area-bottom)" }}>
          <div className="pointer-events-auto flex items-center gap-3 rounded-full px-4 py-2 text-sm text-white shadow-lg" style={{ background: DEEP }}>
            <span className="font-medium">{actions.closeToast.threadIds.length === 1 ? "Marked done" : `${actions.closeToast.threadIds.length} marked done`}</span>
            <button type="button" data-testid="toast-undo" onClick={() => void actions.onUndoClose(actions.closeToast!.threadIds)} className="rounded-full px-2 py-0.5 text-xs font-bold text-[#2cdb87]">Undo</button>
            <button type="button" aria-label="Dismiss" onClick={actions.dismissToast} className="px-1 text-white/60">✕</button>
          </div>
        </div>
      )}
    </div>
  );
}


function Modal({ title, onClose, wide, children }: { title: string; onClose: () => void; wide?: boolean; children: React.ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center bg-[rgba(9,30,20,.28)] px-4 pt-[12vh]" onClick={onClose}>
      <div role="dialog" aria-label={title} onClick={(e) => e.stopPropagation()}
        className={`max-h-[76vh] w-full overflow-y-auto overflow-x-hidden rounded-[14px] border bg-white shadow-[0_24px_60px_rgba(9,30,20,.25)] ${wide ? "max-w-[560px]" : "max-w-[460px]"}`} style={{ borderColor: LINE }}>
        <div className="flex items-center border-b px-4 py-3" style={{ borderColor: LINE }}>
          <span className="text-[14px] font-semibold" style={{ color: INK }}>{title}</span>
          <button type="button" aria-label="Close" onClick={onClose} className="ml-auto rounded p-1 text-[#5e6b66] hover:bg-[#f3f3ef]"><XIcon aria-hidden className="h-4 w-4" /></button>
        </div>
        <div data-testid="modal-body">{children}</div>
      </div>
    </div>
  );
}

// ── MESSAGES: compact, day dividers, a time divider after a 2-hour gap, scroll to the newest. ──
// THE OVERDUE BANNER (Figma 22233:44, Ryan 2026-11-29). Only while the chat is overdue and no person has
// replied since the wait began (a reply on screen hides it before the next read).
function OverdueBanner({ attention, messages, nowMs }: {
  attention: NonNullable<ThreadDetail["attention"]> | null; messages: ThreadDetail["messages"]; nowMs: number;
}) {
  const b = overdueBanner(attention, nowMs);
  if (!b || !markDoneWarning(attention, messages)) return null;
  return (
    <div className="shrink-0 px-4 pt-4 min-[900px]:px-12">
      <div data-testid="crm-overdue-banner" role="status" className="flex flex-wrap items-center gap-[10px] rounded-[10px] border border-[#f3c2ba] bg-[#fdecea] px-[14px] py-[10px]">
        <span className="rounded-full bg-[#d64531] px-2 py-[3px] text-[11px] font-bold text-white">OVERDUE</span>
        <span className="text-[13px] font-semibold text-[#a3301f]">{b.waiting}</span>
        <span className="flex-1" />
        <span className="text-[12px] text-[#a3301f]">{b.detail}</span>
      </div>
    </div>
  );
}

// THE BOT QUESTION BANNER (Ryan, 2026-11-29; since 2026-12-10 the bot has already answered, nothing escalates).
function BotQuestionBanner({ question, nowMs, saveError }: { question: NonNullable<ThreadDetail["bot_question"]>; nowMs: number; saveError: string | null }) {
  const when = escalatesText(question, nowMs);
  return (
    <div className="shrink-0 px-4 pt-4 min-[900px]:px-12">
      <div data-testid="crm-bot-question-banner" role="status" className="flex flex-wrap items-center gap-[10px] rounded-[10px] border border-[#f0dca8] bg-[#fff4dc] px-[14px] py-[10px]">
        <span className="rounded-full bg-[#8a5a00] px-2 py-[3px] text-[11px] font-bold text-white">BOT QUESTION</span>
        <span className="min-w-0 flex-1 text-[13px] font-semibold text-[#5c3d00]">{questionBanner(question.question)}</span>
        {when && <span className="text-[12px] text-[#8a5a00]">{when}</span>}
        {saveError && <span className="basis-full text-[12px] font-semibold text-[#a82a18]">{saveError}</span>}
      </div>
    </div>
  );
}

function Messages({ selectedId, messages, loading, error, onOpenImage }: {
  selectedId: string; messages: ConversationMessage[]; loading: boolean; error: string | null; onOpenImage: (src: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { const el = ref.current; if (el) el.scrollTop = el.scrollHeight; }, [messages.length, selectedId]);
  const items = useMemo(() => {
    const now = new Date();
    const out: ({ kind: "day"; key: string; label: string } | { kind: "msg"; m: ConversationMessage; gap: boolean })[] = [];
    let prevDay: string | null = null, prevT: number | null = null, prevDir: string | null = null;
    messages.forEach((m, i) => {
      const d = new Date(m.sent_at);
      const day = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      if (day !== prevDay) out.push({ kind: "day", key: `d-${i}`, label: dayDivider(m.sent_at, now) });
      else if (prevT != null && d.getTime() - prevT > 2 * 3600e3) out.push({ kind: "day", key: `g-${i}`, label: d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }).toUpperCase() });
      out.push({ kind: "msg", m, gap: prevDir !== null && prevDir !== m.direction && day === prevDay });
      prevDay = day; prevT = d.getTime(); prevDir = m.direction;
    });
    return out;
  }, [messages]);
  return (
    <div ref={ref} data-testid="crm-messages" className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 py-5 min-[900px]:px-12">
      {error && <div className="mb-3 rounded border border-coral/40 bg-coral-soft p-2 text-xs text-coral-hover">{error}</div>}
      {loading && messages.length === 0 && <div className="text-[12px]" style={{ color: FAINT }}>Loading messages…</div>}
      {!loading && messages.length === 0 && !error && <div className="text-[12px]" style={{ color: FAINT }}>No messages in this thread yet.</div>}
      <ul className="flex flex-col">
        {items.map((it) => it.kind === "day" ? (
          <li key={it.key} className="flex justify-center pb-[6px] pt-[10px]" aria-label={`Conversation divider: ${it.label}`}>
            <span className="text-[11px] font-semibold tracking-[0.06em]" style={{ color: "#9aa39f" }}>{it.label}</span>
          </li>
        ) : (
          <MessageBubble key={it.m.id} msg={it.m} variant="v2" onOpenImage={onOpenImage} className={it.gap ? "mt-4" : "mt-[6px]"} />
        ))}
      </ul>
    </div>
  );
}
