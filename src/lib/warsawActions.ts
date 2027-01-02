import "server-only";
// EVERY CHANGE THE WARSAW VIEW MAKES. One POST per change; each is logged by recordWrite and none retries.
//
//   { env, action: "plan",    cents, firstPrice }                  POST  /admin/subscriptions { name, price, cityAbbr }
//   { env, action: "fine",    cents }                              POST  /admin/strikes/cities/WAW { price }
//   { env, action: "price",   membershipId, playerId, cents }      PATCH /admin/subscriptions/{id} { price }
//   { env, action: "end",     membershipId, playerId, reason }     POST  /admin/subscriptions/{id}/unsubscribe { reason }
//   { env, action: "comment", membershipId, playerId, comment }    PUT   /api/v1/admin/user-subscriptions/{id} { comment }
//
// THE RIGHT is can_edit_warsaw_members, read fresh. WARSAW ONLY: a member is changed only when MatchDay's own
// record says the membership is a Warsaw one, whatever ids the request names. The limits (2 zł, the upper ones, no
// Change price on a BLIK month) are checked here, on current values, and not only in the page.
// STRIPE IS NEVER READ HERE. What it did is what the backend answers (lib/warsawMembers endResult).
import { randomUUID } from "node:crypto";
import { apiWrite, AmbiguousWriteError, WriteFailedError, type MatchdayEnv } from "./matchdayStageApi";
import { recordWrite, type LogStore } from "./changeLog";
import type { Change } from "./changeLogModel";
import { errToResponse } from "./membershipRouteErrors";
import { commentRefusal } from "./membersPageModel";
import { dropWarsaw, loadWarsaw, readFine, readHeld, readPlan } from "./warsawMembersData";
import {
  cityResult, endResult, fineRefusalW, firstPriceRefusal, isStripeRefusal, memberPriceResult, priceRefusalW, warsawPlanName, zl,
  type EndAnswer, type WResult,
} from "./warsawMembers";

import { NO_WARSAW_EDIT } from "./warsawMembersAccess";

export type WarsawActionBody = { env?: string; action?: string; cents?: number; firstPrice?: boolean; membershipId?: number; playerId?: number; reason?: string; comment?: string; playerName?: string };
type Rec = Record<string, unknown>;
const no = (error: string, status: number) => Response.json({ error }, { status });

