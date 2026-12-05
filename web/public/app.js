import { api, camCaller, esc, getKey, $ } from "./client.js";
import { findAndFollow, followKeeping, closeUp } from "./finder.js";
import { SHOT_SIZES } from "./shotmath.js";
import { topBar, showStatus } from "./shell.js";

topBar("operate");

let state = { cameras: [], log: [] };
let camId = new URLSearchParams(location.search).get("cam") || (() => { try { return localStorage.getItem("cam"); } catch { return null; } })();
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
  if (c.request) takeRequest(c);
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
  // One button: Track to start, Stop tracking to stop.
  $("#trackOn").classList.toggle("active", on);
  if (!closing) {
    $("#trackOn span").textContent = on ? "Stop tracking" : "Track";
    $("#trackOn small").textContent = on ? (c.following ? `Following ${c.following.split(" ")[0]}` : "Camera's own tracking is on") : c.closeMode ? "Close: shoulders up" : "Camera's own tracking";
  }
  $(".frame").classList.toggle("live", !!c.live);
  if (document.activeElement !== $("#liveGuard")) $("#liveGuard").checked = c.liveGuard !== false;
  $("#onair").textContent = c.live ? "LIVE" : c.preview ? "NEXT" : "";
  $("#onair").className = "onair " + (c.live ? "live" : c.preview ? "pv" : "");
  if (!closing && Date.now() > trackSaidUntil) $("#trackState").textContent = "";
  // People (Stage Scan, with their Planning Center photo or a silhouette) as tiles: tap to go
  // there, Follow under it. Two-person shots the same, with both. Places as picture tiles:
  // tap to go there. A blinking green light marks who's being followed.
  const isPerson = (s) => !!(s.person || s.look || (s.scanned && s.kind !== "two"));
  const people = c.shots.filter((s) => isPerson(s) || s.kind === "two");
  const places = c.shots.filter((s) => !isPerson(s) && s.kind !== "two" && s.kind !== "move");
  const following = c.tracking ? c.following : null;
  const avatar = (s) => s?.person?.photo ? `<img src="${esc(s.person.photo)}" alt="" referrerpolicy="no-referrer">` : SILHOUETTE;
  const faces = people.map((s) => {
    const pair = s.kind === "two" ? (s.members ?? []).map((m) => c.shots.find((x) => x.name === m)) : null;
    return `
    <div class="face ${s.name === lastGo ? "on" : ""} ${s.name === following ? "tracked" : ""}">
      <button class="facebtn" data-go="${esc(s.name)}" title="Go to ${esc(s.name)}${s.person?.position ? ` (${esc(s.person.position)})` : ""}">
        <span class="av ${pair ? "pair" : ""}">${pair ? pair.map(avatar).join("") : avatar(s)}</span>
        ${s.name === following ? '<i class="lamp tracklamp" title="Being followed"></i>' : ""}
        <span class="nm">${esc(pair ? s.name : s.name.split(" ")[0])}</span>
      </button>
      <button class="link" data-follow="${esc(s.name)}">${s.name === following ? "Following" : "Follow"}</button>
      <button class="del" data-del="${esc(s.name)}" aria-label="Delete ${esc(s.name)}" title="Delete">×</button>
    </div>`; }).join("");
  if ($("#faces").dataset.html !== faces) { $("#faces").innerHTML = faces; $("#faces").dataset.html = faces; }
  $("#faces").hidden = !people.length;
  const k = getKey();
  const placesHtml = places.map((s) => `
    <div class="place ${s.name === lastGo ? "on" : ""}">
      <button class="placebtn" data-go="${esc(s.name)}" title="Go to ${esc(s.name)}">
        ${s.thumb ? `<img src="/api/cam/${esc(c.id)}/thumb?name=${encodeURIComponent(s.name)}&t=${s.thumb}${k ? `&key=${encodeURIComponent(k)}` : ""}" alt="">` : ""}
        <span>${esc(s.name)}</span>
      </button>
      <button class="del" data-del="${esc(s.name)}" aria-label="Delete ${esc(s.name)}" title="Delete">×</button>
    </div>`).join("") || (people.length ? "" : `<p class="muted nomargin">No shots yet. Aim the camera, name the shot, and save it, or run a Stage Scan.</p>`);
  // Only redraw when something changed, so a tap isn't lost to a redraw and a button that says
  // "Looking…" keeps saying it.
  if ($("#places").dataset.html !== placesHtml) { $("#places").innerHTML = placesHtml; $("#places").dataset.html = placesHtml; }
  renderMoves(c);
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

