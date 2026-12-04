import { api, camCaller, esc, getKey, $ } from "./client.js";
import { findAndFollow } from "./finder.js";
import { topBar, showStatus } from "./shell.js";

topBar("operate");

let state = { cameras: [], log: [] };
let camId = localStorage.getItem("cam") || null;
const cam = () => state.cameras.find((c) => c.id === camId) || state.cameras[0];
const camApi = camCaller(cam);

// ---------- state ----------

async function refresh() {
  try { state = await api("/api/state"); } catch { showStatus(null); return; }
  showStatus(state);
  render();
}
function render() {
  const c = cam();
  if (!c) {
    $("#picNote").innerHTML = 'No camera yet. Add one in <a href="setup.html#cameras">Setup → Cameras</a>.';
    return;
  }
  camId = c.id;
  // Camera strip: one tile per camera, with its tally. Tap to control that camera.
  const strip = state.cameras.map((x) => `<button class="camtile ${x.id === c.id ? "on" : ""} ${x.live ? "live" : x.preview ? "pv" : ""}" data-cam="${esc(x.id)}">
      <span class="dot ${x.online ? "on" : "bad"}"></span>${esc(x.name)}${x.live ? " <b>LIVE</b>" : x.preview ? " <b>NEXT</b>" : ""}${x.tracking ? ' <i class="lamp"></i>' : ""}</button>`).join("");
  if ($("#camStrip").dataset.html !== strip) { $("#camStrip").innerHTML = strip; $("#camStrip").dataset.html = strip; }
  $("#camStrip").hidden = state.cameras.length < 2;
  $("#camCaption").textContent = c.name + (c.online ? "" : " · not answering");
  $(".frame").classList.toggle("tracking", c.tracking === true);
  // Flashing light while the camera's own tracking is on.
  const on = c.tracking === true;
  $("#trackBadge").hidden = !on;
  $("#trackOn").classList.toggle("active", on);
  $("#trackOn span").textContent = on ? "Tracking" : "Track";
  $("#moveTrack").textContent = on ? "Stop tracking" : "Track";
  $("#moveTrack").classList.toggle("active", on);
  $(".frame").classList.toggle("live", !!c.live);
  if (document.activeElement !== $("#liveGuard")) $("#liveGuard").checked = c.liveGuard !== false;
  $("#onair").textContent = c.live ? "LIVE" : c.preview ? "NEXT" : "";
  $("#onair").className = "onair " + (c.live ? "live" : c.preview ? "pv" : "");
  $("#trackState").textContent = c.tracking === true ? "Tracking is on (camera's own tracking)." : c.tracking === false ? "Tracking is off." : "Uses the camera's own auto tracking.";
  // People from Stage Scan + Planning Center: tap a face to send the camera there.
  const people = c.shots.filter((s) => s.person);
  const faces = people.map((s) => `
    <div class="face ${s.name === lastGo ? "on" : ""}">
      <button class="facebtn" data-go="${esc(s.name)}" title="Go to ${esc(s.name)}${s.person.position ? ` (${esc(s.person.position)})` : ""}">
        ${s.person.photo ? `<img src="${esc(s.person.photo)}" alt="" referrerpolicy="no-referrer">` : `<span class="none">${esc(s.name.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase())}</span>`}
        <span>${esc(s.name.split(" ")[0])}</span>
      </button>
      <button class="link" data-follow="${esc(s.name)}">Follow</button>
    </div>`).join("");
  if ($("#faces").dataset.html !== faces) { $("#faces").innerHTML = faces; $("#faces").dataset.html = faces; }
  $("#faces").hidden = !people.length;
  const shotsHtml = c.shots.length ? c.shots.map((s) => `
    <li><span title="${s.preset != null ? `Camera preset ${s.preset}` : "Saved position"}">${s.person?.photo ? `<img class="mini" src="${esc(s.person.photo)}" alt="" referrerpolicy="no-referrer">` : ""}${esc(s.name)}</span>
      ${s.kind === "two" ? `<span class="tag">2 people</span>` : s.scanned ? `<span class="tag">scan</span>` : ""}
      <button data-go="${esc(s.name)}">Go</button>
      <button class="go" data-follow="${esc(s.name)}">Follow</button>
      <button class="ghost" data-del="${esc(s.name)}" aria-label="Delete ${esc(s.name)}">✕</button></li>`).join("")
    : `<li class="empty">No shots yet. Aim the camera, name the shot, and save it.</li>`;
  // Only redraw when something changed, so a tap isn't lost to a redraw and a button that says
  // "Looking…" keeps saying it.
  if ($("#shots").dataset.html !== shotsHtml) { $("#shots").innerHTML = shotsHtml; $("#shots").dataset.html = shotsHtml; }
  showVideo(c);
  document.dispatchEvent(new CustomEvent("cc:state", { detail: { state, cam: c } }));
}

