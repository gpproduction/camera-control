// Bitfocus Companion module for Camera Control (GrowPoint Production).
//
// Buttons for the PTZ cameras that Camera Control runs: go to a shot, follow a person found by
// Stage Scan (an open Operate page finds them even if they moved), the camera's tracking on and
// off, shot size, Tilt Lock, hold-to-move and hold-to-zoom, Home, Focus and colour Looks.
// Feedbacks light buttons for tracking, who's being followed, the current shot and Live/Next.
// It only talks to the Camera Control server; Camera Control keeps its own rules (it asks
// before moving a camera that's on Live, unless the button says "Move even if Live").

import { InstanceBase, InstanceStatus, runEntrypoint, combineRgb } from "@companion-module/base";
import { CameraControl } from "./api.js";

const RED = combineRgb(239, 65, 54), GREEN = combineRgb(108, 203, 106), DARK_GREEN = combineRgb(23, 74, 46);
const BLUE = combineRgb(124, 194, 238), BLACK = combineRgb(0, 0, 0), WHITE = combineRgb(255, 255, 255), GREY = combineRgb(38, 38, 38);
const SIZES = [{ id: "close", label: "Close (shoulders up)" }, { id: "mediumshot", label: "Medium" }, { id: "longshot", label: "Full" }, { id: "dynamic", label: "Keep zoom" }];
const DIRS = { up: [0, 1], down: [0, -1], left: [-1, 0], right: [1, 0], "up-left": [-1, 1], "up-right": [1, 1], "down-left": [-1, -1], "down-right": [1, -1] };
const ARROWS = { up: "⬆", down: "⬇", left: "⬅", right: "➡", "up-left": "⬉", "up-right": "⬈", "down-left": "⬋", "down-right": "⬊" };
const isPerson = (s) => s.kind !== "move" && (!!(s.person || s.look || (s.scanned && s.kind !== "two")) || s.kind === "two");

class CameraControlInstance extends InstanceBase {
  async init(config) {
    this.config = config;
    this.state = null;
    this.shape = ""; // cameras + shots + looks, to know when to rebuild the definitions
    this.holds = new Map(); // camera id -> { timer, vec } while a move/zoom button is held
    this.start();
  }

  async destroy() {
    clearTimeout(this.pollTimer);
    for (const h of this.holds.values()) clearInterval(h.timer);
    this.holds.clear();
  }

  async configUpdated(config) {
    this.config = config;
    await this.destroy();
    this.start();
  }

  getConfigFields() {
    return [
      { type: "static-text", id: "info", width: 12, label: "Camera Control", value: "The address of the Mac running Camera Control (127.0.0.1 if Companion runs on the same Mac), its port (8080), and the access password set in Camera Control's Setup → Access (or the access key). Leave the password empty if Camera Control only allows this Mac." },
      { type: "textinput", id: "host", label: "Address", width: 6, default: "127.0.0.1" },
      { type: "number", id: "port", label: "Port", width: 3, default: 8080, min: 1, max: 65535 },
      { type: "textinput", id: "secret", label: "Access password or key", width: 9, default: "" },
      { type: "number", id: "poll", label: "Refresh every (ms)", width: 3, default: 700, min: 250, max: 5000 },
    ];
  }

  // ---------- connection and state ----------

  start() {
    const c = this.config ?? {};
    this.api = new CameraControl({ host: c.host || "127.0.0.1", port: c.port || 8080, secret: c.secret, log: (lvl, m) => this.log(lvl, m) });
    this.connected = false;
    this.updateStatus(InstanceStatus.Connecting);
    this.defineAll(); // empty definitions until the first state arrives
    this.poll();
  }

