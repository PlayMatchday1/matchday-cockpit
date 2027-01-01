// Staff app: ADJUST a match's minimum ("Cancels below") and its spots shown as left.
//
// THIS ROUTE WRITES NOTHING ITSELF. It calls the desktop Gameday Ops write handlers, in process,
// with the caller's own request headers, so everything they do comes along unchanged: the EDIT
// MATCHES grant, the city boundary on the match id, the guarded write client, recordWrite into
// change_log with the caller as the actor, and each handler's own read-back verdict.
//
//   minimum      PUT  /api/matchday/{env}/matches/{id}        { changes: { minPlayerCount } }
//   spots left   PUT  /api/matchday/{env}/matches/{id}        { changes: <rung diff> }
//                POST /api/matchday/{env}/matches/{id}/fakes  { targetFakes }
//
// That is exactly what the desktop board's two Save buttons send, in the same order: the minimum,
// then the rung in force and every later rung (spotsLeftWriteDiff), then the roster brought to the
// fake count that rung implies (fakesFor). One saveId groups all of them in change_log.
//
// STILL FILLING (1.93; Ryan, 2026-12-26). While a match waits for its minimum players see "N more to play", so:
//   more to play PUT /api/matchday/{env}/matches/{id}/players-needed { needed }
// and a spots left change is REFUSED before anything is written, which is what an older app build meets. The
// backend says whether the match is waiting (readPlayersNeeded); it is asked again after "Cancels below" is saved,
// and once more by the players-needed handler right before it writes. GET answers the same reading for the sheet.
// On an API without 1.93, or a match not on its rules, none of this runs and the answer is what it always was.
//
// WHAT PLAYERS SEE (the match sheet's To play / Spots left switch; Ryan, 2026-12-31). { showNow: true | false }, sent
// by itself, is the board's own switch: one PUT through the desktop's show-now handler (EDIT MATCHES, the city
// boundary, change_log), then the board's own verdict on the match read back (showNowVerdict).
//   players see  PUT /api/matchday/{env}/matches/{id}/show-now { on }
// A LOWER "CANCELS BELOW" THE REAL PLAYERS ALREADY MEET makes a waiting match at once and sends "Game on". An app that
// sends confirmMakesMatch (true or false) is answered 409 with the board's own question until it sends true, and
// nothing is written. An app that does not send it is the live one, and is answered as it always was.
//
// THE DISCOUNTED PRICE (the match sheet's PRICE card; 2027-01-01). { discountedPrice: cents | null, priceSeen:
// { registrationPrice, normalPrice } }, alone or with the numbers above. It is the match editor's own save:
//   price        PUT  /api/matchday/{env}/matches/{id}        { changes: { discountedPrice }, priceSeen }
// null clears it. Every refusal (ended, cancelled, the price changed since staff saw it, a bad amount) comes before
// the first write, and it is written first, so a refused price leaves the match as it was. priceSeen is required:
// the PUT checks it once more on its own read right before it writes. An app that sends neither is unaffected.
//
// STOP ON THE FIRST WRITE THAT DID NOT LAND. Writes never retry and are never sent past a failure.
// The response reports every step's own outcome, then a LIVE read-back of the match and roster, and
// says plainly where the read-back disagrees with what was asked for.

import { randomUUID } from "node:crypto";
import { clearToday } from "@/lib/appTodayCache";
import { authenticateApp, readRefusal } from "@/lib/appAuth";
import { cityAllowed } from "@/lib/appModel";
import { fetchPlayersLive, isEnv } from "@/lib/appLive";
import { apiGet, StageConfigError, StageHostGuardError } from "@/lib/matchdayStageApi";
import { CONFINED_CITY_ERROR } from "@/lib/cityConfinement";
import { realOccupancyFromRoster, rosterRowCounts, rosterRowIsFake } from "@/lib/gamedayModel";
import { RUNG_KEYS, fakesFor, spotsLeftNow, spotsLeftWriteDiff, type Ladder } from "@/lib/fakeLadder";
import { PUT as desktopMatchPut } from "@/app/api/matchday/[env]/matches/[id]/route";
import { POST as desktopFakesPost } from "@/app/api/matchday/[env]/matches/[id]/fakes/route";
import { PUT as desktopNeededPut } from "@/app/api/matchday/[env]/matches/[id]/players-needed/route";
import { PUT as desktopShowNowPut } from "@/app/api/matchday/[env]/matches/[id]/show-now/route";
import { sheetDiscountRefusal, sheetManagers, sheetPrice } from "@/lib/appSheet";
import { discountNotLanded, pricePairFrom, priceView } from "@/lib/matchDiscount";
import { readAppRows } from "@/lib/appPillLive";
import { appCard } from "@/lib/appPill";
import { readPlayersNeeded } from "@/lib/playersNeededLive";
import { appNeeded, appSee, makesMatchNow, moreToPlayRefusal, noStepInForce, showNowVerdict, spotsLeftRefusal } from "@/lib/playersNeeded";
import { reviewMasked } from "@/lib/reviewAccount";
import { forwardedAuth } from "@/lib/staffAppForward";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Row = Record<string, unknown>;
type Step = { what: "minimum" | "spots-ladder" | "spots-roster" | "more-to-play" | "players-see" | "price"; status: number; outcome: string; error: string | null; sent: unknown };

