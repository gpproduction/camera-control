// Mac Vision tracking (Dec 20, user: use Apple's detection like Churchfront's app, ease the
// moves like an operator on a fluid head, and hold still inside a movable deadzone).
//
// Why this won't hunt the way Churchfront's tracker did: it never chases the detection box.
// While the person is inside the zone the camera does not move at all. Only when they leave it
// does it follow — pan only, at the camera's own speed steps, ramped one step at a time (the
// same discipline as lib/ease.js), aiming just inside the zone, and it trails off to a stop as
// they settle. Lost sight of them → freeze where it is (the lossPosition "now" philosophy),
// never search.
//
// The loop: a frame is handed to Vision only when the previous answer is in; a slow Mac looks
// less often rather than falling behind. Deciding happens on each answer; a slower safety tick
// keeps the trail-off going if frames stop.

// Pan counts/s per speed step, as measured on the Move 4K: 1–3 Dec 4, 6 on Dec 6 (~110); 4 and 5
// are interpolations, to be measured when convenient. Exported so tests drive the same curve.
export const STEP_CPS = { 1: 22.5, 2: 30, 3: 37.5, 4: 55, 5: 78, 6: 110 };
const cps = (step) => STEP_CPS[Math.max(1, Math.min(6, step))];
function stepFor(countsPerSec) {
  let best = 1;
  for (let s = 1; s <= 6; s++) if (STEP_CPS[s] <= countsPerSec * 1.15) best = s;
  return best;
}

export class HoldTracker {
  /**
   * deps: frame() -> latest JPEG | null; detect(jpeg) -> { boxes:[{x,y,w,h,c}] } | null;
   *       drive(signedStep) -> void (0 stops); zone() -> { center, width } (fractions);
   *       countsPerPicture(zoom) -> pan counts across the picture at this zoom;
   *       zoom() -> Promise<number|null>; note(text).
   */
  constructor(deps, opts = {}) {
    this.d = deps;
    this.tick = opts.tick ?? 130;       // how often to offer Vision a frame
    this.ramp = opts.ramp ?? 150;       // ms between speed-step changes (the ease feel)
    this.lossFreeze = opts.lossFreeze ?? 1200; // ms without the person before stopping
    this.lossLost = opts.lossLost ?? 3000;     // ms before saying "lost"
    this.running = false;
    this.state = "off";
    this.cx = null; this.vx = 0;        // where they are (fraction) and how fast they WALK (fraction/s)
    this.step = 0;                       // signed speed step being driven right now
    this.panEst = 0; this.lastInt = 0;   // our own panning so far, in counts (integrated commands)
  }

  info() { return { state: this.state, step: this.step, cx: this.cx }; }

  say(state) {
    if (state === this.state) return;
    const was = this.state;
    this.state = state;
    if (state === "lost") this.d.note?.("Mac tracking: lost sight of them; holding still");
    if (was === "lost" && (state === "holding" || state === "following")) this.d.note?.("Mac tracking: found them again");
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.state = "starting";
    this.cx = null; this.vx = 0; this.step = 0;
    this.lastSeen = Date.now(); this.lastBoxAt = 0; this.lastStepAt = 0; this.engaged = false;
    this.panEst = 0; this.lastInt = Date.now(); this.worldX = null;
    this.zoomVal = null; this.zoomAt = 0;
    this.timer = setInterval(() => this.pump().catch(() => {}), this.tick);
    this.timer.unref?.();
    this.safety = setInterval(() => { if (Date.now() - this.lastBoxAt > this.lossFreeze) this.decide(null); }, 250);
    this.safety.unref?.();
  }

  stop(why) {
    if (!this.running) return;
    this.running = false;
    clearInterval(this.timer); clearInterval(this.safety);
    this.setStep(0, true);
    this.say("off");
    if (why) this.d.note?.(`Mac tracking off: ${why}`);
  }

  async pump() {
    if (!this.running || this.busy) return;
    const jpeg = this.d.frame();
    if (!jpeg) { this.say(this.step ? this.state : "no pictures"); return this.decide(null); }
    this.busy = true;
    try {
      const r = await this.d.detect(jpeg);
      if (!this.running) return;
      if (r?.boxes) this.decide(this.pick(r.boxes));
    } finally { this.busy = false; }
  }

  /** The person we're following: nearest to where they last were, else the surest detection. */
  pick(boxes) {
    const good = boxes.filter((b) => (b.c ?? 1) >= 0.3);
    if (!good.length) return null;
    if (this.cx == null) return good.reduce((a, b) => ((b.c ?? 0) > (a.c ?? 0) ? b : a));
    return good.reduce((a, b) => (Math.abs(b.x + b.w / 2 - this.cx) < Math.abs(a.x + a.w / 2 - this.cx) ? b : a));
  }

