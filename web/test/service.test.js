// Following the service (Backstage), this week's people (Planning Center), stand-in spots,
// OBS chapter markers, operator mode and the Switcher tab, against pretend services.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fakeCamera } from "./fake-camera.js";
import { fakeAtem } from "./fake-atem.js";
import { fakeObs } from "./fake-obs.js";
import { fakePco } from "./fake-pco.js";
import { whereWeAre, matchItem } from "../lib/backstage.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 20000 + Math.floor(Math.random() * 900), base = `http://127.0.0.1:${PORT}`;
const get = async (p) => (await fetch(base + p)).json();
const post = async (p, b = {}) => (await fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) })).json();
const until = async (f, ms = 5000) => { for (let t = 0; t < ms; t += 100) { try { if (await f()) return true; } catch {} await wait(100); } return false; };
let cam, atem, obs, pco, bs, srv, dir;

// A pretend Backstage: the plan with leaders, and what ProPresenter shows.
const bsChat = { enabled: true, stations: ["FOH", "Cameras", "ProPresenter", "Stage"], messages: [] };
const dash = {
  plan: { id: "900", title: "Advent 2", dates: "December 6, 2026", items: [
    { id: "i0", title: "Pre-service", type: "header" },
    { id: "i1", title: "Welcome", type: "item", leaders: [{ name: "Ben Sample", personId: "2", short: "Ben" }] },
    { id: "i2", title: "Joy to the World", type: "song", leaders: [{ name: "Ann Example", personId: "1", short: "Ann" }] },
    { id: "i3", title: "Sermon", type: "item", leaders: [{ name: "Josh Preacher", personId: "7", short: "Josh", prefix: "Pastor", photo: "https://avatars.planningcenteronline.com/uploads/person/7/a.jpg" }] },
  ] },
  live: { currentItemId: null }, propresenter: { connected: true, activePresentation: "Welcome" },
};

before(async () => {
  cam = await fakeCamera(); atem = await fakeAtem(); obs = await fakeObs(cam); pco = await fakePco();
  bs = http.createServer((req, res) => {
    const json = (code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.url === "/api/health") return json(200, { ok: true, version: "1", bootId: "x" });
    if (req.url === "/api/dashboard") return json(200, dash);
    // Production chat, as the real Backstage serves it (GET open; sends need the key).
    if (req.url === "/api/chat" && req.method === "GET") return json(200, bsChat);
    if (req.url?.startsWith("/api/chat") && req.method === "POST") {
      if (req.headers["x-chat-key"] !== "testkey-123") return json(401, { error: "Bad chat key" });
      let raw = ""; req.on("data", (d) => (raw += d));
      return req.on("end", () => {
        const b = JSON.parse(raw || "{}");
        const ack = req.url.match(/^\/api\/chat\/([^/]+)\/ack$/);
        if (ack) {
          const m = bsChat.messages.find((x) => x.id === decodeURIComponent(ack[1]));
          if (!m) return json(404, { error: "No such message" });
          m.acks[b.from] = Date.now();
          return json(200, { ok: true });
        }
        const to = /^@FOH\b/i.test(b.text ?? "") ? "FOH" : "all"; // enough of parseMention for the test
        bsChat.messages.unshift({ id: `m${bsChat.messages.length + 1}`, at: Date.now(), from: b.from, to, text: b.text, cue: false, acks: {} });
        return json(200, { ok: true });
      });
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => bs.listen(0, "127.0.0.1", r));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-svc-"));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ atem: { host: "127.0.0.1", port: atem.port }, obs: { host: "127.0.0.1", port: obs.port },
    cameras: [{ id: "cam1", name: "Cam 1", host: "127.0.0.1", atemInput: 3, viscaPort: cam.viscaPort, httpPort: cam.httpPort, login: { user: "admin", pass: "secret" },
      shots: [{ name: "Podium", preset: 10, position: { pan: 40, tilt: -5, zoom: 6000 } }, { name: "Pulpit", preset: 12 }] }] }));
  srv = spawn(process.execPath, [path.join(here, "..", "server.js")], { env: { ...process.env, PORT: String(PORT), CAMERA_CONTROL_PCO_URL: pco.url, CAMERA_CONTROL_CONFIG: path.join(dir, "config.json"),
    CAMERA_CONTROL_ACCESS_DIR: dir, CAMERA_CONTROL_NO_KEYCHAIN: "1", CAMERA_CONTROL_NO_VIDEO: "1", CAMERA_CONTROL_NO_DOWNLOAD: "1", CAMERA_CONTROL_NO_NDI: "1", CAMERA_CONTROL_NO_HTTPS: "1",
    CAMERA_CONTROL_VISION_HELPER: path.join(here, "fake-vision.js"), CAMERA_CONTROL_FAKE_FRAME: "1", CC_FAKE_BOX_FILE: path.join(dir, "box.txt") }, stdio: "ignore" });
  await until(async () => (await get("/api/state")).cameras[0].online);
  await post("/api/setup", { atemHost: "127.0.0.1" }); // keeps the test port (only the address changes)
  await post("/api/obs/setup", { password: "obspass" });
});
after(() => { srv?.kill(); cam?.close(); atem?.close(); obs?.close(); pco?.close(); bs?.close(); });

