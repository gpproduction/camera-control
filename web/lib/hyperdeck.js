// A Blackmagic HyperDeck over its Ethernet protocol (TCP 9993, plain text): the recorder the
// ATEM records the service to (Dec 5: a HyperDeck Studio Mini at 192.168.1.10). Camera Control
// shows its clips and transport on the Switcher page, like ATEM Software Control's HyperDeck
// panel: record, previous / play / next clip, loop, and the clip list.
//
// Protocol (HyperDeck Ethernet Protocol 1.9): send "command: arg: value\r\n"; the deck answers
// "NNN text\r\n" (one line) or "NNN text:\r\n" + "key: value" lines + a blank line. Commands are
// answered in order, so we keep one queue.

import net from "node:net";
import { EventEmitter } from "node:events";

const tc = (s) => { // "01:25:47;30" → frames-ish seconds (we only need seconds)
  const m = /^(\d+):(\d+):(\d+)[:;](\d+)$/.exec(String(s || "").trim());
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 60 : null;
};

export class HyperDeck extends EventEmitter {
  constructor(note = () => {}) {
    super();
    this.note = note;
    this.host = null;
    this.sock = null;
    this.online = false;
    this.rx = "";
    this.queue = [];      // { line, resolve, timer }
    this.current = null;
    this.state = { model: null, transport: {}, clips: [], slot: {}, at: 0 };
    this.loop = false;
  }

  set(host) {
    const h = String(host || "").trim();
    if (h === this.host) return;
    this.close();
    this.host = /^[A-Za-z0-9.\-]+$/.test(h) ? h : null;
    this.closed = false;
    if (this.host) this.connect();
  }

  connect() {
    if (!this.host || this.closed) return;
    const s = net.createConnection({ host: this.host, port: this.port ?? 9993 });
    this.sock = s; this.rx = "";
    s.setNoDelay(true);
    s.setTimeout(8000);
    // "Connected" means it answers, not just that TCP opened (Dec 10: the deck's control stopped
    // answering while still accepting connections, and the page kept showing its last state as live).
    s.on("connect", () => { s.setTimeout(0); this.lastReply = Date.now(); this.tcp = true; this.refresh(true).then(() => {
      if (this.sock !== s || Date.now() - this.lastReply > 3500) return s.destroy(new Error("no answer"));
      this.online = true; this.note(`HyperDeck ${this.host}: connected`, { link: "hyperdeck", up: true });
    }); });
    s.on("data", (d) => this.received(d.toString("utf8")));
    s.on("timeout", () => s.destroy(new Error("no answer")));
    s.on("error", () => {});
    s.on("close", () => {
      if (this.sock !== s) return;
      if (this.online) this.note(`HyperDeck ${this.host}: disconnected`, { link: "hyperdeck", up: false });
      this.online = false; this.tcp = false; this.sock = null;
      for (const q of [this.current, ...this.queue].filter(Boolean)) { clearTimeout(q.timer); q.resolve(null); }
      this.current = null; this.queue = [];
      if (!this.closed) this.retry = setTimeout(() => this.connect(), 4000);
    });
    clearInterval(this.poll);
    this.poll = setInterval(() => {
      if (this.sock === s && this.tcp && Date.now() - this.lastReply > 6000) { if (this.online) this.note(`HyperDeck ${this.host}: stopped answering (it still accepts connections)`); s.destroy(); return; }
      this.refresh();
    }, 1000);
    this.poll.unref?.();
  }

  close() {
    this.closed = true;
    clearTimeout(this.retry); clearInterval(this.poll);
    this.sock?.destroy(); this.sock = null; this.online = false;
  }

  received(text) {
    this.rx += text;
    for (;;) {
      // A block ends with a blank line when its first line ends with ":", else at the first line.
      const nl = this.rx.indexOf("\r\n");
      if (nl < 0) return;
      const first = this.rx.slice(0, nl);
      let end, block;
      if (first.endsWith(":")) {
        end = this.rx.indexOf("\r\n\r\n");
        if (end < 0) return;
        block = this.rx.slice(0, end); this.rx = this.rx.slice(end + 4);
      } else { block = first; this.rx = this.rx.slice(nl + 2); }
      const m = /^(\d{3}) ([^:\r\n]*):?/.exec(block);
      if (!m) continue;
      const code = Number(m[1]);
      const fields = {};
      for (const line of block.split("\r\n").slice(1)) { const i = line.indexOf(": "); if (i > 0) fields[line.slice(0, i)] = line.slice(i + 2); }
      const msg = { code, text: m[2], fields, lines: block.split("\r\n").slice(1) };
      this.lastReply = Date.now();
      if (code >= 500) continue; // asynchronous: connection info, notifications
      const q = this.current;
      if (q) { clearTimeout(q.timer); this.current = null; q.resolve(msg); this.next(); }
    }
  }

