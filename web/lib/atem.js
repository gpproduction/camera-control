// Link to a Blackmagic ATEM switcher (UDP 9910, no Blackmagic software needed). Ported from
// the ATEM client in Churchfront Video (Sources/CueATEM/ATEM.swift, Apache 2.0, see NOTICE).
// The switcher sends its whole state when we connect and every change after, so `state` always
// matches the panel. It's used for tally (which inputs are on program / preview) and, when the
// Switcher tab is allowed in Setup, to switch: program/preview, cut, auto, fade to black, the
// T-bar, transition style and rate, keys, downstream keys, aux outputs and macros.

import dgram from "node:dgram";
import { EventEmitter } from "node:events";

const FLAG = { ackRequest: 0x01, newSession: 0x02, retransmit: 0x04, retransmitRequest: 0x08, ackReply: 0x10 };
const HELLO = Buffer.from([0x10, 0x14, 0x53, 0xab, 0, 0, 0, 0, 0, 0x3a, 0, 0, 0x01, 0, 0, 0, 0, 0, 0, 0]);
const str = (d, a, b) => d.toString("utf8", a, Math.min(b, d.length)).replace(/\0.*$/s, "");
const clampByte = (v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0)));
const hl = (v) => { const c = Math.max(0, Math.min(0xffff, Math.round(Number(v) || 0))); return [c >> 8, c & 0xff]; };

/** Sources a program or preview bus can take: black, inputs, bars, colours, media players, SuperSource. */
export const isBusSource = (id) => id === 0 || (id >= 1 && id <= 999) || id === 1000 || id === 2001 || id === 2002
  || (id >= 3000 && id < 4000 && id % 10 === 0) || (id >= 6000 && id < 6100);
/** Aux outputs can also take clean feeds and M/E program and preview. */
export const isAuxSource = (id) => isBusSource(id) || (id >= 7000 && id < 7100) || (id >= 10000 && id < 11000);

function freshState() {
  return { product: "", version: "", inputs: new Map(), program: {}, preview: {}, position: {}, inTransition: {}, style: {}, nextSelection: {}, mixRate: {}, programSince: {},
    keyOnAir: {}, prevTrans: {}, dskOnAir: {}, dskInTransition: {}, dskTie: {}, dskRate: {}, ftbBlack: {}, ftbInTransition: {}, ftbRate: {}, aux: {}, macros: new Map(), macroRunning: null };
}

export class Atem extends EventEmitter {
  constructor({ host, port = 9910 }) {
    super();
    this.host = host;
    this.port = port;
    this.online = false;
    this.ready = false;
    this.session = 0x53ab;
    this.lastRemoteID = null;
    this.localID = 0;
    this.inFlight = [];
    this.lastInbound = 0;
    this.lastHello = 0;
    /** source id -> { program, preview } */
    this.tally = new Map();
    this.s = freshState();
    this.closed = false;
    this.open();
    this.timer = setInterval(() => this.tick(), 60);
  }

  get names() { return new Map([...this.s.inputs].map(([id, i]) => [id, i.long])); }
  get product() { return this.s.product; }
  get programInput() { return this.s.program[0]; }
  get previewInput() { return this.s.preview[0]; }

  open() {
    try { this.sock?.close(); } catch {}
    const s = dgram.createSocket("udp4");
    this.sock = s;
    this.session = 0x53ab;
    this.lastRemoteID = null;
    this.localID = 0;
    this.inFlight = [];
    this.ready = false;
    s.on("message", (m) => { if (m.length >= 12) this.handle(m); });
    s.on("error", () => {});
    this.lastHello = Date.now();
    this.lastInbound = Date.now();
    s.send(HELLO, this.port, this.host, () => {});
  }

