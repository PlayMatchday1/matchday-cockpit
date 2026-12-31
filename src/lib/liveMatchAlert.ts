// WHO GETS WHICH STAFF PUSH, AND HOW A PUSH CLEARS (Ryan, 2026-12-31; this replaces the 10 minute steps of
// 2026-12-30). The pure half: no Supabase, no clock unless passed in. Asserted in scripts/live-match-alert-test.ts.
//
//   1. LIVE MATCH EMERGENCY (lights, no host, gate, road, canceled; from 2 hours before kickoff until the match
//      ends): the city's manager, Deonna, Miguel and Ryan, all at once. One alert per match.
//   2. HOSTING COMPLAINT on a played match not marked cut short: the same four. One item per match.
//   3. AN ORDINARY CHAT THAT NEEDS A PERSON: Deonna (the assignee, when the chat has one). No reply from a
//      person in 10 minutes: Miguel. City managers get none of these; they keep their city's chats.
//   4. A CHAT NOBODY HAS ANSWERED (overdue): Deonna and Miguel, once.
//   5. A BOT QUESTION: Ryan and Deonna; still open after 3 hours, Ryan again.
//   Ryan is copied on 1 to 4 unless he has turned that kind's copy off (crm_auto_send_config.copy_ryan_*).
//   Every push starts with the first name of the person who owns it.
//
// CLEARING. Opening a chat clears it for that person only: their badge and their reminders for it. A reply
// to the player, or the item closing (Mark done, Not needed, the match ending), clears it for everyone. A live
// emergency repeats to all four every 10 minutes until it is handled or the match ends; when one person
// opens it the others are told once who did and the repeats pause; 10 minutes after that open with no reply
// and no close, they start again for everyone, the opener included.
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

/** THE LIVE ALERT SETTING: "ryan" sends every live emergency and hosting push to Ryan alone, each still
 *  starting with the name of the person who owns it, so the routing can be checked before staff are paged.
 *  "everyone" sends them to the people named. crm_auto_send_config.live_alert_audience (0296), changed only by
 *  SQL; anything but the exact word "everyone", a missing column included, is Ryan only. */
export type LiveAudience = "ryan" | "everyone";
export const liveAudienceOf = (configValue: unknown): LiveAudience => (configValue === "everyone" ? "everyone" : "ryan");

export const DEONNA_EMAIL = "dgarcia@playmatchday.com";
export const MIGUEL_EMAIL = "mavendano@playmatchday.com";
export const RYAN_EMAIL = "rmancuso@playmatchday.com";

export type PushKind = "live" | "hosting" | "chat" | "unanswered";
/** RYAN'S COPIES, one switch per kind (crm_auto_send_config.copy_ryan_live / _hosting / _chat / _unanswered,
 *  0297). On unless the column is exactly false: a missing column, before 0297, is on. Bot questions are not
 *  a copy and always reach him. */
export type RyanCopies = Record<PushKind, boolean>;
export function ryanCopiesOf(config: Record<string, unknown> | null | undefined): RyanCopies {
  const on = (k: string) => config?.[k] !== false;
  return { live: on("copy_ryan_live"), hosting: on("copy_ryan_hosting"), chat: on("copy_ryan_chat"), unanswered: on("copy_ryan_unanswered") };
}

export type AlertStaff = {
  id: string; email: string; full_name?: string | null;
  is_city_manager?: boolean | null; is_service_account?: boolean | null; city_identifier?: string | null;
  /** A device a push can reach: a token that is not a simulator's. */
  hasDevice: boolean;
  /** Their own player chat switch (app_push_prefs; no row is on). */
  notificationsOn: boolean;
};
export type Owner = { id: string; firstName: string };
/** Who a push goes to and whose name it starts with. `to` has no repeats and never a service account. */
export type Route = { owners: Owner[]; to: string[] };

