// Stage Scan for PTZOptics cameras, after Churchfront Video's (Apache 2.0): go wide, find
// everyone, name them, save a shot per person. Also builds two-person shots.
// Camera math: shotmath.js. Person detection: Google MediaPipe pose, served by our server.

import * as M from "./shotmath.js";

const $ = (s) => document.querySelector(s);
const cc = () => window.cc;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
let busy = false, found = [];

// ---------- pictures ----------

/** A picture taken after `after` (ms since 1970), as an ImageBitmap. */
async function grab(after = Date.now()) {
  const c = cc().cam(), key = cc().key;
  const r = await fetch(`/api/cam/${c.id}/frame?after=${after}`, { headers: key ? { "X-Access-Key": key } : {} });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `No picture (${r.status}).`);
  return createImageBitmap(await r.blob());
}

function grayEdges(bmp, w) {
  const h = Math.round((w * bmp.height) / bmp.width);
  const cv = new OffscreenCanvas(w, h), g = cv.getContext("2d", { willReadFrequently: true });
  g.drawImage(bmp, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data, gray = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) gray[i] = d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114;
  return { e: M.edges(gray, w, h), w, h };
}

/** How far the picture moved between two frames (fractions of width and height). */
function shift(a, b) {
  const A1 = grayEdges(a, 160), B1 = grayEdges(b, 160);
  const coarse = M.measureShift(A1.e, B1.e, A1.w, A1.h, { maxX: 0.42, maxY: 0.25, step: 2 });
  const A2 = grayEdges(a, 480), B2 = grayEdges(b, 480);
  const fine = M.measureShift(A2.e, B2.e, A2.w, A2.h, { around: coarse, radius: 5 });
  return { ...fine, confidence: coarse.confidence };
}

// ---------- camera moves ----------

const goto = (p) => cc().camApi("goto", { ...p, wait: true });
const position = async () => (await cc().camApi("position")).position;

async function readyToMove(what) {
  const c = cc().cam();
  if (!c?.online) { alert("The camera isn't connected."); return false; }
  if (!confirm(`${what} moves ${c.name}. Make sure it isn't on Live in the ATEM. Go ahead?`)) return false;
  if (c.tracking !== false) await cc().camApi("tracking", { on: false });
  return true;
}

const progress = (t) => { $("#scanProgress").textContent = t; };

// ---------- calibration ----------
// Measures this camera: pan a known amount, see how far the picture moves, at several zoom
// settings. Assumes 14.4 VISCA counts per degree of pan (PTZOptics), and measures tilt's
// counts per degree against it. Takes about a minute; the camera ends where it started.

const PAN_CPD = 14.4;

