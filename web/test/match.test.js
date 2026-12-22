import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Obs } from "../lib/obs.js";
import { fakeCamera } from "./fake-camera.js";
import { fakeObs } from "./fake-obs.js";
import { spawn } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("OBS link: logs in with the password, lists sources, takes stills, and refuses anything else", async () => {
  const cam = await fakeCamera(); const obs = await fakeObs(cam);
  try {
    const bad = new Obs();
    assert.equal(await bad.connect("127.0.0.1", obs.port, "wrong"), false);
    assert.match(bad.state, /password/);
    const o = new Obs();
    assert.equal(await o.connect("127.0.0.1", obs.port, "obspass"), true);
    const src = await o.sources();
    assert.deepEqual(src.inputs.map((i) => i.name), ["ATEM Multiview", "Mic"]);
    const jpg = await o.still("ATEM Multiview", 320);
    assert.ok(jpg.length > 100);
    await assert.rejects(o.request("SetCurrentProgramScene", { sceneName: "x" }), /only reads/);
    await assert.rejects(o.request("StartStream"), /only reads/);
    assert.ok(!obs.requests.some((r) => /^(Set|Start|Stop|Trigger|Toggle)/.test(r)), "nothing that changes OBS was sent");
    o.close(); bad.close();
  } finally { obs.close(); cam.close?.(); }
});

test("server: OBS stills, PTZ picture settings, looks, and the Live rule", async () => {
  const cam = await fakeCamera(); const obs = await fakeObs(cam);
  const { fakeAtem } = await import("./fake-atem.js"); const atem = await fakeAtem();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-match-"));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ atem: { host: "127.0.0.1", port: atem.port },
    cameras: [{ id: "cam1", name: "Cam 1", host: "127.0.0.1", atemInput: 3, viscaPort: cam.viscaPort, httpPort: cam.httpPort, login: { user: "admin", pass: "secret" }, shots: [{ name: "Old", preset: 12 }] }] }));
  // An old shot with only a preset (saved before positions were kept), with the camera's
  // picture as it was then.
  cam.pan = 500; cam.tilt = 20; cam.zoom = 3000; cam.color.k = 0x10;
  cam.presets.set(12, { pan: 500, tilt: 20, zoom: 3000, color: { ...cam.color } });
  cam.pan = 0; cam.tilt = 0; cam.zoom = 0; cam.color.k = 0x31;
  const PORT = 19000 + Math.floor(Math.random() * 800), base = `http://127.0.0.1:${PORT}`;
  const srv = spawn(process.execPath, [path.join(here, "..", "server.js")], { env: { ...process.env, PORT: String(PORT), CAMERA_CONTROL_CONFIG: path.join(dir, "config.json"), CAMERA_CONTROL_NO_KEYCHAIN: "1", CAMERA_CONTROL_NO_VIDEO: "1", CAMERA_CONTROL_NO_DOWNLOAD: "1", CAMERA_CONTROL_NO_NDI: "1", CAMERA_CONTROL_NO_HTTPS: "1" }, stdio: "ignore" });
  const get = async (p) => (await fetch(base + p)).json();
  const post = async (p, b = {}) => (await fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) })).json();
  try {
    for (let i = 0; i < 50; i++) { try { if ((await get("/api/state")).cameras[0].online) break; } catch {} await wait(100); }
    assert.equal((await post("/api/obs/setup", { host: "127.0.0.1", port: obs.port, password: "obspass", source: "ATEM Multiview" })).ok, true);
    const o = await get("/api/obs");
    assert.equal(o.state, "connected"); assert.equal(o.source, "ATEM Multiview"); assert.equal(o.hasPassword, true);
    assert.ok(!JSON.stringify(o).includes("obspass"), "the OBS password never goes to the page");
    assert.ok(!fs.readFileSync(path.join(dir, "config.json"), "utf8").includes("obspass"), "nor into config.json");
    const r = await fetch(base + "/api/obs/still");
    assert.equal(r.status, 200); assert.equal(r.headers.get("content-type"), "image/jpeg");

    const c0 = (await get("/api/cam/cam1/color")).color;
    assert.deepEqual(c0, { wb: "onepush", kelvin: 7400, rTune: -2, bTune: 3, saturation: 4, hue: 7, brightness: 8 }, "as read from the real Move 4K");
    const c1 = (await post("/api/cam/cam1/color", { wb: "var", kelvin: 4300, rTune: 1, bTune: -1, brightness: 9 })).color;
    assert.deepEqual(c1, { ...c0, wb: "var", kelvin: 4300, rTune: 1, bTune: -1, brightness: 9 });
    assert.equal((await post("/api/cam/cam1/color", { kelvin: 99999 })).color.kelvin, 8000, "clamped to the camera's range");

    assert.equal((await post("/api/cam/cam1/look/save", { name: "Sunday" })).ok, true);
    await post("/api/cam/cam1/color", { kelvin: 3000 });
    assert.equal((await post("/api/cam/cam1/look/apply", { name: "Sunday" })).ok, true);
    await wait(200);
    assert.equal((await get("/api/cam/cam1/color")).color.kelvin, 8000);
    assert.equal((await get("/api/state")).cameras[0].looks[0].name, "Sunday");

    // Go to the old preset-only shot: it gets there, the picture settings stay as they are now.
    const now = (await get("/api/cam/cam1/color")).color;
    assert.equal((await post("/api/cam/cam1/shot/recall", { name: "Old" })).ok, true);
    for (let i = 0; i < 60 && !(await get("/api/state")).cameras[0].shots.find((s) => s.name === "Old").position; i++) await wait(100);
    assert.deepEqual([cam.pan, cam.tilt, cam.zoom], [500, 20, 3000]);
    assert.deepEqual((await get("/api/cam/cam1/color")).color, now, "picture settings put back after the preset");
    assert.ok((await get("/api/state")).cameras[0].shots.find((s) => s.name === "Old").position, "and the position is kept for next time");
    const recalls = () => cam.commands.filter((m) => m[1] === 1 && m[2] === 4 && m[3] === 0x3f && m[4] === 2).length;
    const n = recalls();
    cam.pan = 0; cam.color.k = 0x05;
    await post("/api/cam/cam1/shot/recall", { name: "Old" }); await wait(300);
    assert.equal(recalls(), n, "the second time it goes by position, without the preset");
    assert.equal(cam.pan, 500); assert.equal(cam.color.k, 0x05);

    atem.program = 3; atem.sendTally(); await wait(300);
    assert.equal((await post("/api/cam/cam1/color", { kelvin: 5000 })).live, true, "a Live camera's picture isn't changed without asking");
    assert.equal((await post("/api/cam/cam1/color", { kelvin: 5000, allowLive: true })).color.kelvin, 5000);
  } finally { srv.kill(); obs.close(); atem.close?.(); cam.close?.(); }
});

