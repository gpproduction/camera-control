// Finding people in the camera's picture: person detection (MediaPipe pose, served by the
// Camera Control server), the crops that make far-away people big enough to find, and what a
// person looks like (the colours of their clothes and hair) so they can be found again after
// moving. Used by the Stage Scan window and by Follow on the main page.

import * as M from "./shotmath.js";
import { api, getKey } from "./client.js";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- detection ----------

let landmarker = null;
export async function detector(progress = () => {}) {
  if (landmarker) return landmarker;
  const st = (await api("/api/state")).detection;
  if (st !== "ready") {
    progress("Getting person detection ready (first time only)…");
    const r = await api("/api/detection/fetch", {});
    if (!r.ok) throw new Error(`Person detection isn't available: ${r.error}`);
  }
  const { FilesetResolver, PoseLandmarker } = await import("/vendor/vision_bundle.mjs");
  const files = await FilesetResolver.forVisionTasks("/vendor/wasm");
  const opts = (delegate) => ({ baseOptions: { modelAssetPath: "/vendor/pose_landmarker_full.task", delegate }, runningMode: "IMAGE",
    numPoses: 8, minPoseDetectionConfidence: 0.35, minPosePresenceConfidence: 0.35, minTrackingConfidence: 0.35 });
  try { landmarker = await PoseLandmarker.createFromOptions(files, opts("GPU")); }
  catch { landmarker = await PoseLandmarker.createFromOptions(files, opts("CPU")); }
  return landmarker;
}

export const CROPS = (() => {
  const c = [{ x: 0, y: 0, w: 1, h: 1 }];
  for (const y of [0, 0.35]) for (const x of [0, 0.3, 0.6]) c.push({ x, y, w: 0.4, h: 0.65 });
  // Small, overlapping close-ups: in a wide shot a singer can be under 100 pixels tall, too
  // small for the detector until the crop makes them a third of its height. (Checked on the
  // real camera's wide shot, Dec 4: the larger crops alone found no one.)
  for (let j = 0; j < 4; j++) for (let i = 0; i < 6; i++) c.push({ x: i * 0.15, y: j * 0.2, w: 0.25, h: 0.4 });
  return c;
})();
/** Enough for a close view, where people are big. */
export const NEAR_CROPS = CROPS.slice(0, 7);

/** Everyone in a picture. Positions are fractions of the whole picture. */
export async function findPeople(bmp, crops = CROPS) {
  const lm = await detector();
  const W = bmp.width, H = bmp.height;
  const all = [];
  for (const c of crops) {
    const cw = Math.round(c.w * W), ch = Math.round(c.h * H);
    const cv = new OffscreenCanvas(cw, ch);
    cv.getContext("2d").drawImage(bmp, c.x * W, c.y * H, cw, ch, 0, 0, cw, ch);
    const res = lm.detect(cv.transferToImageBitmap());
    for (const pose of res.landmarks || []) {
      const p = M.personFrom(pose.map((q) => ({ x: c.x + q.x * c.w, y: c.y + q.y * c.h, visibility: q.visibility })));
      if (p && M.plausible(p, H / W)) all.push(p);
    }
  }
  return M.dedupe(all);
}

/** A picture from the camera (full=true: a full 1080p frame from its main stream). */
export async function grab(camId, { after = Date.now(), full = false } = {}) {
  const key = getKey();
  const r = await fetch(`/api/cam/${camId}/frame?after=${after}${full ? "&full=1" : ""}`, { headers: key ? { "X-Access-Key": key } : {} });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `No picture (${r.status}).`);
  return createImageBitmap(await r.blob());
}

export function thumb(bmp, box) {
  const W = bmp.width, H = bmp.height;
  const x = Math.max(0, (box.x - box.w * 0.35) * W), y = Math.max(0, (box.y - box.h * 0.15) * H);
  const w = Math.min(W - x, box.w * 1.7 * W), h = Math.min(H - y, box.h * 1.3 * H);
  const cv = document.createElement("canvas");
  cv.width = 150; cv.height = 200;
  const g = cv.getContext("2d");
  const s = Math.max(150 / w, 200 / h);
  g.drawImage(bmp, x, y, w, h, (150 - w * s) / 2, (200 - h * s) / 2, w * s, h * s);
  return cv;
}

