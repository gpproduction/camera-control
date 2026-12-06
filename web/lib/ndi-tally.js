// Red/green tally over NDI. Runs native/ndi-tally (see ndi-tally.c), building it the first
// time with Apple's compiler (installed with Homebrew or Xcode's command line tools).
// Needs NDI Tools on the Mac. Without either, tally is simply unavailable.

import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export class NdiTally {
  constructor(dir, note = () => {}) {
    this.src = path.join(dir, "ndi-tally.c");
    this.bin = path.join(dir, "build", "ndi-tally");
    this.note = note;
    this.proc = null;
    this.state = "starting";
    this.sources = new Map(); // camera address -> NDI name
    this.last = new Map();    // camera address -> "program preview"
    this.closed = false;
  }

  async build() {
    let fresh = false;
    try { fresh = fs.statSync(this.bin).mtimeMs >= fs.statSync(this.src).mtimeMs; } catch {}
    if (fresh) return true;
    if (process.platform !== "darwin") { this.state = "only on a Mac"; return false; }
    fs.mkdirSync(path.dirname(this.bin), { recursive: true });
    return new Promise((resolve) => {
      execFile("/usr/bin/cc", ["-O2", "-o", this.bin, this.src], { timeout: 60000 }, (err, _out, stderr) => {
        if (err) { this.state = `couldn't build (${(stderr || err.message).trim().split("\n")[0]})`; this.note(`NDI tally: ${this.state}`); resolve(false); }
        else resolve(true);
      });
    });
  }

  async start() {
    if (this.closed || this.proc) return;
    if (!(await this.build())) return;
    const p = spawn(this.bin, [], { stdio: ["pipe", "pipe", "ignore"] });
    this.proc = p;
    let buf = "";
    p.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) { this.line(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
    });
    p.on("error", (e) => { this.state = `couldn't start (${e.message})`; });
    p.on("exit", (code) => {
      if (this.proc !== p) return;
      this.proc = null;
      if (code === 2) return; // no NDI runtime: don't keep retrying
      if (!this.closed) setTimeout(() => this.start().then(() => this.resend()), 5000);
    });
  }

  line(l) {
    const [word, host, ...rest] = l.split(" ");
    if (word === "ready") { this.state = "ready"; this.note(`NDI tally: ready (${[host, ...rest].join(" ")})`); }
    else if (word === "ok") { this.sources.set(host, rest.join(" ")); this.note(`NDI tally: connected to ${rest.join(" ")}`); this.resendOne(host); this.onSource?.(host); }
    else if (word === "error") { this.state = [host, ...rest].join(" "); this.note(`NDI tally: ${this.state}`); }
  }

  /** Program (red) / preview (green) for the camera at this address. */
  set(host, program, preview) {
    const v = `${program ? 1 : 0} ${preview && !program ? 1 : 0}`;
    this.last.set(host, v);
    if (this.proc?.stdin.writable) this.proc.stdin.write(`${host} ${v}\n`);
  }
  resendOne(host) { const v = this.last.get(host); if (v && this.proc?.stdin.writable) this.proc.stdin.write(`${host} ${v}\n`); }
  resend() { for (const h of this.last.keys()) this.resendOne(h); }

  close() {
    this.closed = true;
    // Clear every light; closing stdin makes the helper clear them too.
    for (const h of this.last.keys()) this.set(h, false, false);
    this.proc?.stdin.end();
  }
}
