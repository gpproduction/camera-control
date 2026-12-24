// Auto switch (Dec 13): the rules that matter on a Sunday, with a pretend ATEM and PTZ.
import test from "node:test";
import assert from "node:assert/strict";
import { AutoSwitch, AUTO_DEFAULTS, cleanAutoSettings } from "../lib/autoswitch.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function fakeAtem(program = 2) {
  const a = {
    online: true, programInput: program, previewInput: 3, log: [],
    s: { ftbBlack: {}, inTransition: {}, inputs: new Map([[1, { long: "Camera 1" }], [2, { long: "Camera 2" }], [3, { long: "Camera 3" }], [4, { long: "Camera 4" }], [5, { long: "ProPresenter" }]]) },
    setPreview(i) { a.previewInput = i; },
    cut() { const p = a.programInput; a.programInput = a.previewInput; a.previewInput = p; a.log.push(a.programInput); },
    auto() { a.cut(); },
  };
  return a;
}
function rig({ program = 2, leaders = [{ name: "Ann", personId: "1" }], settings = {} } = {}) {
  const a = fakeAtem(program);
  const moves = [];
  let section = { key: "song1", title: "Song 1", leaders };
  const sw = new AutoSwitch({
    atem: () => a,
    settings: () => ({ ...AUTO_DEFAULTS, ...settings }),
    section: () => section,
    shotFor: (ld) => (ld.personId ? `${ld.name} shot` : null),
    // The PTZ must never be on program while it moves.
    goFollow: async (shot) => { moves.push({ shot, program: a.programInput }); await wait(30); },
    note: () => {},
  }, { tickMs: 20, scale: 0.01, random: () => 0.5 });
  return { a, sw, moves, setSection: (s) => { section = s; } };
}

test("auto switch: frames the leader off air, then takes camera 1, then cuts away", async () => {
  const { a, sw, moves } = rig();
  assert.equal(sw.start().ok, true);
  await wait(400);
  assert.ok(moves.length >= 1 && moves[0].shot === "Ann shot");
  assert.ok(moves.every((m) => m.program !== 1), "never moved while camera 1 was on program");
  assert.ok(a.log.includes(1), `took camera 1 (${a.log})`);
  assert.ok(a.log.some((p, i) => i > a.log.indexOf(1) && p !== 1), "and cut away again");
  assert.ok(a.log.every((p) => [1, 2, 3, 4].includes(p)), "only its own cameras");
  sw.stop();
});

test("auto switch: a new section while camera 1 is on air goes wide first, then moves", async () => {
  const { a, sw, moves, setSection } = rig({ program: 1 });
  sw.start();
  await wait(60);
  assert.equal(a.programInput, AUTO_DEFAULTS.wide, "went wide (camera 2) before moving camera 1");
  assert.ok(moves.length >= 1 && moves.every((m) => m.program !== 1));
  // later: next section starts while camera 1 is on air again
  for (let i = 0; i < 100 && a.programInput !== 1; i++) await wait(10);
  assert.equal(a.programInput, 1);
  setSection({ key: "sermon", title: "Sermon", leaders: [{ name: "Josh", personId: "9" }] });
  await wait(60);
  assert.equal(a.programInput, AUTO_DEFAULTS.wide, "wide again for the new leader");
  for (let i = 0; i < 100 && !moves.some((m) => m.shot === "Josh shot"); i++) await wait(10);
  assert.ok(moves.some((m) => m.shot === "Josh shot" && m.program !== 1));
  sw.stop();
});

test("auto switch: waits while program isn't one of its cameras; holds after a hand switch", async () => {
  const { a, sw } = rig({ program: 5 });
  sw.start();
  await wait(150);
  assert.equal(a.programInput, 5, "left ProPresenter alone");
  assert.match(sw.status, /Waiting: program is ProPresenter/);
  a.programInput = 3; // someone cuts to camera 3 by hand
  await wait(60);
  assert.match(sw.status, /Holding/);
  const before = a.log.length;
  await wait(100); // hold = 20 s × 0.01 = 0.2 s
  assert.equal(a.log.length, before, "no switching during the hold");
  await wait(400);
  assert.ok(a.log.length > before, "carries on after the hold");
  sw.stop();
});

test("auto switch: no leader with a shot = other cameras only; stops when the ATEM goes", async () => {
  const { a, sw, moves } = rig({ leaders: [{ name: "Someone", personId: null }] });
  sw.start();
  await wait(300);
  assert.equal(moves.length, 0);
  assert.ok(a.log.length > 0 && !a.log.includes(1), `other cameras only (${a.log})`);
  a.online = false;
  await wait(60);
  assert.equal(sw.on, false);
  assert.match(sw.status, /ATEM/);
});