// ---------- what a person looks like ----------
// Colour histograms of their top (chest, under the shoulders) and their hair (above the
// eyes), measured from the eyes and the eyes-to-shoulders distance. Same clothes as at the
// scan is the assumption: it's for finding vocalists who moved between Sunday's scan and a song.

const BINS = 16; // 12 hues + dark + 3 grays
function hist(img, W, H, x0, y0, x1, y1) {
  const h = new Float32Array(BINS);
  const X0 = Math.max(0, Math.round(x0 * W)), X1 = Math.min(W, Math.round(x1 * W));
  const Y0 = Math.max(0, Math.round(y0 * H)), Y1 = Math.min(H, Math.round(y1 * H));
  const step = Math.max(1, Math.round(Math.sqrt(((X1 - X0) * (Y1 - Y0)) / 4000)));
  let n = 0;
  for (let y = Y0; y < Y1; y += step) for (let x = X0; x < X1; x += step) {
    const i = (y * W + x) * 4, r = img[i] / 255, g = img[i + 1] / 255, b = img[i + 2] / 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), v = mx, s = mx ? (mx - mn) / mx : 0;
    let bin;
    if (v < 0.12) bin = 12;
    else if (s < 0.22) bin = 13 + Math.min(2, Math.floor((v - 0.12) / 0.3));
    else {
      let hue = mx === r ? (g - b) / (mx - mn) : mx === g ? 2 + (b - r) / (mx - mn) : 4 + (r - g) / (mx - mn);
      hue = ((hue * 60) + 360) % 360;
      bin = Math.floor(hue / 30) % 12;
    }
    h[bin]++; n++;
  }
  if (n < 12) return null;
  return [...h].map((v) => +(v / n).toFixed(4));
}

/** What a person looks like, from a picture they're in (null if too little of them shows). */
export function looks(bmp, p) {
  const W = bmp.width, H = bmp.height;
  const cv = new OffscreenCanvas(W, H), g = cv.getContext("2d", { willReadFrequently: true });
  g.drawImage(bmp, 0, 0);
  const img = g.getImageData(0, 0, W, H).data;
  const s = p.scale, ar = H / W; // scale: eyes to shoulders, as a fraction of the height
  const top = hist(img, W, H, p.eye.x - s * 0.9 * ar, p.eye.y + s * 1.3, p.eye.x + s * 0.9 * ar, p.eye.y + s * 3.2);
  const hair = hist(img, W, H, p.eye.x - s * 0.4 * ar, p.eye.y - s * 0.95, p.eye.x + s * 0.4 * ar, p.eye.y - s * 0.3);
  return top ? { top, hair } : null;
}

/** How alike two looks are: 0 (nothing alike) to 1 (the same). */
export function alike(a, b) {
  if (!a?.top || !b?.top) return 0;
  const bc = (p, q) => p.reduce((s, v, i) => s + Math.sqrt(v * (q[i] ?? 0)), 0);
  const top = bc(a.top, b.top);
  return a.hair && b.hair ? 0.75 * top + 0.25 * bc(a.hair, b.hair) : top;
}

// ---------- framing someone, checked close up ----------

const camGoto = (camId, p, allowLive) => api(`/api/cam/${camId}/goto`, { pan: p.pan, tilt: p.tilt, zoom: p.zoom, wait: true, allowLive: !!allowLive });
const camAt = async (camId) => (await api(`/api/cam/${camId}/position`))?.position ?? null;

/** Frames one person at a shot size, starting from where they were seen in a wider view:
 *  first a view about 2.5 times wider than the shot centred on their eyes, then the shot,
 *  checked once more; each step re-measures them from the camera's current view. Keeps the
 *  person nearest where they should be. Returns the shot and the last close look at them. */
