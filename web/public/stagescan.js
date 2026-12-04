// Stage Scan for PTZOptics cameras, after Churchfront Video's (Apache 2.0): go wide, find
// everyone, name them, save a shot per person. Also builds two-person shots.
// Camera math: shotmath.js. Person detection: Google MediaPipe pose, served by our server.

// Runs in its own window (scan.html), opened from the main page's Stage Scan button, laid out
// like Churchfront's: 1 Camera, 2 Scan, 3 Name people and save.

import * as M from "./shotmath.js";
import { api, camCaller, esc, getKey, $ } from "./client.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let busy = false, found = [], size = "waist", notes = [];

// This window's own view of the server.
let state = { cameras: [] };
const camId = new URLSearchParams(location.search).get("cam");
const cam = () => state.cameras.find((c) => c.id === camId) || state.cameras[0];
const camApi = camCaller(cam);
async function refresh() {
  try { state = await api("/api/state"); } catch { $("#camName").textContent = "Server offline"; return; }
  render();
}
const cc = () => ({ cam, camApi, api, refresh, key: getKey(), state });

// ---------- pictures ----------

/** A picture taken after `after` (ms since 1970), as an ImageBitmap. */
async function grab(after = Date.now(), full = false) {
  const c = cc().cam(), key = cc().key;
  const r = await fetch(`/api/cam/${c.id}/frame?after=${after}${full ? "&full=1" : ""}`, { headers: key ? { "X-Access-Key": key } : {} });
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

/** Why the camera can't be scanned now, or null if it can (as in Churchfront). */
function blocked(c = cam()) {
  if (!c) return "no camera is set up";
  if (!c.online) return "it isn't connected";
  if (c.live) return "it's on Live";
  return null;
}
async function readyToMove() {
  const why = blocked();
  if (why) { alert(`${cam()?.name ?? "The camera"} can't move now: ${why}.`); return false; }
  if (cam().tracking) await camApi("tracking", { on: false });
  return true;
}

const progress = (t) => { $("#scanProgress").textContent = t; };
const working = (on) => { $("#spinner").hidden = !on; $("#scanBtn").disabled = on || !!blocked() || !cam()?.calibration; $("#calBtn").disabled = on || !!blocked(); };

// ---------- calibration ----------
// Measures this camera: pan a known amount, see how far the picture moves, at several zoom
// settings. Assumes 14.4 VISCA counts per degree of pan (PTZOptics), and measures tilt's
// counts per degree against it. Takes about a minute; the camera ends where it started.

const PAN_CPD = 14.4;

async function calibrate() {
  if (busy || !(await readyToMove())) return;
  busy = true; working(true);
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
    busy = false; working(false);
    refresh();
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
export const CROPS = (() => {
  const c = [{ x: 0, y: 0, w: 1, h: 1 }];
  for (const y of [0, 0.35]) for (const x of [0, 0.3, 0.6]) c.push({ x, y, w: 0.4, h: 0.65 });
  // Small, overlapping close-ups: in a wide shot a singer can be under 100 pixels tall, too
  // small for the detector until the crop makes them a third of its height. (Checked on the
  // real camera's wide shot, Dec 4: the larger crops alone found no one.)
  for (let j = 0; j < 4; j++) for (let i = 0; i < 6; i++) c.push({ x: i * 0.15, y: j * 0.2, w: 0.25, h: 0.4 });
  return c;
})();

async function findPeople(bmp, crops = CROPS) {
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
  const c = cam();
  if (!c?.calibration) return alert("Calibrate the camera first (step 1, once). It measures this camera's lens so Stage Scan knows where to point.");
  if (busy || !(await readyToMove())) return;
  busy = true; working(true);
  found = []; notes = []; selected = null; pickedPerson = null; $("#saved").innerHTML = ""; renderPeople();
  const start = await position();
  try {
    const det = detector(); // load while the camera moves
    progress(`${c.name}: going wide`);
    const named = c.shots.find((s) => ["stage", "wide"].includes(s.name.toLowerCase()));
    if (named?.position) await goto(named.position);
    else if (named) { await camApi("shot/recall", { name: named.name }); await sleep(4000); }
    else await goto({ pan: start.pan, tilt: start.tilt, zoom: c.calibration.zoomMin });
    await sleep(900); // focus and exposure settle
    const at = await position();
    progress(`${c.name}: looking for people`);
    const bmp = await grab(Date.now(), true);
    await det;
    const people = await findPeople(bmp);
    const sz = M.SHOT_SIZES[size];
    const view = M.viewOf(c.calibration, at);
    const lim = M.fovLimits(c.calibration);
    const aspect = bmp.height / bmp.width;
    found = people.sort((a, b) => a.eye.x - b.eye.x).map((p, i) => ({
      id: i + 1, rough: p.rough, thumb: thumb(bmp, p.box), label: "", from: { eye: p.eye, scale: p.scale, view },
      position: M.positionOf(c.calibration, M.shot({ eye: p.eye, scale: p.scale, from: view, eyeLine: sz.eyeLine, wantScale: sz.scale, aspect, limits: lim })),
    }));
    if (!found.length) notes.push(`${c.name} saw no one in its wide shot. Make sure people are on stage with the lights up, or set the stage view above.`);
    selected = found[0] ?? null;
    showScanPicture(bmp, people);
    // Frame each person from a close look: in the wide shot a person is a few dozen pixels,
    // so a small error there becomes a big one zoomed in (Dec 4: eyes above the top of the
    // frame). The close look corrects aim and size from what the camera actually sees.
    for (const [i, p] of found.entries()) {
      progress(`Framing person ${i + 1} of ${found.length}…`);
      const ok = await refine(p, sz, lim, aspect);
      if (!ok) notes.push(`Person ${p.id}: couldn't get a close look, so their shot is from the wide view only. Try the shot and adjust.`);
    }
    progress(found.length ? `Found ${found.length} ${found.length === 1 ? "person" : "people"}.` : "");
  } catch (e) {
    notes.push(`Stage Scan stopped: ${e.message}`); progress("");
  } finally {
    // Back to where it was, unless it went Live in the meantime: nothing moves on Live.
    await refresh();
    if (start && !cam()?.live) await goto(start);
    else if (start) notes.push(`${c.name} was left on its wide shot because it's now on Live.`);
    busy = false; working(false);
    renderPeople(); renderRoster(); renderNotes();
  }
}

/** Looks at one person from closer and corrects their shot: first a view about 2.5 times wider
 *  than the shot, centred on their eyes, then the shot itself, checked once more. Keeps the
 *  person nearest where they should be in each picture. */
async function refine(p, sz, lim, aspect) {
  const cal = cam().calibration;
  const shotFrom = (eye, scale, view, eyeLine, wantScale) => M.positionOf(cal, M.shot({ eye, scale, from: view, eyeLine, wantScale, aspect, limits: lim }));
  let pos = shotFrom(p.from.eye, p.from.scale, p.from.view, 0.45, sz.scale / 2.5);
  let expect = { x: 0.5, y: 0.45 }, gotOne = false;
  for (let step = 0; step < 3; step++) {
    if (!busy) return gotOne;
    const r = await goto(pos);
    if (!r?.ok) return gotOne;
    await sleep(700); // focus and exposure
    const at = (await position()) ?? pos;
    const img = await grab(Date.now(), true);
    const ps = await findPeople(img, CROPS.slice(0, 7));
    const near = ps.map((q) => ({ q, d: Math.hypot(q.eye.x - expect.x, (q.eye.y - expect.y) * aspect) })).sort((a, b) => a.d - b.d)[0];
    if (!near || near.d > 0.3) return gotOne;
    const q = near.q;
    gotOne = true;
    p.thumb = thumb(img, q.box); p.rough = q.rough;
    const next = shotFrom(q.eye, q.scale, M.viewOf(cal, at), sz.eyeLine, sz.scale);
    p.position = next;
    // Close enough: within about 2 % of the picture and 5 % in size.
    const off = Math.hypot(q.eye.x - 0.5, (q.eye.y - sz.eyeLine) * aspect);
    if (step > 0 && off < 0.02 && Math.abs(Math.log(q.scale / sz.scale)) < 0.05) { p.position = at; return true; }
    pos = next; expect = { x: 0.5, y: sz.eyeLine };
  }
  return gotOne;
}

function renderNotes() { $("#notes").innerHTML = notes.map((n) => `<li>${esc(n)}</li>`).join(""); }

// ---------- Planning Center: this Sunday's people ----------
// Their photos sit above the person cards. Tap a card, then a photo (or a photo, then a card)
// to give that person's name and photo to the shot.

let pco = null, selected = null, pickedPerson = null;
const initials = (n) => n.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("");
const avatar = (person, cls = "") => person.photo
  ? `<img class="av ${cls}" src="${esc(person.photo)}" alt="" referrerpolicy="no-referrer">`
  : `<span class="av ${cls} none">${esc(initials(person.name))}</span>`;
const positions = () => pco?.positions ?? ["Vocals"];
const shown = () => (pco?.people ?? []).filter((p) => !positions().length || p.positions.some((x) => positions().includes(x)));

async function loadPco() {
  pco = await api("/api/pco");
  $("#pcoSetup").open = !pco.configured || !!pco.error;
  $("#pcoState").textContent = !pco.configured ? "Not connected." : pco.error ? pco.error
    : pco.plan ? `${pco.plan.title ? `${pco.plan.title}, ` : ""}${pco.plan.dates}` : "No plan found for this service type.";
  $("#pcoState").className = pco.error ? "warn" : "muted";
  const sel = $("#pcoType");
  sel.innerHTML = (pco.serviceTypes ?? []).map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join("");
  sel.value = pco.serviceTypeId;
  const all = [...new Set((pco.people ?? []).flatMap((p) => p.positions))].sort();
  $("#pcoPositions").innerHTML = all.map((x) => `<label class="chip"><input type="checkbox" value="${esc(x)}" ${positions().includes(x) ? "checked" : ""}> ${esc(x)}</label>`).join("");
  for (const cb of $("#pcoPositions").querySelectorAll("input")) cb.onchange = async () => {
    pco.positions = [...$("#pcoPositions").querySelectorAll("input:checked")].map((x) => x.value);
    await api("/api/pco/setup", { positions: pco.positions });
    renderRoster();
  };
  renderRoster(); renderPeople();
}

function renderRoster() {
  const box = $("#roster");
  const people = shown();
  $("#rosterBox").hidden = !pco?.configured || !people.length;
  $("#rosterTitle").textContent = pco?.plan ? `Serving ${pco.plan.dates}` : "";
  const used = new Set(found.map((f) => f.person?.personId).filter(Boolean));
  box.innerHTML = people.map((p, i) => `<button type="button" class="who ${used.has(p.personId) ? "used" : ""} ${pickedPerson === p ? "on" : ""}" data-i="${i}" title="${esc(p.positions.join(", "))}${p.confirmed ? "" : " (not confirmed yet)"}">
      ${avatar(p)}<span>${esc(p.name.split(" ")[0])}</span><small>${esc(p.positions.join(", "))}</small></button>`).join("");
  for (const b of box.querySelectorAll(".who")) b.onclick = () => choosePerson(people[b.dataset.i]);
}

/** Give a person to the selected card (or hold them until a card is tapped). */
function choosePerson(person) {
  const target = selected ?? found.find((f) => !f.person && !f.label.trim());
  if (!target) { pickedPerson = pickedPerson === person ? null : person; renderRoster(); return; }
  assign(target, person);
}
function assign(card, person) {
  for (const f of found) if (f !== card && f.person?.personId === person.personId) { f.person = null; f.label = ""; } // one shot each
  card.person = person; card.label = person.name;
  pickedPerson = null;
  selected = found.find((f) => !f.person && !f.label.trim()) ?? null; // on to the next one
  renderPeople(); renderRoster();
}

function renderPeople() {
  const ul = $("#people");
  ul.innerHTML = "";
  for (const p of found) {
    const li = document.createElement("li");
    li.classList.toggle("sel", p === selected);
    const pic = document.createElement("div");
    pic.className = "pic";
    pic.append(p.thumb);
    pic.insertAdjacentHTML("beforeend", `<span class="badge">${p.id}</span>${p.person ? avatar(p.person, "on-pic") : ""}`);
    pic.onclick = () => {
      if (pickedPerson) return assign(p, pickedPerson);
      selected = selected === p ? null : p; renderPeople();
    };
    li.append(pic);
    li.insertAdjacentHTML("beforeend", `
      <input placeholder="${pco?.configured ? "Tap a photo, or type a name" : "Name or role"}" maxlength="40" value="${esc(p.label)}">
      <div class="row nowrap"><button class="ghost try">Try the shot</button>
      ${p.person ? `<button class="link clear">Clear</button>` : ""}
      ${p.rough ? `<span class="rough" title="Only this person's outline was found, so how tight the shot is was estimated. Try the shot and adjust.">size is a guess</span>` : ""}</div>`);
    li.querySelector("input").oninput = (e) => {
      p.label = e.target.value;
      if (p.person && p.label.trim() !== p.person.name) { p.person = null; renderRoster(); }
      $("#savePeople").disabled = !found.some((q) => q.label.trim());
    };
    li.querySelector("input").onfocus = () => { selected = p; for (const x of ul.children) x.classList.toggle("sel", x === li); };
    li.querySelector(".try").onclick = async () => { if (await readyToMove()) goto(p.position); };
    li.querySelector(".clear")?.addEventListener("click", () => { p.person = null; p.label = ""; selected = p; renderPeople(); renderRoster(); });
    ul.append(li);
  }
  $("#saveRow").hidden = !found.length;
  $("#savePeople").disabled = !found.some((q) => q.label.trim());
  $("#peopleHint").textContent = found.length
    ? (pco?.configured && shown().length
      ? "Tap a person the camera found, then tap their photo above (it moves on to the next person by itself). Or type a name. Leave someone blank to skip them."
      : "Type a name or a role under each person. Leave a person blank to skip them. \"Try the shot\" sends the camera there to check it.")
    : notes.length ? "The last scan found no one. Check the notes above, then scan again."
    : "After a scan, each person the camera saw appears here with a box for their name.";
}

// Saves a shot for each named person. Shots from an earlier scan are replaced; a shot you
// made yourself with the same name is kept (as in Churchfront).
async function savePeople() {
  const c = cam();
  const said = [];
  const named = new Map();
  for (const p of found) {
    const name = p.label.trim(); if (!name) continue;
    if (named.has(name.toLowerCase())) { said.push(`Two people are labelled ${name}; only the first got a shot.`); continue; }
    named.set(name.toLowerCase(), p);
  }
  for (const s of c.shots.filter((s) => s.scanned && s.kind !== "two" && !named.has(s.name.toLowerCase()))) await camApi("shot/delete", { name: s.name });
  let saved = 0;
  for (const p of named.values()) {
    const person = p.person ? { id: p.person.personId, photo: p.person.photo, position: p.person.positions.join(", ") } : undefined;
    const r = await camApi("shot/put", { name: p.label.trim(), position: p.position, scanned: true, person });
    if (r.ok) saved++; else said.push(r.kept ? `${c.name} already has your own shot called ${p.label.trim()}, so it was kept.` : r.error);
  }
  said.unshift(`Saved ${saved} shot${saved === 1 ? "" : "s"} for ${named.size} ${named.size === 1 ? "person" : "people"}.${saved ? " Their photos are on the main page: tap one to send the camera there." : ""}`);
  $("#saved").innerHTML = said.map((t, i) => `<li class="${i ? "warn" : "ok"}">${esc(t)}</li>`).join("");
  refresh();
}

$("#pcoSave").onclick = async () => {
  await api("/api/pco/setup", { appId: $("#pcoId").value, secret: $("#pcoSecret").value, serviceTypeId: $("#pcoType").value || undefined });
  $("#pcoId").value = $("#pcoSecret").value = "";
  loadPco();
};
$("#pcoType").onchange = async () => { await api("/api/pco/setup", { serviceTypeId: $("#pcoType").value }); loadPco(); };
$("#pcoReload").onclick = loadPco;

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
  if (!c?.calibration) return alert("Calibrate the camera first (step 1).");
  const a = c.shots.find((s) => s.name === $("#twoA").value), b = c.shots.find((s) => s.name === $("#twoB").value);
  if (!a || !b || a === b) return alert("Pick two different people's shots.");
  const name = $("#twoName").value.trim() || `${a.name} + ${b.name}`;
  const position = M.twoShot(c.calibration, a.position, b.position);
  const r = await camApi("shot/put", { name, position, kind: "two", members: [a.name, b.name] });
  if (!r.ok) return alert(r.error);
  $("#twoName").value = "";
  refresh();
}

// The scan's picture with a numbered box on each person found (numbers match the cards).
let picBoxes = [];
function showScanPicture(bmp, people) {
  const cv = $("#scanPic"), g = cv.getContext("2d");
  cv.width = Math.min(1280, bmp.width); cv.height = Math.round(cv.width * bmp.height / bmp.width);
  g.drawImage(bmp, 0, 0, cv.width, cv.height);
  picBoxes = people.map((p, i) => ({ box: p.box, card: found[i] }));
  const lw = Math.max(2, cv.width / 500);
  for (const [i, p] of people.entries()) {
    const x = p.box.x * cv.width, y = p.box.y * cv.height, w = p.box.w * cv.width, h = p.box.h * cv.height;
    g.strokeStyle = "#4ea1ff"; g.lineWidth = lw; g.strokeRect(x - lw * 2, y - lw * 2, w + lw * 4, h + lw * 4);
    const r = lw * 7;
    g.fillStyle = "#4ea1ff"; g.beginPath(); g.arc(x + w / 2, y - r - lw * 3, r, 0, 7); g.fill();
    g.fillStyle = "#fff"; g.font = `bold ${Math.round(r * 1.3)}px system-ui`; g.textAlign = "center"; g.textBaseline = "middle";
    g.fillText(String(i + 1), x + w / 2, y - r - lw * 3);
  }
  $("#scanPicBox").hidden = false;
}
$("#scanPic").onclick = (e) => {
  const r = e.target.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
  const hit = picBoxes.find((b) => x > b.box.x - 0.02 && x < b.box.x + b.box.w + 0.02 && y > b.box.y - 0.06 && y < b.box.y + b.box.h + 0.02);
  if (!hit) return;
  if (pickedPerson) assign(hit.card, pickedPerson); else { selected = hit.card; renderPeople(); }
  document.querySelector("#people li.sel")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
};

// The stage view: where scans look from (a shot named "Stage").
const stageShot = (c = cam()) => c?.shots.find((s) => ["stage", "wide"].includes(s.name.toLowerCase()));
$("#stageSet").onclick = async () => {
  const at = await position();
  if (!at) return alert("Couldn't read where the camera points.");
  const existing = stageShot();
  const r = await camApi("shot/put", { name: existing?.name ?? "Stage", position: at, replace: true });
  if (!r.ok) return alert(r.error);
  refresh();
};

// ---------- window ----------

function render() {
  const c = cam();
  $("#camName").textContent = c ? c.name : "No camera";
  if (!c) return;
  const why = blocked(c);
  $("#camDot").className = "dot " + (why ? "off" : "on");
  $("#camLine").textContent = c.name;
  $("#camWhy").textContent = why ? `Left out: ${why}.` : c.tracking ? "Will turn tracking off, go wide and come back." : "Will go wide and come back.";
  $("#camWhy").className = why ? "warn" : "muted";
  const det = state.detection === "ready" ? "" : state.detection === "downloading" ? " Getting person detection…" : state.detection?.startsWith("unavailable") ? ` Person detection ${state.detection}.` : " The first scan downloads person detection (~19 MB).";
  $("#calState").textContent = (c.calibration ? `Calibrated ${new Date(c.calibration.at).toLocaleDateString()}.` : "Not calibrated yet.") + det;
  $("#calBtn").textContent = c.calibration ? "Calibrate again" : "Calibrate camera";
  const st = stageShot(c);
  $("#stageDot").className = "dot " + (st ? "on" : "off");
  $("#stageLine").innerHTML = st ? `Scans start from your <b>${esc(st.name)}</b> shot.` : "<b>No stage view yet:</b> scans start fully zoomed out from wherever the camera points, where people are tiny.";
  $("#stageSet").textContent = st ? "Replace with where the camera points now" : "Use where the camera points now";
  if (!busy) { working(false); $("#scanBtn").textContent = found.length || notes.length ? "Scan again" : "Scan the stage"; }
  renderTwo(c);
  const cast = c.shots.filter((s) => s.scanned && s.kind !== "two").map((s) => s.name);
  $("#castCard").hidden = !cast.length;
  $("#cast b").textContent = cast.join(", ");
}

for (const b of document.querySelectorAll("#scanSize button")) b.onclick = () => {
  size = b.dataset.size;
  for (const x of document.querySelectorAll("#scanSize button")) x.classList.toggle("on", x === b);
};
$("#calBtn").onclick = calibrate;
$("#scanBtn").onclick = scan;
$("#savePeople").onclick = savePeople;
$("#twoForm").onsubmit = makeTwo;
refresh();
loadPco();
setInterval(() => { if (!busy) refresh(); }, 2000);