test("auto switch settings are cleaned", () => {
  const s = cleanAutoSettings({ inputs: [1, "2", 2, -1, 3], wide: "3", transition: "wipe", pace: "fast", holdSeconds: 999 });
  assert.deepEqual(s.inputs, [1, 2, 3]);
  assert.equal(s.wide, 3);
  assert.equal(s.transition, "cut");
  assert.equal(s.pace, "fast");
  assert.equal(s.holdSeconds, 120);
});

// Dec 24, user has six cameras: the list is any 2–8 inputs, chosen with on/off chips, and the
// PTZ and wide stay coherent whatever is turned off.
test("camera list: six inputs stick; dropping the PTZ or the wide picks a sane one", () => {
  const six = cleanAutoSettings({ inputs: [1, 2, 3, 4, 5, 8], ptz: 1, wide: 5 });
  assert.deepEqual(six.inputs, [1, 2, 3, 4, 5, 8]);
  assert.equal(six.ptz, 1); assert.equal(six.wide, 5);
  const noPtz = cleanAutoSettings({ inputs: [2, 3, 4] }, six);
  assert.equal(noPtz.ptz, 2, "PTZ turned off: the first listed camera stands in");
  assert.notEqual(noPtz.wide, noPtz.ptz);
  const noWide = cleanAutoSettings({ inputs: [1, 2, 3] }, six);
  assert.equal(noWide.ptz, 1);
  assert.equal(noWide.wide, 2, "wide turned off: the first camera that isn't the PTZ");
  const collide = cleanAutoSettings({ wide: 1 }, six);
  assert.notEqual(collide.wide, collide.ptz, "wide can't be the PTZ");
});

// Dec 24, user: "leader shot more when they are on verses … more wide shots in choruses/bridges".
test("follow the song: a new chorus goes wide, a new verse goes back to the leader, once each", async () => {
  const a = (await import("node:assert/strict")).default;
  let lyric = null;
  const { a: atem, sw } = (() => {
    const at = fakeAtem(1); // start on the PTZ
    const sw2 = new AutoSwitch({
      atem: () => at,
      settings: () => ({ ...AUTO_DEFAULTS, lyrics: true, pace: "slow" }),
      section: () => ({ key: "song1", title: "Song 1", leaders: [{ name: "Ann", personId: "1" }] }),
      shotFor: () => "Ann shot",
      goFollow: async () => { await wait(10); },
      lyric: () => lyric,
      note: () => {},
    }, { tickMs: 20, scale: 0.01, random: () => 0.5 });
    return { a: at, sw: sw2 };
  })();
  sw.start();
  const feedLines = (re) => sw.public().feed.filter((f) => re.test(f.s));
  const until = async (fn, ms = 2000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await wait(25); } return fn(); };
  await wait(120); // past the first take's breath
  lyric = { group: "Chorus 1", kind: "chorus", changedAt: 1000 };
  a.ok(await until(() => feedLines(/Chorus 1: wide/).length === 1), "chorus: went wide once");
  a.ok(atem.log.includes(2), "the wide camera really went to program");
  await wait(150); // dwells keep running, but the same lyric change must not fire again
  a.equal(feedLines(/Chorus 1: wide/).length, 1, "one lyric change, one move");
  lyric = { group: "Verse 2", kind: "verse", changedAt: 2000 };
  a.ok(await until(() => feedLines(/Verse 2: on Ann/).length >= 1), "verse: back to the leader");
  sw.stop("test");
});

// Dec 24, user ("The Gift", two leaders: "it kept adjusting cam 1"): with 2+ leaders auto
// never moves camera 1; the operator frames it, takes it, and that framing rides out the item.
test("two leaders: camera 1 is never moved, joins the rotation once taken by hand", async () => {
  const a = (await import("node:assert/strict")).default;
  const { a: atem, sw, moves, setSection } = rig({
    program: 2,
    leaders: [{ name: "Sumer", personId: "2" }, { name: "Nico", personId: "3" }],
    settings: { pace: "fast", holdSeconds: 5 },
  });
  sw.start();
  const until = async (fn, ms = 2500) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await wait(20); } return fn(); };
  await wait(300); // several dwell cycles
  a.equal(moves.length, 0, "camera 1 was never moved for the two-leader item");
  a.ok(!atem.log.includes(1), "and never taken: its shot isn't set yet");
  atem.programInput = 1; // the operator frames the two-shot and takes camera 1 by hand
  a.ok(await until(() => sw.public().feed.some((f) => /set by hand/.test(f.s))), "noticed the hand-set");
  await wait(250); // hold (50 ms) passes, rotation continues
  a.equal(moves.length, 0, "still never moved");
  a.ok(await until(() => atem.log.includes(1), 3000), "camera 1 is in the rotation now");
  a.equal(moves.length, 0, "taken, not re-aimed");
  // Next item has one leader: normal framing comes back.
  setSection({ key: "song2", title: "Song 2", leaders: [{ name: "Ann", personId: "1" }] });
  a.ok(await until(() => moves.length > 0, 3000), "single leader: camera 1 moves again");
  sw.stop("test");
});

