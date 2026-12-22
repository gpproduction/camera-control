// End-to-end: run the real server against the pretend camera.
// Run with `npm test` in web/.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fakeCamera } from "./fake-camera.js";
import { fakeAtem } from "./fake-atem.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = 18000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let cam, server, configFile, atem;

const get = async (p) => (await fetch(base + p)).json();
const post = async (p, b = {}) => (await fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) })).json();
const sent = (prefix) => cam.commands.filter((m) => prefix.every((b, i) => m[i] === b));

before(async () => {
  cam = await fakeCamera();
  atem = await fakeAtem();
  configFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cc-")), "config.json");
  fs.writeFileSync(configFile, JSON.stringify({ atem: { host: "127.0.0.1", port: atem.port }, cameras: [{ id: "cam1", name: "Cam 1", host: "127.0.0.1", atemInput: 3, viscaPort: cam.viscaPort, httpPort: cam.httpPort, login: { user: "admin", pass: "secret" }, shots: [] }] }));
  server = spawn(process.execPath, [path.join(here, "..", "server.js")], { env: { ...process.env, PORT: String(PORT), CAMERA_CONTROL_CONFIG: configFile, CAMERA_CONTROL_NO_KEYCHAIN: "1", CAMERA_CONTROL_NO_VIDEO: "1", CAMERA_CONTROL_NO_DOWNLOAD: "1", CAMERA_CONTROL_NO_NDI: "1", CAMERA_CONTROL_NO_HTTPS: "1" }, stdio: "ignore" });
  for (let i = 0; i < 50; i++) { try { if ((await get("/api/state")).cameras[0].online) break; } catch {} await wait(100); }
});
after(() => { server?.kill(); cam?.close(); atem?.close(); });

test("connects over VISCA and serves the page", async () => {
  const s = await get("/api/state");
  assert.equal(s.cameras[0].online, true);
  assert.equal(s.cameras[0].hasLogin, true);
  const html = await (await fetch(base + "/")).text();
  assert.match(html, /Camera Control/);
});

test("never sends the camera password to the page, and moves it out of the config file", async () => {
  const s = JSON.stringify(await get("/api/setup")) + JSON.stringify(await get("/api/state"));
  assert.ok(!s.includes("secret"));
  assert.ok(!fs.readFileSync(configFile, "utf8").includes("secret"));
  assert.equal((await get("/api/setup")).cameras[0].hasPassword, true);
});