export const firstNameOf = (u: { full_name?: string | null; email: string }) => (u.full_name ?? "").trim().split(/\s+/)[0] || u.email.split("@")[0];
const real = (u: AlertStaff) => u.is_service_account !== true;
const reachable = (u: AlertStaff) => real(u) && u.hasDevice && u.notificationsOn;
const owner = (u: AlertStaff): Owner => ({ id: u.id, firstName: firstNameOf(u) });
const byEmail = (staff: readonly AlertStaff[], email: string) => staff.find((u) => u.email.toLowerCase() === email && real(u)) ?? null;
const uniq = (ids: (string | null | undefined)[]) => [...new Set(ids.filter((x): x is string => !!x))];
/** The city's managers a push can actually reach. A test account's simulator is not a device. */
const managersOf = (staff: readonly AlertStaff[], cityCode: string | null) => (cityCode ? staff.filter((u) => u.is_city_manager === true && (u.city_identifier ?? "").trim() === cityCode && reachable(u)) : []);

/** KINDS 1 AND 2: the city's manager, Deonna, Miguel and Ryan, all at once. The manager owns it; a city with
 *  no manager, or one with no working device, is Deonna's. */
export function emergencyRoute(staff: readonly AlertStaff[], cityCode: string | null, copyRyan: boolean): Route {
  const managers = managersOf(staff, cityCode);
  const deonna = byEmail(staff, DEONNA_EMAIL), miguel = byEmail(staff, MIGUEL_EMAIL), ryan = byEmail(staff, RYAN_EMAIL);
  const owners = managers.length ? managers.map(owner) : deonna ? [owner(deonna)] : ryan ? [owner(ryan)] : [];
  return { owners, to: uniq([...managers.map((m) => m.id), deonna?.id, miguel?.id, copyRyan ? ryan?.id : null]) };
}
/** KIND 3, the first push: the assignee when the chat has one, else Deonna. Never a city manager as such. */
export function chatRoute(staff: readonly AlertStaff[], assigneeId: string | null, copyRyan: boolean): Route {
  const first = (assigneeId ? staff.find((u) => u.id === assigneeId && real(u)) : null) ?? byEmail(staff, DEONNA_EMAIL) ?? byEmail(staff, RYAN_EMAIL);
  const ryan = byEmail(staff, RYAN_EMAIL);
  return { owners: first ? [owner(first)] : [], to: uniq([first?.id, copyRyan ? ryan?.id : null]) };
}
/** KIND 3, ten minutes on with no reply from a person: Miguel. The chat is still its first owner's. */
export function chatSecondRoute(staff: readonly AlertStaff[], assigneeId: string | null): Route {
  return { owners: chatRoute(staff, assigneeId, false).owners, to: uniq([byEmail(staff, MIGUEL_EMAIL)?.id]) };
}
/** KIND 4: Deonna and Miguel. No admins, and no two-hourly push to Ryan. */
export function unansweredRoute(staff: readonly AlertStaff[], assigneeId: string | null, copyRyan: boolean): Route {
  const ryan = byEmail(staff, RYAN_EMAIL);
  return { owners: chatRoute(staff, assigneeId, false).owners, to: uniq([byEmail(staff, DEONNA_EMAIL)?.id, byEmail(staff, MIGUEL_EMAIL)?.id, copyRyan ? ryan?.id : null]) };
}
/** KIND 5: Ryan and Deonna; the 3 hour reminder is Ryan alone. Ryan owns it. */
export function botQuestionRoute(staff: readonly AlertStaff[], again: boolean): Route {
  const ryan = byEmail(staff, RYAN_EMAIL);
  return { owners: ryan ? [owner(ryan)] : [], to: uniq([ryan?.id, again ? null : byEmail(staff, DEONNA_EMAIL)?.id]) };
}
export const BOT_QUESTION_AGAIN_MS = 3 * 3600e3;
export const CHAT_SECOND_MS = 10 * 60e3;

/** OPENING A CHAT CLEARS IT FOR THAT PERSON ONLY: whoever has read it since the player's latest message gets
 *  no reminder for it. `openedBy` is those people. Never applied to a live emergency's repeats. */