export async function frameOn({ camId, cal, eye, scale, view, sz, aspect = 9 / 16, allowLive = false, stillGoing = () => true }) {
  const lim = M.fovLimits(cal);
  const shotFrom = (e, sc, v, eyeLine, wantScale) => M.positionOf(cal, M.shot({ eye: e, scale: sc, from: v, eyeLine, wantScale, aspect, limits: lim }));
  let pos = shotFrom(eye, scale, view, 0.45, sz.scale / 2.5);
  let expect = { x: 0.5, y: 0.45 }, best = null, position = shotFrom(eye, scale, view, sz.eyeLine, sz.scale);
  for (let step = 0; step < 3; step++) {
    if (!stillGoing()) break;
    const r = await camGoto(camId, pos, allowLive);
    if (!r?.ok) break;
    await sleep(700); // focus and exposure
    const at = (await camAt(camId)) ?? pos;
    const img = await grab(camId, { full: true });
    const ps = await findPeople(img, NEAR_CROPS);
    const near = ps.map((q) => ({ q, d: Math.hypot(q.eye.x - expect.x, (q.eye.y - expect.y) * aspect) })).sort((a, b) => a.d - b.d)[0];
    if (!near || near.d > 0.3) break;
    const q = near.q;
    best = { img, q };
    position = shotFrom(q.eye, q.scale, M.viewOf(cal, at), sz.eyeLine, sz.scale);
    // Close enough: within about 2 % of the picture and 5 % in size.
    const off = Math.hypot(q.eye.x - 0.5, (q.eye.y - sz.eyeLine) * aspect);
    if (step > 0 && off < 0.02 && Math.abs(Math.log(q.scale / sz.scale)) < 0.05) { position = at; break; }
    pos = position; expect = { x: 0.5, y: sz.eyeLine };
  }
  if (best && stillGoing()) { const at = await camAt(camId); if (!at || Math.abs(at.pan - position.pan) > 3 || Math.abs(at.tilt - position.tilt) > 3 || Math.abs(at.zoom - position.zoom) > 150) await camGoto(camId, position, allowLive); }
  return { ok: !!best, position, last: best };
}

// ---------- Follow someone who may have moved ----------

const SURE = 0.72;   // this alike or more: it's them
const MARGIN = 0.07; // and this much more alike than anyone else

/** Follow a person from Stage Scan: look where their shot is; if they aren't there, look over
 *  the stage for them by what they look like, frame them and follow. `pick` asks the operator
 *  to tap the right person when it isn't sure (resolves to a person or null). */
export async function findAndFollow({ cam, shot, status = () => {}, pick, allowLive = false }) {
  const cal = cam.calibration, camId = cam.id;
  const sz = M.SHOT_SIZES[shot.size] ?? M.SHOT_SIZES.waist;
  status(`Looking for ${shot.name}…`);
  await detector(status);
  // 1. Where they were at the scan.
  if (!(await camGoto(camId, shot.position, allowLive))?.ok) throw new Error("The camera didn't move.");
  await sleep(700);
  let img = await grab(camId, { full: true });
  const aspect = img.height / img.width;
  let ps = await findPeople(img, NEAR_CROPS);
  const here = ps.filter((q) => Math.hypot(q.eye.x - 0.5, (q.eye.y - sz.eyeLine) * aspect) < 0.25)
    .map((q) => ({ q, score: alike(looks(img, q), shot.look) })).sort((a, b) => b.score - a.score)[0];
  if (here && here.score >= SURE) {
    status(`${shot.name} is in their spot.`);
    return { how: "here", score: here.score };
  }
  // 2. Somewhere else: look over the stage.
  status(`${shot.name} isn't in their spot. Looking over the stage…`);
  const stage = cam.shots.find((s) => ["stage", "wide"].includes(s.name.toLowerCase()) && s.position);
  const start = (await camAt(camId)) ?? shot.position;
  await camGoto(camId, stage?.position ?? { pan: start.pan, tilt: start.tilt, zoom: cal.zoomMin ?? 0 }, allowLive);
  await sleep(900);
  const at = (await camAt(camId)) ?? stage?.position;
  img = await grab(camId, { full: true });
  ps = await findPeople(img, CROPS);
  const scored = ps.map((q) => ({ q, score: alike(looks(img, q), shot.look) })).sort((a, b) => b.score - a.score);
  let chosen = null, how = "search";
  if (scored[0] && scored[0].score >= SURE - 0.07 && (!scored[1] || scored[0].score - scored[1].score >= MARGIN)) chosen = scored[0].q;
  else if (scored.length && pick) { status(`Which one is ${shot.name}?`); chosen = await pick(img, scored); how = "picked"; }
  if (!chosen) {
    status(scored.length ? `Stopped: no one picked. The camera is on the stage view.` : `No one found on the stage view. The camera is on the stage view.`);
    return { how: "none" };
  }
  // 3. Frame them like their shot, close up, then follow.
  status(`Framing ${shot.name}…`);
  const f = await frameOn({ camId, cal, eye: chosen.eye, scale: chosen.scale, view: M.viewOf(cal, at), sz, aspect, allowLive });
  if (!f.ok) { status(`Lost ${shot.name} while zooming in. Try again, or tap their photo to go to their spot.`); return { how: "lost" }; }
  return { how, score: scored.find((x) => x.q === chosen)?.score ?? null };
}