test("where we are: the item ProPresenter shows, the next real item, and who leads them", () => {
  const w = whereWeAre(dash);
  assert.equal(w.now.title, "Welcome"); assert.equal(w.next.title, "Joy to the World");
  assert.equal(w.next.leaders[0].personId, "1");
  assert.equal(matchItem(dash.plan.items, "Joy to the World (Christmas)"), "i2", "a presentation name containing the item's title matches");
  assert.equal(whereWeAre({ ...dash, live: { currentItemId: "i3" } }).next, null, "nothing after the last item");
  // A title twice on the plan (real plan, Dec 4: "Communion" first and again mid-service).
  const twice = [{ id: "a", title: "Communion" }, { id: "b", title: "Song" }, { id: "c", title: "Communion" }, { id: "d", title: "Message" }];
  assert.equal(matchItem(twice, "Communion", "b"), "c", "the one after the item that was on");
  assert.equal(matchItem(twice, "Communion"), "c", "else the later one");
});

test("Backstage: Up next in the state, follows ProPresenter, and OBS gets a chapter per item while recording", async () => {
  const r = await post("/api/backstage/setup", { url: `http://127.0.0.1:${bs.address().port}` });
  assert.equal(r.ok, true, r.state);
  let s = (await get("/api/state")).service;
  assert.equal(s.now.title, "Welcome"); assert.equal(s.next.title, "Joy to the World");
  obs.recording = true;
  dash.propresenter.activePresentation = "Joy to the World";
  assert.ok(await until(async () => (await get("/api/state")).service.next?.title === "Sermon"));
  s = (await get("/api/state")).service;
  assert.equal(s.next.leaders[0].prefix, "Pastor");
  assert.ok(await until(() => obs.chapters?.includes("Joy to the World")), "a chapter for the new item");
  obs.recording = false;
  dash.propresenter.activePresentation = "Sermon";
  assert.ok(await until(async () => (await get("/api/state")).service.now?.title === "Sermon"));
  await wait(400);
  assert.ok(!obs.chapters.includes("Sermon"), "no chapter when OBS isn't recording");
  assert.ok(!obs.requests.some((t) => /Set|Start|Stop/.test(t)), "OBS: only reads and chapters");
});

test("a sermon with no one assigned gets the Speaking Pastor from the plan (Service Order, Up Next, tiles)", async () => {
  await post("/api/pco/setup", { appId: "app", secret: "sec" });
  dash.plan.items.push({ id: "i9", title: "Message", type: "item" });
  try {
    assert.ok(await until(async () => (await get("/api/state")).service?.items?.find((x) => x.id === "i9")?.leaders?.[0]?.name === "Sam Speaker", 8000));
    const st = await get("/api/state");
    assert.equal(st.service.items.find((x) => x.id === "i3").leaders[0].name, "Josh Preacher", "an assigned sermon leader stays");
    assert.deepEqual(st.week.people.find((p) => p.personId === "5")?.leads, ["Message"]);
    // Typed as text in Backstage ("Ps. Sam", no Planning Center id): matched to the plan's person.
    dash.plan.items[dash.plan.items.length - 1].leader = "Ps. Sam";
    assert.ok(await until(async () => (await get("/api/state")).service?.items?.find((x) => x.id === "i9")?.leaders?.[0]?.personId === "5", 8000));
    const typed = (await get("/api/state")).service.items.find((x) => x.id === "i9").leaders[0];
    assert.equal(typed.name, "Sam Speaker"); assert.equal(typed.short, "Sam"); assert.ok(typed.photo);
  } finally {
    dash.plan.items.pop();
    await until(async () => !(await get("/api/state")).service?.items?.some((x) => x.id === "i9"), 8000);
  }
});