$("#camStrip").onclick = (e) => {
  const b = e.target.closest("[data-cam]"); if (!b) return;
  camId = b.dataset.cam; try { localStorage.setItem("cam", camId); } catch {}
  render(); loadTrackSize();
};

// ---------- picture ----------
// A still from the camera, asked for again as soon as one arrives. Two are on the way at a
// time, so the wait for the camera overlaps; a slow camera is never flooded. Up to ~15/s.

const PIC_IN_FLIGHT = 2, PIC_MIN_GAP = 66;
let picInFlight = 0, picFails = 0, picSeq = 0, picShown = 0, picLastAsk = 0;
let picTimes = [];
// Live video when the production Mac has ffmpeg (smooth, like the camera's own page);
// otherwise, or if the video stops, still pictures.
let videoFor = null, videoFailed = new Set();
const usingVideo = () => videoFor && videoFor === cam()?.id;
function showVideo(c) {
  if (!c?.video || videoFailed.has(c.id)) { if (videoFor) { videoFor = null; $("#pic").removeAttribute("src"); nextPicture(); } return; }
  if (videoFor === c.id) return;
  videoFor = c.id;
  $("#pic").src = `/api/cam/${c.id}/video${getKey() ? `?key=${encodeURIComponent(getKey())}` : ""}`;
  $("#fps").textContent = "Live video";
  $("#picNote").textContent = "";
}
$("#pic").addEventListener("error", () => {
  if (!videoFor) return;
  videoFailed.add(videoFor);
  videoFor = null;
  $("#fps").textContent = "";
  setTimeout(() => videoFailed.clear(), 30000); // try video again later
  nextPicture();
});

function nextPicture() {
  const c = cam();
  if (!c || usingVideo() || document.hidden || picInFlight >= PIC_IN_FLIGHT) return;
  const wait = picLastAsk + PIC_MIN_GAP - performance.now();
  if (wait > 0) { setTimeout(nextPicture, wait); return; }
  picLastAsk = performance.now();
  picInFlight++;
  const seq = ++picSeq, t0 = performance.now();
  const img = new Image();
  const done = () => { picInFlight--; setTimeout(nextPicture, 0); };
  img.onload = () => {
    if (seq > picShown && !usingVideo()) { picShown = seq; $("#pic").src = img.src; }
    picFails = 0; $("#picNote").textContent = "";
    picTimes.push(performance.now()); picTimes = picTimes.filter((t) => t > performance.now() - 2000);
    $("#fps").textContent = `${(picTimes.length / 2).toFixed(1)} pictures/s · ${Math.round(performance.now() - t0)} ms each`;
    done();
  };
  img.onerror = () => {
    if (++picFails > 3) $("#picNote").textContent = "No picture from the camera. Check its login in Setup → Cameras, or Setup → Status → Check camera.";
    setTimeout(done, picFails > 3 ? 1000 : 100);
  };
  img.src = `/api/cam/${c.id}/snapshot?t=${Date.now()}${getKey() ? `&key=${encodeURIComponent(getKey())}` : ""}`;
}
for (let i = 0; i < PIC_IN_FLIGHT; i++) setTimeout(nextPicture, i * 50);
setInterval(nextPicture, 500); // restarts after the tab was hidden or the camera came back
document.addEventListener("visibilitychange", nextPicture);

// ---------- tracking ----------

async function tracking(on) {
  const r = await camApi("tracking", { on });
  if (!r.ok) alert(`The camera didn't accept the tracking command.\n\n${JSON.stringify(r.tried, null, 1)}`);
  refresh();
}
$("#trackOn").onclick = () => tracking(true);

