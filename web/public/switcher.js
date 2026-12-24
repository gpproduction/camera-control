// The Switcher tab: the ATEM like a hardware panel, after Churchfront Video's SurfaceView
// (Apache 2.0): program and preview rows, the transition block (style, rate, CUT, AUTO, FTB and
// a T-bar), keys and downstream keys, macros and aux outputs. The server talks to the ATEM
// (lib/atem.js); this page shows its state ~5 times a second and sends button presses.

import { api, esc, $ } from "./client.js";
import { topBar, showStatus } from "./shell.js";

topBar("switcher");
const me = 0;
let sw = null, busy = false;
const send = (cmd, extra = {}) => api("/api/switcher", { cmd, me, ...extra }).then((r) => { if (!r.ok && r.error) note(r.error); poll(); return r; });
const note = (t) => { $("#swNote").textContent = t; $("#swNote").classList.add("show"); clearTimeout(note.t); note.t = setTimeout(() => { $("#swNote").classList.remove("show"); }, 4000); };
const set = (el, html) => { if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; } };
const rate = (f) => `${Math.floor(f / 30)}:${String(f % 30).padStart(2, "0")}`;

async function poll() {
  if (busy) return;
  busy = true;
  try { sw = await api("/api/switcher"); render(); } catch { sw = null; render(); }
  finally { busy = false; }
}

/** The input buttons in the order set in Setup → ATEM (as ATEM Software Control's button mapping;
 *  null = a blank), else the ATEM's own order. */
function order() {
  const ext = sw.inputs.filter((i) => i.bus && i.id >= 1 && i.id <= 999);
  if (!sw.buttons?.length) return ext;
  return sw.buttons.map((id) => (id == null ? null : ext.find((i) => i.id === id) ?? null));
}
/** How long Program has sat on this shot: green, then amber ("think about the next shot"),
 *  then red ("this has gone long"). The pace comes from where the service is — worship cuts
 *  ride the music (amber 10 s), the Message holds for minutes (amber 2:30). */
function shotClock(m) {
  const el = $("#shotClock"), sc = sw?.shotClock;
  if (!el) return;
  if (!sc || !m.programSince) { el.hidden = true; return; }
  const secs = Math.max(0, Math.floor((Date.now() - m.programSince) / 1000));
  el.hidden = false;
  el.textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
  el.classList.toggle("amber", secs >= sc.amber && secs < sc.red);
  el.classList.toggle("red", secs >= sc.red);
  el.title = sc.profile === "message"
    ? `Time on this shot. Message pace: long holds are right — switch for a reason. Amber at ${Math.floor(sc.amber / 60)}:${String(sc.amber % 60).padStart(2, "0")}, red at ${Math.floor(sc.red / 60)}:${String(sc.red % 60).padStart(2, "0")}.`
    : `Time on this shot. Worship pace: cut on musical phrases. Amber at ${sc.amber} s, red at ${sc.red} s.`;
}

