// USB joystick (Dec 8: a Thrustmaster T.16000M FCS on the booth computer). Chrome's Gamepad API
// reads any ordinary USB stick or game controller with no driver; Chrome only shows one to the page
// after a button on it is pressed. The page polls it (setInterval, not animation frames, so a hidden
// tab still stops the camera) and turns it into the same drive / zoom vectors as the on-screen pad.
//
// Roles per axis (per stick model, saved on the server: Setup → Joystick): pan, tilt, zoom, speed (the throttle:
// top speed for everything), or none. Buttons: an action each. Defaults suit a flight stick:
// X pan, Y tilt (push forward = tilt up), twist zoom, throttle speed; trigger = Track, thumb = Stop,
// the next four = the first four Shots.

export const ROLES = ["none", "pan", "tilt", "zoom", "speed", "hat"];
export const ACTIONS = { none: "Nothing", track: "Track on / off", stop: "Stop the camera", safe: "Safety marks on / off",
  nudgeLeft: "Nudge left", nudgeRight: "Nudge right", nudgeUp: "Nudge up", nudgeDown: "Nudge down", nudgeIn: "Zoom in a little", nudgeOut: "Zoom out a little",
  shot1: "Shot 1", shot2: "Shot 2", shot3: "Shot 3", shot4: "Shot 4", shot5: "Shot 5", shot6: "Shot 6", shot7: "Shot 7", shot8: "Shot 8" };

const KEY = (id) => `joy:${id}`;
const DEAD = { pan: 0.06, tilt: 0.06, zoom: 0.18 };

/** The default layout for a stick: Chrome lists a flight stick's axes as X, Y, then twist (Rz) and
 *  the throttle slider; where those land depends on the stick, so guess and let Setup correct it. */
export function defaultMap(pad) {
  const n = pad?.axes?.length ?? 2;
  const axes = Array.from({ length: n }, () => ({ role: "none", invert: false }));
  axes[0] = { role: "pan", invert: false };
  if (n > 1) axes[1] = { role: "tilt", invert: true };
  // Thrustmaster T.16000M on macOS Chrome: twist is usually axis 5, throttle axis 6; else 2 and 3.
  const twist = n > 5 ? 5 : n > 2 ? 2 : -1, slider = n > 6 ? 6 : n > 3 ? 3 : -1;
  if (twist >= 0) axes[twist] = { role: "zoom", invert: false };
  if (slider >= 0 && slider !== twist) axes[slider] = { role: "speed", invert: true };
  // The hat (the little 8-way switch on top): Chrome on a Mac usually reports it as an axis after the
  // others (axis 10 on many sticks); nudges by default.
  if (n > 9 && axes.every((a) => a.role !== "hat")) axes[9] = { role: "hat", invert: false };
  const buttons = Array.from({ length: pad?.buttons?.length ?? 0 }, (_, i) => (["track", "stop", "shot1", "shot2", "shot3", "shot4"][i] ?? "none"));
  return { axes, buttons, hat: { up: "nudgeUp", down: "nudgeDown", left: "nudgeLeft", right: "nudgeRight" } };
}
/** The settings for this stick: saved on the server (Setup → Joystick), else this browser's old
 *  settings, else the defaults. */
export function loadMap(pad, maps) {
  if (maps?.[pad.id]?.axes) return structuredClone(maps[pad.id]);
  try { const m = JSON.parse(localStorage.getItem(KEY(pad.id)) || "null"); if (m?.axes) return m; } catch {}
  return defaultMap(pad);
}

/** A hat axis: Chrome reports -1 (up) … 1 in eight steps of 2/7, and about 1.29 when centred.
 *  Returns e.g. "up", "up-right", or null. */
export function hatDir(v) {
  if (v == null || v > 1.05 || v < -1.05) return null;
  const k = Math.round((v + 1) / (2 / 7));
  return ["up", "up-right", "right", "down-right", "down", "down-left", "left", "up-left"][k] ?? null;
}

/** Beyond the dead zone, scaled back to 0..1 so the first movement past it is slow. */
const past = (v, dz) => { const a = Math.abs(v); return a <= dz ? 0 : Math.sign(v) * Math.min(1, (a - dz) / (1 - dz)); };

/** Reads one stick into { pan, tilt, zoom, speed } (pan/tilt/zoom -1..1, speed 0.15..1). */
export function readPad(pad, map) {
  const out = { pan: 0, tilt: 0, zoom: 0, speed: 1 };
  pad.axes.forEach((raw, i) => {
    const a = map.axes[i]; if (!a || a.role === "none") return;
    if (a.role === "hat") return;
    // Outside -1..1 isn't a position: a hat switch at rest reads ~1.29 (Dec 8: set to Tilt, it
    // tilted by itself). Treat it as the middle.
    if (!(Math.abs(raw) <= 1.05)) return;
    const v = (a.invert ? -raw : raw) || 0;
    if (a.role === "speed") out.speed = 0.15 + 0.85 * (v + 1) / 2; // throttle back = slow
    else out[a.role] = past(v, DEAD[a.role]);
  });
  return out;
}

