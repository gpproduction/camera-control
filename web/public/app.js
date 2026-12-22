import { api, camCaller, esc, getKey, shortName, fullName, $ } from "./client.js";
import { findAndFollow, followKeeping, closeUp, personNearMiddle, looks, detector, findPeople, frameOn, grab } from "./finder.js";
import { SHOT_SIZES } from "./shotmath.js";
import * as M from "./shotmath.js";
import { topBar, showStatus } from "./shell.js";
import { itemNote } from "./flow.js";
import { startGamepad } from "./gamepad.js";
import { mountJoySetup } from "./joysetup.js";

// Safety marks over the picture, on or off per browser (Dec 6).
{
  const on = () => { try { return localStorage.getItem("safeMarks") === "1"; } catch { return false; } };
  const show = () => { const v = on(); $("#safeMarks").toggleAttribute("hidden", !v); $("#safeToggle").setAttribute("aria-pressed", String(v)); };
  $("#safeToggle")?.addEventListener("click", () => { try { localStorage.setItem("safeMarks", on() ? "0" : "1"); } catch {} show(); });
  show();
}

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
      <span class="dot ${x.online ? "on" : "bad"}"></span>${esc(x.name)}${x.live ? " <b>PROGRAM</b>" : x.preview ? " <b>PREVIEW</b>" : ""}${x.tracking ? ' <i class="lamp"></i>' : ""}</button>`).join("");
  if ($("#camStrip").dataset.html !== strip) { $("#camStrip").innerHTML = strip; $("#camStrip").dataset.html = strip; }
  $("#camStrip").hidden = state.cameras.length < 2;
  $("#camCaption").textContent = c.name + (c.online ? "" : " · not answering");
  $("#camTitle").textContent = c.name; $("#ctlCam").textContent = c.name;
  const plan = state.service?.plan;
  for (const b of document.querySelectorAll("#framing button")) b.classList.toggle("on", b.dataset.h === (c.framing ?? "center"));
  for (const b of document.querySelectorAll("#sensitivity button")) b.classList.toggle("on", b.dataset.s === c.sensitivity);
  for (const b of document.querySelectorAll("#goSpeed button")) b.classList.toggle("on", b.dataset.gs === (c.goSpeed ?? "fast"));
  // Operator mode can hide each of the extra camera controls (Setup → Operator mode).
  const op = state.operator;
  for (const k of ["nudge", "goSpeed", "manualFocus", "brightness", "framing", "sensitivity", "hold", "joystick", "saveShots"]) document.body.classList.toggle(`deny-${k}`, !!op?.on && op.allow?.[k] === false);
  renderTimer();
  $(".frame").classList.toggle("tracking", c.tracking === true);
  // Flashing light while tracking is on (the camera's own, or Mac Vision tracking).
  const on = c.tracking === true;
  $("#trackBadge").hidden = !on;
  // One button: Track to start, Stop tracking to stop. The engine (Mac or camera) is per camera.
  const HOLD_WORDS = { starting: "Starting…", holding: "Holding still (inside the zone)", following: "Following", settling: "Settling", lost: "Lost sight of them; holding still", "no pictures": "No pictures to look at" };
  $("#trackOn").classList.toggle("active", on);
  if (!closing) {
    $("#trackOn span").textContent = on ? "Stop tracking" : "Track";
    $("#trackOn small").textContent = c.holdState ? `Mac: ${HOLD_WORDS[c.holdState] ?? c.holdState}${c.following ? ` · ${shortName(state, c.following, c.shots.find((x) => x.name === c.following)?.person?.id)}` : ""}`
      : on ? (c.following ? `Following ${shortName(state, c.following, c.shots.find((x) => x.name === c.following)?.person?.id)}` : "")
      : c.trackerKind === "mac" && c.vision && c.vision !== "ready" && c.vision !== "not started" ? `Mac Vision: ${c.vision}`
      : c.closeMode ? "Close: shoulders up" : "";
  }
  renderZone(c);
  $(".frame").classList.toggle("live", !!c.live);
  if (document.activeElement !== $("#liveGuard")) $("#liveGuard").checked = c.liveGuard !== false;
  $("#onair").textContent = c.live ? "PROGRAM" : c.preview ? "PREVIEW" : "";
  $("#onair").className = "onair " + (c.live ? "live" : c.preview ? "pv" : "");
  if (!closing && Date.now() > trackSaidUntil) $("#trackState").textContent = "";
  // People (Stage Scan, with their Planning Center photo or a silhouette) as tiles: tap to go
  // there, Follow under it. Two-person shots the same, with both. Places as picture tiles:
  // tap to go there. A blinking green light marks who's being followed.
  const isPerson = (s) => !!(s.person || s.look || (s.scanned && s.kind !== "two"));
  // This week's people (Planning Center): only their shots show; last week's stay saved, hidden.
  const wk = state.week, weekIds = wk?.at && !wk.error ? new Set(wk.people.map((p) => p.personId)) : null;
  const thisWeek = (s) => !weekIds || !s.person?.id || weekIds.has(String(s.person.id));
  const shotOf = (id) => c.shots.find((s) => String(s.person?.id ?? "") === id);
  const people = c.shots.filter((s) => (isPerson(s) || s.kind === "two") && s.kind !== "move")
    .filter((s) => s.kind === "two" ? (s.members ?? []).every((m) => { const x = c.shots.find((y) => y.name === m); return !x || thisWeek(x); }) : thisWeek(s));
  // Where we are in the service (Backstage): who leads the item on now, and the one up next.
  const sv = state.service?.state === "connected" ? state.service : null;
  const ids = (it) => new Set((it?.leaders ?? []).map((l) => l.personId).filter(Boolean));
  const nowIds = ids(sv?.now), nextIds = ids(sv?.next);
  const names = (it) => new Set((it?.leaders ?? []).map((l) => l.name.toLowerCase()));
  const nowNames = names(sv?.now), nextNames = names(sv?.next);
  const cue = (s) => {
    const id = String(s.person?.id ?? ""), nm = s.name.toLowerCase();
    if ((id && nowIds.has(id)) || nowNames.has(nm)) return "now";
    if ((id && nextIds.has(id)) || nextNames.has(nm)) return "next";
    return "";
  };
  const places = c.shots.filter((s) => !isPerson(s) && s.kind !== "two");
  const following = c.tracking ? c.following : null;
  const avatar = (s) => s?.person?.photo ? `<img src="${esc(s.person.photo)}" alt="" referrerpolicy="no-referrer">` : SILHOUETTE;
  const faces = people.map((s) => {
    const pair = s.kind === "two" ? (s.members ?? []).map((m) => c.shots.find((x) => x.name === m)) : null;
    return `
    <div class="face ${s.name === lastGo ? "on" : ""} ${s.name === following ? "tracked" : ""} ${cue(s) ? `cue-${cue(s)}` : ""}">
      <button class="facebtn" data-go="${esc(s.name)}" title="Go to ${esc(s.name)}${s.person?.position ? ` (${esc(s.person.position)})` : ""}${s.standIn ? `. Using the ${esc(s.standIn)} spot until they've been followed there once.` : ""}">
        <span class="av ${pair ? "pair" : ""}">${pair ? pair.map(avatar).join("") : avatar(s)}</span>
        ${s.name === following ? '<i class="lamp tracklamp" title="Being followed"></i>' : ""}
        ${cue(s) === "now" ? '<b class="cuetag now">ON NOW</b>' : cue(s) === "next" ? '<b class="cuetag next">UP NEXT</b>' : ""}
        ${s.standIn ? `<b class="spottag" title="Using the ${esc(s.standIn)} spot">${esc(s.standIn)}</b>` : ""}
        <span class="nm">${esc(pair ? pair.map((x) => x ? shortName(state, x.name, x.person?.id) : "").filter(Boolean).join(" + ") || s.name : shortName(state, s.name, s.person?.id))}</span>
      </button>
      <button class="pill ${s.name === following ? "on" : ""}" data-follow="${esc(s.name)}">${s.name === following ? "Following" : "Follow"}</button>
      <button class="del" data-del="${esc(s.name)}" aria-label="Delete ${esc(s.name)}" title="Delete">×</button>
    </div>`; }).join("") +
    // Scheduled this week but no shot yet: flagged, with a spot to use until they're scanned.
    (wk?.people ?? []).filter((p) => !shotOf(p.personId)).map((p) => `
    <div class="face missing ${cue({ person: { id: p.personId }, name: p.name }) ? `cue-${cue({ person: { id: p.personId }, name: p.name })}` : ""}">
      <button class="facebtn" data-missing="${esc(p.personId)}" title="${esc(p.name)} (${esc([...p.positions, ...p.leads].join(", "))}) has no shot yet. Tap to use a spot until they're scanned.">
        <span class="av">${p.photo ? `<img src="${esc(p.photo)}" alt="" referrerpolicy="no-referrer">` : SILHOUETTE}</span>
        <b class="flag" aria-label="No shot yet">!</b>
        ${cue({ person: { id: p.personId }, name: p.name }) === "now" ? '<b class="cuetag now">ON NOW</b>' : cue({ person: { id: p.personId }, name: p.name }) === "next" ? '<b class="cuetag next">UP NEXT</b>' : ""}
        <span class="nm">${esc(shortName(state, p.name, p.personId))}</span>
      </button>
      <button class="pill" data-missing="${esc(p.personId)}" title="Find them on stage, or give them a spot">Find</button>
    </div>`).join("");
  if ($("#faces").dataset.html !== faces) { $("#faces").innerHTML = faces; $("#faces").dataset.html = faces; }
  $("#faces").hidden = !faces.trim();
  $("#weekHead").hidden = !faces.trim();
  const missing = (wk?.people ?? []).filter((p) => !shotOf(p.personId)).length;
  $("#weekCount").textContent = wk?.people?.length ? `${wk.people.length} ${wk.people.length === 1 ? "person" : "people"}${missing ? ` · ${missing} need${missing === 1 ? "s" : ""} a shot` : ""}` : "";
  const k = getKey();
  const placesHtml = places.map((s, i) => `
    <div class="place ${s.name === lastGo ? "on" : ""}" draggable="true" data-name="${esc(s.name)}">
      <b class="shotnum" aria-hidden="true">${i + 1}</b>
      ${s.kind === "move" ? moveTile(c, s, i, k) : `<button class="placebtn" data-go="${esc(s.name)}" title="Go to ${esc(s.name)} (shot ${i + 1}). Drag to reorder.">
        ${s.thumb ? `<img src="/api/cam/${esc(c.id)}/thumb?name=${encodeURIComponent(s.name)}&t=${s.thumb}${k ? `&key=${encodeURIComponent(k)}` : ""}" alt="">` : ""}
        <span>${esc(s.name)}</span>
      </button>`}
      <button class="del" data-del="${esc(s.name)}" aria-label="Delete ${esc(s.name)}" title="Delete">×</button>
    </div>`).join("") || (people.length ? "" : `<p class="muted nomargin">No shots yet. Aim the camera, name the shot, and save it, or run a Stage Scan.</p>`);
  // Only redraw when something changed, so a tap isn't lost to a redraw and a button that says
  // "Looking…" keeps saying it.
  if ($("#places").dataset.html !== placesHtml) { $("#places").innerHTML = placesHtml; $("#places").dataset.html = placesHtml; }
  showVideo(c);
  document.dispatchEvent(new CustomEvent("cc:state", { detail: { state, cam: c } }));
}

// This week and Shots fold away (Dec 20, user): the arrow on each heading, kept per browser.
const secOpen = (k) => { try { return localStorage.getItem(`sec-${k}`) !== "0"; } catch { return true; } };
function applySecs() {
  for (const b of document.querySelectorAll(".secbtn")) {
    const k = b.dataset.sec, open = secOpen(k);
    b.setAttribute("aria-expanded", String(open));
    b.closest(".divider").classList.toggle("closed", !open);
    for (const sel of k === "week" ? ["#faces"] : ["#places", "#followState"]) $(sel)?.classList.toggle("folded", !open);
  }
}
for (const b of document.querySelectorAll(".secbtn")) b.onclick = () => { try { localStorage.setItem(`sec-${b.dataset.sec}`, secOpen(b.dataset.sec) ? "0" : "1"); } catch {} applySecs(); };
applySecs();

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
// Mac Vision tracking (Dec 20): the server runs it (Apple's detection on the Mac + the movable
// teal deadzone). This switch picks the engine per camera; Track starts whichever is chosen.
$("#holdLines").onchange = async (e) => {
  const r = await camApi("tracker", { kind: e.target.checked ? "mac" : "camera" });
  if (!r.ok) { e.target.checked = !e.target.checked; if (r.error) sayCtl(r.error); }
  refresh();
};
function syncHoldSwitch(c) {
  if (document.activeElement !== $("#holdLines")) $("#holdLines").checked = c.trackerKind === "mac";
}
const holdAllowed = () => !document.body.classList.contains("deny-hold");
$("#trackOn").onclick = () => (cam()?.tracking ? tracking(false) : cam()?.closeMode ? runClose() : tracking(true));

// The deadzone, drawn teal over the picture: drag the middle to slide it, an edge to widen it.
let zoneDrag = null;
function renderZone(c) {
  syncHoldSwitch(c);
  const el = $("#deadzone");
  const show = c.trackerKind === "mac" && holdAllowed();
  el.hidden = !show;
  if (!show) return;
  el.className = `deadzone${c.holdState ? ` is-${c.holdState.replace(/\s+/g, "-")}` : ""}`;
  if (zoneDrag) return; // mid-drag: the fingers own it
  const z = c.holdZone ?? { center: 0.5, width: 0.35 };
  el.style.left = `${(z.center - z.width / 2) * 100}%`;
  el.style.width = `${z.width * 100}%`;
}
{
  const el = $("#deadzone"), wrap = () => el.parentElement.getBoundingClientRect();
  el.addEventListener("pointerdown", (e) => {
    const r = el.getBoundingClientRect(), x = e.clientX;
    const edge = r.width > 70 ? 18 : r.width / 4;
    const mode = x < r.left + edge ? "left" : x > r.right - edge ? "right" : "move";
    const z = cam()?.holdZone ?? { center: 0.5, width: 0.35 };
    zoneDrag = { mode, z: { ...z }, x0: x };
    el.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  el.addEventListener("pointermove", (e) => {
    if (!zoneDrag) return;
    const w = wrap(), dx = (e.clientX - zoneDrag.x0) / w.width;
    let { center, width } = zoneDrag.z;
    if (zoneDrag.mode === "move") center += dx;
    else if (zoneDrag.mode === "left") { const left = zoneDrag.z.center - zoneDrag.z.width / 2 + dx, right = zoneDrag.z.center + zoneDrag.z.width / 2; width = right - left; center = (left + right) / 2; }
    else { const left = zoneDrag.z.center - zoneDrag.z.width / 2; const right = zoneDrag.z.center + zoneDrag.z.width / 2 + dx; width = right - left; center = (left + right) / 2; }
    width = Math.max(0.12, Math.min(0.8, width));
    center = Math.max(0.02 + width / 2, Math.min(0.98 - width / 2, center));
    zoneDrag.now = { center, width };
    el.style.left = `${(center - width / 2) * 100}%`;
    el.style.width = `${width * 100}%`;
  });
  const done = async (e) => {
    if (!zoneDrag) return;
    const sent = zoneDrag.now;
    zoneDrag = null;
    try { el.releasePointerCapture(e.pointerId); } catch {}
    if (sent) { const r = await camApi("hold-zone", sent); if (!r.ok && r.error) sayCtl(r.error); }
    refresh();
  };
  el.addEventListener("pointerup", done);
  el.addEventListener("pointercancel", done);
}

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
  const z = -y / half, q = Math.round(z * 20) / 20; // fine steps: the first fifth creeps (server POST zoom), then the camera's 8 speeds
  return { v: Math.abs(z) < 0.06 ? 0 : Math.max(-1, Math.min(1, q * Math.min(1, speed()))) };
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

// USB joystick (gamepad.js): the same driver and zoomer as the pad, with the same Lock-when-live
// question once per move. Only one control at a time: the pad or keys win while they're held.
let joyOwns = false, joyZoomOwns = false, joyRefused = false;
const joyAllowed = () => !document.body.classList.contains("deny-joystick") && !document.querySelector("dialog[open]");
const joy = startGamepad({
  maps: () => state.joysticks,
  blocked: () => !joyAllowed() || !cam(),
  connected(p) { $("#joyChip").hidden = !p; $("#joyChip").title = p ? `${p.id.replace(/\s*\(.*$/, "")}: stick pans and tilts, twist zooms. Click to see or set its buttons.` : ""; },
  move(v) {
    if (!v) { joyRefused = false; if (joyOwns) { driver.stop(); joyOwns = false; } return; }
    if (joyRefused || (driver.active && !joyOwns)) return;
    if (!joyOwns) {
      const ok = liveOk("Move it"); if (!ok.ok) { joyRefused = true; return; }
      if (cam()?.tracking) tracking(false);
      joyOwns = true; driver.start(v, ok.allowLive);
    } else driver.set({ pan: Math.round(v.pan * 48) / 48, tilt: Math.round(v.tilt * 48) / 48 });
  },
  zoom(v) {
    if (v == null) { if (joyZoomOwns) { zoomer.stop(); joyZoomOwns = false; } return; }
    if (zoomer.active && !joyZoomOwns) return;
    const q = Math.sign(v) * Math.max(1, Math.round(Math.abs(v) * 40)) / 40; // fine steps: a gentle twist creeps (server POST zoom), more uses the camera's 8 speeds
    if (!joyZoomOwns) { const ok = liveOk("Zoom"); if (!ok.ok) return; joyZoomOwns = true; zoomer.start({ v: q }, ok.allowLive); }
    else zoomer.set({ v: q });
  },
  press(act) {
    if (act === "track") $("#trackOn").click();
    else if (act === "stop") { if (cam()?.tracking) tracking(false); camApi("stop"); }
    else if (act === "safe") $("#safeToggle").click();
    else if (act.startsWith("nudge")) {
      const dir = act.slice(5).toLowerCase();
      if (document.body.classList.contains("deny-nudge")) return sayCtl("Nudge is off in operator mode.");
      const ok = liveOk(dir === "in" || dir === "out" ? "Zoom" : "Move it"); if (!ok.ok) return;
      camApi("nudge", { dir, allowLive: ok.allowLive }).then((r) => { if (!r.ok) sayCtl(r.error); });
    }
    else if (act.startsWith("shot")) document.querySelectorAll("#places .placebtn")[Number(act.slice(4)) - 1]?.click();
  },
});
// Setup: the same diagram as Setup → Joystick (joysetup.js); read-only on a locked browser.
let joyUi = null;
$("#joyChip").onclick = () => {
  joyUi?.stop();
  joyUi = mountJoySetup($("#joyBody"), { maps: () => state.joysticks, readOnly: !!state.operator?.on,
    save: async (id, map) => { const r = await api("/api/joysticks", { id, map }); if (r.ok) state.joysticks = r.joysticks; else sayCtl(r.error); } });
  $("#joyDlg").showModal();
};
$("#joyDlg").addEventListener("close", () => { joyUi?.stop(); joyUi = null; });
$("#joyClose").onclick = () => $("#joyDlg").close();

// Shots: drag a thumbnail onto another to reorder them (the numbers are the joystick's Shot 1, 2, …).
let dragName = null;
$("#places").addEventListener("dragstart", (e) => {
  const t = e.target.closest?.(".place[data-name]"); if (!t) return;
  if (document.body.classList.contains("deny-saveShots")) { e.preventDefault(); return; }
  dragName = t.dataset.name; t.classList.add("dragging");
  e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", dragName);
});
$("#places").addEventListener("dragover", (e) => {
  const t = e.target.closest?.(".place[data-name]"); if (!t || !dragName) return;
  e.preventDefault();
  for (const el of document.querySelectorAll("#places .place.dropbefore, #places .place.dropafter")) el.classList.remove("dropbefore", "dropafter");
  if (t.dataset.name !== dragName) { const r = t.getBoundingClientRect(); t.classList.add(e.clientX < r.left + r.width / 2 ? "dropbefore" : "dropafter"); }
});
$("#places").addEventListener("dragend", () => {
  dragName = null;
  for (const el of document.querySelectorAll("#places .place")) el.classList.remove("dragging", "dropbefore", "dropafter");
});
$("#places").addEventListener("drop", async (e) => {
  e.preventDefault();
  const t = e.target.closest?.(".place[data-name]"), from = dragName;
  const after = t?.classList.contains("dropafter");
  for (const el of document.querySelectorAll("#places .place")) el.classList.remove("dragging", "dropbefore", "dropafter");
  dragName = null;
  if (!t || !from || t.dataset.name === from) return;
  const names = [...document.querySelectorAll("#places .place[data-name]")].map((el) => el.dataset.name).filter((n) => n !== from);
  names.splice(names.indexOf(t.dataset.name) + (after ? 1 : 0), 0, from);
  const r = await camApi("shot/order", { names });
  if (!r.ok) return sayCtl(r.error || "Couldn't reorder the shots.");
  refresh();
});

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
// Moving shot tile: tap → go to the start; tap at the start → the slow move; tap while moving → stop.
const SPEEDS = { 1: "Slowest", 2: "Slower", 3: "Slow" };
function moveTile(c, s, i, k) {
  const m = c.moving?.name === s.name ? c.moving.phase : null;
  const sub = m === "moving" ? "Moving… tap to stop" : m === "cueing" ? "Going to the start…" : `${SPEEDS[s.speed] ?? "Slowest"} · about ${s.seconds ?? "?"} s`;
  return `<button class="placebtn movebtn${m ? ` is-${m}` : ""}" data-move="${esc(s.name)}" title="Moving shot ${i + 1}: tap to go to its start, tap again to make the slow move. Drag to reorder.">
        ${s.thumb ? `<img src="/api/cam/${esc(c.id)}/thumb?name=${encodeURIComponent(s.name)}&t=${s.thumb}${k ? `&key=${encodeURIComponent(k)}` : ""}" alt="">` : ""}
        <span><em class="mvicon" aria-hidden="true">→</em>${esc(s.name)}<small>${esc(sub)}</small></span>
      </button>`;
}
async function shotClick(e) {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.move) {
    const r = await camApi("move/go", { name: b.dataset.move });
    if (r.ok) { lastGo = b.dataset.move; sayCtl(r.did === "cue" ? `At the start of "${b.dataset.move}". Tap it again to move.` : r.did === "run" ? `Moving: about ${r.seconds} s. Tap it again to stop.` : "Stopped."); }
    else if (!r.cancelled && r.error) sayCtl(r.error);
    refresh();
    return;
  }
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
    const was = cam()?.shots.find((s) => s.name === b.dataset.follow);
    if (r.ok && was && !was.look && cam()?.calibration) setTimeout(() => learnLook(was), 2500);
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
function pickWho(img, scored, shot, { title = null, hint = null } = {}) {
  return new Promise((resolve) => {
    const d = $("#pickWho"), cv = $("#pickPic"), g = cv.getContext("2d");
    $("#pickTitle").textContent = title ?? `Which one is ${shot.name}?`;
    $("#pickHint").textContent = hint ?? "Tap the person to follow. The numbers show how alike each one looks to the scan.";
    cv.width = Math.min(1280, img.width); cv.height = Math.round(cv.width * img.height / img.width);
    g.drawImage(img, 0, 0, cv.width, cv.height);
    const lw = Math.max(2, cv.width / 500);
    for (const [i, { q, score }] of scored.entries()) {
      const x = q.box.x * cv.width, y = q.box.y * cv.height, w = q.box.w * cv.width, h = q.box.h * cv.height;
      g.strokeStyle = i === 0 && score != null ? "#7ee2a8" : "#4ea1ff"; g.lineWidth = lw; g.strokeRect(x - lw * 2, y - lw * 2, w + lw * 4, h + lw * 4);
      g.fillStyle = "rgba(0,0,0,.7)"; g.fillRect(x + w / 2 - lw * 16, y - lw * 15, lw * 32, lw * 11);
      g.fillStyle = "#fff"; g.font = `bold ${Math.round(lw * 7)}px system-ui`; g.textAlign = "center"; g.textBaseline = "middle";
      g.fillText(score == null ? String(i + 1) : `${Math.round(score * 100)}%`, x + w / 2, y - lw * 9.5);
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
$("#faces").onclick = async (e) => {
  const m = e.target.closest("[data-missing]");
  if (!m) return shotClick(e);
  const p = state.week?.people.find((x) => x.personId === m.dataset.missing);
  if (p) useSpot(p);
};

/** Someone with no shot yet (a speaking pastor who isn't at soundcheck): use a place shot as
 *  their spot until they're followed there once, when their look is learnt. */
function useSpot(p) {
  const c = cam(); if (!c) return;
  const places = c.shots.filter((s) => !s.person && !s.look && !s.scanned && s.kind !== "two" && s.kind !== "move" && (s.position || s.preset != null));
  const d = $("#spotDlg");
  $("#spotTitle").textContent = `${fullName(state, p.name, p.personId)} has no shot yet`;
  $("#spotList").innerHTML = places.length
    ? places.map((s) => `<button class="pillbtn" data-spot="${esc(s.name)}">${esc(s.name)}</button>`).join("")
    : `<p class="muted nomargin">No place shots saved yet.</p>`;
  const make = async (spot) => {
    const r = await camApi("shot/standin", { personId: p.personId, name: p.name, photo: p.photo, positions: [...p.positions, ...p.leads].join(", "), spot });
    d.close();
    if (!r.ok) alert(r.error);
    refresh();
  };
  $("#spotList").onclick = (e) => { const b = e.target.closest("[data-spot]"); if (b) make(b.dataset.spot); };
  $("#spotHere").onclick = () => make("here");
  $("#spotFind").onclick = () => { d.close(); findOnStage(p); };
  $("#spotCancel").onclick = () => d.close();
  d.showModal();
}

/** Find someone on stage (as the phone page's Find does): the stage view, everyone the camera
 *  sees, tap them, and their shot is framed close up and saved with their photo and look. */
async function findOnStage(p) {
  const c = cam();
  const why = !c ? "no camera" : !c.online ? "it isn't connected" : !c.calibration ? "it isn't calibrated yet (Stage Scan → Calibrate camera, once)" : null;
  if (why) return alert(`${c?.name ?? "The camera"} can't look for ${p.name} now: ${why}.`);
  const ok = liveOk("Look over the stage for them"); if (!ok.ok) return;
  const say = (t) => { $("#followState").hidden = !t; $("#followState").textContent = t; };
  const who = shortName(state, p.name, p.personId);
  try {
    if (c.tracking) await tracking(false);
    await detector(say);
    // The stage view: a shot called Stage, Wide or Full Stage; else all the way out.
    const stage = c.shots.find((s) => ["stage", "wide", "full stage"].includes(s.name.toLowerCase()) && (s.position || s.preset != null));
    say(`Looking over the stage for ${who}…`);
    if (stage) await api(`/api/cam/${c.id}/shot/recall`, { name: stage.name, allowLive: ok.allowLive });
    else { const at0 = (await camApi("position")).position; await api(`/api/cam/${c.id}/goto`, { pan: at0.pan, tilt: at0.tilt, zoom: c.calibration.zoomMin ?? 0, wait: true, allowLive: ok.allowLive }); }
    await new Promise((r) => setTimeout(r, stage?.position ? 3000 : 3500)); // move, then focus and exposure
    const at = (await camApi("position")).position ?? view0;
    const img = await grab(c.id, { full: true });
    const people = (await findPeople(img)).sort((a, b) => a.eye.x - b.eye.x);
    if (!people.length) { say(`No one found on the stage view. Check the lights, or use Where the camera points now.`); return; }
    say(`Tap ${who}`);
    const q = await pickWho(img, people.map((q) => ({ q, score: null })), { name: p.name }, { title: `Which one is ${who}?`, hint: "Tap them. The camera frames them close up and saves their shot." });
    if (!q) { say(""); return; }
    say(`Framing ${who}…`);
    const sz = SHOT_SIZES.waist, aspect = img.height / img.width, view = M.viewOf(c.calibration, at);
    const f = await frameOn({ camId: c.id, cal: c.calibration, eye: q.eye, scale: q.scale, view, sz, aspect, allowLive: ok.allowLive });
    const position = f.ok ? f.position : M.positionOf(c.calibration, M.shot({ eye: q.eye, scale: q.scale, from: view, eyeLine: sz.eyeLine, wantScale: sz.scale, aspect, limits: M.fovLimits(c.calibration) }));
    const look = f.ok ? looks(f.last.img, f.last.q) : looks(img, q);
    const old = c.shots.find((s) => String(s.person?.id ?? "") === p.personId);
    if (old && old.name !== p.name) await camApi("shot/delete", { name: old.name });
    const r = await camApi("shot/put", { name: p.name, position, scanned: true, replace: true, size: "waist", look, here: true,
      person: { id: p.personId, photo: p.photo, position: [...p.positions, ...p.leads].join(", ") } });
    say(r.ok ? `${who}'s shot is saved${f.ok ? "" : " (from the wide view only: check it)"}.` : `Couldn't save: ${r.error}`);
    if (r.ok) lastGo = p.name;
  } catch (e) { say(`Find stopped: ${e.message}`); }
  finally { setTimeout(() => say(""), 12000); refresh(); }
}

