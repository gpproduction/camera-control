import { test } from "node:test";
import assert from "node:assert/strict";
import * as M from "../public/shotmath.js";

const cal = { panCpd: 14.4, tiltCpd: 14.4, zoomMin: 0, zoomMax: 16384,
  zooms: [{ zoom: 0, hfov: 60 }, { zoom: 4000, hfov: 30 }, { zoom: 8000, hfov: 14 }, { zoom: 12000, hfov: 6 }, { zoom: 16384, hfov: 3.2 }] };
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ""} ${a} vs ${b}`);

test("field of view and zoom are each other's inverse, and stay inside the lens", () => {
  for (const z of [0, 2000, 4000, 7000, 12000, 16000]) near(M.zoomFor(cal, M.hfovAt(cal, z)), z, 1, `zoom ${z}`);
  near(M.hfovAt(cal, 4000), 30, 1e-9);
  assert.equal(M.zoomFor(cal, 200), 0);
  assert.equal(M.zoomFor(cal, 0.5), 16384);
});

test("a person already framed right asks for no move", () => {
  const from = { pan: 10, tilt: 2, fov: 20 };
  const s = M.SHOT_SIZES.waist;
  const v = M.shot({ eye: { x: 0.5, y: s.eyeLine }, scale: s.scale, from, eyeLine: s.eyeLine, wantScale: s.scale });
  near(v.pan, 10, 1e-9); near(v.tilt, 2, 1e-9); near(v.fov, 20, 1e-9);
});

test("a small person to the right in a wide shot: turn right and zoom in", () => {
  const from = { pan: 0, tilt: 0, fov: 60 };
  const v = M.shot({ eye: { x: 0.75, y: 0.45 }, scale: 0.03, from, eyeLine: 0.29, wantScale: 0.21 });
  near(v.pan, Math.atan(0.5 * Math.tan(30 * Math.PI / 180)) * 180 / Math.PI, 1e-6, "pan");
  assert.ok(v.fov < 12 && v.fov > 8, `fov ${v.fov}`);
  assert.ok(v.tilt > 0, "eyes were above the middle, so tilt up");
});

test("position <-> view round trip uses the calibration's directions", () => {
  const c = { ...cal, panCpd: -14.4, tiltCpd: 12 };
  const p = { pan: -300, tilt: 120, zoom: 4000 };
  const v = M.viewOf(c, p);
  near(v.pan, 300 / 14.4, 1e-9); near(v.tilt, 10, 1e-9);
  assert.deepEqual(M.positionOf(c, v), p);
});

test("field of view from a measured shift", () => {
  // Turn 10 degrees with a 60 degree lens: the middle moves tan(10)/(2 tan(30)) of the width.
  const shift = Math.tan(10 * Math.PI / 180) / (2 * Math.tan(30 * Math.PI / 180));
  near(M.fovFromShift(10, shift), 60, 1e-9);
});

test("measures how far a picture moved", () => {
  const w = 160, h = 90;
  let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const big = new Float32Array((w + 40) * (h + 20)).map(() => rnd() * 255);
  const crop = (ox, oy) => { const g = new Float32Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) g[y * w + x] = big[(y + oy) * (w + 40) + x + ox]; return M.edges(g, w, h); };
  // Camera turned right and down: content moves left (dx > 0) and up (dy > 0).
  const a = crop(10, 5), b = crop(23, 9);
  const r = M.measureShift(a, b, w, h);
  near(r.dx, 13 / w, 1e-9); near(r.dy, 4 / h, 1e-9);
  assert.ok(r.confidence > 1.5, `confidence ${r.confidence}`);
});

test("two people: centred between them, wide enough for both, eyes on the same line", () => {
  const a = M.positionOf(cal, { pan: -8, tilt: 3, fov: 10 });
  const b = M.positionOf(cal, { pan: 6, tilt: 3, fov: 10 });
  const v = M.viewOf(cal, M.twoShot(cal, a, b));
  near(v.pan, -1, 0.1, "pan");
  assert.ok(v.fov > 24 && v.fov < 27, `fov ${v.fov}`);
  assert.ok(v.tilt < 3, "a wider shot looks a little lower to keep heads at the same line");
  const same = M.viewOf(cal, M.twoShot(cal, b, a));
  near(same.pan, v.pan, 0.1); near(same.fov, v.fov, 0.01);
});

test("reads a person from pose landmarks, and drops the same person found twice", () => {
  const lm = Array.from({ length: 33 }, (_, i) => ({ x: 0.5 + (i % 3) * 0.01, y: 0.3 + i * 0.01, visibility: 0.9 }));
  lm[2] = { x: 0.49, y: 0.3, visibility: 0.9 }; lm[5] = { x: 0.51, y: 0.3, visibility: 0.9 };
  lm[11] = { x: 0.47, y: 0.36, visibility: 0.9 }; lm[12] = { x: 0.53, y: 0.36, visibility: 0.9 };
  const p = M.personFrom(lm);
  near(p.eye.x, 0.5, 1e-9); near(p.scale, 0.06, 1e-9); assert.equal(p.rough, false);
  const q = { ...p, eye: { x: 0.505, y: 0.301 }, rough: true };
  const other = { ...p, eye: { x: 0.8, y: 0.3 }, box: { ...p.box, x: p.box.x + 0.3 } };
  const out = M.dedupe([q, other, p]);
  assert.equal(out.length, 2);
  assert.equal(out[0].rough, false, "kept the clearer one");
});

test("Stage Scan: one person, not their legs again, and not the wall (cases from the real camera's wide shot)", () => {
  // From the Dec 4 wide shot (1280x720): the person at the podium, a crop that saw only their
  // legs, and a wall arch the detector took for a person.
  const person = { eye: { x: 0.51, y: 0.565 }, scale: 0.02, box: { x: 0.494, y: 0.552, w: 0.031, h: 0.152 }, rough: false };
  const legs = { eye: { x: 0.512, y: 0.61 }, scale: 0.013, box: { x: 0.497, y: 0.626, w: 0.032, h: 0.058 }, rough: true };
  const wall = { eye: { x: 0.18, y: 0.3 }, scale: 0.02, box: { x: 0.129, y: 0.289, w: 0.111, h: 0.117 }, rough: false };
  assert.equal(M.plausible(person), true);
  assert.equal(M.plausible(wall), false, "wider than tall: not a person");
  assert.deepEqual(M.dedupe([legs, person]), [person], "the legs-only find is the same person");
});
