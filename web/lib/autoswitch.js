// Auto switch (Dec 13, user): an operator turns it on, and Camera Control runs the ATEM between
// cameras 1–4 by itself while the PTZ (camera 1) follows whoever leads the section the service is in
// (Backstage: ProPresenter's place in the order of service + Planning Center's item leaders).
//
// Rules, in order of importance:
//  - It's off until someone turns it on, and off again after every Camera Control restart.
//  - The PTZ never moves while it's on program. A new section on the PTZ: cut to the wide camera
//    first, then move the PTZ to the leader, start following, and only then take it.
//  - It only switches between its own cameras. If program is anything else (slides, a video,
//    ProPresenter), it waits until a camera is back on program.
//  - Someone switching by hand, or moving the PTZ by hand, wins: it holds still for a while
//    (holdSeconds) and then carries on from wherever things are.
//  - It turns itself off if the ATEM stops answering, and waits while faded to black.

const PACE = {
  // seconds on the PTZ (the leader), then on another camera
  slow: { ptz: [22, 40], other: [9, 15] },
  medium: { ptz: [14, 26], other: [6, 11] },
  fast: { ptz: [8, 15], other: [4, 7] },
};
export const AUTO_DEFAULTS = { inputs: [1, 2, 3, 4], ptz: 1, wide: 2, transition: "cut", pace: "medium", holdSeconds: 20 };

