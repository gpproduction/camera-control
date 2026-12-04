// Match Color window: makes the PTZ's picture look like the Canon cameras'. Stills come from
// OBS (the ATEM's multiview or program feed); the operator marks a gray card in each camera's
// picture; the PTZ's white balance and brightness are adjusted until they match.

import { api, camCaller, esc, getKey, $ } from "./client.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let state = { cameras: [] };
const camId = new URLSearchParams(location.search).get("cam");
const cam = () => state.cameras.find((c) => c.id === camId) || state.cameras[0];
const camApi = camCaller(cam);

// ---------- measuring a box ----------

const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const LIN = Float32Array.from({ length: 256 }, (_, i) => lin(i));
const enc = (v) => Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));

/** Average colour of a box (linear RGB), ignoring its edges and the darkest/brightest 10 %
 *  of pixels (labels, glare, the multiview's borders). */
function measure(img, box) {
  if (!box) return null;
  const W = img.width, H = img.height;
  const x0 = Math.round((box.x + box.w * 0.1) * W), x1 = Math.round((box.x + box.w * 0.9) * W);
  const y0 = Math.round((box.y + box.h * 0.1) * H), y1 = Math.round((box.y + box.h * 0.9) * H);
  const px = [];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * W + x) * 4, r = LIN[img.data[i]], g = LIN[img.data[i + 1]], b = LIN[img.data[i + 2]];
    px.push([0.2126 * r + 0.7152 * g + 0.0722 * b, r, g, b]);
  }
  if (px.length < 9) return null;
  px.sort((a, b) => a[0] - b[0]);
  const keep = px.slice(Math.floor(px.length * 0.1), Math.ceil(px.length * 0.9));
  const m = [0, 0, 0];
  for (const p of keep) { m[0] += p[1]; m[1] += p[2]; m[2] += p[3]; }
  return m.map((v) => Math.max(1e-4, v / keep.length));
}

function lab([r, g, b]) {
  const X = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047, Y = 0.2126 * r + 0.7152 * g + 0.0722 * b, Z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))];
}

/** How the PTZ differs from the Canon: warmth (+ = PTZ warmer), tint (+ = PTZ greener),
 *  lum (L* difference, + = PTZ brighter) and the overall colour difference (ΔE). */
function compare(ref, ptz) {
  const warm = (c) => Math.log(c[0] / c[2]), tint = (c) => Math.log(c[1] / Math.sqrt(c[0] * c[2]));
  const a = lab(ref), b = lab(ptz);
  const rg = (c) => Math.log(c[0] / c[1]), bg = (c) => Math.log(c[2] / c[1]);
  return { warm: warm(ptz) - warm(ref), tint: tint(ptz) - tint(ref), rg: rg(ptz) - rg(ref), bg: bg(ptz) - bg(ref),
           lum: b[0] - a[0], dE: Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) };
}

// ---------- the picture ----------

const canvas = $("#pic"), ctx = canvas.getContext("2d", { willReadFrequently: true });
let image = null, boxes = { ref: null, ptz: null }, which = "ref", held = null, last = null;
const boxKey = () => `match-boxes:${$("#source").value}`;
try { boxes = JSON.parse(localStorage.getItem(boxKey())) || boxes; } catch {}

async function grab() {
  const src = $("#source").value;
  if (!src) { $("#grabState").textContent = "Pick the OBS source (connect to OBS below)."; return null; }
  const k = getKey();
  const r = await fetch(`/api/obs/still?source=${encodeURIComponent(src)}${k ? `&key=${encodeURIComponent(k)}` : ""}&t=${Date.now()}`);
  if (!r.ok) { const j = await r.json().catch(() => ({})); $("#grabState").textContent = j.error || `OBS: ${r.status}`; return null; }
  const bmp = await createImageBitmap(await r.blob());
  canvas.width = bmp.width; canvas.height = bmp.height;
  ctx.drawImage(bmp, 0, 0);
  image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  $("#picHint").hidden = true;
  $("#grabState").textContent = `Grabbed ${new Date().toLocaleTimeString()}`;
  return update();
}

/** Re-measures both boxes on the current picture and shows the comparison. */
function update() {
  if (!image) return null;
  ctx.putImageData(image, 0, 0);
  drawBoxes();
  const ptz = measure(image, boxes.ptz);
  let ref = measure(image, boxes.ref);
  if ($("#hold").checked) { if (!held && ref) held = ref; ref = held; } else held = null;
  swatch("#swRef", ref); swatch("#swPtz", ptz);
  last = ref && ptz ? compare(ref, ptz) : null;
  showCompare(last);
  return last;
}