function render() {
  document.dispatchEvent(new Event("sw:render"));
  const off = !sw?.ok || !sw.online;
  $("#swOff").hidden = !off;
  $("#swOff").textContent = !sw ? "Camera Control isn't answering." : !sw.ok ? sw.error : "The ATEM isn't answering. Check Setup → ATEM.";
  $("#swPanel").hidden = off;
  if (off) return;
  const m = sw.me[me] ?? {};
  const name = (id) => sw.inputs.find((i) => i.id === id);
  // Like ATEM Software Control: the inputs on the left (two rows of ten), then black / bars,
  // then colours / media players.
  const ext = order();
  const cols = Math.max(10, Math.ceil(ext.length / 2));
  const rows = [ext.slice(0, cols), ext.slice(cols, cols * 2)];
  const special = [[name(0), name(2001), name(2002)], [name(1000), name(3010), name(3020)]];
  const btn = (i, sel, cls, cmd) => i
    ? `<button class="ab ${i.id === sel ? cls : ""}" data-cmd="${cmd}" data-src="${i.id}" title="${esc(i.long)}">${esc(i.short || i.long)}</button>`
    : `<span class="ab dead"></span>`;
  const bus = (sel, cls, cmd) => `<div class="abusgrid" style="--cols:${cols}">` + [0, 1].map((r) =>
    Array.from({ length: cols }, (_, c) => btn(rows[r][c], sel, cls, cmd)).join("")
    + `<span></span>${btn(special[r][0], sel, cls, cmd)}<span></span>${btn(special[r][1], sel, cls, cmd)}${btn(special[r][2], sel, cls, cmd)}`).join("") + `</div>`;
  set($("#busProgram"), bus(m.program, "lit-pgm", "program"));
  shotClock(m);
  set($("#busPreview"), bus(m.preview, "lit-pvw", "preview"));
  // Next transition: keys on air above, what the next transition takes below.
  const keys = m.keys ?? [], sel = m.nextSelection ?? 1;
  set($("#nextTrans"), `<div class="arow"><span class="ab dead hidden"></span>${keys.map((on, k) => `<button class="ab two ${on ? "lit-pgm" : ""}" data-key="${k}" data-on="${on ? 0 : 1}">ON AIR</button>`).join("")}</div>
    <div class="arow"><button class="ab ${sel & 1 ? "lit-amb" : ""}" data-next="1">BKGD</button>${keys.map((_, k) => `<button class="ab ${sel & (2 << k) ? "lit-amb" : ""}" data-next="${2 << k}">KEY ${k + 1}</button>`).join("")}</div>`);
  set($("#styles"), [[0, "MIX"], [1, "DIP"], [2, "WIPE"], [4, "STING"], [3, "DVE"]].map(([id, n]) => `<button class="ab ${m.style === id ? "lit-amb" : ""}" data-style="${id}">${n}</button>`).join(""));
  $("#auto").classList.toggle("lit-pgm", m.inTransition);
  $("#rate").textContent = rate(m.mixRate ?? 30);
  $("#ftb").classList.toggle("lit-pgm", m.ftbBlack || m.ftbInTransition);
  $("#ftb").classList.toggle("blink", m.ftbBlack);
  $("#ftbRate").textContent = rate(m.ftbRate ?? 30);
  if (!dragging) placeKnob(m.inTransition ? (atTop ? 1 - m.position : m.position) : (atTop ? 1 : 0));
  if (wasIn && !m.inTransition && lastPos > 0.5) atTop = !atTop; // the T-bar's rest end flips after a transition
  wasIn = m.inTransition; lastPos = m.inTransition ? m.position : 0;
  // Downstream keys, one column each.
  $("#dskBlock").hidden = !sw.dsk.length;
  set($("#dskLabels"), sw.dsk.map((_, i) => `<span>DSK ${i + 1}</span>`).join(""));
  set($("#dsks"), sw.dsk.map((d, i) => `<div class="adsk">
      <button class="ab ${d.tie ? "lit-amb" : ""}" data-dsktie="${i}" data-on="${d.tie ? 0 : 1}">TIE</button>
      <div class="arate"><small>Rate</small><span class="rateval">${rate(d.rate ?? 30)}</span></div>
      <button class="ab two ${d.onAir ? "lit-pgm" : ""}" data-dsk="${i}" data-on="${d.onAir ? 0 : 1}">ON AIR</button>
      <button class="ab ${d.inTransition ? "lit-pgm blink" : ""}" data-dskauto="${i}">AUTO</button></div>`).join(""));
  $("#macrosCard").hidden = !sw.macros.length;
  set($("#macros"), sw.macros.map((x) => `<button class="pbtn macro ${sw.macroRunning === x.i ? "lit-amb blink" : ""}" data-macro="${x.i}" title="Macro ${x.i + 1}"><small>${x.i + 1}</small>${esc(x.name)}</button>`).join(""));
  $("#stopMacro").hidden = sw.macroRunning == null;
  const auxSrc = sw.inputs.filter((i) => i.aux);
  $("#auxCard").hidden = !sw.aux.length;
  if (!document.activeElement?.closest?.("#aux")) set($("#aux"), sw.aux.map((src, a) => `<label class="field">Aux ${a + 1}<select data-aux="${a}">${auxSrc.map((i) => `<option value="${i.id}" ${i.id === src ? "selected" : ""}>${esc(i.long)}</option>`).join("")}</select></label>`).join(""));
}