const SILHOUETTE = `<svg class="sil" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="24" r="12" fill="currentColor"/><path d="M10 60c2-13 11-20 22-20s20 7 22 20z" fill="currentColor"/></svg>`;
let closing = false, trackSaidUntil = 0;
async function tracking(on) {
  const r = await camApi("tracking", { on });
  if (!r.ok) alert(`The camera didn't accept the tracking command.\n\n${JSON.stringify(r.tried, null, 1)}`);
  refresh();
}
$("#trackOn").onclick = () => (cam()?.tracking ? tracking(false) : cam()?.closeMode ? runClose() : tracking(true));

/** Close: our own shoulders-up framing, then follow (the camera's Close leaves too much headroom). */
async function runClose(remoteAllowLive) {
  const c = cam(); if (!c || closing) return;
  const ok = remoteAllowLive === undefined ? liveOk("Frame and move it") : { ok: true, allowLive: !!remoteAllowLive };
  if (!ok.ok) return;
  closing = true;
  const say = (t) => { $("#trackState").textContent = t; trackSaidUntil = Date.now() + 12000; };
  $("#trackOn span").textContent = "Framing…"; $("#trackOn").disabled = true;
  try {
    const r = await closeUp({ cam: c, name: c.following, allowLive: ok.allowLive, status: say });
    say(r.ok ? `Close shot${r.tiltLock ? ", with Tilt Lock to keep the headroom" : ""}. Following.` : "Framed, but the camera didn't start tracking.");
  } catch (e) { say(e.message); }
  finally { closing = false; $("#trackOn").disabled = false; refresh(); loadTrackSize(); }
}

// Tracking shot size: the camera's own setting (Close / Waist / Full).
async function loadTrackSize() {
  const r = await camApi("track-settings").catch(() => null);
  const closeMode = cam()?.closeMode;
  for (const b of document.querySelectorAll("#trackSize button")) b.classList.toggle("on", closeMode ? b.dataset.size === "closeup" : r?.ok && b.dataset.size === r.settings.trackingZoomLevel);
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
  // Close is ours (shoulders up, proper headroom); the others are the camera's own sizes.
  const close = b.dataset.size === "closeup";
  await camApi("close-mode", { on: close });
  if (cam()) cam().closeMode = close;
  if (close) { loadTrackSize(); if (cam()?.tracking) runClose(); return; }
  const r = await camApi("track-settings", { trackingZoomLevel: b.dataset.size });
  if (!r.ok) return alert(`The camera didn't take the new shot size.\n\n${r.error}`);
  loadTrackSize();
};
document.addEventListener("cc:state", (() => { let done = null; return (e) => { if (e.detail.cam && done !== e.detail.cam.id) { done = e.detail.cam.id; loadTrackSize(); } }; })());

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


// ---------- the bar between the picture and the controls ----------
// Drag it up or down to give more room to one or the other; remembered in this browser.
// Double-click (or Home on the keyboard) puts it back. Arrow keys nudge it.
{
  const bar = $("#split"), main = document.querySelector("main.operate"), frame = document.querySelector(".operate .frame");
  const min = 140, max = () => Math.max(min, window.innerHeight - 68 - 120);
  const set = (h) => {
    if (h == null) { main.style.removeProperty("--monH"); try { localStorage.removeItem("monH"); } catch {} return; }
    h = Math.round(Math.max(min, Math.min(max(), h)));
    main.style.setProperty("--monH", `${h}px`);
    try { localStorage.setItem("monH", String(h)); } catch {}
  };
  try { const h = Number(localStorage.getItem("monH")); if (h) set(h); } catch {}
  let start = null;
  bar.addEventListener("pointerdown", (e) => {
    e.preventDefault(); bar.setPointerCapture(e.pointerId);
    start = { y: e.clientY, h: frame.getBoundingClientRect().height };
    bar.classList.add("dragging"); document.body.classList.add("resizing");
  });
  bar.addEventListener("pointermove", (e) => { if (start) set(start.h + (e.clientY - start.y)); });
  const end = () => { start = null; bar.classList.remove("dragging"); document.body.classList.remove("resizing"); };
  bar.addEventListener("pointerup", end); bar.addEventListener("pointercancel", end);
  bar.addEventListener("dblclick", () => set(null));
  bar.addEventListener("keydown", (e) => {
    const h = frame.getBoundingClientRect().height;
    if (e.key === "ArrowUp") { e.preventDefault(); e.stopPropagation(); set(h - 30); }
    else if (e.key === "ArrowDown") { e.preventDefault(); e.stopPropagation(); set(h + 30); }
    else if (e.key === "Home") { e.preventDefault(); set(null); }
  });
}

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
    try { await followPerson(shot, ok.allowLive); }
    finally { b.disabled = false; b.textContent = label; }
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
$("#places").onclick = shotClick;