function drawBoxes() {
  const lw = Math.max(2, canvas.width / 400);
  for (const [k, color, label] of [["ref", "#4ea1ff", "Canon"], ["ptz", "#ff9d3b", "PTZ"]]) {
    const b = boxes[k]; if (!b) continue;
    ctx.strokeStyle = color; ctx.lineWidth = lw;
    ctx.strokeRect(b.x * canvas.width, b.y * canvas.height, b.w * canvas.width, b.h * canvas.height);
    ctx.fillStyle = color; ctx.font = `bold ${Math.round(lw * 7)}px system-ui`;
    ctx.fillText(label, b.x * canvas.width + lw * 2, b.y * canvas.height - lw * 2);
  }
}

function swatch(sel, c) { $(sel).style.background = c ? `rgb(${c.map(enc).join(",")})` : "transparent"; }

function showCompare(d) {
  const set = (id, t) => { $(id).textContent = t; };
  if (!d) { for (const id of ["#cWarm", "#cTint", "#cLum", "#cScore"]) set(id, "–"); return; }
  const pct = (v) => `${Math.round(Math.abs(Math.expm1(v)) * 100)}%`;
  set("#cWarm", Math.abs(d.warm) < 0.015 ? "same" : `PTZ ${d.warm > 0 ? "warmer" : "cooler"} by ${pct(d.warm)}`);
  set("#cTint", Math.abs(d.tint) < 0.01 ? "same" : `PTZ ${d.tint > 0 ? "greener" : "more magenta"} by ${pct(d.tint)}`);
  set("#cLum", Math.abs(d.lum) < 1 ? "same" : `PTZ ${d.lum > 0 ? "brighter" : "darker"} by ${Math.abs(d.lum).toFixed(0)}`);
  set("#cScore", `${d.dE.toFixed(1)} · ${d.dE <= 2 ? "matches" : d.dE <= 5 ? "close" : d.dE <= 10 ? "noticeable" : "far off"}`);
  $("#cScore").className = d.dE <= 2 ? "good" : d.dE <= 5 ? "" : "warn";
}

// Drawing boxes: drag on the picture.
let drag = null;
const at = (e) => { const r = canvas.getBoundingClientRect(); return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) }; };
canvas.addEventListener("pointerdown", (e) => { if (!image) return; canvas.setPointerCapture(e.pointerId); drag = at(e); });
canvas.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const p = at(e);
  boxes[which] = { x: Math.min(drag.x, p.x), y: Math.min(drag.y, p.y), w: Math.abs(p.x - drag.x), h: Math.abs(p.y - drag.y) };
  if (which === "ref") held = null;
  update();
});
canvas.addEventListener("pointerup", () => {
  if (!drag) return; drag = null;
  for (const k of ["ref", "ptz"]) if (boxes[k] && (boxes[k].w < 0.004 || boxes[k].h < 0.004)) boxes[k] = null;
  try { localStorage.setItem(boxKey(), JSON.stringify(boxes)); } catch {}
  // Next drag draws the other box, until both are there.
  if (which === "ref" && !boxes.ptz) pick("ptz");
  update();
});
function pick(w) { which = w; for (const b of document.querySelectorAll("#drawWhich button")) b.classList.toggle("on", b.dataset.which === w); }
for (const b of document.querySelectorAll("#drawWhich button")) b.onclick = () => pick(b.dataset.which);

$("#grab").onclick = grab;
let keepTimer = null;
$("#keep").onchange = (e) => { clearInterval(keepTimer); if (e.target.checked) keepTimer = setInterval(() => { if (!matching) grab(); }, 1500); };
$("#hold").onchange = () => { held = null; update(); };
$("#source").onchange = () => {
  try { boxes = JSON.parse(localStorage.getItem(boxKey())) || { ref: null, ptz: null }; } catch {}
  api("/api/obs/setup", { source: $("#source").value });
  grab();
};

// ---------- PTZ picture settings ----------

const FIELDS = ["kelvin", "rTune", "bTune", "saturation", "hue", "brightness"];
const show = {
  kelvin: (v) => `${v}K`, rTune: (v) => (v > 0 ? `+${v}` : `${v}`), bTune: (v) => (v > 0 ? `+${v}` : `${v}`),
  saturation: (v) => `${60 + v * 10}%`, hue: (v) => `${(v - 7) * 2 > 0 ? "+" : ""}${(v - 7) * 2}°`, brightness: (v) => `${v}`,
};
let color = {}, allowLive = false;

