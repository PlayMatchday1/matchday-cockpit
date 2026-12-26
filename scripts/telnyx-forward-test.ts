/* THE FORWARD TO THE BACKEND (src/lib/telnyxForward.ts), against servers on this machine and made-up messages signed
 * with a key made here. Nothing leaves the machine and no text is sent. */
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { forwardTarget, forwardTelnyxWebhook, FORWARD_TIMEOUT_MS } from "../src/lib/telnyxForward";

let pass = 0; const fails: string[] = [];
const is = (m: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`  ✓ ${m}`); }
  else { fails.push(m); console.log(`  ✗ ${m} got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); }
};
const KEY = "BACKEND_TELNYX_WEBHOOK_URL";
const PHONE = "+15555550123", TEXT = "Stop é 🛑";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
// Odd spacing on purpose: a body parsed and written again would not match its signature.
const raw = `{ "data":{"event_type":"message.received",  "id":"evt-1","payload":{"id":"m1","text":"${TEXT}","from":{"phone_number":"${PHONE}"}}}}\n`;
const timestamp = String(Math.floor(Date.now() / 1000));
const signature = sign(null, Buffer.from(`${timestamp}|${raw}`), privateKey).toString("base64");
const input = { raw, signature, timestamp, eventId: "evt-1" };

type Hit = { body: Buffer; headers: http.IncomingHttpHeaders; url?: string; method?: string };
async function withServer(reply: (res: http.ServerResponse) => void, run: (url: string, hits: Hit[]) => Promise<void>) {
  const hits: Hit[] = [];
  const srv = http.createServer((q, res) => {
    const parts: Buffer[] = [];
    q.on("data", (d) => parts.push(d));
    q.on("end", () => { hits.push({ body: Buffer.concat(parts), headers: q.headers, url: q.url, method: q.method }); reply(res); });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try { await run(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/webhooks/telnyx`, hits); }
  finally { srv.closeAllConnections(); srv.close(); }
}

async function main() {
  const lines: string[] = []; const log = (l: string) => { lines.push(l); };

  console.log("\nwhere it may go");
  const on = (v: string | undefined, extra = {}) => forwardTarget({ [KEY]: v, ...extra }).on;
  is("empty, blank and unset are off, with no complaint", [undefined, "", "  "].map((v) => forwardTarget({ [KEY]: v })), [{ on: false }, { on: false }, { on: false }]);
  is("the production and staging backends are taken", [on("https://playmatchday.herokuapp.com/webhooks/telnyx"), on("https://matchday-stage.herokuapp.com/webhooks/telnyx")], [true, true]);
  is("anything else is refused", ["https://playmatchday.herokuapp.com.evil.com/webhooks/telnyx", "http://playmatchday.herokuapp.com/webhooks/telnyx", "https://playmatchday.herokuapp.com",
    "https://playmatchday.herokuapp.com/admin/matches", "https://u:p@playmatchday.herokuapp.com/webhooks/telnyx", "https://playmatchday.herokuapp.com/webhooks/telnyx?x=1", "playmatchday"].map((v) => on(v)), Array(7).fill(false));
  is("localhost only off Vercel", [on("http://localhost:1/webhooks/telnyx"), on("http://localhost:1/webhooks/telnyx", { VERCEL: "1" })], [true, false]);

  console.log("\nwhat arrives");
  await withServer((res) => { res.writeHead(200); res.end("{}"); }, async (url, hits) => {
    is("sent", await forwardTelnyxWebhook(input, { env: { [KEY]: url }, log }), "sent");
    is("  one POST", hits.map((h) => `${h.method} ${h.url}`), ["POST /webhooks/telnyx"]);
    is("  the body is byte for byte the signed one", hits[0].body.equals(Buffer.from(raw)), true);
    const h = hits[0].headers;
    is("  the original signature and timestamp, as JSON", [h["telnyx-signature-ed25519"], h["telnyx-timestamp"], h["content-type"]], [signature, timestamp, "application/json"]);
    is("  and the signature still verifies over what arrived", verify(null, Buffer.concat([Buffer.from(`${h["telnyx-timestamp"]}|`), hits[0].body]), publicKey, Buffer.from(String(h["telnyx-signature-ed25519"]), "base64")), true);
    is("  control: a body written out again does not", verify(null, Buffer.from(`${timestamp}|${JSON.stringify(JSON.parse(raw))}`), publicKey, Buffer.from(signature, "base64")), false);
    is("off: nothing is sent", [await forwardTelnyxWebhook(input, { env: {}, log }), hits.length], ["off", 1]);
    is("nothing logged so far", lines, []);
  });

  console.log("\nwhen the backend is slow or down");
  await withServer(() => { /* never answers */ }, async (url, hits) => {
    const t = Date.now();
    is("no answer: failed", await forwardTelnyxWebhook(input, { env: { [KEY]: url }, timeoutMs: 200, log }), "failed");
    is("  inside the limit, one attempt", [Date.now() - t < 1500, hits.length], [true, 1]);
  });
  await withServer((res) => { res.writeHead(500); res.end(`${PHONE} ${TEXT}`); }, async (url, hits) => {
    is("HTTP 500: refused, not retried", [await forwardTelnyxWebhook(input, { env: { [KEY]: url }, log }), hits.length], ["refused", 1]);
  });
  await withServer((res) => { res.writeHead(307, { location: "/elsewhere" }); res.end(); }, async (url, hits) => {
    is("a redirect is not followed", [await forwardTelnyxWebhook(input, { env: { [KEY]: url }, log }), hits.length], ["refused", 1]);
  });
  is("nobody listening: failed", await forwardTelnyxWebhook(input, { env: { [KEY]: "http://127.0.0.1:1/webhooks/telnyx" }, log }), "failed");
  is("a wrong setting: not sent", await forwardTelnyxWebhook(input, { env: { [KEY]: "https://evil.com/webhooks/telnyx" }, log }), "bad-setting");
  is("each of the five is logged once, with the event id", [lines.length, lines.every((l) => l.includes("evt-1"))], [5, true]);
  is("  and no line carries the number, the text or the signature", lines.some((l) => l.includes(PHONE.slice(2)) || l.includes("Stop") || l.includes("🛑") || l.includes(signature)), false);
  is("the limit is short", FORWARD_TIMEOUT_MS <= 3000, true);

  /* SOURCE, because the route needs a database and a live request to run: the PLACE of the one call is the rule. */
  const src = readFileSync("src/app/api/webhooks/telnyx/route.ts", "utf8").split("export async function POST")[1];
  const call = src.indexOf("after(() => forwardTelnyxWebhook({");
  is("the webhook forwards in one place, inside after()", [call > 0, (src.match(/forwardTelnyxWebhook\(/g) ?? []).length], [true, 1]);
  is("  after the signature check, the insert and the repeat-delivery return",
    [src.indexOf("verifier.verify(raw, headers)"), src.indexOf('from("crm_messages").insert'), src.indexOf("deduped: true")].every((i) => i > 0 && i < call), true);

  console.log(`\ntelnyx-forward: ${pass} passed, ${fails.length} failed`);
  if (fails.length) process.exit(1);
}
void main();