/** Follow a person from Stage Scan: find them (even if they moved), frame, follow. */
let busyFollowing = false;
async function followPerson(shot, allowLive) {
  if (busyFollowing) return { ok: false, message: "Already looking for someone." };
  busyFollowing = true;
  const say = (t) => { $("#followState").hidden = false; $("#followState").textContent = t; };
  let message = "";
  try {
    if (cam()?.tracking) await tracking(false);
    const r = await findAndFollow({ cam: cam(), shot, status: say, pick: (img, scored) => pickWho(img, scored, shot), allowLive });
    if (["here", "search", "picked"].includes(r.how)) {
      const f = await followKeeping({ cam: cam(), name: shot.name, sz: SHOT_SIZES[shot.size] ?? SHOT_SIZES.waist, moved: r.how !== "here", allowLive, status: say });
      message = f.ok ? `Following ${shot.name}${r.how === "here" ? "" : " (found somewhere else on stage)"}${f.tiltLock ? ", with Tilt Lock to keep the headroom" : ""}.` : `Found ${shot.name}, but the camera didn't start tracking.`;
      say(message);
      if (f.ok) lastGo = shot.name;
      loadTrackSize();
      return { ok: f.ok, message };
    }
    return { ok: false, message: $("#followState").textContent };
  } catch (err) { message = `Couldn't follow ${shot.name}: ${err.message}`; say(message); return { ok: false, message }; }
  finally { busyFollowing = false; setTimeout(() => { $("#followState").hidden = true; }, 15000); refresh(); }
}

// Requests from Companion (or anything without a browser) that need person detection: this
// page takes them, if it's the first to see them.
let takingRequest = false;
async function takeRequest(c) {
  const req = c.request;
  if (!req || takingRequest || busyFollowing || closing) return;
  takingRequest = true;
  try {
    const claim = await api(`/api/cam/${c.id}/request/claim`, { id: req.id });
    if (!claim.ok) return;
    let r = { ok: false, message: "" };
    if (req.kind === "follow") {
      const shot = c.shots.find((s) => s.name === req.name);
      if (shot?.look && shot.position && c.calibration) r = await followPerson(shot, req.allowLive);
      else { const g = await api(`/api/cam/${c.id}/shot/recall`, { name: req.name, follow: true, allowLive: req.allowLive }); r = { ok: !!g.ok, message: g.ok ? `Following ${req.name}.` : g.error }; }
    } else if (req.kind === "close") { await runClose(req.allowLive); r = { ok: true, message: $("#trackState").textContent }; }
    await api(`/api/cam/${c.id}/request/done`, { id: req.id, ok: r.ok, message: `From Companion: ${r.message || (r.ok ? "done" : "didn't work")}` });
  } finally { takingRequest = false; }
}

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

// ---------- Moving shots ----------
// Position 1 → position 2 over a set time. ▶ runs 1 → 2, ◀ runs 2 → 1 (each goes to its start
// first), ■ stops. The slider sets how long it takes, and can change it while it runs.
// The slider is logarithmic: 2 s to 10 min, with fine control at the short end.
const toSeconds = (x) => Math.round(2 * 300 ** (x / 100));
const toSlider = (sec) => Math.round(100 * Math.log(Math.max(2, sec) / 2) / Math.log(300));
const timeLabel = (sec) => sec < 60 ? `${sec} s` : `${Math.floor(sec / 60)} min${sec % 60 ? ` ${sec % 60} s` : ""}`;