// Dec 24, user: during the Message, "when the speaking pastor gets out of the hold zone the
// camera should switch to camera 2 which is a full body shot" — no panning on air.
test("message: the speaker leaving the hold zone cuts to the wide, and it waits to come back", async () => {
  const a = (await import("node:assert/strict")).default;
  const at = fakeAtem(1); // the speaker's camera is on program
  let escaped = false;
  const sw = new AutoSwitch({
    atem: () => at,
    settings: () => ({ ...AUTO_DEFAULTS, pace: "medium" }),
    section: () => ({ key: "msg", title: "Message", kind: "message", leaders: [{ name: "Josh", personId: "9" }] }),
    shotFor: () => "Josh shot",
    goFollow: async () => { await wait(10); },
    ptzEscaped: () => escaped,
    note: () => {},
  }, { tickMs: 20, scale: 0.01, random: () => 0.5 });
  sw.start();
  const until = async (fn, ms = 2500) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await wait(20); } return fn(); };
  // The opening dance goes wide first, moves camera 1, then takes it back: wait it out.
  let sawWide = false;
  a.ok(await until(() => { if (at.programInput === 2) sawWide = true; return sawWide && at.programInput === 1; }), "settled on the speaker after the opening dance");
  await wait(60); // a breath past the last take
  escaped = true;
  a.ok(await until(() => at.programInput === 2), "cut to the full-body wide when he left the zone");
  a.ok(sw.public().feed.some((f) => /Speaker left the shot/.test(f.s)), "the feed says why");
  await wait(300); // well past the usual breath of wide
  a.equal(at.programInput, 2, "stays full body while he's still on the move");
  escaped = false;
  a.ok(await until(() => at.programInput === 1), "back on the speaker once he settles");
  sw.stop("test");
});

test("follow the song: lyrics off means the lyric feed changes nothing", async () => {
  const a = (await import("node:assert/strict")).default;
  const at = fakeAtem(1);
  let lyric = { group: "Chorus 1", kind: "chorus", changedAt: 1 };
  const sw = new AutoSwitch({
    atem: () => at,
    settings: () => ({ ...AUTO_DEFAULTS, pace: "slow" }), // lyrics: false
    section: () => ({ key: "song1", title: "Song 1", leaders: [{ name: "Ann", personId: "1" }] }),
    shotFor: () => "Ann shot",
    goFollow: async () => { await wait(10); },
    lyric: () => lyric,
    note: () => {},
  }, { tickMs: 20, scale: 0.01, random: () => 0.5 });
  sw.start();
  await wait(100);
  lyric = { group: "Chorus 1", kind: "chorus", changedAt: 500 };
  await wait(120);
  a.ok(!sw.public().feed.some((f) => /Chorus/.test(f.s)), "no lyric lines in the feed");
  sw.stop("test");
});

// ---------- Dec 21: Full Auto & Assist, reasoning feed, human pacing ----------

test("assist mode: suggests on Preview, never cuts; the operator's cut is an acceptance, not a hand switch", async () => {
  const { a, sw } = rig({ settings: { mode: "assist" } });
  sw.start();
  await wait(300);
  assert.ok(a.log.length === 0, `never switched by itself (${a.log})`);
  assert.ok(sw.feed.some((f) => /Suggesting/.test(f.s)), "said what it suggests and why");
  const suggested = a.previewInput;
  assert.ok([1, 3, 4].includes(suggested), `parked a pick on Preview (${suggested})`);
  // The operator cuts: program becomes the suggestion.
  const prev = a.programInput;
  a.programInput = suggested; a.previewInput = prev;
  await wait(100);
  assert.ok(!sw.status.startsWith("Holding"), `an accepted suggestion doesn't hold (${sw.status})`);
  assert.ok(a.log.length === 0, "still never switched by itself");
  sw.stop();
});