  tick() {
    if (this.closed) return;
    const now = Date.now();
    // 5 s of silence (as Blackmagic's own clients and atem-connection allow; was 3 s until Dec 8,
    // when a 5-second drop showed up in the log with nothing else going on).
    if (now - this.lastInbound > 5000) {
      if (now - this.lastHello > 1500) {
        if (this.online) { this.online = false; this.emit("state", false, "nothing heard from it for 5 s"); }
        this.open();
      }
      return;
    }
    // Resend commands the switcher hasn't acknowledged (as Churchfront does: every 60 ms, 10 tries).
    for (const p of this.inFlight) {
      if (now - p.sent < 60) continue;
      if (p.tries >= 10) { const was = this.online; this.online = false; if (was) this.emit("state", false, "it didn't acknowledge a command"); this.open(); return; }
      p.pkt[0] |= FLAG.retransmit << 3;
      this.sock.send(p.pkt, this.port, this.host, () => {});
      p.sent = now; p.tries++;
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
    if (flags & FLAG.ackReply) {
      const acked = b.readUInt16BE(4);
      this.inFlight = this.inFlight.filter((p) => (acked - p.id + 32768) % 32768 >= 16384);
    }
    if (flags & FLAG.retransmitRequest) for (const p of this.inFlight) this.sock.send(p.pkt, this.port, this.host, () => {});
  }

  parse(p) {
    let off = 0, tallyChanged = false;
    const s = this.s;
    while (off + 8 <= p.length) {
      const len = p.readUInt16BE(off);
      if (len < 8 || off + len > p.length) break;
      const name = p.toString("ascii", off + 4, off + 8);
      const d = p.subarray(off + 8, off + len);
      const u16 = (i) => (i + 1 < d.length ? d.readUInt16BE(i) : 0);
      switch (name) {
        case "InCm": this.ready = true; if (!this.online) { this.online = true; this.emit("state", true); } break;
        case "_ver": if (d.length >= 4) s.version = `${u16(0)}.${u16(2)}`; break;
        case "_pin": s.product = str(d, 0, 44); break;
        case "InPr": if (d.length >= 26) s.inputs.set(u16(0), { long: str(d, 2, 22), short: str(d, 22, 26) }); break;
        case "PrgI": if (d.length >= 4) { const me = d[0], src = u16(2); if (s.program[me] !== src) { s.programSince[me] = Date.now(); if (s.inTransition[me]) { s.inTransition[me] = false; s.position[me] = 0; } } s.program[me] = src; } break;
        case "PrvI": if (d.length >= 4) s.preview[d[0]] = u16(2); break;
        case "TrPs": if (d.length >= 6) { s.inTransition[d[0]] = d[1] !== 0; s.position[d[0]] = d[1] !== 0 ? u16(4) / 10000 : 0; } break;
        case "TrSS": if (d.length >= 5) { s.style[d[0]] = d[3]; s.nextSelection[d[0]] = d[4]; } break;
        case "TrPr": if (d.length >= 2) s.prevTrans[d[0]] = d[1] !== 0; break;
        case "TMxP": if (d.length >= 2) s.mixRate[d[0]] = d[1]; break;
        case "KeOn": if (d.length >= 3) (s.keyOnAir[d[0]] ??= {})[d[1]] = d[2] !== 0; break;
        case "DskS": if (d.length >= 3) { s.dskOnAir[d[0]] = d[1] !== 0; s.dskInTransition[d[0]] = d[2] !== 0; } break;
        case "DskP": if (d.length >= 2) { s.dskTie[d[0]] = d[1] !== 0; if (d.length >= 3) s.dskRate[d[0]] = d[2]; } break;
        case "FtbP": if (d.length >= 2) s.ftbRate[d[0]] = d[1]; break;
        case "FtbS": if (d.length >= 3) { s.ftbBlack[d[0]] = d[1] !== 0; s.ftbInTransition[d[0]] = d[2] !== 0; } break;
        case "AuxS": if (d.length >= 4) s.aux[d[0]] = u16(2); break;
        case "MPrp": if (d.length >= 8) { const i = u16(0); if (d[2]) s.macros.set(i, str(d, 8, 8 + u16(4)) || `Macro ${i + 1}`); else s.macros.delete(i); } break;
        case "MRPr": if (d.length >= 4) s.macroRunning = d[0] & 1 ? u16(2) : null; break;
        case "TlSr": if (d.length >= 2) {
          const n = u16(0), t = new Map();
          for (let i = 0; i < n && 2 + i * 3 + 2 < d.length; i++) { const bits = d[2 + i * 3 + 2]; t.set(d.readUInt16BE(2 + i * 3), { program: !!(bits & 1), preview: !!(bits & 2) }); }
          this.tally = t; tallyChanged = true;
        } break;
      }
      off += len;
    }
    if (tallyChanged) this.emit("tally", this.tally);
    if (this.ready) this.emit("change");
  }

  // ---------- commands (only used by the Switcher tab) ----------

  send(name, data) {
    if (!this.online || !this.ready) return false;
    const cmd = Buffer.from([...hl(8 + data.length), 0, 0, ...Buffer.from(name, "ascii"), ...data]);
    this.localID = (this.localID + 1) % 32768;
    const len = 12 + cmd.length;
    const head = Buffer.alloc(12);
    head[0] = (FLAG.ackRequest << 3) | ((len >> 8) & 0x07); head[1] = len & 0xff;
    head.writeUInt16BE(this.session, 2);
    head.writeUInt16BE(this.localID, 10);
    const pkt = Buffer.concat([head, cmd]);
    this.inFlight.push({ id: this.localID, pkt, sent: Date.now(), tries: 0 });
    this.sock.send(pkt, this.port, this.host, () => {});
    return true;
  }
  setProgram(src, me = 0) { return this.send("CPgI", [clampByte(me), 0, ...hl(src)]); }
  setPreview(src, me = 0) { return this.send("CPvI", [clampByte(me), 0, ...hl(src)]); }
  cut(me = 0) { return this.send("DCut", [clampByte(me), 0, 0, 0]); }
  auto(me = 0) { return this.send("DAut", [clampByte(me), 0, 0, 0]); }
  /** 0 to 1 from the start of the transition (the T-bar). */
  setPosition(v, me = 0) { return this.send("CTPs", [clampByte(me), 0, ...hl(Math.round(Math.min(1, Math.max(0, Number(v) || 0)) * 10000))]); }
  /** 0 mix, 1 dip, 2 wipe, 3 DVE, 4 sting. */
  /** Preview Transition (PREV TRANS): the T-bar and AUTO run the transition on the preview output only. */
  setPreviewTransition(on, me = 0) { return this.send("CTPr", [clampByte(me), on ? 1 : 0, 0, 0]); }
  setStyle(style, me = 0) { return this.send("CTTp", [1, clampByte(me), clampByte(style), 0]); }
  /** Bit 0 background, bit 1 key 1, bit 2 key 2… */
  setNextSelection(mask, me = 0) { return this.send("CTTp", [2, clampByte(me), 0, Math.max(1, clampByte(mask))]); }
  setMixRate(frames, me = 0) { return this.send("CTMx", [clampByte(me), Math.max(1, Math.min(250, clampByte(frames))), 0, 0]); }
  setKeyOnAir(keyer, on, me = 0) { return this.send("CKOn", [clampByte(me), clampByte(keyer), on ? 1 : 0, 0]); }
  setDSKOnAir(dsk, on) { return this.send("CDsL", [clampByte(dsk), on ? 1 : 0, 0, 0]); }
  setDSKTie(dsk, on) { return this.send("CDsT", [clampByte(dsk), on ? 1 : 0, 0, 0]); }
  dskAuto(dsk) { return this.send("DDsA", [clampByte(dsk), 0, 0, 0]); }
  fadeToBlack(me = 0) { return this.send("FtbA", [clampByte(me), 0, 0, 0]); }
  setAux(aux, src) { return this.send("CAuS", [1, clampByte(aux), ...hl(src)]); }
  runMacro(i) { return this.send("MAct", [...hl(i), 0, 0]); }
  stopMacro() { return this.send("MAct", [0xff, 0xff, 1, 0]); }

  // ---------- for the pages ----------

  /** The input on program / preview, with its name as set in the ATEM. */
  onAir() {
    const one = (id) => (id == null ? null : { id, name: this.s.inputs.get(id)?.long || (id === 0 ? "Black" : `Input ${id}`) });
    return { program: one(this.programInput), preview: one(this.previewInput) };
  }
  isLive(input) { return !!this.tally.get(Number(input))?.program; }
  isPreview(input) { return !!this.tally.get(Number(input))?.preview; }

  /** Everything the Switcher tab shows. */
  panel() {
    const s = this.s;
    const ids = [...s.inputs.keys()];
    const sortKey = (id) => (id >= 1 && id <= 999 ? id : 100000 + id);
    const inputs = ids.sort((a, b) => sortKey(a) - sortKey(b)).map((id) => ({ id, long: s.inputs.get(id).long, short: s.inputs.get(id).short || String(id), bus: isBusSource(id), aux: isAuxSource(id) }));
    const meCount = Math.max(1, ...Object.keys(s.program).map((k) => Number(k) + 1));
    const me = Array.from({ length: meCount }, (_, i) => ({
      program: s.program[i] ?? null, preview: s.preview[i] ?? null, inTransition: !!s.inTransition[i], position: s.position[i] ?? 0, programSince: s.programSince[i] ?? null,
      style: s.style[i] ?? 0, prevTrans: !!s.prevTrans?.[i], nextSelection: s.nextSelection[i] ?? 1, mixRate: s.mixRate[i] ?? 30,
      keys: Object.keys(s.keyOnAir[i] ?? {}).map(Number).sort((a, b) => a - b).map((k) => !!s.keyOnAir[i][k]),
      ftbBlack: !!s.ftbBlack[i], ftbInTransition: !!s.ftbInTransition[i], ftbRate: s.ftbRate[i] ?? 30,
    }));
    const dsk = Object.keys(s.dskOnAir).map(Number).sort((a, b) => a - b).map((d) => ({ onAir: !!s.dskOnAir[d], inTransition: !!s.dskInTransition[d], tie: !!s.dskTie[d], rate: s.dskRate[d] ?? 30 }));
    const aux = Object.keys(s.aux).map(Number).sort((a, b) => a - b).map((a) => s.aux[a]);
    const macros = [...s.macros].sort((a, b) => a[0] - b[0]).map(([i, name]) => ({ i, name }));
    return { online: this.online && this.ready, product: s.product, inputs, me, dsk, aux, macros, macroRunning: s.macroRunning };
  }
}