test("only answers this Mac by default; opened to the network it wants the access key", async () => {
  const port = PORT + 1;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-lan-"));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ cameras: [] }));
  const lan = spawn(process.execPath, [path.join(here, "..", "server.js")],
    { env: { ...process.env, PORT: String(port), HOST: "0.0.0.0", CAMERA_CONTROL_ACCESS_DIR: dir, CAMERA_CONTROL_CONFIG: path.join(dir, "config.json"), CAMERA_CONTROL_NO_VIDEO: "1", CAMERA_CONTROL_NO_DOWNLOAD: "1", CAMERA_CONTROL_NO_NDI: "1", CAMERA_CONTROL_NO_HTTPS: "1" }, stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  lan.stdout.on("data", (d) => (out += d));
  try {
    for (let i = 0; i < 50 && !out.includes("#key="); i++) await wait(100);
    const key = out.match(/#key=(\S+)/)[1];
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/state`)).status, 401);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { "X-Access-Key": "wrong" } })).status, 401);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { "X-Access-Key": key } })).status, 200);

    // The access password: set while signed in with the key, then sign in with it.
    const u = (p) => `http://127.0.0.1:${port}${p}`;
    const postTo = async (p, b, k) => { const r = await fetch(u(p), { method: "POST", headers: { "Content-Type": "application/json", ...(k ? { "X-Access-Key": k } : {}) }, body: JSON.stringify(b) }); return { status: r.status, ...(await r.json()) }; };
    assert.equal((await postTo("/api/login", { password: "anything" })).status, 400, "no password set yet");
    assert.equal((await postTo("/api/access-password", { password: "praise1" })).status, 401, "can't set it without being signed in");
    assert.equal((await postTo("/api/access-password", { password: "short" }, key)).status, 400);
    assert.equal((await postTo("/api/access-password", { password: "praise1" }, key)).ok, true);
    assert.ok(!fs.readFileSync(path.join(dir, ".access-password"), "utf8").includes("praise1"), "only a hash is stored");
    assert.equal((await postTo("/api/login", { password: "wrong1" })).status, 401);
    const { token } = await postTo("/api/login", { password: "praise1" });
    assert.ok(token && token.length > 20);
    assert.equal((await fetch(u("/api/state"), { headers: { "X-Access-Key": token } })).status, 200, "signed in with the password");
    assert.equal((await fetch(u(`/api/state?key=${token}`))).status, 200, "for the live picture too");
    assert.equal((await fetch(u("/api/state"), { headers: { "X-Access-Key": key } })).status, 200, "the key still works");
    await postTo("/api/logout", {}, token);
    assert.equal((await fetch(u("/api/state"), { headers: { "X-Access-Key": token } })).status, 401, "signed out");
    for (let i = 0; i < 8; i++) await postTo("/api/login", { password: "nope" + i });
    assert.equal((await postTo("/api/login", { password: "praise1" })).status, 429, "slowed down after many wrong passwords");
  } finally { lan.kill(); }
});

test("snapshot goes through with a SHA-256 Digest login (Move 4K G3)", async () => {
  const r = await fetch(base + "/api/cam/cam1/snapshot");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "image/jpeg");
  assert.ok(cam.http.some((h) => h.url === "/snapshot.jpg" && h.ok));
});

test("later pictures reuse the login: one trip to the camera each", async () => {
  await fetch(base + "/api/cam/cam1/snapshot");
  const before = cam.http.length;
  for (let i = 0; i < 3; i++) assert.equal((await fetch(base + "/api/cam/cam1/snapshot")).status, 200);
  const after = cam.http.slice(before);
  assert.equal(after.length, 3, "no turned-down first request");
  assert.ok(after.every((h) => h.ok));
});

test("joystick stops by itself if the page goes quiet", async () => {
  const before = sent([0x81, 0x01, 0x06, 0x01]).length;
  await post("/api/cam/cam1/drive", { pan: 0.5, tilt: 0 });
  await wait(900);
  const drives = sent([0x81, 0x01, 0x06, 0x01]).slice(before);
  assert.equal(drives[0][6], 0x02, "panned right");
  const last = drives.at(-1);
  assert.deepEqual([last[6], last[7]], [0x03, 0x03], "then stopped");
});

// Moving shots (Dec 16): tap → start; tap at the start → the camera's slowest absolute move + slowest zoom.
test("moving shot: cue to the start, then a slow move at speed 1 that ends at the end", { timeout: 40000 }, async () => {
  cam.pan = 0; cam.tilt = 0; cam.zoom = 1000; cam.motion = true; cam.vel = null; cam.goal = null;
  try {
    let r = await post("/api/cam/cam1/move/save", { name: "Glide", from: { pan: 100, tilt: 0, zoom: 1000 }, to: { pan: 160, tilt: 10, zoom: 1600 }, speed: 1 });
    assert.equal(r.ok, true, JSON.stringify(r));
    const st = (await get("/api/state")).cameras[0].shots.find((s) => s.name === "Glide");
    assert.equal(st.kind, "move"); assert.equal(st.speed, 1); assert.ok(st.seconds >= 2);
    r = await post("/api/cam/cam1/move/go", { name: "Glide" });
    assert.equal(r.did, "cue", "not at the start: goes there first");
    assert.ok(Math.abs(cam.pan - 100) <= 2, `at the start (${cam.pan})`);
    cam.moves = [];
    r = await post("/api/cam/cam1/move/go", { name: "Glide" });
    assert.equal(r.did, "run");
    await wait(300);
    assert.deepEqual(cam.moves.at(-1), [1, 1], "pan and tilt at the camera's slowest speed");
    await wait(600);
    assert.ok(cam.pan > 100 && cam.pan < 160, `moving slowly (${cam.pan})`);
    assert.ok((await get("/api/state")).cameras[0].moving?.name === "Glide");
    for (let i = 0; i < 80 && (await get("/api/state")).cameras[0].moving; i++) await wait(100);
    assert.ok(Math.abs(cam.pan - 160) <= 2 && Math.abs(cam.tilt - 10) <= 2, `ended at the end (${cam.pan}, ${cam.tilt})`);
    assert.ok(cam.zoom > 1450 && cam.zoom < 1700, `zoom stopped near the end (${cam.zoom})`);
    // tap while moving = stop
    await post("/api/cam/cam1/move/go", { name: "Glide" }); // cue back
    await post("/api/cam/cam1/move/go", { name: "Glide" }); // run
    r = await post("/api/cam/cam1/move/go", { name: "Glide" });
    assert.equal(r.did, "stop");
    assert.equal((await get("/api/state")).cameras[0].moving, null);
  } finally { cam.motion = false; cam.goal = null; cam.vel = null; await post("/api/cam/cam1/shot/delete", { name: "Glide" }); }
});

test("tracking on and off use the settings call, not the menu command (which shows on SDI)", async () => {
  assert.equal((await post("/api/cam/cam1/tracking", { on: true })).ok, true);
  assert.equal(cam.track.trackMode, "tracking");
  assert.equal(cam.track.lossPosition, "now", "losing the person keeps the camera where it is (Dec 13)");
  assert.equal((await post("/api/cam/cam1/tracking", { on: false })).ok, true);
  assert.equal(cam.track.trackMode, "off");
  assert.equal(cam.cgiUsed ?? 0, 0, "no menu command");
  assert.equal(cam.track.verticalComposition, "top", "other settings left as they were");
});

test("tracking shot size changes only that setting", async () => {
  const r = await post("/api/cam/cam1/track-settings", { trackingZoomLevel: "closeup", trackMode: "bogus", password: "x" });
  assert.equal(r.ok, true);
  assert.equal(cam.track.trackingZoomLevel, "closeup");
  assert.equal(cam.track.trackMode, "off");
  assert.equal(cam.track.password, undefined);
  assert.equal(cam.track.verticalComposition, "top", "put back after the camera reset it to center");
});

test("if the settings call isn't there, the fallback command closes the menu again", async () => {
  cam.restApi = false;
  try {
    const before = cam.commands.length;
    assert.equal((await post("/api/cam/cam1/tracking", { on: true })).ok, true);
    assert.equal(cam.cgiUsed, 1);
    await wait(600);
    assert.ok(cam.commands.slice(before).some((m) => m.join(",") === [0x81, 0x01, 0x06, 0x06, 0x03, 0xff].join(",")), "menu off sent");
  } finally { cam.restApi = true; }
});

test("save a shot, then follow: tracking off, go there, settle, tracking on", async () => {
  cam.pan = 300; cam.tilt = -40; cam.zoom = 5000;
  const saved = await post("/api/cam/cam1/shot/save", { name: "Pastor" });
  assert.equal(saved.shot.preset, 10);
  assert.ok(sent([0x81, 0x01, 0x04, 0x3f, 0x01, 10]).length, "stored preset 10 on the camera");
  cam.pan = 0; cam.tilt = 0; cam.zoom = 0;
  const before = cam.commands.length;
  const r = await post("/api/cam/cam1/shot/recall", { name: "Pastor", follow: true });
  assert.equal(r.ok, true);
  assert.equal(r.settled, true);
  const after = cam.commands.slice(before);
  assert.ok(!after.some((m) => m[1] === 0x01 && m[2] === 0x04 && m[3] === 0x3f), "no preset recall: it would put back old picture settings");
  assert.deepEqual([cam.pan, cam.tilt, cam.zoom], [300, -40, 5000], "went to the saved position");
  assert.equal(cam.track.trackingZoomLevel, "dynamic", "Follow keeps the shot's zoom");
  assert.equal(cam.track.tiltLock, "off", "Tilt Lock only when the page finds the headroom needs it");
  assert.equal((await get("/api/state")).cameras[0].following, "Pastor", "remembers who is followed");
  assert.equal(cam.track.verticalComposition, "top", "the camera's reset to center after a size change is undone");
  const cfg = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.notEqual(cfg.cameras[0].trackPrefs?.tiltLock, "on", "not saved as the operator's own Tilt Lock");
  assert.equal(cam.tracking, true);
  const saved2 = JSON.parse(fs.readFileSync(configFile, "utf8"));
  assert.equal(saved2.cameras[0].shots[0].name, "Pastor");
  await post("/api/cam/cam1/tracking", { on: false });
  assert.equal((await get("/api/state")).cameras[0].following, null, "and forgets when tracking stops");
});

test("Companion requests: an Operate page takes them, or the server does the plain version", async () => {
  // Taken by a page.
  const r = await post("/api/cam/cam1/request", { kind: "follow", name: "Pastor", from: "Companion" });
  assert.equal(r.ok, true);
  const seen = (await get("/api/state")).cameras[0].request;
  assert.deepEqual([seen.kind, seen.name], ["follow", "Pastor"]);
  assert.equal((await post("/api/cam/cam1/request/claim", { id: r.id })).ok, true);
  assert.equal((await post("/api/cam/cam1/request/claim", { id: r.id })).ok, false, "only one page takes it");
  assert.equal((await get("/api/state")).cameras[0].request, null);
  await post("/api/cam/cam1/request/done", { id: r.id, message: "done" });
  // Nobody takes it: after 3 s the server goes to the spot and follows.
  await post("/api/cam/cam1/tracking", { on: false });
  assert.equal((await post("/api/cam/cam1/request", { kind: "follow", name: "Nobody" })).ok, false, "unknown shot");
  await post("/api/cam/cam1/request", { kind: "follow", name: "Pastor" });
  await wait(4500);
  const st = (await get("/api/state")).cameras[0];
  assert.equal(st.request, null);
  assert.equal(st.following, "Pastor");
  assert.equal(st.lastShot, "Pastor");
  await post("/api/cam/cam1/tracking", { on: false });
});

test("a move the camera ignores (just after tracking stops) is sent again", async () => {
  cam.pan = 0; cam.tilt = 0; cam.ignoreMoves = 1;
  const r = await post("/api/cam/cam1/goto", { pan: 222, tilt: -33, zoom: 100, wait: true });
  assert.equal(r.arrived, true);
  assert.deepEqual([cam.pan, cam.tilt], [222, -33]);
});

test("reconnects on its own after the camera drops the connection (e.g. a reboot)", async () => {
  cam.dropConnections();
  await wait(300);
  assert.equal((await get("/api/state")).cameras[0].online, false);
  for (let i = 0; i < 50 && !(await get("/api/state")).cameras[0].online; i++) await wait(100);
  assert.equal((await get("/api/state")).cameras[0].online, true);
});

test("ATEM: knows when the camera is on program, lights tally, and the link only listens", async () => {
  for (let i = 0; i < 50 && !(await get("/api/state")).atem?.online; i++) await wait(100);
  assert.equal((await get("/api/state")).atem.online, true);
  atem.program = 3; atem.sendTally();
  await wait(300);
  const lastTally = () => cam.commands.filter((m) => m[0] === 0x81 && m[1] === 0x0a && m[2] === 0x02).at(-1)?.[4];
  assert.equal((await get("/api/state")).cameras[0].live, true);
  assert.equal(lastTally(), 0x02, "without NDI: the camera's own tally command, on");
  atem.program = 1; atem.sendTally();
  await wait(300);
  assert.equal((await get("/api/state")).cameras[0].live, false);
  assert.equal(lastTally(), 0x03, "and off");
  const onAir = (await get("/api/state")).atem;
  assert.deepEqual([onAir.program?.name, onAir.preview?.name], ["Cam 1", "Camera 2"], "what's on program and preview, by the ATEM's names");
  // Everything we sent the switcher is a hello or an acknowledgement (no commands).
  for (const m of atem.received) assert.ok(((m[0] >> 3) & 0x12) && m.length <= 20, `only hellos and acks: ${m.toString("hex")}`);
});

test("the Live rule: a camera on program doesn't move unless the operator says so", async () => {
  atem.program = 3; atem.sendTally();
  await wait(300);
  const before = cam.commands.length;
  const r = await post("/api/cam/cam1/goto", { pan: 10, tilt: 0, zoom: 0 });
  assert.equal(r.live, true);
  assert.equal(cam.commands.slice(before).filter((m) => m[1] === 0x01 && m[2] === 0x06 && m[3] === 0x02).length, 0, "no move sent");
  assert.equal((await post("/api/cam/cam1/drive", { pan: 0, tilt: 0 })).ok, true, "stopping is always allowed");
  assert.equal((await post("/api/cam/cam1/tracking", { on: false })).ok, true, "tracking off is always allowed");
  assert.equal((await post("/api/cam/cam1/goto", { pan: 10, tilt: 0, zoom: 0, allowLive: true })).ok, true);
  assert.equal((await post("/api/cam/cam1/live-guard", { on: false })).liveGuard, false);
  assert.equal((await get("/api/state")).cameras[0].liveGuard, false);
  assert.equal((await post("/api/cam/cam1/goto", { pan: 10, tilt: 0, zoom: 0 })).ok, true, "Live warning off: moves go through");
  await post("/api/cam/cam1/live-guard", { on: true });
  assert.equal((await post("/api/cam/cam1/goto", { pan: 10, tilt: 0, zoom: 0 })).live, true, "and back on");
  atem.program = 1; atem.sendTally();
  await wait(300);
});

// https (lib/tls.js): the authority and this Mac's certificate, trusted by a client that trusts the authority.
test("https: makes a certificate authority and a server certificate that it signs", async () => {
  const { ensureCerts } = await import("../lib/tls.js");
  const os = await import("node:os"); const fs = await import("node:fs"); const https = await import("node:https"); const crypto = await import("node:crypto");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "certs-"));
  const a = ensureCerts(dir);
  const ca = new crypto.X509Certificate(a.ca), cert = new crypto.X509Certificate(a.cert);
  assert.ok(ca.ca, "authority is a CA");
  assert.ok(cert.verify(ca.publicKey), "signed by the authority");
  assert.match(cert.subjectAltName, /IP Address:127\.0\.0\.1/);
  assert.match(cert.subjectAltName, /DNS:localhost/);
  const b = ensureCerts(dir); // nothing changed: same certificate
  assert.equal(b.cert.toString(), a.cert.toString());
  const caBefore = a.ca.toString();
  const c = ensureCerts(dir, Date.now() + 790 * 86400_000); // near expiry: new certificate, same authority
  assert.notEqual(c.cert.toString(), a.cert.toString()); assert.equal(c.ca.toString(), caBefore);
  const srv = https.createServer({ key: c.key, cert: c.cert }, (q, r) => r.end("ok"));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const body = await new Promise((res, rej) => https.get({ host: "127.0.0.1", port: srv.address().port, path: "/", ca: c.ca }, (r) => { let d = ""; r.on("data", (x) => d += x); r.on("end", () => res(d)); }).on("error", rej));
  srv.close();
  assert.equal(body, "ok");
});

