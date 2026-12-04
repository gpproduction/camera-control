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

function lab([r, g, b]) {
  const X = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047, Y = 0.2126 * r + 0.7152 * g + 0.0722 * b, Z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))];
}
const median = (a) => { if (!a.length) return NaN; const s = Float64Array.from(a).sort(); return s[s.length >> 1]; };

/** Colour statistics of a box: a gray card or a whole camera picture. Blown-out pixels (any
 *  channel near 255: they carry no colour) and near-black ones (noise) are left out, as are
 *  the box's outer 4 % (tile borders, tally frames). */
function measure(img, box) {
  if (!box) return null;
  const W = img.width, H = img.height;
  const x0 = Math.round((box.x + box.w * 0.04) * W), x1 = Math.round((box.x + box.w * 0.96) * W);
  const y0 = Math.round((box.y + box.h * 0.04) * H), y1 = Math.round((box.y + box.h * 0.96) * H);
  const step = Math.max(1, Math.round(Math.sqrt(((x1 - x0) * (y1 - y0)) / 120000))); // ≤ ~120k samples
  const rg = [], bg = [], Ls = [], nrg = [], nbg = [];
  let n = 0, clipped = 0, sa = 0, sb = 0, sc = 0, sr = 0, sg = 0, sbl = 0;
  for (let y = y0; y < y1; y += step) for (let x = x0; x < x1; x += step) {
    const i = (y * W + x) * 4, R = img.data[i], G = img.data[i + 1], B = img.data[i + 2];
    n++;
    if (R >= 246 || G >= 246 || B >= 246) { clipped++; continue; }
    const r = LIN[R], g = LIN[G], b = LIN[B];
    if (0.2126 * r + 0.7152 * g + 0.0722 * b < 0.004 || r < 1e-4 || g < 1e-4 || b < 1e-4) continue;
    const [L, A, Bb] = lab([r, g, b]);
    const lrg = Math.log(r / g), lbg = Math.log(b / g), C = Math.hypot(A, Bb);
    rg.push(lrg); bg.push(lbg); Ls.push(L);
    // Near-neutral things (carpet, candles, a card) show white balance; strongly coloured ones
    // (a red curtain) mostly show saturation, so they're kept apart.
    if (C < 20) { nrg.push(lrg); nbg.push(lbg); }
    sa += A; sb += Bb; sc += C; sr += r; sg += g; sbl += b;
  }
  const k = rg.length;
  if (k < 30) return { usable: false, clipped: n ? clipped / n : 1 };
  const neutral = nrg.length >= Math.max(30, k * 0.03);
  return { usable: true, clipped: clipped / n, neutral, rg: median(neutral ? nrg : rg), bg: median(neutral ? nbg : bg), L: median(Ls), a: sa / k, b: sb / k, C: sc / k, rgb: [sr / k, sg / k, sbl / k] };
}

/** How the PTZ differs from the Canon: warm (+ = PTZ warmer), tint (+ = PTZ greener), rg / bg
 *  (red and blue against green), lum (+ = brighter, in L*), sat (+ = more saturated) and the
 *  overall difference (ΔE between the average colours). */
