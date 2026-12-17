// Live video for the page: ffmpeg reads the camera's own H.264 stream (RTSP) and turns it
// into a stream of JPEG frames (MJPEG), which every browser shows in a plain <img>.
// One ffmpeg per camera, started when the first page is watching and stopped 10 s after
// the last one leaves. No password is involved: the camera's RTSP stream has no login.
//
// Needs ffmpeg on the production Mac (`brew install ffmpeg`). Without it, the page falls
// back to still pictures.

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";

const BOUNDARY = "frame";

export function findFfmpeg() {
  const candidates = [process.env.FFMPEG, "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].filter(Boolean);
  for (const c of candidates) { try { fs.accessSync(c, fs.constants.X_OK); return c; } catch {} }
  try { return execFileSync("/bin/sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).trim() || null; } catch { return null; }
}

const SAFE_HOST = /^[A-Za-z0-9.\-:]+$/;

export class VideoFeed {
  constructor({ ffmpeg, host, port = 554, path = "/1", width = 1280, fps = 25, note = () => {} }) {
    if (!SAFE_HOST.test(host)) throw new Error(`Camera address "${host}" isn't valid for video.`);
    if (!/^\/[A-Za-z0-9_\-/.]*$/.test(path)) throw new Error(`Stream path "${path}" isn't valid.`);
    this.ffmpeg = ffmpeg;
    this.url = `rtsp://${host}:${Number(port) || 554}${path}`;
    this.width = width;
    this.fps = fps;
    this.note = note;
    this.clients = new Set(); // { res, busy }
    this.proc = null;
    this.buf = Buffer.alloc(0);
    this.latest = null;
    this.latestAt = 0;
    this.stopTimer = null;
    this.restartTimer = null;
    this.frames = 0;
    // ffmpeg can hang without exiting when the camera goes away under it (e.g. it slept or
    // restarted on wake, Dec 5): no frames for 8 s while someone watches → restart it.
    this.watchdog = setInterval(() => {
      if (!this.proc || !this.clients.size || this.closed) return;
      const since = Date.now() - Math.max(this.latestAt, this.startedAt || 0);
      if (since > 8000) { this.lost("no pictures for 8 s"); this.restart(); }
    }, 2000);
    this.watchdog.unref?.();
  }

  restart() {
    const p = this.proc;
    this.proc = null;
    if (p) { p.kill("SIGKILL"); }
    clearTimeout(this.restartTimer);
    this.start();
  }

  get running() { return !!this.proc; }

  start() {
    if (this.proc || this.closed) return;
    const args = ["-hide_banner", "-loglevel", "error",
      "-rtsp_transport", "tcp", "-fflags", "nobuffer", "-flags", "low_delay", "-probesize", "200000", "-analyzeduration", "0",
      "-i", this.url, "-an",
      "-vf", `fps=${this.fps},scale=${this.width}:-2`, "-q:v", "5", "-f", "mjpeg", "pipe:1"];
    const p = spawn(this.ffmpeg, args, { stdio: ["ignore", "pipe", "pipe"] });
    this.proc = p;
    this.startedAt = Date.now();
    this.buf = Buffer.alloc(0);
    let err = "";
    p.stderr.on("data", (d) => { err = (err + d).slice(-500); });
    p.stdout.on("data", (d) => this.received(d));
    p.on("error", (e) => this.note(`video: couldn't start ffmpeg (${e.message})`));
    p.on("exit", (code) => {
      if (this.proc !== p) return;
      this.proc = null;
      if (this.clients.size && !this.closed) {
        this.lost(`ffmpeg stopped (${code}${err ? `: ${err.trim()}` : ""})`);
        this.restartTimer = setTimeout(() => this.start(), 3000);
      }
    });
  }

  // Noted once when the pictures stop and once when they're back, not at every retry (Dec 8: a
  // sleeping camera filled the output file with "ffmpeg stopped" every 3 s, ~140 MB).
  lost(why) {
    if (this.flowing) this.note(`video: lost the pictures (${why}); retrying`, { drop: true });
    this.flowing = false;
    if (!this.lostAt) this.lostAt = Date.now();
  }

  stop() {
    this.flowing = false; this.lostAt = 0;
    clearTimeout(this.restartTimer);
    const p = this.proc;
    this.proc = null;
    if (p) p.kill("SIGTERM");
  }

  close() { clearInterval(this.watchdog); this.closed = true; clearTimeout(this.stopTimer); this.stop(); for (const c of this.clients) c.res.end(); this.clients.clear(); }

  // JPEG frames run from FF D8 to FF D9; inside a frame FF is always followed by a non-zero
  // marker or stuffed 00, so the first FF D9 after a start ends that frame.
  received(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      const s = this.buf.indexOf(Buffer.from([0xff, 0xd8]));
      if (s < 0) { this.buf = Buffer.alloc(0); return; }
      const e = this.buf.indexOf(Buffer.from([0xff, 0xd9]), s + 2);
      if (e < 0) { if (s > 0) this.buf = this.buf.subarray(s); if (this.buf.length > 4e6) this.buf = Buffer.alloc(0); return; }
      const frame = this.buf.subarray(s, e + 2);
      this.buf = this.buf.subarray(e + 2);
      this.publish(Buffer.from(frame));
    }
  }

  publish(frame) {
    if (!this.flowing) {
      if (this.lostAt) this.note(`video: pictures back after ${Math.round((Date.now() - this.lostAt) / 1000)} s`, { drop: true });
      this.flowing = true; this.lostAt = 0;
    }
    this.latest = frame;
    this.latestAt = Date.now();
    this.frames++;
    const head = Buffer.from(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`);
    for (const c of this.clients) {
      if (c.busy) continue; // a slow viewer skips frames instead of falling behind
      c.res.write(head);
      const ok = c.res.write(Buffer.concat([frame, Buffer.from("\r\n")]));
      if (!ok) { c.busy = true; c.res.once("drain", () => { c.busy = false; }); }
    }
  }

  /** Streams live video to one HTTP response until the viewer leaves. */
  serve(req, res) {
    res.writeHead(200, {
      "Content-Type": `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
      "Cache-Control": "no-store, no-cache, must-revalidate", Pragma: "no-cache", Connection: "close",
    });
    const c = { res, busy: false };
    this.clients.add(c);
    clearTimeout(this.stopTimer);
    this.start();
    if (this.latest && Date.now() - this.latestAt < 2000) this.publish(this.latest);
    const leave = () => {
      if (!this.clients.delete(c)) return;
      if (!this.clients.size) this.stopTimer = setTimeout(() => { if (!this.clients.size) this.stop(); }, 10000);
    };
    req.on("close", leave);
    res.on("error", leave);
  }
}

/** One full-size frame from the camera's main stream (1080p on the Move 4K) as a JPEG, for
 *  Stage Scan: far-away people need every pixel. Takes about a second. */
export function fullFrame(ffmpeg, url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-rtsp_transport", "tcp", "-i", url,
      "-frames:v", "1", "-q:v", "2", "-f", "image2", "-c:v", "mjpeg", "pipe:1"], { stdio: ["ignore", "pipe", "pipe"] });
    const out = []; let err = "";
    const timer = setTimeout(() => { p.kill("SIGKILL"); reject(new Error("the camera's stream didn't answer")); }, timeoutMs);
    p.stdout.on("data", (d) => out.push(d));
    p.stderr.on("data", (d) => { err += d; });
    p.on("error", (e) => { clearTimeout(timer); reject(e); });
    p.on("close", (code) => { clearTimeout(timer); const b = Buffer.concat(out); if (b.length > 1000) resolve(b); else reject(new Error(err.trim().split("\n").pop() || `ffmpeg stopped (${code})`)); });
  });
}