function renderMoves(c) {
  const box = $("#moves");
  // Don't redraw under a slider being dragged.
  if (box.contains(document.activeElement) && document.activeElement.type === "range") return;
  const moves = c.shots.filter((s) => s.kind === "move");
  const m = c.moving;
  const html = moves.map((s) => {
    const run = m?.name === s.name ? m : null;
    return `
    <div class="mv ${s.name === lastGo ? "on" : ""} ${run ? "running" : ""}" data-mv="${esc(s.name)}">
      <div class="mvhead"><span title="${esc(s.name)}">${esc(s.name)}</span>${run ? `<small class="muted">${run.stage === "cue" ? "going to start…" : `${Math.round(run.progress * 100)}%`}</small>` : ""}</div>
      <div class="mvbtns">
        <button class="pillbtn" data-act="cue" title="Go to position 1 (to set up the shot before it's live)">Cue 1</button>
        ${run ? `<button class="halt" data-act="stop" title="Stop where it is">■ Stop</button>`
          : `<button class="run" data-act="run" title="Move from position 1 to position 2">▶ 1 → 2</button><button class="pillbtn" data-act="back" title="Move from position 2 back to position 1">◀ 2 → 1</button>`}
      </div>
      ${run ? `<div class="bar"><i style="width:${Math.round(run.progress * 100)}%"></i></div>` : ""}
      <label class="mvtime">Takes <input type="range" min="0" max="100" step="1" value="${toSlider(s.seconds)}" data-act="time" aria-label="How long ${esc(s.name)} takes"> <b>${timeLabel(s.seconds)}</b></label>
      <div class="mvedit"><button class="link" data-act="set1" title="Make where the camera is now position 1">Set 1 here</button><button class="link" data-act="set2" title="Make where the camera is now position 2">Set 2 here</button></div>
      <button class="del" data-act="del" aria-label="Delete ${esc(s.name)}" title="Delete">×</button>
    </div>`; }).join("");
  if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }
  box.hidden = !moves.length;
}

$("#moves").addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-act]"); if (!b) return;
  const name = b.closest("[data-mv]").dataset.mv, act = b.dataset.act;
  if (act === "run" || act === "back") {
    const r = await camApi("move/run", { name, reverse: act === "back" });
    if (r.ok) lastGo = name; else if (!r.cancelled) alert(r.error);
  } else if (act === "stop") await camApi("move/stop", {});
  else if (act === "cue") { if (cam()?.tracking) await tracking(false); const r = await camApi("shot/recall", { name }); if (r.ok) lastGo = name; }
  else if (act === "set1" || act === "set2") {
    if (!confirm(`Make where the camera is now position ${act === "set1" ? 1 : 2} of "${name}"?`)) return;
    const r = await camApi("move/save", { name, [act === "set1" ? "from" : "to"]: "here" });
    if (!r.ok) alert(r.error);
  } else if (act === "del" && confirm(`Delete the moving shot "${name}"?`)) await camApi("shot/delete", { name });
  refresh();
});
// The time slider: the label follows the drag, the new time is saved when it settles.
let timeSave = null;
$("#moves").addEventListener("input", (e) => {
  if (e.target.dataset.act !== "time") return;
  const sec = toSeconds(Number(e.target.value)), name = e.target.closest("[data-mv]").dataset.mv;
  e.target.nextElementSibling.textContent = timeLabel(sec);
  clearTimeout(timeSave);
  timeSave = setTimeout(() => camApi("move/speed", { name, seconds: sec }), 250);
});
$("#moves").addEventListener("change", (e) => { if (e.target.dataset.act === "time") { e.target.blur(); setTimeout(refresh, 400); } });

// New moving shot: capture position 1 and 2 from where the camera is, pick a time, name it.
const newMove = { from: null, to: null, seconds: 20 };
$("#mvTime").value = toSlider(newMove.seconds); $("#mvTimeLabel").textContent = timeLabel(newMove.seconds);
$("#mvTime").oninput = () => { newMove.seconds = toSeconds(Number($("#mvTime").value)); $("#mvTimeLabel").textContent = timeLabel(newMove.seconds); };
for (const [btn, key, n] of [["#mvSet1", "from", 1], ["#mvSet2", "to", 2]]) {
  $(btn).onclick = async () => {
    const r = await camApi("position");
    if (!r?.position) return alert("The camera didn't say where it is.");
    newMove[key] = r.position;
    $(btn).textContent = `Position ${n} set ✓`; $(btn).classList.add("set");
  };
}
$("#mvSave").onsubmit = async (e) => {
  e.preventDefault();
  const name = $("#mvName").value.trim();
  if (!name) return alert("Name the moving shot.");
  if (!newMove.from || !newMove.to) return alert("Set position 1 and position 2 first.");
  const r = await camApi("move/save", { name, from: newMove.from, to: newMove.to, seconds: newMove.seconds });
  if (!r.ok) return alert(r.error);
  newMove.from = newMove.to = null;
  $("#mvName").value = "";
  for (const [btn, n] of [["#mvSet1", 1], ["#mvSet2", 2]]) { $(btn).textContent = `Set position ${n}`; $(btn).classList.remove("set"); }
  $("#newMove").open = false;
  refresh();
};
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
