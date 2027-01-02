import { playerStripeAccount } from "@/lib/membershipRouteCommon";
import { HOME_ACCOUNT_SELECT, MATCH_ACCOUNT_SELECT, rowAccount, type CityAccountRow } from "@/lib/cityAccount";
import "server-only"; // no-op under --conditions=react-server
// THE REAL DATA BEHIND runDraft: Supabase, the MatchDay profile read and the Anthropic API. Shared by
// the card's route (a person asked) and the inbound tick (nobody asked yet), so a draft is built the
// same way whichever one started it.
//
// A field not named here cannot reach the API. There is no spread of a profile or a row on this path.

import Anthropic from "@anthropic-ai/sdk";
import type { SupabaseClient } from "@supabase/supabase-js";
import { apiGet } from "@/lib/matchdayStageApi";
import { buildProfile } from "@/lib/playerProfile";
import { loadMirrorHistory } from "@/lib/mirrorHistory";
import { cityNameFor, resolveCityScope } from "@/lib/cityScope";
import type { ScheduleRow } from "@/lib/aiDraftClock";
import { FULL_EDITOR_ENV } from "@/lib/matchEnv";
import { loadPlaybook } from "@/lib/aiDraftPlaybook";
import { loadDraftImage } from "@/lib/aiDraftImage";
import { assertAnthropicHost, phoneShapes, priorCourtesyFromLog, toApiRequest, paymentRuleOf, ANTHROPIC_HOST, type CreditLogRow, type DraftContextIn, type DraftMsg, type PastMsg } from "@/lib/aiDraftModel";
import { toNationalDigits } from "@/lib/phone";
import type { DraftDeps, StoredDraft } from "@/lib/aiDraftRun";
import { buildRecordedFields, CAMERA_LOOKAHEAD_DAYS, CAMERA_LOOKBACK_DAYS, type CameraRow } from "@/lib/aiDraftCamera";
import { linkThread, supabaseLinkIO } from "@/lib/crmThreadLink";
import { AUTO_SEND_ACTOR } from "@/lib/aiDraftAction";
import { AUTO_LINKED_NOTE } from "@/lib/aiDraftRun";
import { type CitySource, type CutShort } from "@/lib/aiDraftPolicy";
import { membershipChargeFromMirror, priorMembershipRefundAny } from "@/lib/membershipRefund";
import { loadGuestPassFacts } from "@/lib/guestPassLoad";
import { decideGuestPass } from "@/lib/guestPass";
import { loadReceiptItems } from "@/lib/receiptsStripe";
import { toMatchRecord, type MatchRecord } from "@/lib/aiDraftMatches";
import { bookingFor, type RosterRow } from "@/lib/creditMatch";
import { creditedMatchIds } from "@/lib/creditMatchServer";
import { toFieldRecord, type FieldRecord } from "@/lib/aiDraftFields";

const ENV = FULL_EDITOR_ENV;
/** The last non-empty text block of a model response, or null. */
export const lastText = (content: readonly { type: string; text?: string | null }[]): string | null => {
  for (let i = content.length - 1; i >= 0; i--) { const b = content[i]; if (b.type === "text" && b.text && b.text.trim()) return b.text.trim(); }
  return null;
};
const ANTHROPIC_BASE_URL = `https://${ANTHROPIC_HOST}`;

export type DraftDataArgs = { supabase: SupabaseClient; threadId: string; requestedBy: string | null; confinedCity: string | null; apiKey: string | undefined };
type DataDeps = Omit<DraftDeps, "threadId" | "requestedBy" | "regenerate" | "now" | "hasKey">;

