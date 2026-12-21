// Mac Vision tracking (Dec 20): still inside the zone, operator-style follow outside it,
// freeze when the person vanishes. A little closed-loop world: the person walks in picture
// fractions, the camera pans at the speed steps the tracker drives.
import test from "node:test";
import assert from "node:assert/strict";
import { HoldTracker, STEP_CPS } from "../lib/tracker.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function world() {
  const w = { person: 0.55, cam: 0, vel: 0, t: Date.now(), gone: false, steps: [0], cpp: 900 };
  w.tickTo = (now) => { w.cam += w.vel * (now - w.t) / 1000; w.t = now; };
  w.cx = () => 0.5 + (w.person - 0.5 - w.cam);
  return w;
}

test("mac tracking: holds inside the zone, follows a walker one step at a time, freezes when lost", { timeout: 30000 }, async () => {
  const w = world();
  const tr = new HoldTracker({
    frame: () => (w.gone === "dark" ? null : Buffer.from("jpeg")),
    detect: async () => { w.tickTo(Date.now()); return { boxes: w.gone ? [] : [{ x: w.cx() - 0.05, y: 0.2, w: 0.1, h: 0.5, c: 0.9 }] }; },
    drive: (step) => { w.tickTo(Date.now()); w.vel = step === 0 ? 0 : Math.sign(step) * STEP_CPS[Math.abs(step)] / w.cpp; w.steps.push(step); },
    zone: () => ({ center: 0.5, width: 0.4 }),
    countsPerPicture: () => w.cpp,
    zoom: async () => 0,
    note: () => {},
  }, { tick: 40, ramp: 80, lossFreeze: 400, lossLost: 1200, videoLag: 0 }); // this world serves frames instantly

  tr.start();
  await wait(1200); // standing still, inside the zone
  assert.deepEqual(w.steps, [0], "never moved while they stood inside the zone");
  assert.equal(tr.state, "holding");

  // They walk right, out of the zone; the camera follows and brings them back inside.
  const t0 = Date.now(), walker = setInterval(() => { w.tickTo(Date.now()); w.person = 0.55 + 0.08 * (Date.now() - t0) / 1000; }, 25);
  await wait(4000);
  // Dec 20 (user): while they KEEP walking, the camera keeps following — it must not stop when it
  // catches up and wait for them to leave the zone again.
  const caughtUp = w.steps.length;
  await wait(2500);
  assert.ok(!w.steps.slice(caughtUp).includes(0), `kept moving with the walker (${w.steps.slice(caughtUp)})`);
  assert.equal(tr.state, "following");
  clearInterval(walker);
  assert.ok(w.steps.some((s) => s > 0), "followed them to the right");
  assert.ok(Math.max(...w.steps.map(Math.abs)) <= 6, "never past step 6");
  for (let i = 1; i < w.steps.length; i++) assert.ok(Math.abs(w.steps[i] - w.steps[i - 1]) <= 1, `one step at a time (${w.steps})`);
  await wait(5000); // they stand still: trail off, settle, hold
  assert.equal(tr.step, 0, `came to rest (${w.steps})`);
  assert.ok(Math.abs(w.cx() - 0.5) <= 0.2, `they ended up inside the zone (cx ${w.cx().toFixed(2)})`);
  assert.ok(["holding", "settling"].includes(tr.state), tr.state);

  // They vanish: freeze where it is, say lost, never search.
  const camBefore = w.cam, stepsBefore = w.steps.length;
  w.gone = true;
  await wait(1800);
  assert.equal(tr.step, 0);
  assert.ok(Math.abs(w.cam - camBefore) < 0.02, "froze instead of searching");
  assert.equal(tr.state, "lost");
  w.gone = false; // back on stage, still inside the zone where we froze
  await wait(600);
  assert.ok(tr.state !== "lost", "found them again");
  assert.ok(w.steps.length - stepsBefore <= 2, "finding them again didn't cause a lurch");
  tr.stop();
  assert.equal(tr.state, "off");
});

// Dec 20 ~7:28 pm (user's recording, "Not good"): the real pictures run ~0.5 s behind the lens,
// and steering on them raw made the camera swing past the person and hunt side to side. With the
// pan-history correction the tracker must bring a STANDING person into the zone in one clean
// move: no reversal, and at rest once they're inside.
test("mac tracking: delayed pictures don't make it overshoot or hunt", { timeout: 30000 }, async () => {
  const LAG = 500, cpp = 900;
  const w = { person: 0.95, cam: 0, vel: 0, t: Date.now(), steps: [0], hist: [] };
  const tickTo = (now) => { w.cam += w.vel * (now - w.t) / 1000; w.t = now; };
  const cxNow = () => 0.5 + (w.person - 0.5 - w.cam);
  const sample = (now) => { w.hist.push({ t: now, cx: cxNow() }); while (w.hist[0].t < now - 2000) w.hist.shift(); };
  const cxLagged = (now) => { let v = w.hist[0]?.cx ?? cxNow(); for (const h of w.hist) { if (h.t <= now - LAG) v = h.cx; else break; } return v; };
  const tr = new HoldTracker({
    frame: () => Buffer.from("jpeg"),
    detect: async () => { const now = Date.now(); tickTo(now); sample(now); const cx = cxLagged(now); return { boxes: [{ x: cx - 0.05, y: 0.2, w: 0.1, h: 0.5, c: 0.9 }] }; },
    drive: (step) => { const now = Date.now(); tickTo(now); sample(now); w.vel = step === 0 ? 0 : Math.sign(step) * STEP_CPS[Math.abs(step)] / cpp; w.steps.push(step); },
    zone: () => ({ center: 0.5, width: 0.3 }),
    countsPerPicture: () => cpp,
    zoom: async () => 0,
    note: () => {},
  }, { tick: 40, ramp: 80, lossFreeze: 400, lossLost: 1200, videoLag: LAG });
  tr.start();
  await wait(9000);
  tickTo(Date.now());
  assert.ok(!w.steps.some((s) => s < 0), `never reversed past them (${w.steps})`);
  // One clean move: ramp up, brake, done — no stop-and-trim afterward (Dec 20 ~7:56 pm).
  let episodes = 0;
  for (let i = 1; i < w.steps.length; i++) if (w.steps[i - 1] === 0 && w.steps[i] !== 0) episodes++;
  assert.equal(episodes, 1, `one move, not stop-and-readjust (${w.steps})`);
  assert.equal(tr.step, 0, `at rest once they're inside (${w.steps})`);
  assert.ok(Math.abs(cxNow() - 0.5) <= 0.15 + 0.03, `brought them into the zone (cx ${cxNow().toFixed(2)})`);
  const recent = w.steps.slice(-1);
  assert.equal(recent[0], 0, "resting at the end");
  tr.stop();
});