  async poll() {
    clearTimeout(this.pollTimer);
    try {
      if (!this.connected) { await this.api.connect(); this.connected = true; }
      this.state = await this.api.get("/api/state");
      const down = this.state.cameras.filter((x) => !x.online).map((x) => x.name);
      this.updateStatus(down.length ? InstanceStatus.UnknownWarning : InstanceStatus.Ok, down.length ? `${down.join(", ")} not answering` : undefined);
      const shape = JSON.stringify(this.state.cameras.map((x) => [x.id, x.name, x.shots.map((s) => [s.name, isPerson(s), s.kind]), (x.looks ?? []).map((l) => l.name)]));
      if (shape !== this.shape) { this.shape = shape; this.defineAll(); }
      this.updateVariables();
      this.checkFeedbacks();
    } catch (e) {
      if (this.connected || !this.lastError || this.lastError !== e.message) this.log("warn", `Camera Control: ${e.message}`);
      this.lastError = e.message;
      this.connected = false;
      this.updateStatus(/password|key/i.test(e.message) ? InstanceStatus.AuthenticationFailure : InstanceStatus.ConnectionFailure, e.message);
    }
    this.pollTimer = setTimeout(() => this.poll(), Math.max(250, this.config?.poll || 700));
  }

  cams() { return this.state?.cameras ?? []; }
  cam(id) { const cs = this.cams(); return cs.find((x) => x.id === id) ?? cs[0]; }
  async send(path, body) {
    try { return await this.api.post(path, body); }
    catch (e) { if (e.auth) this.connected = false; this.log("warn", e.message); return { ok: false }; }
  }

  // ---------- definitions (rebuilt when cameras, shots or looks change) ----------