  decide(box) {
    const now = Date.now();
    const zone = this.d.zone();
    const edge = zone.width / 2;
    this.integrate(now);
    const cppNow = this.d.countsPerPicture(this.zoomVal ?? 0);
    if (box) {
      const cx = box.x + box.w / 2;
      // Their speed in the WORLD, not the picture: our own panning shifts the picture, and
      // measuring them through it made the loop chase its own reflection (hunting). Adding back
      // what we've panned cancels our motion out.
      const worldX = cx + this.panEst / cppNow;
      const dt = this.lastBoxAt ? (now - this.lastBoxAt) / 1000 : 0;
      if (dt > 0 && dt < 1.5 && this.worldX != null) {
        const v = (worldX - this.worldX) / dt;
        this.vx = this.vx * 0.6 + v * 0.4; // smoothed walking speed, pictures per second
      }
      this.cx = cx; this.worldX = worldX;
      this.lastBoxAt = now; this.lastSeen = now;
    } else {
      if (now - this.lastSeen > this.lossLost) this.say("lost");
      if (now - this.lastBoxAt > this.lossFreeze) { this.vx = 0; return this.ease(0, now); } // freeze, never search
      return;
    }

    const err = this.cx - zone.center;
    const inner = edge * 0.3; // the spot it eases them back to
    // "Still moving" is judged as an angle, not a share of the picture (Dec 20, user: the camera
    // caught up with a walker, stopped, and lurched again when they left the zone — at a wide zoom
    // a normal walk was falling under a picture-fraction threshold). An operator stays with a
    // walker until they actually stop, so: once following, keep following while they walk, and
    // only let go once they've been still for a moment AND they're back inside.
    const walking = Math.abs(this.vx) * cppNow > 12; // ≈ 0.8°/s of real motion
    if (walking) this.stillAt = null; else this.stillAt ??= now;
    const still = this.stillAt && now - this.stillAt > 600;
    // Start the pan as they APPROACH the line with speed, like an operator would, not only once
    // they've crossed it (Dec 20 video: a quick exit reached the picture's edge before the camera
    // got going — detection, video delay and the ramp-up all stack on top of a late start).
    const soon = err + this.vx * 0.5;
    if (!this.engaged && (Math.abs(err) > edge || (walking && Math.abs(soon) > edge && Math.sign(this.vx) === Math.sign(soon)))) { this.engaged = true; this.stillAt = null; }
    if (this.engaged && Math.abs(err) <= inner && still) this.engaged = false;

    if (!this.engaged) { this.say(this.step ? "settling" : "holding"); return this.ease(0, now); }
    this.say("following");

    // Aim just inside the zone, trailing their walk: enough speed to close the gap in about a
    // second, plus most of their own speed so a walker is followed, not chased in bursts.
    if (now - this.zoomAt > 2000) { this.zoomAt = now; this.d.zoom().then((z) => { if (z != null) this.zoomVal = z; }).catch(() => {}); }
    const cpp = cppNow;
    const gap = err - Math.sign(err) * inner;
    let want = cpp * (gap * 1.3 + this.vx * 0.95);
    if (want * err < 0) want = 0; // never drive away from them
    const target = want === 0 ? 0 : Math.sign(want) * stepFor(Math.abs(want));
    this.ease(target, now);
  }

  /** Move the driven speed one step at a time toward `target`; direction changes pass through 0. */
  ease(target, now) {
    if (this.step === target) return;
    // Far outside the zone, urgency beats grace: step up nearly twice as fast to catch them.
    const zone = this.d.zone?.() ?? { width: 0.3, center: 0.5 };
    const far = this.cx != null && Math.abs(this.cx - zone.center) > zone.width * 0.8 && Math.abs(target) > Math.abs(this.step);
    if (now - this.lastStepAt < (far ? this.ramp * 0.55 : this.ramp)) return;
    let next = this.step;
    if (this.step !== 0 && Math.sign(target || this.step) !== Math.sign(this.step)) next = this.step - Math.sign(this.step);
    else next = this.step + Math.sign(target - this.step);
    this.setStep(next);
    this.lastStepAt = now;
    if (this.state === "holding" && next !== 0) this.say("settling");
  }

  /** Keep count of our own panning (commanded speed × time) so the world stays still in our sums. */
  integrate(now = Date.now()) {
    if (this.step) this.panEst += Math.sign(this.step) * cps(Math.abs(this.step)) * (now - this.lastInt) / 1000;
    this.lastInt = now;
  }

  setStep(step, force = false) {
    if (step === this.step && !force) return;
    this.integrate();
    this.step = step;
    try { this.d.drive(step); } catch {}
  }
}