/** After following someone at their stand-in spot: remember what they look like, so next time
 *  Follow can find them even if they've moved. */
async function learnLook(shot) {
  try {
    await detector();
    const { img, q } = await personNearMiddle(cam().id, { near: { x: 0.5, y: 0.4 } });
    const look = q && looks(img, q);
    if (look) { await camApi("shot/look", { name: shot.name, look }); refresh(); }
  } catch {}
}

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


// ---------- the extra camera controls (each can be hidden in operator mode) ----------

// Nudge: one small step (about 2.5% of the picture), or a touch of zoom.
for (const b of document.querySelectorAll("[data-nudge]")) b.onclick = async () => {
  const dir = b.dataset.nudge, zoomOnly = dir === "in" || dir === "out";
  const ok = liveOk(zoomOnly ? "Zoom" : "Move it"); if (!ok.ok) return;
  if (!zoomOnly && cam()?.tracking) await tracking(false);
  const r = await camApi("nudge", { dir, allowLive: ok.allowLive });
  if (!r.ok && r.error) sayCtl(r.error);
};
const sayCtl = (t) => { $("#trackState").textContent = t; trackSaidUntil = Date.now() + 6000; };

// Tracking framing: where the camera keeps the person across the picture.
for (const b of document.querySelectorAll("#framing button")) b.onclick = async () => {
  const r = await camApi("track-settings", { horizontalComposition: b.dataset.h });
  if (!r.ok) return sayCtl(r.error || "The camera didn't take the framing.");
  if (cam()) cam().framing = b.dataset.h;
  render();
};