test("this week's people: on-stage positions plus item leaders (the pastor), last week's shots hidden", async () => {
  await post("/api/pco/setup", { appId: "app", secret: "sec" });
  assert.ok(await until(async () => (await get("/api/state")).week?.people?.find((p) => p.personId === "2")?.prefix, 8000));
  const wk = (await get("/api/state")).week;
  assert.deepEqual(wk.people.map((p) => p.name).sort(), ["Ann Example", "Ben Sample", "Josh Preacher"], "vocalists, plus the pastor who leads the sermon");
  const josh = wk.people.find((p) => p.personId === "7");
  assert.deepEqual(josh.leads, ["Sermon"]);
  assert.equal(josh.prefix, "Pastor", "the pastor's prefix (from Backstage's leader)");
  assert.equal(wk.people.find((p) => p.personId === "2").prefix, "Dr.", "prefixes from Planning Center");
  // The pastor isn't at soundcheck: he uses the Podium spot until he's seen there.
  const st = await post("/api/cam/cam1/shot/standin", { personId: "7", name: "Josh Preacher", photo: josh.photo, spot: "Podium" });
  assert.equal(st.ok, true, st.error);
  let shot = (await get("/api/state")).cameras[0].shots.find((x) => x.person?.id === "7");
  assert.equal(shot.standIn, "Podium"); assert.deepEqual(shot.position, { pan: 40, tilt: -5, zoom: 6000 });
  await post("/api/cam/cam1/shot/recall", { name: "Josh Preacher" }); await wait(200);
  assert.deepEqual([cam.pan, cam.tilt, cam.zoom], [40, -5, 6000]);
  // A spot saved before shots kept positions has only a preset: that works as a spot too.
  const st2 = await post("/api/cam/cam1/shot/standin", { personId: "2", name: "Ben Sample", spot: "Pulpit" });
  assert.equal(st2.ok, true, st2.error); assert.equal(st2.shot.preset, 12);
  const lk = await post("/api/cam/cam1/shot/look", { name: "Josh Preacher", look: { top: Array(16).fill(1 / 16), hair: Array(16).fill(1 / 16) } });
  assert.equal(lk.ok, true);
  shot = (await get("/api/state")).cameras[0].shots.find((x) => x.person?.id === "7");
  assert.equal(shot.standIn, null, "seen there once: no longer a stand-in");
  assert.ok(shot.look);
});

// Zoom (Dec 8): creeping was tried and turned off (choppy on camera).
test("zoom: a gentle zoom uses the camera's slowest speed (creep is off); more uses faster speeds", async () => {
  await wait(3000); // let earlier tests' moves finish
  cam.commands.length = 0;
  await post("/api/cam/cam1/zoom", { v: 0.05, allowLive: true });
  const hex = () => cam.commands.map((c) => Buffer.from(c).toString("hex"));
  assert.ok(hex().includes("8101040720ff"), `gentle = speed 0 (81 01 04 07 20): ${hex().join(" ")}`);
  assert.ok(!hex().some((h) => h.startsWith("81010447")), "no zoom-to steps");
  await post("/api/cam/cam1/zoom", { v: -0.6, allowLive: true });
  assert.ok(hex().some((h) => /^810104073[1-7]ff$/.test(h)), "a bigger zoom uses a faster speed");
  await post("/api/cam/cam1/zoom", { v: 0, allowLive: true });
});

// Dec 22: the real camera sat soft all morning — a one-push ("Once") leaves the Move 4K's lens
// HOLDING (mode 4) and continuous autofocus never comes back, while the panel said Auto.
test("focus: Once can't kill autofocus (the one-push hold goes back to auto), and a stray hold is repaired", async () => {
  cam.lens = true; cam.focusMode = 2;
  assert.equal((await post("/api/cam/cam1/focus", {})).ok, true);
  assert.ok(await until(() => cam.onePushes >= 1), "the one-push was sent");
  assert.ok(await until(() => cam.focusMode === 2, 4000), "held at 4, then put back to auto");
  assert.equal((await get("/api/cam/cam1/focus-mode")).mode, "auto");
  cam.focusMode = 4; // a hold from elsewhere (IR remote, a preset): the next look repairs it
  assert.equal((await get("/api/cam/cam1/focus-mode")).mode, "auto");
  assert.ok(await until(() => cam.focusMode === 2), "repaired");
  cam.focusMode = 3; // and real Manual stays manual
  assert.equal((await get("/api/cam/cam1/focus-mode")).mode, "manual");
  assert.equal(cam.focusMode, 3);
  cam.focusMode = 2; cam.lens = false;
});

// Dec 23: Restart in Setup → Cameras — off, on, and back to where it was pointing.
test("restart: standby, wake, and the camera is sent back to its shot", { timeout: 20000 }, async () => {
  cam.pan = 1234; cam.tilt = 55; cam.zoom = 4000; cam.power = "on";
  const r = await post("/api/cam/cam1/restart", { allowLive: true });
  assert.equal(r.ok, true);
  assert.equal(r.power, "on");
  assert.equal(cam.power, "on", "ends awake");
  assert.ok(r.restored, "sent back to its shot");
  assert.equal(cam.pan, 1234); assert.equal(cam.tilt, 55);
});

// The log's red dot (Dec 8): a connection lost or back by itself; the first connect after start isn't one.
test("log: a camera dropping and coming back is marked; the start isn't", async () => {
  const before = (await get("/api/state")).log;
  assert.ok(before.some((e) => e.start && /started/.test(e.s)), "the start is in the log");
  assert.ok(!before.some((e) => e.drop && /Cam 1/.test(e.s)), JSON.stringify(before.filter((e) => e.drop)));
  for (const s of cam.sockets) s.destroy();
  assert.ok(await until(async () => (await get("/api/state")).log.filter((e) => e.drop && /Cam 1/.test(e.s)).length >= 2, 15000), "lost and back, both marked");
  const log = (await get("/api/state")).log;
  assert.ok(log.some((e) => e.drop && /Cam 1: connected/.test(e.s)) && log.some((e) => e.drop && /Cam 1: disconnected/.test(e.s)), JSON.stringify(log.slice(0, 8)));
  assert.ok(fs.existsSync(path.join(dir, "log.json")) || await until(() => fs.existsSync(path.join(dir, "log.json")), 2000), "kept on disk beside the config");
});