export function draftDataDeps(args: DraftDataArgs): DataDeps {
  const { supabase, threadId, apiKey } = args;
  let threadPhone: string | null = null;
  return {
    async loadThread() {
      // account_confirmed_at: migration 0228. city_code / city_source: 0250. Both applied before this code shipped.
      const r = await supabase.from("crm_threads").select("channel, phone_number, player_id, match_ambiguous, account_confirmed_at, city_code, city_source").eq("id", threadId).maybeSingle();
      if (r.error || !r.data) return null;
      threadPhone = (r.data.phone_number as string | null) ?? null;
      return {
        channel: (r.data.channel as string) ?? "sms", player_id: (r.data.player_id as number | null) ?? null,
        match_ambiguous: r.data.match_ambiguous === true, account_confirmed: r.data.account_confirmed_at != null,
        city_code: (r.data.city_code as string | null) ?? null, city_source: (r.data.city_source as CitySource | null) ?? null,
      };
    },

    // THE THREAD'S CITY (0250). Never over a person's choice: the filter makes that true even if two
    // writers race.
    async setThreadCity(code, source) {
      const r = await supabase.from("crm_threads").update({ city_code: code, city_source: source }).eq("id", threadId).or("city_source.is.null,city_source.neq.staff");
      if (r.error) throw new Error(r.error.message);
    },

    async countAccounts() {
      if (!threadPhone) return null;
      const national = toNationalDigits(threadPhone);
      const r = await supabase.from("mdapi_users").select("id", { count: "exact", head: true }).in("phone_number", [threadPhone, ...(national ? [national] : [])]);
      return r.error ? null : r.count ?? null;
    },

    // RECEIPTS: the accounts on the number this chat WRITES FROM. Never a number typed in the chat.
    async accountsOnThreadPhone() {
      if (!threadPhone) return [];
      const national = toNationalDigits(threadPhone);
      const r = await supabase.from("mdapi_users").select("id").in("phone_number", [threadPhone, ...(national ? [national] : [])]).limit(5);
      if (r.error) throw new Error(r.error.message);
      return (r.data ?? []) as { id: number }[];
    },
    loadReceipts: (playerId) => loadReceiptItems(supabase, playerId),

    async draftFlags(draftId) {
      const r = await supabase.from("crm_ai_drafts").select("staff_notes").eq("id", draftId).eq("thread_id", threadId).maybeSingle();
      if (r.error) throw new Error(r.error.message);
      const m = ((r.data?.staff_notes as string | null) ?? "").match(/^\[flags: ([^\]]*)\]/);
      return m ? m[1].split(",").map((x) => x.trim()).filter(Boolean) : [];
    },

    // THE AUTOMATIC LINK: the same linkThread the Link button uses, logged with its reason. A confined
    // caller can only link inside its city, exactly as by hand.
    async autoLink(playerId) {
      const r = await linkThread(
        { threadId, playerId, actor: { appUserId: null, email: AUTO_SEND_ACTOR }, confinedCity: args.confinedCity, reason: AUTO_LINKED_NOTE },
        supabaseLinkIO(supabase, threadId, null),
      );
      return r.ok && r.outcome === "landed";
    },

    // Every outbound to this player in all their threads, newest 500. Only what "already explained"
    // needs: the body and when, never sent to the model.
    async loadPlayerOutbound(playerId) {
      const t = await supabase.from("crm_threads").select("id").eq("player_id", playerId);
      if (t.error) throw new Error(t.error.message);
      const ids = (t.data ?? []).map((x) => x.id as string);
      if (!ids.length) return [];
      const r = await supabase.from("crm_messages").select("body, sent_at, is_auto_reply").eq("direction", "outbound").in("thread_id", ids)
        .order("sent_at", { ascending: false }).limit(500);
      if (r.error) throw new Error(r.error.message);
      return (r.data ?? []) as { body: string | null; sent_at: string; is_auto_reply: boolean | null }[];
    },

    // OUR LOG OR STRIPE'S HISTORY: a refund Ryan made by hand in Stripe counts (membershipRefund.ts).
    priorMembershipRefund: (playerId) => priorMembershipRefundAny(supabase, playerId),
    membershipCharge: (playerId, monthStartIso) => membershipChargeFromMirror(supabase, playerId, monthStartIso),

    async findAccountsByPhone(digits10) {
      const r = await supabase.from("mdapi_users").select("id, first_name").in("phone_number", phoneShapes(digits10)).limit(10);
      if (r.error) throw new Error(r.error.message);
      return (r.data ?? []) as { id: number; first_name: string | null }[];
    },

    // OTHER CHATS' QUESTIONS AND HOW A PERSON ANSWERED (Ryan, 2026-12-10): the last 120 days, this chat left out.
    // Two reads: the replies people typed, then the messages in those chats over the same days.
    async loadPastMessages() {
      const since = new Date(Date.now() - 120 * 86400e3).toISOString();
      const staff = await supabase.from("crm_messages").select("thread_id").eq("direction", "outbound").not("sent_by_user_id", "is", null)
        .is("auto_sent_draft_id", null).neq("thread_id", threadId).gte("sent_at", since).order("sent_at", { ascending: false }).limit(1500);
      if (staff.error) throw new Error(staff.error.message);
      const ids = [...new Set((staff.data ?? []).map((x) => x.thread_id as string))].slice(0, 300);
      if (!ids.length) return [];
      const r = await supabase.from("crm_messages").select("thread_id, direction, body, sent_at, is_auto_reply, auto_sent_draft_id, template_name, sent_by_user_id, media_kind")
        .in("thread_id", ids).gte("sent_at", since).order("sent_at", { ascending: true }).limit(8000);
      if (r.error) throw new Error(r.error.message);
      return (r.data ?? []) as PastMsg[];
    },

    async loadMessages() {
      // Newest 60, returned oldest first. The transcript keeps the last 40 of those.
      const r = await supabase
        .from("crm_messages")
        .select("id, direction, body, sent_at, is_auto_reply, media_kind, template_name, sent_by_user_id, auto_sent_draft_id, media_url")
        .eq("thread_id", threadId)
        .order("sent_at", { ascending: false })
        .limit(60);
      if (r.error) throw new Error(r.error.message);
      return ((r.data ?? []) as DraftMsg[]).reverse();
    },

    async latestDraftFor(basedOn) {
      const r = await supabase
        .from("crm_ai_drafts")
        .select("id, outcome, draft_text, staff_notes, category, error, created_at, context_keys, reply_without_action, action, action_status, decision, decision_reason")
        .eq("thread_id", threadId)
        .eq("based_on_message_id", basedOn)
        .neq("outcome", "superseded")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (r.error) throw new Error(r.error.message);
      return (r.data as StoredDraft | null) ?? null;
    },

    // Only a PENDING draft is superseded. A discarded or failed one keeps its outcome: that record
    // is the evidence for auto-send.
    async supersedePending() {
      await supabase.from("crm_ai_drafts").update({ outcome: "superseded", outcome_at: new Date().toISOString(), outcome_by_user_id: args.requestedBy })
        .eq("thread_id", threadId).eq("outcome", "pending");
    },

    async monthSpendUsd(sinceIso) {
      // Every row since the month began, including failed drafts: a failed call still cost money.
      let total = 0;
      for (let from = 0; ; from += 1000) {
        const r = await supabase.from("crm_ai_drafts").select("cost_usd").gte("created_at", sinceIso).order("id").range(from, from + 999);
        if (r.error) throw new Error(r.error.message);
        const rows = (r.data ?? []) as { cost_usd: number | string | null }[];
        for (const x of rows) total += Number(x.cost_usd ?? 0);
        if (rows.length < 1000) break;
      }
      return total;
    },

    async loadContext(thread) {
      const keys: string[] = ["account"];
      const ctxIn: DraftContextIn = {
        linked: thread.player_id != null, ambiguous: thread.match_ambiguous,
        firstName: null, city: null, isMember: null, membership: null,
        creditsCents: null, matchesPlayed: null, strikes: null, matches: [],
      };
      if (thread.player_id == null) return { ctx: ctxIn, keys };

      let homeAccount: number | null = null;
      const u = await supabase.from("mdapi_users").select(`first_name, preferable_city_name, preferable_city_normalized, is_member, ${HOME_ACCOUNT_SELECT}`).eq("id", thread.player_id).maybeSingle();
      if (!u.error && u.data) {
        ctxIn.firstName = (u.data.first_name as string | null)?.trim() || null;
        ctxIn.city = (u.data.preferable_city_name as string | null) ?? null;
        ctxIn.cityCode = resolveCityScope(u.data.preferable_city_normalized as string | null)?.identifier ?? null;
        ctxIn.isMember = u.data.is_member === true;
        homeAccount = rowAccount(u.data as unknown as CityAccountRow);
        ctxIn.stripeAccount = homeAccount;
        keys.push("first_name", "city");
      }

      const [rawRes, listRes] = await Promise.allSettled([
        apiGet<Record<string, unknown>>(ENV, `/admin/players/${thread.player_id}`),
        apiGet<{ data?: Record<string, unknown>[] }>(ENV, `/admin/players`, { id: thread.player_id, limit: 1, page: 1 })
          .then((r) => (Array.isArray(r) ? r[0] : (r.data ?? [])[0]) ?? null),
      ]);
      const raw = rawRes.status === "fulfilled" ? rawRes.value : null;
      const listRow = listRes.status === "fulfilled" ? listRes.value : null;

      // The same city boundary the context route repeats: a confined account cannot use drafts to
      // read a player outside its city.
      if (args.confinedCity) {
        const pc = ((listRow ?? {}) as Record<string, unknown>).preferableCity as Record<string, unknown> | undefined;
        if ((pc && typeof pc.name === "string" ? pc.name : null) !== cityNameFor(args.confinedCity)) return { forbidden: true };
      }

      if (raw) {
        try {
          const mirrorRows = await loadMirrorHistory(supabase, thread.player_id);
          // No Stripe read and no ban-actor lookup: card details and staff names stay out.
          const p = await buildProfile({ raw, listRow, mirrorRows, charges: null, resolveActor: async () => null, homeAccount });
          ctxIn.stripeAccount = p.player.account;
          ctxIn.creditsCents = p.player.credits;
          ctxIn.matchesPlayed = p.player.matchesPlayed;
          ctxIn.city = p.player.city ?? ctxIn.city;
          ctxIn.strikes = { active: p.strikes.activeCount, limit: p.strikes.limit, suspended: p.strikes.isSuspended };
          if (p.membership) {
            ctxIn.membership = { status: p.membership.status, statusRaw: p.membership.statusRaw ?? null, since: p.membership.since, renews: p.membership.renews, canceledAt: p.membership.canceledAt, price: p.membership.price, id: p.membership.id ?? null };
          }
          // CUT SHORT, marked on Gameday Ops (migration 0251). A failed read marks nothing, which sends a
          // lights or weather complaint to a person rather than crediting on a guess.
          const ids = p.matches.map((m) => m.matchId).filter((x): x is number => x != null).slice(0, 40);
          const cut = new Map<number, CutShort>();
          if (ids.length) {
            const cs = await supabase.from("match_cut_short").select("match_id, reason, minutes_played").eq("env", "production").in("match_id", ids);
            if (!cs.error) for (const r of cs.data ?? []) cut.set(Number(r.match_id), { reason: r.reason as CutShort["reason"], minutes_played: Number(r.minutes_played) });
          }
          // THE REASON STAFF RECORDED for a cancel (match_cancel_reasons). A failed read records nothing, so the
          // reply gives no reason.
          const why = new Map<number, string>();
          if (ids.length) {
            const cr = await supabase.from("match_cancel_reasons").select("match_id, reason").eq("env", "production").in("match_id", ids);
            if (!cr.error) for (const r of cr.data ?? []) why.set(Number(r.match_id), String(r.reason));
          }
          // THE BOOKING ON EACH MATCH, NOW (Ryan, 2026-12-31). The profile read above is live, and each of its
          // rows is one spot; a match the API leaves out (one we cancelled) falls back to our copy. A player who
          // cancelled and booked again has a cancelled row AND a live one: the live one is what counts.
          const liveRows = new Map<number, RosterRow[]>();
          const d0 = ((raw && typeof raw === "object" && "data" in raw ? (raw as { data: unknown }).data : raw) as Record<string, unknown>) ?? {};
          for (const um of (Array.isArray(d0.matches) ? d0.matches : []) as Record<string, unknown>[]) {
            const id = Number(um.matchId ?? (um.match as Record<string, unknown> | undefined)?.id);
            if (!Number.isInteger(id)) continue;
            liveRows.set(id, [...(liveRows.get(id) ?? []), { userId: thread.player_id, isCancelled: um.isCancelled === true, paidStatus: (um.paidStatus as string | null) ?? null, refunded: um.refunded === true }]);
          }
          const copyRows = new Map<number, RosterRow[]>();
          if (ids.length) {
            const mp = await supabase.from("mdapi_match_players").select("match_api_id, is_cancelled, paid_status, refunded").eq("user_id", thread.player_id).in("match_api_id", ids).is("deleted_at", null);
            if (!mp.error) for (const r of mp.data ?? []) {
              const id = Number(r.match_api_id);
              copyRows.set(id, [...(copyRows.get(id) ?? []), { userId: thread.player_id, isCancelled: r.is_cancelled === true, paidStatus: (r.paid_status as string | null) ?? null, refunded: r.refunded === true }]);
            }
          }
          // A failed read leaves this null: nothing is marked credited, and the live check before the write decides.
          const credited = await creditedMatchIds(supabase, thread.player_id).catch(() => null);
          const bookingOf = (id: number | null | undefined) => {
            if (id == null) return null;
            const live = liveRows.get(id), copy = copyRows.get(id);
            if (!live && !copy) return null;
            const a = live ? bookingFor(live, thread.player_id!) : null, b = copy ? bookingFor(copy, thread.player_id!) : null;
            // Spots: the live read when it has the match. Rows and refunded: whichever source saw more.
            return { spots: (a ?? b)!.spots, rows: Math.max(a?.rows ?? 0, b?.rows ?? 0), refunded: a?.refunded === true || b?.refunded === true };
          };
          // WHERE EACH MATCH IS: the field's id from our copy of the match. A failed read names no field.
          const where = new Map<number, { id: number | null; name: string | null }>();
          if (ids.length) {
            const fm = await supabase.from("mdapi_matches").select("api_id, field_id, field_title").in("api_id", ids);
            if (!fm.error) for (const r of fm.data ?? []) where.set(Number(r.api_id), { id: r.field_id == null ? null : Number(r.field_id), name: (r.field_title as string | null) ?? null });
          }
          ctxIn.matches = p.matches.map((m) => ({
            fieldId: m.matchId != null ? where.get(m.matchId)?.id ?? null : null, fieldName: m.matchId != null ? where.get(m.matchId)?.name ?? null : null,
            name: m.name, startDate: m.startDate, startDateUtc: m.startDateUtc, state: m.state,
            price: m.price, charged: m.charged, creditUsed: m.credit ?? null, paidStatus: m.paidStatus ?? null, playerCancelledAt: m.playerCancelledAt,
            matchId: m.matchId ?? null, cutShort: m.matchId != null ? cut.get(m.matchId) ?? null : null,
            cancelReason: m.matchId != null ? why.get(m.matchId) ?? null : null,
            activeSpots: bookingOf(m.matchId)?.spots ?? null, bookingRows: bookingOf(m.matchId)?.rows ?? null,
            alreadyCredited: bookingOf(m.matchId)?.refunded === true || (m.matchId != null && credited?.has(m.matchId) === true),
          }));
          keys.push("credits", "matches_played", "strikes", "membership", "matches");
        } catch (e) {
          console.error("[ai-draft] profile build failed", e instanceof Error ? e.message.slice(0, 160) : e);
        }
      }

      // ONE COURTESY PER ACCOUNT. A failed read leaves this null, which is not eligible.
      const log = await supabase.from("change_log").select("env, outcome, changes").eq("endpoint", `/admin/players/${thread.player_id}/profile`);
      if (!log.error) {
        ctxIn.priorCourtesyCredit = priorCourtesyFromLog((log.data ?? []) as CreditLogRow[]);
        keys.push("prior_courtesy");
      }

      // CAMERA COVERAGE for their city: the marker in the match name, recent and upcoming, field by field.
      if (ctxIn.cityCode) {
        const now = Date.now();
        const cam = await supabase.from("mdapi_matches")
          .select("field_id, field_title, name, start_date, start_date_utc, is_cancelled")
          .eq("city_identifier", ctxIn.cityCode).is("deleted_at", null)
          .gte("start_date", new Date(now - CAMERA_LOOKBACK_DAYS * 86400e3).toISOString())
          .lt("start_date", new Date(now + CAMERA_LOOKAHEAD_DAYS * 86400e3).toISOString())
          .limit(1000);
        if (!cam.error) {
          ctxIn.recordedFields = buildRecordedFields((cam.data ?? []) as CameraRow[], now);
          keys.push("recorded_fields");
        }
      }
      return { ctx: ctxIn, keys };
    },

    // OUR schedule, from the mirror. start_date is WALL CLOCK, so the window is wall-clock bounds;
    // start_date_utc (an instant) decides "already started". Soft-deleted matches are left out.
    async loadScheduleRows({ fromWall, toWall }) {
      const r = await supabase
        .from("mdapi_matches")
        .select("api_id, name, field_title, start_date, start_date_utc, city_identifier, is_cancelled, player_count, max_player_count")
        .gte("start_date", fromWall)
        .lt("start_date", toWall)
        .is("deleted_at", null)
        .order("start_date_utc", { ascending: true })
        .limit(1000);
      if (r.error) throw new Error(r.error.message);
      return (r.data ?? []) as ScheduleRow[];
    },

    // Which Stripe account a city bills on: its newest match carries the city's own setting (lib/cityAccount).
    async cityAccount(cityCode) {
      const r = await supabase.from("mdapi_matches").select(`city_identifier, ${MATCH_ACCOUNT_SELECT}`).eq("city_identifier", cityCode)
        .order("start_date_utc", { ascending: false }).limit(1).maybeSingle();
      if (r.error) throw new Error(r.error.message);
      return rowAccount((r.data ?? { city_identifier: cityCode }) as unknown as CityAccountRow);
    },
    homeAccount: (playerId) => playerStripeAccount(supabase, playerId, null),

    async priorCategory() {
      const r = await supabase.from("crm_ai_drafts").select("category").eq("thread_id", threadId).not("category", "is", null).order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (r.error) throw new Error(r.error.message);
      return (r.data?.category as string | null) ?? null;
    },

    // RYAN'S SAVED ANSWERS (crm_bot_answers, 0277), newest first, deleted ones left out. Throws on a read
    // error (the table isn't there before 0277 is applied): runDraft catches it and drafts without them.
    async loadSavedAnswers() {
      const r = await supabase.from("crm_bot_answers").select("question, answer").is("deleted_at", null).order("updated_at", { ascending: false }).limit(200);
      if (r.error) throw new Error(r.error.message);
      return (r.data ?? []) as { question: string; answer: string }[];
    },

    // The last staff messages in that category's threads, this thread left out (it's in the transcript).
    async loadExampleMessages(category) {
      let q = supabase.from("crm_messages").select("id, direction, body, sent_at, is_auto_reply, media_kind, template_name, auto_sent_draft_id")
        .eq("direction", "outbound").not("sent_by_user_id", "is", null).neq("thread_id", threadId)
        .order("sent_at", { ascending: false }).limit(300);
      if (category) {
        const t = await supabase.from("crm_ai_drafts").select("thread_id").eq("category", category).order("created_at", { ascending: false }).limit(500);
        if (t.error) throw new Error(t.error.message);
        const ids = [...new Set((t.data ?? []).map((x) => x.thread_id as string))];
        if (ids.length) q = q.in("thread_id", ids);
      }
      const r = await q;
      if (r.error) throw new Error(r.error.message);
      return (r.data ?? []) as DraftMsg[];
    },

    async appliedActions() {
      const r = await supabase.from("crm_ai_drafts").select("action").eq("thread_id", threadId).in("action_status", ["applying", "landed", "unknown"])
        .gte("created_at", new Date(Date.now() - 7 * 86400e3).toISOString());
      if (r.error) throw new Error(r.error.message);
      return (r.data ?? []).map((x) => ({ kind: String((x.action as { kind?: unknown } | null)?.kind ?? "") }));
    },

    // GUEST PASSES: our copy only (subscriptions, promo codes, their bookings). The membership is the
    // profile this draft already read; the tick re-reads it live before it creates anything.
    async loadGuestPass({ playerId, membership, staffConfirmed }) {
      const facts = await loadGuestPassFacts(supabase, {
        playerId, threadPhone, accountConfirmed: true, staffConfirmed, now: Date.now(),
        membership: membership ? { id: membership.id ?? null, statusRaw: membership.statusRaw ?? null, price: membership.price, canceledAt: membership.canceledAt, since: membership.since } : null,
      });
      return decideGuestPass(facts);
    },

    playbook: () => loadPlaybook(),

    // WHEN A CITY'S PLAYERS ARE CHARGED: each upcoming match's own stamp, from our copy (raw.holdRules,
    // raw.useHolds). Read every time, so the answer follows the setting the day it changes.
    async loadPaymentRule(cityCode) {
      const r = await supabase.from("mdapi_matches").select("hold_rules:raw->holdRules, use_holds:raw->useHolds")
        .eq("city_identifier", cityCode).eq("is_cancelled", false).is("deleted_at", null).gt("start_date_utc", new Date().toISOString()).limit(1000);
      if (r.error) throw new Error(r.error.message);
      return paymentRuleOf(((r.data ?? []) as { hold_rules: unknown; use_holds: unknown }[]).map((x) => ({ holdRules: x.hold_rules, useHolds: x.use_holds })));
    },

    // OUR FIELD RECORDS, the same list the Fields page edits, read on every draft: one request, nothing kept.
    // toFieldRecord names what may be told to a player; the rest of the row stops here.
    async loadFields() {
      const r = await apiGet<unknown[] | { data?: unknown[] }>(ENV, "/admin/fields");
      const rows = Array.isArray(r) ? r : r.data;
      if (!Array.isArray(rows) || !rows.length) throw new Error("the field list came back empty");
      return rows.map(toFieldRecord).filter((f): f is FieldRecord => f != null);
    },

    // THE MATCHES THEMSELVES, live: one GET per match, at most four (aiDraftMatches.pickMatches). One that can't be
    // read is left out, and the reply points to the match page for it. toMatchRecord names what may be told.
    async loadMatchRecords(ids) {
      const got = await Promise.allSettled(ids.map((id) => apiGet<unknown>(ENV, `/admin/matches/${id}`)));
      for (const g of got) if (g.status === "rejected") console.error("[ai-draft] match unreadable", g.reason instanceof Error ? g.reason.message.slice(0, 160) : "unknown");
      return got.map((g) => (g.status === "fulfilled" ? toMatchRecord(g.value) : null)).filter((m): m is MatchRecord => m != null);
    },

    loadImage: (messageId, storagePath) => loadDraftImage(supabase, messageId, storagePath),

    async callModel(request) {
      const client = new Anthropic({ apiKey, baseURL: ANTHROPIC_BASE_URL, maxRetries: 0, timeout: 50_000 });
      assertAnthropicHost(client.baseURL);
      const res = await client.messages.create(toApiRequest(request));
      // THE JSON IS THE LAST TEXT BLOCK. Opus 5.6 always thinks, so a response can open with thinking blocks, and
      // an earlier block can hold unfinished JSON (Anthropic's migration guide): never glue blocks together.
      const text = lastText(res.content);
      return { text, stopReason: res.stop_reason, usage: res.usage };
    },

    async insertDraft(row) {
      const r = await supabase.from("crm_ai_drafts").insert(row).select("id, created_at").single();
      if (r.error || !r.data) throw new Error(r.error?.message ?? "insert failed");
      return { id: r.data.id as string, created_at: r.data.created_at as string };
    },
  };
}