  defineAll() {
    const cams = this.cams();
    const camChoices = cams.length ? cams.map((x) => ({ id: x.id, label: x.name })) : [{ id: "", label: "(first camera)" }];
    const camOpt = { type: "dropdown", id: "cam", label: "Camera", choices: camChoices, default: camChoices[0].id };
    const allShots = [...new Set(cams.flatMap((x) => x.shots.map((s) => s.name)))];
    const people = [...new Set(cams.flatMap((x) => x.shots.filter(isPerson).map((s) => s.name)))];
    const looks = [...new Set(cams.flatMap((x) => (x.looks ?? []).map((l) => l.name)))];
    const moves = [...new Set(cams.flatMap((x) => x.shots.filter((s) => s.kind === "move").map((s) => s.name)))];
    const pick = (list, empty) => (list.length ? list.map((n) => ({ id: n, label: n })) : [{ id: "", label: empty }]);
    const shotOpt = { type: "dropdown", id: "shot", label: "Shot", choices: pick(allShots, "(no shots yet)"), default: allShots[0] ?? "", allowCustom: true };
    const personOpt = { type: "dropdown", id: "shot", label: "Person", choices: pick(people, "(run a Stage Scan first)"), default: people[0] ?? "", allowCustom: true };
    const liveOpt = { type: "checkbox", id: "allowLive", label: "Move even if Live", default: false };
    const moveOpt = { type: "dropdown", id: "move", label: "Moving shot", choices: pick(moves, "(save a moving shot first)"), default: moves[0] ?? "", allowCustom: true };
    const c = (o) => this.cam(o.cam);

    this.setActionDefinitions({
      go: { name: "Go to a shot", options: [camOpt, shotOpt, liveOpt], callback: async ({ options: o }) => {
        const k = c(o); if (!k) return;
        if (k.tracking) await this.send(`/api/cam/${k.id}/tracking`, { on: false, allowLive: o.allowLive });
        await this.send(`/api/cam/${k.id}/shot/recall`, { name: o.shot, allowLive: o.allowLive });
      } },
      follow: { name: "Follow a person (finds them if they moved)", options: [camOpt, personOpt, liveOpt], callback: async ({ options: o }) => {
        const k = c(o); if (!k) return;
        await this.send(`/api/cam/${k.id}/request`, { kind: "follow", name: o.shot, allowLive: o.allowLive, from: "Companion" });
      } },
      track: { name: "Tracking on / off", options: [camOpt, { type: "dropdown", id: "mode", label: "Do", choices: [{ id: "toggle", label: "Toggle" }, { id: "on", label: "Track" }, { id: "off", label: "Stop tracking" }], default: "toggle" }, liveOpt], callback: async ({ options: o }) => {
        const k = c(o); if (!k) return;
        const on = o.mode === "toggle" ? !k.tracking : o.mode === "on";
        if (on && k.closeMode) await this.send(`/api/cam/${k.id}/request`, { kind: "close", allowLive: o.allowLive, from: "Companion" });
        else await this.send(`/api/cam/${k.id}/tracking`, { on, allowLive: o.allowLive });
      } },
      size: { name: "Tracking shot size", options: [camOpt, { type: "dropdown", id: "size", label: "Size", choices: SIZES, default: "mediumshot" }, liveOpt], callback: async ({ options: o }) => {
        const k = c(o); if (!k) return;
        const close = o.size === "close";
        await this.send(`/api/cam/${k.id}/close-mode`, { on: close });
        if (close) { if (k.tracking) await this.send(`/api/cam/${k.id}/request`, { kind: "close", allowLive: o.allowLive, from: "Companion" }); }
        else await this.send(`/api/cam/${k.id}/track-settings`, { trackingZoomLevel: o.size });
      } },
      tilt_lock: { name: "Tilt Lock", options: [camOpt, { type: "dropdown", id: "mode", label: "Do", choices: [{ id: "toggle", label: "Toggle" }, { id: "on", label: "On" }, { id: "off", label: "Off" }], default: "toggle" }], callback: async ({ options: o }) => {
        const k = c(o); if (!k) return;
        const on = o.mode === "toggle" ? k.tiltLock !== "on" : o.mode === "on";
        await this.send(`/api/cam/${k.id}/track-settings`, { tiltLock: on ? "on" : "off" });
      } },
      move_start: { name: "Move (start, while held)", options: [camOpt, { type: "dropdown", id: "dir", label: "Direction", choices: Object.keys(DIRS).map((d) => ({ id: d, label: d })), default: "up" }, { type: "number", id: "speed", label: "Speed (0.1 slow to 1 fast)", default: 0.5, min: 0.05, max: 1, step: 0.05, range: true }, liveOpt], callback: async ({ options: o }) => {
        const k = c(o); if (!k) return;
        if (k.tracking) await this.send(`/api/cam/${k.id}/tracking`, { on: false, allowLive: o.allowLive });
        const [x, y] = DIRS[o.dir] ?? [0, 0], v = Math.min(1, Math.max(0.05, Number(o.speed) || 0.5)) ** 2; // gentle at low speeds, like the joystick
        this.hold(k.id, "drive", { pan: x * v, tilt: y * v, allowLive: o.allowLive });
      } },
      move_stop: { name: "Move (stop, on release)", options: [camOpt], callback: async ({ options: o }) => { const k = c(o); if (k) await this.release(k.id, "drive", { pan: 0, tilt: 0 }); } },
      zoom_start: { name: "Zoom (start, while held)", options: [camOpt, { type: "dropdown", id: "dir", label: "Zoom", choices: [{ id: "in", label: "In" }, { id: "out", label: "Out" }], default: "in" }, { type: "number", id: "speed", label: "Speed (0.1 slow to 1 fast)", default: 0.5, min: 0.05, max: 1, step: 0.05, range: true }, liveOpt], callback: async ({ options: o }) => {
        const k = c(o); if (!k) return;
        this.hold(k.id, "zoom", { v: (o.dir === "out" ? -1 : 1) * Math.min(1, Math.max(0.05, Number(o.speed) || 0.5)), allowLive: o.allowLive });
      } },
      zoom_stop: { name: "Zoom (stop, on release)", options: [camOpt], callback: async ({ options: o }) => { const k = c(o); if (k) await this.release(k.id, "zoom", { v: 0 }); } },
      home: { name: "Home", options: [camOpt, liveOpt], callback: async ({ options: o }) => {
        const k = c(o); if (!k) return;
        if (k.tracking) await this.send(`/api/cam/${k.id}/tracking`, { on: false, allowLive: o.allowLive });
        await this.send(`/api/cam/${k.id}/home`, { allowLive: o.allowLive });
      } },
      focus: { name: "Focus once (autofocus)", options: [camOpt], callback: async ({ options: o }) => { const k = c(o); if (k) await this.send(`/api/cam/${k.id}/focus`, {}); } },
      look: { name: "Apply a colour Look (Match Color)", options: [camOpt, { type: "dropdown", id: "look", label: "Look", choices: pick(looks, "(save a Look in Match Color)"), default: looks[0] ?? "", allowCustom: true }, liveOpt], callback: async ({ options: o }) => {
        const k = c(o); if (k) await this.send(`/api/cam/${k.id}/look/apply`, { name: o.look, allowLive: o.allowLive });
      } },
      mshot_run: { name: "Moving shot: run", options: [camOpt, moveOpt, { type: "dropdown", id: "way", label: "Direction", choices: [{ id: "fwd", label: "Position 1 → 2" }, { id: "back", label: "Position 2 → 1" }, { id: "toggle", label: "Run, or stop if running" }], default: "fwd" }, liveOpt], callback: async ({ options: o }) => {
        const k = c(o); if (!k) return;
        if (o.way === "toggle" && k.moving?.name === o.move) return void (await this.send(`/api/cam/${k.id}/move/stop`, {}));
        await this.send(`/api/cam/${k.id}/move/run`, { name: o.move, reverse: o.way === "back", allowLive: o.allowLive });
      } },
      mshot_stop: { name: "Moving shot: stop", options: [camOpt], callback: async ({ options: o }) => { const k = c(o); if (k) await this.send(`/api/cam/${k.id}/move/stop`, {}); } },
      mshot_time: { name: "Moving shot: set how long it takes", options: [camOpt, moveOpt, { type: "number", id: "seconds", label: "Seconds", default: 20, min: -600, max: 600 }, { type: "dropdown", id: "how", label: "How", choices: [{ id: "set", label: "Set to" }, { id: "add", label: "Add (a negative number makes it faster)" }], default: "set" }], callback: async ({ options: o }) => {
        const k = c(o); if (!k) return;
        const now = k.shots.find((s) => s.name === o.move)?.seconds ?? 20;
        await this.send(`/api/cam/${k.id}/move/speed`, { name: o.move, seconds: o.how === "add" ? now + Number(o.seconds) : Number(o.seconds) });
      } },
      live_guard: { name: "Ask before moving while Live", options: [camOpt, { type: "dropdown", id: "mode", label: "Do", choices: [{ id: "toggle", label: "Toggle" }, { id: "on", label: "On" }, { id: "off", label: "Off" }], default: "toggle" }], callback: async ({ options: o }) => {
        const k = c(o); if (!k) return;
        const on = o.mode === "toggle" ? k.liveGuard === false : o.mode === "on";
        await this.send(`/api/cam/${k.id}/live-guard`, { on });
      } },
    });

    this.setFeedbackDefinitions({
      tracking: { type: "boolean", name: "Camera is tracking", defaultStyle: { bgcolor: GREEN, color: BLACK }, options: [camOpt], callback: ({ options: o }) => !!c(o)?.tracking },
      following: { type: "boolean", name: "Following this person", defaultStyle: { bgcolor: DARK_GREEN, color: WHITE }, options: [camOpt, personOpt], callback: ({ options: o }) => { const k = c(o); return !!k?.tracking && k.following === o.shot; } },
      current_shot: { type: "boolean", name: "This is the shot the camera went to last", defaultStyle: { bgcolor: BLUE, color: BLACK }, options: [camOpt, shotOpt], callback: ({ options: o }) => c(o)?.lastShot === o.shot },
      live: { type: "boolean", name: "Camera is on Live (ATEM program)", defaultStyle: { bgcolor: RED, color: WHITE }, options: [camOpt], callback: ({ options: o }) => !!c(o)?.live },
      next: { type: "boolean", name: "Camera is on Next (ATEM preview)", defaultStyle: { bgcolor: GREEN, color: BLACK }, options: [camOpt], callback: ({ options: o }) => !!c(o)?.preview && !c(o)?.live },
      size: { type: "boolean", name: "Tracking shot size is", defaultStyle: { bgcolor: BLUE, color: BLACK }, options: [camOpt, { type: "dropdown", id: "size", label: "Size", choices: SIZES, default: "mediumshot" }], callback: ({ options: o }) => c(o)?.trackSize === o.size },
      tilt_lock: { type: "boolean", name: "Tilt Lock is on", defaultStyle: { bgcolor: BLUE, color: BLACK }, options: [camOpt], callback: ({ options: o }) => c(o)?.tiltLock === "on" },
      moving: { type: "boolean", name: "Moving shot is running", defaultStyle: { bgcolor: GREEN, color: BLACK }, options: [camOpt, moveOpt], callback: ({ options: o }) => c(o)?.moving?.name === o.move },
      offline: { type: "boolean", name: "Camera not answering", defaultStyle: { bgcolor: GREY, color: combineRgb(255, 107, 94) }, options: [camOpt], callback: ({ options: o }) => !!c(o) && !c(o).online },
    });

    const vars = [
      { variableId: "atem_live", name: "ATEM: input on Live (name)" },
      { variableId: "atem_next", name: "ATEM: input on Next (name)" },
    ];
    cams.forEach((x, i) => {
      const n = i + 1;
      vars.push(
        { variableId: `c${n}_name`, name: `Camera ${n}: name` },
        { variableId: `c${n}_tracking`, name: `Camera ${n}: tracking (On/Off)` },
        { variableId: `c${n}_following`, name: `Camera ${n}: who's being followed` },
        { variableId: `c${n}_shot`, name: `Camera ${n}: last shot` },
        { variableId: `c${n}_tally`, name: `Camera ${n}: LIVE / NEXT / (blank)` },
        { variableId: `c${n}_size`, name: `Camera ${n}: tracking size` },
        { variableId: `c${n}_moving`, name: `Camera ${n}: moving shot running (name)` },
        { variableId: `c${n}_move_pct`, name: `Camera ${n}: moving shot progress (%)` },
      );
    });
    this.setVariableDefinitions(vars);
    this.definePresets(cams);
  }

