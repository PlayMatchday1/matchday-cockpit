/* WAS THIS PLAYER CHARGED? The label on each hold (release193.ts holdRow). staffStatus leads where the API sends it;
 * without it every label is what it was before. */
import { holdRow, type AdminHold } from "../src/lib/release193";

let pass = 0; const fails: string[] = [];
const is = (m: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`  ✓ ${m}`); }
  else { fails.push(m); console.log(`  ✗ ${m} got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); }
};
const base: AdminHold = { id: 1, userId: 2, kind: "SPOT", state: "CAPTURED", userMatchId: 3, subtotal: 900, creditAmount: 0, cardAmount: 900, serviceFee: 74, holdAmount: 974, capturedAt: "T1" };
const row = (x: Partial<AdminHold>) => { const r = holdRow({ ...base, ...x }, "P", (iso) => iso); return [r.status, r.charged, r.tone, r.detail]; };

console.log("\nstaffStatus leads");
is("a captured hold given back as credit reads Credited, not Charged", row({ staffStatus: "CREDITED" }), ["Credited", "Credited", "muted", "charged T1"]);
is("  the same when the hold itself was refunded as credit", row({ state: "REFUNDED", staffStatus: "CREDITED", releaseReason: "MATCH_CANCELLED" }), ["Credited", "Credited", "muted", "match cancelled"]);
is("  left and credited says when they left, and nothing about a kept hold", row({ staffStatus: "CREDITED", leftAt: "T2" })[3], "charged T1 · left T2");
is("CHARGED reads as it did", row({ staffStatus: "CHARGED" }), ["Charged", "Charged", "ok", "T1"]);
is("LEFT_CHARGED is still charged", row({ staffStatus: "LEFT_CHARGED", leftAt: "T2" }), ["Left, charged", "Charged", "ok", "T1 · left T2"]);
is("LEFT_HOLD_KEPT is not charged", row({ state: "HELD", staffStatus: "LEFT_HOLD_KEPT", leftAt: "T2" }), ["Left, hold kept", "Not charged", "ok", "left T2, kept until the match is made or cancelled"]);

const pairs: [string, string][] = [["PAYING", "PENDING_CONFIRM"], ["CARD_SAVED", "CARD_SAVED"], ["CARD_PROBLEM", "CARD_FIX_NEEDED"], ["HELD", "HELD"], ["CHARGING", "CAPTURING"],
  ["CHARGED", "CAPTURED"], ["RELEASING", "RELEASING"], ["RELEASED", "RELEASED"], ["REFUNDING", "REFUNDING"], ["REFUNDED", "REFUNDED"], ["FAILED", "FAILED"]];
for (const [staffStatus, state] of pairs) is(`  ${staffStatus} reads the same as state ${state} alone`, row({ state, staffStatus }), row({ state }));

console.log("\nwithout staffStatus, as before");
is("CAPTURED is Charged", row({}), ["Charged", "Charged", "ok", "T1"]);
is("REFUNDED is Refunded", row({ state: "REFUNDED" }).slice(0, 2), ["Refunded", "Refunded"]);
is("HELD is Not charged", row({ state: "HELD" }).slice(0, 2), ["Held", "Not charged"]);
is("a late leaver keeps the old line", row({ leftAt: "T2" })[3], "T1 · left T2, kept until the match is made or cancelled");
is("null and an unknown value fall back to state", [row({ staffStatus: null }), row({ staffStatus: "SOMETHING_NEW" })], [row({}), row({})]);

console.log(`\nhold-labels: ${pass} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