async function calibrate() {
  if (busy || !(await readyToMove("Calibrating"))) return;
  busy = true;
  const start = await position();
  try {
    if (!start) throw new Error("The camera didn't say where it is.");
    progress("Finding the zoom range…");
    const wide = (await cc().camApi("zoom-end", { tight: false, ms: 9000 })).position;
    const tele = (await cc().camApi("zoom-end", { tight: true, ms: 9000 })).position;
    if (!wide || !tele || tele.zoom <= wide.zoom) throw new Error("Couldn't read the zoom range.");
    const levels = [0, 0.12, 0.25, 0.4, 0.55, 0.7, 0.85].map((f) => Math.round(wide.zoom + f * (tele.zoom - wide.zoom)));
    const zooms = [];
    let hEst = 65, panSign = 0, tiltCpd = null;
    for (const [n, z] of levels.entries()) {
      progress(`Measuring the lens: step ${n + 1} of ${levels.length}…`);
      const base = { pan: start.pan, tilt: start.tilt, zoom: z };
      await goto(base); await sleep(400);
      const a = await grab(Date.now());
      const deg = Math.atan(0.15 * 2 * Math.tan((hEst / 2) * Math.PI / 180)) * 180 / Math.PI;
      const d = Math.max(2, Math.round(deg * PAN_CPD));
      await goto({ ...base, pan: start.pan + d }); await sleep(400);
      const b = await grab(Date.now());
      const s = shift(a, b);
      if (Math.abs(s.dx) < 0.015 || s.confidence < 1.3 || Math.abs(s.dy) > Math.abs(s.dx)) { progress(`Step ${n + 1}: not enough detail in the picture, skipped.`); await sleep(600); continue; }
      const sign = Math.sign(s.dx);
      if (panSign && sign !== panSign) continue;
      panSign = sign;
      const hfov = M.fovFromShift(d / PAN_CPD, s.dx);
      if (zooms.length && hfov >= zooms.at(-1).hfov) continue; // zooming in must narrow the view
      zooms.push({ zoom: z, hfov });
      hEst = hfov * 0.7;
      if (tiltCpd == null) {
        // Tilt, at the widest step: how many counts per degree, and which way is up.
        const dt = Math.max(2, Math.round(deg * 0.6 * PAN_CPD));
        await goto({ ...base, tilt: start.tilt + dt }); await sleep(400);
        const c = await grab(Date.now());
        const t = shift(a, c);
        if (Math.abs(t.dy) > 0.01 && t.confidence >= 1.3) {
          const aspect = a.height / a.width;
          const vHalf = Math.tan((hfov / 2) * Math.PI / 180) * aspect;
          const tiltDeg = Math.atan(Math.abs(t.dy) * 2 * vHalf) * 180 / Math.PI;
          // Content moving down (dy < 0 in measureShift terms means it moved down) = camera tilted up.
          tiltCpd = (dt / tiltDeg) * (t.dy < 0 ? 1 : -1);
        }
      }
    }
    if (zooms.length < 2 || tiltCpd == null) throw new Error("Couldn't measure enough of the lens. Aim at the stage with the lights up, where there's detail, and try again.");
    const calibration = { panCpd: PAN_CPD * panSign, tiltCpd, zoomMin: wide.zoom, zoomMax: tele.zoom, zooms };
    const r = await cc().camApi("calibration", { calibration });
    if (!r.ok) throw new Error(r.error);
    progress(`Calibrated: ${zooms.length} zoom steps, ${zooms[0].hfov.toFixed(0)}° to ${zooms.at(-1).hfov.toFixed(1)}° wide.`);
  } catch (e) {
    progress(`Calibration stopped: ${e.message}`);
  } finally {
    if (start) await goto(start);
    busy = false;
    cc().refresh();
  }
}

// ---------- people ----------

