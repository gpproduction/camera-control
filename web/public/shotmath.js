// Turning a place in the camera's picture into where to point the camera. Ported from
// Churchfront Video's ShotMath (Sources/CameraControl/StageScan.swift, Apache 2.0).
//
// Churchfront reads exact angles from Canon cameras. A PTZOptics camera over VISCA only
// gives raw counts, so a one-time calibration measures this camera: how many counts make a
// degree (pan and tilt, with their direction) and how wide the lens sees at several zoom
// settings. Calibration: { panCpd, tiltCpd, zoomMin, zoomMax, zooms: [{ zoom, hfov }] }.
// No browser or camera in here, so it can be tested on its own.

const rad = Math.PI / 180;

/** Shot sizes: where the eyes sit (from the top) and how much of the frame height the
 *  eyes-to-shoulders drop fills. Same numbers as Churchfront's ShotSize. */
export const SHOT_SIZES = {
  shoulders: { name: "Shoulders up", eyeLine: 0.29, scale: 0.36 },
  waist: { name: "Waist up", eyeLine: 0.29, scale: 0.21 },
  full: { name: "Full length", eyeLine: 0.12, scale: 0.097 },
};

// Field of view is interpolated in log(tan(fov/2)), which is close to straight against the
// lens's zoom counts and never goes negative.
const g = (fov) => Math.log(Math.tan((fov / 2) * rad));
const ginv = (v) => (2 * Math.atan(Math.exp(v))) / rad;

function pointsOf(cal) {
  const z = [...cal.zooms].sort((a, b) => a.zoom - b.zoom);
  if (z.length < 2) throw new Error("Calibration needs at least two zoom steps.");
  return z;
}

/** Horizontal field of view in degrees at a zoom position. */
export function hfovAt(cal, zoom) {
  const z = pointsOf(cal);
  let i = z.findIndex((p) => p.zoom >= zoom);
  if (i <= 0) i = i === 0 ? 1 : z.length - 1;
  const a = z[i - 1], b = z[i];
  const t = (zoom - a.zoom) / (b.zoom - a.zoom || 1);
  return ginv(g(a.hfov) + t * (g(b.hfov) - g(a.hfov)));
}

/** The zoom position that gives a field of view, kept within what the lens can do. */
export function zoomFor(cal, hfov) {
  const z = pointsOf(cal);
  const want = g(Math.max(0.1, Math.min(170, hfov)));
  let i = z.findIndex((p) => g(p.hfov) <= want);
  if (i <= 0) i = i === 0 ? 1 : z.length - 1;
  const a = z[i - 1], b = z[i];
  const t = (want - g(a.hfov)) / (g(b.hfov) - g(a.hfov) || 1);
  const zoom = a.zoom + t * (b.zoom - a.zoom);
  const lo = Math.min(cal.zoomMin ?? z[0].zoom, z[0].zoom), hi = Math.max(cal.zoomMax ?? z.at(-1).zoom, z.at(-1).zoom);
  return Math.max(lo, Math.min(hi, zoom));
}

/** The narrowest and widest the lens goes, in degrees. */
export function fovLimits(cal) {
  const z = pointsOf(cal);
  return { min: hfovAt(cal, cal.zoomMax ?? z.at(-1).zoom), max: hfovAt(cal, cal.zoomMin ?? z[0].zoom) };
}

/** Where the camera points, in degrees (right and up positive), and how wide it sees. */
export function viewOf(cal, pos) {
  return { pan: pos.pan / cal.panCpd, tilt: pos.tilt / cal.tiltCpd, fov: hfovAt(cal, pos.zoom) };
}

export function positionOf(cal, view) {
  return { pan: Math.round(view.pan * cal.panCpd), tilt: Math.round(view.tilt * cal.tiltCpd), zoom: Math.round(zoomFor(cal, view.fov)) };
}

/** How far right of and above the middle of the picture a point is, in degrees.
 *  x and y run 0 to 1 from the top left; aspect is height / width. */
export function angles(p, fov, aspect = 9 / 16) {
  const t = Math.tan((fov / 2) * rad);
  return { right: Math.atan((p.x - 0.5) * 2 * t) / rad, up: Math.atan((0.5 - p.y) * 2 * t * aspect) / rad };
}