export const withoutOpeners = (to: readonly string[], openedBy: ReadonlySet<string>) => to.filter((id) => !openedBy.has(id));

/** Why a city's emergencies are not its manager's today, or null when they are. For the report to Ryan. */
export function startsWithWhy(staff: readonly AlertStaff[], cityCode: string): string | null {
  const managers = staff.filter((u) => u.is_city_manager === true && (u.city_identifier ?? "").trim() === cityCode && real(u));
  if (!managers.length) return "no city manager";
  if (managers.some(reachable)) return null;
  return managers.map((m) => `${firstNameOf(m)}: ${!m.hasDevice ? "no working device" : "notifications off"}`).join("; ");
}

// ── a live emergency: what happens next ──────────────────────────────────────────────────────────

/** kind "alert": the emergency push to everyone. kind "opened": the one push telling the others who opened it. */
export type SentPush = { kind: "alert" | "opened"; at: string; to: string[]; names: string[]; ok: boolean };
export type AlertState = {
  endsAtMs: number;
  pushes: readonly SentPush[];
  /** The latest time any staff member opened one of the alert's chats, and who. */
  lastOpen: { atMs: number; userId: string; firstName: string } | null;
  /** A person replied in one of the chats, or marked one done, after the alert was raised. */
  handled: boolean;
};
export type AlertAction =
  | { do: "close"; reason: "match ended" | "handled" }
  | { do: "alert"; note: string | null }
  | { do: "opened"; by: { userId: string; firstName: string; atMs: number } }
  | { do: "wait" };

/** ONE step at most, whatever the clock says: a tick that runs late sends the one push that is due and the
 *  next 10 minutes start from there. It never catches up with a burst. */
export function nextAlertAction(s: AlertState, now: number): AlertAction {
  if (now >= s.endsAtMs) return { do: "close", reason: "match ended" };
  if (s.handled) return { do: "close", reason: "handled" };
  const lastAlert = [...s.pushes].reverse().find((p) => p.kind === "alert");
  if (!lastAlert) return { do: "alert", note: null };
  const alertAt = Date.parse(lastAlert.at);
  const opened = s.lastOpen && s.lastOpen.atMs > alertAt ? s.lastOpen : null;
  if (opened) {
    // Someone has it open. The others are told once, and the repeats pause.
    const told = s.pushes.some((p) => p.kind === "opened" && Date.parse(p.at) > alertAt);
    if (!told) return { do: "opened", by: opened };
    // No reply and not closed 10 minutes after that open: the repeats start again, for everyone.
    if (now < opened.atMs + LIVE_STEP_MS) return { do: "wait" };
    return { do: "alert", note: `${opened.firstName} opened it at ${centralTime(opened.atMs)} and has not replied.` };
  }
  if (now < alertAt + LIVE_STEP_MS) return { do: "wait" };
  return { do: "alert", note: `Nobody has opened it since ${centralTime(alertAt)}.` };
}

// ── what a push says ─────────────────────────────────────────────────────────────────────────────

const names = (o: readonly Owner[]) => o.map((x) => x.firstName).join(" and ");
const KIND_WORDS: Record<LiveKind, string> = { lights: "lights off", no_host: "no host", gate: "locked gate", road: "road closed", cancelled: "players asking if it is canceled" };
const quoteOf = (s: string, max = 90) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t; };
const players = (n: number) => `${n} ${n === 1 ? "player" : "players"} wrote in.`;

/** "Abraham: lights off at Soccer Central" / "7:00 PM kickoff. Marco: "the lights are off". 3 players wrote
 *  in. Did the match run? Mark it cut short on Gameday if play was lost." No em dashes, plain words. */
