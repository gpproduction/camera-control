// Soundcheck: Stage Scan on a phone, for setting up this week's people's shots before the
// camera operators arrive. Lists who's on stage this week (Planning Center), who still needs a
// shot, and lets you scan the stage once and tap each person in the picture: their shot is
// framed from a close look (as Stage Scan does) and saved with their name, photo and look.
// Someone who isn't at soundcheck (a speaking pastor) can be given a spot (e.g. Podium).

import * as M from "./shotmath.js";
import * as F from "./finder.js";
import { checkBoot } from "./shell.js";
import { api, camCaller, esc, getKey, shortName, fullName, $ } from "./client.js";

let state = { cameras: [] };
const camId = new URLSearchParams(location.search).get("cam");
const cam = () => state.cameras.find((c) => c.id === camId) || state.cameras[0];
const camApi = camCaller(cam);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let scan = null;          // { img, people, view, at, aspect } from the last stage scan
let finding = null;       // the person being placed
let busy = false;
const SIL = `<svg class="sil" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="24" r="12" fill="currentColor"/><path d="M10 60c2-13 11-20 22-20s20 7 22 20z" fill="currentColor"/></svg>`;

const say = (t, warn = false) => { $("#msg").hidden = !t; $("#msg").textContent = t || ""; $("#msg").classList.toggle("warn", warn); };

async function refresh() {
  try { state = await api("/api/state"); } catch { say("Camera Control isn't answering.", true); return; }
  checkBoot(state);
  render();
}

function blocked(c = cam()) {
  if (!c) return "no camera is set up";
  if (!c.online) return "it isn't connected";
  if (c.live) return "it's on Live";
  if (!c.calibration) return "it isn't calibrated yet (Stage Scan → Calibrate camera, once)";
  return null;
}

function render() {
  const c = cam(), wk = state.week;
  if (state.operator?.on && !(state.operator.allow.scan && state.operator.allow.phone)) { document.body.innerHTML = `<p class="phonemsg warn">This page is off in operator mode.</p>`; return; }
  $("#plan").textContent = wk?.plan ? wk.plan.dates : "";
  $("#camPill").textContent = c ? `${c.name}${c.live ? " · PROGRAM" : c.online ? "" : " · offline"}` : "No camera";
  $("#camPill").className = "pill " + (c?.live ? "live" : "");
  $("#scanAll").disabled = busy || !!blocked();
  $("#scanAll").textContent = busy ? "Working…" : scan ? "Scan again" : "Scan the stage";
  if (!wk) { $("#need").innerHTML = `<li class="muted">Connect Planning Center in Setup to see this week's people.</li>`; return; }
  if (wk.error) say(`Planning Center: ${wk.error}`, true);
  const shotOf = (p) => c?.shots.find((s) => String(s.person?.id ?? "") === p.personId);
  const av = (p) => p.photo ? `<img class="av" src="${esc(p.photo)}" alt="" referrerpolicy="no-referrer">` : `<span class="av none">${SIL}</span>`;
  const role = (p) => esc([...p.positions, ...p.leads].join(", "));
  const need = wk.people.filter((p) => !shotOf(p) || shotOf(p).standIn);
  const ready = wk.people.filter((p) => shotOf(p) && !shotOf(p).standIn);
  const needHtml = need.map((p) => { const s = shotOf(p); return `
    <li class="${finding?.personId === p.personId ? "on" : ""}">${av(p)}<div class="pwho"><b>${esc(fullName(state, p.name, p.personId))}</b><small>${role(p)}${s?.standIn ? ` · using the ${esc(s.standIn)} spot` : ""}</small></div>
      <button class="primary" data-find="${esc(p.personId)}">${finding?.personId === p.personId ? "Tap them ↑" : "Find"}</button>
      <button class="pillbtn" data-spot="${esc(p.personId)}" title="Not here: use a spot">Spot</button></li>`; }).join("") || `<li class="muted">Everyone has a shot.</li>`;
  const readyHtml = ready.map((p) => { const s = shotOf(p); return `
    <li>${av(p)}<div class="pwho"><b>${esc(fullName(state, p.name, p.personId))}</b><small>${role(p)}</small></div>
      <button class="pillbtn" data-go="${esc(s.name)}">Go</button>
      <button class="pillbtn" data-find="${esc(p.personId)}" title="Find them again and replace the shot">Redo</button></li>`; }).join("") || `<li class="muted">No shots yet.</li>`;
  const set = (el, h) => { if (el.dataset.html !== h) { el.innerHTML = h; el.dataset.html = h; } };
  set($("#need"), needHtml); set($("#ready"), readyHtml);
  $("#needCount").textContent = need.length; $("#readyCount").textContent = ready.length;
}

