// Camera Control web app: a small server for the production Mac. It talks to the cameras
// (VISCA over TCP for moves, the camera's HTTP commands for tracking and pictures) and
// serves the operator page in public/. No npm packages needed: `node server.js`.

import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { Visca } from "./lib/visca.js";
import { cameraGet, cameraRequest } from "./lib/http.js";
import { getPassword, setPassword, deletePassword, accessKey, sameKey, Access } from "./lib/secrets.js";
import { VideoFeed, findFfmpeg, fullFrame } from "./lib/video.js";
import { Vendor } from "./lib/vendor.js";
import { Atem } from "./lib/atem.js";
import { NdiTally } from "./lib/ndi-tally.js";
import { Obs } from "./lib/obs.js";
import { Pco, okPhoto } from "./lib/pco.js";
import { Backstage, leadersOf } from "./lib/backstage.js";
import { Chat } from "./lib/chat.js";
import { HyperDeck, findHyperDecks } from "./lib/hyperdeck.js";
import { ensureCerts } from "./lib/tls.js";
import { easePan } from "./lib/ease.js";
import { AutoSwitch, AUTO_DEFAULTS, cleanAutoSettings } from "./lib/autoswitch.js";
import { ProPresenter } from "./lib/propresenter.js";
import { Vision } from "./lib/vision.js";
import { HoldTracker } from "./lib/tracker.js";
import { GrayPipe, measureVideoLag } from "./lib/lagtest.js";
import { keep, RESTART } from "./lib/keeper.js";
import { execFile } from "node:child_process";

// `node server.js` first becomes the keeper (lib/keeper.js), which runs the real server as its child
// and restarts it after an update. The child (CC_CHILD=1) carries on below.
if (!process.env.CC_CHILD && !process.env.CAMERA_CONTROL_NO_KEEPER) await keep();

const here = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = process.env.CAMERA_CONTROL_CONFIG || path.join(here, "config.json");
const PORT = Number(process.env.PORT || 8080);
// Only this Mac can open the page unless HOST says otherwise (SECURITY.md). Opened to the
// network (HOST=0.0.0.0), every API request must carry the access key.
const HOST = process.env.HOST || "127.0.0.1";
const LAN = !["127.0.0.1", "localhost", "::1"].includes(HOST);
// https beside http (lib/tls.js): same pages and API, on HTTPS_PORT, with this Mac's own certificate.
// Changes at every start: open pages reload themselves when it does (after an Update).
const BOOT = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 8443);
let tls = null, tlsError = null;
if (!process.env.CAMERA_CONTROL_NO_HTTPS) {
  try { tls = ensureCerts(process.env.CAMERA_CONTROL_CERTS || path.join(here, "certs")); }
  catch (e) { tlsError = e.message; }
}
const ACCESS_DIR = process.env.CAMERA_CONTROL_ACCESS_DIR || here; // tests use their own
const KEY = LAN ? accessKey(path.join(ACCESS_DIR, ".access-key")) : null;
// Operators can sign in with a password instead of the key (set in Setup, or `npm run password`).
const access = new Access(ACCESS_DIR);
const FIRST_SHOT_PRESET = 10; // camera preset slots we use for saved shots start here
const FFMPEG = process.env.CAMERA_CONTROL_NO_VIDEO ? null : findFfmpeg();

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
// The log (Setup → Status). Kept in log.json so it survives restarts (Dec 8). Entries are
// { t, s, drop }: drop marks a connection that went away or came back by itself, i.e. not because
// Camera Control was starting or restarting for an update (user, Dec 8: "a red dot when something
// disconnects and reconnects that doesn't have to do with the app updating"). A link's first connect
// after start isn't one; losing it after that is, and so is getting it back.
const LOG_FILE = process.env.CAMERA_CONTROL_LOG || path.join(path.dirname(CONFIG), "log.json");
const log = (() => { try { const a = JSON.parse(fs.readFileSync(LOG_FILE, "utf8")); return Array.isArray(a) ? a.filter((e) => e && e.s).slice(0, 300) : []; } catch { return []; } })();
let logSave = null;
const links = new Map(); // link name -> { up, dropped }
let quitting = false; // Camera Control is stopping: what goes away now is ours
function note(s, o = {}) {
  let drop = !!o.drop && !quitting;
  if (o.link && (o.quiet || quitting)) links.delete(o.link);
  else if (o.link) {
    const k = links.get(o.link) ?? { up: false, seen: false, dropped: false };
    if (o.up) { if (k.dropped) drop = true; k.dropped = false; k.up = true; k.seen = true; }
    else if (k.up) { drop = true; k.dropped = true; k.up = false; }
    links.set(o.link, k);
  }
  log.unshift({ t: new Date().toISOString(), s, ...(drop ? { drop: true } : {}), ...(o.start ? { start: true } : {}) });
  log.length = Math.min(log.length, 300);
  console.log(s);
  clearTimeout(logSave);
  logSave = setTimeout(() => fs.writeFile(LOG_FILE, JSON.stringify(log), () => {}), 1000);
  logSave.unref?.();
}
function flushLog() { clearTimeout(logSave); try { fs.writeFileSync(LOG_FILE, JSON.stringify(log)); } catch {} }
// Why this start: an update leaves a marker just before it restarts; the keeper says when it
// restarted the server after it stopped by itself.
{
  const marker = path.join(here, ".restarting");
  let why = "Camera Control started";
  try { if (Date.now() - fs.statSync(marker).mtimeMs < 180000) why = `Camera Control restarted for an update`; fs.unlinkSync(marker); } catch {}
  if (process.env.CC_START === "crash") note("Camera Control stopped by itself and was started again", { drop: true, start: true });
  else note(why, { start: true });
}

// ---------- ATEM: which input is on program (tally, the Live rule), and the Switcher tab ----------

let atem = null;
function startAtem() {
  atem?.close();
  links.delete("atem"); // a new address or a settings change: its first connect isn't a drop
  atem = null;
  const host = config.atem?.host?.trim();
  if (!host) return;
  atem = new Atem({ host, port: Number(config.atem.port) || 9910 });
  let lostAt = 0;
  atem.on("state", (on, why) => {
    const back = on && lostAt ? ` (back after ${Math.round((Date.now() - lostAt) / 1000)} s)` : "";
    lostAt = on ? 0 : Date.now();
    note(`ATEM ${host}: ${on ? "connected" + back : `not answering${why ? ` (${why})` : ""}`}`, { link: "atem", up: on }); updateTally();
    if (!on) autoSwitch?.stop("the ATEM stopped answering");
  });
  atem.on("tally", updateTally);
}
const onLive = (l) => !!(atem?.online && l.cam.atemInput && atem.isLive(l.cam.atemInput));
const onPreview = (l) => !!(atem?.online && l.cam.atemInput && atem.isPreview(l.cam.atemInput));
// Tally: over NDI when it can (red on program, green on preview). Until NDI has found the
// camera, the camera's VISCA tally command instead (lights its Standby light green on program).
const ndiTally = process.env.CAMERA_CONTROL_NO_NDI ? null : new NdiTally(path.join(here, "native"), (m) => note(m));
// Person detection on this Mac for Mac Vision tracking (Dec 20): built and started on first use.
const vision = new Vision(path.join(here, "native"), (m) => note(m));
ndiTally?.start();
if (ndiTally) ndiTally.onSource = () => updateTally(); // switch from the VISCA fallback
const tallyTests = new Map(); // camera id -> { program, preview } while testing
function updateTally() {
  for (const l of live.values()) {
    if (!l.cam.atemInput && !tallyTests.has(l.cam.id)) continue;
    const off = l.cam.tally === false && !tallyTests.has(l.cam.id);
    const t = off ? { program: false, preview: false } : tallyTests.get(l.cam.id) ?? { program: onLive(l), preview: onPreview(l) };
    const viaNdi = !!(ndiTally && ndiTally.sources.has(l.cam.host));
    ndiTally?.set(l.cam.host, t.program, t.preview);
    const visca = !viaNdi && t.program;
    if (visca !== !!l.viscaTally) { if (l.visca.tally(visca)) l.viscaTally = visca; }
  }
}

async function startCameras() {
  for (const l of live.values()) { l.visca.close(); l.video?.close(); }
  live.clear();
  let moved = false;
  for (const cam of config.cameras) {
    cam.shots ??= [];
    // An older or hand-written config may hold a password: move it into the Keychain.
    if (cam.login?.pass) { await setPassword(cam.id, cam.login.pass); cam.user = cam.login.user; moved = true; }
    if (cam.login) { cam.user ??= cam.login.user; delete cam.login; moved = true; }
    const login = cam.user ? { user: cam.user, pass: (await getPassword(cam.id)) ?? "" } : null;
    const visca = new Visca({ host: cam.host, port: cam.viscaPort ?? 5678, name: cam.name });
    visca.on("state", (on, why) => note(`${cam.name}: ${on ? "connected" : `disconnected (${why})`}`, { link: `cam:${cam.id}`, up: on, quiet: why === "closed by app" }));
    let video = null;
    if (FFMPEG) {
      try { video = new VideoFeed({ ffmpeg: FFMPEG, host: cam.host, port: cam.rtspPort ?? 554, path: cam.rtspPath ?? "/1", note: (m, o) => note(`${cam.name}: ${m}`, o) }); }
      catch (e) { note(`${cam.name}: no live video (${e.message})`); }
    }
    live.set(cam.id, { cam, login, visca, video, tracking: null, lastTrackReply: null, driveTimer: null });
  }
  if (moved) saveConfig();
}
await startCameras();
startAtem();
const vendor = new Vendor(path.join(here, "vendor"), note);
if (!process.env.CAMERA_CONTROL_NO_DOWNLOAD && !vendor.ready()) vendor.fetchAll();
note(FFMPEG ? `Live video: using ${FFMPEG}` : "Live video off: ffmpeg not found (brew install ffmpeg). Showing still pictures instead.");

function camOr404(id, res) {
  const l = live.get(id);
  if (!l) send(res, 404, { error: `No camera "${id}".` });
  return l;
}

async function setTrackSettings(l, b, { remember = true } = {}) {
  const allowed = {
    trackingZoomLevel: ["closeup", "mediumshot", "longshot", "dynamic"],
    verticalComposition: ["top", "center", "bottom"],
    horizontalComposition: ["left", "center", "right"],
    tiltLock: ["on", "off"],
    boundingBoxes: ["off", "select-target", "multi-target"],
    trackMode: ["tracking", "autoframe", "off"],
    trackingSensitivity: ["low", "medium", "high"],
    lossPosition: ["now", "home"],
  };
  const change = {};
  for (const [k, v] of Object.entries(b || {})) if (allowed[k]?.includes(v) || (k === "lossPosition" && /^\d{1,3}$/.test(String(v)))) change[k] = String(v);
  if (!Object.keys(change).length) return { ok: false, error: "Nothing to change." };
  const now = await cameraRequest(l.cam.host, "/api/v1/control/track", l.login, { port: l.cam.httpPort ?? 80 });
  if (now.status !== 200) return { ok: false, error: `Camera answered ${now.status} reading its tracking settings.` };
  let current; try { current = JSON.parse(now.body.toString("utf8")); } catch { return { ok: false, error: "Camera's answer wasn't JSON." }; }
  // Target lost → stay where it is (Dec 13: it was "0", preset 0, so when Pastor Josh walked off after
  // the Message the camera turned away from the stage on air). Put back whenever tracking starts,
  // unless the camera has its own choice in config (cam.lossPosition).
  const lossWant = l.cam.lossPosition ?? "now";
  if (change.trackMode && change.trackMode !== "off" && !("lossPosition" in change) && current.lossPosition !== lossWant) change.lossPosition = lossWant;
  const next = { ...current, ...change };
  const r = await cameraRequest(l.cam.host, "/api/v1/control/track", l.login, { port: l.cam.httpPort ?? 80, method: "POST", json: next });
  note(`${l.cam.name}: tracking settings ${JSON.stringify(change)} → ${r.status}`);
  if (r.status !== 200) return { ok: false, error: `Camera answered ${r.status}: ${r.body.toString("utf8").slice(0, 200)}` };
  if (change.trackMode) l.tracking = change.trackMode !== "off";
  if (change.trackingSensitivity) l.sensitivity = change.trackingSensitivity;
  // Remember the framing the operator chose. The Move 4K resets vertical composition to
  // Center whenever the tracking zoom level changes (seen Dec 3), so put it back after.
  const KEEP = ["verticalComposition", "horizontalComposition", "tiltLock"];
  const prefs = (l.cam.trackPrefs ??= { verticalComposition: "top" });
  let prefsChanged = false;
  if (remember) for (const k of KEEP) if (change[k] && prefs[k] !== change[k]) { prefs[k] = change[k]; prefsChanged = true; }
  if (prefsChanged) saveConfig();
  if (change.trackingZoomLevel) {
    const back = await cameraRequest(l.cam.host, "/api/v1/control/track", l.login, { port: l.cam.httpPort ?? 80 });
    let after = null; try { after = JSON.parse(back.body.toString("utf8")); } catch {}
    const fix = {};
    for (const k of KEEP) { const want = change[k] ?? prefs[k]; if (want && after && after[k] !== want) fix[k] = want; }
    if (after && Object.keys(fix).length) {
      const r2 = await cameraRequest(l.cam.host, "/api/v1/control/track", l.login, { port: l.cam.httpPort ?? 80, method: "POST", json: { ...after, ...fix } });
      note(`${l.cam.name}: camera reset ${Object.keys(fix).join(", ")}; put back ${JSON.stringify(fix)} → ${r2.status}`);
      return { ok: true, settings: { ...after, ...fix } };
    }
  }
  return { ok: true, settings: next };
}

/** Follow whoever is framed now, keeping the zoom (Keep zoom) with Top framing. Tilt Lock only
 *  when asked: the page turns it on if, after a moment, the camera let the headroom grow. */
async function followHere(l, { tiltLock = false, name = null } = {}) {
  await setTrackSettings(l, { trackingZoomLevel: "dynamic", tiltLock: tiltLock ? "on" : "off", verticalComposition: "top" }, { remember: false }).catch(() => {});
  const t = await setTracking(l, true);
  if (t.ok) l.following = name;
  return t;
}

// The camera's own auto tracking, on and off.
// First choice: the settings call the camera's own web page uses (/api/v1/control/track,
// trackMode). It changes nothing on the video output.
// Fallback: the CGI command in the Move 4K manual (ptzctrl.cgi autotrack). That one opens
// the camera's on-screen menu on the SDI/HDMI output, so right after it the app sends the
// VISCA "menu off" command to close it again.
const TRACK_CGI = (on) => `/cgi-bin/ptzctrl.cgi?post_image_value&autotrack&${on ? 2 : 3}`;
async function setTracking(l, on) {
  // Mac Vision tracking: ours, not the camera's. Falls back to the camera's own tracking (with a
  // note) when the helper can't run, so Track never silently does nothing.
  if (on && trackerKind(l) === "mac") {
    if (l.tracking) await setTrackSettings(l, { trackMode: "off" }).catch(() => {});
    if (l.tracking) { l.tracking = false; await trackingStopped(l).catch(() => {}); }
    if (await vision.start()) { holdOf(l).start(); return { ok: true, mac: true }; }
    note(`${l.cam.name}: Mac Vision isn't available (${vision.state}); using the camera's own tracking`);
  }
  if (!on && l.hold?.running) { l.hold.stop(); if (!l.tracking) { l.following = null; return { ok: true, mac: true }; } }
  const tried = [];
  const viaApi = await setTrackSettings(l, { trackMode: on ? "tracking" : "off" }).catch((e) => ({ ok: false, error: e.message }));
  tried.push({ path: "/api/v1/control/track", ok: viaApi.ok, error: viaApi.error });
  if (viaApi.ok) {
    l.tracking = on;
    if (!on) l.following = null;
    l.lastTrackReply = tried;
    // Turning tracking off takes the camera a moment, and it ignores move commands until it's
    // done (Dec 4: a Go right after tracking off didn't move at all). Wait for it to say off.
    if (!on) await trackingStopped(l);
    return { ok: true, tried };
  }
  try {
    const r = await cameraGet(l.cam.host, TRACK_CGI(on), l.login, 4000, l.cam.httpPort ?? 80);
    l.visca.menuOff();
    setTimeout(() => l.visca.menuOff(), 400);
    tried.push({ path: TRACK_CGI(on), status: r.status });
    if (r.status === 200) {
      l.tracking = on;
      note(`${l.cam.name}: tracking ${on ? "on" : "off"} (fallback command; menu closed)`);
      l.lastTrackReply = tried;
      return { ok: true, tried };
    }
  } catch (e) { tried.push({ path: TRACK_CGI(on), error: e.message }); }
  l.lastTrackReply = tried;
  note(`${l.cam.name}: couldn't turn tracking ${on ? "on" : "off"}: ${JSON.stringify(tried)}`);
  return { ok: false, tried };
}