// Auto switch (Dec 13): off until turned on; a hand switch makes it hold; off again on request.
test("auto switch: on, holds after a hand switch, off", async () => {
  let st = await get("/api/autoswitch");
  assert.equal(st.on, false, "off until someone turns it on");
  assert.ok(Array.isArray(st.sections));
  assert.ok(await until(async () => (await get("/api/state")).atem?.online, 8000), "ATEM connected");
  const r = await post("/api/autoswitch", { on: true, from: "test" });
  assert.equal(r.on, true, JSON.stringify(r));
  assert.equal((await get("/api/state")).autoSwitch.on, true);
  await post("/api/switcher", { cmd: "program", source: 3 });
  assert.ok(await until(async () => /Holding/.test((await get("/api/autoswitch")).status), 3000), "a hand switch makes it wait");
  st = await post("/api/autoswitch", { on: false });
  assert.equal(st.on, false);
  const s2 = await post("/api/autoswitch", { settings: { pace: "fast", transition: "auto", inputs: [1, 2, 3, 4], wide: 4 } });
  assert.equal(s2.settings.pace, "fast"); assert.equal(s2.settings.wide, 4);
  // The PTZ here is input 3 (the camera's atemInput): asking for wide = the PTZ gets corrected.
  const s3 = await post("/api/autoswitch", { settings: { ...s2.settings, wide: 3 } });
  assert.equal(s3.settings.ptz, 3); assert.notEqual(s3.settings.wide, 3);

  // Companion buttons (Dec 24): one GET per button, query only, answers with how it stands.
  let c = await get("/api/companion/autoswitch?set=on&mode=assist");
  assert.equal(c.ok, true); assert.equal(c.on, true); assert.equal(c.mode, "assist");
  c = await get("/api/companion/autoswitch"); // status only, changes nothing
  assert.equal(c.on, true);
  c = await get("/api/companion/autoswitch?set=toggle");
  assert.equal(c.on, false, "toggle turns it off");
  c = await get("/api/companion/autoswitch?mood=gentle");
  assert.equal(c.mood, "gentle"); assert.equal(c.on, false, "mood alone doesn't start it");
  c = await get("/api/companion/autoswitch?set=toggle&mode=full");
  assert.equal(c.on, true); assert.equal(c.mode, "full");
  c = await get("/api/companion/autoswitch?set=off");
  assert.equal(c.on, false);
});

