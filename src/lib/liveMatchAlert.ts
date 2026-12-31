// LIVE MATCH ALERTS (Ryan, 2026-12-30). The pure half: no Supabase, no clock unless passed in. Asserted in
// scripts/live-match-alert-test.ts.
//
// A player writing in about lights off, no host, a locked gate, a closed road or "is it cancelled", from 2
// hours before kickoff until the match ends, is not a bot question. It is one alert per match, pushed (never
// texted) to the person who should handle it, by name:
//
//   1. the city's manager, with Deonna sent the same push so she can see whose it is
//   2. 10 minutes with nobody opening the chat: Deonna, by name, told who was alerted and when
//   3. 10 more minutes: Ryan, by name, the same way
//
// A city with no manager, or whose manager has no working device or has notifications off, starts with
// Deonna. Deonna with no working device: it starts with Ryan. Opening the chat stops the reminders; leaving
// without a reply or Mark done starts them again 10 minutes after the open. A reply from a person, Mark
// done, or the end of the match closes the alert. New reports about the same match change the count on the
// one alert and send no push of their own.
//
// TIME MODEL: true instants everywhere (mdapi_matches.start_date_utc / end_date_utc). The kickoff shown in a
// push is the field's own clock, read off the wall-clock start_date and never through new Date().

export type LiveKind = "lights" | "no_host" | "gate" | "road" | "cancelled";
export const LIVE_KINDS: readonly LiveKind[] = ["lights", "no_host", "gate", "road", "cancelled"];
export const LIVE_BEFORE_KICKOFF_MS = 2 * 3600e3;
export const LIVE_STEP_MS = 10 * 60e3;

/** What the player is told, and nothing else. No time is promised. */
export const LIVE_PLAYER_LINE = "Thanks for letting us know. The team has been alerted.";

