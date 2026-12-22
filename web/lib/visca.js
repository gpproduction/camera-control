// VISCA over TCP (PTZOptics port 5678). One connection per camera that redials on its
// own, so a camera reboot or unplugged cable never leaves the app needing a restart.

import net from "node:net";
import { EventEmitter } from "node:events";

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export class Visca extends EventEmitter {
  constructor({ host, port = 5678, name = host }) {
    super();
    this.host = host;
    this.port = port;
    this.name = name;
    this.online = false;
    this.sock = null;
    this.rx = Buffer.alloc(0);
    this.pending = []; // inquiries waiting for an answer, oldest first: { kind, len, resolve, timer }
    this.closed = false;
    this.lastHeard = 0;
    this.connect();
    // A camera that loses power never closes the stream; ask it something now and then.
    this.ping = setInterval(() => {
      if (this.online && Date.now() - this.lastHeard > 5000) this.position().catch(() => {});
      if (this.online && Date.now() - this.lastHeard > 12000) this.drop("no answer");
    }, 3000);
  }

  connect() {
    if (this.closed) return;
    const s = net.createConnection({ host: this.host, port: this.port });
    this.sock = s;
    s.setNoDelay(true);
    s.setKeepAlive(true, 5000);
    s.setTimeout(5000, () => { if (!this.online) this.drop("timeout"); });
    s.on("connect", () => {
      s.setTimeout(0);
      this.online = true;
      this.lastHeard = Date.now();
      this.emit("state", true);
    });
    s.on("data", (d) => this.received(d));
    s.on("error", (e) => this.drop(e.code || e.message));
    s.on("close", () => this.drop("closed"));
  }

  drop(why) {
    const s = this.sock;
    if (!s) return;
    this.sock = null;
    s.removeAllListeners();
    s.on("error", () => {});
    s.destroy();
    for (const p of this.pending) { clearTimeout(p.timer); p.resolve(null); }
    this.pending = [];
    this.rx = Buffer.alloc(0);
    if (this.online) { this.online = false; this.emit("state", false, why); }
    if (!this.closed) setTimeout(() => this.connect(), 3000);
  }

  close() { this.closed = true; clearInterval(this.ping); this.drop("closed by app"); }

  send(bytes) {
    if (!this.sock || !this.online) return false;
    this.sock.write(Buffer.from(bytes));
    return true;
  }

  // Replies end in FF. "y0 50 …" answers the oldest inquiry of that length; "y0 60 …" refuses one.
  received(data) {
    this.lastHeard = Date.now();
    this.rx = Buffer.concat([this.rx, data]);
    let end;
    while ((end = this.rx.indexOf(0xff)) >= 0) {
      const m = this.rx.subarray(0, end + 1);
      this.rx = this.rx.subarray(end + 1);
      if (m.length < 3 || (m[1] !== 0x50 && m[1] !== 0x60) || !this.pending.length) continue;
      if (m[1] === 0x60) { const p = this.pending.shift(); clearTimeout(p.timer); p.resolve(null); continue; }
      const i = this.pending.findIndex((p) => p.len === m.length);
      if (i < 0) continue;
      const [p] = this.pending.splice(i, 1);
      clearTimeout(p.timer);
      p.resolve(Buffer.from(m));
    }
  }

  inquire(bytes, len) {
    return new Promise((resolve) => {
      if (!this.send(bytes)) return resolve(null);
      const p = { len, resolve, timer: null };
      p.timer = setTimeout(() => {
        const i = this.pending.indexOf(p);
        if (i >= 0) this.pending.splice(i, 1);
        resolve(null);
      }, 800);
      this.pending.push(p);
    });
  }

  static word(m, at) {
    const v = [0, 1, 2, 3].reduce((a, k) => (a << 4) | (m[at + k] & 0x0f), 0);
    return v >= 0x8000 ? v - 0x10000 : v;
  }
  static nibbles(v) { v &= 0xffff; return [12, 8, 4, 0].map((s) => (v >> s) & 0x0f); }

  /** Where the camera points, in its own counts: { pan, tilt, zoom } or null. */
  async position() {
    const [pt, z] = await Promise.all([
      this.inquire([0x81, 0x09, 0x06, 0x12, 0xff], 11),
      this.inquire([0x81, 0x09, 0x04, 0x47, 0xff], 7),
    ]);
    if (!pt || !z) return null;
    return { pan: Visca.word(pt, 2), tilt: Visca.word(pt, 6), zoom: Visca.word(z, 2) & 0xffff };
  }

  /** Drive pan and tilt, each -1 (left / down) to 1 (right / up); 0 stops that axis. */
  drive(pan, tilt) {
    const ps = pan === 0 ? 1 : clamp(Math.round(Math.abs(pan) * 0x18), 1, 0x18);
    const ts = tilt === 0 ? 1 : clamp(Math.round(Math.abs(tilt) * 0x14), 1, 0x14);
    const p = pan === 0 ? 0x03 : pan < 0 ? 0x01 : 0x02;
    const t = tilt === 0 ? 0x03 : tilt > 0 ? 0x01 : 0x02;
    return this.send([0x81, 0x01, 0x06, 0x01, ps, ts, p, t, 0xff]);
  }
  stop() { return this.drive(0, 0); }
  /** Drive at the camera's own speed steps: pan -24..24 (right positive), tilt -20..20 (up
   *  positive); 0 stops that axis. For Moving shots, which pick the step themselves. */
  driveSteps(pan, tilt) {
    const p = pan === 0 ? 0x03 : pan < 0 ? 0x01 : 0x02, t = tilt === 0 ? 0x03 : tilt > 0 ? 0x01 : 0x02;
    return this.send([0x81, 0x01, 0x06, 0x01, clamp(Math.abs(pan) || 1, 1, 0x18), clamp(Math.abs(tilt) || 1, 1, 0x14), p, t, 0xff]);
  }
  /** Focus motor position (counts), or null. */
  async focusPos() { const r = await this.inquire([0x81, 0x09, 0x04, 0x48, 0xff], 7); return r ? Visca.word(r, 2) & 0xffff : null; }
  /** Focus mode: 2 auto, 3 manual (this camera also answers 4 after a one-push focus). */
  async focusMode() { const r = await this.inquire([0x81, 0x09, 0x04, 0x38, 0xff], 4); return r ? r[2] : null; }
  setFocusMode(m) { return this.send([0x81, 0x01, 0x04, 0x38, m === 3 ? 0x03 : 0x02, 0xff]); }
  /** Focus straight to a position (manual focus only). */
  focusTo(x) { return this.send([0x81, 0x01, 0x04, 0x48, ...Visca.nibbles(Math.max(0, Math.min(0xffff, Math.round(x)))), 0xff]); }
  /** Zoom straight to a position (the camera's own speed). */
  zoomTo(z) { return this.send([0x81, 0x01, 0x04, 0x47, ...Visca.nibbles(Math.max(0, Math.min(0x7fff, Math.round(z)))), 0xff]); }
  /** Zoom at speed step 0..7, dir 1 in / -1 out / 0 stop. */
  zoomStep(dir, s) {
    if (!dir) return this.send([0x81, 0x01, 0x04, 0x07, 0x00, 0xff]);
    return this.send([0x81, 0x01, 0x04, 0x07, (dir > 0 ? 0x20 : 0x30) | clamp(s, 0, 7), 0xff]);
  }

  /** Zoom -1 (wide) to 1 (tight); 0 stops. */
  zoom(v) {
    if (v === 0) return this.send([0x81, 0x01, 0x04, 0x07, 0x00, 0xff]);
    // 8 speeds: up to 1/8 → 0 (the slowest, which rounding never reached before Dec 8), … 1 → 7.
    const s = clamp(Math.ceil(Math.abs(v) * 8) - 1, 0, 7);
    return this.send([0x81, 0x01, 0x04, 0x07, (v > 0 ? 0x20 : 0x30) | s, 0xff]);
  }

  /** Straight to a position in the camera's own counts. */
  goTo({ pan, tilt, zoom }, speed = { pan: 0x14, tilt: 0x12 }) {
    this.send([0x81, 0x01, 0x06, 0x02, speed.pan, speed.tilt, ...Visca.nibbles(pan), ...Visca.nibbles(tilt), 0xff]);
    if (zoom != null) this.send([0x81, 0x01, 0x04, 0x47, ...Visca.nibbles(Math.max(0, zoom)), 0xff]);
  }

  home() { return this.send([0x81, 0x01, 0x06, 0x04, 0xff]); }
  recall(n) { return this.send([0x81, 0x01, 0x04, 0x3f, 0x02, clamp(n, 0, 254), 0xff]); }
  store(n) { return this.send([0x81, 0x01, 0x04, 0x3f, 0x01, clamp(n, 0, 254), 0xff]); }
  /** The camera's tally light (PTZOptics CAM_TallyLight: 02 always on, 03 normal/off). */
  tally(on) { return this.send([0x81, 0x0a, 0x02, 0x02, on ? 0x02 : 0x03, 0xff]); }

  /** Closes the camera's on-screen menu (so it never shows on the program output). */
  // ---------- picture settings (for Match Color) ----------
  // PTZOptics VISCA list; all read back from the Move 4K on Dec 4. Values are the camera's own
  // steps: kelvin 0..55 = 2500..8000 K in 100 K steps, tunings 0..20 = -10..+10, saturation
  // 0..14 = 60..200 %, hue 0..14 = -14..+14°, brightness 0..14.
  static WB = { auto: 0x00, indoor: 0x01, outdoor: 0x02, onepush: 0x03, manual: 0x05, var: 0x20 };

  async color() {
    const one = async (b) => { const m = await this.inquire([0x81, 0x09, 0x04, b, 0xff], 4); return m ? m[2] : null; };
    const word = async (b) => { const m = await this.inquire([0x81, 0x09, 0x04, b, 0xff], 7); return m ? ((m[4] & 0x0f) << 4) | (m[5] & 0x0f) : null; };
    const wb = await one(0x35);
    const k = await one(0x20);
    const c = {
      wb: Object.keys(Visca.WB).find((n) => Visca.WB[n] === wb) ?? null,
      kelvin: k == null ? null : 2500 + k * 100,
      rTune: (await word(0x12)) ?? null, bTune: (await word(0x13)) ?? null,
      saturation: await word(0x49), hue: await word(0x4f), brightness: await word(0xa1),
    };
    if (c.rTune != null) c.rTune -= 10;
    if (c.bTune != null) c.bTune -= 10;
    return c;
  }

  /** Any of { wb, kelvin, rTune, bTune, saturation, hue, brightness }. */
  setColor(c) {
    const lim = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(Number(v))));
    if (c.wb != null && c.wb in Visca.WB) this.send([0x81, 0x01, 0x04, 0x35, Visca.WB[c.wb], 0xff]);
    if (c.kelvin != null) { const k = lim((c.kelvin - 2500) / 100, 0, 55); this.send([0x81, 0x01, 0x04, 0x20, k >> 4, k & 0x0f, 0xff]); }
    if (c.rTune != null) this.send([0x81, 0x0a, 0x01, 0x12, lim(c.rTune, -10, 10) + 10, 0xff]);
    if (c.bTune != null) this.send([0x81, 0x0a, 0x01, 0x13, lim(c.bTune, -10, 10) + 10, 0xff]);
    if (c.saturation != null) this.send([0x81, 0x01, 0x04, 0x49, 0, 0, 0, lim(c.saturation, 0, 14), 0xff]);
    if (c.hue != null) this.send([0x81, 0x01, 0x04, 0x4f, 0, 0, 0, lim(c.hue, 0, 14), 0xff]);
    if (c.brightness != null) { const b = lim(c.brightness, 0, 14); this.send([0x81, 0x01, 0x04, 0xa1, 0, 0, b >> 4, b & 0x0f, 0xff]); }
    return true;
  }

  /** Standby (sleep) or on: 81 01 04 00 03/02 FF. The network stays up, so it can be woken. */
  power(on) { return this.send([0x81, 0x01, 0x04, 0x00, on ? 0x02 : 0x03, 0xff]); }
  /** "on", "standby" or null (no answer). */
  async powerState() { const r = await this.inquire([0x81, 0x09, 0x04, 0x00, 0xff], 4); return r ? (r[2] === 0x02 ? "on" : "standby") : null; }
  menuOff() { return this.send([0x81, 0x01, 0x06, 0x06, 0x03, 0xff]); }
  /** Small relative move in the camera's counts (81 01 06 03): + is right / up. */
  nudge(dp, dt, speed = { pan: 0x04, tilt: 0x04 }) {
    return this.send([0x81, 0x01, 0x06, 0x03, speed.pan, speed.tilt, ...Visca.nibbles(Math.round(dp)), ...Visca.nibbles(Math.round(dt)), 0xff]);
  }
  /** Focus by hand: dir "near" | "far" | "stop", at a slow variable speed (Manual focus only). */
  focusMove(dir, s = 2) { return this.send([0x81, 0x01, 0x04, 0x08, dir === "near" ? 0x30 | s : dir === "far" ? 0x20 | s : 0x00, 0xff]); }
  /** Exposure compensation 0..14 (7 = none), as the camera holds it; null if no answer. */
  async exposure() { const r = await this.inquire([0x81, 0x09, 0x04, 0x4e, 0xff], 7); return r ? ((r[4] & 0x0f) << 4) | (r[5] & 0x0f) : null; }
  setExposure(v) { const x = Math.max(0, Math.min(14, Math.round(v))); this.send([0x81, 0x01, 0x04, 0x3e, 0x02, 0xff]); return this.send([0x81, 0x01, 0x04, 0x4e, 0, 0, x >> 4, x & 0x0f, 0xff]); }
  /** AE mode: 0x00 full auto, 0x03 manual, 0x0a shutter priority, 0x0b iris priority, 0x0d bright; null if no answer. */
  async aeMode() { const r = await this.inquire([0x81, 0x09, 0x04, 0x39, 0xff], 4); return r ? r[2] : null; }
  /** Exposure compensation switched on? */
  async expCompOn() { const r = await this.inquire([0x81, 0x09, 0x04, 0x3e, 0xff], 4); return r ? r[2] === 0x02 : null; }
  async backlight() { const r = await this.inquire([0x81, 0x09, 0x04, 0x33, 0xff], 4); return r ? r[2] === 0x02 : null; }
  setBacklight(on) { return this.send([0x81, 0x01, 0x04, 0x33, on ? 0x02 : 0x03, 0xff]); }
  focusOnce() { return this.send([0x81, 0x01, 0x04, 0x18, 0x01, 0xff]); }
}
