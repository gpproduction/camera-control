// Camera Control web app: a small server for the production Mac. It talks to the cameras
// (VISCA over TCP for moves, the camera's HTTP commands for tracking and pictures) and
// serves the operator page in public/. No npm packages needed: `node server.js`.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Visca } from "./lib/visca.js";
import { cameraGet } from "./lib/http.js";
import { getPassword, setPassword, deletePassword, accessKey, sameKey } from "./lib/secrets.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = process.env.CAMERA_CONTROL_CONFIG || path.join(here, "config.json");
const PORT = Number(process.env.PORT || 8080);
// Only this Mac can open the page unless HOST says otherwise (SECURITY.md). Opened to the
// network (HOST=0.0.0.0), every API request must carry the access key.
const HOST = process.env.HOST || "127.0.0.1";
const LAN = !["127.0.0.1", "localhost", "::1"].includes(HOST);
const KEY = LAN ? accessKey(path.join(here, ".access-key")) : null;
const FIRST_SHOT_PRESET = 10; // camera preset slots we use for saved shots start here

// ---------- config ----------

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG, "utf8")); }
  catch { return { cameras: [] }; }
}
let config = loadConfig();
function saveConfig() {
  fs.writeFileSync(CONFIG + ".tmp", JSON.stringify(config, null, 2), { mode: 0o600 });
  fs.renameSync(CONFIG + ".tmp", CONFIG);
}

// ---------- cameras ----------

const live = new Map(); // id -> { cam, visca, tracking, lastTrackReply, driveTimer }
const log = [];
function note(s) { log.unshift(`${new Date().toLocaleTimeString()}  ${s}`); log.length = Math.min(log.length, 100); console.log(s); }

async function startCameras() {
  for (const l of live.values()) l.visca.close();
  live.clear();
  let moved = false;
  for (const cam of config.cameras) {
    cam.shots ??= [];
    // An older or hand-written config may hold a password: move it into the Keychain.
    if (cam.login?.pass) { await setPassword(cam.id, cam.login.pass); cam.user = cam.login.user; moved = true; }
    if (cam.login) { cam.user ??= cam.login.user; delete cam.login; moved = true; }
    const login = cam.user ? { user: cam.user, pass: (await getPassword(cam.id)) ?? "" } : null;
    const visca = new Visca({ host: cam.host, port: cam.viscaPort ?? 5678, name: cam.name });
    visca.on("state", (on, why) => note(`${cam.name}: ${on ? "connected" : `disconnected (${why})`}`));
    live.set(cam.id, { cam, login, visca, tracking: null, lastTrackReply: null, driveTimer: null });
  }
  if (moved) saveConfig();
}
await startCameras();

function camOr404(id, res) {
  const l = live.get(id);
  if (!l) send(res, 404, { error: `No camera "${id}".` });
  return l;
}

// The camera's own auto tracking. The Move 4K manual documents ptzctrl.cgi; PTZOptics'
// joystick guide uses param.cgi. Try the documented one first and remember which answered.
const TRACK_COMMANDS = [
  (on) => `/cgi-bin/ptzctrl.cgi?post_image_value&autotrack&${on ? 2 : 3}`,
  (on) => `/cgi-bin/param.cgi?set_overlay&autotracking&${on ? "on" : "off"}`,
];
async function setTracking(l, on) {
  const order = l.cam.trackCommand != null ? [l.cam.trackCommand, ...TRACK_COMMANDS.keys()] : [...TRACK_COMMANDS.keys()];
  const tried = [];
  for (const i of [...new Set(order)]) {
    const p = TRACK_COMMANDS[i](on);
    try {
      const r = await cameraGet(l.cam.host, p, l.login, 4000, l.cam.httpPort ?? 80);
      tried.push({ path: p, status: r.status, body: r.body.toString("utf8").slice(0, 200) });
      if (r.status === 200) {
        l.tracking = on;
        if (l.cam.trackCommand !== i) { l.cam.trackCommand = i; saveConfig(); }
        note(`${l.cam.name}: tracking ${on ? "on" : "off"} (${p} → 200)`);
        l.lastTrackReply = tried;
        return { ok: true, tried };
      }
    } catch (e) { tried.push({ path: p, error: e.message }); }
  }
  l.lastTrackReply = tried;
  note(`${l.cam.name}: couldn't turn tracking ${on ? "on" : "off"}: ${JSON.stringify(tried)}`);
  return { ok: false, tried };
}