export async function runWarsawAction(auth: { email: string; userId: string; canEdit: boolean }, b: WarsawActionBody | null, store: LogStore): Promise<Response> {
  // The route has asked already. Asked again here, so no second caller can skip it.
  if (!auth.canEdit) return no(NO_WARSAW_EDIT, 403);
  if (b?.env !== "production" && b?.env !== "staging") return no("env must be production or staging", 400);
  const env: MatchdayEnv = b.env;
  // The grant this route just checked, in the shape apiWrite's own last check asks for.
  const actor = { canEditMatches: false, canEditMemberships: auth.canEdit, email: auth.email, userId: auth.userId };
  const log = (path: string, method: "POST" | "PATCH" | "PUT", body: Rec, changes: Change[], who: { id: number | null; name: string }) => ({
    env, source: "Members · Warsaw", actorName: auth.email, actorEmail: auth.email, saveId: randomUUID(),
    matchId: who.id, matchName: who.name, method, path, body, keys: [] as string[], label: (k: string) => k, changes,
  });
  const now = () => new Date().toISOString();
  const done = (r: WResult, outcome: string, logged: boolean) => {
    dropWarsaw(env);
    return Response.json({ ...r, outcome, ...(logged ? {} : { note: "This change could NOT be written to the Change Log. Tell Ryan what you did." }) });
  };

  try {
    const list = await loadWarsaw(env);
    if (!list.live) return no("The MatchDay backend does not have Warsaw memberships yet.", 409);

    /* ── THE CITY'S PRICE AND STRIKE FINE ─────────────────────────────────────────────────────── */
    if (b.action === "plan" || b.action === "fine") {
      const isPlan = b.action === "plan", cents = Number(b.cents);
      const before = isPlan ? await readPlan(env) : await readFine(env);
      const refuse = isPlan ? priceRefusalW(cents, before.cents) ?? firstPriceRefusal(before.cents, b.firstPrice === true) : fineRefusalW(cents, before.cents);
      if (refuse) return no(refuse, 400);
      const path = isPlan ? "/admin/subscriptions" : "/admin/strikes/cities/WAW";
      const body: Rec = isPlan ? { name: warsawPlanName(new Date(), cents), price: cents, cityAbbr: "WAW" } : { price: cents };
      // For the price, MatchDay must also show a NEW Stripe price: the amount alone moves without one on a no-op.
      const applied = (x: Rec, y: Rec) => (y.read !== true ? "unknown" as const : y.cents === cents && (!isPlan || (!!y.stripePriceId && y.stripePriceId !== x.stripePriceId)));
      const read = async (): Promise<Rec> => ({ read: true, ...(isPlan ? await readPlan(env) : await readFine(env)) });
      const field = isPlan ? (before.cents == null ? "Warsaw membership turned on, member price" : "Warsaw member price (new signups and new BLIK months)") : "Warsaw strike fine";
      const w = await recordWrite(
        { ...log(path, "POST", body, [{ key: b.action, field, before: before.cents == null ? "not set" : zl(before.cents), after: zl(cents) }], { id: null, name: isPlan ? "Warsaw member price" : "Warsaw strike fine" }), applied },
        { readResource: () => read().catch(() => ({})), write: () => apiWrite(env, "POST", path, body, actor, "memberships"), now }, store);
      if (w.error) return errToResponse(w.error);
      return done(cityResult(isPlan ? "price" : "fine", cents, w.outcome === "landed" ? true : w.outcome === "notapplied" ? false : null, before.cents == null), w.outcome, w.logged);
    }

    /* ── ONE MEMBER ──────────────────────────────────────────────────────────────────────────── */
    const id = Number(b.membershipId), playerId = Number(b.playerId);
    if (!Number.isInteger(id) || !Number.isInteger(playerId)) return no("membershipId and playerId are required", 400);
    const who = { id: playerId, name: (b.playerName ?? "").slice(0, 120) || `player ${playerId}` };

    if (b.action === "comment") {
      // The list row carries every member's comment, ended ones too. Only its length is logged.
      const find = async (fresh: boolean) => { const l = await loadWarsaw(env, fresh); return l.live ? l.rows.find((r) => r.membershipId === id && r.userId === playerId) ?? null : null; };
      const row = await find(true), text = (b.comment ?? "").trim();
      if (!row) return no("That membership is not in Warsaw's member list.", 404);
      const refuse = commentRefusal(text, row.comment);
      if (refuse) return no(refuse, 400);
      const path = `/api/v1/admin/user-subscriptions/${id}`, body = { comment: text }, size = `(${text.length} characters)`;
      const w = await recordWrite(
        { ...log(path, "PUT", { comment: size }, [{ key: "comment", field: `Membership ${id} comment`, before: row.comment ? `(${row.comment.length} characters)` : "(none)", after: size }], who),
          applied: (_x, y) => (y.read !== true ? "unknown" : y.comment === text) },
        { readResource: async () => { const r = await find(true).catch(() => null); return r ? { read: true, comment: (r.comment ?? "").trim() } : {}; }, write: () => apiWrite(env, "PUT", path, body, actor, "memberships"), now }, store);
      if (w.error) return errToResponse(w.error);
      const st = w.outcome === "landed" ? "ok" as const : w.outcome === "notapplied" ? "bad" as const : "unknown" as const;
      return done({ title: st === "ok" ? "Comment saved" : st === "bad" ? "Comment not saved" : "Comment not confirmed", allGood: st === "ok",
        facts: [{ who: "MatchDay", state: st, text: st === "ok" ? "Comment stored" : st === "bad" ? "Reported success, but the comment did not change." : "The comment could not be read back." }] }, w.outcome, w.logged);
    }

    if (b.action !== "price" && b.action !== "end") return no("unknown action", 400);
    const held = await readHeld(env, playerId, id);
    if (!held) return no("MatchDay does not list this membership as one that can be changed. It may have ended already.", 404);
    if (held.city !== "WAW") { console.warn(`[warsaw members] 403: ${auth.email} named membership ${id} (${held.city})`); return no("That membership is not in Warsaw.", 403); }
    const blik = held.kind === "ONE_TIME_MONTH";

    if (b.action === "price") {
      const cents = Number(b.cents);
      if (blik) return no("A BLIK month has no price to change. The next month is sold at the Warsaw member price.", 400);
      const refuse = priceRefusalW(cents, held.cents);
      if (refuse) return no(refuse, 400);
      const path = `/admin/subscriptions/${id}`, body = { price: cents };
      const w = await recordWrite(
        { ...log(path, "PATCH", body, [{ key: "membershipPrice", field: `Warsaw membership ${id} price`, before: held.cents == null ? "unknown" : zl(held.cents), after: zl(cents) }], who),
          applied: (_x, y) => (y.cents == null ? "unknown" : y.cents === cents) },
        { readResource: async () => ({ cents: (await readHeld(env, playerId, id).catch(() => null))?.cents ?? null }), write: () => apiWrite(env, "PATCH", path, body, actor, "memberships"), now }, store);
      if (w.error) return errToResponse(w.error);
      const after = (await readHeld(env, playerId, id).catch(() => null))?.cents ?? null;
      return done(memberPriceResult(cents, after), w.outcome, w.logged);
    }

    const reason = (b.reason ?? "").trim();
    if (!reason) return no("A reason is required. It is the only record of why this membership was ended.", 400);
    const path = `/admin/subscriptions/${id}/unsubscribe`, body = { reason };
    // ENDED = GONE: `memberships` lists only what staff can still change, so a landed end drops the row from it.
    const gone = async (): Promise<boolean | null> => { try { return (await readHeld(env, playerId, id)) === null; } catch { return null; } };
    const w = await recordWrite(
      { ...log(path, "POST", body, [{ key: "endMembership", field: `End Warsaw membership ${id} (${blik ? "BLIK month" : "card"}${held.cents == null ? "" : `, ${zl(held.cents)}`})`, before: held.status, after: `Ended: ${reason}` }], who),
        applied: (_x, y) => (y.gone == null ? "unknown" : y.gone === true) },
      { readResource: async () => ({ gone: await gone() }), write: () => apiWrite(env, "POST", path, body, actor, "memberships"), now }, store);
    const e = w.error;
    const answer: EndAnswer = !e ? (w.result === true ? { kind: "ended", gone: w.outcome === "landed" ? true : w.outcome === "notapplied" ? false : null } : { kind: "nothing" })
      : e instanceof WriteFailedError && isStripeRefusal(e.status, e.bodySnippet) ? { kind: "refused" }
      : e instanceof AmbiguousWriteError ? { kind: "unknown" }
      : { kind: "rejected", message: `MatchDay refused it, so nothing was changed. ${e.message.slice(0, 160)}` };
    return done(endResult(answer, { blik, stripeId: held.stripeId }), w.outcome, w.logged);
  } catch (e) { return errToResponse(e); }
}
