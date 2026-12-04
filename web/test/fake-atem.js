// A pretend ATEM: answers the hello, sends "init complete" and a tally list, and records
// every packet it receives (so tests can check nothing but hellos and acks were sent).
import dgram from "node:dgram";

function packet(flags, session, id, payload = Buffer.alloc(0)) {
  const len = 12 + payload.length;
  const b = Buffer.alloc(len);
  b[0] = (flags << 3) | ((len >> 8) & 7); b[1] = len & 0xff;
  b.writeUInt16BE(session, 2);
  b.writeUInt16BE(id, 10);
  payload.copy(b, 12);
  return b;
}
function cmd(name, data) {
  const b = Buffer.alloc(8 + data.length);
  b.writeUInt16BE(8 + data.length, 0); b.write(name, 4, "ascii"); data.copy(b, 8);
  return b;
}

export async function fakeAtem() {
  const atem = { received: [], program: 1 };
  const s = dgram.createSocket("udp4");
  let peer = null, id = 0;
  const session = 0x8123;
  const tally = () => {
    const n = 4, d = Buffer.alloc(2 + n * 3);
    d.writeUInt16BE(n, 0);
    for (let i = 0; i < n; i++) { d.writeUInt16BE(i + 1, 2 + i * 3); d[2 + i * 3 + 2] = (i + 1 === atem.program ? 1 : 0) | (i + 1 === 2 ? 2 : 0); }
    // And which input is on program / preview (PrgI / PrvI, mix effect 1).
    const pg = Buffer.alloc(4), pv = Buffer.alloc(4);
    pg.writeUInt16BE(atem.program, 2); pv.writeUInt16BE(2, 2);
    return Buffer.concat([cmd("TlSr", d), cmd("PrgI", pg), cmd("PrvI", pv)]);
  };
  // Input names, as the ATEM sends them on connect (InPr: id, long name 20, short name 4, …).
  const names = () => Buffer.concat(["Cam 1", "Camera 2", "Camera 3", "Slides"].map((n, i) => {
    const d = Buffer.alloc(36); d.writeUInt16BE(i + 1, 0); d.write(n, 2, "utf8"); return cmd("InPr", d);
  }));
  atem.sendTally = () => { if (peer) s.send(packet(0x01, session, ++id, tally()), peer.port, peer.address); };
  s.on("message", (m, r) => {
    atem.received.push(m);
    peer = r;
    if ((m[0] >> 3) & 0x02) {
      s.send(packet(0x02, session, 0), r.port, r.address);
      setTimeout(() => s.send(packet(0x01, session, ++id, Buffer.concat([names(), cmd("InCm", Buffer.from([1, 0, 0, 0])), tally()])), r.port, r.address), 50);
    }
  });
  await new Promise((r) => s.bind(0, "127.0.0.1", r));
  atem.port = s.address().port;
  atem.close = () => s.close();
  return atem;
}
