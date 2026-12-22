// How far behind the lens are the pictures? The Mac Vision tracker steers on the preview
// (RTSP → ffmpeg → MJPEG), which runs a good fraction of a second behind what the camera is
// doing, and it corrects for that delay (`videoLag` in lib/tracker.js) — but until now with a
// guessed 600 ms. This measures it the way Churchfront's LAGTEST does: pan briefly, watch the
// preview for the moment the picture actually starts moving, and time the gap. Three short
// there-and-back nudges, median of the three, and the camera is put back exactly where it was.
//
// Pictures are compared as 64×36 grey thumbnails made by one ffmpeg (JPEG decoding in plain
// Node would be its own project). A second of quiet frames first sets the noise floor, so
// sensor grain and JPEG shimmer don't read as motion.

import { spawn } from "node:child_process";

const W = 64, H = 36, BYTES = W * H;

/** Feeds JPEG frames to one ffmpeg and hands back 64×36 grey pictures, tagged in order. */
export class GrayPipe {
  constructor(ffmpeg) {
    this.tags = [];
    this.buf = Buffer.alloc(0);
    this.out = null; // (gray, tag) =>
    this.proc = spawn(ffmpeg, ["-hide_banner", "-loglevel", "error",
      // Small probe: ffmpeg's default waits for ~5 MB of input before saying anything, which on
      // a trickle of JPEGs is longer than the whole measurement — but it must still cover a
      // couple of whole frames (one 1280-wide JPEG runs ~50–100 KB; 32 KB decoded nothing).
      "-probesize", "262144", "-analyzeduration", "0",
      "-f", "mjpeg", "-i", "pipe:0",
      "-fps_mode", "passthrough", "-vf", `scale=${W}:${H}`, "-pix_fmt", "gray", "-f", "rawvideo", "pipe:1"],
      { stdio: ["pipe", "pipe", "pipe"] });
    this.err = "";
    this.proc.stderr.on("data", (d) => { this.err = (this.err + d).slice(-300); });
    this.proc.stdout.on("data", (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      while (this.buf.length >= BYTES) {
        const gray = this.buf.subarray(0, BYTES);
        this.buf = this.buf.subarray(BYTES);
        this.out?.(Buffer.from(gray), this.tags.shift());
      }
    });
    this.proc.on("error", () => {});
  }
  feed(jpeg, tag) {
    this.tags.push(tag);
    try { this.proc.stdin.write(jpeg); } catch {}
  }
  close() { try { this.proc.stdin.end(); } catch {} try { this.proc.kill(); } catch {} }
}

/** Mean absolute difference between two grey pictures, 0..255. */
const mad = (a, b) => {
  let s = 0;
  for (let i = 0; i < BYTES; i++) s += Math.abs(a[i] - b[i]);
  return s / BYTES;
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Measure command → first moving picture, in ms. Deps:
 *   frame()      -> latest JPEG Buffer (or whatever pipe decodes) or null
 *   drive(step)  -> pan at a signed speed step; 0 stops
 *   position()   -> Promise<{pan,tilt,zoom}|null>
 *   goTo(p)      -> absolute move back
 *   pipe         -> a GrayPipe, or anything with feed(frame, tag)/close() and an `out` callback
 *                   (tests pass a fake that "decodes" synthetic frames directly)
 * Returns { ms, tries } or throws a plain-words string.
 */
export async function measureVideoLag({ frame, drive, position, goTo, pipe }, opts = {}) {
  const tick = opts.tick ?? 25;
  const driveMs = opts.driveMs ?? 350;
  const step = opts.step ?? 8;
  const rounds = opts.rounds ?? 3;

  const pos0 = await position();
  if (!pos0) { pipe.close(); throw "the camera didn't answer a position inquiry"; }

  const diffs = []; // { t, d } — t is when the JPEG arrived
  let lastGray = null, fed = 0, decoded = 0;
  pipe.out = (gray, t) => {
    decoded++;
    if (lastGray) diffs.push({ t, d: mad(gray, lastGray) });
    lastGray = gray;
  };
  let lastFed = null;
  const feeder = setInterval(() => {
    const f = frame();
    if (f && f !== lastFed) { lastFed = f; fed++; pipe.feed(f, Date.now()); }
  }, tick);

  const done = () => { clearInterval(feeder); pipe.close(); };
  const quiet = async (ms, giveUp) => {
    // Wait until the picture has been still for `ms` (every diff in that window under the floor).
    const until = Date.now() + giveUp;
    for (;;) {
      await wait(120);
      const now = Date.now();
      const win = diffs.filter((x) => x.t > now - ms);
      if (win.length >= 3 && win.every((x) => x.d <= floor)) return true;
      if (now > until) return false;
    }
  };

  try {
    // Baseline: wait for enough decoded pictures to know the noise floor (the decoder spends
    // the first few frames probing, so a fixed wait isn't enough).
    const t0 = Date.now();
    while (diffs.length < 8 && Date.now() - t0 < 5000) await wait(120);
    if (diffs.length < 5) throw `not enough pictures are coming through to measure (${fed} in, ${decoded} decoded${pipe.err ? `; decoder said: ${pipe.err.trim().split("\n").pop()}` : ""})`;
    await wait(400); // and a touch more quiet after the probe burst
    // A nearly black or featureless picture can't show motion (Dec 21: a dark sanctuary at
    // night measured as "never moved"). Check there's something to see before panning.
    if (lastGray) {
      const mean = lastGray.reduce((a, b) => a + b, 0) / BYTES;
      const sd = Math.sqrt(lastGray.reduce((a, b) => a + (b - mean) ** 2, 0) / BYTES);
      if (sd < 6) throw "the picture is too dark or flat to measure — turn the stage lights on and try again";
    }
    var floor = Math.max(1, Math.max(...diffs.map((x) => x.d)) * 1.6);

    const tries = [];
    let dir = 1;
    for (let r = 0; r < rounds; r++) {
      const t0 = Date.now();
      drive(dir * step);
      let sawAt = null, stopped = false;
      while (Date.now() - t0 < 2500) {
        await wait(30);
        const hit = diffs.find((x) => x.t > t0 && x.d > floor);
        if (hit) { sawAt = hit.t; break; }
        if (!stopped && Date.now() - t0 >= driveMs) { stopped = true; drive(0); }
      }
      drive(0); await wait(60); drive(0); // a refused stop must never leave it panning
      if (sawAt) tries.push(sawAt - t0);
      goTo(pos0); // back to the exact starting spot
      if (!(await quiet(700, 6000))) break; // picture never settled; stop early with what we have
      dir = -dir;
    }
    if (!tries.length) throw "the picture never moved — check that there's light on the stage and that this preview really is this camera";
    tries.sort((a, b) => a - b);
    const ms = tries[Math.floor(tries.length / 2)];
    return { ms: Math.round(ms / 10) * 10, tries };
  } finally {
    done();
    try { drive(0); goTo(pos0); } catch {}
  }
}