// People's shots last one plan (Dec 16): when Backstage moves to the next plan they go; places stay.
test("this week: the next plan clears last plan's person shots, keeps place shots", async () => {
  await post("/api/week/refresh");
  const put = (name, person) => post("/api/cam/cam1/shot/put", { name, position: { pan: 10, tilt: 5, zoom: 100 }, scanned: true, ...(person ? { person: { id: person } } : {}) });
  assert.equal((await put("Plan Person", "1")).ok, true);
  assert.equal((await put("Plan Place")).ok, true);
  let names = (await get("/api/state")).cameras[0].shots.map((s) => s.name);
  assert.ok(names.includes("Plan Person") && names.includes("Plan Place"));
  await post("/api/week/refresh"); // same plan: nothing goes
  names = (await get("/api/state")).cameras[0].shots.map((s) => s.name);
  assert.ok(names.includes("Plan Person"), "kept within the same plan");
  const old = dash.plan.id;
  dash.plan.id = "901"; // Backstage moved on after the service
  try {
    await wait(2500); // Camera Control polls Backstage
    await post("/api/week/refresh");
    names = (await get("/api/state")).cameras[0].shots.map((s) => s.name);
    assert.ok(!names.includes("Plan Person"), `person shot cleared (${names})`);
    assert.ok(names.includes("Plan Place"), "place shot kept");
    assert.ok((await get("/api/state")).log.some((e) => /last plan's people were cleared/.test(e.s)));
  } finally { dash.plan.id = old; await wait(2500); await post("/api/week/refresh"); }
});

// Mac Vision tracking (Dec 20): the server holds inside the movable zone and follows outside it,
// with the Setup/Operate toggle picking the engine. The person is test/fake-vision.js's box.
test("mac tracking: zone saved, follows a person outside it, freezes when they vanish, engine toggles back", { timeout: 30000 }, async () => {
  const box = (v) => fs.writeFileSync(path.join(dir, "box.txt"), v == null ? "" : String(v));
  box(null);
  let r = await post("/api/cam/cam1/hold-zone", { center: 0.75, width: 2 });
  assert.equal(r.holdZone.width, 0.8, "width clamped");
  assert.ok(Math.abs(r.holdZone.center - 0.58) < 0.02, `zone kept inside the picture (${JSON.stringify(r.holdZone)})`);
  await post("/api/cam/cam1/hold-zone", { center: 0.5, width: 0.3 });
  r = await post("/api/cam/cam1/tracker", { kind: "mac" });
  assert.equal(r.trackerKind, "mac");
  assert.equal((await get("/api/state")).cameras[0].trackerKind, "mac");
  cam.motion = true; cam.vel = null; cam.goal = null;
  try {
    box(0.5); // standing dead centre
    r = await post("/api/cam/cam1/tracking", { on: true, allowLive: true });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(await until(async () => (await get("/api/state")).cameras[0].holdState === "holding", 6000), "holding inside the zone");
    const panBefore = cam.pan;
    await wait(800);
    assert.equal(cam.pan, panBefore, "didn't move while they stood inside the zone");
    box(0.95); // they walk out of the zone to the right
    assert.ok(await until(async () => (await get("/api/state")).cameras[0].holdState === "following", 6000), "following them");
    assert.ok(await until(() => cam.pan > panBefore + 3, 6000), `panned toward them (${cam.pan})`);
    box(null); // gone from view: freeze, say lost
    assert.ok(await until(async () => (await get("/api/state")).cameras[0].holdState === "lost", 8000), "lost");
    const frozen = cam.pan;
    await wait(900);
    assert.ok(Math.abs(cam.pan - frozen) <= 1, "froze instead of searching");
    // Back to the camera's own tracking: the Mac loop stops, the camera API takes over.
    r = await post("/api/cam/cam1/tracker", { kind: "camera" });
    assert.equal(r.trackerKind, "camera");
    assert.ok(await until(async () => cam.track.trackMode === "tracking", 5000), "camera's own tracking took over");
    await post("/api/cam/cam1/tracking", { on: false });
    assert.equal((await get("/api/state")).cameras[0].holdState, null);
  } finally { cam.motion = false; cam.vel = null; cam.goal = null; box(null); await post("/api/cam/cam1/tracking", { on: false }).catch(() => {}); await post("/api/cam/cam1/tracker", { kind: "camera" }).catch(() => {}); }
});

// Preset-only shots remember where the preset went, but only if the camera really moved (Dec 8: an
// ignored preset left "Full Stage" remembering Podium's position, so it went nowhere).
test("preset shot: an ignored preset isn't remembered; a real move is; relearn forgets", async () => {
  const shotOf = async () => (await get("/api/state")).cameras[0].shots.find((x) => x.name === "Pulpit");
  cam.presets.delete(12); // the camera doesn't know preset 12: recalling it does nothing
  await post("/api/cam/cam1/shot/recall", { name: "Pulpit", allowLive: true });
  // The recall's bookkeeping runs on after the POST answers: wait for its log line, not a guess
  // (Dec 20: a fixed wait left it running into the next recall, which crossed the two chains).
  assert.ok(await until(async () => (await get("/api/state")).log.some((e) => /Pulpit.*position not kept/.test(e.s)), 10000), "the ignored recall finished");
  assert.equal((await shotOf()).position, null, "nothing kept when the camera didn't move");
  cam.presets.set(12, { pan: -300, tilt: 20, zoom: 5000, color: { ...cam.color } });
  await post("/api/cam/cam1/shot/recall", { name: "Pulpit", allowLive: true });
  assert.ok(await until(async () => (await shotOf()).position?.pan === -300, 5000), "kept after a real move");
  assert.equal((await post("/api/cam/cam1/shot/relearn", { name: "Pulpit" })).ok, true);
  assert.equal((await shotOf()).position, null, "relearn forgets it");
  assert.equal((await post("/api/cam/cam1/shot/relearn", { name: "Nope" })).ok, false);
});

test("operator mode: per browser; Setup locked there, allowed things only, off only with the access password", async () => {
  const ipad = "ipad-0000-1111-2222", mine = "laptop-3333-4444-5555";
  const as = (dev) => async (p, b = {}) => (await fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json", "X-Device": dev }, body: JSON.stringify(b) })).json();
  const asGet = (dev) => async (p) => (await fetch(base + p, { headers: { "X-Device": dev } })).json();
  const ip = as(ipad), me = as(mine);
  assert.match((await ip("/api/operator", { on: true })).error, /access password/);
  assert.equal((await fetch(base + "/api/access-password", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "letmein1" }) }).then((r) => r.json())).ok, true);
  await me("/api/operator", { allow: { deleteShots: false, saveShots: true } });
  assert.equal((await ip("/api/operator", { on: true, name: "Operator iPad" })).ok, true);
  assert.equal((await asGet(ipad)("/api/state")).operator.on, true, "the iPad is locked");
  const mineState = (await asGet(mine)("/api/state")).operator;
  assert.equal(mineState.on, false, "other browsers aren't");
  assert.deepEqual(mineState.devices.map((d) => d.name), ["Operator iPad"]);
  assert.equal((await ip("/api/setup", { atemHost: "10.0.0.9" })).operator, true, "Setup is locked on the iPad");
  assert.equal((await ip("/api/backstage/setup", { url: "" })).operator, true);
  assert.equal((await ip("/api/cam/cam1/shot/delete", { name: "Podium" })).operator, true, "deleting is off");
  assert.equal((await ip("/api/cam/cam1/shot/save", { name: "Wide" })).ok, true, "saving is allowed");
  assert.equal((await ip("/api/operator", { allow: { deleteShots: true } })).ok, false, "the iPad can't change what's allowed");
  assert.equal((await me("/api/cam/cam1/shot/delete", { name: "Wide" })).ok, true, "the laptop still can");
  assert.equal((await ip("/api/operator", { on: false, password: "nope" })).ok, false);
  assert.equal((await ip("/api/operator", { on: false, password: "letmein1" })).ok, true);
  assert.equal((await asGet(ipad)("/api/state")).operator.on, false);
  // Locked again, then turned off from the laptop's Setup.
  await ip("/api/operator", { on: true, name: "Operator iPad" });
  await me("/api/operator", { unlock: ipad });
  assert.equal((await asGet(ipad)("/api/state")).operator.on, false, "unlocked from another browser");
});