// Buttons.
document.addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  const d = b.dataset;
  if (d.cmd) send(d.cmd, { source: Number(d.src) });
  else if (d.style) send("style", { value: Number(d.style) });
  else if (d.next) send("next", { value: (sw.me[me].nextSelection ?? 1) ^ Number(d.next) });
  else if (d.key) send("key", { keyer: Number(d.key), on: d.on === "1" });
  else if (d.dsktie) send("dskTie", { dsk: Number(d.dsktie), on: d.on === "1" });
  else if (d.dsk) send("dsk", { dsk: Number(d.dsk), on: d.on === "1" });
  else if (d.dskauto) send("dskAuto", { dsk: Number(d.dskauto) });
  else if (d.macro) send("macro", { macro: Number(d.macro) });
});
$("#cut").onclick = () => send("cut");
$("#auto").onclick = () => send("auto");
$("#ftb").onclick = () => send("ftb");
$("#stopMacro").onclick = () => send("stopMacro");
$("#rateDown").onclick = () => send("rate", { value: (sw.me[me].mixRate ?? 30) - 5 });
$("#rateUp").onclick = () => send("rate", { value: (sw.me[me].mixRate ?? 30) + 5 });
// The mix rate: click it and type seconds:frames (e.g. 0:15 or 1:00), as on the ATEM.
$("#rate").onclick = () => {
  const now = rate(sw.me[me].mixRate ?? 30);
  const v = prompt("Mix rate (seconds:frames, e.g. 0:15 or 1:00)", now);
  if (!v) return;
  const mm = /^(\d+)(?::(\d{1,2}))?$/.exec(v.trim());
  if (!mm) return note("Use seconds:frames, like 0:15.");
  send("rate", { value: Number(mm[1]) * 30 + Number(mm[2] ?? 0) });
};
$("#aux").addEventListener("change", (e) => { const s = e.target.closest("[data-aux]"); if (s) { send("aux", { aux: Number(s.dataset.aux), source: Number(s.value) }); s.blur(); } });
// Keyboard: space = CUT, Enter = AUTO, 1–9 = preview (as on many panels).
document.addEventListener("keydown", (e) => {
  if (e.target.closest("input, select, textarea") || !sw?.online) return;
  if (e.key === " ") { e.preventDefault(); send("cut"); }
  else if (e.key === "Enter") { e.preventDefault(); send("auto"); }
  else if (/^[1-9]$/.test(e.key)) { const i = order()[Number(e.key) - 1]; if (i) send(e.shiftKey ? "program" : "preview", { source: i.id }); }
});

// The T-bar: drag the knob; its rest end flips after each transition, like the real lever.
let atTop = false, dragging = false, wasIn = false, lastPos = 0;
function placeKnob(f) { const t = $("#tbar"), k = $("#tbarKnob"); k.style.top = `${(1 - f) * (t.clientHeight - k.offsetHeight)}px`; }
// Only a press on the handle moves it (not a hover, and not a click elsewhere in the bar), and it
// moves only while the button is held: a stray mouse can't run a transition.
$("#tbarKnob").addEventListener("pointerdown", (e) => {
  e.preventDefault(); e.stopPropagation();
  dragging = true; $("#tbarKnob").setPointerCapture(e.pointerId);
});
$("#tbarKnob").addEventListener("pointermove", (e) => {
  if (!dragging) return;
  if (e.pointerType === "mouse" && !(e.buttons & 1)) { endBar(); return; }
  moveBar(e);
});
const endBar = () => { dragging = false; };
for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) $("#tbarKnob").addEventListener(ev, endBar);
window.addEventListener("blur", endBar);
let lastSent = 0;
function moveBar(e) {
  const t = $("#tbar").getBoundingClientRect(), kh = $("#tbarKnob").offsetHeight;
  const f = Math.min(1, Math.max(0, 1 - (e.clientY - t.top - kh / 2) / (t.height - kh)));
  placeKnob(f);
  if (Date.now() - lastSent > 40 || f === 0 || f === 1) { lastSent = Date.now(); api("/api/switcher", { cmd: "position", me, value: atTop ? 1 - f : f }); }
}

