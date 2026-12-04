// Read-only link to a Blackmagic ATEM switcher, to know which inputs are on program (Live)
// and preview. Ported from the ATEM client in Sources/ControlEngine/ATEM.swift (Churchfront
// Video, Apache 2.0). It only listens: it never sends a switcher command, only the
// protocol's hello and acknowledgements, which every ATEM client must send to stay connected.

import dgram from "node:dgram";
import { EventEmitter } from "node:events";

const FLAG = { ackRequest: 0x01, newSession: 0x02, retransmit: 0x04, retransmitRequest: 0x08, ackReply: 0x10 };
const HELLO = Buffer.from([0x10, 0x14, 0x53, 0xab, 0, 0, 0, 0, 0, 0x3a, 0, 0, 0x01, 0, 0, 0, 0, 0, 0, 0]);

export class Atem extends EventEmitter {
  constructor({ host, port = 9910 }) {
    super();
    this.host = host;
    this.port = port;
    this.online = false;
    this.ready = false;
    this.session = 0x53ab;
    this.lastRemoteID = null;
    this.lastInbound = 0;
    this.lastHello = 0;
    /** source id -> { program, preview } */
    this.tally = new Map();
    this.names = new Map();
    this.product = "";
    this.closed = false;
    this.open();
    this.timer = setInterval(() => this.tick(), 250);
  }

  open() {
    try { this.sock?.close(); } catch {}
    const s = dgram.createSocket("udp4");
    this.sock = s;
    this.session = 0x53ab;
    this.lastRemoteID = null;
    this.ready = false;
    s.on("message", (m) => { if (m.length >= 12) this.handle(m); });
    s.on("error", () => {});
    this.lastHello = Date.now();
    this.lastInbound = Date.now();
    s.send(HELLO, this.port, this.host, () => {});
  }

  tick() {
    if (this.closed) return;
    if (Date.now() - this.lastInbound > 3000 && Date.now() - this.lastHello > 1500) {
      if (this.online) { this.online = false; this.emit("state", false); }
      this.open();
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true; clearInterval(this.timer);
    try { this.sock?.close(); } catch {} // already closed (e.g. Control-C pressed twice)
  }

  ack(id) {
    const p = Buffer.alloc(12);
    p[0] = FLAG.ackReply << 3; p[1] = 12;
    p.writeUInt16BE(this.session, 2);
    p.writeUInt16BE(id, 4);
    this.sock.send(p, this.port, this.host, () => {});
  }

  handle(b) {
    this.lastInbound = Date.now();
    const flags = b[0] >> 3;
    const length = ((b[0] & 0x07) << 8) | b[1];
    this.session = b.readUInt16BE(2);
    const remoteID = b.readUInt16BE(10);
    if (flags & FLAG.newSession) { this.lastRemoteID = null; this.ack(remoteID); return; }
    if (flags & FLAG.ackRequest) {
      this.ack(remoteID);
      // Apply each packet once: the switcher resends ones it isn't sure we got.
      const fresh = this.lastRemoteID == null ? 1 : (remoteID - this.lastRemoteID + 32768) % 32768;
      if (fresh > 0 && fresh < 16384) {
        this.lastRemoteID = remoteID;
        if (length > 12 && b.length >= length) this.parse(b.subarray(12, length));
      }
    }
  }

  parse(p) {
    let off = 0, changed = false;
    while (off + 8 <= p.length) {
      const len = p.readUInt16BE(off);
      if (len < 8 || off + len > p.length) break;
      const name = p.toString("ascii", off + 4, off + 8);
      const d = p.subarray(off + 8, off + len);
      if (name === "InCm") { this.ready = true; if (!this.online) { this.online = true; this.emit("state", true); } }
      else if (name === "_pin") this.product = d.toString("utf8", 0, 44).replace(/\0.*$/s, "");
      else if (name === "InPr" && d.length >= 26) this.names.set(d.readUInt16BE(0), d.toString("utf8", 2, 22).replace(/\0.*$/s, ""));
      // Which input is on program and on preview, on mix effect 1 (read only).
      else if ((name === "PrgI" || name === "PrvI") && d.length >= 4 && d[0] === 0) this[name === "PrgI" ? "programInput" : "previewInput"] = d.readUInt16BE(2);
      else if (name === "TlSr" && d.length >= 2) {
        const n = d.readUInt16BE(0);
        const t = new Map();
        for (let i = 0; i < n && 2 + i * 3 + 2 < d.length; i++) {
          const bits = d[2 + i * 3 + 2];
          t.set(d.readUInt16BE(2 + i * 3), { program: !!(bits & 1), preview: !!(bits & 2) });
        }
        this.tally = t;
        changed = true;
      }
      off += len;
    }
    if (changed) this.emit("tally", this.tally);
  }

  /** The input on program / preview, with its name as set in the ATEM. */
  onAir() {
    const one = (id) => (id == null ? null : { id, name: this.names.get(id) || (id === 0 ? "Black" : `Input ${id}`) });
    return { program: one(this.programInput), preview: one(this.previewInput) };
  }
  isLive(input) { return !!this.tally.get(Number(input))?.program; }
  isPreview(input) { return !!this.tally.get(Number(input))?.preview; }
}