// Planning Center's "future" plans include today's all day: once today's service started more than
// 4 hours ago and a later plan exists, that one is next (Dec 6: today's vocalists stayed all afternoon).
test("pco: next plan skips today's once the service is over", async () => {
  const { Pco: PCO } = await import("../lib/pco.js");
  const plan = (id, hoursAgo) => ({ id, attributes: { title: id, dates: id, sort_date: new Date(Date.now() - hoursAgo * 3600_000).toISOString() } });
  const make = (data) => Object.assign(Object.create(PCO.prototype), { get: async (path) => ({ data: /filter=future/.test(path) ? data : [] }) });
  assert.equal((await make([plan("today", 6), plan("next", -160)]).nextPlan("1")).id, "next");
  assert.equal((await make([plan("today", 2), plan("next", -160)]).nextPlan("1")).id, "today", "during the service it's still today");
  assert.equal((await make([plan("only", 6)]).nextPlan("1")).id, "only");
  const one = Object.assign(Object.create(PCO.prototype), { get: async (path) => { if (/plans\/90179756$/.test(path)) return { data: plan("90179756", -160) }; throw new Error("404"); } });
  assert.equal((await one.plan("1", "90179756")).id, "90179756");
  assert.equal(await one.plan("1", "nope"), null);
});

// Hold inside lines re-centres with an eased pan (Dec 6: small moves looked robotic): speed steps
// rise, fall as it nears the target, and it lands within a few counts.
test("ease: pan ramps up, slows down and lands on target", async () => {
  const { easePan, brakeStep, topStep } = await import("../lib/ease.js");
  const cam = { pan: 0, tilt: 50, v: 0, t: Date.now(), moves: [],
    advance() { const now = Date.now(); this.pan += this.v * (now - this.t) / 1000; this.t = now; },
    async position() { this.advance(); return { pan: Math.round(this.pan), tilt: this.tilt, zoom: 0 }; },
    driveSteps(p) { this.advance(); this.v = p === 0 ? 0 : Math.sign(p) * (15 + 7.5 * Math.abs(p)); },
    goTo(q) { this.advance(); this.v = 0; this.moves.push(q); this.pan = q.pan; } };
  const r = await easePan(cam, 160, { tick: 40, ramp: 120 });
  assert.equal(r.arrived, true, JSON.stringify(r));
  const peak = Math.max(...r.steps);
  assert.ok(r.steps[0] === 1, "starts at the slowest step");
  assert.ok(peak > 1, "speeds up");
  assert.ok(r.steps.at(-1) < peak, "slows down before stopping");
  // Trail-off (Dec 20): the slow-down walks down one step at a time and ends in a glide at step 1.
  assert.equal(r.steps.at(-1), 1, "ends at the slowest step");
  const fall = r.steps.slice(r.steps.lastIndexOf(peak) + 1);
  assert.ok(fall.every((v, i) => i === 0 || v === fall[i - 1] - 1), `the fall is one step at a time (${r.steps})`);
  assert.ok(fall.length >= 3, `a long tail (${r.steps})`);
  assert.equal(cam.tilt, 50, "tilt untouched");
  assert.ok(Math.abs(cam.pan - 160) <= 6);
  // Leftward too, and nothing to do when already there.
  const l = await easePan(cam, 40, { tick: 40, ramp: 120 });
  assert.equal(l.arrived, true); assert.ok(Math.abs(cam.pan - 40) <= 6);
  assert.deepEqual((await easePan(cam, Math.round(cam.pan))).steps, []);
  assert.equal(brakeStep(10), 1); assert.equal(topStep(1000, 2, 6), 6);
});