// Tracking sensitivity (Dec 6): how far the person moves before the camera follows.
for (const b of document.querySelectorAll("#sensitivity button")) b.onclick = async () => {
  const r = await camApi("track-settings", { trackingSensitivity: b.dataset.s });
  if (!r.ok) return sayCtl(r.error || "The camera didn't take the sensitivity.");
  if (cam()) cam().sensitivity = b.dataset.s;
  render();
};

// Go speed: how fast the camera travels to a shot.
for (const b of document.querySelectorAll("#goSpeed button")) b.onclick = async () => {
  const r = await camApi("go-speed", { speed: b.dataset.gs });
  if (!r.ok) return sayCtl(r.error || "Couldn't change the go speed.");
  if (cam()) cam().goSpeed = r.goSpeed;
  render();
};

// Focus: Auto or Manual; Near and Far nudge it by hand in Manual.
function showFocus(mode) {
  for (const b of document.querySelectorAll("#focusMode button")) b.classList.toggle("on", b.dataset.fm === mode);
  $("#focusNear").disabled = $("#focusFar").disabled = mode !== "manual";
}
async function loadFocus() { const r = await camApi("focus-mode").catch(() => null); if (r?.ok) showFocus(r.mode); }
for (const b of document.querySelectorAll("#focusMode button")) b.onclick = async () => {
  const r = await camApi("focus-mode", { mode: b.dataset.fm });
  if (!r.ok) return sayCtl(r.error || "The camera didn't change focus mode.");
  showFocus(r.mode);
};
$("#focusNear").onclick = () => camApi("focus-move", { dir: "near" }).then((r) => { if (!r.ok && r.error) sayCtl(r.error); });
$("#focusFar").onclick = () => camApi("focus-move", { dir: "far" }).then((r) => { if (!r.ok && r.error) sayCtl(r.error); });

