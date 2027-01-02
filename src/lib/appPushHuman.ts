// STAFF APP PLAYER CHAT PUSH, ON NEEDS A HUMAN (Ryan, 2026-10-31). Replaces the push that fired on every
// player message that left a thread waiting (appPushChat, removed). The rule is the desktop's own
// section (src/lib/crmAttention, through loadAttention), so the phone, the inbox and the badge agree:
//
//   WHEN      a thread is in Needs a human. Run from the auto-send tick, every minute, right after the
//             tick drafts: a fresh player message reads "No draft yet" until its draft decides, so a
//             push at the webhook would reach threads that a minute later are Auto-sending. "No draft
//             yet" pushes only once the draft is overdue (DRAFT_SETTLE_MS) or there is no model key.
//             No 10-minute delay: that is the desktop browser push, left as it is.
//   ONCE      per wait. A wait begins at the first player message after the last staff reply (a message
//             a person sent: sent_by_user_id), so the bot's replies and a strike holding reply do not
//             start a new one. The claim is a row in app_push_chat_waits; the insert is the claim.
//   NEVER     Auto-sending or Answered, nothing owed. A strike dispute owed a person is Needs a human
//             and pushes.
//   TO        (Ryan, 2026-12-31) the assignee, else Deonna; Miguel after 10 minutes with no reply from a
//             person; Deonna and Miguel once when the wait goes overdue. Ryan is copied unless he turned that
//             kind off. City managers are not pushed an ordinary chat. A hosting complaint about a played
//             match is one item per match for the city's manager, Deonna, Miguel and Ryan. Whoever has opened
//             the chat since the player last wrote gets no reminder for it (liveMatchAlert.ts has the rules).
//   SAYS      "Bryan O. · ATX · Category other always goes to a person." Tapping opens the thread.
//   LOGGED    every send and every skip, with the reason, in app_push_log.

import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { isAwaitingReply } from "./awaitingReply";
import { loadAttention, strikeHoldingThreadIds } from "./crmAttentionLoad";
import { HUMAN_PUSH_WITHIN_MS, NO_DRAFT_YET } from "./crmAttention";
import { logPushSkip, sendAppPush, PUSH_TEST_ONLY_EMAILS } from "./appPush";
import { humanSource, type HumanSource } from "./crmNeedsHuman";
import { hostingChatNote } from "./unreadAlerts";
import { humanPushText, settledHuman, waitStartOf, overduePushText, OVERDUE_PUSH_FOR_MS, arrivedAfterLaunch, PUSH_LAUNCH_ISO, type WaitMsg } from "./appPushHumanRules";
import { overdueAtMs } from "./awaitingReply";
import { chatRoute, chatSecondRoute, emergencyRoute, hostingPushText, isHostingComplaint, ownerNameOf, unansweredRoute, withOwner, withoutOpeners, CHAT_SECOND_MS, RYAN_EMAIL, type AlertStaff } from "./liveMatchAlert";
import { liveAlertThreadIds, loadAlertStaff, loadPushSettings, recentPlayedMatch } from "./liveMatchAlertServer";
import { NOT_MARKED_CUT_SHORT } from "./aiDraftPolicy";

export * from "./appPushHumanRules";

type ThreadRow = { id: string; status: "open" | "closed"; assigned_to_user_id: string | null; player_id: number | null; phone_number: string; last_message_at: string; last_message_preview: string | null; last_message_direction: "inbound" | "outbound" | null; no_reply_needed_at: string | null; city_code: string | null };
const COLS = "id, status, assigned_to_user_id, player_id, phone_number, last_message_at, last_message_preview, last_message_direction, no_reply_needed_at, city_code";

export type HumanPushOpts = {
  /** Compute and report only: no claim, no send, no log. */
  dryRun?: boolean;
  /** Real sends reach these accounts and nobody else (testing). Defaults to the module's test gate. */
  onlyEmails?: readonly string[] | null;
  /** Only these threads (testing). */
  threadIds?: string[];
  /** Whether the tick has a model key: without one no draft will come, so "No draft yet" is final. */
  hasModelKey: boolean;
  /** Only a chat whose latest player message arrived at or after this pushes (tests). Defaults to launch. */
  launchMs?: number;
  /** The queue this run's badges are counted from, read once however many pushes go out. */
  human?: HumanSource;
};