test("production chat: reads, banners, sends with the key, Got it answers", { timeout: 20000 }, async () => {
  // Saving station and key keeps the address; the key never comes back out.
  const r = await post("/api/backstage/setup", { url: (await get("/api/backstage")).url, station: "Cameras", chatKey: "testkey-123" });
  assert.equal(r.ok, true);
  const b = await get("/api/backstage");
  assert.equal(b.station, "Cameras");
  assert.equal(b.chatKeySet, true);
  assert.ok(!JSON.stringify(b).includes("testkey"), "the key never leaves the server");
  // A message from FOH to everyone becomes the banner and counts as unread.
  bsChat.messages.unshift({ id: "hello1", at: Date.now(), from: "FOH", to: "all", text: "Standby for walk-in", cue: false, acks: {} });
  await until(async () => (await get("/api/state")).chat?.banner?.id === "hello1");
  let c = (await get("/api/state")).chat;
  assert.equal(c.online, true); assert.equal(c.enabled, true); assert.equal(c.unread, 1);
  assert.equal(c.station, "Cameras"); assert.deepEqual(c.stations, ["FOH", "Cameras", "ProPresenter", "Stage"]);
  // Got it: the ack lands in Backstage and the banner clears.
  assert.equal((await post("/api/chat/ack", { id: "hello1" })).ok, true);
  assert.ok(bsChat.messages.find((m) => m.id === "hello1").acks.Cameras, "Backstage got the ack");
  await until(async () => (await get("/api/state")).chat.unread === 0);
  // Sending: @FOH goes to FOH (Backstage reads the mention), from this station, 320 cap upstream.
  assert.equal((await post("/api/chat", { text: "@FOH drums up please" })).ok, true);
  const sent = bsChat.messages[0];
  assert.equal(sent.from, "Cameras"); assert.equal(sent.to, "FOH"); assert.equal(sent.text, "@FOH drums up please");
  // A between-others message is neither banner nor unread for us.
  bsChat.messages.unshift({ id: "mx", at: Date.now(), from: "FOH", to: "Stage", text: "mics", cue: false, acks: {} });
  await until(async () => (await get("/api/state")).chat.messages.some((m) => m.id === "mx"));
  c = (await get("/api/state")).chat;
  assert.equal(c.unread, 0); assert.equal(c.banner, null);
  // A wrong key is a plain-words error.
  await post("/api/backstage/setup", { url: b.url, chatKey: "wrong" });
  const bad = await post("/api/chat", { text: "hello" });
  assert.equal(bad.ok, false); assert.match(bad.error, /chat key/i);
  await post("/api/backstage/setup", { url: b.url, chatKey: "testkey-123" }); // put it back
});

test("Switcher: program, preview, cut and the T-bar reach the ATEM", async () => {
  assert.ok(await until(async () => (await get("/api/switcher")).online, 6000));
  let sw = await get("/api/switcher");
  assert.deepEqual(sw.inputs.filter((i) => i.bus).map((i) => i.long).slice(0, 4), ["Cam 1", "Camera 2", "Camera 3", "Slides"]);
  assert.equal((await post("/api/switcher", { cmd: "preview", source: 4 })).ok, true);
  assert.ok(await until(async () => (await get("/api/switcher")).me[0].preview === 4));
  await post("/api/switcher", { cmd: "cut" });
  assert.ok(await until(async () => (await get("/api/switcher")).me[0].program === 4), "cut: preview goes to program");
  await post("/api/switcher", { cmd: "position", value: 0.5 });
  await wait(200);
  assert.ok(atem.commands.some((c) => c.name === "CTPs" && c.data[2] * 256 + c.data[3] === 5000), "T-bar half way");
  await post("/api/setup", { atemControl: false });
  assert.match((await post("/api/switcher", { cmd: "cut" })).error, /turned off/);
  assert.equal((await get("/api/state")).switcher, false);
  await post("/api/setup", { atemControl: true });
  sw = await get("/api/switcher"); assert.equal(sw.ok, true);
});

