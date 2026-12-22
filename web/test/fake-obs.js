// A pretend OBS (obs-websocket 5) for tests: password login, source list, and stills. The
// still is a "multiview" with two gray-card patches: the Canon's (fixed, neutral) and the
// PTZ's, whose colour follows the pretend camera's picture settings.

import http from "node:http";
import crypto from "node:crypto";
import zlib from "node:zlib";

const sha = (s) => crypto.createHash("sha256").update(s).digest("base64");

function png(w, h, pixel) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) { const [r, g, b] = pixel(x, y); const i = y * (w * 3 + 1) + 1 + x * 3; raw[i] = r; raw[i + 1] = g; raw[i + 2] = b; }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const enc = (v) => Math.max(0, Math.min(255, Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055))));

/** What the PTZ's gray card looks like for its settings (linear RGB). The stage light is
 *  4300 K; the camera's Kelvin setting warms the picture as it goes up, as real cameras do. */
export function ptzGray(col) {
  const K = 2500 + col.k * 100, rT = col[0x12] - 10, bT = col[0x13] - 10, br = col[0xa1];
  const wb = col.wb === 0x20 ? K : 6500; // other modes: as if 6500 K (too cool here)
  const base = 0.18 * (1 + 0.08 * (br - 7));
  return [base * (wb / 4300) ** 0.9 * (1 + 0.025 * rT), base * 1.03, base * (4300 / wb) ** 0.9 * (1 + 0.025 * bT)];
}

export async function fakeObs(cam, { password = "obspass" } = {}) {
  const obs = { requests: [], logins: 0 };
  const server = http.createServer((_, res) => { res.writeHead(426); res.end(); });
  server.on("upgrade", (req, sock) => {
    const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const sendText = (obj) => {
      const p = Buffer.from(JSON.stringify(obj));
      let h;
      if (p.length < 126) h = Buffer.from([0x81, p.length]);
      else if (p.length < 65536) { h = Buffer.alloc(4); h[0] = 0x81; h[1] = 126; h.writeUInt16BE(p.length, 2); }
      else { h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(p.length), 2); }
      sock.write(Buffer.concat([h, p]));
    };
    const salt = "salty", challenge = crypto.randomBytes(8).toString("base64");
    sendText({ op: 0, d: { obsWebSocketVersion: "5.5.0", rpcVersion: 1, authentication: { salt, challenge } } });
    let buf = Buffer.alloc(0);
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 2) {
        const op = buf[0] & 0x0f; let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        const masked = buf[1] & 0x80; const mask = masked ? buf.subarray(off, off + 4) : null; if (masked) off += 4;
        if (buf.length < off + len) return;
        const p = Buffer.from(buf.subarray(off, off + len)); buf = buf.subarray(off + len);
        if (mask) for (let i = 0; i < p.length; i++) p[i] ^= mask[i % 4];
        if (op === 8) { sock.end(); return; }
        if (op !== 1) continue;
        const m = JSON.parse(p.toString());
        if (m.op === 1) {
          if (m.d.authentication !== sha(sha(password + salt) + challenge)) { sock.end(Buffer.from([0x88, 2, 0x0f, 0xa9])); return; } // 4009
          obs.logins++;
          sendText({ op: 2, d: { negotiatedRpcVersion: 1 } });
        } else if (m.op === 6) {
          const { requestType: t, requestId, requestData: rd } = m.d;
          obs.requests.push(t);
          const ok = (responseData) => sendText({ op: 7, d: { requestType: t, requestId, requestStatus: { result: true, code: 100 }, responseData } });
          if (t === "GetInputList") ok({ inputs: [{ inputName: "ATEM Multiview", inputKind: "av_capture_input" }, { inputName: "Mic", inputKind: "coreaudio_input_capture" }] });
          else if (t === "GetSceneList") ok({ scenes: [{ sceneName: "Live" }] });
          else if (t === "GetRecordStatus") ok({ outputActive: !!obs.recording });
          else if (t === "CreateRecordChapter") { (obs.chapters ??= []).push(rd?.chapterName); ok({}); }
          else if (t === "GetSourceScreenshot") {
            const g = ptzGray(cam.color).map(enc), ref = [0.2, 0.2, 0.2].map(enc);
            // 320x180: Canon tile on the left, PTZ tile on the right, dark borders.
            const img = png(320, 180, (x, y) => (y < 40 || y > 140 ? [10, 10, 10] : x > 20 && x < 140 ? ref : x > 180 && x < 300 ? g : [10, 10, 10]));
            ok({ imageData: `data:image/png;base64,${img.toString("base64")}` });
          } else sendText({ op: 7, d: { requestType: t, requestId, requestStatus: { result: false, code: 204, comment: "not in fake" } } });
        }
      }
    });
    sock.on("error", () => {});
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  obs.port = server.address().port;
  obs.close = () => server.close();
  return obs;
}