  /** Sends one command line; resolves with { code, text, fields, lines } or null. */
  send(line) {
    return new Promise((resolve) => {
      if (!this.sock || !this.tcp) return resolve(null);
      this.queue.push({ line, resolve });
      if (!this.current) this.next();
    });
  }
  next() {
    const q = this.queue.shift();
    if (!q || !this.sock) return;
    this.current = q;
    q.timer = setTimeout(() => { if (this.current === q) { this.current = null; q.resolve(null); this.next(); } }, 3000);
    this.sock.write(q.line + "\r\n");
  }

  async refresh(all = false) {
    if (!this.tcp || this.refreshing) return;
    this.refreshing = true;
    try {
      const t = await this.send("transport info");
      if (t?.code === 208) this.state.transport = t.fields;
      if (all || !this.state.model || Date.now() - (this.lastSlow ?? 0) > 5000) {
        this.lastSlow = Date.now();
        const d = await this.send("device info"); if (d?.code === 204) this.state.model = d.fields.model;
        const c = await this.send("clips get");
        if (c?.code === 205) this.state.clips = c.lines.map((l) => /^(\d+): (.+?) (\S+) (\S+)$/.exec(l)).filter(Boolean)
          .map(([, id, name, start, dur]) => ({ id: Number(id), name, start: tc(start), duration: tc(dur) }));
        const s = await this.send("slot info"); if (s?.code === 202) this.state.slot = s.fields;
      }
      this.state.at = Date.now();
    } finally { this.refreshing = false; }
  }

  /** For the page: the clip in the transport, its length, time elapsed and remaining. */
  summary() {
    if (!this.host) return null;
    const t = this.state.transport ?? {}, clips = this.state.clips ?? [];
    const clipId = Number(t["clip id"]);
    const clip = clips.find((c) => c.id === clipId) ?? null;
    const pos = tc(t.timecode);
    const elapsed = clip && pos != null && clip.start != null ? Math.max(0, pos - clip.start) : null;
    return {
      host: this.host, online: this.online, model: this.state.model,
      status: t.status ?? null, speed: Number(t.speed) || 0, loop: this.loop || t.loop === "true",
      // While recording there's no clip yet: the deck's display timecode is how long it has been
      // recording (verified Dec 5), and the slot's recording time is the space left.
      clip: t.status === "record" ? { id: null, name: "Recording", recording: true, length: tc(t["display timecode"]), elapsed: tc(t["display timecode"]), remaining: Number(this.state.slot?.["recording time"]) || null }
        : clip ? { id: clip.id, name: clip.name, length: clip.duration, elapsed, remaining: elapsed != null && clip.duration != null ? Math.max(0, clip.duration - elapsed) : null } : null,
      clips: clips.map((c) => ({ id: c.id, name: c.name, length: c.duration })),
      recordTime: Number(this.state.slot?.["recording time"]) || null,
    };
  }

  // Transport. Each returns the deck's answer code (200 ok) or null. Loop is ours until Play:
  // "play: loop: true" would start playback, so it rides along with the next play command.
  async run(cmd, arg) {
    if (cmd === "loop") { this.loop = !!arg; return 200; }
    const lines = {
      record: "record", stop: "stop",
      play: `play: speed: ${Math.max(-1600, Math.min(1600, Math.round(Number(arg ?? 100))))} loop: ${this.loop}`,
      prev: "goto: clip id: -1", next: "goto: clip id: +1",
      clip: `goto: clip id: ${Math.max(1, Math.round(Number(arg) || 1))}`,
    };
    const line = lines[cmd];
    if (!line) return null;
    const r = await this.send(line);
    this.refresh(true);
    return r?.code ?? null;
  }
}

/** Looks for a HyperDeck on this network (port 9993 answers "500 connection info"). */
export async function findHyperDecks(prefix, timeout = 600) {
  const hits = [];
  await Promise.all(Array.from({ length: 254 }, (_, i) => new Promise((resolve) => {
    const host = `${prefix}.${i + 1}`;
    const s = net.createConnection({ host, port: 9993 });
    const done = () => { s.destroy(); resolve(); };
    s.setTimeout(timeout, done);
    s.on("error", done);
    s.on("data", (d) => { const m = /model: (.+)/.exec(d.toString()); if (/^500 /.test(d.toString())) hits.push({ host, model: m ? m[1].trim() : "HyperDeck" }); done(); });
  })));
  return hits;
}