// Brightness: the camera's exposure compensation (auto exposure stays on), and backlight.
function showExposure(r) {
  if (!r?.ok) return;
  $("#expVal").textContent = r.value == null ? "—" : r.value > 0 ? `+${r.value}` : String(r.value);
  $("#expVal").classList.toggle("none", r.value == null);
  if (document.activeElement !== $("#backlight")) $("#backlight").checked = !!r.backlight;
}
async function loadExposure() { showExposure(await camApi("exposure").catch(() => null)); }
async function exposure(body, what) {
  const ok = liveOk(what); if (!ok.ok) { loadExposure(); return; }
  const r = await camApi("exposure", { ...body, allowLive: ok.allowLive });
  if (!r.ok) sayCtl(r.error || "The camera didn't take that.");
  showExposure(r);
}
$("#expDown").onclick = () => exposure({ step: -1 }, "Make it darker");
$("#expUp").onclick = () => exposure({ step: 1 }, "Make it brighter");
$("#backlight").onchange = (e) => exposure({ backlight: e.target.checked }, `Turn backlight ${e.target.checked ? "on" : "off"}`);

// Load the camera's focus and brightness when the camera changes, and now and then after.
document.addEventListener("cc:state", (() => { let done = null, at = 0; return (e) => {
  const id = e.detail.cam?.id; if (!id) return;
  if (done !== id || Date.now() - at > 15000) { done = id; at = Date.now(); loadFocus(); loadExposure(); }
}; })());