export function cleanAutoSettings(b = {}, old = AUTO_DEFAULTS) {
  const n = (v) => Math.round(Number(v));
  const inputs = Array.isArray(b.inputs) ? [...new Set(b.inputs.map(n).filter((x) => x > 0 && x < 10000))].slice(0, 8) : old.inputs;
  const ptz = b.ptz != null && n(b.ptz) > 0 ? n(b.ptz) : old.ptz;
  const wide = b.wide != null && n(b.wide) > 0 ? n(b.wide) : old.wide;
  return {
    inputs: inputs.length ? inputs : AUTO_DEFAULTS.inputs,
    ptz, wide,
    transition: ["cut", "auto"].includes(b.transition) ? b.transition : old.transition,
    pace: PACE[b.pace] ? b.pace : old.pace,
    holdSeconds: Number.isFinite(Number(b.holdSeconds)) ? Math.max(5, Math.min(120, n(b.holdSeconds))) : old.holdSeconds,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const between = ([a, b], rnd) => (a + (b - a) * rnd()) * 1000;

export class AutoSwitch {
  /**
   * @param deps.atem() the Atem (or null); setPreview/cut/auto/programInput/s/online
   * @param deps.section() { key, title, leaders: [{ name, personId }] } for the item on now, or null
   * @param deps.shotFor(leader) the PTZ shot name for a leader, or null
   * @param deps.goFollow(shotName) moves the PTZ to the shot and follows; resolves when it's there
   * @param deps.settings() current settings
   * @param deps.note(text) for the log
   */
  constructor(deps, opts = {}) {
    this.d = deps;
    this.on = false;
    this.status = "Off";
    this.tickMs = opts.tickMs ?? 400;
    this.scale = opts.scale ?? 1; // tests run the dwell times faster
    this.rnd = opts.random ?? Math.random;
    this.reset();
  }
  reset() {
    this.sectionKey = null;     // the item we framed for
    this.leaders = [];          // leaders with a shot, in order
    this.leaderIx = 0;
    this.ptzReady = null;       // shot name the PTZ is following, ready to take
    this.ptzBusy = false;       // the PTZ is moving
    this.dwellUntil = 0;
    this.holdUntil = 0;
    this.expect = null;         // { input, until } a program change we asked for
    this.lastProgram = null;
    this.lastOther = null;
    this.busy = false;
  }
  get s() { return this.d.settings(); }

  start(by = "") {
    if (this.on) return { ok: true };
    const a = this.d.atem();
    if (!a?.online) return { ok: false, error: "The ATEM isn't answering." };
    this.reset();
    this.on = true;
    this.lastProgram = a.programInput;
    this.status = "Starting";
    this.d.note(`Auto switch on${by ? ` (${by})` : ""}`);
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick().catch((e) => this.d.note(`Auto switch: ${e.message}`)), this.tickMs);
    this.timer.unref?.();
    return { ok: true };
  }
  stop(why = "") {
    if (!this.on) return;
    this.on = false;
    clearInterval(this.timer);
    this.status = why ? `Off: ${why}` : "Off";
    this.d.note(`Auto switch off${why ? `: ${why}` : ""}`);
  }
  /** Someone switched or moved the PTZ by hand: hold still for a while. */
  manual(what) {
    if (!this.on) return;
    this.holdUntil = Date.now() + this.s.holdSeconds * 1000 * this.scale;
    if (what === "ptz") this.ptzReady = null; // it's not framed on our leader any more
    this.status = `Holding for ${this.s.holdSeconds} s (${what === "ptz" ? "camera 1 moved by hand" : "switched by hand"})`;
  }
  public() {
    const st = this.s;
    return { on: this.on, status: this.status, section: this.sectionTitle ?? null, leader: this.leaders[this.leaderIx]?.name ?? null, settings: st };
  }

  async take(input) {
    const a = this.d.atem(), st = this.s;
    this.expect = { input, until: Date.now() + 4000 };
    a.setPreview(input);
    await sleep(Math.max(20, 120 * this.scale));
    if (st.transition === "auto") a.auto(); else a.cut();
    // wait for a mix to finish (the program input changes at the end of an auto)
    for (let t = 0; t < 8000 && a.programInput !== input; t += 100) await sleep(100);
    this.lastProgram = a.programInput;
    return a.programInput === input;
  }

  /** Move the PTZ (off air) to the current leader and follow; it's ready to take when done. */
  async framePtz() {
    const ld = this.leaders[this.leaderIx];
    if (!ld || this.ptzBusy) return;
    const a = this.d.atem();
    if (a.programInput === this.s.ptz) return; // never move it on air
    this.ptzBusy = true; this.ptzReady = null;
    this.status = `Camera 1 going to ${ld.name}`;
    try {
      await this.d.goFollow(ld.shot);
      await sleep(1200 * this.scale); // let tracking take hold before it goes on air
      if (this.on && this.d.atem().programInput !== this.s.ptz) this.ptzReady = ld.shot;
    } finally { this.ptzBusy = false; }
  }

  async tick() {
    if (!this.on || this.busy) return;
    const a = this.d.atem(), st = this.s;
    if (!a?.online) return this.stop("the ATEM stopped answering");
    const now = Date.now();
    const program = a.programInput;

    // A program change we didn't ask for = switched by hand (here, ATEM Software Control, a panel).
    if (program !== this.lastProgram) {
      const ours = this.expect && this.expect.input === program && now < this.expect.until;
      this.lastProgram = program;
      if (!ours) this.manual("switch");
    }
    if (a.s.ftbBlack?.[0]) { this.status = "Waiting: faded to black"; return; }
    if (a.s.inTransition?.[0]) return;
    if (!st.inputs.includes(program)) { this.status = `Waiting: program is ${a.s.inputs?.get(program)?.long ?? `input ${program}`}, not one of its cameras`; return; }

    // The section (item on now) and who leads it.
    const sec = this.d.section();
    const key = sec?.key ?? null;
    if (key !== this.sectionKey) {
      this.sectionKey = key;
      this.sectionTitle = sec?.title ?? null;
      this.leaders = (sec?.leaders ?? []).map((l) => ({ name: l.name, shot: this.d.shotFor(l) })).filter((l) => l.shot);
      this.leaderIx = 0;
      this.ptzReady = null;
      if (this.sectionTitle) this.d.note(`Auto switch: ${this.sectionTitle}${this.leaders.length ? ` → ${this.leaders.map((l) => l.name).join(", ")}` : " (no leader with a shot: other cameras only)"}`);
      // New section: if the PTZ is on air, go wide first so it can move.
      if (this.leaders.length && program === st.ptz && now >= this.holdUntil) {
        this.busy = true;
        try { this.status = "New section: going wide"; await this.take(st.wide); } finally { this.busy = false; }
      }
      this.dwellUntil = 0; // re-plan now
    }
    if (now < this.holdUntil) return;
    if (this.status.startsWith("Holding")) this.status = "Running";

    const onPtz = this.d.atem().programInput === st.ptz;
    // While off air, get the PTZ onto the leader.
    if (!onPtz && this.leaders.length && !this.ptzReady && !this.ptzBusy) this.framePtz();

    if (now < this.dwellUntil) return;
    this.busy = true;
    try {
      const others = st.inputs.filter((i) => i !== st.ptz);
      const pickOther = () => {
        const cur = this.d.atem().programInput;
        const pool = others.filter((i) => i !== cur && i !== this.lastOther);
        const list = pool.length ? pool : others.filter((i) => i !== cur);
        return list.length ? list[Math.floor(this.rnd() * list.length)] : null;
      };
      if (onPtz) {
        // Leader has had their time: cut away, then (off air) maybe move to the next leader.
        const next = pickOther();
        if (next != null) {
          this.status = "Cutting away from camera 1";
          if (await this.take(next)) {
            this.lastOther = next; this.status = `On camera ${st.inputs.indexOf(next) + 1}`;
            if (this.leaders.length > 1) { this.leaderIx = (this.leaderIx + 1) % this.leaders.length; this.ptzReady = null; }
          }
        }
        this.dwellUntil = Date.now() + between(PACE[st.pace].other, this.rnd) * this.scale;
      } else if (this.ptzReady && this.leaders.length) {
        this.status = `Taking camera 1 (${this.leaders[this.leaderIx]?.name})`;
        if (await this.take(st.ptz)) this.status = `On ${this.leaders[this.leaderIx]?.name} (camera 1)`;
        this.dwellUntil = Date.now() + between(PACE[st.pace].ptz, this.rnd) * this.scale;
      } else if (this.leaders.length && this.ptzBusy) {
        this.dwellUntil = Date.now() + 1000 * this.scale; // wait for the PTZ
      } else {
        // No leader to show (or nothing ready): move between the other cameras.
        const next = pickOther();
        if (next != null) { this.status = this.leaders.length ? "Waiting for camera 1" : "No leader with a shot: other cameras"; if (await this.take(next)) { this.lastOther = next; if (!this.leaders.length) this.status = `On camera ${st.inputs.indexOf(next) + 1} (no leader with a shot)`; } }
        this.dwellUntil = Date.now() + between(PACE[st.pace].other, this.rnd) * this.scale;
      }
    } finally { this.busy = false; }
  }
}