function compare(ref, ptz) {
  const warm = (m) => m.rg - m.bg, tint = (m) => -(m.rg + m.bg) / 2;
  return { warm: warm(ptz) - warm(ref), tint: tint(ptz) - tint(ref), rg: ptz.rg - ref.rg, bg: ptz.bg - ref.bg,
           lum: ptz.L - ref.L, sat: Math.log(Math.max(0.5, ptz.C) / Math.max(0.5, ref.C)),
           dE: Math.hypot(ptz.L - ref.L, ptz.a - ref.a, ptz.b - ref.b) };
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
  if ($("#hold").checked) { if (!held && ref?.usable) held = ref; ref = held; } else held = null;
  swatch("#swRef", ref?.rgb); swatch("#swPtz", ptz?.rgb);
  const warn = [];
  for (const [m, name] of [[ref, "Canon"], [ptz, "PTZ"]]) {
    if (m && !m.usable) warn.push(`The ${name} box is all blown out or black, so it shows no colour. Use a gray card, or click the whole picture.`);
    else if (m && m.clipped > 0.5) warn.push(`Most of the ${name} box is blown out (pure white). Use a gray card instead of white paper, or click the whole picture.`);
  }
  $("#boxWarn").textContent = warn.join(" "); $("#boxWarn").hidden = !warn.length;
  last = ref?.usable && ptz?.usable ? compare(ref, ptz) : null;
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
  if (!d) { for (const id of ["#cWarm", "#cTint", "#cLum", "#cSat", "#cScore"]) set(id, "–"); return; }
  const pct = (v) => `${Math.round(Math.abs(Math.expm1(v)) * 100)}%`;
  set("#cWarm", Math.abs(d.warm) < 0.015 ? "same" : `PTZ ${d.warm > 0 ? "warmer" : "cooler"} by ${pct(d.warm)}`);
  set("#cTint", Math.abs(d.tint) < 0.01 ? "same" : `PTZ ${d.tint > 0 ? "greener" : "more magenta"} by ${pct(d.tint)}`);
  set("#cLum", Math.abs(d.lum) < 1 ? "same" : `PTZ ${d.lum > 0 ? "brighter" : "darker"} by ${Math.abs(d.lum).toFixed(0)}`);
  set("#cSat", Math.abs(d.sat) < 0.03 ? "same" : `PTZ ${d.sat > 0 ? "stronger" : "weaker"} by ${pct(d.sat)}`);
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
/** The camera picture under a click: one tile of the ATEM multiview (2 large on top, 8 small
 *  below), or the whole picture for a single feed. */
function tileAt(p) {
  if ($("#layout").value === "single") return { x: 0, y: 0, w: 1, h: 1 };
  if (p.y < 0.5) return { x: p.x < 0.5 ? 0 : 0.5, y: 0, w: 0.5, h: 0.5 };
  return { x: Math.min(3, Math.floor(p.x * 4)) / 4, y: p.y < 0.75 ? 0.5 : 0.75, w: 0.25, h: 0.25 };
}
canvas.addEventListener("pointerup", (e) => {
  if (!drag) return;
  const p = at(e);
  if (Math.hypot(p.x - drag.x, p.y - drag.y) < 0.01) { boxes[which] = tileAt(p); if (which === "ref") held = null; }
  drag = null;
  const chose = which;
  for (const k of ["ref", "ptz"]) if (boxes[k] && (boxes[k].w < 0.004 || boxes[k].h < 0.004)) boxes[k] = null;
  try { localStorage.setItem(boxKey(), JSON.stringify(boxes)); } catch {}
  // Next drag draws the other box, until both are there.
  if (chose === "ref") pick("ptz");
  update();
});
function pick(w) { which = w; for (const b of document.querySelectorAll("#drawWhich button")) b.classList.toggle("on", b.dataset.which === w); }
for (const b of document.querySelectorAll("#drawWhich button")) b.onclick = () => pick(b.dataset.which);

$("#grab").onclick = grab;
let keepTimer = null;
$("#keep").onchange = (e) => { clearInterval(keepTimer); if (e.target.checked) keepTimer = setInterval(() => { if (!matching) grab(); }, 1500); };
$("#hold").onchange = () => { held = null; update(); };
try { $("#layout").value = localStorage.getItem("match-layout") || "multiview"; } catch {}
$("#layout").onchange = () => { try { localStorage.setItem("match-layout", $("#layout").value); } catch {} };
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

/** Change settings, wait for the camera and OBS to catch up, then compare two grabs. */
async function tryColor(change) {
  if (!matching) throw new Error("stopped");
  if (change) { const r = await setColor(change); if (!r?.ok) throw new Error(r?.error || "the camera didn't take the change"); }
  await sleep(1600);
  const a = await grab(); await sleep(350); const b = await grab();
  if (!matching) throw new Error("stopped");
  if (!a || !b) throw new Error("couldn't measure both pictures (see the note under the picture)");
  const d = {}; for (const k of Object.keys(a)) d[k] = (a[k] + b[k]) / 2;
  last = d; showCompare(d);
  return d;
}

/** Finds the value of one setting that brings one measurement nearest zero: secant steps on
 *  whole camera steps, keeping the best value seen (pictures are noisy). */
async function solve(field, errOf, { lo, hi, step, probe, tol, tries = 5 }) {
  const seen = new Map([[color[field], errOf(last)]]);
  let x0 = color[field], e0 = seen.get(x0);
  if (Math.abs(e0) < tol) return;
  let x1 = Math.min(hi, Math.max(lo, x0 + (x0 + probe > hi ? -probe : probe)));
  let e1 = errOf(await tryColor({ [field]: x1 })); seen.set(x1, e1);
  for (let i = 0; i < tries && Math.abs(e1) >= tol; i++) {
    const slope = (e1 - e0) / (x1 - x0);
    if (!isFinite(slope) || Math.abs(slope) < 1e-6) break; // this setting doesn't move it: leave it
    let x2 = Math.min(hi, Math.max(lo, Math.round((x1 - e1 / slope) / step) * step));
    if (seen.has(x2)) break;
    x0 = x1; e0 = e1; x1 = x2;
    e1 = errOf(await tryColor({ [field]: x1 })); seen.set(x1, e1);
  }
  const best = [...seen].sort((p, q) => Math.abs(p[1]) - Math.abs(q[1]))[0][0];
  if (best !== color[field]) await tryColor({ [field]: best });
}

async function autoMatch() {
  if (!boxes.ref || !boxes.ptz) return alert("Choose the Canon's picture and the PTZ's picture first: click each camera's tile (or drag a box on a gray card).");
  matching = true; $("#match").disabled = true; $("#stopMatch").hidden = false;
  let before = null;
  try {
    say("Reading the PTZ…"); await readColor();
    before = { ...color };
    const start = await tryColor(null);
    if (start.dE <= 2 && Math.abs(start.sat) < 0.05) { say(`Already matches (difference ${start.dE.toFixed(1)}).`); before = null; return; }
    say("Kelvin white balance, fine tuning reset…");
    await tryColor({ wb: "var", kelvin: color.wb === "var" ? color.kelvin : 5600, rTune: 0, bTune: 0 });
    say("Matching warmth (Kelvin)…");
    await solve("kelvin", (d) => d.warm, { lo: 2500, hi: 8000, step: 100, probe: 600, tol: 0.012 });
    say("Fine-tuning red…");
    await solve("rTune", (d) => d.rg, { lo: -6, hi: 6, step: 1, probe: 2, tol: 0.01, tries: 3 });
    say("Fine-tuning blue…");
    await solve("bTune", (d) => d.bg, { lo: -6, hi: 6, step: 1, probe: 2, tol: 0.01, tries: 3 });
    say("Matching colour strength (saturation)…");
    await solve("saturation", (d) => d.sat, { lo: 0, hi: 14, step: 1, probe: 2, tol: 0.03, tries: 3 });
    say("Matching brightness…");
    await solve("brightness", (d) => d.lum, { lo: 0, hi: 14, step: 1, probe: 2, tol: 1.5, tries: 3 });
    const end = await tryColor(null);
    if (end.dE > start.dE + 0.5) {
      await setColor(before); await sleep(1500); await grab();
      say(`Couldn't get closer (${start.dE.toFixed(1)} → ${end.dE.toFixed(1)}), so the PTZ's settings were put back. Check that each box is on the right camera.`);
    } else {
      say(`Done: difference ${start.dE.toFixed(1)} → ${end.dE.toFixed(1)} (${end.dE <= 2 ? "matches" : end.dE <= 5 ? "close" : "still off: the shots may show different things; try a gray card"}). Save it as a look below.`);
    }
    before = null;
  } catch (e) {
    say(e.message === "stopped" ? "Stopped. Press Undo to put the PTZ back." : `Stopped: ${e.message}`);
  } finally {
    matching = false; $("#match").disabled = false; $("#stopMatch").hidden = true;
    if (before) { undoTo = before; $("#undo").hidden = false; }
  }
}
let undoTo = null;
$("#undo").onclick = async () => { if (!undoTo) return; await setColor(undoTo); undoTo = null; $("#undo").hidden = true; setTimeout(grab, 1500); say("Put back."); };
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
