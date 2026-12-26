/* A PLAYER'S TEXT, PASSED ON TO THE BACKEND SO IT CAN RECORD STOP AND START (Ryan, 2026-12-27).
 *
 * Telnyx delivers replies to MatchDay's number to ONE webhook, this Clubhouse's (api/webhooks/telnyx), and
 * that stays so. The backend keeps the texting consent, so once the Clubhouse has verified and stored a
 * message it sends the same call on to the backend's POST /webhooks/telnyx: the body as it was signed and
 * Telnyx's own signature and timestamp headers. The backend checks the signature itself and decides what the
 * words mean; nothing here reads the text.
 *
 * OFF WHEN THE SETTING IS EMPTY. BACKEND_TELNYX_WEBHOOK_URL is the whole address. The host is checked on the
 * PARSED url against the two MatchDay hosts, and the path must be /webhooks/telnyx: a wrong setting would
 * otherwise send players' texts somewhere else. localhost is taken only off Vercel, for testing.
 *
 * ONE ATTEMPT, SHORT LIMIT, NEVER THROWS. The caller runs it inside after(), once Telnyx has its answer. No
 * retry: the backend refuses a signature older than 5 minutes.
 *
 * THE LOG LINES NEVER CARRY THE NUMBER OR THE TEXT, and neither does change_log: this is not a staff write, and
 * its body is the player's message, so it does not go through recordWrite. The error's own message is not logged
 * either, only its name or code.
 *
 * Sent through the MatchDay gate (matchdayStageApi.ts postSignedTelnyxWebhook), as every request to that API is. */

import { MATCHDAY_HOSTS, postSignedTelnyxWebhook } from "./matchdayStageApi";

export const FORWARD_TIMEOUT_MS = 3000;
export const FORWARD_SETTING = "BACKEND_TELNYX_WEBHOOK_URL";
const FORWARD_PATH = "/webhooks/telnyx";
const FORWARD_HOSTS: readonly string[] = Object.values(MATCHDAY_HOSTS);

type Env = Record<string, string | undefined>;
export type ForwardTarget = { on: false } | { on: true; url: string } | { on: false; bad: string };

/** Where to send it. Empty setting: off. A setting that is not a MatchDay address: off, with the reason. */
export function forwardTarget(env: Env = process.env): ForwardTarget {
  const raw = (env[FORWARD_SETTING] ?? "").trim();
  if (!raw) return { on: false };
  let u: URL;
  try { u = new URL(raw); } catch { return { on: false, bad: "not a web address" }; }
  if (u.username || u.password || u.search || u.hash) return { on: false, bad: "must be a plain address" };
  if (u.pathname !== FORWARD_PATH) return { on: false, bad: `the path must be ${FORWARD_PATH}` };
  const local = !env.VERCEL && u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
  if (!local && (u.protocol !== "https:" || !FORWARD_HOSTS.includes(u.host))) return { on: false, bad: "not a MatchDay backend" };
  return { on: true, url: u.toString() };
}

export type ForwardResult = "off" | "bad-setting" | "sent" | "refused" | "failed";

/** Sends one verified call on. `raw` is the text the signature was checked against: encoded as UTF-8 it is the
 *  very bytes Telnyx signed. Resolves within the limit, whatever the backend does. */
export async function forwardTelnyxWebhook(
  input: { raw: string; signature: string | undefined; timestamp: string | undefined; eventId: string },
  opts: { env?: Env; timeoutMs?: number; log?: (line: string) => void } = {},
): Promise<ForwardResult> {
  const log = opts.log ?? ((line: string) => console.warn(line));
  const where = `[crm:webhook] forward to backend, event=${input.eventId}`;
  try {
    const target = forwardTarget(opts.env ?? process.env);
    if (!target.on) {
      if (!("bad" in target)) return "off";
      log(`${where}: not sent, ${FORWARD_SETTING} is wrong (${target.bad})`);
      return "bad-setting";
    }
    /* The limit covers the wait for a gate slot too, which does not watch the signal: past it this gives up, and
     * a request still waiting for a slot finds its signal aborted and is never sent. */
    const signal = AbortSignal.timeout(opts.timeoutMs ?? FORWARD_TIMEOUT_MS);
    const late = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    const status = await Promise.race([
      postSignedTelnyxWebhook(target.url, input.raw, { signature: input.signature ?? "", timestamp: input.timestamp ?? "" }, signal), late,
    ]);
    if (status === 200) return "sent";
    log(`${where}: refused, HTTP ${status}`);
    return "refused";
  } catch (e) {
    const err = e as { name?: string; cause?: { code?: string } } | null;
    log(`${where}: failed, ${err?.cause?.code ?? err?.name ?? "error"}`);
    return "failed";
  }
}
