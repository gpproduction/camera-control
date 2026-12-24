// Setup page: a sidebar of connections (Cameras, ATEM, Planning Center, OBS, Access, Status),
// each opening on the right. Each section saves its own part.

import { api, esc, setKey, signOut, $ } from "./client.js";
import { topBar, showStatus } from "./shell.js";
import { mountJoySetup } from "./joysetup.js";

topBar("setup");
let state = null, opOn = null;

// ---------- sections ----------

function show(id) {
  // Operator mode: only its own section (to turn it off).
  let s = ["cameras", "atem", "pco", "backstage", "obs", "joystick", "access", "operator", "status"].includes(id) ? id : "cameras";
  if (state?.operator?.on) s = "operator";
  for (const a of document.querySelectorAll("#sections a")) a.hidden = !!state?.operator?.on && a.dataset.s !== "operator";
  for (const el of document.querySelectorAll("main section")) el.hidden = el.dataset.s !== s;
  for (const a of document.querySelectorAll("#sections a")) a.classList.toggle("on", a.dataset.s === s);
  if (s !== "joystick") { joyUi?.stop(); joyUi = null; }
  ({ joystick: loadJoystick, cameras: loadCams, atem: loadAtem, pco: loadPco, backstage: loadBackstage, obs: loadObs, access: loadAccess, operator: loadOperator, status: renderStatus })[s]?.();
}
window.addEventListener("hashchange", () => show(location.hash.slice(1)));

// ---------- joystick (joysetup.js) ----------
let joyUi = null;
function loadJoystick() {
  if (joyUi) return;
  joyUi = mountJoySetup($("#joySetup"), { maps: () => state?.joysticks,
    save: async (id, map) => { const r = await api("/api/joysticks", { id, map }); if (r.ok && state) state.joysticks = r.joysticks; } });
}

function dots() {
  if (!state) return;
  const set = (id, cls, title) => { const d = $(`#dot-${id}`); d.className = `dot ${cls}`; d.title = title; d.setAttribute("role", "img"); d.setAttribute("aria-label", title); };
  const down = state.cameras.filter((c) => !c.online);
  set("cameras", !state.cameras.length ? "" : down.length ? "bad" : "on", !state.cameras.length ? "No cameras yet" : down.length ? `${down.map((c) => c.name).join(", ")} not answering` : "All answering");
  set("atem", !state.atem ? "" : state.atem.online ? "on" : "bad", !state.atem ? "Not set up" : state.atem.online ? "Connected" : "Not answering");
  set("pco", state.pco?.set ? "on" : "", state.pco?.set ? "Connected" : "Not set up");
  set("obs", !state.obs?.set ? "" : state.obs.state === "connected" ? "on" : state.obs.state === "not set up" ? "" : "warn", `OBS: ${state.obs?.state ?? "not set up"}`);
  set("access", !state.access?.network ? "" : state.access.password ? "on" : "warn", !state.access?.network ? "Only this Mac" : state.access.password ? "Password set" : "No password yet");
  set("backstage", !state.service ? "" : state.service.state === "connected" ? "on" : "bad", state.service?.state ?? "Not set up");
  const nOp = state.operator?.devices?.length ?? 0;
  set("operator", state.operator?.on || nOp ? "warn" : "", state.operator?.on ? "On in this browser" : nOp ? `On in ${nOp} browser${nOp === 1 ? "" : "s"}` : "Off");
  set("status", down.length || (state.atem && !state.atem.online) ? "bad" : "on", "");
}

async function refresh() {
  try { state = await api("/api/state"); } catch { showStatus(null); return; }
  const wasOp = opOn;
  showStatus(state); dots();
  opOn = !!state.operator?.on;
  if (wasOp !== null && wasOp !== opOn) show(location.hash.slice(1));
  if (!$('section[data-s="status"]').hidden) renderStatus();
}

// ---------- cameras ----------