/** Fine control: a gentle curve (more travel for slow moves), then the throttle as top speed. */
export const curve = (v, top) => Math.sign(v) * Math.min(1, (Math.abs(v) ** 1.8) * top);

/**
 * Starts polling. hooks: { connected(pad|null), move(vec|null), zoom(v|null), press(action), blocked() }.
 * move/zoom get null when the stick returns to the middle. Returns { stop(), pads(), map(pad) }.
 */
const HOLD = 350;
const HAT_VEC = { up: [0, 1], "up-right": [0.7, 0.7], right: [1, 0], "down-right": [0.7, -0.7], down: [0, -1], "down-left": [-0.7, -0.7], left: [-1, 0], "up-left": [-0.7, 0.7] };

export function startGamepad(hooks) {
  let idx = null, map = null, wasMove = false, wasZoom = false, prevButtons = [], prevHat = null, mapKey = "", hatHeld = null, hatSince = 0;
  const current = () => (idx == null ? null : navigator.getGamepads?.()[idx] ?? null);
  const pick = () => {
    const pads = [...(navigator.getGamepads?.() ?? [])].filter(Boolean);
    const p = pads[0] ?? null;
    if ((p?.index ?? null) !== idx) {
      idx = p?.index ?? null; map = p ? loadMap(p, hooks.maps?.()) : null; prevButtons = p ? p.buttons.map((b) => b.pressed) : [];
      mapKey = JSON.stringify(hooks.maps?.()?.[p?.id] ?? null);
      if (!p) release();
      hooks.connected?.(p);
    }
    return p;
  };
  const hatFull = (p) => { const h = map?.axes.findIndex((a) => a?.role === "hat") ?? -1; return h >= 0 ? hatDir(p.axes[h]) : null; };
  const hatNow = (p) => hatFull(p)?.split("-")[0] ?? null;
  const release = () => { if (wasMove) hooks.move?.(null); if (wasZoom) hooks.zoom?.(null); wasMove = wasZoom = false; };
  addEventListener("gamepadconnected", pick);
  addEventListener("gamepaddisconnected", () => { idx = null; pick(); });
  document.addEventListener("visibilitychange", () => { if (document.hidden) release(); });
  const timer = setInterval(() => {
    const p = pick();
    // Settings changed in Setup (on any computer): use them.
    if (p) { const k = JSON.stringify(hooks.maps?.()?.[p.id] ?? null); if (k !== mapKey) { mapKey = k; map = loadMap(p, hooks.maps?.()); } }
    if (!p || document.hidden || hooks.blocked?.()) { release(); if (p) { prevButtons = p.buttons.map((b) => b.pressed); prevHat = hatNow(p); } return; } // held while paused: don't fire on resume
    const r = readPad(p, map);
    let pan = curve(r.pan, r.speed), tilt = curve(r.tilt, r.speed);
    const zoom = Math.sign(r.zoom) * Math.min(1, Math.abs(r.zoom) * (0.35 + 0.65 * r.speed));
    // The hat (Dec 8, user): a tap nudges (below); held for HOLD ms it keeps moving that way, at a
    // steady medium speed scaled by the throttle, until let go. Only directions set to a nudge.
    const hd = hatFull(p);
    if (hd !== hatHeld) { hatHeld = hd; hatSince = Date.now(); }
    if (hd && !pan && !tilt && Date.now() - hatSince >= HOLD) {
      const v = HAT_VEC[hd], parts = hd.split("-");
      if (parts.every((x) => String(map.hat?.[x] ?? "").startsWith("nudge"))) { pan = v[0] * 0.45 * r.speed; tilt = v[1] * 0.45 * r.speed; }
    }
    if (pan || tilt) { hooks.move?.({ pan, tilt }); wasMove = true; } else if (wasMove) { hooks.move?.(null); wasMove = false; }
    if (zoom) { hooks.zoom?.(zoom); wasZoom = true; } else if (wasZoom) { hooks.zoom?.(null); wasZoom = false; }
    p.buttons.forEach((b, i) => { if (b.pressed && !prevButtons[i]) { const act = map.buttons[i] ?? "none"; if (act !== "none") hooks.press?.(act, i); } });
    prevButtons = p.buttons.map((b) => b.pressed);
    // The hat: each new direction is one press (diagonals count as their first half: up-right = up).
    const dir = hatNow(p);
    if (dir && dir !== prevHat) { const act = map.hat?.[dir] ?? "none"; if (act !== "none") hooks.press?.(act, `hat-${dir}`); }
    prevHat = dir;
  }, 33);
  return {
    stop() { clearInterval(timer); release(); },
    pad: current,
    get map() { return map; },
  };
}