async function trackingStopped(l, ms = 2500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await cameraRequest(l.cam.host, "/api/v1/control/track", l.login, { port: l.cam.httpPort ?? 80, timeout: 1500 });
      if (r.status === 200 && JSON.parse(r.body.toString("utf8")).trackMode === "off") break;
    } catch { break; }
    await new Promise((r) => setTimeout(r, 200));
  }
  await settle(l.visca, 1500); // and the head has stopped
  await new Promise((r) => setTimeout(r, 300));
}

/** Moves to a position and checks it got there; sends the move again if the camera didn't
 *  take it (it can ignore one, e.g. just after tracking stops). */
async function moveTo(l, p, fast = false, ms = 10000) {
  goToPosition(l, p, fast);
  let settled = await settle(l.visca, ms);
  const far = (q) => !q || Math.abs(q.pan - int16(p.pan)) > 6 || Math.abs(q.tilt - int16(p.tilt)) > 6 || (p.zoom != null && Math.abs(q.zoom - p.zoom) > 300);
  let here = await l.visca.position();
  if (far(here)) {
    goToPosition(l, p, fast);
    settled = await settle(l.visca, ms);
    here = await l.visca.position();
  }
  return { settled, position: here, arrived: !far(here) };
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

// Zoom creep (see POST zoom): the first 20 % of the zoom control's travel, ~60–500 counts/s.
// Ticks every 40 ms (Dec 8, user: "choppier at slower speeds" at 100 ms: each zoom-to runs at the
// lens's own speed and stops, so 10 steps a second showed as steps; 25 smaller ones blend together).
// Off (Dec 8, user: "way too choppy at that slow speed… set it back to the slowest possible speed that
// looks good"): zoom-to steps look steppy on camera at any tick, so the gentlest zoom is the camera's own
// speed 0 (~675 counts/s, smooth). Set ZOOM_CREEP back to 0.2 to try creeping again.
const ZOOM_CREEP = 0, CREEP_MIN = 60, CREEP_MAX = 500, CREEP_TICK = 40;
// git in the repo (the folder above web/), for updates.
const REPO = path.join(here, "..");
const git = (args, ms = 60000) => new Promise((resolve) => execFile("git", ["-C", REPO, ...args], { timeout: ms, maxBuffer: 1 << 20 }, (err, out, errOut) =>
  resolve({ ok: !err, out: String(err ? (errOut || err.message) : out).trim().slice(0, 2000) })));
async function version(withUpstream = false) {
  const head = await git(["log", "-1", "--format=%h%x09%cI%x09%s"]);
  const [commit, date, subject] = head.ok ? head.out.split("\t") : [null, null, null];
  const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).out || null;
  if (!withUpstream) return { commit, date, subject, branch };
  const list = await git(["log", "--format=%h%x09%s", "HEAD..@{u}"]);
  const lines = list.ok && list.out ? list.out.split("\n") : [];
  return { commit, date, subject, branch, behind: lines.length, new: lines.slice(0, 30).map((l) => { const [c, ...t] = l.split("\t"); return { commit: c, subject: t.join("\t") }; }) };
}
const int16 = (v) => Math.max(-32768, Math.min(32767, Math.round(Number(v) || 0)));
/** A nudge in counts at this zoom: ~2.5% of the picture across (pan) and ~4% down (tilt). Uses
 *  the lens calibration (horizontal field of view per zoom) when there is one. */
function hfovOf(l, zoom) {
  const cal = l.cam.calibration;
  let hfov = 60 / (1 + 19 * Math.pow(Math.max(0, zoom) / 16384, 1.6));
  if (cal?.zooms?.length) {
    const z = [...cal.zooms].sort((a, b) => a.zoom - b.zoom);
    const i = z.findIndex((x) => x.zoom >= zoom);
    if (i === 0) hfov = z[0].hfov;
    else if (i < 0) { const a = z.at(-2) ?? z.at(-1), b = z.at(-1); hfov = a === b ? b.hfov : Math.max(1, b.hfov + (b.hfov - a.hfov) * (zoom - b.zoom) / (b.zoom - a.zoom)); }
    else { const a = z[i - 1], b = z[i]; hfov = a.hfov + (b.hfov - a.hfov) * (zoom - a.zoom) / (b.zoom - a.zoom); }
  }
  return hfov;
}
function nudgeSize(l, zoom) {
  const cal = l.cam.calibration, hfov = hfovOf(l, zoom);
  const pcd = cal?.panCpd ?? 14.4, tcd = cal?.tiltCpd ?? 14.4;
  return { pan: Math.max(1, Math.round(hfov * 0.025 * pcd)), tilt: Math.max(1, Math.round(hfov * 9 / 16 * 0.04 * tcd)) };
}

// ---------- Mac Vision tracking (Dec 20) ----------
// Per camera: cam.tracker "camera" (the PTZ's own tracking, the default) or "mac" (Apple's Vision
// on this Mac + lib/tracker.js: hold still inside the zone, operator-style follow outside it).
// The Setup → Cameras toggle and the switch on Operate both set it.
const trackerKind = (l) => (l.cam.tracker === "mac" ? "mac" : "camera");
function zoneOf(l) {
  const z = l.cam.holdZone ?? {};
  const width = Math.max(0.12, Math.min(0.8, Number(z.width) || 0.35));
  const center = Math.max(0.02 + width / 2, Math.min(0.98 - width / 2, Number(z.center) || 0.5));
  return { center, width };
}
function holdOf(l) {
  l.hold ??= new HoldTracker({
    frame: () => l.video?.latest ?? (process.env.CAMERA_CONTROL_FAKE_FRAME ? Buffer.from("test frame") : null),
    detect: (jpeg) => vision.detect(jpeg),
    drive: (step) => (step ? l.visca.driveSteps(step, 0) : l.visca.driveSteps(0, 0)),
    zone: () => zoneOf(l),
    countsPerPicture: (zoom) => hfovOf(l, zoom) * (l.cam.calibration?.panCpd ?? 14.4),
    zoom: async () => (await l.visca.position())?.zoom ?? null,
    note,
  }, { videoLag: Number(l.cam.videoLag) || undefined });
  return l.hold;
}
// ---------- Moving shots (Dec 16, user: "build back in the shot … from one position to another; use the
// camera's slowest speed option so it's not jittery") ----------
// The Dec 4 version steered every axis on a schedule and crept with zoom-to steps; on camera that looked
// jittery. This one lets the camera do the move itself: an absolute pan/tilt move at its slowest speed
// steps (1 = ~22 counts/s ≈ 1.6°/s, measured Dec 4) and the zoom at its slowest speed (0, ~675–815
// counts/s), stopped when it gets there. Tap once: go to the start (a normal move, off air ideally).
// Tap again at the start: the slow move. Tap while moving: stop.
const MOVE_RATE = { 1: 22, 2: 29, 3: 37 }; // pan/tilt counts per second at speed steps 1–3 (Dec 4 measurements; 2 between)
const moveSpeed = (s) => Math.max(1, Math.min(3, Math.round(Number(s.speed) || 1)));
function moveSeconds(s) {
  if (!s.from || !s.to) return null;
  const r = MOVE_RATE[moveSpeed(s)];
  const pt = Math.max(Math.abs(s.to.pan - s.from.pan), Math.abs(s.to.tilt - s.from.tilt)) / r;
  const z = Math.abs((s.to.zoom ?? 0) - (s.from.zoom ?? 0)) / 675;
  return Math.max(1, Math.round(Math.max(pt, z)));
}
const nearPos = (a, b) => a && b && Math.abs(a.pan - b.pan) <= 40 && Math.abs(a.tilt - b.tilt) <= 40 && Math.abs((a.zoom ?? 0) - (b.zoom ?? 0)) <= 300;
function stopMove(l, why) {
  if (!l.moving) return;
  l.moving = null;
  l.visca.stop(); l.visca.zoomStep(0);
  if (why) note(`${l.cam.name}: moving shot stopped (${why})`);
}
async function runMove(l, s, my) {
  const sp = moveSpeed(s), to = s.to, gone = () => l.easeId !== my || !l.moving;
  l.moving = { name: s.name, phase: "moving" };
  note(`${l.cam.name}: moving shot "${s.name}" (speed ${sp}, about ${moveSeconds(s)} s)`);
  const here = await l.visca.position();
  l.visca.goTo({ pan: int16(to.pan), tilt: int16(to.tilt), zoom: null }, { pan: sp, tilt: sp });
  const dz = (to.zoom ?? here?.zoom ?? 0) - (here?.zoom ?? 0);
  const zdir = Math.abs(dz) > 40 ? Math.sign(dz) : 0;
  if (zdir) l.visca.zoomStep(zdir, 0);
  let zooming = !!zdir;
  const until = Date.now() + (moveSeconds(s) * 1.8 + 10) * 1000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 100));
    if (gone()) { if (zooming) l.visca.zoomStep(0); return; }
    const p = await l.visca.position();
    if (!p) continue;
    // Stop the zoom just short (~0.1 s at speed 0) so it doesn't run past.
    if (zooming && (to.zoom - p.zoom) * zdir <= 70) { l.visca.zoomStep(0); zooming = false; }
    if (!zooming && Math.abs(p.pan - to.pan) <= 2 && Math.abs(p.tilt - to.tilt) <= 2) break;
  }
  if (zooming) l.visca.zoomStep(0);
  if (l.moving?.name === s.name) l.moving = null;
}

function goToPosition(l, p, fast = false) {
  const speed = fast === "smooth" ? { pan: 0x04, tilt: 0x03 } : fast ? { pan: 0x18, tilt: 0x14 } : { pan: 0x10, tilt: 0x0e };
  l.visca.goTo({ pan: int16(p.pan), tilt: int16(p.tilt), zoom: p.zoom == null ? null : Math.max(0, Math.min(0x7fff, Math.round(p.zoom))) }, speed);
}

/** The newest live video frame, or a still from the camera. Waits for a fresh frame (taken
 *  after this call started) when live video is on, so a camera that just moved is seen
 *  where it is now. */
// Thumbnails of place shots (what the camera sees there), for the Shots panel. Kept beside
// config.json in thumbs/ (not in git).
const THUMBS = path.join(path.dirname(CONFIG), "thumbs");
const thumbFile = (l, name) => path.join(THUMBS, `${l.cam.id}-${crypto.createHash("sha256").update(name).digest("hex").slice(0, 16)}.jpg`);
async function captureThumb(l, shot, newerThan = Date.now()) {
  try {
    const pic = await freshPicture(l, newerThan);
    fs.mkdirSync(THUMBS, { recursive: true });
    fs.writeFileSync(thumbFile(l, shot.name), pic.body);
    shot.thumbAt = Date.now();
    saveConfig();
  } catch (e) { note(`${l.cam.name}: couldn't take a picture for "${shot.name}" (${e.message})`); }
}

async function freshPicture(l, newerThan = Date.now()) {
  if (l.video) {
    const keep = { res: { write: () => true, once: () => {}, end: () => {} }, busy: true };
    l.video.clients.add(keep);
    l.video.start();
    try {
      for (let i = 0; i < 60; i++) {
        if (l.video.latest && l.video.latestAt > newerThan) return { body: l.video.latest, type: "image/jpeg" };
        await new Promise((r) => setTimeout(r, 100));
      }
    } finally {
      l.video.clients.delete(keep);
      if (!l.video.clients.size) l.video.stopTimer = setTimeout(() => { if (!l.video.clients.size) l.video.stop(); }, 10000);
    }
  }
  const r = await cameraGet(l.cam.host, "/snapshot.jpg", l.login, 4000, l.cam.httpPort ?? 80);
  if (r.status !== 200) throw new Error(`Camera answered ${r.status} for its picture.`);
  return { body: r.body, type: r.headers["content-type"] || "image/jpeg" };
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
  tracking: l.tracking || !!l.hold?.running, shots: l.cam.shots.map((s) => ({ name: s.name, preset: s.preset, position: s.position ?? s.at ?? null, scanned: !!s.scanned, kind: s.kind ?? "one", members: s.members ?? null, person: s.person ?? null, look: s.look ?? null, size: s.size ?? null, thumb: s.thumbAt ?? null, standIn: s.standIn ?? null,
    ...(s.kind === "move" ? { from: s.from, to: s.to, speed: moveSpeed(s), seconds: moveSeconds(s) } : {}) })),
  moving: l.moving ? { name: l.moving.name, phase: l.moving.phase } : null,
  trackerKind: trackerKind(l), holdZone: zoneOf(l),
  holdState: l.hold?.running ? l.hold.state : null, vision: trackerKind(l) === "mac" ? vision.state : null,
  hasLogin: !!l.login?.user, video: !!l.video, calibration: l.cam.calibration ?? null,
  atemInput: l.cam.atemInput ?? null, live: onLive(l), preview: onPreview(l), tally: l.cam.tally !== false,
  liveGuard: l.cam.liveGuard !== false,
  goSpeed: l.cam.goSpeed ?? "fast",
  framing: l.cam.trackPrefs?.horizontalComposition ?? "center",
  sensitivity: l.sensitivity ?? null,
  power: l.power ?? null,
  following: l.tracking ? l.following ?? null : null,
  closeMode: !!l.cam.trackPrefs?.close,
  lastShot: l.lastShot ?? null,
  trackSize: l.cam.trackPrefs?.close ? "close" : l.trackSize ?? null,
  tiltLock: l.tiltLock ?? null,
  request: l.request && !l.request.claimed ? { id: l.request.id, kind: l.request.kind, name: l.request.name, allowLive: l.request.allowLive } : null,
  looks: (l.cam.looks ?? []).map((x) => ({ name: x.name, color: x.color, at: x.at })),
});

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".crt": "application/x-x509-ca-cert", ".webmanifest": "application/manifest+json", ".wasm": "application/wasm", ".task": "application/octet-stream", ".ttf": "font/ttf", ".txt": "text/plain; charset=utf-8" };