function camRow(c = {}) {
  const d = document.createElement("div");
  d.className = "camrow";
  d.dataset.id = c.id || "";
  const online = state?.cameras.find((x) => x.id === c.id)?.online;
  d.innerHTML = `
    <div class="camline">
      <i class="dot ${c.id ? (online ? "on" : "bad") : ""}" title="${c.id ? (online ? "Answering" : "Not answering") : "New"}"></i>
      <input name="name" placeholder="Cam 1" value="${esc(c.name || "")}" aria-label="Name">
      <input name="host" placeholder="192.168.1.190" value="${esc(c.host || "")}" aria-label="Address">
      <input name="viscaPort" placeholder="5678" value="${esc(c.viscaPort || 5678)}" aria-label="VISCA port" inputmode="numeric">
      <input name="atemInput" placeholder="1" inputmode="numeric" value="${esc(c.atemInput ?? "")}" aria-label="ATEM input">
      <label class="check nomargin" title="Tally light"><input name="tally" type="checkbox" ${c.tally !== false ? "checked" : ""} aria-label="Tally light"></label>
      ${c.id ? `<button type="button" class="pillbtn powerbtn" data-power title="Sleep puts the camera in standby (picture off, lens stops hunting for focus); Wake starts it again.">…</button>` : "<span></span>"}
      <button type="button" class="iconbtn" data-remove title="Remove this camera" aria-label="Remove this camera">✕</button>
    </div>
    <div class="camline tune">
      <span class="muted nomargin">Tracking</span>
      <select name="tracker" aria-label="Tracking engine" title="What Track uses on this camera. Mac Vision: Apple's person detection on this Mac, with the teal hold zone and operator-style easing. Camera's own: the PTZ's built-in tracking. Switch back here any time if the Mac isn't holding up.">
        <option value="camera"${c.tracker === "mac" ? "" : " selected"}>Camera's own tracking</option>
        <option value="mac"${c.tracker === "mac" ? " selected" : ""}>Mac Vision (hold zone + easing)</option>
      </select>
      <span class="muted nomargin" title="How far the live preview runs behind the lens. Mac Vision tracking corrects for this delay; measuring pans the camera a touch three times (do it off air) and puts it back.">Video delay</span>
      ${c.id ? `<button type="button" class="pillbtn" data-lag>${c.videoLag ? `${c.videoLag} ms` : "Measure"}</button>` : "<span></span>"}
      ${c.id ? `<button type="button" class="pillbtn" data-restart title="Turns the camera off and on again (about 30 s), then sends it back to where it was pointing. For a camera that's gone odd — do it off air.">Restart</button>` : "<span></span>"}
    </div>
    <div class="camline login">
      <span class="muted nomargin">Web page login</span>
      <input name="user" placeholder="admin" value="${esc(c.user || "")}" autocomplete="off" aria-label="Login">
      <input name="password" type="password" placeholder="${c.hasPassword ? "Saved (type to replace)" : "Password"}" autocomplete="new-password" aria-label="Password">
    </div>`;
  const lb = d.querySelector("[data-lag]");
  if (lb) lb.onclick = async () => {
    if (!confirm(`Measure ${c.name || "this camera"}'s video delay? It pans a touch three times and comes back — do this off air.`)) return;
    lb.disabled = true; lb.textContent = "Measuring…";
    let r = await api(`/api/cam/${encodeURIComponent(c.id)}/measure-lag`, {});
    if (r.live && confirm(`${c.name} is on Program. Measure anyway?`)) r = await api(`/api/cam/${encodeURIComponent(c.id)}/measure-lag`, { allowLive: true });
    lb.disabled = false;
    if (r.ok) { lb.textContent = `${r.videoLag} ms`; }
    else { lb.textContent = c.videoLag ? `${c.videoLag} ms` : "Measure"; if (r.error) alert(r.error); }
  };
  const rb = d.querySelector("[data-restart]");
  if (rb) rb.onclick = async () => {
    if (!confirm(`Restart ${c.name || "this camera"}? Its picture goes away for about 30 seconds — do this off air.`)) return;
    rb.disabled = true; rb.textContent = "Restarting…";
    let r = await api(`/api/cam/${encodeURIComponent(c.id)}/restart`, {});
    if (r.live && confirm(`${c.name} is on Program. Restart it anyway?`)) r = await api(`/api/cam/${encodeURIComponent(c.id)}/restart`, { allowLive: true });
    rb.disabled = false; rb.textContent = "Restart";
    if (!r.ok && r.error && !r.live) alert(r.error);
  };
  const pb = d.querySelector("[data-power]");
  if (pb) {
    const show = (p, busy) => { pb.dataset.p = p || ""; pb.disabled = !!busy || !p; pb.textContent = busy || (p === "standby" ? "Wake" : p === "on" ? "Sleep" : "Sleep / Wake"); pb.classList.toggle("asleep", p === "standby");
      d.querySelector(".dot").title = p === "standby" ? "Asleep" : d.querySelector(".dot").title; d.querySelector(".dot").classList.toggle("sleep", p === "standby"); };
    show(null, "…");
    api(`/api/cam/${encodeURIComponent(c.id)}/power`).then((r) => show(r.power)).catch(() => show(null));
    pb.onclick = async () => {
      const wake = pb.dataset.p === "standby";
      let body = { on: wake };
      if (!wake && !confirm(`Put ${c.name || "this camera"} to sleep? Its picture goes off until you wake it here (waking takes about 20 seconds).`)) return;
      show(pb.dataset.p, wake ? "Waking…" : "Sleeping…");
      let r = await api(`/api/cam/${encodeURIComponent(c.id)}/power`, body);
      if (r.live && confirm(`${c.name} is on Program. Put it to sleep anyway?`)) r = await api(`/api/cam/${encodeURIComponent(c.id)}/power`, { ...body, allowLive: true });
      show(r.power ?? pb.dataset.p);
      if (!r.ok && r.error) alert(r.error);
    };
  }
  d.querySelector("[data-remove]").onclick = () => { if (!c.id || confirm(`Remove ${c.name || "this camera"}? Its saved shots go with it.`)) d.remove(); };
  return d;
}
async function loadCams() {
  const s = await api("/api/setup");
  const rows = $("#camRows"); rows.innerHTML = "";
  (s.cameras.length ? s.cameras : [{}]).forEach((c) => rows.append(camRow(c)));
  $("#schedRows").innerHTML = ""; (s.powerSchedule ?? []).forEach((r) => $("#schedRows").append(schedRow(r)));
  companionList(s.companionKey);
}