function showColor(c) {
  color = { ...color, ...c };
  if (color.wb) $("#wb").value = color.wb;
  for (const f of FIELDS) if (color[f] != null && document.activeElement !== $(`#${f}`)) { $(`#${f}`).value = color[f]; $(`#${f}V`).textContent = show[f](color[f]); }
}
async function readColor() { const r = await api(`/api/cam/${cam().id}/color`); if (r.ok) showColor(r.color); }

/** Asks once per visit before changing a Live camera's picture. */
async function setColor(change) {
  const c = cam();
  if (c?.live && c.liveGuard !== false && !allowLive) {
    if (!confirm(`${c.name} is on Live. Change its picture anyway? This will show on the program output.`)) return null;
    allowLive = true;
  }
  const r = await api(`/api/cam/${c.id}/color`, { ...change, allowLive });
  if (r.ok) showColor(r.color);
  return r;
}

for (const f of FIELDS) {
  const el = $(`#${f}`);
  el.oninput = () => { $(`#${f}V`).textContent = show[f](Number(el.value)); };
  el.onchange = () => setColor({ [f]: Number(el.value) }).then(() => setTimeout(grab, 1200));
}
$("#wb").onchange = () => setColor({ wb: $("#wb").value }).then(() => setTimeout(grab, 1200));

// ---------- automatic match ----------

let matching = false;
const say = (t) => { $("#matchState").textContent = t; };

/** Change settings, wait for the camera and OBS to catch up, grab and compare. */
async function tryColor(change) {
  if (!matching) throw new Error("stopped");
  if (change) { const r = await setColor(change); if (!r?.ok) throw new Error(r?.error || "the camera didn't take the change"); }
  await sleep(1800);
  if (!matching) throw new Error("stopped");
  const d = await grab();
  if (!d) throw new Error("couldn't measure both boxes");
  return d;
}

/** Finds the value of one setting that zeroes one measurement (secant search on whole steps). */
async function solve(field, errOf, { lo, hi, step, probe, tol, tries = 6 }) {
  let x0 = color[field], e0 = errOf(last);
  if (Math.abs(e0) < tol) return;
  let x1 = Math.min(hi, Math.max(lo, x0 + probe * (x0 + probe > hi ? -1 : 1)));
  let e1 = errOf(await tryColor({ [field]: x1 }));
  for (let i = 0; i < tries && Math.abs(e1) >= tol; i++) {
    const slope = (e1 - e0) / (x1 - x0);
    if (!isFinite(slope) || Math.abs(slope) < 1e-6) throw new Error(`changing ${field} didn't change the PTZ box. Is the PTZ box on the PTZ's picture?`);
    let x2 = Math.round((x1 - e1 / slope) / step) * step;
    x2 = Math.min(hi, Math.max(lo, x2));
    if (x2 === x1) break;
    x0 = x1; e0 = e1; x1 = x2;
    e1 = errOf(await tryColor({ [field]: x1 }));
  }
  // Keep whichever of the last two was closer.
  if (Math.abs(e0) < Math.abs(e1)) await tryColor({ [field]: x0 });
}

async function autoMatch() {
  if (!boxes.ref || !boxes.ptz) return alert("Draw a box on the gray card in the Canon's picture and one in the PTZ's picture first.");
  matching = true; $("#match").disabled = true; $("#stopMatch").hidden = false;
  try {
    say("Reading the PTZ…"); await readColor();
    const start = await tryColor(null);
    if (start.dE <= 2) { say(`Already matches (difference ${start.dE.toFixed(1)}).`); return; }
    if (color.wb !== "var") { say("Switching the PTZ to Kelvin white balance…"); await tryColor({ wb: "var", kelvin: color.kelvin ?? 5600 }); }
    say("Matching warmth (Kelvin)…");
    await solve("kelvin", (d) => d.warm, { lo: 2500, hi: 8000, step: 100, probe: 600, tol: 0.015 });
    say("Fine-tuning red…");
    await solve("rTune", (d) => d.rg, { lo: -10, hi: 10, step: 1, probe: 3, tol: 0.01, tries: 4 });
    say("Fine-tuning blue…");
    await solve("bTune", (d) => d.bg, { lo: -10, hi: 10, step: 1, probe: 3, tol: 0.01, tries: 4 });
    say("Matching brightness…");
    await solve("brightness", (d) => d.lum, { lo: 0, hi: 14, step: 1, probe: 2, tol: 1.5, tries: 4 });
    const end = await tryColor(null);
    say(`Done: difference ${start.dE.toFixed(1)} → ${end.dE.toFixed(1)} (${end.dE <= 2 ? "matches" : end.dE <= 5 ? "close" : "still off: check the boxes and lighting"}). Save it as a look below.`);
  } catch (e) {
    say(e.message === "stopped" ? "Stopped." : `Stopped: ${e.message}`);
  } finally {
    matching = false; $("#match").disabled = false; $("#stopMatch").hidden = true;
  }
}
$("#match").onclick = autoMatch;
$("#stopMatch").onclick = () => { matching = false; };