let landmarker = null;
async function detector() {
  if (landmarker) return landmarker;
  const st = cc().state.detection;
  if (st !== "ready") {
    progress("Getting person detection ready (first time only)…");
    const r = await cc().api("/api/detection/fetch", {});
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

/** Everyone in a picture: the whole picture, then overlapping close-ups so people far away
 *  are big enough to find. Positions are fractions of the whole picture. */
async function findPeople(bmp) {
  const lm = await detector();
  const W = bmp.width, H = bmp.height;
  const crops = [{ x: 0, y: 0, w: 1, h: 1 }];
  for (const y of [0, 0.35]) for (const x of [0, 0.3, 0.6]) crops.push({ x, y, w: 0.4, h: 0.65 });
  const all = [];
  for (const c of crops) {
    const cw = Math.round(c.w * W), ch = Math.round(c.h * H);
    const cv = new OffscreenCanvas(cw, ch);
    cv.getContext("2d").drawImage(bmp, c.x * W, c.y * H, cw, ch, 0, 0, cw, ch);
    const res = lm.detect(cv.transferToImageBitmap());
    for (const pose of res.landmarks || []) {
      const p = M.personFrom(pose.map((q) => ({ x: c.x + q.x * c.w, y: c.y + q.y * c.h, visibility: q.visibility })));
      if (p) all.push(p);
    }
  }
  return M.dedupe(all);
}

function thumb(bmp, box) {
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

// ---------- scan ----------

async function scan() {
  const c = cc().cam();
  if (!c?.calibration) return alert("Calibrate the camera first (once). It measures this camera's lens so Stage Scan knows where to point.");
  if (busy || !(await readyToMove("Stage Scan"))) return;
  busy = true;
  found = []; renderPeople();
  const start = await position();
  try {
    const det = detector(); // load while the camera moves
    progress("Going wide…");
    const named = c.shots.find((s) => ["stage", "wide"].includes(s.name.toLowerCase()));
    if (named?.position) await goto(named.position);
    else if (named) { await cc().camApi("shot/recall", { name: named.name }); await sleep(4000); }
    else await goto({ pan: start.pan, tilt: start.tilt, zoom: c.calibration.zoomMin });
    await sleep(900); // focus and exposure settle
    const at = await position();
    progress("Looking for people…");
    const bmp = await grab(Date.now());
    await det;
    const people = await findPeople(bmp);
    const size = M.SHOT_SIZES[$("#scanSize").value];
    const view = M.viewOf(c.calibration, at);
    const lim = M.fovLimits(c.calibration);
    const aspect = bmp.height / bmp.width;
    found = people.map((p, i) => ({
      id: i + 1, rough: p.rough, thumb: thumb(bmp, p.box), label: "",
      position: M.positionOf(c.calibration, M.shot({ eye: p.eye, scale: p.scale, from: view, eyeLine: size.eyeLine, wantScale: size.scale, aspect, limits: lim })),
    }));
    progress(found.length ? `Found ${found.length} ${found.length === 1 ? "person" : "people"}. Name the ones you want shots for. "Look" shows a shot.` : "No one found. Make sure people are on stage with the lights up, or save a wide shot called \"Stage\" that shows the whole stage.");
    renderPeople();
  } catch (e) {
    progress(`Stage Scan stopped: ${e.message}`);
  } finally {
    if (start) await goto(start);
    busy = false;
  }
}

function renderPeople() {
  const ul = $("#people");
  ul.innerHTML = "";
  for (const p of found) {
    const li = document.createElement("li");
    li.append(p.thumb);
    li.insertAdjacentHTML("beforeend", `
      ${p.rough ? `<span class="rough">Size is a guess (shoulders not visible)</span>` : ""}
      <input placeholder="Name, e.g. Pastor" maxlength="40" value="${esc(p.label)}">
      <button class="ghost">Look</button>`);
    li.querySelector("input").oninput = (e) => { p.label = e.target.value; };
    li.querySelector("button").onclick = async () => { if (await readyToMove("Looking at this shot")) goto(p.position); };
    ul.append(li);
  }
  $("#savePeople").hidden = !found.length;
}

async function savePeople() {
  const named = found.filter((p) => p.label.trim());
  if (!named.length) return alert("Type a name under the people you want shots for.");
  const said = [];
  for (const p of named) {
    const r = await cc().camApi("shot/put", { name: p.label.trim(), position: p.position, scanned: true });
    if (!r.ok) said.push(r.error);
  }
  progress(`Saved ${named.length - said.length} shot${named.length - said.length === 1 ? "" : "s"}. ${said.join(" ")}`);
  cc().refresh();
}

// ---------- two people ----------

function renderTwo(c) {
  const ones = c.shots.filter((s) => s.kind !== "two" && s.position);
  const opts = `<option value="">Choose…</option>` + ones.map((s) => `<option>${esc(s.name)}</option>`).join("");
  for (const id of ["#twoA", "#twoB"]) {
    const sel = $(id), was = sel.value;
    if (sel.dataset.opts !== opts) { sel.innerHTML = opts; sel.dataset.opts = opts; sel.value = was; }
  }
}

async function makeTwo(e) {
  e.preventDefault();
  const c = cc().cam();
  if (!c?.calibration) return alert("Calibrate the camera first (Stage Scan → Calibrate camera).");
  const a = c.shots.find((s) => s.name === $("#twoA").value), b = c.shots.find((s) => s.name === $("#twoB").value);
  if (!a || !b || a === b) return alert("Pick two different people's shots.");
  const name = $("#twoName").value.trim() || `${a.name} + ${b.name}`;
  const position = M.twoShot(c.calibration, a.position, b.position);
  const r = await cc().camApi("shot/put", { name, position, kind: "two", members: [a.name, b.name] });
  if (!r.ok) return alert(r.error);
  $("#twoName").value = "";
  cc().refresh();
}

// ---------- wiring ----------

$("#calBtn").onclick = calibrate;
$("#scanBtn").onclick = scan;
$("#savePeople").onclick = savePeople;
$("#twoForm").onsubmit = makeTwo;
document.addEventListener("cc:state", (e) => {
  const { cam: c, state } = e.detail;
  if (!c) return;
  renderTwo(c);
  const cal = c.calibration ? `Calibrated ${new Date(c.calibration.at).toLocaleDateString()}.` : "Not calibrated yet: press Calibrate camera once, with the stage lit.";
  const det = state.detection === "ready" ? "" : state.detection === "downloading" ? " Getting person detection…" : state.detection?.startsWith("unavailable") ? ` Person detection ${state.detection}.` : "";
  $("#scanState").textContent = `${cal}${det} Puts the camera wide, finds everyone, and saves a shot per person you name.`;
});