// Move speed − / +: quarter steps between 0.25× and 2×.
async function stepSpeed(dir) {
  const now = speed(), next = Math.max(0.25, Math.min(2, (dir > 0 ? Math.floor(now * 4 + 1e-6) + 1 : Math.ceil(now * 4 - 1e-6) - 1) / 4));
  dial.value = next; showSpeed(next);
  const r = await api("/api/speed", { speed: next }); if (r.ok) state.speed = r.speed;
}
// (The − / + speed buttons were removed Dec 10: the slider does the same job.)

// ---------- service flow (optional, per browser) and the item timer (Backstage) ----------

const mmss = (sec) => { const a = Math.abs(Math.round(sec)); return `${Math.floor(a / 60)}:${String(a % 60).padStart(2, "0")}`; };
function renderTimer() {
  const sv = state.service?.state === "connected" ? state.service : null, t = sv?.timing;
  $("#timerCard").hidden = !sv?.now;
  if (!sv?.now) return;
  const who = (it) => (it?.leaders ?? []).map((l) => (l.prefix ? `${l.prefix} ${l.short}` : l.short)).join(", ");
  $("#tNow").textContent = `On now · ${sv.now.title}`;
  // As Backstage: the time the item has been going counts up, and turns yellow past its length.
  const elapsed = t?.since ? Math.max(0, (Date.now() - t.since) / 1000) : null;
  $("#tLeft").textContent = elapsed != null ? mmss(elapsed) : "–";
  $("#tLeft").classList.toggle("over", !!(t?.length && elapsed != null && elapsed > t.length));
  $("#tOver").textContent = t?.length ? `of ${mmss(t.length)}` : "";
  const note = itemNote(sv.now);
  $("#tNoteRow").hidden = !note; $("#tNote").textContent = note;
  $("#tNext").textContent = sv.next ? `Next · ${sv.next.title}${who(sv.next) ? ` · ${who(sv.next)}` : ""}` : "";
  $("#tNextLen").textContent = sv.next?.length ? mmss(sv.next.length) : "";
}
setInterval(renderTimer, 1000);