// Tracking shot size: the camera's own setting (Close / Waist / Full).
async function loadTrackSize() {
  const r = await camApi("track-settings").catch(() => null);
  for (const b of document.querySelectorAll("#trackSize button")) b.classList.toggle("on", r?.ok && b.dataset.size === r.settings.trackingZoomLevel);
  if (r?.ok) $("#tiltLock").checked = r.settings.tiltLock === "on";
}
$("#liveGuard").onchange = async (e) => {
  const on = e.target.checked;
  if (!on && !confirm("Turn off the Live warning? The camera will move even while it's on the program output.")) { e.target.checked = true; return; }
  const r = await camApi("live-guard", { on });
  if (!r?.ok) { e.target.checked = !on; alert(r?.error || "Couldn't change the Live warning."); }
  else { cam().liveGuard = r.liveGuard; }
};
$("#tiltLock").onchange = async (e) => {
  const r = await camApi("track-settings", { tiltLock: e.target.checked ? "on" : "off" });
  if (!r.ok) alert(`The camera didn't take Tilt Lock.\n\n${r.error}`);
  loadTrackSize();
};
for (const b of document.querySelectorAll("#trackSize button")) b.onclick = async () => {
  const r = await camApi("track-settings", { trackingZoomLevel: b.dataset.size });
  if (!r.ok) return alert(`The camera didn't take the new shot size.\n\n${r.error}`);
  loadTrackSize();
};
document.addEventListener("cc:state", (() => { let done = null; return (e) => { if (e.detail.cam && done !== e.detail.cam.id) { done = e.detail.cam.id; loadTrackSize(); } }; })());
$("#trackOff").onclick = () => tracking(false);

// ---------- joystick, zoom rocker, speed (after Churchfront Video's) ----------
// Drag anywhere in the circle: the knob jumps to your finger, and the camera moves faster the
// farther from the middle (gentle near the middle). Let go and it springs back and stops.
// The zoom rocker works the same way up and down. The speed dial scales both, and the arrow
// keys. The server stops the camera by itself if the page stops sending (0.6 s).

const speed = () => state.speed ?? 1;
const liveOk = (what) => {
  const c = cam();
  if (!c?.live || c.liveGuard === false) return { ok: true, allowLive: false };
  return confirm(`${c.name} is on Live. ${what} anyway? This will show on the program output.`) ? { ok: true, allowLive: true } : { ok: false };
};

// One manual control (joystick, rocker or keys) at a time: sends its vector now, again
// whenever the speed step changes, and every 200 ms while held.
function holder(path, zero) {
  let timer = null, vec = zero, last = "", allowLive = false;
  const send = () => api(`/api/cam/${cam().id}/${path}`, { ...vec, allowLive });
  return {
    get active() { return !!timer; },
    start(v, live) { allowLive = live; vec = v; last = JSON.stringify(v); send(); clearInterval(timer); timer = setInterval(send, 200); },
    set(v) { vec = v; const k = JSON.stringify(v); if (timer && k !== last) { last = k; send(); } },
    stop() { if (!timer) return; clearInterval(timer); timer = null; vec = zero; send(); },
  };
}
const driver = holder("drive", { pan: 0, tilt: 0 });
const zoomer = holder("zoom", { v: 0 });

// Churchfront's curve: dead in the middle, then speed rises with the square of the distance,
// in 12 steps so a drag doesn't flood the camera.
const shape = (v, k) => {
  const a = Math.abs(v) < 0.08 ? 0 : Math.max(-1, Math.min(1, v));
  return Math.sign(a) * Math.min(1, (Math.round(Math.abs(a) * 12) / 12 * k) ** 2);
};

const pad = $("#pad"), knob = $("#knob");
function padVec(e) {
  const r = pad.getBoundingClientRect(), rad = r.width / 2, limit = rad - knob.offsetWidth / 2;
  let dx = e.clientX - r.left - rad, dy = e.clientY - r.top - rad;
  const d = Math.hypot(dx, dy); if (d > limit) { dx *= limit / d; dy *= limit / d; }
  knob.style.transform = `translate(${dx}px, ${dy}px)`;
  return { pan: shape(dx / limit, speed()), tilt: shape(-dy / limit, speed()) };
}
const springBack = (el) => { el.classList.add("spring"); el.style.transform = ""; el.classList.remove("held"); setTimeout(() => el.classList.remove("spring"), 220); };

pad.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  const ok = liveOk("Move it"); if (!ok.ok) return;
  pad.setPointerCapture(e.pointerId);
  knob.classList.remove("spring"); knob.classList.add("held");
  if (cam()?.tracking) tracking(false);
  driver.start(padVec(e), ok.allowLive);
});
pad.addEventListener("pointermove", (e) => { if (driver.active) driver.set(padVec(e)); });
const padEnd = () => { if (!driver.active) return; driver.stop(); springBack(knob); };
pad.addEventListener("pointerup", padEnd);
pad.addEventListener("pointercancel", padEnd);

