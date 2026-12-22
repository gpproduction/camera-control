// A pretend PTZOptics camera for tests: VISCA over TCP that answers position inquiries and
// records commands, and an HTTP server that wants a SHA-256 Digest login, like the PTZOptics Move 4K (G3) for its pictures and commands.

import net from "node:net";
import http from "node:http";
import crypto from "node:crypto";

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

export async function fakeCamera({ user = "admin", pass = "secret", snapshot = null, render = null } = {}) {
  const cam = { snapshot, presets: new Map(), color: { wb: 0x03, k: 0x31, 0x12: 8, 0x13: 13, 0x49: 4, 0x4f: 7, 0xa1: 8 }, commands: [], http: [], pan: 0, tilt: 0, zoom: 0, sockets: new Set(),
    track: { trackMode: "off", boundingBoxes: "select-target", trackingZoomLevel: "mediumshot", verticalComposition: "top", tiltLock: "off", lossPosition: "home", lossTime: 6 } };
  const nib = (v) => { v = Math.round(v) & 0xffff; return [12, 8, 4, 0].map((s) => (v >> s) & 0x0f); };

  const visca = net.createServer((s) => {
    cam.sockets.add(s);
    s.on("close", () => cam.sockets.delete(s));
    s.on("error", () => {});
    let buf = Buffer.alloc(0);
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      let end;
      while ((end = buf.indexOf(0xff)) >= 0) {
        const m = [...buf.subarray(0, end + 1)];
        buf = buf.subarray(end + 1);
        cam.commands.push(m);
        const col = cam.color;
        if (m[1] === 0x09 && m[2] === 0x04 && m[3] === 0x4e) { const v = cam.expComp ?? 7; s.write(Buffer.from([0x90, 0x50, 0, 0, v >> 4, v & 15, 0xff])); continue; }
        if (m[1] === 0x01 && m[2] === 0x04 && m[3] === 0x4e) { cam.expComp = ((m[6] & 15) << 4) | (m[7] & 15); s.write(Buffer.from([0x90, 0x41, 0xff])); continue; }
        if (m[1] === 0x09 && m[2] === 0x04 && m[3] === 0x33) { s.write(Buffer.from([0x90, 0x50, cam.backlight ? 2 : 3, 0xff])); continue; }
        if (m[1] === 0x01 && m[2] === 0x04 && m[3] === 0x33) { cam.backlight = m[4] === 2; s.write(Buffer.from([0x90, 0x41, 0xff])); continue; }
        if (m[1] === 0x01 && m[2] === 0x06 && m[3] === 0x03) { const w = (at) => { const v = ((m[at] & 15) << 12) | ((m[at + 1] & 15) << 8) | ((m[at + 2] & 15) << 4) | (m[at + 3] & 15); return v >= 0x8000 ? v - 0x10000 : v; }; cam.pan += w(6); cam.tilt += w(10); cam.nudges = [...(cam.nudges ?? []), [w(6), w(10)]]; s.write(Buffer.from([0x90, 0x41, 0xff])); continue; }
        if (m[1] === 0x09 && m[2] === 0x04 && m[3] === 0x00) { s.write(Buffer.from([0x90, 0x50, cam.power === "standby" ? 0x03 : 0x02, 0xff])); continue; }
        if (m[1] === 0x01 && m[2] === 0x04 && m[3] === 0x00) { cam.power = m[4] === 0x03 ? "standby" : "on"; s.write(Buffer.from([0x90, 0x41, 0xff])); continue; }
        if (m[1] === 0x09 && m[2] === 0x04 && m[3] === 0x35) s.write(Buffer.from([0x90, 0x50, col.wb, 0xff]));
        else if (m[1] === 0x09 && m[2] === 0x04 && m[3] === 0x20) s.write(Buffer.from([0x90, 0x50, col.k, 0xff]));
        else if (m[1] === 0x09 && m[2] === 0x04 && [0x12, 0x13, 0x49, 0x4f, 0xa1].includes(m[3])) { const v = col[m[3]]; s.write(Buffer.from([0x90, 0x50, 0, 0, v >> 4, v & 15, 0xff])); }
        else if (m[1] === 0x01 && m[2] === 0x04 && m[3] === 0x35) col.wb = m[4];
        else if (m[1] === 0x01 && m[2] === 0x04 && m[3] === 0x20) col.k = (m[4] << 4) | m[5];
        else if (m[1] === 0x0a && m[2] === 0x01 && (m[3] === 0x12 || m[3] === 0x13)) col[m[3]] = m[4];
        else if (m[1] === 0x01 && m[2] === 0x04 && (m[3] === 0x49 || m[3] === 0x4f)) col[m[3]] = m[7];
        else if (m[1] === 0x01 && m[2] === 0x04 && m[3] === 0xa1) col[0xa1] = (m[6] << 4) | m[7];
        else if (m[1] === 0x09 && m[2] === 0x06 && m[3] === 0x12) s.write(Buffer.from([0x90, 0x50, ...nib(cam.pan), ...nib(cam.tilt), 0xff]));
        else if (m[1] === 0x09 && m[2] === 0x04 && m[3] === 0x47) s.write(Buffer.from([0x90, 0x50, ...nib(cam.zoom), 0xff]));
        // Focus (with cam.lens on): auto follows a zoom curve; manual holds what it's sent.
        else if (cam.lens && m[1] === 0x09 && m[2] === 0x04 && m[3] === 0x38) s.write(Buffer.from([0x90, 0x50, cam.focusMode ?? 2, 0xff]));
        else if (cam.lens && m[1] === 0x09 && m[2] === 0x04 && m[3] === 0x48) s.write(Buffer.from([0x90, 0x50, ...nib(cam.focusMode === 3 ? cam.focus : 5000 - cam.zoom * 0.27), 0xff]));
        else if (cam.lens && m[1] === 0x01 && m[2] === 0x04 && m[3] === 0x38) { cam.focusMode = m[4]; cam.focusModes = [...(cam.focusModes ?? []), m[4]]; s.write(Buffer.from([0x90, 0x41, 0xff])); }
        // One-push trigger: like the real Move 4K, the lens focuses once and then HOLDS (mode 4).
        else if (cam.lens && m[1] === 0x01 && m[2] === 0x04 && m[3] === 0x18) { cam.focusMode = 4; cam.onePushes = (cam.onePushes ?? 0) + 1; s.write(Buffer.from([0x90, 0x41, 0xff])); }
        else if (cam.lens && m[1] === 0x01 && m[2] === 0x04 && m[3] === 0x48) { cam.focus = ((m[4] & 15) << 12) | ((m[5] & 15) << 8) | ((m[6] & 15) << 4) | (m[7] & 15); cam.focusSent = (cam.focusSent ?? 0) + 1; s.write(Buffer.from([0x90, 0x41, 0xff])); }
        else if (m[1] === 0x01) {
          const word = (at) => { const v = ((m[at] & 15) << 12) | ((m[at + 1] & 15) << 8) | ((m[at + 2] & 15) << 4) | (m[at + 3] & 15); return v >= 0x8000 ? v - 0x10000 : v; };
          if (m[2] === 0x06 && m[3] === 0x02 && m.length >= 15) { if (cam.ignoreMoves > 0) cam.ignoreMoves--; else if (cam.motion) { cam.goal = { pan: word(6), tilt: word(10), sp: m[4] * 30, st: m[5] * 20 }; cam.moves = [...(cam.moves ?? []), [m[4], m[5]]]; } else { cam.pan = word(6); cam.tilt = word(10); } }
          else if (m[2] === 0x04 && m[3] === 0x47 && m.length >= 9) cam.zoom = word(4);
          // With cam.motion on: driving and zooming really move it (pan step s = 30·s counts/s,
          // tilt 20·s, zoom (s+1)·200), "right" raising pan unless cam.panSign is -1.
          else if (m[2] === 0x06 && m[3] === 0x01 && m.length >= 9) cam.goal = null, cam.vel = { pan: m[6] === 3 ? 0 : (m[6] === 2 ? 1 : -1) * 30 * m[4] * (cam.panSign ?? 1), tilt: m[7] === 3 ? 0 : (m[7] === 1 ? 1 : -1) * 20 * m[5], zoom: cam.vel?.zoom ?? 0 };
          else if (m[2] === 0x04 && m[3] === 0x07) cam.vel = { pan: cam.vel?.pan ?? 0, tilt: cam.vel?.tilt ?? 0, zoom: m[4] === 0 ? 0 : ((m[4] >> 4) === 2 ? 1 : -1) * ((m[4] & 15) + 1) * 200 };
          // Presets keep the position and, like a PTZOptics camera, the picture settings.
          else if (m[2] === 0x04 && m[3] === 0x3f && m[4] === 0x01) cam.presets.set(m[5], { pan: cam.pan, tilt: cam.tilt, zoom: cam.zoom, color: { ...cam.color } });
          else if (m[2] === 0x04 && m[3] === 0x3f && m[4] === 0x02 && cam.presets.has(m[5])) { const p = cam.presets.get(m[5]); setTimeout(() => { cam.pan = p.pan; cam.tilt = p.tilt; cam.zoom = p.zoom; Object.assign(cam.color, p.color); }, cam.presetDelay ?? 700); } // like the real one, a preset recall starts a moment later
          s.write(Buffer.from([0x90, 0x41, 0xff])); s.write(Buffer.from([0x90, 0x51, 0xff]));
        }
      }
    });
  });
  await new Promise((r) => visca.listen(0, "127.0.0.1", r));

  const nonce = crypto.randomBytes(8).toString("hex");
  const web = http.createServer((req, res) => {
    const a = req.headers.authorization || "";
    const f = {};
    for (const m of a.matchAll(/(\w+)="?([^",]*)"?/g)) f[m[1]] = m[2];
    const ha1 = sha(`${user}:cam:${pass}`), ha2 = sha(`${req.method}:${f.uri}`);
    const ok = a.startsWith("Digest") && f.algorithm === "SHA-256" && f.response === sha(`${ha1}:${nonce}:${f.nc}:${f.cnonce}:${f.qop}:${ha2}`) && f.uri === req.url;
    cam.http.push({ url: req.url, ok });
    if (!ok) { res.writeHead(401, { "WWW-Authenticate": `Digest realm="cam", charset="UTF-8", algorithm="SHA-256", nonce="${nonce}", qop="auth"` }); return res.end(); }
    if (req.url === "/snapshot.jpg") { res.writeHead(200, { "Content-Type": "image/jpeg" }); return res.end(render ? render(cam) : cam.snapshot ?? Buffer.from([0xff, 0xd8, 0xff, 0xd9])); }
    if (req.url.startsWith("/cgi-bin/ptzctrl.cgi?post_image_value&autotrack&")) { cam.tracking = req.url.endsWith("&2"); cam.cgiUsed = (cam.cgiUsed || 0) + 1; res.writeHead(200); return res.end("ok"); }
    if (req.url === "/api/v1/control/track" && cam.restApi !== false) {
      if (req.method === "GET") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify(cam.track)); }
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => { const next = JSON.parse(body); if (next.trackingZoomLevel !== cam.track.trackingZoomLevel) next.verticalComposition = "center"; cam.track = next; cam.tracking = cam.track.trackMode === "tracking"; res.writeHead(200, { "Content-Type": "application/json" }); res.end("{}"); });
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => web.listen(0, "127.0.0.1", r));

  cam.viscaPort = visca.address().port;
  cam.httpPort = web.address().port;
  let lastMove = Date.now();
  const mover = setInterval(() => {
    const dt = (Date.now() - lastMove) / 1000; lastMove = Date.now();
    if (cam.motion && cam.goal) {
      const g = cam.goal, to = (v, t, r) => (Math.abs(t - v) <= r * dt ? t : v + Math.sign(t - v) * r * dt);
      cam.pan = to(cam.pan, g.pan, g.sp); cam.tilt = to(cam.tilt, g.tilt, g.st);
      if (cam.pan === g.pan && cam.tilt === g.tilt) cam.goal = null;
    }
    if (!cam.motion || !cam.vel) return;
    cam.pan += cam.vel.pan * dt; cam.tilt += cam.vel.tilt * dt; cam.zoom = Math.max(0, cam.zoom + cam.vel.zoom * dt);
  }, 20);
  cam.close = () => { clearInterval(mover); for (const s of cam.sockets) s.destroy(); visca.close(); web.close(); };
  cam.dropConnections = () => { for (const s of cam.sockets) s.destroy(); };
  return cam;
}