/** Waits until the camera stops moving (two position reads in a row match), up to `ms`. */
async function settle(visca, ms = 8000) {
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 300));
    const p = await visca.position();
    if (p && last && p.pan === last.pan && p.tilt === last.tilt && p.zoom === last.zoom) return true;
    last = p;
  }
  return false;
}

// ---------- HTTP ----------

function send(res, status, body, type = "application/json") {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
}
async function readBody(req) {
  let s = "";
  for await (const c of req) { s += c; if (s.length > 1e5) break; }
  try { return s ? JSON.parse(s) : {}; } catch { return {}; }
}
const publicCam = (l) => ({
  id: l.cam.id, name: l.cam.name, host: l.cam.host, online: l.visca.online,
  tracking: l.tracking, shots: l.cam.shots.map((s) => ({ name: s.name, preset: s.preset })),
  hasLogin: !!l.login?.user,
});

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" };

const routes = {
  "GET /api/state": () => ({ cameras: [...live.values()].map(publicCam), log: log.slice(0, 30) }),

  // Joystick: the page re-sends while held. If it stops hearing from the page (tab closed,
  // network dropped), the camera stops by itself after 600 ms.
  "POST /api/cam/:id/drive": (l, b) => {
    const pan = Math.max(-1, Math.min(1, Number(b.pan) || 0)), tilt = Math.max(-1, Math.min(1, Number(b.tilt) || 0));
    l.visca.drive(pan, tilt);
    clearTimeout(l.driveTimer);
    if (pan || tilt) l.driveTimer = setTimeout(() => l.visca.stop(), 600);
    return { ok: true };
  },
  "POST /api/cam/:id/zoom": (l, b) => {
    const v = Math.max(-1, Math.min(1, Number(b.v) || 0));
    l.visca.zoom(v);
    clearTimeout(l.zoomTimer);
    if (v) l.zoomTimer = setTimeout(() => l.visca.zoom(0), 600);
    return { ok: true };
  },
  "POST /api/cam/:id/stop": (l) => { l.visca.stop(); l.visca.zoom(0); return { ok: true }; },
  "POST /api/cam/:id/home": (l) => { l.visca.home(); return { ok: true }; },
  "POST /api/cam/:id/focus": (l) => { l.visca.focusOnce(); return { ok: true }; },
  "GET /api/cam/:id/position": async (l) => ({ position: await l.visca.position() }),

  "POST /api/cam/:id/tracking": async (l, b) => setTracking(l, !!b.on),

  // Saved shots live in the camera's own presets, so recalls are exact and fast.
  "POST /api/cam/:id/shot/save": (l, b) => {
    const name = String(b.name || "").trim().slice(0, 40);
    if (!name) return { ok: false, error: "Give the shot a name." };
    let s = l.cam.shots.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!s) {
      const used = new Set(l.cam.shots.map((x) => x.preset));
      let n = FIRST_SHOT_PRESET; while (used.has(n)) n++;
      s = { name, preset: n };
      l.cam.shots.push(s);
    }
    l.visca.store(s.preset);
    saveConfig();
    note(`${l.cam.name}: saved shot "${s.name}" as preset ${s.preset}`);
    return { ok: true, shot: s };
  },
  "POST /api/cam/:id/shot/delete": (l, b) => {
    l.cam.shots = l.cam.shots.filter((x) => x.name !== b.name);
    saveConfig();
    return { ok: true };
  },
  // Recall a shot. With follow: true, turn the camera's tracking off first (so it doesn't
  // fight the move), go to the shot, wait for the camera to stop, then turn tracking on:
  // the camera picks up whoever the shot framed.
  "POST /api/cam/:id/shot/recall": async (l, b) => {
    const s = l.cam.shots.find((x) => x.name === b.name);
    if (!s) return { ok: false, error: `No shot "${b.name}".` };
    if (b.follow && l.tracking !== false) await setTracking(l, false);
    l.visca.recall(s.preset);
    note(`${l.cam.name}: recall "${s.name}"${b.follow ? " and follow" : ""}`);
    if (!b.follow) return { ok: true };
    const settled = await settle(l.visca);
    const t = await setTracking(l, true);
    return { ok: t.ok, settled, tried: t.tried };
  },

  // Setup. The camera password is stored only in config.json on this Mac and never sent back.
  "GET /api/setup": () => ({ cameras: config.cameras.map((c) => ({ id: c.id, name: c.name, host: c.host, viscaPort: c.viscaPort ?? 5678, user: c.user ?? "", hasPassword: !!live.get(c.id)?.login?.pass })) }),
  "POST /api/setup": async (_, b) => {
    const old = new Map(config.cameras.map((c) => [c.id, c]));
    const next = [];
    for (const [i, c] of (b.cameras || []).filter((c) => c.host).entries()) {
      const prev = old.get(c.id) || {};
      const id = c.id || `cam${Date.now().toString(36)}${i}`;
      if (c.password) await setPassword(id, String(c.password));
      next.push({ ...prev, id, name: String(c.name || `Cam ${i + 1}`).slice(0, 40), host: String(c.host).trim(),
                  viscaPort: Number(c.viscaPort) || 5678, httpPort: Number(c.httpPort) || prev.httpPort || 80,
                  user: c.user ? String(c.user) : undefined, shots: prev.shots ?? [] });
    }
    for (const id of old.keys()) if (!next.some((c) => c.id === id)) await deletePassword(id);
    config.cameras = next;
    saveConfig();
    await startCameras();
    return { ok: true };
  },

  // Diagnostics: which of the camera's HTTP commands answer, with this login.
  "GET /api/cam/:id/check": async (l) => {
    const out = {};
    for (const p of ["/snapshot.jpg", "/cgi-bin/param.cgi?get_device_conf"]) {
      try { const r = await cameraGet(l.cam.host, p, l.login, 4000, l.cam.httpPort ?? 80); out[p] = { status: r.status, bytes: r.body.length, type: r.headers["content-type"] }; }
      catch (e) { out[p] = { error: e.message }; }
    }
    return { visca: l.visca.online, position: await l.visca.position(), http: out, lastTracking: l.lastTrackReply };
  },
};