const SOURCE = "Staff app · Adjust";
const ladderOf = (m: Row): Ladder => Object.fromEntries(RUNG_KEYS.map((k) => [k, Number(m[k] ?? 0)]));
const hoursTo = (m: Row) => (Date.parse(String(m.startDateUtc)) - Date.now()) / 3_600_000;

async function readLive(env: "staging" | "production", id: string) {
  const [match, players] = await Promise.all([apiGet<Row>(env, `/admin/matches/${id}`), fetchPlayersLive(env, id)]);
  const occupancy = Number((match._count as Row | undefined)?.players ?? 0);
  const fakes = players.filter((p) => rosterRowCounts(p) && rosterRowIsFake(p)).length;
  return {
    match,
    minPlayerCount: Number(match.minPlayerCount ?? 0),
    capacity: Number(match.maxPlayerCount ?? 0),
    real: realOccupancyFromRoster(occupancy, players),
    fakes,
    spotsLeft: spotsLeftNow(ladderOf(match), hoursTo(match)),
    ladder: ladderOf(match),
  };
}

/** What Adjust opens on, live: spots left, and where the API has it whether the match is still filling. */
async function getRoute(req: Request, ctx: { params: Promise<{ env: string; id: string }> }) {
  const auth = await authenticateApp(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const refused = readRefusal(auth);
  if (refused) return Response.json({ error: refused.error }, { status: refused.status });
  const { env, id } = await ctx.params;
  if (!isEnv(env)) return Response.json({ error: `unknown environment ${JSON.stringify(env)}` }, { status: 400 });
  if (!/^\d+$/.test(id)) return Response.json({ error: "match id must be numeric" }, { status: 400 });
  try {
    const m = await readLive(env, id);
    const city = ((m.match.field as Row | undefined)?.city as Row | undefined)?.name;
    if (!cityAllowed(auth, auth.scopeCityName, typeof city === "string" ? city : null)) {
      return Response.json({ error: CONFINED_CITY_ERROR }, { status: 403 });
    }
    /* ?app=1: THE APP PILL, for a sheet opened from a screen that does not hold it (the Match screen; Ryan,
     * 2026-12-31). The player list for this match's own day and city, read as Gameday reads it (one list, never the
     * match by id), beside the reading below and only for a match still to come. Gameday's sheets do not ask: their
     * rows carry the pill already. */
    const wantApp = new URL(req.url).searchParams.get("app") === "1";
    const day = typeof m.match.startDate === "string" ? m.match.startDate.slice(0, 10) : null;
    const toCome = m.match.isCancelled !== true && Date.parse(String(m.match.startDateUtc)) > Date.now();
    const cityId = ((m.match.field as Row | undefined)?.city as Row | undefined)?.id;
    const [reading, app] = await Promise.all([
      readPlayersNeeded(env, id, m.match),
      wantApp && toCome && day ? readAppRows(env, day, [{ id: Number(id), cityId: typeof cityId === "number" ? cityId : null }], { sideBySide: 1 }) : null,
    ]);
    const appRow = app && !app.error ? app.rows.get(Number(id)) : undefined;
    const needed = appNeeded(reading), see = appSee(reading);
    return Response.json({
      minPlayerCount: m.minPlayerCount, spotsLeft: m.spotsLeft, spotsLeftHighest: Math.max(0, m.capacity - m.real),
      real: m.real, fakes: m.fakes, capacity: m.capacity, readAt: new Date().toISOString(),
      ...(needed ? { playersNeeded: needed } : {}),
      ...(see ? { playersSee: see } : {}),
      ...(appRow ? { app: appCard(appRow) } : {}),
      ...(app?.error ? { appError: app.error } : {}),
      // The PRICE card, from the match already read. Absent where the API has no discounts.
      ...(sheetPrice(m.match) ? { price: sheetPrice(m.match) } : {}),
      // The sheet's manager rows, from the match already read: no further request.
      managers: sheetManagers(m.match),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) { return fail(e); }
}
export const GET = reviewMasked(getRoute);

export async function POST(req: Request, ctx: { params: Promise<{ env: string; id: string }> }) {
  const auth = await authenticateApp(req);
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status });
  const refused = readRefusal(auth);
  if (refused) return Response.json({ error: refused.error }, { status: refused.status });
  const { env, id } = await ctx.params;
  if (!isEnv(env)) return Response.json({ error: `unknown environment ${JSON.stringify(env)}` }, { status: 400 });
  if (!/^\d+$/.test(id)) return Response.json({ error: "match id must be numeric" }, { status: 400 });

  const body = (await req.json().catch(() => null)) as { minPlayerCount?: unknown; spotsLeft?: unknown; moreToPlay?: unknown; showNow?: unknown; confirmMakesMatch?: unknown; discountedPrice?: unknown; priceSeen?: unknown } | null;
  const wantSee = typeof body?.showNow === "boolean" ? body.showNow : null;
  if (body?.showNow != null && wantSee == null) return Response.json({ error: "showNow must be true or false. Nothing was changed." }, { status: 400 });
  if (wantSee != null && (body?.minPlayerCount != null || body?.spotsLeft != null || body?.moreToPlay != null || body?.discountedPrice !== undefined)) {
    return Response.json({ error: "Send showNow by itself. Nothing was changed." }, { status: 400 });
  }
  const wantMin = body?.minPlayerCount == null ? null : Number(body.minPlayerCount);
  const wantSpots = body?.spotsLeft == null ? null : Number(body.spotsLeft);
  const wantMore = body?.moreToPlay == null ? null : Number(body.moreToPlay);
  if (wantMore != null && !Number.isInteger(wantMore)) return Response.json({ error: "moreToPlay must be a whole number" }, { status: 400 });
  if (wantMore != null && wantSpots != null) return Response.json({ error: "Send moreToPlay or spotsLeft, not both. Nothing was changed." }, { status: 400 });
  if ((wantMin != null && !Number.isInteger(wantMin)) || (wantSpots != null && !Number.isInteger(wantSpots))) {
    return Response.json({ error: "minPlayerCount and spotsLeft must be whole numbers" }, { status: 400 });
  }
  // `undefined`: not part of this save. null: clear the discount. Cents otherwise.
  const wantPrice = body?.discountedPrice;
  const seen = pricePairFrom(body?.priceSeen);
  if (wantPrice !== undefined && wantPrice !== null && !(typeof wantPrice === "number" && Number.isInteger(wantPrice))) {
    return Response.json({ error: "The discounted price must be a whole number of cents. Nothing was changed." }, { status: 400 });
  }
  if (wantPrice !== undefined && !seen) return Response.json({ error: "Send the price on the screen with the discount. Nothing was changed." }, { status: 400 });
  if (wantMin == null && wantSpots == null && wantMore == null && wantSee == null && wantPrice === undefined) return Response.json({ error: "nothing to change" }, { status: 400 });

  try {
    const before = await readLive(env, id);
    // The live boundary first. The desktop handlers check scope again on their own terms.
    const city = ((before.match.field as Row | undefined)?.city as Row | undefined)?.name;
    if (!cityAllowed(auth, auth.scopeCityName, typeof city === "string" ? city : null)) {
      return Response.json({ error: CONFINED_CITY_ERROR }, { status: 403 });
    }
    if (wantPrice !== undefined && seen) {
      const no = sheetDiscountRefusal(wantPrice, seen, before.match, Date.now());
      const price = sheetPrice(before.match);
      if (no) return Response.json({ error: no.error, ...(no.priceChanged ? { priceChanged: true } : {}), ...(price ? { price } : {}) }, { status: no.status });
    }
    // WHICH NUMBER PLAYERS SEE, before any write.
    const needed = await readPlayersNeeded(env, id, before.match);
    const wrongNumber = wantSpots != null ? spotsLeftRefusal(needed) : wantMore != null ? moreToPlayRefusal(needed, wantMore, wantMin) : null;
    if (wrongNumber) {
      const now = appNeeded(needed);
      return Response.json({ error: wrongNumber.error, ...(now ? { playersNeeded: now } : {}) }, { status: wrongNumber.status });
    }
    // NO STEP IN FORCE YET: the switch is locked on the sheet, and refused here too. A To play number is not.
    if (wantSee != null && needed.state === "reading" && noStepInForce(needed.reading)) {
      const now = appNeeded(needed), seeNow = appSee(needed);
      return Response.json({ error: "No spots to make step is in force on this match yet. Nothing was changed.", ...(now ? { playersNeeded: now } : {}), ...(seeNow ? { playersSee: seeNow } : {}) }, { status: 409 });
    }
    // ASKED FIRST, only of an app that says it can ask (see the head of this file).
    if (wantMin != null && body && "confirmMakesMatch" in body && body.confirmMakesMatch !== true) {
      const ask = makesMatchNow(needed.state === "reading" ? needed.reading : null, wantMin);
      if (ask) return Response.json({ error: ask.question, confirm: { makesMatch: true, players: ask.players, question: ask.question } }, { status: 409 });
    }
    // The same bounds the desktop steppers enforce: minimum 2..capacity, spots 0..capacity - real.
    if (wantMin != null && (wantMin < 2 || wantMin > before.capacity)) {
      return Response.json({ error: `Cancels below must be between 2 and ${before.capacity}.` }, { status: 400 });
    }
    const spotsCeil = Math.max(0, before.capacity - before.real);
    if (wantSpots != null && (wantSpots < 0 || wantSpots > spotsCeil)) {
      return Response.json({ error: `Spots left must be between 0 and ${spotsCeil}.` }, { status: 400 });
    }

    const saveId = randomUUID();
    const headers = { ...forwardedAuth(req), "content-type": "application/json" };
    const origin = new URL(req.url).origin;
    const params = { params: Promise.resolve({ env, id }) };
    const steps: Step[] = [];
    // The desktop handler's URL, so its confined-route allowlist sees the path it was written for.
    const call = async (what: Step["what"], handler: typeof desktopMatchPut, path: string, method: string, sent: Row) => {
      const res = await handler(new Request(`${origin}${path}`, { method, headers, body: JSON.stringify({ ...sent, source: SOURCE, saveId }) }), params);
      const j = (await res.json().catch(() => null)) as Row | null;
      const step: Step = { what, status: res.status, outcome: String(j?.outcome ?? (res.ok ? "unknown" : "failed")).toLowerCase(), error: ((what === "price" ? j?.matchdayMessage : null) ?? j?.error ?? null) as string | null, sent };
      steps.push(step);
      return res.ok && step.outcome === "landed";
    };

    /* THE SWITCH: one write, the desktop's, and its own refusal as it worded it. Then the board's verdict on the
     * match read back, never on the write's answer. */
    if (wantSee != null) {
      const ok = await call("players-see", desktopShowNowPut, `/api/matchday/${env}/matches/${id}/show-now`, "PUT", { on: wantSee, matchName: before.match.name ?? null });
      const after = await readPlayersNeeded(env, id, before.match);
      const now = appNeeded(after), seeNow = appSee(after);
      const step = steps[0]!;
      if (!ok && step.outcome !== "unknown" && step.status >= 400) {
        return Response.json({ error: step.error ?? "Refused.", steps, ...(now ? { playersNeeded: now } : {}), ...(seeNow ? { playersSee: seeNow } : {}) }, { status: step.status });
      }
      clearToday(env);
      const live = await readLive(env, id);
      const verdict = showNowVerdict(wantSee, after.state === "reading" ? after.reading : null, live.capacity);
      return Response.json({
        saveId, steps, landed: ok && verdict.s === "landed", verdict,
        readBack: { minPlayerCount: live.minPlayerCount, spotsLeft: live.spotsLeft, real: live.real, fakes: live.fakes, capacity: live.capacity, readAt: new Date().toISOString() },
        disagreements: verdict.s === "landed" ? [] : [verdict.msg],
        ...(now ? { playersNeeded: now } : {}),
        ...(seeNow ? { playersSee: seeNow } : {}),
      });
    }

    let stopped = false;
    if (wantPrice !== undefined && wantPrice !== priceView(before.match).discountedPrice) {
      stopped = !(await call("price", desktopMatchPut, `/api/matchday/${env}/matches/${id}`, "PUT", { changes: { discountedPrice: wantPrice }, priceSeen: seen }));
    }
    if (!stopped && wantMin != null && wantMin !== before.minPlayerCount) {
      stopped = !(await call("minimum", desktopMatchPut, `/api/matchday/${env}/matches/${id}`, "PUT", { changes: { minPlayerCount: wantMin } }));
    }
    if (!stopped && wantSpots != null && wantSpots !== before.spotsLeft) {
      const w = spotsLeftWriteDiff(before.ladder, hoursTo(before.match), wantSpots);
      const ladderOk = Object.keys(w.diff).length === 0
        || await call("spots-ladder", desktopMatchPut, `/api/matchday/${env}/matches/${id}`, "PUT", { changes: w.diff });
      if (ladderOk) {
        await call("spots-roster", desktopFakesPost, `/api/matchday/${env}/matches/${id}/fakes`, "POST",
          { targetFakes: fakesFor(before.capacity, wantSpots, before.real), matchName: before.match.name ?? null });
      }
    }

    /* MORE TO PLAY, after "Cancels below", which moves its limit and can make the match. So it is asked again here,
     * and the players-needed handler asks once more right before its one write. */
    if (!stopped && wantMore != null) {
      const now = steps.length ? await readPlayersNeeded(env, id, before.match) : needed;
      const no = moreToPlayRefusal(now, wantMore);
      if (no) steps.push({ what: "more-to-play", status: no.status, outcome: "refused", error: no.error, sent: null });
      else await call("more-to-play", desktopNeededPut, `/api/matchday/${env}/matches/${id}/players-needed`, "PUT", { needed: wantMore, matchName: before.match.name ?? null });
    }

    // REFUSED BEFORE ANYTHING WAS WRITTEN: the desktop handler's own status and sentence, as-is. A
    // refusal is not a save, so it is not dressed as one with a 200 and a read-back panel.
    const first = steps[0];
    if (first && (first.status === 401 || first.status === 403 || (first.what === "more-to-play" && first.status === 409)
      || (first.what === "price" && first.status >= 400 && first.status < 500))) {
      return Response.json({ error: first.error ?? "Refused.", steps }, { status: first.status });
    }

    if (steps.length) clearToday(env);
    // THE READ-BACK. Live, after every write, and compared field by field with what was asked.
    const after = await readLive(env, id);
    const readingAfter = await readPlayersNeeded(env, id, after.match);
    const neededAfter = appNeeded(readingAfter), seeAfter = appSee(readingAfter);
    const expectFakes = wantSpots != null ? fakesFor(after.capacity, wantSpots, after.real) : null;
    const disagreements: string[] = [];
    if (wantMin != null && after.minPlayerCount !== wantMin) disagreements.push(`Cancels below reads back as ${after.minPlayerCount}, not ${wantMin}.`);
    if (wantSpots != null && after.spotsLeft !== wantSpots) disagreements.push(`Spots left reads back as ${after.spotsLeft}, not ${wantSpots}.`);
    if (expectFakes != null && after.fakes !== expectFakes) disagreements.push(`The roster holds ${after.fakes} fake players, not ${expectFakes}.`);

    if (wantPrice !== undefined && discountNotLanded({ discountedPrice: wantPrice }, after.match).length) {
      const p = priceView(after.match).discountedPrice;
      disagreements.push(p == null ? "The discounted price did not save: the match has no discount." : `The discounted price reads back as $${(p / 100).toFixed(2)}.`);
    }
    const priceAfter = sheetPrice(after.match);

    const moreAfter = neededAfter && "moreToPlay" in neededAfter ? neededAfter.moreToPlay : null;
    if (wantMore != null && moreAfter !== wantMore) {
      disagreements.push(neededAfter?.waitingForMinimum === false ? "This match is made now, so it shows spots left."
        : moreAfter == null ? "More to play could not be read back." : `More to play reads back as ${moreAfter}, not ${wantMore}.`);
    }

    return Response.json({
      saveId,
      steps,
      landed: steps.length > 0 && steps.every((s) => s.outcome === "landed"),
      requested: { minPlayerCount: wantMin, spotsLeft: wantSpots, ...(wantMore != null ? { moreToPlay: wantMore } : {}), ...(wantPrice !== undefined ? { discountedPrice: wantPrice } : {}) },
      before: { minPlayerCount: before.minPlayerCount, spotsLeft: before.spotsLeft, real: before.real, fakes: before.fakes, capacity: before.capacity },
      readBack: { minPlayerCount: after.minPlayerCount, spotsLeft: after.spotsLeft, real: after.real, fakes: after.fakes, capacity: after.capacity, ...(priceAfter ? { price: priceAfter } : {}), readAt: new Date().toISOString() },
      disagreements,
      ...(neededAfter ? { playersNeeded: neededAfter } : {}),
      ...(seeAfter ? { playersSee: seeAfter } : {}),
    });
  } catch (e) { return fail(e); }
}

function fail(e: unknown) {
  if (e instanceof StageHostGuardError || e instanceof StageConfigError) return Response.json({ error: e.message }, { status: 500 });
  return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });
}
