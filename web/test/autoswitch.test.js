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