// Updates (Dec 8): the keeper runs the server; POST /api/update pulls and the keeper restarts it into
// the new version. Done on a throwaway clone of this repo with a new commit on its "GitHub".
test("update: pull from GitHub, restart into the new version", { timeout: 60000 }, async () => {
  const { execFileSync, spawn: sp } = await import("node:child_process");
  const os = await import("node:os"); const fs = await import("node:fs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upd-"));
  const repo = path.join(here, "..", "..");
  const g = (cwd, ...a) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf8" }).trim();
  // "GitHub" = a bare copy of this repo with everything as it is now committed into it.
  const work = path.join(tmp, "work"); fs.cpSync(repo, work, { recursive: true, filter: (f) => !/node_modules|\/\.git\/|certs|camera-control\.log/.test(f) });
  fs.rmSync(path.join(work, ".git"), { recursive: true, force: true });
  g(tmp, "init", "-q", "-b", "main", work); g(work, "add", "-A"); g(work, "commit", "-qm", "base");
  const origin = path.join(tmp, "origin.git"); execFileSync("git", ["clone", "-q", "--bare", work, origin]);
  const mac = path.join(tmp, "mac"); execFileSync("git", ["clone", "-q", origin, mac]);
  const PORT2 = 18000 + Math.floor(Math.random() * 1000), dir = fs.mkdtempSync(path.join(os.tmpdir(), "updcfg-"));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ cameras: [] }));
  const srv = sp(process.execPath, [path.join(mac, "web", "server.js")], { env: { ...process.env, PORT: String(PORT2), CAMERA_CONTROL_CONFIG: path.join(dir, "config.json"), CAMERA_CONTROL_ACCESS_DIR: dir, CAMERA_CONTROL_NO_KEYCHAIN: "1", CAMERA_CONTROL_NO_VIDEO: "1", CAMERA_CONTROL_NO_DOWNLOAD: "1", CAMERA_CONTROL_NO_NDI: "1", CAMERA_CONTROL_NO_HTTPS: "1" }, stdio: "ignore" });
  const call = (p, b) => fetch(`http://127.0.0.1:${PORT2}${p}`, b ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) } : {}).then((r) => r.json()).catch(() => null);
  try {
    let v; for (let i = 0; i < 40 && !(v = await call("/api/version"))?.ok; i++) await new Promise((r) => setTimeout(r, 200));
    assert.equal(v.kept, true, "running under the keeper");
    const before = (await call("/api/state")).boot;
    assert.equal((await call("/api/update", { check: true })).behind, 0);
    // A new version arrives on "GitHub".
    fs.writeFileSync(path.join(work, "web", "public", "UPDATED.txt"), "new"); g(work, "add", "-A"); g(work, "commit", "-qm", "New feature"); g(work, "push", "-q", origin, "main");
    const chk = await call("/api/update", { check: true });
    assert.equal(chk.behind, 1); assert.equal(chk.new[0].subject, "New feature");
    const up = await call("/api/update", {});
    assert.equal(up.ok, true, JSON.stringify(up)); assert.equal(up.restarting, true);
    let after = null;
    for (let i = 0; i < 60; i++) { await new Promise((r) => setTimeout(r, 250)); const st = await call("/api/state"); if (st?.boot && st.boot !== before) { after = st; break; } }
    assert.ok(after, "came back with a new boot id");
    assert.equal((await call("/api/version")).subject, "New feature");
    assert.ok(fs.existsSync(path.join(mac, "web", "public", "UPDATED.txt")));
    assert.equal((await call("/api/update", {})).changed, false, "nothing more to do");
  } finally { srv.kill(); await new Promise((r) => setTimeout(r, 500)); }
});