// ---------- the camera's picture ----------
async function picture() {
  const c = cam();
  if (c) {
    const k = getKey(), img = new Image();
    img.onload = () => { $("#pic").src = img.src; };
    img.src = `/api/cam/${encodeURIComponent(c.id)}/frame?after=1${k ? `&key=${encodeURIComponent(k)}` : ""}&t=${Date.now()}`;
    $("#picTag").textContent = c.live ? "PROGRAM" : c.tracking ? "TRACKING" : "";
  }
  setTimeout(picture, document.hidden ? 3000 : 1000);
}

// ---------- scan ----------
const stageShot = (c = cam()) => c?.shots.find((s) => ["stage", "wide", "full stage"].includes(s.name.toLowerCase()) && (s.position || s.preset != null));
/** To the stage view (a preset-only shot is recalled the way any shot is). */
async function toStage(st, c) {
  if (st?.position) return camApi("goto", { ...st.position, wait: true });
  if (st) { await camApi("shot/recall", { name: st.name }); return sleep(3000); }
  const at0 = (await camApi("position")).position;
  return camApi("goto", { pan: at0.pan, tilt: at0.tilt, zoom: c.calibration.zoomMin, wait: true });
}

async function scanStage() {
  const c = cam(), why = blocked(c);
  if (why) return say(`${c?.name ?? "The camera"} can't scan now: ${why}.`, true);
  busy = true; render();
  try {
    if (c.tracking) await camApi("tracking", { on: false });
    say("Getting person detection ready…");
    const det = F.detector((t) => say(t));
    const st = stageShot(c);
    say(st ? "Going to the stage view…" : "No Stage shot yet: zooming all the way out.");
    await toStage(st, c);
    await sleep(900);
    const at = (await camApi("position")).position;
    const img = await F.grab(c.id, { full: true });
    await det;
    say("Looking for people (this takes a few seconds on a phone)…");
    const people = (await F.findPeople(img)).sort((a, b) => a.eye.x - b.eye.x);
    scan = { img, people, view: M.viewOf(c.calibration, at), at, aspect: img.height / img.width, time: Date.now() };
    drawScan();
    say(people.length ? `Found ${people.length}. Tap Find next to a name, then tap that person in the picture.` : "No one found. Make sure people are on stage with the lights up, then scan again.", !people.length);
  } catch (e) { say(`Scan stopped: ${e.message}`, true); }
  finally { busy = false; render(); }
}

function drawScan() {
  if (!scan) return;
  const cv = $("#scanPic"), g = cv.getContext("2d");
  cv.width = Math.min(1280, scan.img.width); cv.height = Math.round(cv.width * scan.img.height / scan.img.width);
  g.drawImage(scan.img, 0, 0, cv.width, cv.height);
  const lw = Math.max(2, cv.width / 400);
  for (const [i, p] of scan.people.entries()) {
    const x = p.box.x * cv.width, y = p.box.y * cv.height, w = p.box.w * cv.width, h = p.box.h * cv.height;
    g.strokeStyle = p.taken ? "#6ccb6a" : "#7cc2ee"; g.lineWidth = lw; g.strokeRect(x - lw * 2, y - lw * 2, w + lw * 4, h + lw * 4);
    const r = lw * 6;
    g.fillStyle = p.taken ? "#6ccb6a" : "#7cc2ee"; g.beginPath(); g.arc(x + w / 2, y - r - lw * 3, r, 0, 7); g.fill();
    g.fillStyle = "#0f1b24"; g.font = `bold ${Math.round(r * 1.3)}px system-ui`; g.textAlign = "center"; g.textBaseline = "middle";
    g.fillText(p.taken ? "✓" : String(i + 1), x + w / 2, y - r - lw * 3);
  }
  $("#scanBox").hidden = false;
  $("#scanTitle").textContent = finding ? `Tap ${shortName(state, finding.name, finding.personId)}` : "Who's who";
  $("#scanHint").textContent = finding ? "Tap the box around them. The camera frames them close up and saves the shot." : "Tap Find next to a name below, then tap them here.";
}