test("sleep and wake: Setup's button and the schedule", async () => {
  assert.deepEqual((await get("/api/setup")).powerSchedule, [{ action: "wake", day: 0, time: "07:00" }]);
  assert.equal((await get("/api/cam/cam1/power")).power, "on");
  const r = await post("/api/cam/cam1/power", { on: false, allowLive: true });
  assert.equal(r.ok, true); assert.equal(r.power, "standby"); assert.equal(cam.power, "standby");
  assert.equal((await post("/api/cam/cam1/power", { on: true })).power, "on");
  const s = await post("/api/power-schedule", { rules: [{ action: "sleep", day: -1, time: "22:00" }, { action: "wake", day: 0, time: "7:00" }] });
  assert.deepEqual(s.rules, [{ action: "sleep", day: -1, time: "22:00" }, { action: "wake", day: 0, time: "07:00" }]);
  assert.equal((await post("/api/power-schedule", { rules: [{ action: "wake", day: 0, time: "25:00" }] })).ok, false);
});

test("extra camera controls: nudge, brightness, go speed, framing, and operator mode can switch them off", async () => {
  const before = (cam.nudges ?? []).length;
  const n = await post("/api/cam/cam1/nudge", { dir: "right", allowLive: true });
  assert.equal(n.ok, true); assert.ok(n.step[0] > 0 && n.step[1] === 0, "a small step right");
  assert.equal((cam.nudges ?? []).length, before + 1);
  const e0 = await get("/api/cam/cam1/exposure");
  assert.equal(e0.value, 0);
  const e1 = await post("/api/cam/cam1/exposure", { step: 1, allowLive: true });
  assert.equal(e1.value, 1); assert.equal(cam.expComp, 8);
  const e2 = await post("/api/cam/cam1/exposure", { backlight: true, value: 0, allowLive: true });
  assert.equal(e2.backlight, true); assert.equal(e2.value, 0);
  assert.equal((await post("/api/cam/cam1/go-speed", { speed: "smooth" })).goSpeed, "smooth");
  assert.equal((await get("/api/state")).cameras[0].goSpeed, "smooth");
  await post("/api/cam/cam1/go-speed", { speed: "fast" });
  // Locked browser with nudge and brightness switched off: refused there, fine elsewhere.
  // Tracking sensitivity (Dec 6): goes to the camera and shows on the page.
  const sv = await post("/api/cam/cam1/track-settings", { trackingSensitivity: "low" });
  assert.equal(sv.ok, true); assert.equal(sv.settings.trackingSensitivity, "low");
  assert.equal((await get("/api/state")).cameras.find((c) => c.id === "cam1").sensitivity, "low");
  // Reorder shots: the named ones swap among their own slots; the rest stay put.
  const order0 = (await get("/api/state")).cameras.find((c) => c.id === "cam1").shots.map((s) => s.name);
  if (order0.length >= 2) {
    const pick = order0.slice(0, 2), want = [pick[1], pick[0]];
    const ro = await post("/api/cam/cam1/shot/order", { names: want });
    assert.equal(ro.ok, true, JSON.stringify(ro));
    assert.deepEqual(ro.shots, [...want, ...order0.slice(2)]);
    assert.equal((await post("/api/cam/cam1/shot/order", { names: [pick[0], "Nobody"] })).ok, false);
    await post("/api/cam/cam1/shot/order", { names: pick });
  }
  // Joystick settings (Setup → Joystick): saved on the server, odd values cleaned, locked browsers refused below.
  const js = await post("/api/joysticks", { id: "T.16000M", map: { axes: [{ role: "pan" }, { role: "bogus", invert: 1 }], buttons: ["track", "rm -rf", "shot5"], hat: { up: "nudgeUp", left: "eject" } } });
  assert.equal(js.ok, true);
  assert.deepEqual(js.joysticks["T.16000M"], { axes: [{ role: "pan", invert: false }, { role: "none", invert: true }], buttons: ["track", "none", "shot5"], hat: { up: "nudgeUp", down: "none", left: "none", right: "none" } });
  assert.equal((await get("/api/state")).joysticks["T.16000M"].buttons[2], "shot5");
  // Hold inside lines re-centres with a smooth goto (pan only).
  const sm = await post("/api/cam/cam1/goto", { pan: 40, tilt: 0, zoom: 0, wait: true, smooth: true, allowLive: true });
  assert.equal(sm.ok, true); assert.equal(sm.arrived, true);
  await post("/api/operator", { allow: { nudge: false, brightness: false, sensitivity: false, hold: false } });
  const ipad = (p, b) => fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json", "X-Device": "ipad-test-0002" }, body: JSON.stringify(b) }).then((r) => r.json());
  const lock = await ipad("/api/operator", { on: true, name: "Test iPad" });
  if (lock.ok) {
    assert.equal((await ipad("/api/cam/cam1/nudge", { dir: "left", allowLive: true })).operator, true);
    assert.equal((await ipad("/api/cam/cam1/exposure", { step: 1, allowLive: true })).operator, true);
    assert.equal((await ipad("/api/cam/cam1/track-settings", { trackingSensitivity: "high" })).operator, true);
    assert.equal((await ipad("/api/cam/cam1/goto", { pan: 0, tilt: 0, zoom: 0, wait: true, smooth: true, allowLive: true })).operator, true);
    const jsLocked = await ipad("/api/joysticks", { id: "T.16000M", map: null });
    assert.ok(jsLocked.operator || jsLocked.ok === false, "locked browsers can't change joystick settings");
    assert.equal((await post("/api/cam/cam1/nudge", { dir: "left", allowLive: true })).ok, true, "other browsers unaffected");
  }
  await post("/api/operator", { allow: { nudge: true, brightness: false, sensitivity: true, hold: true } });
});

