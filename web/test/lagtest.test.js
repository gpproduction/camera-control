import test from "node:test";
import assert from "node:assert";
import { measureVideoLag } from "../lib/lagtest.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// A pretend pipeline: frames are 64×36 grey pictures already, and the "video" shows the
// camera's motion only LAG ms after it happened — like the real RTSP → ffmpeg → MJPEG path.
function fakeWorld(LAG) {
  const BYTES = 64 * 36;
  const w = { pan: 0, vel: 0, t: Date.now(), hist: [] }; // hist: {t, pan}
  const tickTo = (now) => { w.pan += w.vel * (now - w.t) / 1000; w.t = now; w.hist.push({ t: now, pan: w.pan }); };
  const panAt = (t) => { let p = w.hist[0]?.pan ?? 0; for (const h of w.hist) { if (h.t <= t) p = h.pan; else break; } return p; };
  return {
    world: w,
    frame: () => { // a new Buffer each call, picturing the pan as of LAG ms ago
      tickTo(Date.now());
      const shown = Math.round(panAt(Date.now() - LAG));
      const buf = Buffer.alloc(BYTES, 0); // a fresh frame every call, as the real MJPEG stream delivers
      for (let y = 0; y < 36; y++) buf[y * 64 + ((shown % 60) + 60) % 60] = 255; // a bright stripe that moves with the pan
      return buf;
    },
    drive: (step) => { tickTo(Date.now()); w.vel = step * 30; },
    position: async () => ({ pan: Math.round(w.pan), tilt: 0, zoom: 5000 }),
    goTo: (p) => { tickTo(Date.now()); w.vel = 0; w.pan = p.pan; },
    pipe: { out: null, feed(buf, tag) { setImmediate(() => this.out?.(buf, tag)); }, close() {} },
  };
}

test("measures how far the pictures run behind the lens", { timeout: 30000 }, async () => {
  const f = fakeWorld(400);
  const r = await measureVideoLag(f, { rounds: 3 });
  assert.ok(Math.abs(r.ms - 400) < 120, `measured ${r.ms} ms for a 400 ms pipeline (tries ${r.tries})`);
  assert.ok(r.tries.length >= 2, `got ${r.tries.length} tries`);
  assert.equal(f.world.vel, 0, "camera left at rest");
});

test("says so when the picture never moves", { timeout: 20000 }, async () => {
  const f = fakeWorld(400);
  f.drive = () => {}; // commands go nowhere
  await assert.rejects(() => measureVideoLag(f, { rounds: 2 }), /never moved/);
});