// English and Spanish, as players write them. Order matters only for which kind names the alert.
const RX: Record<LiveKind, RegExp> = {
  lights: /\blights?\b[^.!?\n]{0,30}\b(?:off|out|not on|aren'?t on|are not on|isn'?t on|never came on|won'?t (?:turn|come) on|not working)\b|\b(?:no|without) lights?\b|\b(?:it'?s|its|too|pitch|so|is) dark\b|\blights?\b[^.!?\n]{0,15}\b(?:apagad\w*)|\bluces? (?:est[aá]n? )?apagad\w*|\bno (?:hay|prenden|encienden) (?:las )?luc\w*|\bno hay luz\b|\bsin luz\b/i,
  no_host: /\b(?:no|where(?:'s| is| are)?|wheres|don'?t (?:see|know where)|can'?t find|without)(?: (?:a|the|our|any|is the))? (?:host|manager|organi[sz]er|ref(?:eree)?)\b|\b(?:host|manager|organi[sz]er)\b[^.!?\n]{0,25}\b(?:not here|isn'?t here|is not here|not present|isn'?t present|hasn'?t (?:shown|arrived|come)|didn'?t (?:show|come)|no[- ]show|never (?:showed|came|arrived)|missing|is at)\b|\b(?:nobody|no one|noone|no body)(?: is| was|'s| has)? (?:here|there|showed|shown up|at the field|around)\b|\bno hay nadie\b|\bnadie (?:est[aá]|ha llegado|lleg[oó]|vino)\b|\bd[oó]nde est[aá] el (?:host|manager|encargado|organizador)\b/i,
  gate: /\bgates?\b[^.!?\n]{0,25}\b(?:locked|closed|shut|chained)\b|\b(?:locked|closed|chained)\b[^.!?\n]{0,15}\bgates?\b|\blocked out\b|\bcan'?t get in(?:to| to)? the (?:field|park|complex|facility)\b|\b(?:field|park|complex|facility) is (?:locked|closed)\b|\bport[oó]n (?:est[aá] )?(?:cerrad\w*|con candado)\b|\bpuerta (?:est[aá] )?cerrada\b|\best[aá] cerrado\b/i,
  road: /\broads?\b[^.!?\n]{0,20}\b(?:closed?|blocked|shut)\b|\b(?:closed|blocked)\b[^.!?\n]{0,10}\broads?\b|\bentrance\b[^.!?\n]{0,20}\b(?:closed|blocked)\b|\bcalle (?:est[aá] )?cerrada\b|\bcamino (?:est[aá] )?cerrado\b/i,
  cancelled: /\b(?:is|was|did|has|are|got|get)\b[^.!?\n]{0,40}\bcancel+ed\b|\bcancel+ed\s*\?|\b(?:still on|still happening|still playing)\b|\bis (?:it|the (?:game|match)|tonight'?s? (?:game|match)|today'?s? (?:game|match)) (?:still )?(?:on|happening)\b|\b(?:game|match) (?:still )?on\s*\?|\bse cancel[oó]\b|\best[aá] cancelad\w*\b|\bsigue en pie\b/i,
};

/** Which live problem the player's words describe, or null. The text is their unanswered burst. */
export function liveKindOf(text: string): LiveKind | null {
  const t = text.replace(/[’‘]/g, "'");
  return LIVE_KINDS.find((k) => RX[k].test(t)) ?? null;
}

export type LiveMatch = { matchId: number; fieldTitle: string | null; cityCode: string | null; startsAtMs: number; endsAtMs: number; startWall: string; cancelled: boolean };

/** The match a report is about: one the player holds a spot in, not cancelled, live now (2 hours before
 *  kickoff until it ends). In play beats still to come; then the nearest kickoff. */
export function liveMatchFor(matches: readonly LiveMatch[], now: number): LiveMatch | null {
  const live = matches.filter((m) => !m.cancelled && Number.isFinite(m.startsAtMs) && Number.isFinite(m.endsAtMs) && now >= m.startsAtMs - LIVE_BEFORE_KICKOFF_MS && now < m.endsAtMs);
  if (!live.length) return null;
  const inPlay = live.filter((m) => now >= m.startsAtMs);
  return [...(inPlay.length ? inPlay : live)].sort((a, b) => Math.abs(a.startsAtMs - now) - Math.abs(b.startsAtMs - now))[0];
}

/** "7:00 PM" from a wall-clock start ("2026-12-20T19:00:00.000Z" is 7 PM at the field). */
export function wallTime(startDate: string | null | undefined): string {
  const m = /T(\d{2}):(\d{2})/.exec(startDate ?? "");
  if (!m) return "";
  const h = Number(m[1]);
  return `${h % 12 || 12}:${m[2]} ${h < 12 ? "AM" : "PM"}`;
}
/** "7:12 PM" Central, for "alerted at". */
export const centralTime = (ms: number) => new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" }).format(new Date(ms));

// ── who it goes to ───────────────────────────────────────────────────────────────────────────────

/** THE SETTING (Ryan, 2026-12-31): "ryan" sends every live alert push to Ryan alone, each still starting with
 *  the name of the person who would have got it, so the routing can be checked before staff are paged.
 *  "everyone" sends them to the people named. It is crm_auto_send_config.live_alert_audience (0296), changed
 *  only by SQL; anything but the exact word "everyone", a missing column included, is Ryan only. */
export type LiveAudience = "ryan" | "everyone";
export const liveAudienceOf = (configValue: unknown): LiveAudience => (configValue === "everyone" ? "everyone" : "ryan");

export const DEONNA_EMAIL = "dgarcia@playmatchday.com";
export const RYAN_EMAIL = "rmancuso@playmatchday.com";

export type AlertStaff = {
  id: string; email: string; full_name?: string | null;
  is_city_manager?: boolean | null; is_service_account?: boolean | null; city_identifier?: string | null;
  /** A device a push can reach: a token that is not a simulator's. */
  hasDevice: boolean;
  /** Their own player chat switch (app_push_prefs; no row is on). */
  notificationsOn: boolean;
};
export type Owner = { id: string; firstName: string };
export type Stage = { owners: Owner[]; cc: Owner[]; role: "manager" | "deonna" | "ryan" };

export const firstNameOf = (u: { full_name?: string | null; email: string }) => (u.full_name ?? "").trim().split(/\s+/)[0] || u.email.split("@")[0];
const reachable = (u: AlertStaff) => u.is_service_account !== true && u.hasDevice && u.notificationsOn;
const owner = (u: AlertStaff): Owner => ({ id: u.id, firstName: firstNameOf(u) });

/** The order for one city. Ryan is always last, reachable or not: there is nobody after him. */
export function alertStages(staff: readonly AlertStaff[], cityCode: string | null): Stage[] {
  const byEmail = (e: string) => staff.find((u) => u.email.toLowerCase() === e && u.is_service_account !== true) ?? null;
  const deonna = byEmail(DEONNA_EMAIL), ryan = byEmail(RYAN_EMAIL);
  const managers = cityCode ? staff.filter((u) => u.is_city_manager === true && (u.city_identifier ?? "").trim() === cityCode && reachable(u)) : [];
  const out: Stage[] = [];
  const deonnaOk = !!deonna && reachable(deonna);
  if (managers.length) out.push({ owners: managers.map(owner), cc: deonnaOk ? [owner(deonna!)] : [], role: "manager" });
  if (deonnaOk) out.push({ owners: [owner(deonna!)], cc: [], role: "deonna" });
  if (ryan) out.push({ owners: [owner(ryan)], cc: [], role: "ryan" });
  return out;
}

/** Why a city does not start with its manager today, or null when it does. For the report to Ryan. */
export function startsWithWhy(staff: readonly AlertStaff[], cityCode: string): string | null {
  const managers = staff.filter((u) => u.is_city_manager === true && (u.city_identifier ?? "").trim() === cityCode && u.is_service_account !== true);
  if (!managers.length) return "no city manager";
  if (managers.some(reachable)) return null;
  return managers.map((m) => `${firstNameOf(m)}: ${!m.hasDevice ? "no working device" : "notifications off"}`).join("; ");
}

// ── what happens next ────────────────────────────────────────────────────────────────────────────

export type SentPush = { stage: number; at: string; to: string[]; names: string[]; ok: boolean };
export type AlertState = {
  createdAtMs: number; endsAtMs: number;
  pushes: readonly SentPush[];
  /** The latest time any staff member opened one of the alert's chats, and who (first name). */
  lastOpen: { atMs: number; firstName: string } | null;
  /** A person replied in one of the chats, or marked one done, after the alert was raised. */
  handled: boolean;
};
export type AlertAction =
  | { do: "close"; reason: "match ended" | "handled" }
  | { do: "push"; stage: number; note: string | null }
  | { do: "wait" };

const names = (o: readonly Owner[]) => o.map((x) => x.firstName).join(" and ");

/** ONE step at most, whatever the clock says: a tick that runs late sends the one push that is due and
 *  starts the next 10 minutes from there. It never catches up with a burst. */
export function nextAlertAction(s: AlertState, stages: readonly Stage[], now: number): AlertAction {
  if (now >= s.endsAtMs) return { do: "close", reason: "match ended" };
  if (s.handled) return { do: "close", reason: "handled" };
  if (!stages.length) return { do: "wait" };
  const last = s.pushes[s.pushes.length - 1];
  if (!last) return { do: "push", stage: 0, note: null };
  const lastAt = Date.parse(last.at);
  const final = stages.length - 1;
  const lastStage = Math.min(last.stage, final);
  // A PUSH THAT REACHED NO DEVICE alerted nobody: the next person is told now, not in 10 minutes.
  if (!last.ok) return lastStage < final ? { do: "push", stage: lastStage + 1, note: `The push to ${last.names.join(" and ")} at ${centralTime(lastAt)} did not go through.` } : { do: "wait" };
  const opened = s.lastOpen && s.lastOpen.atMs > lastAt ? s.lastOpen : null;
  if (opened) {
    // Someone has it open: quiet. They left without a reply or Mark done: the reminders start again.
    if (now < opened.atMs + LIVE_STEP_MS) return { do: "wait" };
    return { do: "push", stage: Math.min(lastStage + 1, final), note: `${opened.firstName} opened it at ${centralTime(opened.atMs)} and has not replied.` };
  }
  if (now < lastAt + LIVE_STEP_MS) return { do: "wait" };
  // Ryan was the last one told and nobody has opened it since: there is nobody left to tell.
  if (lastStage >= final) return { do: "wait" };
  const many = last.names.length > 1;
  return { do: "push", stage: lastStage + 1, note: `${last.names.join(" and ")} ${many ? "were" : "was"} alerted at ${centralTime(lastAt)} and ${many ? "have" : "has"} not opened it.` };
}

// ── what the push says ───────────────────────────────────────────────────────────────────────────

const KIND_WORDS: Record<LiveKind, string> = { lights: "lights off", no_host: "no host", gate: "locked gate", road: "road closed", cancelled: "players asking if it is cancelled" };
const quoteOf = (s: string, max = 90) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t; };