/** The view that frames a person seen in `from`: eyes `eyeLine` down from the top, and their
 *  eyes-to-shoulders drop `wantScale` of the frame height. `scale` is that drop now. */
export function shot({ eye, scale, from, eyeLine, wantScale, aspect = 9 / 16, limits = { min: 2, max: 75 } }) {
  const wanted = (2 * Math.atan((Math.tan((from.fov / 2) * rad) * scale) / wantScale)) / rad;
  const fov = Math.min(limits.max, Math.max(limits.min, wanted));
  const { right, up } = angles(eye, from.fov, aspect);
  const lift = Math.atan((0.5 - eyeLine) * 2 * Math.tan((fov / 2) * rad) * aspect) / rad;
  const pan = from.pan + right / Math.max(0.5, Math.cos(from.tilt * rad));
  const tilt = from.tilt + up - lift;
  return { pan, tilt, fov };
}

/** The field of view a measured picture shift means: the camera turned `degrees`, and the
 *  middle of the picture moved `shift` of the picture's width (or height, with aspect). */
export function fovFromShift(degrees, shift, aspect = 1) {
  return (2 * Math.atan(Math.tan(Math.abs(degrees) * rad) / (2 * Math.abs(shift) * aspect))) / rad;
}

// ---------- measuring how far a picture moved ----------

/** Edge strength of a grayscale picture: steadier than brightness when exposure changes. */
export function edges(gray, w, h) {
  const out = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    out[i] = Math.abs(gray[i + 1] - gray[i - 1]) + Math.abs(gray[i + w] - gray[i - w]);
  }
  return out;
}

function score(a, b, w, h, dx, dy, step) {
  // Compare b(x, y) with a(x + dx, y + dy) where both are inside the picture.
  const x0 = Math.max(1, -dx + 1), x1 = Math.min(w - 1, w - 1 - dx);
  const y0 = Math.max(1, -dy + 1), y1 = Math.min(h - 1, h - 1 - dy);
  if ((x1 - x0) < w * 0.45 || (y1 - y0) < h * 0.5) return Infinity;
  let sum = 0, n = 0;
  for (let y = y0; y < y1; y += step) {
    const ra = (y + dy) * w + dx, rb = y * w;
    for (let x = x0; x < x1; x += step) { sum += Math.abs(a[ra + x] - b[rb + x]); n++; }
  }
  return sum / n;
}

/** Finds how far the picture content moved from a to b, as fractions of width and height:
 *  dx > 0 means things moved left (the camera turned right), dy > 0 means they moved up
 *  (the camera tilted down). Both pictures: edge maps of the same size.
 *  Returns { dx, dy, confidence } (confidence: how much better the best match is than typical). */
export function measureShift(a, b, w, h, { maxX = 0.45, maxY = 0.2, around = null, radius = 4, step = 1 } = {}) {
  let best = { s: Infinity, dx: 0, dy: 0 };
  const all = [];
  const rx = around ? radius : Math.round(w * maxX), ry = around ? radius : Math.round(h * maxY);
  const cx = around ? Math.round(around.dx * w) : 0, cy = around ? Math.round(around.dy * h) : 0;
  for (let dy = cy - ry; dy <= cy + ry; dy++) for (let dx = cx - rx; dx <= cx + rx; dx++) {
    const s = score(a, b, w, h, dx, dy, step);
    if (!Number.isFinite(s)) continue;
    all.push(s);
    if (s < best.s) best = { s, dx, dy };
  }
  all.sort((x, y) => x - y);
  const typical = all[Math.floor(all.length / 2)] || best.s;
  return { dx: best.dx / w, dy: best.dy / h, confidence: typical / (best.s || 1e-6) };
}

// ---------- reading people from pose landmarks ----------

/** One person from MediaPipe pose landmarks (normalised to the whole picture).
 *  Returns { eye, scale, box, rough } or null. Indices: 0 nose, 2/5 eyes, 11/12 shoulders. */