// ---------- follow, keeping the headroom ----------

/** The person nearest the middle of the picture (or nearest `near`), or null. */
export async function personNearMiddle(camId, { crops = NEAR_CROPS, near = { x: 0.5, y: 0.4 } } = {}) {
  const img = await grab(camId, { full: true });
  const aspect = img.height / img.width;
  const ps = await findPeople(img, crops);
  const q = ps.map((p) => ({ p, d: Math.hypot(p.eye.x - near.x, (p.eye.y - near.y) * aspect) })).sort((a, b) => a.d - b.d)[0]?.p ?? null;
  return { img, q, aspect };
}

/** Starts the camera's tracking on whoever is framed, keeping the zoom (Keep zoom) without
 *  Tilt Lock. After a moment it looks: if the camera let the headroom grow (eyes well below
 *  where the shot put them) or cut the head, it frames the person again and locks tilt, so
 *  only tilt-locks when the headroom needs it. */
export async function followKeeping({ cam, name = null, sz, allowLive = false, moved = false, status = () => {} }) {
  const camId = cam.id;
  const f = await api(`/api/cam/${camId}/follow-here`, { name, moved, allowLive });
  if (!f.ok) return { ok: false };
  await sleep(2500); // let the camera's tracking take over
  let look;
  try { look = await personNearMiddle(camId, { near: { x: 0.5, y: sz.eyeLine } }); } catch { return { ok: true, tiltLock: false }; }
  const { q, aspect } = look;
  if (!q) return { ok: true, tiltLock: false };
  const low = q.eye.y - sz.eyeLine; // + : too much headroom
  if (low < 0.08 && low > -0.1) return { ok: true, tiltLock: false };
  status(`${name ?? "The person"} has ${low > 0 ? "too much headroom" : "their head cut off"}: framing again with Tilt Lock…`);
  await api(`/api/cam/${camId}/tracking`, { on: false, allowLive });
  const at = (await camAt(camId));
  if (!at || !cam.calibration) return { ok: true, tiltLock: false };
  await frameOn({ camId, cal: cam.calibration, eye: q.eye, scale: q.scale, view: M.viewOf(cam.calibration, at), sz, aspect, allowLive });
  const g = await api(`/api/cam/${camId}/follow-here`, { name, moved, tiltLock: true, allowLive });
  return { ok: g.ok, tiltLock: true };
}

/** Close: frames the person nearest the middle shoulders-up (the camera's own Close ignores
 *  Top framing and leaves a lot of headroom), then follows them keeping that framing. */
export async function closeUp({ cam, name = null, allowLive = false, status = () => {} }) {
  if (!cam.calibration) throw new Error("Calibrate the camera first (Stage Scan → Calibrate camera).");
  const camId = cam.id, sz = M.SHOT_SIZES.shoulders;
  await detector(status);
  status("Finding the person in the middle…");
  await api(`/api/cam/${camId}/tracking`, { on: false, allowLive });
  const at = await camAt(camId);
  const { q, aspect } = await personNearMiddle(camId, { crops: CROPS, near: { x: 0.5, y: 0.4 } });
  if (!q) throw new Error("No one found in the picture. Aim at the person first.");
  status("Framing shoulders up…");
  const f = await frameOn({ camId, cal: cam.calibration, eye: q.eye, scale: q.scale, view: M.viewOf(cam.calibration, at), sz, aspect, allowLive });
  if (!f.ok) throw new Error("Lost them while zooming in.");
  status("Following…");
  return followKeeping({ cam, name, sz, allowLive, status });
}