// Ready-to-paste addresses for Bitfocus Companion buttons (Access section). Each carries the
// key, so they're only shown to unlocked browsers (companionKey is null on locked ones).
function companionList(key) {
  const box = $("#companionBox");
  if (key == null) { box.hidden = true; return; }
  box.hidden = false;
  const base = `http://${location.hostname}:${location.protocol === "http:" ? (location.port || 80) : 8080}/api/companion/autoswitch`;
  const k = key ? `key=${encodeURIComponent(key)}&` : "";
  $("#companionUrls").innerHTML = [
    ["Auto switch on — Full Auto", `${base}?${k}set=on&mode=full`],
    ["Auto switch on — Assist", `${base}?${k}set=on&mode=assist`],
    ["Auto switch off", `${base}?${k}set=off`],
    ["Toggle on / off", `${base}?${k}set=toggle`],
    ["Mood Upbeat", `${base}?${k}mood=upbeat`],
    ["Mood Gentle", `${base}?${k}mood=gentle`],
    ["Status only (for feedback)", key ? `${base}?key=${encodeURIComponent(key)}` : base],
  ].map(([label, url]) => `<li><b>${esc(label)}</b><code class="copy">${esc(url)}</code></li>`).join("");
}
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
function schedRow(r = { action: "sleep", day: 0, time: "22:00" }) {
  const d = document.createElement("div");
  d.className = "schedrow";
  d.innerHTML = `<select name="action" aria-label="Sleep or wake"><option value="wake">Wake</option><option value="sleep">Sleep</option></select>
    <span class="muted nomargin">the cameras</span>
    <select name="day" aria-label="Day"><option value="-1">every day</option>${DAYS.map((n, i) => `<option value="${i}">every ${n}</option>`).join("")}</select>
    <span class="muted nomargin">at</span>
    <input type="time" name="time" aria-label="Time">
    <button type="button" class="iconbtn" data-x title="Remove this time" aria-label="Remove this time">✕</button>`;
  d.querySelector("[name=action]").value = r.action; d.querySelector("[name=day]").value = String(r.day); d.querySelector("[name=time]").value = r.time;
  d.addEventListener("change", saveSched);
  d.querySelector("[data-x]").onclick = () => { d.remove(); saveSched(); };
  return d;
}
async function saveSched() {
  const rules = [...document.querySelectorAll(".schedrow")].map((d) => ({ action: d.querySelector("[name=action]").value, day: Number(d.querySelector("[name=day]").value), time: d.querySelector("[name=time]").value }));
  const r = await api("/api/power-schedule", { rules });
  $("#schedMsg").textContent = r.ok ? "Saved." : r.error; clearTimeout(saveSched.t); saveSched.t = setTimeout(() => { $("#schedMsg").textContent = ""; }, 2500);
}
$("#addSched").onclick = () => { $("#schedRows").append(schedRow()); saveSched(); };
$("#addCam").onclick = () => $("#camRows").append(camRow());
$("#saveCams").onclick = async () => {
  const cameras = [...document.querySelectorAll(".camrow")].map((d) => {
    const v = (n) => d.querySelector(`[name=${n}]`).value.trim();
    return { id: d.dataset.id || undefined, name: v("name"), host: v("host"), viscaPort: v("viscaPort"), user: v("user"), password: v("password"),
             atemInput: v("atemInput"), tally: d.querySelector("[name=tally]").checked, tracker: v("tracker") };
  });
  const r = await api("/api/setup", { cameras });
  $("#camMsg").textContent = r.ok ? "Saved." : r.error || "Couldn't save.";
  await refresh(); loadCams();
};

// ---------- ATEM ----------

