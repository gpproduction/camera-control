// Joystick setup (Dec 8, user: "a way to assign button controls, with a diagram of the joystick
// buttons to select"). Used by Setup → Joystick and by the Joystick chip on Camera Control. Shows a
// drawing of the stick (Thrustmaster T.16000M FCS layout; other sticks get numbered buttons),
// lights each button while it's pressed, and lets you click a button to choose what it does.
// The axes (stick, twist, throttle, hat) are listed under it with live bars. Settings are saved on
// the Camera Control server per joystick model (POST /api/joysticks), so every computer shares them.

import { esc } from "./client.js";
import { ROLES, ACTIONS, defaultMap, hatDir } from "./gamepad.js";

const ROLE_NAMES = { none: "Nothing", pan: "Pan", tilt: "Tilt", zoom: "Zoom", speed: "Top speed (throttle)", hat: "Hat switch: tap nudges, hold moves" };
const short = (a) => ({ none: "", track: "Track", stop: "Stop", safe: "Safe marks", nudgeLeft: "Nudge ←", nudgeRight: "Nudge →", nudgeUp: "Nudge ↑", nudgeDown: "Nudge ↓", nudgeIn: "Zoom in a bit", nudgeOut: "Zoom out a bit" }[a] ?? (a.startsWith("shot") ? `Shot ${a.slice(4)}` : a));
const isT16000 = (pad) => /16000|b10a/i.test(pad?.id ?? "");

// The T.16000M FCS, drawn from above: the grip with its trigger, three head buttons and hat; the base
// with six buttons on each side and the throttle slider. Numbers are Thrustmaster's; pressing a
// button lights its circle, which is the real check.
const T16000 = {
  head: [{ i: 0, x: 170, y: 250, label: "Trigger", trigger: true }, { i: 1, x: 170, y: 150 }, { i: 2, x: 118, y: 112 }, { i: 3, x: 222, y: 112 }],
  base: [[4, 365, 112], [5, 425, 112], [6, 485, 112], [9, 365, 192], [8, 425, 192], [7, 485, 192],
         [12, 545, 112], [11, 605, 112], [10, 665, 112], [13, 545, 192], [14, 605, 192], [15, 665, 192]],
};

function diagram(pad, map, sel) {
  const btn = (i, x, y, extra = "") => {
    const act = map.buttons[i] ?? "none";
    return `<g class="jb${sel === i ? " sel" : ""}${act !== "none" ? " set" : ""}" data-btn="${i}" tabindex="0" role="button" aria-label="Button ${i + 1}: ${esc(ACTIONS[act] ?? act)}">
      <circle cx="${x}" cy="${y}" r="19"/><text x="${x}" y="${y + 6}" class="n">${i + 1}</text>
      <text x="${x}" y="${y + 38}" class="a">${esc(short(act))}</text>${extra}</g>`;
  };
  if (!isT16000(pad)) {
    const cols = 8, cells = pad.buttons.map((_, i) => btn(i, 60 + (i % cols) * 80, 50 + Math.floor(i / cols) * 90)).join("");
    return `<svg viewBox="0 0 680 ${60 + Math.ceil(pad.buttons.length / cols) * 90}" class="joydiag">${cells}</svg>`;
  }
  const hatAxis = map.axes.findIndex((a) => a?.role === "hat");
  const hat = ["up", "right", "down", "left"].map((d, k) => {
    const [dx, dy] = [[0, -1], [1, 0], [0, 1], [-1, 0]][k], act = map.hat?.[d] ?? "none";
    return `<g class="jh${sel === `hat-${d}` ? " sel" : ""}${act !== "none" ? " set" : ""}" data-hat="${d}" tabindex="0" role="button" aria-label="Hat ${d}: ${esc(ACTIONS[act] ?? act)}">
      <path d="M${170 + dx * 6} ${55 + dy * 6} l${dx * 16 - dy * 9} ${dy * 16 - dx * 9} l${dy * 18} ${dx * 18} z"/></g>`;
  }).join("");
  return `<svg viewBox="0 0 720 300" class="joydiag" aria-label="Thrustmaster T.16000M buttons">
    <text x="170" y="22" class="cap">Grip (from above)</text>
    <path class="body" d="M95 80 Q95 40 170 36 Q245 40 245 80 L240 200 Q235 232 170 236 Q105 232 100 200 Z"/>
    <g class="jhat"><circle cx="170" cy="55" r="7" class="hub"/>${hat}<text x="200" y="38" class="a left">${hatAxis < 0 ? "Hat: set an axis to “Hat” below" : "Hat"}</text></g>
    ${T16000.head.map((b) => btn(b.i, b.x, b.y, b.trigger ? `<text x="${b.x}" y="${b.y - 24}" class="a">Trigger (front)</text>` : "")).join("")}
    <text x="515" y="22" class="cap">Base</text>
    <rect class="body" x="320" y="62" width="390" height="196" rx="26"/>
    <rect class="slot" x="332" y="84" width="8" height="152" rx="4"/><text x="336" y="284" class="a">Throttle</text>
    ${T16000.base.map(([i, x, y]) => btn(i, x, y)).join("")}
  </svg>`;
}

