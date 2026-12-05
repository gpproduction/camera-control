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
const note = (t) => { $("#swNote").textContent = t; clearTimeout(note.t); note.t = setTimeout(() => { $("#swNote").textContent = ""; }, 4000); };
const set = (el, html) => { if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; } };
const rate = (f) => `${Math.floor(f / 30)}:${String(f % 30).padStart(2, "0")}`;

async function poll() {
  if (busy) return;
  busy = true;
  try { sw = await api("/api/switcher"); render(); } catch { sw = null; render(); }
  finally { busy = false; }
}

function render() {
  const off = !sw?.ok || !sw.online;
  $("#swOff").hidden = !off;
  $("#swOff").textContent = !sw ? "Camera Control isn't answering." : !sw.ok ? sw.error : "The ATEM isn't answering. Check Setup → ATEM.";
  $("#swPanel").hidden = off;
  $("#swProduct").textContent = sw?.product || "ATEM";
  if (off) return;
  const m = sw.me[me] ?? {};
  const bus = sw.inputs.filter((i) => i.bus);
  const row = (sel, cls, cmd) => bus.map((i) => `<button class="pbtn ${i.id === sel ? cls : ""}" data-cmd="${cmd}" data-src="${i.id}" title="${esc(i.long)}">${esc(i.short)}</button>`).join("");
  set($("#busProgram"), row(m.program, "lit-pgm", "program"));
  set($("#busPreview"), row(m.preview, "lit-pvw", "preview"));
  set($("#styles"), [[0, "MIX"], [1, "DIP"], [2, "WIPE"], [3, "DVE"]].map(([id, n]) => `<button class="pbtn small ${m.style === id ? "lit-amb" : ""}" data-style="${id}">${n}</button>`).join(""));
  $("#auto").classList.toggle("lit-pgm", m.inTransition);
  $("#ftb").classList.toggle("lit-pgm", m.ftbBlack || m.ftbInTransition);
  $("#ftb").classList.toggle("blink", m.ftbBlack);
  $("#rate").textContent = rate(m.mixRate ?? 30);
  if (!dragging) placeKnob(m.inTransition ? (atTop ? 1 - m.position : m.position) : (atTop ? 1 : 0));
  if (wasIn && !m.inTransition && lastPos > 0.5) atTop = !atTop; // the T-bar's rest end flips after a transition
  wasIn = m.inTransition; lastPos = m.inTransition ? m.position : 0;
  // Keys: what the next transition takes, keys on air, downstream keys.
  const sel = m.nextSelection ?? 1;
  const keys = m.keys ?? [];
  const keyHtml = (keys.length ? `<div class="keyrow"><small>Next transition takes</small>
      <button class="pbtn small ${sel & 1 ? "lit-amb" : ""}" data-next="1">BKGD</button>
      ${keys.map((_, k) => `<button class="pbtn small ${sel & (2 << k) ? "lit-amb" : ""}" data-next="${2 << k}">KEY ${k + 1}</button>`).join("")}</div>
    <div class="keyrow"><small>On air</small>${keys.map((on, k) => `<button class="pbtn small ${on ? "lit-pgm" : ""}" data-key="${k}" data-on="${on ? 0 : 1}">KEY ${k + 1}</button>`).join("")}</div>` : "")
    + sw.dsk.map((d, i) => `<div class="keyrow"><small>DSK ${i + 1}</small>
      <button class="pbtn small ${d.tie ? "lit-amb" : ""}" data-dsktie="${i}" data-on="${d.tie ? 0 : 1}">TIE</button>
      <button class="pbtn small ${d.onAir ? "lit-pgm" : ""}" data-dsk="${i}" data-on="${d.onAir ? 0 : 1}">CUT</button>
      <button class="pbtn small ${d.inTransition ? "lit-pgm blink" : ""}" data-dskauto="${i}">AUTO</button></div>`).join("");
  $("#keysCard").hidden = !keyHtml;
  set($("#keys"), keyHtml);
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
$("#aux").addEventListener("change", (e) => { const s = e.target.closest("[data-aux]"); if (s) { send("aux", { aux: Number(s.dataset.aux), source: Number(s.value) }); s.blur(); } });
// Keyboard: space = CUT, Enter = AUTO, 1–9 = preview (as on many panels).
document.addEventListener("keydown", (e) => {
  if (e.target.closest("input, select, textarea") || !sw?.online) return;
  if (e.key === " ") { e.preventDefault(); send("cut"); }
  else if (e.key === "Enter") { e.preventDefault(); send("auto"); }
  else if (/^[1-9]$/.test(e.key)) { const i = sw.inputs.filter((x) => x.bus && x.id >= 1 && x.id <= 999)[Number(e.key) - 1]; if (i) send(e.shiftKey ? "program" : "preview", { source: i.id }); }
});

// The T-bar: drag the knob; its rest end flips after each transition, like the real lever.
let atTop = false, dragging = false, wasIn = false, lastPos = 0;
function placeKnob(f) { const t = $("#tbar"), k = $("#tbarKnob"); k.style.top = `${(1 - f) * (t.clientHeight - k.offsetHeight)}px`; }
$("#tbar").addEventListener("pointerdown", (e) => { dragging = true; $("#tbar").setPointerCapture(e.pointerId); moveBar(e); });
$("#tbar").addEventListener("pointermove", (e) => { if (dragging) moveBar(e); });
const endBar = () => { dragging = false; };
$("#tbar").addEventListener("pointerup", endBar); $("#tbar").addEventListener("pointercancel", endBar);
let lastSent = 0;
function moveBar(e) {
  const t = $("#tbar").getBoundingClientRect(), kh = $("#tbarKnob").offsetHeight;
  const f = Math.min(1, Math.max(0, 1 - (e.clientY - t.top - kh / 2) / (t.height - kh)));
  placeKnob(f);
  if (Date.now() - lastSent > 40 || f === 0 || f === 1) { lastSent = Date.now(); api("/api/switcher", { cmd: "position", me, value: atTop ? 1 - f : f }); }
}

async function status() { try { showStatus(await api("/api/state")); } catch { showStatus(null); } }
status(); setInterval(status, 2000);
poll(); setInterval(poll, 200);