async function loadAtem() {
  const s = await api("/api/setup");
  $("#atemHost").value = s.atemHost || "";
  $("#atemControl").checked = s.atemControl !== false;
  $("#hdHost").value = s.hyperdeckHost || "";
  renderBtnMap(s.atemButtons ?? s.atemInputs.map((i) => i.id), s.atemInputs);
  $("#hdState").textContent = !s.hyperdeckHost ? "Not set up." : s.hyperdeckOnline ? "Connected." : "Not answering.";
  atemState();
}
function renderBtnMap(list, inputs) {
  const slots = Math.max(10, list.length);
  $("#btnMap").innerHTML = Array.from({ length: slots }, (_, k) => `<label class="field nomargin"><span>${k + 1}</span><select data-slot="${k}"><option value="">(blank)</option>${inputs.map((i) => `<option value="${i.id}" ${list[k] === i.id ? "selected" : ""}>${esc(i.short)} · ${esc(i.long)}</option>`).join("")}</select></label>`).join("");
  if (!inputs.length) $("#btnMap").innerHTML = '<p class="muted">Connect the ATEM to set the order.</p>';
}
$("#btnMapSave").onclick = async () => {
  const list = [...document.querySelectorAll("#btnMap select")].map((x) => (x.value ? Number(x.value) : null));
  const r = await api("/api/setup", { atemButtons: list });
  $("#btnMapMsg").textContent = r.ok ? "Saved." : r.error;
};
$("#btnMapReset").onclick = async () => { await api("/api/setup", { atemButtons: [] }); $("#btnMapMsg").textContent = "Back to the ATEM's order."; loadAtem(); };
$("#hdSave").onclick = async () => {
  const r = await api("/api/hyperdeck/setup", { host: $("#hdHost").value.trim() });
  $("#hdState").textContent = r.ok ? "Saved. Connecting…" : r.error;
  setTimeout(loadAtem, 2000);
};
$("#hdFind").onclick = async () => {
  $("#hdState").textContent = "Looking on the network…";
  const r = await api("/api/hyperdeck/find", {});
  if (r.found?.length) { $("#hdHost").value = r.found[0].host; $("#hdState").textContent = `Found ${r.found.map((f) => `${f.model} at ${f.host}`).join(", ")}. Press Save.`; }
  else $("#hdState").textContent = "No HyperDeck answered. Is it on and on this network?";
};
function atemState() {
  const a = state?.atem;
  $("#atemState").textContent = !a ? "Not set up." : a.online ? `Connected${a.product ? ` to ${a.product}` : ""}.` : "Not answering. Check the address, and that the ATEM is on the same network.";
}
$("#atemControl").onchange = () => api("/api/setup", { atemControl: $("#atemControl").checked });
$("#saveAtem").onclick = async () => {
  const r = await api("/api/setup", { atemHost: $("#atemHost").value.trim() });
  $("#atemMsg").textContent = r.ok ? "Saved. Connecting…" : r.error;
  setTimeout(async () => { await refresh(); atemState(); }, 1500);
};

// ---------- Planning Center ----------

let pco = null;
async function loadPco() {
  $("#pcoState").textContent = "Checking…";
  pco = await api("/api/pco");
  $("#pcoState").textContent = !pco.configured ? "Not connected." : pco.error ? pco.error
    : pco.plan ? `Connected. Next plan: ${pco.plan.title ? `${pco.plan.title}, ` : ""}${pco.plan.dates} (${pco.people?.length ?? 0} people serving).` : "Connected. No plan found for this service type.";
  $("#pcoState").className = pco.error ? "warn" : "muted";
  $("#pcoType").innerHTML = (pco.serviceTypes ?? []).map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join("");
  $("#pcoType").value = pco.serviceTypeId;
  const positions = pco.positions ?? ["Vocals"];
  const all = [...new Set([...(pco.people ?? []).flatMap((p) => p.positions), ...positions])].sort();
  $("#pcoPositions").innerHTML = all.length ? all.map((x) => `<label class="chip"><input type="checkbox" value="${esc(x)}" ${positions.includes(x) ? "checked" : ""}> ${esc(x)}</label>`).join("")
    : `<span class="muted nomargin">Connect to see the positions on your plans.</span>`;
  $("#pcoLeaders").checked = pco.includeLeaders !== false;
  for (const cb of $("#pcoPositions").querySelectorAll("input")) cb.onchange = () =>
    api("/api/pco/setup", { positions: [...$("#pcoPositions").querySelectorAll("input:checked")].map((x) => x.value) });
}
$("#pcoSave").onclick = async () => {
  await api("/api/pco/setup", { appId: $("#pcoId").value, secret: $("#pcoSecret").value });
  $("#pcoId").value = $("#pcoSecret").value = "";
  await loadPco(); refresh();
};
$("#pcoLeaders").onchange = () => api("/api/pco/setup", { leaders: $("#pcoLeaders").checked });
$("#pcoType").onchange = async () => { await api("/api/pco/setup", { serviceTypeId: $("#pcoType").value }); loadPco(); };

// ---------- OBS ----------

async function loadObs() {
  $("#obsState").textContent = "Checking…";
  const o = await api("/api/obs");
  $("#obsHost").value = o.host; $("#obsPort").value = o.port;
  $("#obsPw").placeholder = o.hasPassword ? "Saved (type to replace)" : "OBS WebSocket password";
  const ok = o.state === "connected";
  $("#obsState").textContent = ok ? `Connected to OBS${o.version ? ` (WebSocket ${o.version})` : ""}.` : `OBS: ${o.state}${o.error ? ` (${o.error})` : ""}`;
  $("#obsState").className = ok ? "muted" : "warn";
  const names = [...(o.sources?.inputs ?? []).map((i) => i.name), ...(o.sources?.scenes ?? [])];
  $("#obsSource").innerHTML = `<option value="">${ok ? "Choose…" : "Connect first"}</option>` + names.map((n) => `<option>${esc(n)}</option>`).join("");
  if (o.source) $("#obsSource").value = o.source;
  $("#obsChapters").checked = o.chapters !== false;
}
$("#obsSave").onclick = async () => {
  const r = await api("/api/obs/setup", { host: $("#obsHost").value, port: $("#obsPort").value, password: $("#obsPw").value });
  $("#obsPw").value = "";
  $("#obsMsg").textContent = r.ok ? "Connected." : `Not connected: ${r.state}`;
  await loadObs(); refresh();
};
$("#obsSource").onchange = () => api("/api/obs/setup", { source: $("#obsSource").value });
$("#obsChapters").onchange = () => api("/api/obs/setup", { chapters: $("#obsChapters").checked });

