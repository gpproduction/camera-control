// The Companion module against the real Camera Control server and the pretend camera.
// Run with `npm test` in companion/ (uses a stand-in for Companion itself).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fakeCamera } from "../../web/test/fake-camera.js";
import { fakeAtem } from "../../web/test/fake-atem.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = 19000 + Math.floor(Math.random() * 900);
const base = `http://127.0.0.1:${PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 5000) => { for (let t = 0; t < ms; t += 100) { if (await f()) return true; await wait(100); } return false; };
let cam, atem, server, m;
const post = async (p, b = {}) => (await fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) })).json();
const act = (id, options) => m.actions[id].callback({ options });
const fb = (id, options) => m.feedbacks[id].callback({ options });

before(async () => {
  cam = await fakeCamera();
  atem = await fakeAtem();
  const cfg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cc-comp-")), "config.json");
  fs.writeFileSync(cfg, JSON.stringify({ atem: { host: "127.0.0.1", port: atem.port }, cameras: [{ id: "cam1", name: "Cam 1", host: "127.0.0.1", atemInput: 3, viscaPort: cam.viscaPort, httpPort: cam.httpPort, login: { user: "admin", pass: "secret" }, shots: [] }] }));
  server = spawn(process.execPath, [path.join(here, "..", "..", "web", "server.js")], { env: { ...process.env, PORT: String(PORT), CAMERA_CONTROL_CONFIG: cfg, CAMERA_CONTROL_NO_KEYCHAIN: "1", CAMERA_CONTROL_NO_VIDEO: "1", CAMERA_CONTROL_NO_DOWNLOAD: "1", CAMERA_CONTROL_NO_NDI: "1" }, stdio: "ignore" });
  await until(async () => { try { return (await (await fetch(base + "/api/state")).json()).cameras[0].online; } catch { return false; } });
  await post("/api/cam/cam1/shot/save", { name: "Pulpit" });
  await import("../src/main.js");
  m = new globalThis.__ModuleClass();
  await m.init({ host: "127.0.0.1", port: PORT, secret: "", poll: 250 });
  await until(() => m.status === "ok" && m.presets?.shot_cam1_Pulpit);
});
after(async () => { await m?.destroy(); server?.kill(); cam?.close(); atem?.close(); });

test("connects and builds buttons from the server's shots", () => {
  assert.equal(m.status, "ok");
  assert.ok(m.presets.shot_cam1_Pulpit, "a Go button for the saved shot");
  assert.ok(m.presets.track_cam1 && m.presets.move_cam1_up && m.presets.atem);
  assert.equal(m.vars.c1_name, "Cam 1");
});

test("Go, tracking toggle and the feedbacks", async () => {
  await act("go", { cam: "cam1", shot: "Pulpit", allowLive: false });
  assert.ok(await until(() => m.vars.c1_shot === "Pulpit"));
  assert.equal(fb("current_shot", { cam: "cam1", shot: "Pulpit" }), true);
  await act("track", { cam: "cam1", mode: "toggle", allowLive: false });
  assert.ok(await until(() => fb("tracking", { cam: "cam1" })));
  assert.equal(m.vars.c1_tracking, "On");
  await act("track", { cam: "cam1", mode: "toggle", allowLive: false });
  assert.ok(await until(() => !fb("tracking", { cam: "cam1" })));
});

test("size and Tilt Lock", async () => {
  await act("size", { cam: "cam1", size: "longshot", allowLive: false });
  assert.ok(await until(() => fb("size", { cam: "cam1", size: "longshot" })));
  await act("size", { cam: "cam1", size: "close", allowLive: false });
  assert.ok(await until(() => fb("size", { cam: "cam1", size: "close" })));
  await act("size", { cam: "cam1", size: "mediumshot", allowLive: false });
  await act("tilt_lock", { cam: "cam1", mode: "on" });
  assert.ok(await until(() => fb("tilt_lock", { cam: "cam1" })));
  await act("tilt_lock", { cam: "cam1", mode: "toggle" });
  assert.ok(await until(() => !fb("tilt_lock", { cam: "cam1" })));
});

test("hold to move sends drive repeatedly, release stops", async () => {
  const before = cam.commands.length;
  await act("move_start", { cam: "cam1", dir: "left", speed: 0.5, allowLive: false });
  await wait(700);
  await act("move_stop", { cam: "cam1" });
  await wait(200);
  const drives = cam.commands.slice(before).filter((c) => c[1] === 0x01 && c[2] === 0x06 && c[3] === 0x01);
  assert.ok(drives.length >= 3, `drive sent while held (${drives.length})`);
  const last = drives.at(-1);
  assert.deepEqual([...last.slice(6, 8)], [0x03, 0x03], "last drive is a stop");
});

test("refuses to move a camera on Live unless the button allows it", async () => {
  atem.program = 3; atem.sendTally();
  assert.ok(await until(() => fb("live", { cam: "cam1" })));
  m.logs.length = 0;
  await act("home", { cam: "cam1", allowLive: false });
  assert.ok(m.logs.some((l) => /Move even if Live/.test(l)), m.logs.join("\n"));
  assert.equal(m.vars.c1_tally, "LIVE");
  assert.equal(m.vars.atem_live, "Camera 3");
  atem.program = 1; atem.sendTally();
});

test("Moving shots: buttons appear, run and stop", async () => {
  await post("/api/cam/cam1/move/save", { name: "Sweep", from: { pan: 0, tilt: 0, zoom: 0 }, to: { pan: 300, tilt: 0, zoom: 0 }, seconds: 30 });
  assert.ok(await until(() => m.presets?.mv_cam1_Sweep && m.presets.mvslow_cam1_Sweep));
  assert.ok(!m.presets.shot_cam1_Sweep, "not also a plain Go button");
  await act("mshot_run", { cam: "cam1", move: "Sweep", way: "toggle", allowLive: false });
  assert.ok(await until(() => fb("moving", { cam: "cam1", move: "Sweep" })));
  await act("mshot_time", { cam: "cam1", move: "Sweep", seconds: 5, how: "add" });
  assert.ok(await until(() => m.state.cameras[0].shots.find((s) => s.name === "Sweep")?.seconds === 35));
  await act("mshot_run", { cam: "cam1", move: "Sweep", way: "toggle", allowLive: false });
  assert.ok(await until(() => !fb("moving", { cam: "cam1", move: "Sweep" })));
});