  updateVariables() {
    const a = this.state?.atem, v = { atem_live: a?.program?.name ?? "", atem_next: a?.preview?.name ?? "" };
    const label = { close: "Close", closeup: "Close", mediumshot: "Medium", longshot: "Full", dynamic: "Keep zoom" };
    this.cams().forEach((x, i) => {
      const n = i + 1;
      Object.assign(v, {
        [`c${n}_name`]: x.name, [`c${n}_tracking`]: x.tracking ? "On" : "Off", [`c${n}_following`]: x.tracking ? x.following ?? "" : "",
        [`c${n}_shot`]: x.lastShot ?? "", [`c${n}_tally`]: x.live ? "LIVE" : x.preview ? "NEXT" : "", [`c${n}_size`]: label[x.trackSize] ?? "",
        [`c${n}_moving`]: x.moving?.name ?? "", [`c${n}_move_pct`]: x.moving ? String(Math.round(x.moving.progress * 100)) : "",
      });
    });
    this.setVariableValues(v);
  }

  definePresets(cams) {
    const p = {};
    const style = (text, extra = {}) => ({ text, size: "auto", color: WHITE, bgcolor: GREY, ...extra });
    cams.forEach((k, i) => {
      const n = i + 1, tag = cams.length > 1 ? `${k.name}: ` : "", cat = (x) => (cams.length > 1 ? `${x} (${k.name})` : x);
      const lab = this.label;
      // Shots: places go there; people follow (and find them if they moved).
      for (const s of k.shots.filter((x) => x.kind === "move")) {
        const time = (d) => ({ type: "button", category: cat("Moving shots"), name: `${tag}${s.name}: ${d > 0 ? "slower" : "faster"}`, style: style(d > 0 ? "SLOWER\\n+5 s" : "FASTER\\n−5 s"),
          steps: [{ down: [{ actionId: "mshot_time", options: { cam: k.id, move: s.name, seconds: d, how: "add" } }], up: [] }], feedbacks: [] });
        p[`mv_${k.id}_${s.name}`] = { type: "button", category: cat("Moving shots"), name: `${tag}${s.name} (run / stop)`, style: style(`▶ ${s.name}`),
          steps: [{ down: [{ actionId: "mshot_run", options: { cam: k.id, move: s.name, way: "toggle", allowLive: false } }], up: [] }],
          feedbacks: [{ feedbackId: "moving", options: { cam: k.id, move: s.name }, style: { bgcolor: GREEN, color: BLACK, text: `■ ${s.name}\\n$(${lab}:c${n}_move_pct)%` } }] };
        p[`mvback_${k.id}_${s.name}`] = { type: "button", category: cat("Moving shots"), name: `${tag}${s.name} backwards`, style: style(`◀ ${s.name}`),
          steps: [{ down: [{ actionId: "mshot_run", options: { cam: k.id, move: s.name, way: "back", allowLive: false } }], up: [] }], feedbacks: [] };
        p[`mvcue_${k.id}_${s.name}`] = { type: "button", category: cat("Moving shots"), name: `${tag}${s.name}: cue position 1`, style: style(`CUE\\n${s.name}`),
          steps: [{ down: [{ actionId: "go", options: { cam: k.id, shot: s.name, allowLive: false } }], up: [] }], feedbacks: [] };
        p[`mvslow_${k.id}_${s.name}`] = time(5); p[`mvfast_${k.id}_${s.name}`] = time(-5);
      }
      for (const s of k.shots.filter((x) => x.kind !== "move")) {
        const person = isPerson(s);
        p[`shot_${k.id}_${s.name}`] = person
          ? { type: "button", category: cat("People"), name: `${tag}Follow ${s.name}`, style: style(s.kind === "two" ? s.name : s.name.split(" ")[0]),
              steps: [{ down: [{ actionId: "follow", options: { cam: k.id, shot: s.name, allowLive: false } }], up: [] }],
              feedbacks: [{ feedbackId: "following", options: { cam: k.id, shot: s.name }, style: { bgcolor: DARK_GREEN, color: WHITE } }] }
          : { type: "button", category: cat("Shots"), name: `${tag}Go to ${s.name}`, style: style(s.name),
              steps: [{ down: [{ actionId: "go", options: { cam: k.id, shot: s.name, allowLive: false } }], up: [] }],
              feedbacks: [{ feedbackId: "current_shot", options: { cam: k.id, shot: s.name }, style: { bgcolor: BLUE, color: BLACK } }] };
      }
      // Tracking.
      p[`track_${k.id}`] = { type: "button", category: cat("Tracking"), name: `${tag}Track / Stop tracking`, style: style(`TRACK\\n$(${lab}:c${n}_following)`),
        steps: [{ down: [{ actionId: "track", options: { cam: k.id, mode: "toggle", allowLive: false } }], up: [] }],
        feedbacks: [{ feedbackId: "tracking", options: { cam: k.id }, style: { bgcolor: RED, color: WHITE, text: `STOP\\n$(${lab}:c${n}_following)` } }] };
      for (const sz of SIZES) p[`size_${k.id}_${sz.id}`] = { type: "button", category: cat("Tracking"), name: `${tag}${sz.label}`, style: style(sz.label.split(" (")[0]),
        steps: [{ down: [{ actionId: "size", options: { cam: k.id, size: sz.id, allowLive: false } }], up: [] }],
        feedbacks: [{ feedbackId: "size", options: { cam: k.id, size: sz.id }, style: { bgcolor: BLUE, color: BLACK } }] };
      p[`tilt_${k.id}`] = { type: "button", category: cat("Tracking"), name: `${tag}Tilt Lock`, style: style("TILT\\nLOCK"),
        steps: [{ down: [{ actionId: "tilt_lock", options: { cam: k.id, mode: "toggle" } }], up: [] }],
        feedbacks: [{ feedbackId: "tilt_lock", options: { cam: k.id }, style: { bgcolor: BLUE, color: BLACK } }] };
      // Moving: hold to move, release to stop.
      for (const d of Object.keys(DIRS)) p[`move_${k.id}_${d}`] = { type: "button", category: cat("Move"), name: `${tag}Move ${d}`, style: style(ARROWS[d], { size: "44" }),
        steps: [{ down: [{ actionId: "move_start", options: { cam: k.id, dir: d, speed: 0.5, allowLive: false } }], up: [{ actionId: "move_stop", options: { cam: k.id } }] }], feedbacks: [] };
      for (const z of ["in", "out"]) p[`zoom_${k.id}_${z}`] = { type: "button", category: cat("Move"), name: `${tag}Zoom ${z}`, style: style(z === "in" ? "ZOOM\\n+" : "ZOOM\\n−"),
        steps: [{ down: [{ actionId: "zoom_start", options: { cam: k.id, dir: z, speed: 0.5, allowLive: false } }], up: [{ actionId: "zoom_stop", options: { cam: k.id } }] }], feedbacks: [] };
      p[`home_${k.id}`] = { type: "button", category: cat("Move"), name: `${tag}Home`, style: style("HOME"), steps: [{ down: [{ actionId: "home", options: { cam: k.id, allowLive: false } }], up: [] }], feedbacks: [] };
      p[`focus_${k.id}`] = { type: "button", category: cat("Move"), name: `${tag}Focus`, style: style("FOCUS"), steps: [{ down: [{ actionId: "focus", options: { cam: k.id } }], up: [] }], feedbacks: [] };
      // Tally / status.
      p[`tally_${k.id}`] = { type: "button", category: cat("Status"), name: `${tag}Camera tally`, style: style(`${k.name}\\n$(${lab}:c${n}_tally)`),
        steps: [{ down: [], up: [] }],
        feedbacks: [{ feedbackId: "live", options: { cam: k.id }, style: { bgcolor: RED, color: WHITE } }, { feedbackId: "next", options: { cam: k.id }, style: { bgcolor: GREEN, color: BLACK } }, { feedbackId: "offline", options: { cam: k.id }, style: { bgcolor: GREY, color: combineRgb(255, 107, 94) } }] };
      for (const l of k.looks ?? []) p[`look_${k.id}_${l.name}`] = { type: "button", category: cat("Looks"), name: `${tag}Look: ${l.name}`, style: style(l.name),
        steps: [{ down: [{ actionId: "look", options: { cam: k.id, look: l.name, allowLive: false } }], up: [] }], feedbacks: [] };
    });
    p.atem = { type: "button", category: "Status", name: "ATEM Live / Next", style: style(`LIVE $(${this.label}:atem_live)\\nNEXT $(${this.label}:atem_next)`, { size: "14" }), steps: [{ down: [], up: [] }], feedbacks: [] };
    this.setPresetDefinitions(p);
  }

  // ---------- hold to move / zoom ----------
  // Camera Control stops a camera by itself if commands stop arriving (0.6 s), so while a
  // button is held the command is sent again every 200 ms; releasing sends a stop.

  hold(camId, what, body) {
    const key = `${camId}:${what}`;
    clearInterval(this.holds.get(key)?.timer);
    const h = { timer: null, pending: Promise.resolve() };
    // One request at a time, so a late one can't land after the stop.
    const send = () => { h.pending = h.pending.then(() => this.api.post(`/api/cam/${camId}/${what}`, body)).catch(() => {}); };
    send();
    h.timer = setInterval(send, 200);
    this.holds.set(key, h);
  }

  async release(camId, what, stop) {
        const key = `${camId}:${what}`, h = this.holds.get(key);
    if (h) { clearInterval(h.timer); this.holds.delete(key); await h.pending; }
    await this.api.post(`/api/cam/${camId}/${what}`, stop).catch(() => {});
  }
}

runEntrypoint(CameraControlInstance, []);