test("full auto: touching Preview during the veto window stops the take and holds", async () => {
  const { a, sw } = rig();
  // Slow the clock down just enough that we can interfere mid-veto.
  sw.scale = 0.08; // veto = 200 ms
  sw.start();
  let vetoed = false;
  for (let i = 0; i < 200 && !vetoed; i++) {
    await wait(5);
    if (a.previewInput === 1 && a.programInput !== 1) { a.previewInput = 4; vetoed = true; } // operator grabs Preview
  }
  assert.ok(vetoed, "saw the pick sitting on Preview");
  await wait(120);
  assert.ok(!a.log.includes(1), `camera 1 was never taken after the veto (${a.log})`);
  assert.ok(sw.status.startsWith("Holding"), `holding after the veto (${sw.status})`);
  sw.stop();
});

test("message pacing: stays on the speaker with a breath of wide, and mixes gently", async () => {
  const { a, sw } = rig({ leaders: [{ name: "Josh", personId: "9" }] });
  const section = { key: "msg", title: "Message", leaders: [{ name: "Josh", personId: "9" }], kind: "message" };
  const { setSection } = { setSection: null };
  // rig() returns setSection; rebuild with it
  sw.stop();
  const r2 = rig({ leaders: [{ name: "Josh", personId: "9" }] });
  r2.setSection(section);
  r2.sw.start();
  for (let i = 0; i < 150 && r2.a.programInput !== 1; i++) await wait(10);
  assert.equal(r2.a.programInput, 1, "took the speaker");
  // After the long hold it takes the wide, not a random B-cam.
  for (let i = 0; i < 400 && r2.a.programInput === 1; i++) await wait(10);
  assert.equal(r2.a.programInput, AUTO_DEFAULTS.wide, `the break is the wide camera (${r2.a.log})`);
  // And comes back to the speaker.
  for (let i = 0; i < 400 && r2.a.programInput !== 1; i++) await wait(10);
  assert.equal(r2.a.programInput, 1, "back to the speaker");
  assert.ok(r2.a.log.every((p) => [1, AUTO_DEFAULTS.wide].includes(p)), `only speaker and wide during the message (${r2.a.log})`);
  r2.sw.stop();
});

test("pre-positions the PTZ during a video, so the next section starts ready", async () => {
  const { a, sw, moves, setSection } = rig({ program: 5 }); // ProPresenter on program
  sw.start();
  await wait(100);
  assert.ok(moves.some((m) => m.shot === "Ann shot" && m.program === 5), `moved camera 1 during the video (${JSON.stringify(moves)})`);
  assert.ok(a.log.length === 0, "didn't switch while a video was on");
  sw.stop();
});

test("never takes a PTZ whose tracker is lost", async () => {
  const a = fakeAtem(2);
  const moves = [];
  const sw = new AutoSwitch({
    atem: () => a,
    settings: () => ({ ...AUTO_DEFAULTS }),
    section: () => ({ key: "s", title: "Song", leaders: [{ name: "Ann", personId: "1" }] }),
    shotFor: () => "Ann shot",
    goFollow: async () => { moves.push(1); await wait(10); },
    ptzHealthy: () => ({ ok: false, why: "lost sight of them" }),
    note: () => {},
  }, { tickMs: 20, scale: 0.01, random: () => 0.5 });
  sw.start();
  await wait(350);
  assert.ok(!a.log.includes(1), `camera 1 stayed off air (${a.log})`);
  assert.ok(sw.feed.some((f) => /lost sight/.test(f.s)), "said why");
  sw.stop();
});

test("a quick cut away from an auto take lowers that camera's weight", async () => {
  let saved = null;
  const a = fakeAtem(2);
  const sw = new AutoSwitch({
    atem: () => a,
    settings: () => ({ ...AUTO_DEFAULTS, weights: saved ?? {} }),
    section: () => null,
    shotFor: () => null,
    goFollow: async () => {},
    saveWeights: (w) => { saved = w; },
    note: () => {},
  }, { tickMs: 20, scale: 0.01, random: () => 0.5 });
  sw.start();
  for (let i = 0; i < 200 && !a.log.length; i++) await wait(5);
  assert.ok(a.log.length, "took a camera");
  const taken = a.log[a.log.length - 1];
  a.programInput = taken === 3 ? 4 : 3; // operator cuts away at once
  await wait(100);
  assert.ok(saved && saved[String(taken)] === 0.85, `weight dropped for camera input ${taken} (${JSON.stringify(saved)})`);
  sw.stop();
});