async function snapshot(l, res) {
  try {
    const r = await cameraGet(l.cam.host, "/snapshot.jpg", l.login, 3000, l.cam.httpPort ?? 80);
    if (r.status !== 200) return send(res, 502, { error: `Camera answered ${r.status} for its picture.` });
    send(res, 200, r.body, r.headers["content-type"] || "image/jpeg");
  } catch (e) { send(res, 504, { error: e.message }); }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const parts = url.pathname.split("/").filter(Boolean);
  try {
    if (parts[0] === "api") {
      if (KEY && !sameKey(req.headers["x-access-key"] || url.searchParams.get("key"), KEY)) return send(res, 401, { error: "Access key needed." });
      if (parts[1] === "cam" && parts[3] === "snapshot" && req.method === "GET") {
        const l = camOr404(parts[2], res); if (l) await snapshot(l, res); return;
      }
      const key = `${req.method} /api/${parts[1] === "cam" ? `cam/:id/${parts.slice(3).join("/")}` : parts.slice(1).join("/")}`;
      const fn = routes[key];
      if (!fn) return send(res, 404, { error: "Not found" });
      const body = req.method === "POST" ? await readBody(req) : {};
      if (parts[1] === "cam") { const l = camOr404(parts[2], res); if (!l) return; return send(res, 200, await fn(l, body)); }
      return send(res, 200, await fn(null, body));
    }
    // Static files from public/.
    const file = path.join(here, "public", url.pathname === "/" ? "index.html" : path.normalize(url.pathname));
    if (!file.startsWith(path.join(here, "public"))) return send(res, 403, "Forbidden", "text/plain");
    fs.readFile(file, (err, data) => err ? send(res, 404, "Not found", "text/plain") : send(res, 200, data, MIME[path.extname(file)] || "application/octet-stream"));
  } catch (e) {
    note(`Error on ${req.method} ${url.pathname}: ${e.message}`);
    send(res, 500, { error: e.message });
  }
});

// Never leave a camera moving when the server stops.
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { for (const l of live.values()) { l.visca.stop(); l.visca.zoom(0); } setTimeout(() => process.exit(0), 200); });

server.listen(PORT, HOST, () => {
  note(`Camera Control running: open http://localhost:${PORT}`);
  if (LAN) console.log(`Open to other devices on the network. Link for them (keep it private): http://<this Mac's address>:${PORT}/#key=${KEY}`);
  else note("Only this Mac can open it. To allow other devices, start with HOST=0.0.0.0 (see README).");
});