// ---------- Backstage ----------

async function loadBackstage() {
  const b = await api("/api/backstage");
  $("#bsUrl").value = b.url || "";
  bsState(b);
  // Production chat: the station picker (Backstage's list once it answers, else the saved one).
  const c = b.chat ?? {};
  const names = (c.stations?.length ? c.stations : [b.station || "Cameras"]);
  $("#chatStation").innerHTML = names.map((n) => `<option${n === b.station ? " selected" : ""}>${esc(n)}</option>`).join("");
  $("#chatKey").placeholder = b.chatKeySet ? "Key saved — paste to replace it" : "Paste the key from Backstage";
  $("#chatState").textContent = !b.url ? "Set the Backstage address above first."
    : !c.enabled && c.online ? "Chat is turned off in Backstage (Admin → Production chat)."
    : !c.online ? "Backstage isn't answering chat yet."
    : b.chatKeySet ? `On, as ${b.station || "Cameras"}. Sending works.`
    : `On, as ${b.station || "Cameras"} — read only until the key is pasted here.`;
  // ProPresenter for "Follow the song" (Dec 24).
  const pp = b.propresenter ?? {};
  if (document.activeElement !== $("#ppHost")) $("#ppHost").value = pp.host || "";
  if (document.activeElement !== $("#ppPort")) $("#ppPort").value = pp.port || 1025;
  if (pp.host) $("#ppState").textContent = pp.on
    ? (pp.online ? `Connected: ${pp.presentation ?? "ProPresenter"}${pp.group ? ` — ${pp.group}` : ""}.` : "Saved, but ProPresenter isn't answering (it polls only while \"Follow the song\" is on).")
    : "Saved. It connects once Auto switch's \"Follow the song\" is turned on (Switcher tab → Auto switch → Settings).";
}
$("#ppSave").onclick = async () => {
  const r = await api("/api/setup", { propresenter: { host: $("#ppHost").value.trim(), port: +$("#ppPort").value || 1025 } });
  if (r.ok) loadBackstage();
};
$("#chatSave").onclick = async () => {
  const body = { url: $("#bsUrl").value.trim(), station: $("#chatStation").value };
  const key = $("#chatKey").value.trim();
  if (key) body.chatKey = key;
  const r = await api("/api/backstage/setup", body);
  $("#bsMsg").textContent = r.ok ? "Saved." : r.error || "Couldn't save.";
  $("#chatKey").value = "";
  loadBackstage();
};
function bsState(b) {
  const ok = b.state === "connected";
  $("#bsState").textContent = !b.url ? "Not set up." : ok
    ? `Connected.${b.plan ? ` Plan: ${b.plan.title ? `${b.plan.title}, ` : ""}${b.plan.dates}.` : ""} ${b.propresenter ? "Following ProPresenter." : "Backstage isn't connected to ProPresenter right now."}${b.now ? ` On now: ${b.now.title}.` : ""}`
    : `Not connected: ${b.state}`;
  $("#bsState").className = !b.url || ok ? "muted" : "warn";
}
$("#bsSave").onclick = async () => {
  $("#bsMsg").textContent = "Connecting…";
  const r = await api("/api/backstage/setup", { url: $("#bsUrl").value.trim() });
  $("#bsMsg").textContent = r.ok ? "Saved." : r.error || `Not connected: ${r.state}`;
  await refresh(); loadBackstage();
};
$("#bsFind").onclick = async () => {
  $("#bsFound").textContent = "Looking on this network (about 5 seconds)…";
  const r = await api("/api/backstage/find", {});
  $("#bsFound").innerHTML = r.found?.length ? r.found.map((u) => `<button class="pillbtn" data-u="${esc(u)}">${esc(u)}</button>`).join("") : `<span class="muted nomargin">Didn't find Backstage on ports 8080 or 8090. Type its address.</span>`;
  for (const b of $("#bsFound").querySelectorAll("[data-u]")) b.onclick = () => { $("#bsUrl").value = b.dataset.u; $("#bsSave").click(); };
};

// ---------- operator mode ----------