// ---------- Moving shot builder (Dec 16) ----------
const mv = { from: null, to: null, speed: 1 };
const posText = (p) => p ? `pan ${p.pan}, tilt ${p.tilt}, zoom ${p.zoom}` : "Not set";
function moveEstimate() {
  if (!mv.from || !mv.to) return "";
  const rate = { 1: 22, 2: 29, 3: 37 }[mv.speed];
  const t = Math.max(Math.max(Math.abs(mv.to.pan - mv.from.pan), Math.abs(mv.to.tilt - mv.from.tilt)) / rate, Math.abs(mv.to.zoom - mv.from.zoom) / 675);
  return `About ${Math.max(1, Math.round(t))} s at this speed.`;
}
function moveRender() {
  $("#mvFromText").textContent = posText(mv.from);
  $("#mvToText").textContent = posText(mv.to);
  $("#mvFrom").textContent = mv.from ? "Set again" : "Use where it is now";
  $("#mvTo").textContent = mv.to ? "Set again" : "Use where it is now";
  for (const x of $("#mvSpeed").children) x.classList.toggle("on", Number(x.dataset.v) === mv.speed);
  $("#mvEst").textContent = moveEstimate();
  $("#mvSave").disabled = !(mv.from && mv.to && $("#mvName").value.trim());
}
$("#moveNew").onclick = () => { Object.assign(mv, { from: null, to: null, speed: 1 }); $("#mvName").value = ""; $("#mvMsg").textContent = ""; moveRender(); $("#moveDlg").showModal(); };
for (const which of ["From", "To"]) $(`#mv${which}`).onclick = async () => {
  const r = await camApi("position");
  if (!r?.position) { $("#mvMsg").textContent = "Couldn't read where the camera is."; return; }
  mv[which === "From" ? "from" : "to"] = r.position; moveRender();
};
$("#mvSpeed").onclick = (e) => { if (e.target.dataset.v) { mv.speed = Number(e.target.dataset.v); moveRender(); } };
$("#mvName").oninput = moveRender;
$("#mvCancel").onclick = () => $("#moveDlg").close();
$("#mvSave").onclick = async () => {
  const r = await camApi("move/save", { name: $("#mvName").value.trim(), from: mv.from, to: mv.to, speed: mv.speed });
  if (!r.ok) { $("#mvMsg").textContent = r.error; return; }
  $("#moveDlg").close(); refresh();
};