const rocker = $("#rocker"), cap = $("#rockerCap");
function rockVec(e) {
  const r = rocker.getBoundingClientRect(), half = r.height / 2 - cap.offsetHeight / 2 - 6;
  const y = Math.max(-half, Math.min(half, e.clientY - r.top - r.height / 2));
  cap.style.transform = `translateY(${y}px)`;
  const z = -y / half, q = Math.round(z * 7) / 7;
  return { v: Math.abs(q) < 0.05 ? 0 : Math.max(-1, Math.min(1, q * speed())) };
}
rocker.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  const ok = liveOk("Zoom"); if (!ok.ok) return;
  rocker.setPointerCapture(e.pointerId);
  cap.classList.remove("spring"); cap.classList.add("held");
  zoomer.start(rockVec(e), ok.allowLive);
});
rocker.addEventListener("pointermove", (e) => { if (zoomer.active) zoomer.set(rockVec(e)); });
const rockEnd = () => { if (!zoomer.active) return; zoomer.stop(); springBack(cap); };
rocker.addEventListener("pointerup", rockEnd);
rocker.addEventListener("pointercancel", rockEnd);

// Arrow keys move the camera (Churchfront: 0.6 of full speed); + and − zoom.
const held = new Set();
const KEYS = { ArrowLeft: [-0.6, 0], ArrowRight: [0.6, 0], ArrowDown: [0, -0.6], ArrowUp: [0, 0.6] };
let keysAllowLive = null;
function keyVec() {
  let x = 0, y = 0;
  for (const k of held) if (KEYS[k]) { x += KEYS[k][0]; y += KEYS[k][1]; }
  return { pan: shape(x, speed()), tilt: shape(y, speed()) };
}
document.addEventListener("keydown", (e) => {
  if (e.target.closest("input, select, textarea, dialog") || e.metaKey || e.ctrlKey || e.altKey) return;
  if (KEYS[e.key]) {
    e.preventDefault();
    if (held.has(e.key)) return;
    if (!driver.active) {
      const ok = liveOk("Move it"); if (!ok.ok) return;
      keysAllowLive = ok.allowLive;
      if (cam()?.tracking) tracking(false);
      held.add(e.key); driver.start(keyVec(), keysAllowLive);
    } else if (held.size) { held.add(e.key); driver.set(keyVec()); }
  } else if ((e.key === "+" || e.key === "=" || e.key === "-") && !e.repeat && !zoomer.active) {
    const ok = liveOk("Zoom"); if (!ok.ok) return;
    zoomer.start({ v: (e.key === "-" ? -0.6 : 0.6) * Math.min(1, speed()) }, ok.allowLive);
    zoomer.key = e.key;
  }
});
document.addEventListener("keyup", (e) => {
  if (held.delete(e.key)) { if (held.size) driver.set(keyVec()); else driver.stop(); }
  if (zoomer.key && (e.key === zoomer.key || e.key === "+" || e.key === "=" || e.key === "-")) { zoomer.key = null; zoomer.stop(); }
});
// A key or finger release that never arrives (switched windows) must not leave it moving.
window.addEventListener("blur", () => { held.clear(); padEnd(); rockEnd(); driver.stop(); zoomer.stop(); });

// Speed dial: 0.25× to 2×, saved on the server for every browser.
const dial = $("#speed");
const showSpeed = (v) => { $("#speedVal").textContent = `${v.toFixed(2).replace(/\.?0+$/, "")}×`; $("#speedReset").hidden = Math.abs(v - 1) < 0.01; };
dial.oninput = () => showSpeed(Number(dial.value));
dial.onchange = async () => { const r = await api("/api/speed", { speed: Number(dial.value) }); if (r.ok) state.speed = r.speed; };
$("#speedReset").onclick = async () => { dial.value = 1; showSpeed(1); const r = await api("/api/speed", { speed: 1 }); if (r.ok) state.speed = r.speed; };
document.addEventListener("cc:state", () => { if (document.activeElement !== dial) { dial.value = speed(); showSpeed(speed()); } });

$("#focus").onclick = () => camApi("focus", {});
$("#home").onclick = async () => { if (cam()?.tracking) await tracking(false); camApi("home", {}); };
$("#moveTrack").onclick = () => tracking(!cam()?.tracking);


// ---------- shots ----------