// Operator mode: each locked browser has its own settings, by section (one computer may run the
// switcher and another the camera).
const OP_SECTIONS = [
  { tab: "operate", title: "Camera Control", sub: "The picture, shots, tracking and the joystick", items: {
    saveShots: ["Save shots", "New shots and stand-in spots"], deleteShots: ["Delete shots", ""], liveWarning: ["Turn \"Lock when live\" off", ""],
    nudge: ["Nudge buttons", "Small taps to reframe"], goSpeed: ["Go speed", "Fast or Smooth moves to a shot"], manualFocus: ["Manual focus", "Auto / Manual, Near and Far"],
    brightness: ["Brightness and backlight", "Exposure − / + and backlight"], framing: ["Tracking framing", "Left, Center or Right"], sensitivity: ["Tracking sensitivity", "Low, Medium or High"], hold: ["Hold inside lines", "Track waits until the person crosses the inner safety lines"], joystick: ["USB joystick", "Pan, tilt and zoom from a joystick plugged into that computer"], chat: ["Production chat", "Send and answer messages through Backstage"] } },
  { tab: "scan", title: "Stage Scan", sub: "Find everyone on stage and save a shot of each", items: { phone: ["Soundcheck (phone) page", "This week's people, on a phone"] } },
  { tab: "switcher", title: "Switcher", sub: "Program, preview, cut, auto and the T-bar", items: { macros: ["Macros", ""], aux: ["Aux outputs", ""], hyperdeck: ["HyperDeck recorder", "Record, play and clips"], autoswitch: ["Auto switch", "Turn it on and off, and its settings"] } },
  { tab: "match", title: "Match Color", sub: "Make the PTZ look like the Canon cameras", items: {} },
];
function opEditor(box, allow, save) {
  box.innerHTML = OP_SECTIONS.map((sec) => `
    <section class="opsec ${allow[sec.tab] ? "" : "off"}">
      <label class="check opsechead"><span><b>${esc(sec.title)}</b><br><small class="sub">${esc(sec.sub)}</small></span><input type="checkbox" data-k="${sec.tab}" ${allow[sec.tab] ? "checked" : ""}></label>
      ${Object.keys(sec.items).length ? `<div class="checklist opitems">${Object.entries(sec.items).map(([k, [label, sub]]) => `<label class="check"><span>${esc(label)}${sub ? `<br><small class="sub">${esc(sub)}</small>` : ""}</span><input type="checkbox" data-k="${k}" ${allow[k] ? "checked" : ""}></label>`).join("")}</div>` : ""}
    </section>`).join("");
  for (const cb of box.querySelectorAll("input")) cb.onchange = async () => {
    await save({ [cb.dataset.k]: cb.checked });
    if (OP_SECTIONS.some((x) => x.tab === cb.dataset.k)) cb.closest(".opsec").classList.toggle("off", !cb.checked);
  };
}
function loadOperator() {
  const o = state?.operator ?? { on: false, allow: {}, devices: [] };
  $("#opThisBox").hidden = o.on; $("#opOffBox").hidden = !o.on;
  if (!o.on) opEditor($("#opThis"), o.allow, (a) => api("/api/operator", { allow: a }).then(refresh));
  $("#opListBox").hidden = o.on || !o.devices?.length;
  $("#opList").innerHTML = (o.devices ?? []).map((d) => `<details class="panel opdev"><summary><i class="dot warn"></i><b>${esc(d.name)}</b><span class="sub">locked ${esc(new Date(d.at).toLocaleString())} · ${esc(OP_SECTIONS.filter((x) => d.allow?.[x.tab]).map((x) => x.title).join(", ") || "nothing allowed")}</span><span class="grow"></span><button class="pillbtn" data-unlock="${esc(d.id)}">Turn off</button></summary><div class="opsections" data-dev="${esc(d.id)}"></div></details>`).join("");
  for (const d of o.devices ?? []) opEditor($(`#opList [data-dev="${CSS.escape(d.id)}"]`), d.allow ?? {}, (a) => api("/api/operator", { allow: a, device: d.id }).then(refresh));
  for (const b of $("#opList").querySelectorAll("[data-unlock]")) b.onclick = async (e) => { e.preventDefault(); await api("/api/operator", { unlock: b.dataset.unlock }); await refresh(); loadOperator(); };
  $("#opNeedPw").hidden = !!state?.access?.password;
  $("#opOn").disabled = !state?.access?.password;
  $("#opLead").textContent = o.on
    ? "Operator mode is on in this browser: Setup is locked here. Enter the access password to turn it off."
    : "A simpler, locked-down Camera Control for volunteers, turned on per browser, each with its own settings: the switcher's computer can have only the Switcher, the camera's only Camera Control. Setup can't be changed in a locked browser. It's turned off there with the access password, or from here.";
}
$("#opOn").onclick = async () => {
  if (!confirm("Turn operator mode on for this browser? Setup will be locked here until someone enters the access password.")) return;
  const r = await api("/api/operator", { on: true, name: $("#opName").value });
  if (!r.ok) return alert(r.error);
  await refresh(); show("operator");
};
$("#opOff").onclick = async () => {
  const r = await api("/api/operator", { on: false, password: $("#opPw").value });
  $("#opPw").value = "";
  $("#opMsg").hidden = !!r.ok; $("#opMsg").textContent = r.error || "";
  if (r.ok) { await refresh(); show("operator"); }
};
$("#opPw").onkeydown = (e) => { if (e.key === "Enter") $("#opOff").click(); };

// ---------- access ----------