export type HumanPushResult = { thread_id: string; wait_started_at: string | null; action: "sent" | "skipped" | "pending" | "already" | "not_human"; reason: string; recipients?: number; ok?: number };

export async function notifyAppNeedsHuman(sb: SupabaseClient, now: number, opts: HumanPushOpts): Promise<HumanPushResult[]> {
  const out: HumanPushResult[] = [];
  const human = opts.human ?? humanSource(sb);
  let rows: ThreadRow[];
  if (opts.threadIds?.length) {
    const r = await sb.from("crm_threads").select(COLS).in("id", opts.threadIds);
    if (r.error) throw new Error(r.error.message);
    rows = (r.data ?? []) as ThreadRow[];
  } else {
    // 72 hours, not 2 (2026-11-29): an overdue wait keeps pushing Ryan. The FIRST push still only goes out
    // within 2 hours of the wait starting, so a deploy can't page anyone about yesterday's first message.
    const open = await sb.from("crm_threads").select(COLS).eq("status", "open").eq("last_message_direction", "inbound").gte("last_message_at", new Date(now - OVERDUE_PUSH_FOR_MS).toISOString());
    if (open.error) throw new Error(open.error.message);
    rows = [...((open.data ?? []) as ThreadRow[])];
    const held = await strikeHoldingThreadIds(sb, now);
    if (held.length) {
      const h = await sb.from("crm_threads").select(COLS).in("id", held).eq("status", "open").eq("last_message_direction", "outbound");
      if (h.error) throw new Error(h.error.message);
      rows.push(...((h.data ?? []) as ThreadRow[]));
    }
  }
  if (!rows.length) return out;
  const attention = await loadAttention(sb, rows.map((t) => ({ id: t.id, last_message_at: t.last_message_at, awaiting: isAwaitingReply(t) })));

  // A chat covered by an open live match alert is pushed by that alert, once per match, not here per player.
  const liveThreads = await liveAlertThreadIds(sb).catch(() => new Set<string>());
  let staff: AlertStaff[] | null = null;
  let settings: Awaited<ReturnType<typeof loadPushSettings>> | null = null;
  for (const t of rows) {
    const a = attention.get(t.id) ?? null;
    if (!a || a.section !== "human") { out.push({ thread_id: t.id, wait_started_at: null, action: "not_human", reason: a ? "Auto-sending" : "Answered, nothing owed" }); continue; }
    // NOTHING OLD PUSHES: a chat from before launch is back in Needs a person, silently.
    if (!arrivedAfterLaunch(a.entered_at, opts.launchMs ?? Date.parse(PUSH_LAUNCH_ISO))) { out.push({ thread_id: t.id, wait_started_at: null, action: "skipped", reason: "From before launch: in Needs a person, no push." }); continue; }
    if (liveThreads.has(t.id)) { out.push({ thread_id: t.id, wait_started_at: null, action: "skipped", reason: "A live match alert covers this chat." }); continue; }

    const m = await sb.from("crm_messages").select("direction, sent_at, sent_by_user_id, media_kind, body").eq("thread_id", t.id).order("sent_at", { ascending: true }).limit(1000);
    if (m.error) throw new Error(m.error.message);
    const waitStart = waitStartOf((m.data ?? []) as WaitMsg[]);
    if (!waitStart) { out.push({ thread_id: t.id, wait_started_at: null, action: "skipped", reason: "No player message since the last staff reply." }); continue; }
    const reason = a.reason ?? "Needs a person";
    // What the player has said since a person last replied.
    const all = (m.data ?? []) as (WaitMsg & { body: string | null })[];
    let lastStaff = -1;
    all.forEach((x, i) => { if (x.direction === "outbound" && x.sent_by_user_id) lastStaff = i; });
    const pending = all.slice(lastStaff + 1).filter((x) => x.direction === "inbound" && x.media_kind !== "reaction");
    if (!settledHuman(a, now, opts.hasModelKey)) { out.push({ thread_id: t.id, wait_started_at: waitStart, action: "pending", reason: `${NO_DRAFT_YET}: waiting for the draft.` }); continue; }

    if (!staff) { staff = await loadAlertStaff(sb); settings = await loadPushSettings(sb); }
    const { ryanOnly, copies } = settings!;
    const gate = opts.onlyEmails === undefined ? PUSH_TEST_ONLY_EMAILS : opts.onlyEmails;
    const allowed = gate ? new Set(staff.filter((u) => gate.includes(u.email.toLowerCase())).map((u) => u.id)) : null;
    const keep = (ids: string[]) => (allowed ? ids.filter((id) => allowed.has(id)) : ids);
    const ryanId = staff.find((u) => u.email.toLowerCase() === RYAN_EMAIL && u.is_service_account !== true)?.id ?? null;
    let player: { first_name: string | null; last_name: string | null; preferable_city_normalized: string | null } | null = null;
    const loadPlayer = async () => {
      if (player || t.player_id == null) return player;
      const p = await sb.from("mdapi_users").select("first_name, last_name, preferable_city_normalized").eq("id", t.player_id).maybeSingle();
      player = (p.data as typeof player) ?? null;
      return player;
    };
    // ONE PUSH PER STEP: a step that is in app_push_log under its subject, sent or skipped, is done.
    const done = async (subject: string) => {
      const r = await sb.from("app_push_log").select("id").eq("subject", subject).limit(1);
      if (r.error) throw new Error(r.error.message);
      return (r.data ?? []).length > 0;
    };
    const send = async (subject: string, to: string[], text: { title: string; body: string }, why: string) => {
      const r = await sendAppPush(sb, { event: "player_chat", subject, recipientIds: keep(to), ...text, reason: why, data: { kind: "player_chat", threadId: t.id }, human });
      if (r.skipped) await logPushSkip(sb, "player_chat", subject, `${r.skipped} (${why})`);
      return r;
    };
    // OPENING A CHAT CLEARS IT FOR THAT PERSON ONLY: whoever has read it since the player's latest message gets
    // no reminder for it. Everyone else is unaffected.
    const rd = await sb.from("crm_thread_reads").select("user_id, last_read_at").eq("thread_id", t.id).gte("last_read_at", a.entered_at);
    if (rd.error) throw new Error(rd.error.message);
    const openedBy = new Set((rd.data ?? []).map((r) => String(r.user_id)));

    // A HOSTING COMPLAINT about a played match not marked cut short is one item per match (kind 2), not an
    // ordinary chat. Whether this is one is settled before any reminder.
    const said = pending.map((x) => x.body ?? "").filter(Boolean).join(" \n ");
    const hostingMatch = (isHostingComplaint(said) || reason === NOT_MARKED_CUT_SHORT) && t.player_id != null
      ? await recentPlayedMatch(sb, t.player_id, Date.parse(a.entered_at)).catch(() => null) : null;

    // 4. A CHAT NOBODY HAS ANSWERED: Deonna and Miguel, once, at the overdue time. No admins, no two-hourly push.
    if (a.inbound_id && now >= overdueAtMs(Date.parse(waitStart)) && now - Date.parse(waitStart) <= OVERDUE_PUSH_FOR_MS && !opts.dryRun) {
      const subject = `${t.id}:unanswered:${a.inbound_id}`;
      if (!(await done(subject))) {
        const route = unansweredRoute(staff, t.assigned_to_user_id, copies.unanswered);
        const text = overduePushText(await loadPlayer(), t.phone_number, reason, now - Date.parse(waitStart));
        text.title = withOwner(ownerNameOf(route), text.title);
        await send(subject, withoutOpeners(route.to, openedBy), text, `Nobody has answered: ${reason}`);
      }
    }

    // THE FIRST PUSH only within 2 hours of the wait starting (see the scan above).
    if (now - Date.parse(waitStart) > HUMAN_PUSH_WITHIN_MS) { out.push({ thread_id: t.id, wait_started_at: waitStart, action: "skipped", reason: "Past the first push window." }); continue; }

    // 3, TEN MINUTES ON with no reply from a person: Miguel. Not for a hosting item (he already has it).
    if (!hostingMatch && a.inbound_id && now - Date.parse(waitStart) >= CHAT_SECOND_MS && !opts.dryRun) {
      const subject = `${t.id}:second:${a.inbound_id}`;
      if (!(await done(subject))) {
        const route = chatSecondRoute(staff, t.assigned_to_user_id);
        const text = humanPushText(await loadPlayer(), t.phone_number, reason);
        text.title = withOwner(ownerNameOf(route), "Still needs a person");
        await send(subject, withoutOpeners(route.to, openedBy), text, `No reply in 10 minutes: ${reason}`);
      }
    }

    if (!opts.dryRun) {
      // Still one statement, so two overlapping ticks cannot both claim a wait. A wait already claimed comes back with
      // no row, where a plain insert was a database error every minute the chat waited (309 a day).
      const claim = await sb.from("app_push_chat_waits")
        .upsert({ thread_id: t.id, wait_started_at: waitStart, inbound_id: a.inbound_id }, { onConflict: "thread_id,wait_started_at", ignoreDuplicates: true }).select("thread_id");
      if (claim.error || !claim.data?.length) {
        // No row: claimed already (sent or skipped once). An error: do not push blind.
        if (!claim.error) { out.push({ thread_id: t.id, wait_started_at: waitStart, action: "already", reason: "Pushed for this wait already." }); continue; }
        throw new Error(`app_push_chat_waits: ${claim.error.message}`);
      }
    }

    // 2. THE HOSTING ITEM: the city's manager, Deonna, Miguel and Ryan, once per match. A later complaint about
    // the same match joins it and pushes nobody.
    if (hostingMatch) {
      const subject = `hosting:${hostingMatch.matchId}`;
      if (opts.dryRun) { out.push({ thread_id: t.id, wait_started_at: waitStart, action: "sent", reason: `dry run: hosting item for match ${hostingMatch.matchId}` }); continue; }
      if (await done(subject)) { out.push({ thread_id: t.id, wait_started_at: waitStart, action: "skipped", reason: "Joins the hosting item for this match." }); continue; }
      const route = emergencyRoute(staff, hostingMatch.cityCode ?? t.city_code, copies.hosting);
      const p = await loadPlayer();
      const text = hostingPushText({ owners: route.owners, fieldTitle: hostingMatch.fieldTitle, startWall: hostingMatch.startWall, said: said ? { firstName: p?.first_name ?? null, text: said } : null });
      // The live alert setting covers this kind too: Ryan only until he switches it, the owner's name still first.
      const r = await send(subject, ryanOnly ? (ryanId ? [ryanId] : []) : route.to, text, `Hosting complaint, match ${hostingMatch.matchId}${ryanOnly ? " (Ryan only)" : ""}${hostingChatNote(t.id)}`);
      out.push({ thread_id: t.id, wait_started_at: waitStart, action: r.skipped ? "skipped" : "sent", reason: r.skipped ?? "Hosting item", recipients: r.recipients, ok: r.ok });
      continue;
    }

    // 3. AN ORDINARY CHAT: Deonna (the assignee when it has one). City managers are not pushed these.
    const route = chatRoute(staff, t.assigned_to_user_id, copies.chat);
    const text = humanPushText(await loadPlayer(), t.phone_number, reason);
    text.title = withOwner(ownerNameOf(route), text.title);
    if (opts.dryRun) { out.push({ thread_id: t.id, wait_started_at: waitStart, action: "sent", reason: `dry run: ${text.title} / ${text.body}`, recipients: keep(route.to).length }); continue; }
    const r = await send(t.id, route.to, text, `Needs a human: ${reason}`);
    out.push(r.skipped ? { thread_id: t.id, wait_started_at: waitStart, action: "skipped", reason: r.skipped, recipients: r.recipients }
      : { thread_id: t.id, wait_started_at: waitStart, action: "sent", reason, recipients: r.recipients, ok: r.ok });
  }
  return out;
}