/** Mounts the setup UI in `root`. opts: { maps() → server maps, save(id, map), readOnly } */
export function mountJoySetup(root, { maps, save, readOnly = false }) {
  let pad = null, map = null, sel = null, drawnFor = "";
  root.innerHTML = `<p class="muted jstatus"></p><div class="joywrap"><div class="joyleft"></div><div class="joyedit"></div></div>
    <p class="label">Stick, twist and throttle <span class="sub">move each to see its line</span></p><div class="joyaxes"></div>
    ${readOnly ? "" : `<div class="row"><button class="pillbtn jreset">Use the defaults</button></div>`}`;
  const $ = (s) => root.querySelector(s);
  const current = () => [...(navigator.getGamepads?.() ?? [])].find(Boolean) ?? null;
  const commit = async (m) => { map = m; draw(); if (!readOnly) await save(pad.id, m); };
  function editor() {
    if (!pad || sel == null) return `<p class="sub">Click a button on the drawing, or press it on the stick, to choose what it does.</p>`;
    const isHat = String(sel).startsWith("hat-"), d = isHat ? sel.slice(4) : null;
    const cur = isHat ? (map.hat?.[d] ?? "none") : (map.buttons[sel] ?? "none");
    return `<p class="label">${isHat ? `Hat ${{ up: "up", down: "down", left: "left", right: "right" }[d]}` : `Button ${sel + 1}`}</p>
      <select class="jact"${readOnly ? " disabled" : ""}>${Object.entries(ACTIONS).map(([k, v]) => `<option value="${k}"${cur === k ? " selected" : ""}>${esc(v)}</option>`).join("")}</select>
      ${readOnly ? `<p class="sub">Change this in Setup → Joystick.</p>` : ""}`;
  }
  function draw() {
    if (!pad) { $(".jstatus").textContent = "Press any button on the joystick plugged into this computer. Chrome only shows a joystick to a page after one of its buttons is pressed."; $(".joyleft").innerHTML = ""; $(".joyedit").innerHTML = ""; $(".joyaxes").innerHTML = ""; return; }
    $(".jstatus").textContent = `${pad.id.replace(/\s*\(.*$/, "")}: ${pad.buttons.length} buttons, ${pad.axes.length} axes.${isT16000(pad) ? " Press a button to check it's where the drawing shows." : ""}`;
    $(".joyleft").innerHTML = diagram(pad, map, sel);
    $(".joyedit").innerHTML = editor();
    $(".joyaxes").innerHTML = pad.axes.map((_, i) => `<div class="joyaxis"><span class="sub">${i + 1}</span><div class="joybar"><i data-axis="${i}"></i></div>
      <select data-role="${i}" aria-label="Axis ${i + 1} does"${readOnly ? " disabled" : ""}>${ROLES.map((r) => `<option value="${r}"${map.axes[i]?.role === r ? " selected" : ""}>${ROLE_NAMES[r]}</option>`).join("")}</select>
      <label class="check"><span>Reverse</span><input type="checkbox" data-invert="${i}"${map.axes[i]?.invert ? " checked" : ""}${readOnly ? " disabled" : ""}></label></div>`).join("");
  }
  let prev = [];
  function tick() {
    const p = current();
    if ((p?.id ?? "") !== drawnFor || (p && !pad)) {
      pad = p; drawnFor = p?.id ?? ""; sel = null;
      map = p ? structuredClone(maps()?.[p.id] ?? defaultMap(p)) : null;
      draw();
    }
    if (!p) return;
    pad = p;
    p.axes.forEach((v, i) => { const row = root.querySelector(`[data-axis="${i}"]`)?.closest(".joyaxis"); if (row) row.classList.toggle("looks-hat", Math.abs(v) > 1.05 && map.axes[i]?.role !== "hat"); });
    p.axes.forEach((v, i) => { const el = root.querySelector(`[data-axis="${i}"]`); if (el) { const c = Math.max(-1, Math.min(1, v)); el.style.left = `${Math.min(50, 50 + c * 50)}%`; el.style.width = `${Math.abs(c) * 50}%`; } });
    p.buttons.forEach((b, i) => {
      root.querySelector(`.jb[data-btn="${i}"]`)?.classList.toggle("on", b.pressed);
      if (b.pressed && !prev[i] && sel !== i) { sel = i; root.querySelector(".joyleft").innerHTML = diagram(pad, map, sel); $(".joyedit").innerHTML = editor(); }
    });
    prev = p.buttons.map((b) => b.pressed);
    const h = map.axes.findIndex((a) => a?.role === "hat"), dir = h >= 0 ? hatDir(p.axes[h]) : null;
    root.querySelectorAll(".jh").forEach((el) => el.classList.toggle("on", !!dir && dir.includes(el.dataset.hat)));
  }
  root.addEventListener("click", (e) => {
    const b = e.target.closest(".jb, .jh"); if (!b || !pad) return;
    sel = b.dataset.btn != null ? Number(b.dataset.btn) : `hat-${b.dataset.hat}`;
    root.querySelector(".joyleft").innerHTML = diagram(pad, map, sel); $(".joyedit").innerHTML = editor();
    root.querySelector(".jact")?.focus();
  });
  root.addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === " ") && e.target.closest(".jb, .jh")) { e.preventDefault(); e.target.closest(".jb, .jh").dispatchEvent(new MouseEvent("click", { bubbles: true })); } });
  root.addEventListener("change", (e) => {
    if (!pad || readOnly) return;
    const t = e.target, m = structuredClone(map);
    if (t.classList.contains("jact")) { if (String(sel).startsWith("hat-")) m.hat = { ...(m.hat ?? {}), [sel.slice(4)]: t.value }; else m.buttons[sel] = t.value; }
    if (t.dataset.role != null) m.axes[t.dataset.role] = { ...(m.axes[t.dataset.role] ?? {}), role: t.value };
    if (t.dataset.invert != null) m.axes[t.dataset.invert] = { ...(m.axes[t.dataset.invert] ?? {}), invert: t.checked };
    commit(m);
  });
  root.querySelector(".jreset")?.addEventListener("click", () => { if (pad) { sel = null; commit(defaultMap(pad)); } });
  const timer = setInterval(tick, 50);
  tick();
  return { stop: () => clearInterval(timer) };
}
