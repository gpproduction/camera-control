const $ = (s) => document.querySelector(s);
let state = { cameras: [], log: [] };
let camId = localStorage.getItem("cam") || null;
const cam = () => state.cameras.find((c) => c.id === camId) || state.cameras[0];

// Access key: needed when the server is open to other devices. It arrives once in the link
// (#key=…), then stays in this browser.
let key = null;
try { key = localStorage.getItem("key"); } catch {}
const fromLink = new URLSearchParams(location.hash.slice(1)).get("key");
if (fromLink) { key = fromLink; try { localStorage.setItem("key", key); } catch {} history.replaceState(null, "", location.pathname); }

async function api(path, body) {
  const headers = { "Content-Type": "application/json", ...(key ? { "X-Access-Key": key } : {}) };
  const r = await fetch(path, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) });
  if (r.status === 401) {
    const k = prompt("Enter the access key for Camera Control (shown on the production Mac when it starts).");
    if (k) { key = k.trim(); try { localStorage.setItem("key", key); } catch {} return api(path, body); }
  }
  return r.json();
}
// Moves on a camera that's on Live (ATEM program) are refused unless the operator agrees.
async function camApi(p, body) {
  const r = await api(`/api/cam/${cam().id}/${p}`, body);
  if (r?.live && body && !body.allowLive) {
    if (!confirm(`${r.error}\n\nMove it anyway? This will show on the program output.`)) return { ok: false, cancelled: true };
    return api(`/api/cam/${cam().id}/${p}`, { ...body, allowLive: true });
  }
  return r;
}

// ---------- state ----------

async function refresh() {
  try { state = await api("/api/state"); } catch { $("#conn").textContent = "Server offline"; $("#conn").className = "pill off"; return; }
  render();
}
function render() {
  const c = cam();
  const pick = $("#camPick");
  pick.innerHTML = state.cameras.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join("");
  if (!c) {
    $("#conn").textContent = "No camera"; $("#conn").className = "pill off";
    $("#picNote").textContent = "Add your camera in Setup.";
    return;
  }
  camId = c.id; pick.value = c.id;
  $("#atemPill").hidden = !state.atem;
  if (state.atem) { $("#atemPill").textContent = state.atem.online ? "ATEM" : "ATEM offline"; $("#atemPill").className = "pill " + (state.atem.online ? "on" : "off"); }
  $("#conn").textContent = c.online ? "Connected" : "Not connected";
  $("#conn").className = "pill " + (c.online ? "on" : "off");
  $(".frame").classList.toggle("tracking", c.tracking === true);
  $(".frame").classList.toggle("live", !!c.live);
  if (document.activeElement !== $("#liveGuard")) $("#liveGuard").checked = c.liveGuard !== false;
  $("#onair").textContent = c.live ? "LIVE" : c.preview ? "PREVIEW" : "";
  $("#onair").className = "onair " + (c.live ? "live" : c.preview ? "pv" : "");
  $("#trackState").textContent = c.tracking === true ? "Tracking is on (camera's own tracking)." : c.tracking === false ? "Tracking is off." : "Uses the camera's own auto tracking.";
  $("#shots").innerHTML = c.shots.length ? c.shots.map((s) => `
    <li><span title="${s.preset != null ? `Camera preset ${s.preset}` : "Saved position"}">${esc(s.name)}</span>
      ${s.kind === "two" ? `<span class="tag">2 people</span>` : s.scanned ? `<span class="tag">scan</span>` : ""}
      <button data-go="${esc(s.name)}">Go</button>
      <button class="go" data-follow="${esc(s.name)}">Follow</button>
      <button class="ghost" data-del="${esc(s.name)}" aria-label="Delete ${esc(s.name)}">✕</button></li>`).join("")
    : `<li class="empty">No shots yet. Aim the camera, name the shot, and save it.</li>`;
  $("#log").textContent = state.log.join("\n");
  showVideo(c);
  document.dispatchEvent(new CustomEvent("cc:state", { detail: { state, cam: c } }));
}
const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));

$("#camPick").onchange = (e) => { camId = e.target.value; try { localStorage.setItem("cam", camId); } catch {} render(); };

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
  $("#pic").src = `/api/cam/${c.id}/video${key ? `?key=${encodeURIComponent(key)}` : ""}`;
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
    if (++picFails > 3) $("#picNote").textContent = "No picture from the camera. Check its login in Setup, or Status → Check camera.";
    setTimeout(done, picFails > 3 ? 1000 : 100);
  };
  img.src = `/api/cam/${c.id}/snapshot?t=${Date.now()}${key ? `&key=${encodeURIComponent(key)}` : ""}`;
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

// ---------- joystick ----------

