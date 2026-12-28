// A cover photo's framing saves when the drag ends (src/lib/framingSaver.ts): one write at a time, a run of drags is
// one write, a drag made during a save is sent after it, and a failure is said on its own placement.
import { createFramingSaver, type FramingSent, type FramingStatus } from "../src/lib/framingSaver";
import type { CoverFraming } from "../src/lib/coverFraming";

let pass = 0, fail = 0;
const is = (what: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else fail++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : `: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function rig() {
  const sent: CoverFraming[] = [];
  const answers: ((r: FramingSent) => void)[] = [];
  const said: Record<string, FramingStatus | null> = {};
  let saved: CoverFraming = { row: { x: 50, y: 50 }, card: { x: 50, y: 50 }, fieldCard: { x: 50, y: 50 } };
  const s = createFramingSaver({ saved, delay: 20, onStatus: (k, v) => { said[k] = v; },
    send: (c) => { sent.push(c); return new Promise((r) => answers.push(r)); } });
  const land = async () => { saved = { ...saved, ...sent.at(-1) }; answers.shift()!({ ok: true, line: "LANDED", framing: saved }); await wait(0); };
  return { s, sent, said, answers, land };
}

async function main() {
  {
    const r = rig();
    for (const y of [40, 42, 44]) { r.s.hold(); r.s.release("row", { x: 50, y }); }
    is("nothing is sent the moment the drag ends", r.sent.length, 0);
    is("but it reads as saving", r.said.row, { state: "saving" });
    await wait(50);
    is("three quick drags are one write, the last position", r.sent, [{ row: { x: 50, y: 44 } }]);
    await r.land();
    is("saved is said once the read-back agrees", r.said.row, { state: "saved" });
    r.s.hold(); r.s.release("row", { x: 50, y: 44 }); await wait(50);
    is("dragged back to what is saved: no second write", r.sent.length, 1);
    is("and nothing left saying saving", r.said.row, null);
  }
  {
    const r = rig();
    r.s.release("row", { x: 50, y: 40 }); await wait(50);
    r.s.hold(); await wait(50);
    is("a long drag sends nothing while held", r.sent.length, 1);
    r.s.release("card", { x: 50, y: 30 }); r.s.release("row", { x: 50, y: 60 }); await wait(50);
    is("a drag during a save waits: one write at a time", r.sent.length, 1);
    await r.land();
    is("the placement moved again still reads as saving", r.said.row, { state: "saving" });
    await wait(50);
    is("then both waiting placements go, none dropped", r.sent[1], { card: { x: 50, y: 30 }, row: { x: 50, y: 60 } });
    await r.land();
    is("home card saved too", r.said.card, { state: "saved" });
  }
  {
    const r = rig();
    r.s.release("card", { x: 50, y: 30 }); await wait(50);
    r.answers.shift()!({ ok: false, line: "FAILED: nothing changed." }); await wait(50);
    is("a failure is said on its placement", r.said.card, { state: "error", text: "FAILED: nothing changed." });
    is("and never retried", r.sent.length, 1);
  }
  {
    const r = rig();
    r.s.release("row", { x: 50, y: 20 }); r.s.flush();
    is("closing the drawer sends the waiting drag at once", r.sent, [{ row: { x: 50, y: 20 } }]);
    const c = rig();
    c.s.release("row", { x: 50, y: 20 }); c.s.cancel(); await wait(50);
    is("a replaced photo cancels it", c.sent.length, 0);
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
void main();
