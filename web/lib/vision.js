// Person detection on the Mac with Apple's Vision framework (Dec 20, user: "switched back to
// Apple's tracking like Churchfront's app"). Runs native/person-detect (see person-detect.m),
// building it the first time with Apple's compiler, like ndi-tally. One detection at a time:
// callers hand in the newest frame when asked, so a slow Mac simply looks less often instead
// of falling behind. CAMERA_CONTROL_VISION_HELPER points tests at a stand-in helper.

import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export class Vision {
  constructor(dir, note = () => {}) {
    this.src = path.join(dir, "person-detect.m");
    this.bin = process.env.CAMERA_CONTROL_VISION_HELPER || path.join(dir, "build", "person-detect");
    this.note = note;
    this.proc = null;
    this.state = "not started";
    this.ready = false;
    this.waiting = null; // { resolve, timer } for the one detection in flight
    this.closed = false;
    this.ms = null; // the helper's last reported inference time
  }

  async build() {
    if (process.env.CAMERA_CONTROL_VISION_HELPER) return true;
    let fresh = false;
    try { fresh = fs.statSync(this.bin).mtimeMs >= fs.statSync(this.src).mtimeMs; } catch {}
    if (fresh) return true;
    if (process.platform !== "darwin") { this.state = "only on a Mac"; return false; }
    fs.mkdirSync(path.dirname(this.bin), { recursive: true });
    return new Promise((resolve) => {
      execFile("/usr/bin/cc", ["-O2", "-fobjc-arc", "-framework", "Foundation", "-framework", "Vision", "-o", this.bin, this.src],
        { timeout: 120000 }, (err, _out, stderr) => {
          if (err) { this.state = `couldn't build (${(stderr || err.message).trim().split("\n")[0]})`; this.note(`Mac Vision: ${this.state}`); resolve(false); }
          else { this.note("Mac Vision: person detector built"); resolve(true); }
        });
    });
  }

  async start() {
    if (this.closed || this.proc) return this.ready;
    if (!(await this.build())) return false;
    const cmd = this.bin.endsWith(".js") || this.bin.endsWith(".mjs") ? [process.execPath, [this.bin]] : [this.bin, []];
    const p = spawn(cmd[0], cmd[1], { stdio: ["pipe", "pipe", "ignore"] });
    this.proc = p;
    this.state = "starting";
    let buf = "";
    p.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) { this.line(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
    });
    p.on("error", (e) => { this.state = `couldn't start (${e.message})`; this.settle(null); });
    p.on("exit", () => {
      if (this.proc !== p) return;
      this.proc = null;
      this.ready = false;
      if (this.state === "starting" || this.state === "ready") this.state = "stopped";
      this.settle(null);
      if (!this.closed) setTimeout(() => this.start(), 5000).unref?.();
    });
    // Wait briefly for "ready" so the first caller knows whether Vision is usable.
    await new Promise((r) => { const t = setInterval(() => { if (this.ready || this.proc !== p) { clearInterval(t); r(); } }, 50); setTimeout(() => { clearInterval(t); r(); }, 4000); });
    return this.ready;
  }

  line(l) {
    if (l === "ready") { this.ready = true; if (this.state !== "ready") { this.state = "ready"; this.note("Mac Vision: ready"); } return; }
    let msg = null;
    try { msg = JSON.parse(l); } catch { return; }
    if (typeof msg.ms === "number") this.ms = msg.ms;
    this.settle(msg);
  }

  settle(msg) {
    const w = this.waiting;
    if (!w) return;
    this.waiting = null;
    clearTimeout(w.timer);
    w.resolve(msg);
  }

  /** People in this JPEG: { boxes: [{x,y,w,h,c}], ms } or null. One at a time; busy = null. */
  async detect(jpeg) {
    if (!jpeg || this.waiting) return null;
    if (!this.ready && !(await this.start())) return null;
    if (!this.proc?.stdin.writable) return null;
    const head = Buffer.alloc(4);
    head.writeUInt32BE(jpeg.length);
    return new Promise((resolve) => {
      this.waiting = { resolve, timer: setTimeout(() => { this.note("Mac Vision: no answer in 6 s; restarting it"); const p = this.proc; this.proc = null; this.ready = false; this.settle(null); p?.kill(); if (!this.closed) this.start(); }, 6000) };
      this.waiting.timer.unref?.();
      this.proc.stdin.write(Buffer.concat([head, jpeg]));
    });
  }

  close() {
    this.closed = true;
    this.settle(null);
    this.proc?.stdin.end();
    this.proc?.kill();
  }
}