let lastGo = null;
async function shotClick(e) {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.go) { if (cam()?.tracking) await tracking(false); const r = await camApi("shot/recall", { name: b.dataset.go }); if (r.ok) lastGo = b.dataset.go; }
  const shot = b.dataset.follow && cam()?.shots.find((s) => s.name === b.dataset.follow);
  if (shot?.look && shot.position && cam()?.calibration) {
    // A person from Stage Scan: find them even if they've moved, then follow.
    const ok = liveOk("Look for them and move it"); if (!ok.ok) return;
    const label = b.textContent; b.disabled = true; b.textContent = "Looking…";
    const say = (t) => { $("#followState").hidden = false; $("#followState").textContent = t; };
    try {
      if (cam()?.tracking) await tracking(false);
      const r = await findAndFollow({ cam: cam(), shot, status: say, pick: (img, scored) => pickWho(img, scored, shot), allowLive: ok.allowLive });
      if (["here", "search", "picked"].includes(r.how)) {
        const f = await api(`/api/cam/${cam().id}/follow-here`, { name: shot.name, moved: r.how !== "here", allowLive: ok.allowLive });
        say(f.ok ? `Following ${shot.name}${r.how === "here" ? "" : " (found somewhere else on stage)"}.` : `Found ${shot.name}, but the camera didn't start tracking.`);
        if (f.ok) lastGo = shot.name;
        loadTrackSize();
      }
    } catch (err) { say(`Couldn't follow ${shot.name}: ${err.message}`); }
    finally { b.disabled = false; b.textContent = label; setTimeout(() => { $("#followState").hidden = true; }, 15000); refresh(); }
    return;
  }
  if (b.dataset.follow) {
    b.disabled = true; b.textContent = "Going…";
    const r = await camApi("shot/recall", { name: b.dataset.follow, follow: true });
    if (r.ok || r.settled) lastGo = b.dataset.follow;
    loadTrackSize(); // Follow sets Keep zoom and Tilt Lock
    if (!r.ok) alert(r.error ? `Went to the shot, but: ${r.error}` : `Went to the shot, but the camera didn't accept the tracking command.\n\n${JSON.stringify(r.tried, null, 1)}`);
  }
  if (b.dataset.del && confirm(`Delete the shot "${b.dataset.del}"?`)) await camApi("shot/delete", { name: b.dataset.del });
  refresh();
}
$("#shots").onclick = shotClick;

/** Asks the operator to tap the person (Follow wasn't sure who it is). */
function pickWho(img, scored, shot) {
  return new Promise((resolve) => {
    const d = $("#pickWho"), cv = $("#pickPic"), g = cv.getContext("2d");
    $("#pickTitle").textContent = `Which one is ${shot.name}?`;
    cv.width = Math.min(1280, img.width); cv.height = Math.round(cv.width * img.height / img.width);
    g.drawImage(img, 0, 0, cv.width, cv.height);
    const lw = Math.max(2, cv.width / 500);
    for (const [i, { q, score }] of scored.entries()) {
      const x = q.box.x * cv.width, y = q.box.y * cv.height, w = q.box.w * cv.width, h = q.box.h * cv.height;
      g.strokeStyle = i === 0 ? "#7ee2a8" : "#4ea1ff"; g.lineWidth = lw; g.strokeRect(x - lw * 2, y - lw * 2, w + lw * 4, h + lw * 4);
      g.fillStyle = "rgba(0,0,0,.7)"; g.fillRect(x + w / 2 - lw * 16, y - lw * 15, lw * 32, lw * 11);
      g.fillStyle = "#fff"; g.font = `bold ${Math.round(lw * 7)}px system-ui`; g.textAlign = "center"; g.textBaseline = "middle";
      g.fillText(`${Math.round(score * 100)}%`, x + w / 2, y - lw * 9.5);
    }
    const done = (v) => { d.close(); cv.onclick = null; $("#pickCancel").onclick = null; resolve(v); };
    cv.onclick = (e) => {
      const r = cv.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
      const hit = scored.find(({ q }) => x > q.box.x - 0.02 && x < q.box.x + q.box.w + 0.02 && y > q.box.y - 0.07 && y < q.box.y + q.box.h + 0.02);
      if (hit) done(hit.q);
    };
    $("#pickCancel").onclick = () => done(null);
    d.oncancel = () => done(null);
    d.showModal();
  });
}
$("#faces").onclick = shotClick;
$("#saveShot").onsubmit = async (e) => {
  e.preventDefault();
  const name = $("#shotName").value.trim(); if (!name) return;
  const r = await camApi("shot/save", { name });
  if (!r.ok) return alert(r.error);
  $("#shotName").value = "";
  refresh();
};

refresh();
setInterval(refresh, 1500);