// ---------- looks ----------

function renderLooks() {
  const looks = cam()?.looks ?? [];
  $("#looks").innerHTML = looks.map((l, i) => `<li><span>${esc(l.name)}</span><span class="muted small">${l.color.wb === "var" ? `${l.color.kelvin}K` : esc(l.color.wb ?? "")}</span>
    <button data-apply="${i}">Apply</button><button class="ghost" data-del="${i}" aria-label="Delete ${esc(l.name)}">✕</button></li>`).join("")
    || `<li class="muted small">No looks saved yet.</li>`;
  for (const b of $("#looks").querySelectorAll("[data-apply]")) b.onclick = async () => {
    const r = await camApi("look/apply", { name: looks[b.dataset.apply].name });
    if (r.ok) { await sleep(400); readColor(); setTimeout(grab, 1200); }
  };
  for (const b of $("#looks").querySelectorAll("[data-del]")) b.onclick = async () => {
    if (!confirm(`Delete the look "${looks[b.dataset.del].name}"?`)) return;
    await camApi("look/delete", { name: looks[b.dataset.del].name }); refresh();
  };
}
$("#lookForm").onsubmit = async (e) => {
  e.preventDefault();
  const name = $("#lookName").value.trim(); if (!name) return;
  const r = await camApi("look/save", { name });
  if (!r.ok) return alert(r.error);
  $("#lookName").value = ""; refresh();
};

// ---------- OBS connection ----------

async function loadObs() {
  const o = await api("/api/obs");
  $("#obsHost").value = o.host; $("#obsPort").value = o.port;
  $("#obsPw").placeholder = o.hasPassword ? "OBS password (saved)" : "OBS WebSocket password";
  const ok = o.state === "connected";
  $("#obsState").textContent = ok ? `Connected to OBS${o.version ? ` (WebSocket ${o.version})` : ""}.` : `OBS: ${o.state}${o.error ? ` (${o.error})` : ""}`;
  $("#obsState").className = ok ? "muted" : "warn";
  if (!ok) $("#obsBox").open = true;
  const sel = $("#source");
  const names = [...(o.sources?.inputs ?? []).map((i) => i.name), ...(o.sources?.scenes ?? []).map((s) => `${s}`)];
  sel.innerHTML = `<option value="">${ok ? "Pick the OBS source with the ATEM feed…" : "Connect to OBS first"}</option>` +
    (o.sources?.inputs?.length ? `<optgroup label="Sources">${o.sources.inputs.map((i) => `<option>${esc(i.name)}</option>`).join("")}</optgroup>` : "") +
    (o.sources?.scenes?.length ? `<optgroup label="Scenes">${o.sources.scenes.map((s) => `<option>${esc(s)}</option>`).join("")}</optgroup>` : "");
  if (o.source && names.includes(o.source)) sel.value = o.source;
  try { boxes = JSON.parse(localStorage.getItem(boxKey())) || { ref: null, ptz: null }; } catch {}
  if (sel.value) grab();
}
$("#obsSave").onclick = async () => {
  await api("/api/obs/setup", { host: $("#obsHost").value, port: $("#obsPort").value, password: $("#obsPw").value });
  $("#obsPw").value = "";
  loadObs();
};

// ---------- window ----------

async function refresh() {
  try { state = await api("/api/state"); } catch { $("#camName").textContent = "Server offline"; return; }
  const c = cam();
  $("#camName").textContent = c ? `${c.name}${c.live ? " · LIVE" : ""}` : "No camera";
  $("#camName").classList.toggle("live", !!c?.live);
  renderLooks();
}

await refresh();
if (cam()) readColor();
loadObs();
setInterval(() => { if (!matching) refresh(); }, 3000);
