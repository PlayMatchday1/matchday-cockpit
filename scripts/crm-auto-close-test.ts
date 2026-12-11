// AUTO-CLOSE (Ryan, 2026-12-11): a Waiting chat closes itself when the last word is ours, or the player's
// last message is only an acknowledgement, and nobody has written for 48 hours. These assert the rule the
// hourly run applies (src/lib/crmAutoCloseModel.ts), on computed values.
import assert from "node:assert/strict";
import { autoCloseVerdict, pendingSinceOurs, AUTO_CLOSE_QUIET_MS, type AutoCloseMsg } from "@/lib/crmAutoCloseModel";

let pass = 0, fail = 0;
const t = (name: string, fn: () => void) => { try { fn(); pass++; console.log(`  ok  ${name}`); } catch (e) { fail++; console.log(`  XX  ${name} — ${(e as Error).message}`); } };

const NOW = Date.parse("2026-12-11T18:00:00Z");
const ago = (h: number) => new Date(NOW - h * 3600e3).toISOString();
const us = (h: number, body = "See you Saturday", auto = false): AutoCloseMsg => ({ direction: "outbound", sent_at: ago(h), body, media_kind: null, is_auto_reply: auto });
const them = (h: number, body: string, media: string | null = null): AutoCloseMsg => ({ direction: "inbound", sent_at: ago(h), body, media_kind: media });
const v = (messages: AutoCloseMsg[], o: { waiting?: boolean; starred?: boolean } = {}) =>
  autoCloseVerdict({ waiting: o.waiting ?? true, starred: o.starred ?? false, lastMessageAt: messages.length ? messages[messages.length - 1].sent_at : ago(100), messages, nowMs: NOW });

t("last word ours, 49h quiet: closes", () => assert.deepEqual(v([them(60, "Can I get a refund"), us(49)]), { close: true, why: "ours" }));
t("last word ours, 47h quiet: stays", () => assert.equal(v([them(60, "Can I get a refund"), us(47)]).close, false));
t("exactly 48h is quiet enough", () => assert.equal(v([us(48)]).close, true));
for (const ack of ["ok", "Okay", "thanks!", "Thank you", "got it", "👍", "🙏🙏"]) {
  t(`player's last is "${ack}", 50h quiet: closes`, () => assert.deepEqual(v([us(52), them(50, ack)]), { close: true, why: "ack" }));
}
t("a reaction closes", () => assert.deepEqual(v([us(52), them(50, "Reacted 👍 to a message", "reaction")]), { close: true, why: "ack" }));
t("an SMS tapback closes", () => assert.equal(v([us(52), them(50, "Liked “See you Saturday”")]).close, true));
t("a question stays open", () => assert.deepEqual(v([us(52), them(50, "ok but what time?")]), { close: false, why: "player_owed" }));
t("a real message stays open", () => assert.equal(v([us(52), them(50, "I can't make it, please cancel me")]).close, false));
t("an ack after an unanswered question stays open", () => assert.equal(v([us(60), them(55, "Is there parking"), them(50, "thanks")]).close, false));
t("a photo stays open", () => assert.equal(v([us(52), them(50, "", "image")]).close, false));
t("an out-of-hours auto-reply is not our word", () => assert.equal(v([them(60, "Can I switch teams"), us(59, "We're closed", true)]).close, false));
t("...nor does it count as a reply after an ack", () => assert.deepEqual(v([us(70), them(60, "thanks"), us(59, "We're closed", true)]), { close: true, why: "ack" }));
t("only an auto-reply and nothing from staff: stays", () => assert.equal(v([us(59, "We're closed", true)]).close, false));
t("a recent reaction keeps it open (nobody has written for 48h means anyone)", () => assert.equal(v([us(60), them(10, "👍", "reaction")]).close, false));
t("starred stays open", () => assert.deepEqual(v([us(60)], { starred: true }), { close: false, why: "starred" }));
t("not on the Waiting tab stays open", () => assert.deepEqual(v([us(60)], { waiting: false }), { close: false, why: "not_waiting" }));
t("no messages stays open", () => assert.deepEqual(v([]), { close: false, why: "no_messages" }));
t("an unreadable time stays open", () => assert.equal(autoCloseVerdict({ waiting: true, starred: false, lastMessageAt: "nope", messages: [{ ...us(60), sent_at: "nope" }], nowMs: NOW }).close, false));
t("the thread's own last_message_at counts even if the message rows lag", () =>
  assert.equal(autoCloseVerdict({ waiting: true, starred: false, lastMessageAt: ago(2), messages: [us(60)], nowMs: NOW }).close, false));
t("quiet window is 48 hours", () => assert.equal(AUTO_CLOSE_QUIET_MS, 48 * 3600e3));
t("pendingSinceOurs skips auto-replies and stops at a real reply", () =>
  assert.deepEqual(pendingSinceOurs([us(9), them(8, "a"), us(7, "x", true), them(6, "b")]).map((m) => m.body), ["a", "b"]));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail || pass === 0) process.exit(1);