const routes = {
  "GET /api/state": (_, __, req) => ({ boot: BOOT, joysticks: config.joysticks ?? {}, cameras: [...live.values()].map(publicCam), log: log.slice(0, 80),
    autoSwitch: autoSwitch.public(),
    chat: chat.summary(chatStationFor(req)),
    atem: config.atem?.host ? { host: config.atem.host, online: !!atem?.online, product: atem?.product || "", ...(atem?.online ? atem.onAir() : {}) } : null,
    ndiTally: ndiTally ? { state: ndiTally.state, sources: Object.fromEntries(ndiTally.sources) } : null,
    speed: config.ptzSpeed ?? 1,
    access: { network: !!KEY, password: access.hasPassword() },
    https: tls ? { port: HTTPS_PORT, ips: tls.ips, names: tls.names, until: tls.until, fingerprint: tls.fingerprint } : { error: tlsError },
    // For the Setup sidebar's status dots.
    obs: { state: obs.state, set: !!config.obs },
    pco: { set: pcoSet },
    // Where we are in the service (Backstage) and this week's people (Planning Center).
    service: serviceSummary(),
    week: weekSummary(),
    operator: operatorPublic(req),
    switcher: !!(config.atem?.host && config.atem.control !== false),
    detection: vendor.ready() ? "ready" : vendor.pending ? "downloading" : vendor.error ? `unavailable: ${vendor.error}` : "missing" }),
  // How fast the joystick, zoom and arrow keys move the cameras (0.25 slow and fine, 1 normal,
  // 2 fast), as in Churchfront's speed dial. Shared by every browser; the page applies it.
  "POST /api/speed": (_, b) => {
    const v = Math.round(Math.max(0.25, Math.min(2, Number(b.speed) || 1)) * 20) / 20;
    config.ptzSpeed = v; saveConfig();
    return { ok: true, speed: v };
  },
  "POST /api/detection/fetch": async () => { await vendor.fetchAll(); return { ok: vendor.ready(), error: vendor.error }; },

  // Joystick: the page re-sends while held. If it stops hearing from the page (tab closed,
  // network dropped), the camera stops by itself after 600 ms.
  "POST /api/cam/:id/drive": (l, b) => {
    const pan = Math.max(-1, Math.min(1, Number(b.pan) || 0)), tilt = Math.max(-1, Math.min(1, Number(b.tilt) || 0));
    l.visca.drive(pan, tilt);
    clearTimeout(l.driveTimer);
    if (pan || tilt) l.driveTimer = setTimeout(() => l.visca.stop(), 600);
    return { ok: true };
  },
  // Zoom, -1..1. The first CREEP of the travel creeps (Dec 8, user: "zoom much slower"): the camera's
  // slowest speed is ~675 counts/s, so below that we send a zoom-to target a little further every
  // 40 ms (CREEP_TICK; tried at 100 ms on the real camera: even ~15-count steps at ~110 counts/s, focus followed without
  // hunting). Beyond CREEP: the camera's 8 speeds. Stops 0.6 s after the page stops sending.
  "POST /api/cam/:id/zoom": (l, b) => {
    const v = Math.max(-1, Math.min(1, Number(b.v) || 0)), a = Math.abs(v);
    clearTimeout(l.zoomTimer);
    const stopCreep = () => { clearInterval(l.creep?.timer); l.creep = null; };
    if (v && a < ZOOM_CREEP) {
      const rate = CREEP_MIN + (CREEP_MAX - CREEP_MIN) * (a / ZOOM_CREEP), dir = Math.sign(v);
      if (!l.creep || l.creep.dir !== dir) {
        if (!l.creep) l.visca.zoom(0);
        stopCreep();
        const c = l.creep = { dir, rate, target: null, timer: null };
        const max = l.cam.calibration?.zoomMax ?? 16384;
        l.visca.position().then((p) => {
          if (l.creep !== c || !p) return;
          c.target = p.zoom;
          c.timer = setInterval(() => {
            c.target = Math.max(0, Math.min(max, c.target + c.dir * c.rate * CREEP_TICK / 1000));
            const z = Math.round(c.target);
            if (z !== c.sent) { c.sent = z; l.visca.zoomTo(z); }
            if (c.target <= 0 || c.target >= max) stopCreep();
          }, CREEP_TICK);
        });
      } else l.creep.rate = rate;
      l.zoomTimer = setTimeout(stopCreep, 600);
      return { ok: true, creep: Math.round(rate) };
    }
    stopCreep();
    l.visca.zoom(v === 0 ? 0 : Math.sign(v) * (a - ZOOM_CREEP) / (1 - ZOOM_CREEP) || Math.sign(v) * 0.01);
    if (v) l.zoomTimer = setTimeout(() => l.visca.zoom(0), 600);
    return { ok: true };
  },
  "POST /api/cam/:id/stop": (l) => { clearInterval(l.creep?.timer); l.creep = null; l.moving = null; l.visca.stop(); l.visca.zoom(0); return { ok: true }; },
  "POST /api/cam/:id/home": (l) => { l.visca.home(); return { ok: true }; },
  // Focus once = a one-push trigger. On the Move 4K that leaves the lens HOLDING (mode 4, reported
  // as neither auto nor manual) and continuous autofocus never comes back — seen Dec 22: the camera
  // sat soft all morning while the panel said Auto. So after the push settles, put auto back.
  "POST /api/cam/:id/focus": (l) => {
    l.visca.focusOnce();
    setTimeout(async () => {
      try { if (await l.visca.focusMode() === 4) l.visca.setFocusMode(2); } catch {}
    }, 1500);
    return { ok: true };
  },

  // Nudge: one small step, about 2.5% of the picture (from the lens calibration when there is
  // one), so it's the same size on screen zoomed in or out. dir: up | down | left | right | in | out.
  "POST /api/cam/:id/nudge": async (l, b) => {
    const dir = String(b.dir || "");
    const here = await l.visca.position();
    if (!here) return { ok: false, error: `${l.cam.name} isn't answering.` };
    if (dir === "in" || dir === "out") {
      const max = l.cam.calibration?.zoomMax ?? 16384;
      l.visca.zoomTo(Math.max(0, Math.min(max, here.zoom + (dir === "in" ? 1 : -1) * Math.round(max * 0.03))));
      return { ok: true };
    }
    const { pan, tilt } = nudgeSize(l, here.zoom);
    const step = { left: [-pan, 0], right: [pan, 0], up: [0, tilt], down: [0, -tilt] }[dir];
    if (!step) return { ok: false, error: "Which way?" };
    l.visca.nudge(step[0], step[1]);
    return { ok: true, step };
  },

  // Focus by hand (Setup → Operator mode → Manual focus). GET: { mode: "auto" | "manual" }.
  "GET /api/cam/:id/focus-mode": async (l) => {
    const m = await l.visca.focusMode();
    if (m === 4) { // stuck holding after a one-push (IR remote, preset, or an old Once): repair it
      l.visca.setFocusMode(2);
      note(`${l.cam.name}: autofocus was holding after a one-push — set back to auto`);
      return { ok: true, mode: "auto" };
    }
    return { ok: m != null, mode: m === 3 ? "manual" : "auto" };
  },
  "POST /api/cam/:id/focus-mode": async (l, b) => { l.visca.setFocusMode(b.mode === "manual" ? 3 : 2); note(`${l.cam.name}: focus ${b.mode === "manual" ? "manual" : "auto"}`); const m = await l.visca.focusMode(); return { ok: true, mode: m === 3 ? "manual" : "auto" }; },
  // One short focus move: { dir: "near" | "far" } runs ~0.25 s at a slow speed, then stops.
  "POST /api/cam/:id/focus-move": async (l, b) => {
    if (await l.visca.focusMode() !== 3) return { ok: false, error: "Switch focus to Manual first." };
    l.visca.focusMove(b.dir === "near" ? "near" : "far", 2);
    await new Promise((r) => setTimeout(r, Math.max(80, Math.min(600, Number(b.ms) || 250))));
    l.visca.focusMove("stop");
    return { ok: true };
  },

  // Brightness: the camera's exposure compensation (auto exposure stays on), -7..+7, and backlight.
  "GET /api/cam/:id/exposure": async (l) => {
    const [v, bl, ae, on] = [await l.visca.exposure(), await l.visca.backlight(), await l.visca.aeMode(), await l.visca.expCompOn()];
    return { ok: v != null, value: v == null ? null : v - 7, backlight: bl, aeMode: ae, expCompOn: on };
  },
  "POST /api/cam/:id/exposure": async (l, b) => {
    if (b.backlight != null) { l.visca.setBacklight(!!b.backlight); note(`${l.cam.name}: backlight ${b.backlight ? "on" : "off"}`); }
    if (b.value != null || b.step != null) {
      const now = await l.visca.exposure();
      const want = b.value != null ? Number(b.value) : (now ?? 7) - 7 + Math.sign(Number(b.step) || 0);
      l.visca.setExposure(Math.max(-7, Math.min(7, Math.round(want))) + 7);
      note(`${l.cam.name}: brightness ${want > 0 ? "+" : ""}${Math.max(-7, Math.min(7, Math.round(want)))}`);
    }
    await new Promise((r) => setTimeout(r, 150));
    const [v, bl] = [await l.visca.exposure(), await l.visca.backlight()];
    return { ok: v != null, value: v == null ? null : v - 7, backlight: bl };
  },

  // Go speed: how fast the camera travels to a shot. "fast" (default) or "smooth" (a slow move,
  // for going to a shot while it's on Program). Saved per camera.
  "POST /api/cam/:id/go-speed": (l, b) => {
    l.cam.goSpeed = b.speed === "smooth" ? "smooth" : "fast";
    saveConfig();
    return { ok: true, goSpeed: l.cam.goSpeed };
  },
  "GET /api/cam/:id/position": async (l) => ({ position: await l.visca.position() }),

  // Sleep / wake (Setup → Cameras): the camera's standby, so it isn't hunting for focus in a
  // dark room overnight. GET asks the camera; POST { on: false } sleeps, { on: true } wakes.
  "GET /api/cam/:id/power": async (l) => { const p = await l.visca.powerState(); if (p) l.power = p; return { ok: !!p, power: p ?? l.power ?? null }; },
  "POST /api/cam/:id/power": async (l, b) => {
    const on = !!b.on;
    if (!on && onLive(l) && !b.allowLive) return { ok: false, live: true, error: `${l.cam.name} is on Program. Take it off air first, or confirm.` };
    if (!on && l.tracking) await setTracking(l, false).catch(() => {});
    l.visca.power(on);
    note(`${l.cam.name}: ${on ? "waking up" : "going to sleep"}`);
    // Waking takes ~5–30 s: the camera restarts (dropping VISCA, which reconnects by itself),
    // then goes home. Ask until it says so.
    let p = null;
    for (let i = 0; i < (on ? 80 : 10); i++) {
      await new Promise((r) => setTimeout(r, 500));
      p = await l.visca.powerState();
      if (p === (on ? "on" : "standby")) break;
    }
    if (p) l.power = p;
    return { ok: p === (on ? "on" : "standby"), power: p ?? null, error: p === (on ? "on" : "standby") ? null : `${l.cam.name} hasn't said it's ${on ? "awake" : "asleep"} yet. Give it a moment and check again.` };
  },

  // Restart = standby, then on. The wake makes the camera reboot (verified Dec 5: it drops
  // VISCA and is back in ~5–30 s, ending at home), so afterwards it's sent back to where it
  // was pointing. For a camera that's gone odd (deaf tracking, soft focus, stuck lens).
  "POST /api/cam/:id/restart": async (l, b) => {
    if (onLive(l) && !b.allowLive) return { ok: false, live: true, error: `${l.cam.name} is on Program. Take it off air first, or confirm.` };
    if (l.tracking) await setTracking(l, false).catch(() => {});
    const was = await l.visca.position().catch(() => null);
    note(`${l.cam.name}: restarting (off, then on — back in about 30 s)`);
    l.visca.power(false);
    for (let i = 0; i < 12; i++) { await new Promise((r) => setTimeout(r, 500)); if (await l.visca.powerState() === "standby") break; }
    l.visca.power(true);
    let p = null;
    for (let i = 0; i < 90; i++) { await new Promise((r) => setTimeout(r, 500)); p = await l.visca.powerState(); if (p === "on") break; }
    if (p) l.power = p;
    if (p !== "on") return { ok: false, power: p ?? null, error: `${l.cam.name} hasn't come back yet. Give it a moment and check again.` };
    let restored = false;
    if (was) restored = !!(await moveTo(l, was).catch(() => false));
    note(`${l.cam.name}: restarted${restored ? " and back on its shot" : ""}`);
    return { ok: true, power: "on", restored };
  },

  // The Track switch is the operator's word on following (Dec 24): auto switch reads
  // l.followWanted to decide whether a leader move follows (tracking on) or only parks on
  // the shot (tracking off). Only operator actions set it, never auto's own moves.
  "POST /api/cam/:id/tracking": async (l, b) => { l.followWanted = !!b.on; return setTracking(l, !!b.on); },

  // The Live warning on or off for this camera: { on: true | false }. Saved, so it applies to
  // every browser. Off means moves go straight through while the camera is on program.
  "POST /api/cam/:id/live-guard": (l, b) => {
    l.cam.liveGuard = b.on !== false;
    saveConfig();
    note(`${l.cam.name}: Live warning ${l.cam.liveGuard ? "on" : "off"}`);
    return { ok: true, liveGuard: l.cam.liveGuard };
  },

  // Try the tally light for a few seconds: { color: "red" | "green" | "off" }.
  "POST /api/cam/:id/tally-test": (l, b) => {
    if (!ndiTally) return { ok: false, error: "NDI tally is off." };
    tallyTests.set(l.cam.id, { program: b.color === "red", preview: b.color === "green" });
    updateTally();
    clearTimeout(l.tallyTestTimer);
    l.tallyTestTimer = setTimeout(() => { tallyTests.delete(l.cam.id); updateTally(); }, Math.min(15000, Number(b.ms) || 5000));
    return { ok: true, state: ndiTally.state, source: ndiTally.sources.get(l.cam.host) ?? null };
  },

  // The camera's own tracking settings (shot size, composition, Tilt Lock, who to follow).
  // The Move 4K's web page uses /api/v1/control/track; it isn't in PTZOptics' published
  // docs, so this reads it first and only changes the fields asked for.
  "GET /api/cam/:id/track-settings": async (l) => {
    const r = await cameraRequest(l.cam.host, "/api/v1/control/track", l.login, { port: l.cam.httpPort ?? 80 });
    if (r.status !== 200) return { ok: false, error: `Camera answered ${r.status}.` };
    try { return { ok: true, settings: JSON.parse(r.body.toString("utf8")) }; } catch { return { ok: false, error: "Camera's answer wasn't JSON." }; }
  },
  "POST /api/cam/:id/track-settings": async (l, b, req) => {
    if (b && "horizontalComposition" in b && isLocked(req) && !operatorPublic(req).allow.framing) {
      delete b.horizontalComposition;
      if (Object.keys(b).length === 0) return { ok: false, operator: true, error: "Tracking framing is off in operator mode." };
    }
    if (b && "trackingSensitivity" in b && isLocked(req) && !operatorPublic(req).allow.sensitivity) {
      delete b.trackingSensitivity;
      if (Object.keys(b).length === 0) return { ok: false, operator: true, error: "Tracking sensitivity is off in operator mode." };
    }
    return setTrackSettings(l, b);
  },


  // Straight to a position in the camera's own counts (Stage Scan and calibration use this).
  // With wait: true, answers once the camera has stopped, with where it ended up.
  // Hold inside lines re-centres with an eased pan (lib/ease.js): ramps up, slows down, lands.
  // Any other move from the page cancels it (see the MOVES wrapper below).
  // Joystick settings per stick model (Setup → Joystick, joysetup.js): what each axis, button and
  // hat direction does. Shared by every computer; locked browsers can't change them.
  "POST /api/joysticks": (_, b) => {
    const id = String(b.id || "").slice(0, 200);
    if (!id) return { ok: false, error: "No joystick." };
    config.joysticks ??= {};
    if (b.map == null) delete config.joysticks[id];
    else {
      const roles = ["none", "pan", "tilt", "zoom", "speed", "hat"], act = (a) => (/^(none|track|stop|safe|nudge(Left|Right|Up|Down|In|Out)|shot[1-8])$/.test(a) ? a : "none");
      const m = b.map;
      config.joysticks[id] = {
        axes: (Array.isArray(m.axes) ? m.axes : []).slice(0, 32).map((a) => ({ role: roles.includes(a?.role) ? a.role : "none", invert: !!a?.invert })),
        buttons: (Array.isArray(m.buttons) ? m.buttons : []).slice(0, 64).map(act),
        hat: Object.fromEntries(["up", "down", "left", "right"].map((d) => [d, act(m.hat?.[d] ?? "none")])),
      };
    }
    saveConfig();
    return { ok: true, joysticks: config.joysticks };
  },
  // Updates (Dec 8, user: "a way for you to auto update from Claude"): which version is running,
  // what's new on GitHub, and update = git pull, then the keeper restarts Camera Control into it.
  // Refused while a camera is on Program (a restart drops tally and the Switcher for a few seconds)
  // unless forced; a Setup route, so locked browsers can't.
  // Before Dec 8 the log lived only in memory; the menu-bar app's output file (camera-control.log)
  // has everything since it was set up. Setup → Status → "Older" shows its end, without the noise.
  "GET /api/log/older": () => {
    const file = path.join(here, "camera-control.log");
    let text = "";
    try {
      const fd = fs.openSync(file, "r"), size = fs.fstatSync(fd).size, n = Math.min(size, 4 << 20), buf = Buffer.alloc(n);
      fs.readSync(fd, buf, 0, n, size - n); fs.closeSync(fd);
      text = buf.toString("utf8");
      if (n < size) text = text.slice(text.indexOf("\n") + 1); // drop the partial first line
    } catch { return { ok: false, error: "No older log on this Mac (it's kept only when Camera Control runs from the menu-bar app)." }; }
    const noise = /\[menu bar\] status|Error opening input|^Open to other devices|^Operators can also sign in|Link for them|^\s*$/;
    const lines = text.split("\n").filter((l) => !noise.test(l)).map((l) => l.slice(0, 300));
    const out = [];
    const retry = /video: ffmpeg stopped|no pictures/;
    for (const l of lines) {
      const last = out.at(-1);
      if (last && retry.test(l) && retry.test(last.s)) { last.n = (last.n || 1) + 1; continue; } // one line per outage
      out.push({ s: l });
    }
    return { ok: true, lines: out.slice(-600).map((e) => ({ s: e.n ? `${e.s.slice(0, 120)}… (×${e.n}, retrying every few seconds)` : e.s,
      drop: /not answering|disconnected|stopped by itself|no pictures|ffmpeg stopped/.test(e.s),
      start: /^\d+\/\d+\/\d+, .*\[keeper\]/.test(e.s) })) };
  },
  "GET /api/version": async () => ({ ok: true, ...(await version()), kept: process.env.CC_CHILD === "1" }),
  "POST /api/update": async (_, b) => {
    const kept = process.env.CC_CHILD === "1";
    const fetched = await git(["fetch", "--quiet"]);
    if (!fetched.ok) return { ok: false, error: `Couldn't reach GitHub: ${fetched.out}` };
    const v = await version(true);
    if (b.check) return { ok: true, ...v, kept };
    if (!v.behind) return { ok: true, ...v, changed: false, kept, message: "Camera Control is up to date." };
    const onAir = [...live.values()].filter((l) => l.live).map((l) => l.cam.name);
    if (onAir.length && !b.force) return { ok: false, live: true, ...v, error: `${onAir.join(", ")} ${onAir.length > 1 ? "are" : "is"} on Program. Updating restarts Camera Control (tally and the Switcher drop for a few seconds). Update anyway?` };
    const pulled = await git(["pull", "--ff-only"]);
    if (!pulled.ok) return { ok: false, ...v, error: `The update didn't install: ${pulled.out}` };
    note(`Updated to ${(await version()).commit} (${v.behind} change${v.behind > 1 ? "s" : ""})${kept ? "; restarting" : ""}`);
    if (kept) try { fs.writeFileSync(path.join(here, ".restarting"), "update"); } catch {}
    if (kept) setTimeout(() => { for (const l of live.values()) { l.visca.stop(); l.visca.zoom(0); } quitting = true; flushLog(); process.exit(RESTART); }, 400);
    return { ok: true, changed: true, restarting: kept, new: v.new, message: kept ? "Updated. Camera Control is restarting; pages reload by themselves." : "Updated. Restart Camera Control by hand to use it (it was started before the keeper existed)." };
  },
  "POST /api/cam/:id/ease-pan": async (l, b, req) => {
    if (isLocked(req) && !operatorPublic(req).allow.hold) return { ok: false, operator: true, error: "Hold inside lines is off in operator mode." };
    if (!Number.isFinite(Number(b.pan))) return { ok: false, error: "No pan given." };
    const id = (l.easeId = (l.easeId ?? 0) + 1);
    const r = await easePan(l.visca, int16(b.pan), { seconds: Math.max(0.8, Math.min(6, Number(b.seconds) || 2)), trail: Math.max(0.4, Math.min(3, Number(b.trail) || 1.2)), cancelled: () => l.easeId !== id });
    return { ok: true, ...r };
  },
  "POST /api/cam/:id/goto": async (l, b, req) => {
    if (b.smooth && isLocked(req) && !operatorPublic(req).allow.hold) return { ok: false, operator: true, error: "Hold inside lines is off in operator mode." };
    const how = b.smooth ? "smooth" : !!b.fast; // smooth: Hold inside the lines re-centring (hold.js)
    if (!b.wait) { goToPosition(l, b, how); return { ok: true }; }
    const m = await moveTo(l, b, how, b.smooth ? 30000 : 10000);
    return { ok: true, settled: m.settled, arrived: m.arrived, position: m.position };
  },
  // Zoom all the way out or in (for finding the zoom range), then report where it stopped.
  "POST /api/cam/:id/zoom-end": async (l, b) => {
    l.visca.zoom(b.tight ? 1 : -1);
    await new Promise((r) => setTimeout(r, Math.min(15000, Number(b.ms) || 8000)));
    l.visca.zoom(0);
    await settle(l.visca, 3000);
    return { position: await l.visca.position() };
  },
  "POST /api/cam/:id/calibration": (l, b) => {
    const t = b.calibration;
    const ok = (v) => Number.isFinite(Number(v)) && Math.abs(Number(v)) > 0.5 && Math.abs(Number(v)) < 200;
    if (!t || !Array.isArray(t.zooms) || t.zooms.length < 2 || !ok(t.panCpd) || !ok(t.tiltCpd)) return { ok: false, error: "Calibration looks incomplete." };
    l.cam.calibration = { at: new Date().toISOString(), panCpd: Number(t.panCpd), tiltCpd: Number(t.tiltCpd),
      zoomMin: Number(t.zoomMin) || 0, zoomMax: Number(t.zoomMax) || null,
      zooms: t.zooms.map((z) => ({ zoom: Number(z.zoom), hfov: Number(z.hfov) })).filter((z) => z.hfov > 0 && z.hfov < 120).sort((a, b) => a.zoom - b.zoom) };
    saveConfig();
    note(`${l.cam.name}: calibration saved (${l.cam.calibration.zooms.length} zoom steps)`);
    return { ok: true };
  },
  // Shots made by Stage Scan are stored as positions, so no camera move is needed to save them.
  "POST /api/cam/:id/shot/put": async (l, b) => {
    const name = String(b.name || "").trim().slice(0, 40);
    const p = b.position;
    if (!name || !p) return { ok: false, error: "A shot needs a name and a position." };
    const mine = l.cam.shots.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (mine && !mine.scanned && !b.replace) return { ok: false, kept: true, error: `There's already a shot you saved called "${name}"; it was kept.` };
    const shot = { name, position: { pan: int16(p.pan), tilt: int16(p.tilt), zoom: Math.max(0, Math.round(Number(p.zoom) || 0)) }, scanned: !!b.scanned };
    if (b.kind === "two" && Array.isArray(b.members)) { shot.kind = "two"; shot.members = b.members.slice(0, 2).map((m) => String(m).slice(0, 40)); }
    // What the person looks like (colour histograms from Stage Scan), to find them if they move,
    // and the shot size they were framed at.
    const hist = (h) => Array.isArray(h) && h.length <= 32 && h.every((v) => typeof v === "number" && v >= 0 && v <= 1) ? h.map((v) => +v.toFixed(4)) : null;
    if (b.look && hist(b.look.top)) shot.look = { top: hist(b.look.top), ...(hist(b.look.hair) ? { hair: hist(b.look.hair) } : {}) };
    if (["shoulders", "waist", "full"].includes(b.size)) shot.size = b.size;
    // A person from Planning Center (Stage Scan): their photo shows on the shot.
    if (b.person && typeof b.person === "object") {
      shot.person = { id: String(b.person.id ?? "").replace(/\D/g, "").slice(0, 20), position: String(b.person.position ?? "").slice(0, 60) };
      if (okPhoto(b.person.photo)) shot.person.photo = b.person.photo;
      if (currentPlanId()) shot.plan = currentPlanId(); // cleared when the next plan loads
    }
    l.cam.shots = l.cam.shots.filter((x) => x !== mine).concat(shot);
    saveConfig();
    if (b.here) await captureThumb(l, shot); // the camera is there now (the Stage view)
    note(`${l.cam.name}: ${b.scanned ? "Stage Scan " : ""}shot "${name}" saved`);
    return { ok: true, shot };
  },

  // Saved shots live in the camera's own presets, so recalls are exact and fast.
  // Reorder shots (Dec 8): `names` in their new order; shots not named keep their places, so person
  // shots and Shots can be reordered separately.
  "POST /api/cam/:id/shot/order": (l, b) => {
    const names = (Array.isArray(b.names) ? b.names : []).map(String);
    const shots = l.cam.shots ?? [];
    const slots = shots.map((s, i) => (names.includes(s.name) ? i : -1)).filter((i) => i >= 0);
    const moving = names.map((n) => shots.find((s) => s.name === n)).filter(Boolean);
    if (moving.length !== names.length || moving.length !== slots.length || new Set(names).size !== names.length) return { ok: false, error: "Those shots don't match. Reload the page and try again." };
    slots.forEach((slot, k) => { shots[slot] = moving[k]; });
    saveConfig();
    return { ok: true, shots: shots.map((s) => s.name) };
  },
  "POST /api/cam/:id/shot/save": async (l, b) => {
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
    const here = await l.visca.position();
    if (here) s.at = here; // where the preset points, for building two-person shots
    saveConfig();
    await captureThumb(l, s);
    note(`${l.cam.name}: saved shot "${s.name}" as preset ${s.preset}`);
    return { ok: true, shot: s };
  },
  "POST /api/cam/:id/move/save": async (l, b) => {
    const name = String(b.name || "").trim().slice(0, 40);
    if (!name) return { ok: false, error: "Give the moving shot a name." };
    const pos = (p) => p && Number.isFinite(Number(p.pan)) && Number.isFinite(Number(p.tilt)) ? { pan: int16(p.pan), tilt: int16(p.tilt), zoom: Math.max(0, Math.min(0x7fff, Math.round(Number(p.zoom) || 0))) } : null;
    const from = pos(b.from), to = pos(b.to);
    if (!from || !to) return { ok: false, error: "Set the start and the end first." };
    if (nearPos(from, to) && Math.abs(from.pan - to.pan) + Math.abs(from.tilt - to.tilt) + Math.abs(from.zoom - to.zoom) < 10) return { ok: false, error: "The start and the end are the same place." };
    const old = l.cam.shots.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (old && old.kind !== "move") return { ok: false, error: `There's already a shot called "${name}".` };
    const shot = { name, kind: "move", from, to, speed: moveSpeed({ speed: b.speed }) };
    l.cam.shots = old ? l.cam.shots.map((x) => (x === old ? shot : x)) : l.cam.shots.concat(shot);
    saveConfig();
    const here = await l.visca.position();
    if (nearPos(here, to)) await captureThumb(l, shot); // the picture where it ends
    note(`${l.cam.name}: moving shot "${name}" saved (speed ${shot.speed}, about ${moveSeconds(shot)} s)`);
    return { ok: true, shot: { ...shot, seconds: moveSeconds(shot) } };
  },
  // One button: not at the start → go to the start; at the start → the slow move; moving → stop.
  "POST /api/cam/:id/move/go": async (l, b) => {
    const s = l.cam.shots.find((x) => x.name === b.name && x.kind === "move");
    if (!s) return { ok: false, error: "No such moving shot." };
    if (l.moving?.name === s.name && !b.restart) { stopMove(l, "stopped by hand"); return { ok: true, did: "stop" }; }
    const my = l.easeId;
    if (l.tracking) await setTracking(l, false);
    const here = await l.visca.position();
    if (!nearPos(here, s.from) || b.cue) {
      l.moving = { name: s.name, phase: "cueing" };
      await moveTo(l, s.from).catch(() => {});
      if (l.moving?.name === s.name && l.easeId === my) l.moving = null;
      return { ok: true, did: "cue" };
    }
    runMove(l, s, my).catch((e) => { l.moving = null; note(`${l.cam.name}: moving shot "${s.name}" failed (${e.message})`); });
    return { ok: true, did: "run", seconds: moveSeconds(s) };
  },
  "POST /api/cam/:id/move/stop": (l) => { const was = !!l.moving; stopMove(l, "stop"); return { ok: true, was }; },
  "POST /api/cam/:id/shot/delete": (l, b) => {
    l.cam.shots = l.cam.shots.filter((x) => x.name !== b.name);
    try { fs.unlinkSync(thumbFile(l, String(b.name))); } catch {}
    saveConfig();
    return { ok: true };
  },
  // Recall a shot. With follow: true, turn the camera's tracking off first (so it doesn't
  // fight the move), go to the shot, wait for the camera to stop, then turn tracking on:
  // the camera picks up whoever the shot framed.
  // Close (our shoulders-up framing) or the camera's own sizes, for the Track button. Shared.
  "POST /api/cam/:id/close-mode": (l, b) => {
    (l.cam.trackPrefs ??= { verticalComposition: "top" }).close = !!b.on;
    saveConfig();
    return { ok: true, close: !!b.on };
  },
  // ---------- requests from Companion (or anything without a browser) ----------
  // Follow someone and Close need person detection, which runs in the Operate page. So a
  // request waits for an open Operate page to take it (claim, then done). If none does within
  // 3 s, the server does the plain version: Follow goes to the person's spot and tracks with
  // Keep zoom; Close uses the camera's own Close.
  "POST /api/cam/:id/request": (l, b) => {
    const kind = ["follow", "close"].includes(b.kind) ? b.kind : null;
    if (!kind) return { ok: false, error: "kind must be follow or close" };
    const name = kind === "follow" ? String(b.name ?? "") : null;
    if (kind === "follow" && !l.cam.shots.some((s) => s.name === name)) return { ok: false, error: `No shot called "${name}".` };
    const req = { id: crypto.randomUUID(), kind, name, allowLive: !!b.allowLive, at: Date.now(), claimed: false };
    l.request = req;
    note(`${l.cam.name}: ${kind === "follow" ? `follow "${name}"` : "Close"} asked for${b.from ? ` by ${String(b.from).slice(0, 20)}` : ""}`);
    setTimeout(async () => {
      if (l.request !== req || req.claimed) return;
      l.request = null;
      note(`${l.cam.name}: no Operate page open to ${kind === "follow" ? "look for them" : "frame Close"}; doing the plain version`);
      try {
        if (kind === "follow") await routes["POST /api/cam/:id/shot/recall"](l, { name, follow: true, allowLive: req.allowLive });
        else { await setTrackSettings(l, { trackingZoomLevel: "closeup" }); await setTracking(l, true); }
      } catch (e) { note(`${l.cam.name}: ${e.message}`); }
    }, 3000);
    return { ok: true, id: req.id };
  },
  "POST /api/cam/:id/request/claim": (l, b) => {
    if (!l.request || l.request.id !== b.id || l.request.claimed) return { ok: false };
    l.request.claimed = true;
    return { ok: true, request: l.request };
  },
  "POST /api/cam/:id/request/done": (l, b) => {
    if (l.request?.id === b.id) l.request = null;
    if (b.message) note(`${l.cam.name}: ${String(b.message).slice(0, 120)}`);
    return { ok: true };
  },

  // Start following whoever the camera is framed on now (after Follow found someone who moved).
  "POST /api/cam/:id/follow-here": async (l, b) => {
    l.followWanted = true; // the operator asked for following
    const name = b.name ? String(b.name).slice(0, 40) : null;
    const t = await followHere(l, { tiltLock: !!b.tiltLock, name });
    note(`${l.cam.name}: following ${name ? `"${name}"` : "who's in the shot"}${b.moved ? " (found somewhere else on stage)" : ""}${b.tiltLock ? " with Tilt Lock (to keep the headroom)" : ""}`);
    return { ok: t.ok, tried: t.tried };
  },
  // Forget a preset shot's remembered position, so the next Go recalls its camera preset again.
  "POST /api/cam/:id/shot/relearn": (l, b) => {
    const s = l.cam.shots.find((x) => x.name === b.name);
    if (!s) return { ok: false, error: `No shot "${b.name}".` };
    if (s.preset == null) return { ok: false, error: `"${s.name}" has no camera preset to go back to; save it again where it should be.` };
    delete s.at; saveConfig();
    note(`${l.cam.name}: "${s.name}" will use its camera preset again`);
    return { ok: true };
  },
  "POST /api/cam/:id/shot/recall": async (l, b) => {
    const s = l.cam.shots.find((x) => x.name === b.name);
    if (!s) return { ok: false, error: `No shot "${b.name}".` };
    if (b.follow && l.tracking !== false) await setTracking(l, false);
    // Recalling a PTZOptics preset also puts back the picture settings (white balance,
    // exposure…) saved with it (PTZOptics docs, Move 4K presets), undoing Match Color and any
    // change since. So shots go to their saved position instead. A shot with no saved position
    // recalls its preset once, puts the picture settings back as they were, and keeps the
    // position for next time.
    const pos = s.position ?? s.at;
    let arrived;
    if (pos) {
      const smooth = l.cam.goSpeed === "smooth";
      arrived = moveTo(l, pos, smooth ? "smooth" : true, smooth ? 30000 : 10000).then(async (m) => {
        if (!m.arrived) note(`${l.cam.name}: didn't reach "${s.name}"`);
        // A place shot without a picture yet: take one now that the camera is there.
        else if (!s.thumbAt && !s.person && s.kind !== "two") { await new Promise((r) => setTimeout(r, 800)); await captureThumb(l, s); }
        return m.settled;
      });
    }
    else {
      const keep = await l.visca.color();
      const from = await l.visca.position();
      if (l.tracking) await setTracking(l, false); // the camera ignores a preset while tracking
      l.visca.recall(s.preset);
      // A preset recall takes a moment to start: wait for the camera to leave (up to 2.5 s) before
      // waiting for it to stop, or "settled" comes back before it has moved (Dec 8: that's how
      // Podium and Drum Cage came to remember the wrong positions). A later move bumps easeId
      // (MOVES wrapper), and this chain then keeps nothing: the camera isn't doing this recall
      // any more, so any position it reads belongs to the newer move (Dec 20; two quick recalls
      // in a row could cross their bookkeeping and chains overlapped on the VISCA socket).
      const my = l.easeId;
      arrived = (async () => {
        for (let t = 0; t < 2500 && from; t += 150) {
          await new Promise((r) => setTimeout(r, 150));
          if (l.easeId !== my) return false;
          const p = await l.visca.position();
          if (p && (Math.abs(p.pan - from.pan) > 3 || Math.abs(p.tilt - from.tilt) > 3 || Math.abs(p.zoom - from.zoom) > 40)) break;
        }
        return l.easeId === my && settle(l.visca, 15000);
      })().then(async (ok) => {
        if (l.easeId !== my) { l.visca.setColor(Object.fromEntries(Object.entries(keep).filter(([, v]) => v != null))); return false; }
        const back = Object.fromEntries(Object.entries(keep).filter(([, v]) => v != null));
        l.visca.setColor(back);
        await new Promise((r) => setTimeout(r, 400));
        l.visca.setColor(back); // again, in case the preset's settings landed late
        // Keep where the preset went, but only if the camera really moved there (Dec 8: a preset it
        // ignored left Full Stage remembering Podium's position, so Full Stage went nowhere). If it
        // didn't move, keep nothing: the next Go recalls the preset again.
        // Right after the picture settings go back the camera may not answer a position question
        // (Dec 8: null), so ask a few times.
        let here = null;
        for (let i = 0; i < 6 && !here; i++) { here = await l.visca.position(); if (!here) await new Promise((r) => setTimeout(r, 300)); }
        const moved = here && from && (Math.abs(here.pan - from.pan) > 3 || Math.abs(here.tilt - from.tilt) > 3 || Math.abs(here.zoom - from.zoom) > 40);
        if (here && moved && ok) { s.at = here; saveConfig(); }
        else note(`${l.cam.name}: "${s.name}" (preset ${s.preset}): position not kept (${!ok ? "camera didn't settle" : !from ? "no starting position" : !here ? "no position after" : "didn't move"}; from ${JSON.stringify(from)} to ${JSON.stringify(here)})`);
        return ok;
      });
    }
    l.lastShot = s.name;
    note(`${l.cam.name}: go to "${s.name}"${b.follow ? " and follow" : ""}${pos ? "" : " (preset; picture settings put back)"}`);
    if (!b.follow) return { ok: true };
    const settled = await arrived;
    // Two people: the camera's AutoFraming keeps everyone it sees in frame. One person: tracking.
    if (s.kind === "two") {
      const t = await setTrackSettings(l, { trackMode: "autoframe" });
      if (t.ok) l.following = s.name;
      return { ok: t.ok, settled, error: t.error };
    }
    // One person: keep the shot as framed. The camera's tracking otherwise reframes to its own
    // shot size (Dec 4: Follow zoomed out to Medium with Bottom framing). Dynamic keeps the zoom
    // ("tracking while allowing manual zoom control"), Tilt Lock keeps the height (headroom);
    // tracking only pans. Checked on the real camera Dec 4: zoom and tilt held after tracking on.
    // Not remembered as the operator's own Track settings.
    const t = await followHere(l, { name: s.name });
    return { ok: t.ok, settled, tried: t.tried };
  },

  // Setup. The camera password goes in this Mac's Keychain and is never sent back.
  // ---------- Match Color: stills from OBS, and the PTZ's picture settings ----------
  // OBS runs on the production Mac and already gets the ATEM's output, so it can hand us a
  // still with a Canon camera in it (the multiview has every camera at once). Read-only.
  "GET /api/obs": async () => {
    const o = config.obs ?? {};
    const out = { host: o.host ?? "127.0.0.1", port: o.port ?? 4455, source: o.source ?? "", chapters: o.chapters !== false, hasPassword: !!(await getPassword("obs")), state: obs.state, sources: null };
    if (await obsUp()) { try { out.sources = await obs.sources(); } catch (e) { out.error = e.message; } }
    out.state = obs.state; out.version = obs.version;
    return out;
  },
  "POST /api/obs/setup": async (_, b) => {
    const o = (config.obs ??= {});
    if (b.host !== undefined) o.host = String(b.host).trim() || "127.0.0.1";
    if (b.port !== undefined) o.port = Math.max(1, Math.min(65535, Number(b.port) || 4455));
    if (b.source !== undefined) o.source = String(b.source).slice(0, 200);
    if (b.chapters !== undefined) o.chapters = !!b.chapters;
    if (typeof b.password === "string" && b.password) await setPassword("obs", b.password);
    if (b.forgetPassword) await deletePassword("obs");
    saveConfig();
    obs.close();
    return { ok: await obsUp(), state: obs.state };
  },
  "GET /api/cam/:id/color": async (l) => ({ ok: true, color: await l.visca.color() }),
  "POST /api/cam/:id/color": async (l, b) => {
    l.visca.setColor(b);
    await new Promise((r) => setTimeout(r, 250));
    return { ok: true, color: await l.visca.color() };
  },
  // Looks: a named set of picture settings, to put back later ("Sunday morning").
  "POST /api/cam/:id/look/save": async (l, b) => {
    const name = String(b.name ?? "").trim().slice(0, 40);
    if (!name) return { ok: false, error: "Name the look." };
    const color = b.color && typeof b.color === "object" ? b.color : await l.visca.color();
    const keep = {};
    for (const k of ["wb", "kelvin", "rTune", "bTune", "saturation", "hue", "brightness"]) if (color[k] != null) keep[k] = color[k];
    l.cam.looks = (l.cam.looks ?? []).filter((x) => x.name.toLowerCase() !== name.toLowerCase());
    l.cam.looks.push({ name, color: keep, at: new Date().toISOString() });
    saveConfig();
    return { ok: true };
  },
  "POST /api/cam/:id/look/apply": async (l, b) => {
    const look = (l.cam.looks ?? []).find((x) => x.name === b.name);
    if (!look) return { ok: false, error: "No such look." };
    l.visca.setColor(look.color);
    note(`${l.cam.name}: look "${look.name}"`);
    return { ok: true };
  },
  "POST /api/cam/:id/look/delete": (l, b) => {
    l.cam.looks = (l.cam.looks ?? []).filter((x) => x.name !== b.name);
    saveConfig();
    return { ok: true };
  },

  // ---------- Planning Center: who's serving on the next plan (read-only) ----------
  "GET /api/pco": async () => {
    const c = config.pco ?? {};
    const out = { configured: false, serviceTypeId: c.serviceTypeId ?? "", positions: c.positions ?? ["Vocals"], includeLeaders: c.includeLeaders !== false, serviceTypes: null, plan: null, people: null };
    const pco = await pcoClient();
    if (!pco) return out;
    out.configured = true;
    try {
      out.serviceTypes = await pco.serviceTypes();
      const st = out.serviceTypeId || out.serviceTypes.find((t) => /sunday/i.test(t.name))?.id || out.serviceTypes[0]?.id;
      out.serviceTypeId = st ?? "";
      if (st) {
        // Backstage's plan when it has one (it moves to next week after the service), so this
        // week's people and the item leaders always come from the same Sunday.
        const bsPlan = backstage.summary()?.plan;
        if (bsPlan?.id) out.plan = await pco.plan(st, bsPlan.id);
        if (!out.plan) out.plan = await pco.nextPlan(st);
        if (out.plan) out.people = await pco.people(st, out.plan.id);
      }
    } catch (e) { out.error = e.message; }
    return out;
  },
  "POST /api/pco/setup": async (_, b) => {
    const c = (config.pco ??= {});
    if (typeof b.appId === "string" && b.appId.trim()) await setPassword("pco-app-id", b.appId.trim());
    if (typeof b.secret === "string" && b.secret.trim()) await setPassword("pco-secret", b.secret.trim());
    if (b.forget) { await deletePassword("pco-app-id"); await deletePassword("pco-secret"); }
    if (b.serviceTypeId !== undefined) c.serviceTypeId = String(b.serviceTypeId).replace(/\D/g, "");
    if (Array.isArray(b.positions)) c.positions = b.positions.map((x) => String(x).slice(0, 60)).slice(0, 30);
    if (b.leaders !== undefined) c.includeLeaders = !!b.leaders;
    saveConfig();
    refreshWeek().catch(() => {});
    return { ok: true };
  },

  // ---------- Backstage (where we are in the service) and this week's people ----------
  "GET /api/backstage": (_, __, req) => ({ url: config.backstage?.url ?? "", station: config.backstage?.station || "Cameras", chatKeySet: !!config.backstage?.chatKey, chat: chat.summary(chatStationFor(req)), propresenter: propresenter.summary(), ...(serviceSummary() ?? { state: "not set up" }) }),
  "POST /api/backstage/setup": async (_, b) => {
    const url = String(b.url ?? "").trim().replace(/\/+$/, "");
    if (url && !/^https?:\/\/[A-Za-z0-9.\-]+(:\d+)?$/.test(url)) return { ok: false, error: "Use an address like http://192.168.1.20:8080" };
    const keep = config.backstage ?? {};
    // The chat key is only ever written here (or cleared with ""); it never leaves the server.
    const station = b.station != null ? String(b.station).trim().slice(0, 40) : keep.station;
    const chatKey = b.chatKey != null ? String(b.chatKey).trim().slice(0, 128) : keep.chatKey;
    config.backstage = url ? { url, ...(station ? { station } : {}), ...(chatKey ? { chatKey } : {}) } : undefined;
    saveConfig();
    backstage.set(url);
    if (url) await backstage.poll();
    if (url) chat.poll().catch(() => {});
    return { ok: backstage.state === "connected" || !url, state: backstage.state };
  },
  // Production chat: ride-along state is in GET /api/state (chat); these two act.
  "POST /api/chat": async (_, b, req) => {
    if (isLocked(req) && !operatorPublic(req).allow.chat) return { ok: false, operator: true, error: "Chat is off in operator mode." };
    return chat.send(b.text, chatStationFor(req));
  },
  "POST /api/chat/ack": async (_, b, req) => {
    if (isLocked(req) && !operatorPublic(req).allow.chat) return { ok: false, operator: true, error: "Chat is off in operator mode." };
    return chat.ack(b.id, chatStationFor(req));
  },
  // Looks for Backstage on this network (it answers /api/health with a bootId), ports 8080/8090.
  // The HyperDeck the ATEM records to (Switcher page): transport and clips over its own protocol.
  "GET /api/hyperdeck": () => hyperdeck.summary() ? { ok: true, ...hyperdeck.summary() } : { ok: false, setup: true, error: "No HyperDeck set up (Setup → ATEM)." },
  "POST /api/hyperdeck": async (_, b) => {
    if (!hyperdeck.host) return { ok: false, error: "No HyperDeck set up (Setup → ATEM)." };
    if (!hyperdeck.online) return { ok: false, error: "The HyperDeck isn't answering." };
    const cmd = String(b.cmd || "");
    if (!["record", "stop", "play", "prev", "next", "clip", "loop"].includes(cmd)) return { ok: false, error: "Unknown HyperDeck command." };
    const code = await hyperdeck.run(cmd, b.arg);
    if (cmd === "record" || cmd === "stop") note(`HyperDeck: ${cmd}`);
    return { ok: code === 200, error: code === 200 ? null : code ? `The HyperDeck answered ${code}.` : "The HyperDeck didn't answer.", ...hyperdeck.summary() };
  },
  "POST /api/hyperdeck/setup": (_, b) => {
    const host = String(b.host ?? "").trim();
    if (host && !/^[A-Za-z0-9.\-]+$/.test(host)) return { ok: false, error: "Use an address like 192.168.1.10" };
    config.hyperdeck = host ? { host } : undefined;
    saveConfig(); hyperdeck.set(host);
    return { ok: true };
  },
  "POST /api/hyperdeck/find": async () => {
    const mine = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === "IPv4" && !i.internal).map((i) => i.address.split(".").slice(0, 3).join("."));
    const found = (await Promise.all([...new Set(mine)].map((p) => findHyperDecks(p)))).flat();
    return { ok: true, found };
  },
  "POST /api/backstage/find": async () => {
    const mine = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === "IPv4" && !i.internal).map((i) => i.address);
    const found = [];
    await Promise.all(mine.flatMap((ip) => {
      const base = ip.split(".").slice(0, 3).join(".");
      return Array.from({ length: 254 }, (_, i) => `${base}.${i + 1}`).flatMap((h) => [8080, 8090].map(async (port) => {
        if (h === ip && port === PORT) return;
        try {
          const r = await fetch(`http://${h}:${port}/api/health`, { signal: AbortSignal.timeout(1500) });
          const j = await r.json();
          if (j?.bootId && "version" in j) found.push(`http://${h}:${port}`);
        } catch {}
      }));
    }));
    return { ok: true, found };
  },
  "POST /api/week/refresh": async () => { await refreshWeek(); return { ok: !week.error, error: week.error }; },
  "POST /api/week/settings": (_, b) => {
    const c = (config.pco ??= {});
    if (Array.isArray(b.positions)) c.positions = b.positions.map((x) => String(x).slice(0, 60)).filter(Boolean).slice(0, 30);
    if (b.leaders !== undefined) c.includeLeaders = !!b.leaders;
    saveConfig();
    return { ok: true };
  },
  // Someone who isn't on stage at soundcheck (a speaking pastor): their shot is a place shot
  // (e.g. Podium) until they've been seen there. Follow then follows whoever is at that spot,
  // and the first time it does, it remembers what they look like (shot/look).
  // spot "here": their shot is where the camera points now (a shot of their own, not a stand-in).
  "POST /api/cam/:id/shot/standin": async (l, b) => {
    const here = b.spot === "here" ? await l.visca.position() : null;
    if (b.spot === "here" && !here) return { ok: false, error: "The camera didn't say where it points." };
    const spot = here ? { name: null, position: here } : l.cam.shots.find((x) => x.name === b.spot && (x.position || x.at || x.preset != null));
    if (!spot) return { ok: false, error: `No shot called "${b.spot}".` };
    const name = String(b.name || "").trim().slice(0, 40);
    const personId = String(b.personId ?? "").replace(/\D/g, "").slice(0, 20);
    if (!name || !personId) return { ok: false, error: "Who is it for?" };
    // A spot saved before shots kept their position has only its camera preset: the stand-in
    // uses the same preset (recalled once, then kept as a position, like any preset-only shot).
    const p = spot.position ?? spot.at;
    const shot = { name, ...(p ? { position: { pan: int16(p.pan), tilt: int16(p.tilt), zoom: Math.max(0, Math.round(Number(p.zoom) || 0)) } } : { preset: spot.preset }), ...(spot.name ? { standIn: spot.name } : {}),
      person: { id: personId, position: String(b.positions ?? "").slice(0, 60), ...(okPhoto(b.photo) ? { photo: b.photo } : {}) },
      ...(currentPlanId() ? { plan: currentPlanId() } : {}) };
    l.cam.shots = l.cam.shots.filter((x) => x.person?.id !== personId && x.name.toLowerCase() !== name.toLowerCase()).concat(shot);
    saveConfig();
    note(spot.name ? `${l.cam.name}: ${name} will use the "${spot.name}" spot until they're seen there` : `${l.cam.name}: saved ${name}'s shot where the camera points`);
    if (!spot.name) await captureThumb(l, shot);
    return { ok: true, shot };
  },
  // What a person looks like, learnt when they were first followed at their stand-in spot.
  "POST /api/cam/:id/shot/look": (l, b) => {
    const s = l.cam.shots.find((x) => x.name === b.name);
    if (!s) return { ok: false, error: `No shot "${b.name}".` };
    const hist = (h) => Array.isArray(h) && h.length <= 32 && h.every((v) => typeof v === "number" && v >= 0 && v <= 1) ? h.map((v) => +v.toFixed(4)) : null;
    if (!b.look || !hist(b.look.top)) return { ok: false, error: "No look." };
    s.look = { top: hist(b.look.top), ...(hist(b.look.hair) ? { hair: hist(b.look.hair) } : {}) };
    if (["shoulders", "waist", "full"].includes(b.size)) s.size = b.size;
    if (b.position) s.position = { pan: int16(b.position.pan), tilt: int16(b.position.tilt), zoom: Math.max(0, Math.round(Number(b.position.zoom) || 0)) };
    if (s.standIn) { note(`${l.cam.name}: learnt what ${s.name} looks like (was using the "${s.standIn}" spot)`); delete s.standIn; }
    saveConfig();
    return { ok: true };
  },

  // ---------- Switcher tab: controls the ATEM (allowed in Setup → ATEM) ----------
  "GET /api/switcher": () => {
    if (!config.atem?.host) return { ok: false, error: "Set the ATEM's address in Setup → ATEM." };
    if (config.atem.control === false) return { ok: false, error: "Switching is turned off in Setup → ATEM." };
    return { ok: true, buttons: config.atem.buttons ?? null, shotClock: shotClock(), ...(atem?.panel() ?? { online: false }) };
  },
  "POST /api/switcher": (_, b, req) => {
    if (isLocked(req)) {
      const a = operatorPublic(req).allow;
      if (!a.macros && (b.cmd === "macro" || b.cmd === "stopMacro")) return { ok: false, operator: true, error: "Macros are off in operator mode." };
      if (!a.aux && b.cmd === "aux") return { ok: false, operator: true, error: "Aux outputs are off in operator mode." };
    }
    if (!atem || config.atem?.control === false) return { ok: false, error: "Switching is turned off in Setup → ATEM." };
    if (!atem.online) return { ok: false, error: "The ATEM isn't answering." };
    const me = Math.max(0, Math.min(3, Math.round(Number(b.me) || 0)));
    const n = (v) => Math.round(Number(v) || 0);
    const cmds = {
      program: () => atem.setProgram(n(b.source), me), preview: () => atem.setPreview(n(b.source), me),
      cut: () => atem.cut(me), auto: () => atem.auto(me), ftb: () => atem.fadeToBlack(me),
      position: () => atem.setPosition(Number(b.value), me), style: () => atem.setStyle(n(b.value), me),
      next: () => atem.setNextSelection(n(b.value), me), prevTrans: () => atem.setPreviewTransition(!!b.on, me), rate: () => atem.setMixRate(n(b.value), me),
      key: () => atem.setKeyOnAir(n(b.keyer), !!b.on, me), dsk: () => atem.setDSKOnAir(n(b.dsk), !!b.on),
      dskTie: () => atem.setDSKTie(n(b.dsk), !!b.on), dskAuto: () => atem.dskAuto(n(b.dsk)),
      aux: () => atem.setAux(n(b.aux), n(b.source)), macro: () => atem.runMacro(n(b.macro)), stopMacro: () => atem.stopMacro(),
    };
    const fn = cmds[b.cmd];
    if (!fn) return { ok: false, error: `Unknown switcher command "${b.cmd}".` };
    const ok = fn();
    if (["program", "preview", "cut", "auto", "ftb", "position"].includes(b.cmd)) autoSwitch.manual("switch");
    if (["program", "cut", "auto", "ftb"].includes(b.cmd)) note(`Switcher: ${b.cmd}${b.cmd === "program" ? ` ${atem.s.inputs.get(n(b.source))?.long ?? n(b.source)}` : ""}`);
    return { ok: ok !== false };
  },

  // ---------- Mac Vision tracking (Dec 20) ----------
  // The movable deadzone: while the person's inside it the camera holds still. Drawn teal on the
  // preview; drag its edges or slide it off-centre.
  "POST /api/cam/:id/hold-zone": (l, b, req) => {
    if (isLocked(req) && !operatorPublic(req).allow.hold) return { ok: false, operator: true, error: "Mac tracking is off in operator mode." };
    l.cam.holdZone = { center: Number(b.center), width: Number(b.width) };
    l.cam.holdZone = zoneOf(l); // clamped
    saveConfig();
    return { ok: true, holdZone: zoneOf(l) };
  },
  // Which tracking runs this camera: the Mac (Vision + hold zone) or the camera's own.
  // How far behind the lens the preview runs (ms), measured: three brief pans, the picture
  // watched for when motion appears, the camera put back. The tracker corrects by this.
  "POST /api/cam/:id/measure-lag": async (l, b, req) => {
    if (isLocked(req) && !operatorPublic(req).allow.hold) return { ok: false, operator: true, error: "Mac tracking is off in operator mode." };
    if (!l.video?.latest) return { ok: false, error: "No live pictures to measure with." };
    if (l.measuring) return { ok: false, error: "Already measuring." };
    l.measuring = true;
    try {
      const r = await measureVideoLag({
        frame: () => l.video?.latest ?? null,
        drive: (step) => (step ? l.visca.driveSteps(step, 0) : l.visca.driveSteps(0, 0)),
        position: () => l.visca.position(),
        goTo: (p) => l.visca.goTo({ pan: p.pan, tilt: p.tilt, zoom: null }, { pan: 10, tilt: 10 }),
        pipe: new GrayPipe(l.video.ffmpeg),
      });
      l.cam.videoLag = r.ms;
      saveConfig();
      l.hold = null; // rebuilt with the measured delay next time tracking starts
      note(`${l.cam.name}: video runs ${r.ms} ms behind the lens (measured: ${r.tries.join(", ")} ms)`);
      return { ok: true, videoLag: r.ms, tries: r.tries };
    } catch (e) {
      return { ok: false, error: typeof e === "string" ? e : "The measurement didn't finish." };
    } finally { l.measuring = false; }
  },
  "POST /api/cam/:id/tracker": async (l, b, req) => {
    if (isLocked(req) && !operatorPublic(req).allow.hold) return { ok: false, operator: true, error: "Mac tracking is off in operator mode." };
    const kind = b.kind === "mac" ? "mac" : "camera";
    if (kind === trackerKind(l)) return { ok: true, trackerKind: kind };
    const wasOn = l.tracking || !!l.hold?.running;
    if (wasOn) await setTracking(l, false).catch(() => {});
    l.cam.tracker = kind === "mac" ? "mac" : undefined;
    saveConfig();
    if (wasOn) await setTracking(l, true).catch(() => {});
    note(`${l.cam.name}: tracking engine → ${kind === "mac" ? "Mac Vision" : "the camera's own"}`);
    return { ok: true, trackerKind: kind, tracking: l.tracking || !!l.hold?.running };
  },
  // Is Vision usable, and how fast? ?thumb=<file in thumbs/> runs detection on a saved picture.
  "GET /api/vision": async (_, b) => {
    const out = { state: vision.state, ready: vision.ready, ms: vision.ms, platform: process.platform };
    const name = String(b?.thumb ?? "").replace(/[^A-Za-z0-9._-]/g, "");
    if (name) {
      try {
        const jpeg = fs.readFileSync(path.join(THUMBS, name));
        await vision.start();
        const t0 = Date.now();
        const r = await vision.detect(jpeg);
        out.thumb = { name, people: r?.boxes?.length ?? null, boxes: r?.boxes ?? null, ms: r?.ms ?? null, roundTrip: Date.now() - t0 };
      } catch (e) { out.thumb = { name, error: e.message }; }
    }
    return out;
  },

  // ---------- Auto switch (lib/autoswitch.js) ----------
  "GET /api/autoswitch": () => ({ ok: true, ...autoSwitch.public(), sections: autoPreview(), propresenter: propresenter.summary() }),
  // ---------- Button boxes (Bitfocus Companion and the like, Dec 24) ----------
  // One URL per button, the key in the query, GET or POST, no body needed — made for
  // Companion's Generic HTTP module. ?set=on|off|toggle, and optionally &mode=full|assist
  // or &mood=upbeat|gentle (either can also come alone to change it without starting).
  // Answers { ok, on, mode, mood, status } so a button with HTTP feedback can show state;
  // without set it only reports.
  "GET /api/companion/autoswitch": (_, b) => companionAuto(b),
  "POST /api/companion/autoswitch": (_, b) => companionAuto(b),

  "POST /api/autoswitch": (_, b, req) => {
    if (isLocked(req) && !operatorPublic(req).allow.autoswitch) return { ok: false, operator: true, error: "Auto switch is off in operator mode." };
    if (b.settings) { config.autoSwitch = cleanAutoSettings(b.settings, autoSettings()); saveConfig(); }
    if (b.on === true) {
      if (!atem || config.atem?.control === false) return { ok: false, error: "Switching is turned off in Setup → ATEM." };
      const r = autoSwitch.start(b.from ? String(b.from).slice(0, 30) : "");
      if (!r.ok) return r;
    }
    if (b.mood === "upbeat" || b.mood === "gentle") autoSwitch.mood = b.mood;
    if (b.resetWeights) { config.autoSwitch = { ...autoSettings(), weights: {} }; saveConfig(); }
    if (b.on === false) autoSwitch.stop("turned off");
    return { ok: true, ...autoSwitch.public() };
  },

  // ---------- Operator mode ----------
  // A locked-down Camera Control for volunteers: Setup can't be changed, and only what's
  // allowed here shows. Turning it off needs the access password (from any browser).
  // Per browser: turning it on locks this browser (its device id, and its sign-in, so clearing
  // the browser's storage means signing in with the access password again). Turning it off
  // needs the access password. An unlocked browser can unlock any locked one in Setup.
  "POST /api/operator": async (_, b, req) => {
    const o = (config.operator ??= { allow: { ...OPERATOR_DEFAULTS }, devices: {} });
    o.devices ??= {}; delete o.on;
    const me = deviceOf(req), locked = isLocked(req);
    if (b.allow && typeof b.allow === "object") {
      if (locked) return { ok: false, error: "Not from a browser in operator mode." };
      // { allow, device: id } changes one locked browser; without device, the settings this
      // browser will get when it's locked (and the starting point for others).
      const target = b.device ? o.devices[b.device] : null;
      if (b.device && !target) return { ok: false, error: "That browser isn't in operator mode any more." };
      const dest = target ? (target.allow ??= allowOf(target)) : (o.allow ??= { ...OPERATOR_DEFAULTS });
      for (const k of Object.keys(OPERATOR_DEFAULTS)) if (k in b.allow) dest[k] = !!b.allow[k];
    }
    if (b.on === true && !locked) {
      if (!access.hasPassword()) return { ok: false, error: "Set an access password first (Setup → Access): it's what turns operator mode off." };
      if (!me) return { ok: false, error: "This browser can't be told apart from others (no storage). Try another browser." };
      const token = req.headers["x-access-key"] || null;
      o.devices[me] = { name: String(b.name ?? "").trim().slice(0, 40) || "A browser", at: new Date().toISOString(), allow: { ...OPERATOR_DEFAULTS, ...(o.allow ?? {}) }, ...(token && access.valid(token) ? { session: access.digest(token) } : {}) };
      note(`Operator mode on for ${o.devices[me].name}`);
    } else if (b.on === false && locked) {
      const addr = req?.socket?.remoteAddress || "";
      if (access.limited(addr)) return { ok: false, error: "Too many wrong passwords. Wait a few minutes." };
      if (!access.check(b.password, addr)) { note(`Wrong password to leave operator mode from ${addr}`); return { ok: false, error: "Wrong password." }; }
      for (const id of lockedIds(req)) { note(`Operator mode off for ${o.devices[id]?.name ?? "a browser"}`); delete o.devices[id]; }
    } else if (b.unlock && !locked) {
      if (o.devices[b.unlock]) { note(`Operator mode off for ${o.devices[b.unlock].name} (from Setup)`); delete o.devices[b.unlock]; }
    }
    saveConfig();
    return { ok: true, operator: operatorPublic(req) };
  },

  "GET /api/setup": (_, __, req) => ({ companionKey: isLocked(req) ? null : KEY || "", powerSchedule: powerSchedule(), atemButtons: config.atem?.buttons ?? null, atemInputs: atem?.panel().inputs.filter((i) => i.bus && i.id >= 1 && i.id <= 999).map((i) => ({ id: i.id, short: i.short, long: i.long })) ?? [], hyperdeckHost: config.hyperdeck?.host ?? "", hyperdeckOnline: hyperdeck.online, atemHost: config.atem?.host ?? "", atemControl: config.atem?.control !== false, cameras: config.cameras.map((c) => ({ id: c.id, name: c.name, host: c.host, viscaPort: c.viscaPort ?? 5678, user: c.user ?? "", hasPassword: !!live.get(c.id)?.login?.pass, atemInput: c.atemInput ?? "", tally: c.tally !== false, tracker: c.tracker === "mac" ? "mac" : "camera", videoLag: c.videoLag ?? null })) }),
  // Sleep / wake schedule (Setup → Cameras), by this Mac's clock: { rules: [{ action: "wake" |
  // "sleep", day: 0–6 (Sunday = 0) or -1 every day, time: "07:00" }] }. Default: wake Sundays 7:00.
  "POST /api/power-schedule": (_, b) => {
    const rules = [];
    for (const r of Array.isArray(b.rules) ? b.rules.slice(0, 20) : []) {
      const t = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(r.time ?? ""));
      if (!t) return { ok: false, error: "Use a time like 07:00." };
      const day = Math.round(Number(r.day));
      rules.push({ action: r.action === "sleep" ? "sleep" : "wake", day: day >= 0 && day <= 6 ? day : -1, time: `${t[1].padStart(2, "0")}:${t[2]}` });
    }
    config.powerSchedule = rules;
    saveConfig();
    return { ok: true, rules: powerSchedule() };
  },
  // Each Setup section saves its own part: cameras, or the ATEM address.
  "POST /api/setup": async (_, b) => {
    if (Array.isArray(b.atemButtons) && !Array.isArray(b.cameras)) {
      // The order of the input buttons on the Switcher page (as ATEM Software Control's button
      // mapping): input ids, null for a blank. Empty list = the ATEM's own order.
      const list = b.atemButtons.slice(0, 20).map((v) => (v === null || v === "" ? null : Math.round(Number(v)))).map((v) => (v != null && v >= 1 && v <= 999 ? v : null));
      config.atem = { ...(config.atem ?? {}), buttons: list.some((v) => v != null) ? list : undefined };
      saveConfig();
      return { ok: true, buttons: config.atem.buttons ?? null };
    }
    if (b.propresenter !== undefined && !Array.isArray(b.cameras)) {
      const host = String(b.propresenter?.host ?? "").trim();
      const port = Math.max(1, Math.min(65535, Math.round(Number(b.propresenter?.port)) || 1025));
      config.propresenter = /^[A-Za-z0-9.\-]*$/.test(host) && host ? { host, port } : undefined;
      saveConfig();
      return { ok: true, propresenter: propresenter.summary() };
    }
    if ((b.atemHost !== undefined || b.atemControl !== undefined) && !Array.isArray(b.cameras)) {
      if (b.atemHost !== undefined) {
        const atemHost = String(b.atemHost ?? "").trim();
        config.atem = /^[A-Za-z0-9.\-]*$/.test(atemHost) && atemHost ? { ...config.atem, host: atemHost } : undefined;
      }
      if (b.atemControl !== undefined && config.atem) config.atem.control = !!b.atemControl;
      saveConfig(); if (b.atemHost !== undefined) startAtem();
      return { ok: true };
    }
    const old = new Map(config.cameras.map((c) => [c.id, c]));
    const next = [];
    for (const [i, c] of (b.cameras || []).filter((c) => c.host).entries()) {
      const prev = old.get(c.id) || {};
      const id = c.id || `cam${Date.now().toString(36)}${i}`;
      if (c.password) await setPassword(id, String(c.password));
      next.push({ ...prev, id, name: String(c.name || `Cam ${i + 1}`).slice(0, 40), host: String(c.host).trim(),
                  viscaPort: Number(c.viscaPort) || 5678, httpPort: Number(c.httpPort) || prev.httpPort || 80,
                  user: c.user ? String(c.user) : undefined, shots: prev.shots ?? [],
                  atemInput: Number(c.atemInput) > 0 ? Math.round(Number(c.atemInput)) : undefined, tally: c.tally !== false,
                  tracker: c.tracker === "mac" ? "mac" : undefined });
    }
    for (const id of old.keys()) if (!next.some((c) => c.id === id)) await deletePassword(id);
    config.cameras = next;
    if (b.atemHost !== undefined) {
      const atemHost = String(b.atemHost ?? "").trim();
      config.atem = /^[A-Za-z0-9.\-]*$/.test(atemHost) && atemHost ? { ...config.atem, host: atemHost } : undefined;
    }
    saveConfig();
    await startCameras();
    startAtem();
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

// The Live rule (CLAUDE.md): nothing moves a camera that's on program unless the operator
// says so (allowLive: true, which the page asks for with a confirm), or has turned the Live
// warning off for that camera (liveGuard: false, the checkbox under the joystick).
// Changing a Live camera's colour shows too, so it follows the same rule.
const MOVES = new Set(["drive", "zoom", "home", "goto", "ease-pan", "zoom-end", "shot/recall", "color", "look/apply", "follow-here", "request", "nudge", "exposure", "move/go", "measure-lag"]);
for (const key of Object.keys(routes)) {
  const what = key.replace("POST /api/cam/:id/", "");
  const moves = key.startsWith("POST /api/cam/:id/") && (MOVES.has(what) || what === "tracking");
  if (!moves) continue;
  const fn = routes[key];
  routes[key] = (l, b, req) => {
    if (what !== "ease-pan") l.easeId = (l.easeId ?? 0) + 1; // any other move stops an eased pan
    if (what !== "move/go" && l.moving) l.moving = null; // and a moving shot (the camera takes the new move)
    if (l.hold?.running && ["drive", "home", "goto", "nudge", "move/go", "shot/recall", "follow-here", "ease-pan"].includes(what)) l.hold.stop("moved by hand");
    const starts = what !== "tracking" || b.on; // turning tracking off never moves anything
    if (starts && !b.fromAuto && l.cam.atemInput === autoSettings().ptz && !(what === "drive" && !b.pan && !b.tilt) && !(what === "zoom" && !b.v)) autoSwitch.manual("ptz");
    if (starts && onLive(l) && l.cam.liveGuard !== false && !b.allowLive && !(what === "drive" && !b.pan && !b.tilt) && !(what === "zoom" && !b.v)) {
      return { ok: false, live: true, error: `${l.cam.name} is on Live (ATEM input ${l.cam.atemInput}).` };
    }
    return fn(l, b, req);
  };
}

const obs = new Obs(note);
let pcoSet = false; // a Planning Center token is saved (for the Setup sidebar)
async function pcoClient() {
  const id = await getPassword("pco-app-id"), secret = await getPassword("pco-secret");
  pcoSet = !!(id && secret);
  return pcoSet ? new Pco(id, secret) : null;
}
pcoClient().catch(() => {});

// ---------- Backstage, this week's people, OBS chapters ----------
const hyperdeck = new HyperDeck(note);
hyperdeck.set(config.hyperdeck?.host);
const backstage = new Backstage(note);
// Production chat (Dec 21, user; ported from the claude/backstage-chat Swift branch after it
// turned out to target the reference app): short messages between FOH, ProPresenter, the stage
// and this booth, kept by Backstage. The key lives in config.json (gitignored), never in git.
const chat = new Chat({
  url: () => config.backstage?.url ?? "",
  key: () => config.backstage?.chatKey ?? "",
  station: () => config.backstage?.station || "Cameras",
  note,
});
chat.start();
// Which part of the song ProPresenter is showing (the auto card's "Follow the song", Dec 24).
// Polls only while that switch is on and a host is set — otherwise it never touches the network.
const propresenter = new ProPresenter({
  where: () => ({ host: config.propresenter?.host ?? "", port: config.propresenter?.port || 1025 }),
  wanted: () => !!config.propresenter?.host && !!autoSettings().lyrics,
  note,
});
propresenter.start();
/** Which station a browser speaks as (Dec 22, user: one person runs the switcher, another the
 *  cameras). A locked browser whose Operator-mode name is a Backstage station (case ignored) is
 *  that station; every other browser is this computer's default from Setup → Backstage. */
function chatStationFor(req) {
  const fallback = config.backstage?.station || "Cameras";
  const d = config.operator?.devices?.[deviceOf(req) ?? ""];
  const n = d?.name?.trim().toLowerCase();
  if (!n) return fallback;
  return (chat.state?.stations ?? []).find((s) => s.toLowerCase() === n) || fallback;
}
backstage.set(config.backstage?.url);

// ---------- Auto switch ----------
// The PTZ is camera 1: by default the first camera's ATEM input.
function autoSettings() {
  const firstPtz = [...live.values()][0]?.cam.atemInput;
  return { ...AUTO_DEFAULTS, ...(firstPtz ? { ptz: firstPtz } : {}), ...(config.autoSwitch ?? {}) };
}
const ptzLive = () => [...live.values()].find((l) => l.cam.atemInput === autoSettings().ptz) ?? null;
/** The PTZ shot for a leader: their person shot (stand-in spots count), else a shot with their name. */
function autoShotFor(leader, l = ptzLive()) {
  if (!l || !leader) return null;
  const shots = l.cam.shots.filter((s) => s.kind !== "two");
  const id = leader.personId ? String(leader.personId) : null;
  const byId = id && shots.find((s) => String(s.person?.id ?? "") === id);
  if (byId) return byId.name;
  const name = String(leader.name ?? "").replace(PREFIX, "").trim().toLowerCase();
  const byName = name && shots.find((s) => s.name.toLowerCase() === name || s.name.toLowerCase() === name.split(" ")[0]);
  return byName?.name ?? null;
}
function autoSection() {
  const now = serviceSummary()?.now;
  if (!now) return null;
  return { key: String(now.id ?? now.title ?? ""), title: now.title ?? "", leaders: now.leaders ?? [], kind: SERMON.test(now.title ?? "") ? "message" : "worship" };
}
/** What auto switch would do in each section (for the Switcher page, so missing shots show before Sunday). */
function autoPreview() {
  const items = serviceSummary()?.items ?? [];
  return items.filter((i) => i.type !== "header").map((i) => ({ title: i.title, leaders: (i.leaders ?? []).map((ld) => ({ name: ld.prefix ? `${ld.prefix} ${ld.short ?? ld.name}` : ld.name, shot: autoShotFor(ld) })) }));
}
const autoSwitch = new AutoSwitch({
  atem: () => atem,
  settings: autoSettings,
  section: autoSection,
  shotFor: (ld) => autoShotFor(ld),
  goFollow: async (shot) => {
    const l = ptzLive();
    if (!l) throw new Error("no camera on the PTZ's ATEM input");
    // Dec 24 (user, mid Christmas Eve prep: tracking "not staying on the shots correctly" —
    // "i will handle turning on/off tracking"): auto switch only parks the camera on the
    // shot and NEVER engages tracking; the operator owns the Track switch entirely.
    const r = await routes["POST /api/cam/:id/shot/recall"](l, { name: shot, fromAuto: true });
    if (r && r.ok === false) throw new Error(r.error || "couldn't go to the shot");
  },
  // Never put a PTZ on air whose Mac Vision tracker has lost its person or has no pictures.
  lyric: () => propresenter.lyric(),
  ptzHealthy: () => {
    const l = ptzLive();
    if (!l) return { ok: false, why: "isn't connected" };
    const state = l.hold?.running ? l.hold.state : null;
    if (state === "lost") return { ok: false, why: "lost sight of them" };
    if (state === "no pictures") return { ok: false, why: "has no pictures" };
    return { ok: true };
  },
  // The speaker has left the hold zone and the Mac tracker is panning after them.
  ptzEscaped: () => { const l = ptzLive(); return !!(l?.hold?.running && l.hold.state === "following"); },
  saveWeights: (w) => { config.autoSwitch = { ...autoSettings(), weights: w }; saveConfig(); },
  note,
});
/** A button box's one call (see the companion routes): flip auto switch, and say how it stands. */
function companionAuto(b) {
  if (b.mode === "full" || b.mode === "assist") { config.autoSwitch = { ...autoSettings(), mode: b.mode }; saveConfig(); }
  if (b.mood === "upbeat" || b.mood === "gentle") autoSwitch.mood = b.mood;
  const want = b.set === "toggle" ? !autoSwitch.on : b.set === "on" ? true : b.set === "off" ? false : null;
  if (want === true && !autoSwitch.on) {
    if (!atem || config.atem?.control === false) return { ok: false, on: false, error: "Switching is turned off in Setup → ATEM." };
    const r = autoSwitch.start("Companion");
    if (!r.ok) return { ...r, on: autoSwitch.on, mode: autoSettings().mode };
  }
  if (want === false && autoSwitch.on) autoSwitch.stop("turned off from Companion");
  const p = autoSwitch.public();
  return { ok: true, on: p.on, mode: p.settings.mode, mood: p.mood, status: p.status ?? null };
}
// The sermon usually has no one assigned to the item in Planning Center (Dec 6: only the songs do),
// so Backstage gives it no leader. Fill it from whoever is scheduled as Speaking Pastor (or another
// speaking / preaching position) on the same plan, so the Service Order, Up Next and the person's
// tile show them.
const SERMON = /\b(message|sermon|teaching|preaching|homily)\b/i;
/** The Switcher tab's shot clock: how long on one shot is fine, by where the service is.
 *  During the Message, long holds are right (switch for a reason, not for freshness) — most
 *  teams only start reaching for a change after a few minutes. In worship, cuts ride the
 *  music: past ~10 s start thinking about the next shot, past ~20 s it reads as stale.
 *  Overridable in config: atem.shotClock = { worship: {amber,red}, message: {amber,red} }, seconds. */
function shotClock() {
  const c = config.atem?.shotClock ?? {};
  const pair = (o, amber, red) => ({ amber: Number(o?.amber) > 0 ? Number(o.amber) : amber, red: Number(o?.red) > 0 ? Number(o.red) : red });
  const now = serviceSummary()?.now; // summary already fills the Message item's speaker
  const message = !!(now && SERMON.test(now.title ?? ""));
  const t = message ? pair(c.message, 150, 240) : pair(c.worship, 10, 20);
  return { profile: message ? "message" : "worship", ...t };
}
const SPEAKER = /speak|preach|teach/i;
function speakersOnPlan() {
  return (week.all ?? []).filter((p) => p.positions?.some((x) => SPEAKER.test(x))).map((p) => ({
    name: p.name, short: String(p.name || "").split(" ")[0], personId: String(p.personId), photo: p.photo || null,
    prefix: week.prefixes?.get(String(p.personId)) || null }));
}
// A leader typed as text ("Ps. Josh", Dec 6) has no Planning Center id or photo: match it to the plan's
// people by name without the prefix (full name, or a first name only one person has; speakers first).
const PREFIX = /^(ps|pastor|pr|rev|reverend|dr|mr|mrs|ms|miss|fr|father|elder|bishop|apostle|minister|min)\.?\s+/i;
function resolveLeader(l, speakers) {
  if (!l || l.personId) return l;
  const bare = String(l.name || "").replace(PREFIX, "").trim(), low = bare.toLowerCase();
  if (!low) return l;
  const people = [...speakers, ...(week.all ?? []).map((p) => ({ name: p.name, short: String(p.name || "").split(" ")[0], personId: String(p.personId), photo: p.photo || null, prefix: week.prefixes?.get(String(p.personId)) || null }))];
  const full = people.find((p) => p.name.toLowerCase() === low);
  const first = [...new Map(people.filter((p) => p.short.toLowerCase() === low.split(" ")[0] && !low.includes(" ")).map((p) => [p.personId, p])).values()];
  const hit = full ?? (first.length === 1 ? first[0] : speakers.find((p) => p.short.toLowerCase() === low));
  if (hit) return { ...hit, prefix: hit.prefix || (PREFIX.test(l.name) ? String(l.name).match(PREFIX)[1].replace(/^ps$/i, "Pastor").replace(/^\w/, (c) => c.toUpperCase()) : null) };
  return { ...l, short: bare.split(" ")[0] || l.short }; // at least not "Ps."
}
function withSpeaker(item, speakers) {
  if (!item) return item;
  if (item.leaders?.length) return item.leaders.some((l) => !l.personId) ? { ...item, leaders: item.leaders.map((l) => resolveLeader(l, speakers)) } : item;
  if (item.type === "header" || !SERMON.test(item.title || "") || !speakers.length) return item;
  return { ...item, leaders: speakers };
}
function serviceSummary() {
  const s = backstage.summary();
  if (!s) return null;
  const { leaders, ...rest } = s;
  void leaders;
  const sp = speakersOnPlan();
  return { ...rest, items: rest.items.map((i) => withSpeaker(i, sp)), now: withSpeaker(rest.now, sp), next: withSpeaker(rest.next, sp) };
}
// This week's people: Planning Center's next plan, those in the on-stage positions (Setup →
// Planning Center; Vocals by default) plus anyone leading an item (from Backstage, e.g. the
// speaking pastor). Refreshed every 10 minutes.
let week = { at: 0, plan: null, people: [], all: [], prefixes: new Map(), error: null };
let weekRefreshing = false;
async function refreshWeek() {
  const out = { at: Date.now(), plan: null, people: [], all: [], prefixes: new Map(), error: null };
  try {
    const pco = await pcoClient();
    if (pco) {
      const c = config.pco ?? {};
      let st = c.serviceTypeId;
      if (!st) { const types = await pco.serviceTypes(); st = types.find((t) => /sunday/i.test(t.name))?.id || types[0]?.id; }
      if (st) {
        const bsPlan = backstage.summary()?.plan; // same Sunday as Backstage (see GET /api/pco)
        if (bsPlan?.id) out.plan = await pco.plan(st, bsPlan.id);
        if (!out.plan) out.plan = await pco.nextPlan(st);
        if (out.plan) out.all = await pco.people(st, out.plan.id);
        // "Pastor Josh": prefixes for everyone on the plan and every item leader.
        const ids = [...out.all.map((p) => p.personId), ...(backstage.summary()?.leaders ?? []).map((l) => l.personId)];
        out.prefixes = await pco.prefixes(ids).catch(() => new Map());
      }
    }
  } catch (e) { out.error = e.message; }
  week = out;
  checkPlanPeople();
}
// The plan people's shots belong to: Backstage's (it moves on once the service is over); without
// Backstage, Planning Center's next plan. Never guessed while Backstage hasn't answered yet, so a
// restart can't clear today's people.
function currentPlanId() {
  if (backstage.url) { const id = backstage.summary()?.plan?.id; return id ? String(id) : null; }
  return week.plan?.id && !week.error ? String(week.plan.id) : null;
}
function checkPlanPeople() { const id = currentPlanId(); if (id) clearOtherPlansPeople(id); }
setInterval(checkPlanPeople, 15_000).unref();
// People's shots are for one plan only (Dec 16, user: "I don't want to remember people week to week
// since it tracks based on clothing"). When the next plan loads (Backstage moves on after the service),
// every person shot saved for another plan goes, with its look. Place shots (Podium, Full Stage) stay.
// Shots saved before this existed carry no plan and count as another plan's.
function clearOtherPlansPeople(planId) {
  const gone = [];
  let adopted = 0;
  for (const l of live.values()) {
    // A person shot with no stamp was saved while the plan wasn't known yet (PCO or Backstage
    // still answering): it belongs to the plan that's current now, so stamp it, don't delete it.
    for (const s of l.cam.shots) if (s.person && s.plan == null) { s.plan = planId; adopted++; }
    const keep = l.cam.shots.filter((s) => !s.person || String(s.plan) === planId);
    if (keep.length === l.cam.shots.length) continue;
    gone.push(...l.cam.shots.filter((s) => !keep.includes(s)).map((s) => s.name));
    l.cam.shots = keep;
    if (l.following && !keep.some((s) => s.name === l.following)) l.following = null;
  }
  if (!gone.length) { if (adopted) saveConfig(); return; }
  saveConfig();
  note(`This week: new plan, so last plan's people were cleared (${gone.length}: ${gone.join(", ")})`);
}
function weekSummary() {
  if (!pcoSet && !backstage.url) return null;
  const c = config.pco ?? {};
  const pos = c.positions ?? ["Vocals"];
  const people = new Map();
  const prefix = (id, fallback = null) => week.prefixes?.get(String(id)) || fallback || null;
  for (const p of week.all) if (!pos.length || p.positions.some((x) => pos.includes(x))) people.set(String(p.personId), { personId: String(p.personId), name: p.name, prefix: prefix(p.personId), photo: p.photo, positions: p.positions, leads: [] });
  const bs = backstage.summary();
  if (c.includeLeaders !== false && bs?.leaders) {
    const byId = new Map(week.all.map((p) => [String(p.personId), p]));
    const sp = speakersOnPlan();
    for (const item of backstage.dash?.plan?.items ?? []) for (const ld of (withSpeaker({ ...item, leaders: leadersOf(item) }, sp).leaders ?? [])) {
      if (!ld.personId) continue;
      const id = String(ld.personId), known = byId.get(id);
      const e = people.get(id) ?? { personId: id, name: known?.name ?? ld.name, prefix: prefix(id, ld.prefix), photo: known?.photo ?? (okPhoto(ld.photo) ? ld.photo : null), positions: known?.positions ?? [], leads: [] };
      if (!e.leads.includes(item.title)) e.leads.push(item.title);
      people.set(id, e);
    }
  }
  // Backstage moved to another Sunday than the people we have: fetch again (once at a time).
  if (bs?.plan?.id && week.plan && String(bs.plan.id) !== String(week.plan.id) && !weekRefreshing && Date.now() - week.at > 15000) {
    weekRefreshing = true; refreshWeek().catch(() => {}).finally(() => { weekRefreshing = false; });
  }
  return { plan: week.plan ? { title: week.plan.title, dates: week.plan.dates } : bs?.plan ? { title: bs.plan.title, dates: bs.plan.dates } : null,
    people: [...people.values()], error: week.error, at: week.at, positions: pos };
}
refreshWeek().catch(() => {});
setInterval(() => refreshWeek().catch(() => {}), 10 * 60_000).unref();

// OBS chapter markers: a chapter in the recording at each new service item (OBS 30.2+, with
// the recording format set to Hybrid MP4). Only while OBS is recording.
let chapterWarned = false;
backstage.on("change", async (where, was) => {
  if (!where.now || where.now.id === was.now?.id) return;
  if (!config.obs || config.obs.chapters === false) return;
  try {
    if (!(await obsUp())) return;
    const st = await obs.request("GetRecordStatus");
    if (!st.outputActive) return;
    const name = String(where.now.title || "Item").slice(0, 100);
    await obs.request("CreateRecordChapter", { chapterName: name });
    note(`OBS: chapter "${name}" added to the recording`);
    chapterWarned = false;
  } catch (e) {
    if (!chapterWarned) note(`OBS: couldn't add a chapter (${e.message}). Chapters need OBS 30.2+ recording as Hybrid MP4.`);
    chapterWarned = true;
  }
});

// ---------- operator mode (per browser) ----------
const OPERATOR_DEFAULTS = { operate: true, scan: false, phone: true, match: false, switcher: true, macros: true, aux: true, hyperdeck: true, autoswitch: true, saveShots: true, deleteShots: false, liveWarning: false,
  nudge: true, goSpeed: true, manualFocus: false, brightness: false, framing: true, sensitivity: true, hold: true, joystick: true, chat: true };
const deviceOf = (req) => { const d = String(req?.headers?.["x-device"] ?? ""); return /^[A-Za-z0-9-]{8,64}$/.test(d) ? d : null; };
/** The locked entries this request belongs to: its device id, or its sign-in. */
function lockedIds(req) {
  const devs = config.operator?.devices ?? {}, me = deviceOf(req);
  const token = req?.headers?.["x-access-key"], dig = token ? access.digest(token) : null;
  return Object.keys(devs).filter((id) => id === me || (dig && devs[id].session === dig));
}
const isLocked = (req) => !!req && lockedIds(req).length > 0;
/** What a locked browser may do: its own settings (each browser has its own: Dec 5, one computer
 *  runs the switcher and another the camera), over the defaults. Older locks used one shared list. */
const allowOf = (d) => ({ ...OPERATOR_DEFAULTS, ...(config.operator?.allow ?? {}), ...(d?.allow ?? {}) });
const operatorPublic = (req) => {
  const devs = config.operator?.devices ?? {};
  const ids = req ? lockedIds(req) : [];
  const on = ids.length > 0;
  return { on, allow: on ? allowOf(devs[ids[0]]) : { ...OPERATOR_DEFAULTS, ...(config.operator?.allow ?? {}) },
    // Unlocked browsers see which browsers are locked, with each one's settings (to change or unlock).
    devices: on ? [] : Object.entries(devs).map(([id, d]) => ({ id, name: d.name, at: d.at, allow: allowOf(d) })) };
};
/** Why operator mode refuses this request, or null. */
function operatorBlocks(method, key, req) {
  if (method !== "POST" || !isLocked(req)) return null;
  const a = operatorPublic(req).allow;
  const setup = ["POST /api/setup", "POST /api/obs/setup", "POST /api/pco/setup", "POST /api/backstage/setup", "POST /api/backstage/find", "POST /api/hyperdeck/setup", "POST /api/hyperdeck/find", "POST /api/week/settings", "POST /api/access-password",
    "POST /api/joysticks", "POST /api/update", "POST /api/cam/:id/calibration", "POST /api/cam/:id/tally-test", "POST /api/cam/:id/power", "POST /api/cam/:id/restart", "POST /api/power-schedule", "POST /api/cam/:id/track-settings/advanced"];
  if (setup.includes(key)) return "Setup is locked in operator mode.";
  // Operate off (e.g. the switcher's computer): no camera moves, unless a camera page is allowed there.
  if (!a.operate && !a.scan && !a.match && key.startsWith("POST /api/cam/:id/")) return "Camera control is off in operator mode on this browser.";
  if (!a.saveShots && ["POST /api/cam/:id/shot/save", "POST /api/cam/:id/shot/put", "POST /api/cam/:id/shot/standin", "POST /api/cam/:id/shot/order", "POST /api/cam/:id/shot/relearn", "POST /api/cam/:id/move/save"].includes(key)) return "Saving shots is off in operator mode.";
  if (!a.deleteShots && key === "POST /api/cam/:id/shot/delete") return "Deleting shots is off in operator mode.";
  if (!a.liveWarning && key === "POST /api/cam/:id/live-guard") return "The Live warning can't be changed in operator mode.";
  if (!a.match && ["POST /api/cam/:id/color", "POST /api/cam/:id/look/save", "POST /api/cam/:id/look/delete"].includes(key)) return "Match Color is off in operator mode.";
  if (!a.switcher && key === "POST /api/switcher") return "The switcher is off in operator mode.";
  if (!a.hyperdeck && key === "POST /api/hyperdeck") return "The HyperDeck is off in operator mode.";
  if (!a.nudge && key === "POST /api/cam/:id/nudge") return "Nudge buttons are off in operator mode.";
  if (!a.goSpeed && key === "POST /api/cam/:id/go-speed") return "Go speed is off in operator mode.";
  if (!a.manualFocus && ["POST /api/cam/:id/focus-mode", "POST /api/cam/:id/focus-move"].includes(key)) return "Manual focus is off in operator mode.";
  if (!a.brightness && key === "POST /api/cam/:id/exposure") return "Brightness is off in operator mode.";
  return null;
}
async function obsUp() {
  const o = config.obs ?? {};
  return obs.connect(o.host || "127.0.0.1", o.port || 4455, (await getPassword("obs")) || "");
}

async function snapshot(l, res) {
  try {
    const r = await cameraGet(l.cam.host, "/snapshot.jpg", l.login, 3000, l.cam.httpPort ?? 80);
    if (r.status !== 200) return send(res, 502, { error: `Camera answered ${r.status} for its picture.` });
    send(res, 200, r.body, r.headers["content-type"] || "image/jpeg");
  } catch (e) { send(res, 504, { error: e.message }); }
}

// POST /api/login { password } → { ok, token }. Wrong passwords are slowed down (8 per 5 min).
async function login(req, res) {
  const b = await readBody(req);
  if (!KEY) return send(res, 200, { ok: true, token: null }); // this Mac only: nothing to sign in to
  if (!access.hasPassword()) return send(res, 400, { error: "No password is set yet. Open the link with the access key once, then set a password in Setup." });
  const addr = req.socket.remoteAddress || "";
  if (access.limited(addr)) return send(res, 429, { error: "Too many wrong passwords. Wait a few minutes and try again." });
  const token = access.signIn(b.password, addr);
  if (!token) { note(`Wrong access password from ${addr}`); return send(res, 401, { error: "Wrong password." }); }
  note(`Signed in from ${addr}`);
  send(res, 200, { ok: true, token });
}

// POST /api/access-password { password } (signed in already). Signs out every other browser;
// this one gets a fresh sign-in.
async function changePassword(req, res, given) {
  const b = await readBody(req);
  const pw = String(b.password ?? "");
  if (pw.length < 6) return send(res, 400, { error: "Use at least 6 characters." });
  if (pw.length > 200) return send(res, 400, { error: "That password is too long." });
  access.setPassword(pw);
  note("Access password changed: every other browser must sign in again.");
  const token = KEY ? access.signIn(pw, req.socket.remoteAddress || "") : null;
  send(res, 200, { ok: true, token });
}

async function handle(req, res) {
  const url = new URL(req.url, "http://x");
  const parts = url.pathname.split("/").filter(Boolean);
  try {
    // The certificate authority booth computers trust once for https (lib/tls.js). Public: it's
    // a certificate, not a secret (its key never leaves certs/).
    if (req.method === "GET" && url.pathname === "/camera-control-ca.crt") {
      if (!tls?.ca) return send(res, 404, "https isn't set up on this Mac.", "text/plain");
      // No Content-Disposition: iPad / iPhone Safari offers to install a bare x-x509-ca-cert as a profile.
      res.writeHead(200, { "Content-Type": "application/x-x509-ca-cert", "Cache-Control": "no-store" });
      return res.end(tls.ca);
    }
    if (parts[0] === "api") {
      const given = req.headers["x-access-key"] || url.searchParams.get("key");
      // Signing in with the password is the one call allowed without the key.
      if (req.method === "POST" && url.pathname === "/api/login") return login(req, res);
      if (KEY && !sameKey(given, KEY) && !access.valid(given)) return send(res, 401, { error: "Access key needed.", password: access.hasPassword() });
      if (req.method === "POST" && url.pathname === "/api/access-password") { if (isLocked(req)) return send(res, 200, { ok: false, operator: true, error: "Setup is locked in operator mode." }); return changePassword(req, res, given); }
      if (req.method === "POST" && url.pathname === "/api/logout") { access.signOut(given); return send(res, 200, { ok: true }); }
      if (parts[1] === "cam" && parts[3] === "snapshot" && req.method === "GET") {
        const l = camOr404(parts[2], res); if (l) await snapshot(l, res); return;
      }
      if (parts[1] === "cam" && parts[3] === "thumb" && req.method === "GET") {
        const l = live.get(parts[2]);
        if (!l) return send(res, 404, { error: "No such camera." });
        try { return send(res, 200, fs.readFileSync(thumbFile(l, url.searchParams.get("name") ?? "")), "image/jpeg"); }
        catch { return send(res, 404, { error: "No picture for that shot yet." }); }
      }
      if (parts[1] === "obs" && parts[2] === "still" && req.method === "GET") {
        const source = url.searchParams.get("source") || config.obs?.source;
        if (!source) return send(res, 400, { error: "Pick the OBS source first." });
        if (!(await obsUp())) return send(res, 502, { error: `OBS: ${obs.state}` });
        try { return send(res, 200, await obs.still(source, Math.max(320, Math.min(3840, Number(url.searchParams.get("width")) || 1920))), "image/jpeg"); }
        catch (e) { return send(res, 502, { error: e.message }); }
      }
      if (parts[1] === "cam" && parts[3] === "video" && req.method === "GET") {
        const l = camOr404(parts[2], res); if (!l) return;
        if (!l.video) return send(res, 404, { error: "Live video is off: ffmpeg isn't installed on the production Mac." });
        return l.video.serve(req, res);
      }
      // A full-size frame for Stage Scan (falls back to the usual frame without ffmpeg).
      if (parts[1] === "cam" && parts[3] === "frame" && req.method === "GET" && url.searchParams.get("full") && FFMPEG) {
        const l = live.get(parts[2]);
        if (!l) return send(res, 404, { error: "No such camera." });
        try { return send(res, 200, await fullFrame(FFMPEG, `rtsp://${l.cam.host}:${l.cam.rtspPort ?? 554}${l.cam.rtspPath ?? "/1"}`), "image/jpeg"); }
        catch (e) { note(`${l.cam.name}: full-size frame failed (${e.message}); using the live video's`); }
      }
      if (parts[1] === "cam" && parts[3] === "frame" && req.method === "GET") {
        const l = camOr404(parts[2], res); if (!l) return;
        try { const f = await freshPicture(l, Number(url.searchParams.get("after")) || Date.now()); return send(res, 200, f.body, f.type); }
        catch (e) { return send(res, 504, { error: e.message }); }
      }
      const key = `${req.method} /api/${parts[1] === "cam" ? `cam/:id/${parts.slice(3).join("/")}` : parts.slice(1).join("/")}`;
      const fn = routes[key];
      if (!fn) return send(res, 404, { error: "Not found" });
      const blocked = operatorBlocks(req.method, key, req);
      if (blocked) return send(res, 200, { ok: false, operator: true, error: blocked });
      const body = req.method === "POST" ? await readBody(req) : Object.fromEntries(url.searchParams);
      if (parts[1] === "cam") { const l = camOr404(parts[2], res); if (!l) return; return send(res, 200, await fn(l, body, req)); }
      return send(res, 200, await fn(null, body, req));
    }
    // Person detection files, downloaded once and checked (lib/vendor.js).
    if (parts[0] === "vendor") {
      const buf = vendor.serve(parts.slice(1).join("/"));
      if (!buf) return send(res, 404, "Not found", "text/plain");
      res.writeHead(200, { "Content-Type": MIME[path.extname(url.pathname)] || "application/octet-stream", "Cache-Control": "max-age=86400" });
      return res.end(buf);
    }
    // Static files from public/.
    const file = path.join(here, "public", url.pathname === "/" ? "index.html" : path.normalize(url.pathname));
    if (!file.startsWith(path.join(here, "public"))) return send(res, 403, "Forbidden", "text/plain");
    fs.readFile(file, (err, data) => err ? send(res, 404, "Not found", "text/plain") : send(res, 200, data, MIME[path.extname(file)] || "application/octet-stream"));
  } catch (e) {
    note(`Error on ${req.method} ${url.pathname}: ${e.message}`);
    send(res, 500, { error: e.message });
  }
}
const server = http.createServer(handle);



// Read each camera's own tracking on/off every 3 s, so the page's tracking light is true even
// when tracking was turned on or off elsewhere (the IR remote, the camera's web page, a
// target-loss timeout).
async function pollTracking() {
  for (const l of live.values()) {
    if (!l.login?.user || l.pollingTrack) continue;
    l.pollingTrack = true;
    try {
      const r = await cameraRequest(l.cam.host, "/api/v1/control/track", l.login, { port: l.cam.httpPort ?? 80, timeout: 2500 });
      if (r.status === 200) {
        const j = JSON.parse(r.body.toString("utf8")), t = j.trackMode;
        if (typeof t === "string") { l.tracking = t !== "off"; if (!l.tracking) l.following = null; }
        l.trackSize = j.trackingZoomLevel ?? l.trackSize; l.tiltLock = j.tiltLock ?? l.tiltLock; l.sensitivity = j.trackingSensitivity ?? l.sensitivity; // for Companion's button lights
      }
    } catch {} finally { l.pollingTrack = false; }
  }
}
setInterval(pollTracking, 3000).unref();

// The sleep / wake schedule: at each rule's day and time (this Mac's clock), sleep or wake every
// camera. A camera on Program isn't put to sleep.
function powerSchedule() { return Array.isArray(config.powerSchedule) ? config.powerSchedule : [{ action: "wake", day: 0, time: "07:00" }]; }
const ranAt = new Set();
function checkSchedule(now = new Date()) {
  const hm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  for (const r of powerSchedule()) {
    const stamp = `${now.toDateString()} ${r.action} ${r.time}`;
    if ((r.day !== -1 && now.getDay() !== r.day) || hm !== r.time || ranAt.has(stamp)) continue;
    ranAt.add(stamp);
    for (const l of live.values()) {
      if (r.action === "sleep" && onLive(l)) { note(`${l.cam.name}: not put to sleep (schedule): it's on Program`); continue; }
      if (r.action === "sleep" && l.tracking) setTracking(l, false).catch(() => {});
      l.visca.power(r.action === "wake"); l.power = r.action === "wake" ? "on" : "standby";
      note(`${l.cam.name}: ${r.action === "wake" ? "waking up" : "going to sleep"} (schedule)`);
    }
  }
  if (ranAt.size > 200) ranAt.clear();
}
setInterval(checkSchedule, 20_000).unref();
setTimeout(pollTracking, 500).unref();

// Never leave a camera moving when the server stops.
let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { if (stopping) return; stopping = true; quitting = true; atem?.close(); ndiTally?.close(); for (const l of live.values()) { l.visca.stop(); l.visca.zoom(0); if (l.viscaTally) l.visca.tally(false); l.video?.close(); } quitting = true; flushLog(); setTimeout(() => process.exit(0), 200); });

if (tls) {
  const secure = https.createServer({ key: tls.key, cert: tls.cert }, handle);
  secure.on("error", (e) => note(`https on port ${HTTPS_PORT} didn't start: ${e.message}`));
  secure.listen(HTTPS_PORT, HOST, () => note(`Secure address: https://${LAN ? (tls.ips.find((a) => a !== "127.0.0.1") ?? "localhost") : "localhost"}:${HTTPS_PORT} (each computer trusts Camera Control's certificate once: Setup → Access)`));
} else if (tlsError) note(`https is off: ${tlsError}`);

server.listen(PORT, HOST, () => {
  note(`Camera Control running: open http://localhost:${PORT}`);
  if (LAN) console.log(`Open to other devices on the network. Link for them (keep it private): http://<this Mac's address>:${PORT}/#key=${KEY}`);
  if (LAN) console.log(access.hasPassword() ? "Operators can also sign in with the access password." : "Tip: set an access password in Setup so operators can sign in without the link.");
  else note("Only this Mac can open it. To allow other devices, start with HOST=0.0.0.0 (see README).");
});