$("#scanPic").onclick = async (e) => {
  if (!scan || !finding || busy) return;
  const r = e.target.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
  const hit = scan.people.find((b) => x > b.box.x - 0.03 && x < b.box.x + b.box.w + 0.03 && y > b.box.y - 0.08 && y < b.box.y + b.box.h + 0.03);
  if (!hit) return;
  await place(finding, hit);
};

/** Frames the tapped person from a close look and saves their shot. */
async function place(person, q) {
  const c = cam(), why = blocked(c);
  if (why) return say(`${c.name} can't move now: ${why}.`, true);
  busy = true; render();
  const sz = M.SHOT_SIZES.waist;
  try {
    say(`Framing ${shortName(state, person.name, person.personId)}…`);
    const f = await F.frameOn({ camId: c.id, cal: c.calibration, eye: q.eye, scale: q.scale, view: scan.view, sz, aspect: scan.aspect });
    const position = f.ok ? f.position : M.positionOf(c.calibration, M.shot({ eye: q.eye, scale: q.scale, from: scan.view, eyeLine: sz.eyeLine, wantScale: sz.scale, aspect: scan.aspect, limits: M.fovLimits(c.calibration) }));
    const look = f.ok ? F.looks(f.last.img, f.last.q) : F.looks(scan.img, q);
    const old = c.shots.find((s) => String(s.person?.id ?? "") === person.personId);
    if (old && old.name !== person.name) await camApi("shot/delete", { name: old.name });
    const r = await camApi("shot/put", { name: person.name, position, scanned: true, replace: true, size: "waist", look,
      person: { id: person.personId, photo: person.photo, position: [...person.positions, ...person.leads].join(", ") } });
    if (!r.ok) throw new Error(r.error);
    q.taken = true;
    say(`${shortName(state, person.name, person.personId)}'s shot is saved${f.ok ? "" : " (from the wide view only: check it)"}.`);
    finding = null;
    // Back to the stage view for the next person.
    const st = stageShot();
    if (st && !cam()?.live) await toStage(st, cam());
  } catch (e) { say(`Couldn't save the shot: ${e.message}`, true); }
  finally { busy = false; await refresh(); drawScan(); }
}

// ---------- list buttons ----------
document.addEventListener("click", async (e) => {
  const b = e.target.closest("button"); if (!b || busy) return;
  const wk = state.week;
  if (b.dataset.find) {
    finding = wk.people.find((p) => p.personId === b.dataset.find) ?? null;
    if (!scan || Date.now() - scan.time > 5 * 60_000) await scanStage();
    render(); drawScan();
    $("#scanBox").scrollIntoView({ behavior: "smooth", block: "start" });
  } else if (b.dataset.go) {
    const r = await camApi("shot/recall", { name: b.dataset.go });
    if (!r.ok && !r.cancelled) say(r.error, true);
  } else if (b.dataset.spot) {
    useSpot(wk.people.find((p) => p.personId === b.dataset.spot));
  }
});
$("#scanAll").onclick = scanStage;
$("#scanClose").onclick = () => { finding = null; $("#scanBox").hidden = true; render(); };
$("#refresh").onclick = async () => { say("Getting this week's people…"); const r = await api("/api/week/refresh", {}); say(r.ok ? "" : r.error, !r.ok); refresh(); };

function useSpot(p) {
  const c = cam(); if (!c || !p) return;
  const places = c.shots.filter((s) => !s.person && !s.look && !s.scanned && s.kind !== "two" && s.kind !== "move" && (s.position || s.preset != null));
  $("#spotTitle").textContent = fullName(state, p.name, p.personId);
  $("#spotList").innerHTML = places.length ? places.map((s) => `<button class="pillbtn" data-pick="${esc(s.name)}">${esc(s.name)}</button>`).join("")
    : `<p class="muted nomargin">No place shots saved yet.</p>`;
  const make = async (spot) => {
    const r = await camApi("shot/standin", { personId: p.personId, name: p.name, photo: p.photo, positions: [...p.positions, ...p.leads].join(", "), spot });
    $("#spotDlg").close();
    if (!r.ok) say(r.error, true); else refresh();
  };
  $("#spotList").onclick = (e) => { const b = e.target.closest("[data-pick]"); if (b) make(b.dataset.pick); };
  $("#spotHere").onclick = () => make("here");
  $("#spotCancel").onclick = () => $("#spotDlg").close();
  $("#spotDlg").showModal();
}

refresh(); picture();
setInterval(() => { if (!busy) refresh(); }, 3000);