function loadAccess() {
  const acc = state?.access || {};
  $("#accessNote").textContent = !acc.network
    ? "Only this Mac can open Camera Control right now, so no password is needed. It's used when Camera Control is started with HOST=0.0.0.0."
    : acc.password ? "Other devices sign in with the access password."
    : "Set a password so operators can sign in on an iPad or laptop without the long access link.";
  $("#signOut").hidden = !acc.network;
  // https (lib/tls.js): where it is, and how a computer trusts it once.
  const hs = state?.https || {};
  const secure = location.protocol === "https:";
  const host = hs.ips?.includes(location.hostname) || hs.names?.includes(location.hostname) ? location.hostname : (hs.ips?.find((a) => a !== "127.0.0.1") ?? location.hostname);
  const addr = hs.port ? `https://${host}:${hs.port}/` : "";
  $("#httpsNote").textContent = !hs.port ? `https is off on the Mac${hs.error ? ` (${hs.error})` : ""}. Camera Control still works at this address.`
    : secure ? "This browser is on the secure address. To set up another computer, open this page there (or the plain address) and follow these steps."
    : "Chrome marks this plain address \"Not Secure\" (and shows it in the Chrome app's title bar). The secure address fixes that: each computer trusts Camera Control's certificate once.";
  $("#httpsSteps").hidden = !hs.port;
  $("#httpsLink").textContent = addr; $("#httpsLink").href = addr;
  // A plain address for the download: Chrome blocks downloads from http pages, so it's done in Terminal.
  const caUrl = `http://${host}:${location.protocol === "http:" ? (location.port || 80) : 8080}/camera-control-ca.crt`;
  $("#caCmd").textContent = `curl -fsS ${caUrl} -o /tmp/cc-ca.crt && security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db /tmp/cc-ca.crt`;
  $("#caWin").textContent = `curl.exe -o "$HOME\\Downloads\\Camera Control CA.crt" ${caUrl}`;
  $("#caUrl").textContent = caUrl;
  $("#httpsFp").textContent = hs.fingerprint ? `Certificate fingerprint (SHA-256): ${hs.fingerprint}. Valid for ${(hs.ips ?? []).filter((a) => a !== "127.0.0.1").join(", ")}${hs.names ? ", " + hs.names.slice(1).join(", ") : ""}; renewed by itself before ${new Date(hs.until).toLocaleDateString()}.` : "";
  $("#accessPw").value = $("#accessPw2").value = ""; $("#accessMsg").hidden = true;
}
$("#accessSet").onclick = async () => {
  const a = $("#accessPw").value, b = $("#accessPw2").value, msg = $("#accessMsg");
  msg.hidden = false;
  if (a.length < 6) { msg.textContent = "Use at least 6 characters."; return; }
  if (a !== b) { msg.textContent = "The two passwords don't match."; return; }
  const r = await api("/api/access-password", { password: a });
  if (!r.ok) { msg.textContent = r.error || "Couldn't set it."; return; }
  if (r.token) setKey(r.token);
  $("#accessPw").value = $("#accessPw2").value = "";
  msg.textContent = "Password set. Other browsers will ask for it.";
  refresh();
};
$("#signOut").onclick = () => { if (confirm("Sign out of Camera Control in this browser?")) signOut(); };

// ---------- status ----------