async function status() {
  try {
    const st = await api("/api/state");
    showStatus(st);
    const op = st.operator;
    for (const k of ["macros", "aux", "hyperdeck", "autoswitch"]) document.body.classList.toggle(`deny-${k}`, !!op?.on && op.allow?.[k] === false);
  } catch { showStatus(null); }
}
status(); setInterval(status, 2000);
poll(); setInterval(poll, 200);

// Preview Transition (PREV TRANS), as on the ATEM.
$("#prevTrans").onclick = () => send("prevTrans", { on: !sw?.me?.[me]?.prevTrans });
document.addEventListener("sw:render", () => $("#prevTrans").classList.toggle("lit-amb", !!sw?.me?.[me]?.prevTrans));
// Lit = pressed, for screen readers too (not only a colour).
document.addEventListener("sw:render", () => { for (const b of document.querySelectorAll("button.ab, button.pbtn")) b.setAttribute("aria-pressed", /\blit-/.test(b.className) ? "true" : "false"); });

// ---------- HyperDeck (the recorder the ATEM records to), like ATEM Software Control's panel ----------
let hd = null;
const hms = (s) => { if (s == null) return "0:00:00"; s = Math.max(0, Math.floor(s)); return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`; };
async function hdPoll() {
  try { hd = await api("/api/hyperdeck"); } catch { hd = null; }
  $("#hdCard").hidden = !hd?.ok;
  if (!hd?.ok) return;
  const rec = hd.status === "record", playing = hd.status === "play" && hd.speed !== 0;
  $("#hdModel").textContent = hd.model || "";
  $("#hdStatus").textContent = !hd.online ? "Not answering" : rec ? "● Recording" : playing ? "Playing" : hd.status === "stopped" ? "Stopped" : hd.status ? hd.status[0].toUpperCase() + hd.status.slice(1) : "";
  $("#hdStatus").className = "pill " + (rec ? "live" : playing ? "on" : "");
  $("#hdClip").textContent = hd.clip?.recording ? "Recording a new clip" : hd.clip?.name ?? "No clip selected";
  $("#hdLenLabel").textContent = hd.clip?.recording ? "Recorded" : "Clip length";
  $("#hdRemLabel").textContent = hd.clip?.recording ? "Space left" : "Time remaining";
  $("#hdLen").textContent = hms(hd.clip?.length); $("#hdEl").textContent = hms(hd.clip?.elapsed); $("#hdRem").textContent = hms(hd.clip?.remaining);
  $("#hdRec").classList.toggle("on", rec);
  $("#hdPlayIcon").setAttribute("d", playing ? "M7 5h4v14H7zM13 5h4v14h-4z" : "M8 5l11 7-11 7z");
  $("#hdPlay").setAttribute("aria-label", playing ? "Stop" : "Play");
  $("#hdLoop").classList.toggle("on", !!hd.loop); $("#hdLoop").setAttribute("aria-pressed", String(!!hd.loop));
  $("#hdCount").textContent = `${hd.clips.length} clip${hd.clips.length === 1 ? "" : "s"}`;
  const html = hd.clips.map((c) => `<button class="hdrow ${c.id === hd.clip?.id ? "on" : ""}" data-clip="${c.id}"><span>${c.id} - ${esc(c.name)}</span><b>${hms(c.length)}</b></button>`).join("");
  set($("#hdClips"), html);
  $("#hdRecTime").textContent = hd.recordTime ? `About ${hms(hd.recordTime)} of recording space left` : "";
}
const hdSend = async (cmd, arg) => { const r = await api("/api/hyperdeck", { cmd, arg }); if (!r.ok && r.error) note(r.error); hdPoll(); };
$("#hdRec").onclick = () => {
  if (hd?.status === "record") { if (confirm("Stop recording on the HyperDeck?")) hdSend("stop"); }
  else hdSend("record");
};
$("#hdPlay").onclick = () => {
  if (hd?.status === "record") return note("It's recording. Stop recording first.");
  hdSend(hd?.status === "play" && hd.speed !== 0 ? "stop" : "play", 100);
};
$("#hdPrev").onclick = () => hdSend("prev");
$("#hdNext").onclick = () => hdSend("next");
$("#hdLoop").onclick = () => hdSend("loop", !hd?.loop);
$("#hdClips").addEventListener("click", (e) => { const b = e.target.closest("[data-clip]"); if (b) hdSend("clip", Number(b.dataset.clip)); });
hdPoll(); setInterval(hdPoll, 1000);

// ---------- Auto switch (lib/autoswitch.js on the server) ----------
let auto = null, armed = 0;
async function autoPoll() {
  try { auto = await api("/api/autoswitch"); } catch { auto = null; }
  renderAuto();
}
function renderAuto() {
  const card = $("#autoCard");
  card.hidden = !auto?.ok || !sw?.online;
  if (card.hidden) return;
  const on = auto.on, st = auto.settings;
  card.classList.toggle("on", on);
  $("#autoToggle").setAttribute("aria-pressed", String(on));
  $("#autoWord").textContent = on ? "Auto switch on" : Date.now() < armed ? "Tap again to start" : "Auto switch";
  $("#autoToggle").classList.toggle("armed", !on && Date.now() < armed);
  $("#autoStatus").textContent = auto.status || (on ? "Running" : "Off");
  $("#autoNow").textContent = auto.section ? `${auto.section}${auto.leader ? ` · ${auto.leader}` : ""}` : on ? "No section from Backstage" : "";
  for (const b of $("#autoMode").children) b.classList.toggle("on", b.dataset.v === (auto.settings?.mode ?? "full"));
  $("#autoMood").hidden = !on;
  for (const b of $("#autoMood").children) b.classList.toggle("on", b.dataset.v === (auto.mood ?? "upbeat"));
  // The live reasoning feed: why it's doing what it's doing, newest first, while it's on.
  const feed = $("#autoFeed");
  feed.hidden = !on || !(auto.feed ?? []).length;
  if (!feed.hidden) set(feed, auto.feed.map((f) => `<div class="afline"><span class="aft">${new Date(f.t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" })}</span>${esc(f.s)}</div>`).join(""));
  if ($("#autoSet").hidden) return;
  const ins = (sw?.inputs ?? []).filter((i) => i.bus && i.id >= 1 && i.id <= 40);
  const name = (id) => ins.find((i) => i.id === id)?.long || ins.find((i) => i.id === id)?.short || `Input ${id}`;
  set($("#autoInputs"), ins.map((i) => `<button type="button" data-id="${i.id}" class="${st.inputs.includes(i.id) ? "on" : ""}" aria-pressed="${st.inputs.includes(i.id)}">${esc(i.long || i.short)}</button>`).join(""));
  set($("#autoPtz"), st.inputs.map((id) => `<option value="${id}"${id === st.ptz ? " selected" : ""}>${esc(name(id))}</option>`).join(""));
  set($("#autoWide"), st.inputs.filter((id) => id !== st.ptz).map((id) => `<option value="${id}"${id === st.wide ? " selected" : ""}>${esc(name(id))}</option>`).join(""));
  if (document.activeElement !== $("#autoLyrics")) $("#autoLyrics").checked = !!st.lyrics;
  const pp = auto.propresenter ?? {};
  $("#autoLyricsState").textContent = !st.lyrics ? ""
    : !pp.host ? "Set the ProPresenter address in Setup → Backstage first."
    : pp.online ? `ProPresenter: ${pp.presentation ?? "connected"}${pp.group ? ` — ${pp.group}` : ""}`
    : "ProPresenter isn't answering (it polls only while this is on).";
  for (const b of $("#autoTrans").children) b.classList.toggle("on", b.dataset.v === st.transition);
  for (const b of $("#autoPace").children) b.classList.toggle("on", b.dataset.v === st.pace);
  if (document.activeElement !== $("#autoHold")) $("#autoHold").value = String(st.holdSeconds);
  const w = st.weights ?? {};
  const low = Object.entries(w).filter(([, v]) => v < 1);
  $("#autoWeights").hidden = !low.length;
  if (low.length) $("#autoWeightList").textContent = low.map(([k, v]) => `${name(+k)} (${Math.round(v * 100)}%)`).join(", ");
  set($("#autoPlan"), (auto.sections ?? []).length ? auto.sections.map((x) => `<div class="aprow${x.title === auto.section ? " now" : ""}"><span>${esc(x.title)}</span><span class="grow"></span>${x.leaders.length ? x.leaders.map((l) => `<span class="apl ${l.shot ? "ok" : "miss"}" title="${l.shot ? `Camera 1 goes to "${esc(l.shot)}"` : "No shot for them on camera 1: other cameras only"}">${l.shot ? "" : "! "}${esc(l.name)}</span>`).join("") : `<span class="sub">no leader: other cameras</span>`}</div>`).join("") : `<p class="sub">No order of service from Backstage yet.</p>`);
}
async function autoSave(patch) {
  const r = await api("/api/autoswitch", { settings: { ...auto.settings, ...patch } });
  if (!r.ok && r.error) note(r.error);
  autoPoll();
}
$("#autoToggle").onclick = async () => {
  if (auto?.on) { const r = await api("/api/autoswitch", { on: false }); if (!r.ok && r.error) note(r.error); return autoPoll(); }
  // Two taps to start, so it isn't turned on by accident.
  if (Date.now() > armed) { armed = Date.now() + 3000; renderAuto(); setTimeout(renderAuto, 3100); return; }
  armed = 0;
  const r = await api("/api/autoswitch", { on: true, from: "Switcher page" });
  if (!r.ok && r.error) note(r.error);
  autoPoll();
};
$("#autoMore").onclick = () => { const s = $("#autoSet"); s.hidden = !s.hidden; $("#autoMore").setAttribute("aria-expanded", String(!s.hidden)); $("#autoSet").querySelectorAll("[data-html]").forEach((e) => delete e.dataset.html); renderAuto(); };
$("#autoInputs").onclick = (e) => {
  const b = e.target.closest("button[data-id]"); if (!b) return;
  const id = +b.dataset.id;
  const had = auto.settings.inputs.includes(id);
  const inputs = had ? auto.settings.inputs.filter((x) => x !== id) : [...auto.settings.inputs, id].sort((a, z) => a - z);
  if (inputs.length < 2) { b.title = "Auto switch needs at least two cameras."; return; }
  autoSave({ inputs });
};
$("#autoPtz").onchange = (e) => autoSave({ ptz: +e.target.value });
$("#autoLyrics").onchange = (e) => autoSave({ lyrics: e.target.checked });
$("#autoWide").onchange = (e) => autoSave({ wide: +e.target.value });
$("#autoHold").onchange = (e) => autoSave({ holdSeconds: +e.target.value });
$("#autoTrans").onclick = (e) => e.target.dataset.v && autoSave({ transition: e.target.dataset.v });
$("#autoMode").onclick = (e) => e.target.dataset.v && autoSave({ mode: e.target.dataset.v });
$("#autoMood").onclick = async (e) => { if (!e.target.dataset.v) return; const r = await api("/api/autoswitch", { mood: e.target.dataset.v }); if (!r.ok && r.error) note(r.error); autoPoll(); };
$("#autoWeightReset").onclick = async () => { const r = await api("/api/autoswitch", { resetWeights: true }); if (!r.ok && r.error) note(r.error); autoPoll(); };
$("#autoPace").onclick = (e) => e.target.dataset.v && autoSave({ pace: e.target.dataset.v });
autoPoll(); setInterval(autoPoll, 1000);