test("operator mode: each locked browser has its own settings (switcher computer vs camera computer)", async () => {
  const sw = "switcher-mac-0000-1", cm = "camera-mac-0000-2", admin = "admin-laptop-0000-3";
  const as = (dev) => async (p, b = {}) => (await fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json", "X-Device": dev }, body: JSON.stringify(b) })).json();
  const st = async (dev) => (await (await fetch(base + "/api/state", { headers: { "X-Device": dev } })).json()).operator;
  await fetch(base + "/api/access-password", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "letmein1" }) });
  assert.equal((await as(sw)("/api/operator", { on: true, name: "Switcher Mac" })).ok, true);
  assert.equal((await as(cm)("/api/operator", { on: true, name: "Camera Mac" })).ok, true);
  const devs = (await st(admin)).devices;
  const id = (n) => devs.find((d) => d.name === n).id;
  await as(admin)("/api/operator", { device: id("Switcher Mac"), allow: { operate: false, switcher: true } });
  await as(admin)("/api/operator", { device: id("Camera Mac"), allow: { operate: true, switcher: false, nudge: true } });
  assert.equal((await st(sw)).allow.operate, false); assert.equal((await st(sw)).allow.switcher, true);
  assert.equal((await st(cm)).allow.operate, true); assert.equal((await st(cm)).allow.switcher, false);
  assert.equal((await as(sw)("/api/cam/cam1/nudge", { dir: "left", allowLive: true })).operator, true, "the switcher computer can't move the camera");
  assert.equal((await as(cm)("/api/switcher", { cmd: "cut" })).operator, true, "the camera computer can't switch");
  assert.equal((await as(cm)("/api/cam/cam1/nudge", { dir: "left", allowLive: true })).ok, true);
  await as(admin)("/api/operator", { unlock: id("Switcher Mac") }); await as(admin)("/api/operator", { unlock: id("Camera Mac") });
});

// Dec 22, user: one person runs the switcher, another the cameras — a locked browser whose
// Operator-mode name is a Backstage station speaks as that station; the rest use the default.
test("chat: a locked browser named after a station sends, acks and banners as that station", { timeout: 20000 }, async () => {
  const stage = "stage-ipad-0000-4", plain = "plain-browser-0000-5";
  const as = (dev) => async (p, b = {}) => (await fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json", "X-Device": dev }, body: JSON.stringify(b) })).json();
  const chatOf = async (dev) => (await (await fetch(base + "/api/state", { headers: { "X-Device": dev } })).json()).chat;
  assert.equal((await as(stage)("/api/operator", { on: true, name: "stage" })).ok, true); // case ignored
  assert.equal((await chatOf(stage)).station, "Stage", "the browser speaks as the station, in Backstage's casing");
  assert.equal((await chatOf(plain)).station, "Cameras", "an unnamed browser keeps the default");
  // Its sends carry Stage, and an @-less message is to everyone.
  assert.equal((await as(stage)("/api/chat", { text: "ready on stage" })).ok, true);
  assert.equal(bsChat.messages[0].from, "Stage");
  // A message for Stage banners there, not on the default browser; its Got it records Stage.
  bsChat.messages.unshift({ id: "forstage", at: Date.now(), from: "FOH", to: "Stage", text: "mic check", cue: false, acks: {} });
  assert.ok(await until(async () => (await chatOf(stage)).banner?.id === "forstage"));
  assert.notEqual((await chatOf(plain)).banner?.id, "forstage", "a message for Stage doesn't banner on the default browser");
  assert.equal((await as(stage)("/api/chat/ack", { id: "forstage" })).ok, true);
  assert.ok(bsChat.messages.find((m) => m.id === "forstage").acks.Stage, "the ack lands as Stage");
  await until(async () => (await chatOf(stage)).unread === 0);
  // A name that isn't a station falls back to the default.
  const other = "named-other-0000-6";
  assert.equal((await as(other)("/api/operator", { on: true, name: "Balcony" })).ok, true);
  assert.equal((await chatOf(other)).station, "Cameras");
  const admin2 = "admin-laptop-0000-3";
  const devs = (await (await fetch(base + "/api/state", { headers: { "X-Device": admin2 } })).json()).operator.devices;
  for (const n of ["stage", "Balcony"]) await as(admin2)("/api/operator", { unlock: devs.find((d) => d.name === n).id });
});