export function personFrom(lm) {
  const vis = (i) => lm[i]?.visibility ?? 1;
  const seen = lm.filter((p) => (p.visibility ?? 1) > 0.3 && p.x >= -0.05 && p.x <= 1.05 && p.y >= -0.05 && p.y <= 1.05);
  if (seen.length < 5) return null;
  const xs = seen.map((p) => p.x), ys = seen.map((p) => p.y);
  const box = { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
  const eyes = vis(2) > 0.4 && vis(5) > 0.4 ? { x: (lm[2].x + lm[5].x) / 2, y: (lm[2].y + lm[5].y) / 2 } : vis(0) > 0.4 ? { x: lm[0].x, y: lm[0].y } : null;
  if (!eyes) return null;
  const shouldersY = vis(11) > 0.5 && vis(12) > 0.5 ? (lm[11].y + lm[12].y) / 2 : null;
  const drop = shouldersY != null ? shouldersY - eyes.y : null;
  // Without shoulders, take the outline as head to waist (about 4.5 times eyes to shoulders), as Churchfront does.
  const rough = !(drop > 0.002);
  return { eye: eyes, scale: rough ? Math.max(0.004, box.h / 4.5) : drop, box, rough };
}

/** Removes the same person found twice (overlapping crops), keeping the clearer one: the
 *  same eyes, or one outline mostly inside the other (a crop that only saw someone's legs). */
export function dedupe(people, near = 0.035) {
  const inside = (a, b) => { // share of a's outline that's inside b's
    const w = Math.min(a.box.x + a.box.w, b.box.x + b.box.w) - Math.max(a.box.x, b.box.x);
    const h = Math.min(a.box.y + a.box.h, b.box.y + b.box.h) - Math.max(a.box.y, b.box.y);
    return w > 0 && h > 0 ? (w * h) / Math.max(1e-9, a.box.w * a.box.h) : 0;
  };
  const out = [];
  for (const p of [...people].sort((a, b) => (a.rough - b.rough) || (b.box.h - a.box.h))) {
    if (!out.some((q) => Math.hypot(q.eye.x - p.eye.x, (q.eye.y - p.eye.y) * 9 / 16) < near || inside(p, q) > 0.5 || inside(q, p) > 0.5)) out.push(p);
  }
  return out.sort((a, b) => a.eye.x - b.eye.x);
}

/** Whether a detection looks like a person in a picture of this shape: taller than wide
 *  (standing or sitting; a wall or a curtain fold found as a "person" usually isn't), and not
 *  a speck. */
export function plausible(p, aspect = 9 / 16) {
  const tall = (p.box.h * aspect) / Math.max(1e-9, p.box.w);
  return p.box.h > 0.025 && tall >= 0.9 && p.eye.y < p.box.y + p.box.h * 0.6;
}

// ---------- two people in one shot ----------

/** A shot that keeps two people in frame, from two shots that each frame one of them
 *  (positions in the camera's counts). Centred between them and as wide as the two people
 *  are apart plus one person's shot, so each keeps about the room they had on their own.
 *  Their eyes stay at the same line (`eyeLine`, from the top) as in their own shots. */
export function twoShot(cal, a, b, { eyeLine = 0.29, room = 1.1, aspect = 9 / 16 } = {}) {
  const va = viewOf(cal, a), vb = viewOf(cal, b);
  const lim = fovLimits(cal);
  const apart = Math.abs(va.pan - vb.pan) * Math.max(0.5, Math.cos(((va.tilt + vb.tilt) / 2) * rad));
  const single = Math.max(va.fov, vb.fov);
  const fov = Math.min(lim.max, Math.max(lim.min, apart * room + single));
  const lift = (f) => Math.atan((0.5 - eyeLine) * 2 * Math.tan((f / 2) * rad) * aspect) / rad;
  // Each single shot put the eyes at eyeLine: its tilt is eyeTilt - lift(its fov).
  const eyeTilt = ((va.tilt + lift(va.fov)) + (vb.tilt + lift(vb.fov))) / 2;
  return positionOf(cal, { pan: (va.pan + vb.pan) / 2, tilt: eyeTilt - lift(fov), fov });
}
