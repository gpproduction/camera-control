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
  server = spawn(process.execPath, [path.join(here, "..", "server.js")], { env: { ...process.env, PORT: String(PORT), CAMERA_CONTROL_CONFIG: configFile, CAMERA_CONTROL_NO_KEYCHAIN: "1", CAMERA_CONTROL_NO_VIDEO: "1", CAMERA_CONTROL_NO_DOWNLOAD: "1", CAMERA_CONTROL_NO_NDI: "1" }, stdio: "ignore" });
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
    { env: { ...process.env, PORT: String(port), HOST: "0.0.0.0", CAMERA_CONTROL_ACCESS_DIR: dir, CAMERA_CONTROL_CONFIG: path.join(dir, "config.json"), CAMERA_CONTROL_NO_VIDEO: "1", CAMERA_CONTROL_NO_DOWNLOAD: "1", CAMERA_CONTROL_NO_NDI: "1" }, stdio: ["ignore", "pipe", "ignore"] });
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

test("tracking on and off use the settings call, not the menu command (which shows on SDI)", async () => {
  assert.equal((await post("/api/cam/cam1/tracking", { on: true })).ok, true);
  assert.equal(cam.track.trackMode, "tracking");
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

test("Moving shots: saves two positions, glides between them in about the time asked, can be sped up and stopped", async () => {
  cam.motion = true; cam.panSign = -1; // this pretend camera counts pan the other way round
  try {
    atem.program = 1; atem.sendTally(); await wait(200); // camera not on Live
    cam.vel = null; cam.pan = 0; cam.tilt = 0; cam.zoom = 1000;
    const a = await post("/api/cam/cam1/move/save", { name: "Pan across", from: { pan: 0, tilt: 0, zoom: 1000 }, to: { pan: 600, tilt: -60, zoom: 2600 }, seconds: 6 });
    assert.equal(a.ok, true, a.error);
    const shot = (await get("/api/state")).cameras[0].shots.find((s) => s.name === "Pan across");
    assert.equal(shot.kind, "move"); assert.equal(shot.seconds, 6);
    const t0 = Date.now();
    assert.equal((await post("/api/cam/cam1/move/run", { name: "Pan across" })).ok, true);
    await wait(2500);
    const mid = (await get("/api/state")).cameras[0].moving;
    assert.ok(mid && mid.progress > 0.2 && mid.progress < 0.7, `part way: ${JSON.stringify(mid)}`);
    const p = cam.pan;
    assert.ok(p > 100 && p < 500, `pan part way (${Math.round(p)})`);
    for (let i = 0; i < 60 && (await get("/api/state")).cameras[0].moving; i++) await wait(200);
    const took = (Date.now() - t0) / 1000;
    assert.ok(took > 4.5 && took < 9, `took about 6 s (${took.toFixed(1)})`);
    await wait(300);
    assert.ok(Math.abs(cam.pan - 600) <= 6 && Math.abs(cam.tilt + 60) <= 6 && Math.abs(cam.zoom - 2600) <= 60, `ended at position 2 (${Math.round(cam.pan)}, ${Math.round(cam.tilt)}, ${Math.round(cam.zoom)})`);
    // Backwards, then faster while it runs, then stop.
    await post("/api/cam/cam1/move/run", { name: "Pan across", reverse: true });
    await wait(1200);
    assert.equal((await post("/api/cam/cam1/move/speed", { name: "Pan across", seconds: 3 })).seconds, 3);
    await wait(800);
    assert.equal((await post("/api/cam/cam1/move/stop")).was, true);
    await wait(300);
    const stopped = cam.pan; await wait(400);
    assert.ok(Math.abs(cam.pan - stopped) < 2, "stopped moving");
    assert.equal((await get("/api/state")).cameras[0].moving, null);
    // Slower than the camera's slowest steps (a 40-count pan and a zoom over 6 s): it creeps,
    // and still takes the whole time instead of finishing early.
    await post("/api/cam/cam1/move/save", { name: "Creep", from: { pan: 0, tilt: 0, zoom: 1000 }, to: { pan: 40, tilt: 0, zoom: 1800 }, seconds: 6 });
    const c0 = Date.now();
    await post("/api/cam/cam1/move/run", { name: "Creep" });
    for (let i = 0; i < 40 && !((await get("/api/state")).cameras[0].moving?.stage === "moving"); i++) await wait(100);
    const g0 = Date.now();
    await wait(3000);
    assert.ok(cam.pan > 8 && cam.pan < 32, `pan half way at half time (${Math.round(cam.pan)})`);
    assert.ok(cam.zoom > 1200 && cam.zoom < 1600, `zoom half way at half time (${Math.round(cam.zoom)})`);
    for (let i = 0; i < 60 && (await get("/api/state")).cameras[0].moving; i++) await wait(200);
    const glid = (Date.now() - g0) / 1000;
    assert.ok(glid > 5.3 && glid < 8, `creep took the whole 6 s (${glid.toFixed(1)}, ${((Date.now() - c0) / 1000).toFixed(1)} with the cue)`);
    await wait(300);
    assert.ok(Math.abs(cam.pan - 40) <= 2 && Math.abs(cam.zoom - 1800) <= 20, "creep ended at position 2");
    await post("/api/cam/cam1/shot/delete", { name: "Creep" });
    // Focus on a zoom: the first run learns the camera's zoom→focus curve and autofocuses the
    // end; the next run steers focus itself (manual focus), then puts autofocus back.
    cam.lens = true; cam.focusMode = 2; cam.focusModes = []; cam.focusSent = 0;
    cam.pan = 0; cam.tilt = 0; cam.zoom = 1000;
    await post("/api/cam/cam1/move/save", { name: "Push", from: { pan: 0, tilt: 0, zoom: 1000 }, to: { pan: 0, tilt: 0, zoom: 3000 }, seconds: 3 });
    const runToEnd = async (body) => { await post("/api/cam/cam1/move/run", body); await wait(300); for (let i = 0; i < 60 && (await get("/api/state")).cameras[0].moving; i++) await wait(200); await wait(3500); };
    await runToEnd({ name: "Push" });
    let pushCfg = JSON.parse(fs.readFileSync(configFile, "utf8")).cameras[0].shots.find((x) => x.name === "Push");
    assert.ok(pushCfg.focusCurve?.length >= 3 && pushCfg.focus1 != null && pushCfg.focus2 != null, "first run learnt the focus curve and both ends");
    assert.equal(cam.focusSent, 0, "first run left focus to the camera");
    await runToEnd({ name: "Push", reverse: true });
    assert.ok(cam.focusSent > 3, `second run steered focus (${cam.focusSent} focus commands)`);
    assert.deepEqual(cam.focusModes.slice(-2), [3, 2], "manual focus during the move, autofocus after");
    cam.lens = false;
    await post("/api/cam/cam1/shot/delete", { name: "Push" });
    // It's a move like any other: refused on Live.
    atem.program = 3; atem.sendTally(); await wait(300);
    assert.equal((await post("/api/cam/cam1/move/run", { name: "Pan across" })).live, true);
    atem.program = 1; atem.sendTally(); await wait(200);
  } finally { cam.motion = false; cam.panSign = 1; await post("/api/cam/cam1/shot/delete", { name: "Pan across" }); }
});