test("Planning Center: next plan's people (no one who declined), read-only, photos only from Planning Center", async () => {
  const { fakePco } = await import("./fake-pco.js");
  const pco = await fakePco();
  const cam = await fakeCamera();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-pco-"));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ cameras: [{ id: "cam1", name: "Cam 1", host: "127.0.0.1", viscaPort: cam.viscaPort, httpPort: cam.httpPort, login: { user: "admin", pass: "secret" }, shots: [] }] }));
  const PORT = 19800 + Math.floor(Math.random() * 150), base = `http://127.0.0.1:${PORT}`;
  const srv = spawn(process.execPath, [path.join(here, "..", "server.js")], { env: { ...process.env, PORT: String(PORT), CAMERA_CONTROL_PCO_URL: pco.url, CAMERA_CONTROL_CONFIG: path.join(dir, "config.json"), CAMERA_CONTROL_NO_KEYCHAIN: "1", CAMERA_CONTROL_NO_VIDEO: "1", CAMERA_CONTROL_NO_DOWNLOAD: "1", CAMERA_CONTROL_NO_NDI: "1", CAMERA_CONTROL_NO_HTTPS: "1" }, stdio: "ignore" });
  const get = async (p) => (await fetch(base + p)).json();
  const post = async (p, b = {}) => (await fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) })).json();
  try {
    for (let i = 0; i < 50; i++) { try { if ((await get("/api/state")).cameras[0].online) break; } catch {} await wait(100); }
    assert.equal((await get("/api/pco")).configured, false);
    await post("/api/pco/setup", { appId: "app", secret: "wrong" });
    assert.match((await get("/api/pco")).error, /token/);
    await post("/api/pco/setup", { secret: "sec" });
    const r = await get("/api/pco");
    assert.equal(r.serviceTypeId, "22", "picks the Sunday service type");
    assert.equal(r.plan.dates, "December 6, 2026");
    assert.deepEqual(r.people.map((p) => [p.name, p.positions.join("+")]), [["Ann Example", "Vocals+Keys"], ["Ben Sample", "Vocals"], ["Cy Test", "Drums"], ["Sam Speaker", "Speaking Pastor"]]);
    assert.equal(r.people[1].photo, null, "a photo from anywhere else is dropped");
    assert.deepEqual(r.positions, ["Vocals"]);
    assert.ok(pco.requests.every((x) => x.startsWith("GET ")), "only reads");
    assert.ok(!fs.readFileSync(path.join(dir, "config.json"), "utf8").includes("sec"), "the token isn't in config.json");
    const ann = r.people[0];
    const put = await post("/api/cam/cam1/shot/put", { name: ann.name, position: { pan: 10, tilt: 2, zoom: 900 }, scanned: true, person: { id: ann.personId, photo: ann.photo, position: "Vocals" } });
    assert.equal(put.ok, true);
    const shot = (await get("/api/state")).cameras[0].shots[0];
    assert.equal(shot.person.photo, ann.photo);
    const bad = await post("/api/cam/cam1/shot/put", { name: "X", position: { pan: 0, tilt: 0, zoom: 0 }, person: { id: "5", photo: "javascript:alert(1)" } });
    assert.equal(bad.shot.person.photo, undefined);
    await post("/api/cam/cam1/shot/recall", { name: ann.name }); await wait(200);
    assert.deepEqual([cam.pan, cam.tilt, cam.zoom], [10, 2, 900], "tapping the face goes to the person");
  } finally { srv.kill(); pco.close(); cam.close(); }
});