const pad = $("#pad"), knob = $("#knob");
let driving = null, driveVec = { pan: 0, tilt: 0 };
function setVec(e) {
  const r = pad.getBoundingClientRect();
  let x = (e.clientX - r.left - r.width / 2) / (r.width / 2), y = (e.clientY - r.top - r.height / 2) / (r.height / 2);
  const m = Math.hypot(x, y); if (m > 1) { x /= m; y /= m; }
  knob.style.transform = `translate(${x * 52}px, ${y * 52}px)`;
  // Gentle near the middle, full speed at the edge.
  const curve = (v) => Math.sign(v) * Math.max(0, (Math.abs(v) - 0.08) / 0.92) ** 2;
  driveVec = { pan: curve(x), tilt: curve(-y) };
}
let allowLiveDrive = false;
pad.addEventListener("pointerdown", async (e) => {
  pad.setPointerCapture(e.pointerId);
  setVec(e);
  allowLiveDrive = false;
  if (cam()?.live && cam().liveGuard !== false) {
    if (!confirm(`${cam().name} is on Live. Move it anyway? This will show on the program output.`)) { knob.style.transform = ""; return; }
    allowLiveDrive = true;
  }
  if (cam()?.tracking) tracking(false);
  const send = () => api(`/api/cam/${cam().id}/drive`, { ...driveVec, allowLive: allowLiveDrive });
  send();
  driving = setInterval(send, 200);
});
pad.addEventListener("pointermove", (e) => { if (driving) setVec(e); });
const release = () => { if (!driving) return; clearInterval(driving); driving = null; knob.style.transform = ""; camApi("stop", {}); };
pad.addEventListener("pointerup", release);
pad.addEventListener("pointercancel", release);
window.addEventListener("blur", release);

for (const b of document.querySelectorAll("[data-zoom]")) {
  let t = null;
  const v = Number(b.dataset.zoom) * 0.6;
  const start = (e) => {
    e.preventDefault();
    const guarded = cam()?.live && cam().liveGuard !== false;
    const allowLive = guarded ? confirm(`${cam().name} is on Live. Zoom anyway? This will show on the program output.`) : false;
    if (guarded && !allowLive) return;
    const send = () => api(`/api/cam/${cam().id}/zoom`, { v, allowLive });
    send(); t = setInterval(send, 200);
  };
  const end = () => { if (t) { clearInterval(t); t = null; camApi("zoom", { v: 0 }); } };
  b.addEventListener("pointerdown", start);
  b.addEventListener("pointerup", end);
  b.addEventListener("pointerleave", end);
  b.addEventListener("pointercancel", end);
}
$("#focus").onclick = () => camApi("focus", {});
$("#home").onclick = async () => { if (cam()?.tracking) await tracking(false); camApi("home", {}); };

// ---------- shots ----------

$("#shots").onclick = async (e) => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.go) { if (cam()?.tracking) await tracking(false); await camApi("shot/recall", { name: b.dataset.go }); }
  if (b.dataset.follow) {
    b.disabled = true; b.textContent = "Going…";
    const r = await camApi("shot/recall", { name: b.dataset.follow, follow: true });
    if (!r.ok) alert(r.error ? `Went to the shot, but: ${r.error}` : `Went to the shot, but the camera didn't accept the tracking command.\n\n${JSON.stringify(r.tried, null, 1)}`);
  }
  if (b.dataset.del && confirm(`Delete the shot "${b.dataset.del}"?`)) await camApi("shot/delete", { name: b.dataset.del });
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

// ---------- status ----------

for (const b of document.querySelectorAll("[data-tally]")) b.onclick = async () => {
  const r = await camApi("tally-test", { color: b.dataset.tally, ms: 5000 });
  $("#log").textContent = r.ok ? `Tally ${b.dataset.tally} for 5 seconds. NDI tally: ${r.state}${r.source ? `, camera source ${r.source}` : ", camera not found on NDI yet"}.` : r.error;
};
$("#check").onclick = async () => { $("#log").textContent = "Checking…"; $("#log").textContent = JSON.stringify(await camApi("check"), null, 2); };

// ---------- setup ----------

function camRow(c = {}) {
  const d = document.createElement("div");
  d.className = "camRow";
  d.dataset.id = c.id || "";
  d.innerHTML = `
    <input name="name" placeholder="Name" value="${esc(c.name || "")}">
    <input name="host" placeholder="Camera address, e.g. 192.168.1.190" value="${esc(c.host || "")}">
    <input name="viscaPort" placeholder="VISCA port" value="${esc(c.viscaPort || 5678)}">
    <input name="user" placeholder="Login" value="${esc(c.user || "")}" autocomplete="off">
    <input name="password" type="password" placeholder="${c.hasPassword ? "Password (saved)" : "Password"}" autocomplete="new-password">
    <input name="atemInput" placeholder="ATEM input, e.g. 1" inputmode="numeric" value="${esc(c.atemInput ?? "")}">
    <label class="check"><input name="tally" type="checkbox" ${c.tally !== false ? "checked" : ""}> Tally light</label>
    <button type="button" class="ghost" data-remove>Remove</button>`;
  d.querySelector("[data-remove]").onclick = () => d.remove();
  return d;
}
$("#setupBtn").onclick = async () => {
  const s = await api("/api/setup");
  const rows = $("#camRows"); rows.innerHTML = "";
  (s.cameras.length ? s.cameras : [{}]).forEach((c) => rows.append(camRow(c)));
  $("#atemHost").value = s.atemHost || "";
  $("#setup").showModal();
};
$("#addCam").onclick = () => $("#camRows").append(camRow());
$("#setup").addEventListener("close", async () => {
  if ($("#setup").returnValue !== "save") return;
  const cameras = [...document.querySelectorAll(".camRow")].map((d) => {
    const v = (n) => d.querySelector(`[name=${n}]`).value.trim();
    return { id: d.dataset.id || undefined, name: v("name"), host: v("host"), viscaPort: v("viscaPort"), user: v("user"), password: v("password"),
             atemInput: v("atemInput"), tally: d.querySelector("[name=tally]").checked };
  });
  await api("/api/setup", { cameras, atemHost: $("#atemHost").value.trim() });
  refresh();
});

// For stagescan.js.
window.cc = { api, camApi, cam, refresh, tracking, get key() { return key; }, get state() { return state; } };

refresh();
setInterval(refresh, 1500);