/** "Abraham: lights off at Soccer Central" / "7:00 PM kickoff. Marco: "the lights are off". 3 players wrote
 *  in. Did the match run? Mark it cut short on Gameday if play was lost." No em dashes, plain words. */
export function alertPushText(a: {
  stage: Stage; kind: LiveKind; fieldTitle: string | null; startWall: string;
  said: { firstName: string | null; text: string } | null; players: number; note: string | null;
}): { title: string; body: string } {
  const field = (a.fieldTitle ?? "").trim() || "a match";
  const who = a.said ? `${a.said.firstName?.trim() || "A player"}: "${quoteOf(a.said.text)}".` : "";
  const count = `${a.players} ${a.players === 1 ? "player" : "players"} wrote in.`;
  return {
    title: `${names(a.stage.owners)}: ${KIND_WORDS[a.kind]} at ${field}`,
    body: [`${a.startWall} kickoff.`, who, count, a.note, "Did the match run? Mark it cut short on Gameday if play was lost."].filter(Boolean).join(" "),
  };
}

// ── every other push that needs a person starts with its owner's name ────────────────────────────

/** Who owns a chat that needs a person: the assignee; else the city's manager or managers; else Deonna;
 *  else Ryan. Reachability is not asked here: the name says whose it is, the push list says who is told. */
export function chatOwnerName(staff: readonly { id: string; email: string; full_name?: string | null; is_city_manager?: boolean | null; is_service_account?: boolean | null; city_identifier?: string | null }[], assigneeId: string | null, cityCode: string | null): string | null {
  const live = staff.filter((u) => u.is_service_account !== true);
  const assignee = assigneeId ? live.find((u) => u.id === assigneeId) : null;
  if (assignee) return firstNameOf(assignee);
  const managers = cityCode ? live.filter((u) => u.is_city_manager === true && (u.city_identifier ?? "").trim() === cityCode && !/test|review/i.test(u.email)) : [];
  if (managers.length) return managers.map(firstNameOf).join(" and ");
  const d = live.find((u) => u.email.toLowerCase() === DEONNA_EMAIL);
  if (d) return firstNameOf(d);
  const r = live.find((u) => u.email.toLowerCase() === RYAN_EMAIL);
  return r ? firstNameOf(r) : null;
}
/** "Abraham: Needs a person". A title that already starts with the name is left alone. */
export const withOwner = (ownerName: string | null, title: string) => (ownerName && !title.startsWith(`${ownerName}:`) ? `${ownerName}: ${title}` : title);