function renderStatus() {
  if (!renderStatus.v) { renderStatus.v = true; showVersion(); }
  if (!state) return;
  const row = (ok, name, text) => `<div class="srow"><i class="dot ${ok === null ? "" : ok ? "on" : "bad"}"></i><b>${esc(name)}</b><span>${esc(text)}</span></div>`;
  $("#statusList").innerHTML = [
    ...state.cameras.map((c) => row(c.online, c.name, `${c.online ? "Answering" : "Not answering"}${c.video ? " · live video" : ""}${c.tracking ? " · tracking on" : ""}${c.live ? " · on Live" : c.preview ? " · on Next" : ""}`)),
    row(state.atem ? state.atem.online : null, "ATEM", state.atem ? (state.atem.online ? `Connected${state.atem.product ? ` (${state.atem.product})` : ""}` : `Not answering at ${state.atem.host}`) : "Not set up"),
    row(state.ndiTally ? state.ndiTally.state === "ready" : null, "Tally over NDI", state.ndiTally ? `${state.ndiTally.state}${Object.values(state.ndiTally.sources).length ? ` · ${Object.values(state.ndiTally.sources).join(", ")}` : ""}` : "Off"),
    row(state.obs?.set ? state.obs.state === "connected" : null, "OBS", state.obs?.state ?? "not set up"),
    row(state.pco?.set || null, "Planning Center", state.pco?.set ? (state.week?.plan ? `This week: ${state.week.plan.dates} · ${state.week.people.length} people on stage` : "Token saved") : "Not set up"),
    row(state.service ? state.service.state === "connected" : null, "Backstage", state.service ? (state.service.state === "connected" ? `Connected${state.service.now ? ` · on now: ${state.service.now.title}` : ""}` : state.service.state) : "Not set up"),
    row(state.detection === "ready" ? true : state.detection === "missing" ? null : false, "Person detection", state.detection === "missing" ? "Downloads with the first Stage Scan" : state.detection),
  ].join("");
  const sel = $("#statusCam"), was = sel.value;
  sel.innerHTML = state.cameras.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join("");
  if (was) sel.value = was;
  // Red dot: a connection lost or back by itself; a line under each start of Camera Control.
  const when = (t) => { const d = new Date(t); const today = d.toDateString() === new Date().toDateString();
    return (today ? "" : d.toLocaleDateString([], { month: "short", day: "numeric" }) + " ") + d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" }); };
  const html = state.log.map((e) => typeof e === "string" ? `<div class="logrow"><i></i><span>${esc(e)}</span></div>`
    : `<div class="logrow${e.start ? " start" : ""}${e.drop ? " drop" : ""}"><i${e.drop ? ' class="logdot" title="Lost or got back by itself"' : ""}></i><time>${esc(when(e.t))}</time><span>${esc(e.s)}</span></div>`).join("");
  if ($("#log").dataset.html !== html) { $("#log").innerHTML = html; $("#log").dataset.html = html; }
}
$("#logOlder").onclick = async () => {
  const box = $("#logOld");
  if (!box.hidden) { box.hidden = true; $("#logOlder").textContent = "Show older (before Dec 8's restarts)"; return; }
  $("#logOlder").textContent = "Loading…";
  const r = await api("/api/log/older");
  box.hidden = false;
  $("#logOlder").textContent = "Hide older";
  box.innerHTML = r.ok ? `<p class="muted loglegend">From the Mac's output file, oldest first, newest at the bottom. Only the restart lines have times.</p>`
    + r.lines.map((e) => `<div class="logrow nt${e.start ? " stamp" : ""}${e.drop ? " drop" : ""}"><i${e.drop ? ' class="logdot"' : ""}></i><span>${esc(e.s)}</span></div>`).join("")
    : `<p class="muted">${esc(r.error)}</p>`;
  box.scrollTop = box.scrollHeight;
};
$("#check").onclick = async () => {
  $("#checkOut").textContent = "Checking…";
  $("#checkOut").textContent = JSON.stringify(await api(`/api/cam/${$("#statusCam").value}/check`), null, 2);
};
for (const b of document.querySelectorAll("[data-tally]")) b.onclick = async () => {
  const r = await api(`/api/cam/${$("#statusCam").value}/tally-test`, { color: b.dataset.tally, ms: 5000 });
  $("#checkOut").textContent = r.ok ? `Tally ${b.dataset.tally} for 5 seconds. NDI tally: ${r.state}${r.source ? `, camera source ${r.source}` : ", camera not found on NDI yet"}.` : r.error;
};

await refresh();
show(location.hash.slice(1));
setInterval(refresh, 2000);

// Click the Terminal command to copy it.
document.addEventListener("click", async (e) => { const c = e.target.closest?.("code.copy"); if (!c) return; try { await navigator.clipboard.writeText(c.textContent); c.dataset.copied = "1"; setTimeout(() => delete c.dataset.copied, 1500); } catch { getSelection().selectAllChildren(c); } });

// ---------- updates (POST /api/update: git pull, then the keeper restarts Camera Control) ----------
async function showVersion() {
  const v = await api("/api/version").catch(() => null);
  if (!v?.ok) { $("#verNow").textContent = "Camera Control's version isn't available here."; return; }
  $("#verNow").textContent = `Running ${v.commit ?? "?"}${v.subject ? `: ${v.subject}` : ""}${v.date ? ` (${new Date(v.date).toLocaleDateString()})` : ""}.${v.kept ? "" : " Restart Camera Control by hand once so updates can restart it by themselves."}`;
}
$("#verCheck").onclick = async () => {
  $("#verMsg").textContent = "Checking…"; $("#verNew").innerHTML = ""; $("#verUpdate").hidden = true;
  const r = await api("/api/update", { check: true });
  if (!r.ok) { $("#verMsg").textContent = r.error; return; }
  $("#verMsg").textContent = r.behind ? `${r.behind} update${r.behind > 1 ? "s" : ""} ready:` : "Camera Control is up to date.";
  $("#verNew").innerHTML = (r.new ?? []).map((c) => `<li>${esc(c.subject)}</li>`).join("");
  $("#verUpdate").hidden = !r.behind;
};
$("#verUpdate").onclick = async () => {
  $("#verMsg").textContent = "Updating…"; $("#verUpdate").disabled = true;
  let r = await api("/api/update", {});
  if (!r.ok && r.live && confirm(r.error)) r = await api("/api/update", { force: true });
  $("#verUpdate").disabled = false;
  $("#verMsg").textContent = r.ok ? r.message : r.error;
  if (r.ok) { $("#verUpdate").hidden = true; $("#verNew").innerHTML = ""; }
};

// Long help paragraphs fold under "How this works" (Dec 10 design review): the settings come first.
for (const p of document.querySelectorAll("p.help")) {
  if (p.closest("details") || p.textContent.trim().length < 220) continue;
  const d = document.createElement("details"); d.className = "helpbox";
  d.innerHTML = "<summary>How this works</summary>";
  p.replaceWith(d); d.append(p);
}