export function alertPushText(a: {
  owners: readonly Owner[]; kind: LiveKind; fieldTitle: string | null; startWall: string;
  said: { firstName: string | null; text: string } | null; players: number; note: string | null;
}): { title: string; body: string } {
  const field = (a.fieldTitle ?? "").trim() || "a match";
  const who = a.said ? `${a.said.firstName?.trim() || "A player"}: "${quoteOf(a.said.text)}".` : "";
  return {
    title: `${names(a.owners)}: ${KIND_WORDS[a.kind]} at ${field}`,
    body: [`${a.startWall} kickoff.`, who, players(a.players), a.note, "Did the match run? Mark it cut short on Gameday if play was lost."].filter(Boolean).join(" "),
  };
}
/** The one push the others get when someone opens a live emergency. */
export function openedPushText(a: { owners: readonly Owner[]; kind: LiveKind; fieldTitle: string | null; openerFirstName: string; openedAtMs: number }): { title: string; body: string } {
  const field = (a.fieldTitle ?? "").trim() || "a match";
  return {
    title: `${names(a.owners)}: ${a.openerFirstName} opened ${KIND_WORDS[a.kind]} at ${field}`,
    body: `${a.openerFirstName} opened the chat at ${centralTime(a.openedAtMs)}. Reminders are paused. They start again in 10 minutes if there is no reply.`,
  };
}

// HOSTING COMPLAINTS (kind 2): a played match, not marked cut short, and a player says the host was late or
// missing, it was badly run, or play was lost. The bot gives no credit and makes no promise (aiDraftModel).
const HOSTING_RX = /\b(?:host|manager|organi[sz]er|ref(?:eree)?)\b[^.!?\n]{0,45}\b(?:late|didn'?t (?:show|come)|never (?:showed|came|arrived)|no[- ]show|wasn'?t there|was not there|not there|rude|unprofessional|terrible|awful|bad|poor)\b|\b(?:no|without a?) (?:host|manager)\b|\b(?:poorly|badly) (?:hosted|run|organi[sz]ed|managed)\b|\b(?:dis|un)organi[sz]ed\b|\b(?:poor|bad|terrible|awful) (?:hosting|host|organi[sz]ation)\b|\b(?:lost|wasted|only (?:got|played))\b[^.!?\n]{0,25}\b(?:\d+|half|most)\b[^.!?\n]{0,15}\b(?:min|minutes|hour|the (?:match|game))\b|\blights?\b[^.!?\n]{0,25}\b(?:never came on|were off|was off|didn'?t (?:come|turn) on)\b|\b(?:host|manager)\b[^.!?\n]{0,10}\bnunca lleg[oó]\b|\bno (?:lleg[oó]|vino) el (?:host|manager|encargado)\b/i;
export const isHostingComplaint = (text: string) => HOSTING_RX.test(text.replace(/[’‘]/g, "'"));
/** How long after a match ends a complaint is still tied to it. */
export const HOSTING_WITHIN_MS = 72 * 3600e3;
/** "Abraham: hosting complaint, Soccer Central 7:00 PM" / "Marco: "host was 30 minutes late". The match is not
 *  marked cut short. No credit was given and nothing was promised." */
export function hostingPushText(a: { owners: readonly Owner[]; fieldTitle: string | null; startWall: string; said: { firstName: string | null; text: string } | null }): { title: string; body: string } {
  const field = (a.fieldTitle ?? "").trim() || "a match";
  const who = a.said ? `${a.said.firstName?.trim() || "A player"}: "${quoteOf(a.said.text)}".` : "";
  return {
    title: `${names(a.owners)}: hosting complaint, ${field} ${a.startWall}`.trim(),
    body: [who, "The match is not marked cut short. The bot gave no credit and promised nothing. Later complaints about this match join this one."].filter(Boolean).join(" "),
  };
}

// ── every push starts with its owner's name ──────────────────────────────────────────────────────

/** "Deonna: Needs a person". A title that already starts with the name is left alone. */
export const withOwner = (ownerName: string | null, title: string) => (ownerName && !title.startsWith(`${ownerName}:`) ? `${ownerName}: ${title}` : title);
export const ownerNameOf = (r: Route) => (r.owners.length ? names(r.owners) : null);
