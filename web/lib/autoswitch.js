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
//
// Dec 21 (user): two modes — Full Auto switches by itself (each pick sits on Preview for a
// couple of seconds first, so anyone can veto it by touching the switcher), Assist only parks
// its suggestion on Preview with its reasoning and the operator does the cutting. A live feed
// of decisions and reasons shows on the Switcher page while it's on. The Message gets its own
// pacing (stay on the speaker, a breath of wide every few minutes, gentle mixes); videos and
// slides are used to pre-position the PTZ for the next section; a PTZ whose tracker has lost
// its person is never put on air; and a camera the operator keeps cutting away from quickly
// gets shown less (weights, saved).

const PACE = {
  // seconds on the PTZ (the leader), then on another camera
  slow: { ptz: [22, 40], other: [9, 15] },
  medium: { ptz: [14, 26], other: [6, 11] },
  fast: { ptz: [8, 15], other: [4, 7] },
};
export const AUTO_DEFAULTS = { inputs: [1, 2, 3, 4], ptz: 1, wide: 2, transition: "cut", pace: "medium", holdSeconds: 20, mode: "full", weights: {}, lyrics: false };
const VETO_MS = 2500;          // Full Auto: how long a pick sits on Preview before the take
const WIDE_DWELL = 1.35;       // the wide camera holds longer than the tighter ones
const MESSAGE_WIDE_EVERY = [150, 240]; // seconds on the speaker before a breath of wide
const MESSAGE_WIDE_FOR = [10, 16];     // seconds that wide breath lasts

export function cleanAutoSettings(b = {}, old = AUTO_DEFAULTS) {
  const n = (v) => Math.round(Number(v));
  const inputs = Array.isArray(b.inputs) ? [...new Set(b.inputs.map(n).filter((x) => x > 0 && x < 10000))].slice(0, 8) : old.inputs;
  const ptz = b.ptz != null && n(b.ptz) > 0 ? n(b.ptz) : old.ptz;
  const wide = b.wide != null && n(b.wide) > 0 ? n(b.wide) : old.wide;
  // Keep the trio coherent whatever the caller sent (Dec 24, user has 6 cameras: the list is
  // any 2–8 ATEM inputs; the PTZ and the wide must be in it, and not the same one).
  const list = inputs.length ? inputs : AUTO_DEFAULTS.inputs;
  const ptzIn = list.includes(ptz) ? ptz : list[0];
  const wideIn = list.includes(wide) && wide !== ptzIn ? wide : (list.find((x) => x !== ptzIn) ?? list[0]);
  return {
    inputs: list,
    ptz: ptzIn, wide: wideIn,
    transition: ["cut", "auto"].includes(b.transition) ? b.transition : old.transition,
    pace: PACE[b.pace] ? b.pace : old.pace,
    holdSeconds: Number.isFinite(Number(b.holdSeconds)) ? Math.max(5, Math.min(120, n(b.holdSeconds))) : old.holdSeconds,
    mode: ["full", "assist"].includes(b.mode) ? b.mode : (old.mode ?? "full"),
    lyrics: b.lyrics != null ? !!b.lyrics : (old.lyrics ?? false),
    weights: b.weights === null ? {} : (typeof b.weights === "object" && b.weights ? Object.fromEntries(Object.entries(b.weights).map(([k, v]) => [k, Math.max(0.4, Math.min(1, Number(v) || 1))]) ) : (old.weights ?? {})),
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
    this.feed = []; // the live reasoning feed on the Switcher page: [{ t, s }], newest first
    this.mood = "upbeat"; // upbeat = cuts; gentle = the ATEM's mix and a touch more dwell
    this.reset();
  }
  /** One line of reasoning for the feed (and usually the status). */
  say(text, { quiet = false } = {}) {
    if (!quiet) this.status = text;
    if (this.feed[0]?.s !== text) this.feed.unshift({ t: Date.now(), s: text });
    if (this.feed.length > 14) this.feed.pop();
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
    this.suggested = null;      // Assist: { input, name } we parked on Preview
    this.lastTake = null;       // { input, t } the camera Full Auto last put on air (for weights)
    this.wideBreakUntil = 0;    // Message pacing: the breath of wide runs until this time
    this.prePositioned = null;  // the shot we already moved to during a video, per section
  }
  get s() { return this.d.settings(); }

  start(by = "") {
    if (this.on) return { ok: true };
    const a = this.d.atem();
    if (!a?.online) return { ok: false, error: "The ATEM isn't answering." };
    this.reset();
    this.feed = [];
    this.on = true;
    this.lastProgram = a.programInput;
    this.say(this.s.mode === "assist" ? "Assist on: suggestions go on Preview, you cut" : "Full Auto on: picks sit on Preview a moment, then take");
    this.d.note(`Auto switch on${by ? ` (${by})` : ""} (${this.s.mode === "assist" ? "Assist" : "Full Auto"})`);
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
    // A quick cut away from a camera Full Auto just took: show that camera less from now on.
    if (what === "switch" && this.lastTake && Date.now() - this.lastTake.t < 5000 * this.scale) {
      const w = { ...(this.s.weights ?? {}) };
      const k = String(this.lastTake.input);
      w[k] = Math.max(0.4, Math.round(((w[k] ?? 1) * 0.85) * 100) / 100);
      this.d.saveWeights?.(w);
      this.say(`Noted: you cut away from that camera quickly — showing it less (weight ${w[k]})`, { quiet: true });
      this.lastTake = null;
    }
    this.holdUntil = Date.now() + this.s.holdSeconds * 1000 * this.scale;
    if (what === "ptz") this.ptzReady = null; // it's not framed on our leader any more
    this.say(`Holding for ${this.s.holdSeconds} s (${what === "ptz" ? "camera 1 moved by hand" : "switched by hand"})`);
  }
  public() {
    const st = this.s;
    return { on: this.on, status: this.status, section: this.sectionTitle ?? null, leader: this.leaders[this.leaderIx]?.name ?? null, settings: st, mood: this.mood, feed: this.feed.slice(0, 10) };
  }

  /** Put a pick on air (Full Auto) or on Preview (Assist). why: one line for the feed.
   *  Full Auto: the pick sits on Preview for a moment first; anyone touching Preview or
   *  Program in that window vetoes it (counts as a hand switch). */
  async take(input, why = "", { mix } = {}) {
    const a = this.d.atem(), st = this.s;
    const name = `camera ${st.inputs.indexOf(input) + 1}`;
    if (st.mode === "assist") {
      if (this.suggested?.input !== input || a.previewInput !== input) {
        a.setPreview(input);
        this.suggested = { input, t: Date.now() };
        this.say(`Suggesting ${name} on Preview${why ? ` — ${why}` : ""}; cut when ready`);
      }
      return false; // the operator takes it; a program change to it is handled as accepted
    }
    this.expect = { input, until: Date.now() + 4000 + VETO_MS };
    a.setPreview(input);
    this.say(`${name} on Preview${why ? ` — ${why}` : ""}; taking in a moment (touch the switcher to stop it)`);
    const veto = Math.max(20, VETO_MS * this.scale);
    const t0 = Date.now();
    while (Date.now() - t0 < veto) {
      await sleep(Math.max(15, 60 * this.scale));
      if (!this.on) return false;
      if (a.previewInput !== input || a.programInput !== this.lastProgram) {
        this.expect = null;
        this.say("Someone touched the switcher — holding");
        this.manual("switch");
        return false;
      }
    }
    const gentle = mix ?? (this.mood === "gentle" || st.transition === "auto");
    if (gentle) a.auto(); else a.cut();
    // wait for a mix to finish (the program input changes at the end of an auto)
    for (let t = 0; t < 8000 && a.programInput !== input; t += 100) await sleep(100);
    this.lastProgram = a.programInput;
    if (a.programInput === input) { this.lastTake = { input, t: Date.now() }; return true; }
    return false;
  }

  /** Move the PTZ (off air) to the current leader and follow; it's ready to take when done. */
  async framePtz() {
    // Two or more leaders (Dec 24, user, "The Gift": it kept re-aiming camera 1 between
    // Sumer and Nico): the operator frames the two-shot themselves — auto never moves the
    // camera for this item, and it joins the rotation once they've put it on program.
    if (this.leaders.length > 1) return;
    const ld = this.leaders[this.leaderIx];
    if (!ld || this.ptzBusy) return;
    const a = this.d.atem();
    if (a.programInput === this.s.ptz) return; // never move it on air
    this.ptzBusy = true; this.ptzReady = null;
    this.say(`Camera 1 going to ${ld.name}`, { quiet: this.d.atem().programInput !== this.s.ptz });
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

    // A program change we didn't ask for: the operator taking our Assist suggestion is an
    // acceptance (carry on); anything else is a hand switch (hold).
    if (program !== this.lastProgram) {
      const prev = this.lastProgram;
      const ours = this.expect && this.expect.input === program && now < this.expect.until;
      this.lastProgram = program;
      // A multi-leader item: the operator putting camera 1 up means "the shot is set" —
      // from here it joins the rotation, framing untouched, until the next item.
      if (program === st.ptz && this.leaders.length > 1 && !this.ptzHandSet) {
        this.ptzHandSet = true;
        this.ptzReady = "set by hand";
        this.say("Camera 1 set by hand — keeping this framing for this item");
      }
      if (!ours && st.mode === "assist" && this.suggested?.input === program) {
        this.say(`You took camera ${st.inputs.indexOf(program) + 1}`);
        this.suggested = null;
        this.planAfter(program, prev);
      } else if (!ours) {
        this.manual("switch");
      }
    }
    if (a.s.ftbBlack?.[0]) { this.status = "Waiting: faded to black"; return; }
    if (a.s.inTransition?.[0]) return;

    // The section (item on now) and who leads it — read even while a video or slides are on
    // program, so the PTZ can be pre-positioned for the next section during the dead air.
    const sec = this.d.section();
    const key = sec?.key ?? null;
    this.sectionKind = sec?.kind === "message" ? "message" : "worship";
    if (key !== this.sectionKey) {
      this.sectionKey = key;
      this.sectionTitle = sec?.title ?? null;
      this.leaders = (sec?.leaders ?? []).map((l) => ({ name: l.name, shot: this.d.shotFor(l) })).filter((l) => l.shot);
      this.leaderIx = 0;
      this.ptzReady = null;
      this.ptzHandSet = false;
      this.prePositioned = null;
      this.wideBreakUntil = 0;
      if (this.sectionTitle) this.say(`${this.sectionKind === "message" ? "Message" : "New section"}: ${this.sectionTitle}${this.leaders.length ? ` — ${this.leaders.map((l) => l.name).join(", ")}` : " (no leader with a shot: other cameras only)"}`, { quiet: true });
      if (this.leaders.length > 1) this.say("Two leaders: camera 1 stays where you put it — frame the shot and take camera 1 when it's ready", { quiet: true });
      // New section with the PTZ on air: go wide first so it can move (one leader only —
      // with several, the camera isn't going anywhere).
      if (this.leaders.length === 1 && program === st.ptz && now >= this.holdUntil && st.inputs.includes(program)) {
        this.busy = true;
        try { await this.take(st.wide, "new section, freeing camera 1 to move"); } finally { this.busy = false; }
      }
      this.dwellUntil = 0; // re-plan now
    }

    if (!st.inputs.includes(program)) {
      this.status = `Waiting: program is ${a.s.inputs?.get(program)?.long ?? `input ${program}`}, not one of its cameras`;
      // Dead air (a video, slides): get the PTZ onto the next leader now, so the first cut
      // of the next section is ready the moment a camera comes back.
      const ld = this.leaders[this.leaderIx];
      if (ld && !this.ptzBusy && !this.ptzReady && this.prePositioned !== ld.shot && program !== st.ptz) {
        this.prePositioned = ld.shot;
        this.say(`Moving camera 1 to ${ld.name} during the video`, { quiet: true });
        this.framePtz();
      }
      return;
    }
    if (now < this.holdUntil) return;
    if (this.status.startsWith("Holding")) this.status = "Running";

    // Song-aware (Dec 24, user: leader on verses, wide on choruses and bridges; lyrics switch,
    // off by default): a NEW chorus or verse from ProPresenter is a musical cut point, so it
    // may pre-empt the dwell — but never twice for one change, never within a breath of the
    // last take, and only during songs, with everything else (veto, assist, holds) as usual.
    const ly = st.lyrics && this.sectionKind !== "message" ? this.d.lyric?.() : null;
    if (ly && ly.kind && ly.changedAt !== this.lyricSeen) { this.lyricSeen = ly.changedAt; this.lyricCue = { ...ly, at: now }; }
    if (this.lyricCue && now - this.lyricCue.at > 10000 * this.scale) this.lyricCue = null; // too old to act on
    if (this.lyricCue && Date.now() - (this.lastTake?.t ?? 0) > 4000 * this.scale) {
      const cue = this.lyricCue;
      if (cue.kind === "chorus") {
        if (a.programInput === st.wide || !st.inputs.includes(a.programInput)) this.lyricCue = null;
        else {
          this.lyricCue = null; this.busy = true;
          try {
            if (await this.take(st.wide, `${cue.group} — everyone sings, going wide`)) {
              this.say(`${cue.group}: wide`);
              this.dwellUntil = Date.now() + this.otherDwell(st.wide);
            }
          } finally { this.busy = false; }
          return;
        }
      } else if (cue.kind === "verse") {
        if (a.programInput === st.ptz) this.lyricCue = null;
        else if (this.ptzReady && this.leaders.length && (this.d.ptzHealthy?.() ?? { ok: true }).ok) {
          this.lyricCue = null; this.busy = true;
          try {
            const name = this.leaders[this.leaderIx]?.name;
            if (await this.take(st.ptz, `${cue.group} — back to ${name}`)) {
              this.say(`${cue.group}: on ${name}`);
              this.dwellUntil = Date.now() + this.ptzDwell();
            }
          } finally { this.busy = false; }
          return;
        }
      } else this.lyricCue = null;
    }

    // Message: the speaker walked out of the hold zone and the tracker is panning after him —
    // don't show the pan, cut to the wide full-body shot at once and let the camera catch up
    // off air (Dec 24, user). Needs Mac Vision tracking on; otherwise there is no signal.
    if (this.sectionKind === "message" && this.leaders.length && a.programInput === st.ptz
      && this.d.ptzEscaped?.() && Date.now() - (this.lastTake?.t ?? 0) > 3000 * this.scale) {
      this.busy = true;
      try {
        if (await this.take(st.wide, "the speaker is on the move — full body", { mix: true })) {
          this.say("Speaker left the shot: wide");
          this.wideBreakUntil = Date.now() + between(MESSAGE_WIDE_FOR, this.rnd) * this.scale;
          this.dwellUntil = this.wideBreakUntil;
        } else this.dwellUntil = Date.now() + 2000 * this.scale;
      } finally { this.busy = false; }
      return;
    }

    const onPtz = a.programInput === st.ptz;
    // While off air, get the PTZ onto the leader.
    if (!onPtz && this.leaders.length && !this.ptzReady && !this.ptzBusy) this.framePtz();

    if (now < this.dwellUntil) return;
    this.busy = true;
    try {
      if (this.sectionKind === "message" && this.leaders.length) return await this.messageTick(onPtz);
      const others = st.inputs.filter((i) => i !== st.ptz);
      if (onPtz) {
        // The leader has had their time: cut away, then (off air) maybe move to the next leader.
        const next = this.pickOther();
        if (next != null) {
          if (await this.take(next, "time for another look")) {
            this.lastOther = next;
            this.say(`On camera ${st.inputs.indexOf(next) + 1}`);
            // (Several leaders used to rotate camera 1 between them here — now the operator's
            // framing is kept for the whole item.)
          }
        }
        this.dwellUntil = Date.now() + this.otherDwell(this.d.atem().programInput);
      } else if (this.ptzReady && this.leaders.length) {
        const health = this.d.ptzHealthy?.() ?? { ok: true };
        if (!health.ok) {
          this.say(`Keeping this shot: camera 1 ${health.why || "isn't ready"}`);
          this.dwellUntil = Date.now() + 4000 * this.scale;
        } else {
          const name = this.ptzHandSet ? "your camera 1 shot" : this.leaders[this.leaderIx]?.name;
          if (await this.take(st.ptz, this.ptzHandSet ? "back to the shot you framed" : `${name} is leading`)) this.say(this.ptzHandSet ? "On your camera 1 shot" : `On ${name} (camera 1)`);
          this.dwellUntil = Date.now() + this.ptzDwell();
        }
      } else if (this.leaders.length && this.ptzBusy) {
        this.dwellUntil = Date.now() + 1000 * this.scale; // wait for the PTZ
      } else {
        // No leader to show (or nothing ready): move between the other cameras.
        const next = this.pickOther();
        if (next != null) {
          const why = this.leaders.length ? "camera 1 isn't ready yet" : "no leader with a shot";
          if (await this.take(next, why)) { this.lastOther = next; this.say(`On camera ${st.inputs.indexOf(next) + 1}`); }
        }
        this.dwellUntil = Date.now() + this.otherDwell(this.d.atem().programInput);
      }
    } finally { this.busy = false; }
  }

  /** The Message: stay on the speaker, take a breath of wide every few minutes, mix gently. */
  async messageTick(onPtz) {
    const st = this.s, now = Date.now();
    try {
      if (onPtz) {
        if (await this.take(st.wide, "a breath of wide, then back to the speaker", { mix: true })) this.lastOther = st.wide;
        this.wideBreakUntil = Date.now() + between(MESSAGE_WIDE_FOR, this.rnd) * this.scale;
        this.dwellUntil = this.wideBreakUntil;
      } else if (this.ptzReady) {
        // Don't go back while the speaker is still on the move: the wide holds him full body.
        if (this.d.ptzEscaped?.()) { this.dwellUntil = now + 2500 * this.scale; return; }
        const health = this.d.ptzHealthy?.() ?? { ok: true };
        if (!health.ok) { this.say(`Staying wide: camera 1 ${health.why || "isn't ready"}`); this.dwellUntil = now + 5000 * this.scale; return; }
        const name = this.leaders[this.leaderIx]?.name;
        if (await this.take(st.ptz, `back to ${name}`, { mix: true })) this.say(`On ${name} (camera 1, message pace)`);
        this.dwellUntil = Date.now() + between(MESSAGE_WIDE_EVERY, this.rnd) * this.scale;
      } else {
        this.dwellUntil = now + 1500 * this.scale; // wait for the PTZ to frame
      }
    } finally { this.busy = false; }
  }

  /** Bookkeeping after a camera reached Program (Full Auto's take, or an accepted suggestion). */
  planAfter(input, prev) {
    const st = this.s, message = this.sectionKind === "message" && this.leaders.length;
    if (input === st.ptz) {
      this.dwellUntil = Date.now() + (message ? between(MESSAGE_WIDE_EVERY, this.rnd) * this.scale : this.ptzDwell());
    } else {
      this.lastOther = input;
      // (No leader rotation: with several leaders the operator's framing is kept.)
      this.dwellUntil = Date.now() + (message ? between(MESSAGE_WIDE_FOR, this.rnd) * this.scale : this.otherDwell(input));
    }
  }

  /** Dwell on a non-PTZ camera: the pace's range, longer on the wide, longer when gentle. */
  otherDwell(input) {
    let ms = between(PACE[this.s.pace].other, this.rnd) * this.scale;
    if (input === this.s.wide) ms *= WIDE_DWELL;
    if (this.mood === "gentle") ms *= 1.3;
    // Lyrics on: the wide shot rides out the chorus a little longer.
    if (this.s.lyrics && input === this.s.wide && this.d.lyric?.()?.kind === "chorus") ms *= 1.5;
    return ms;
  }
  ptzDwell() {
    let ms = between(PACE[this.s.pace].ptz, this.rnd) * this.scale;
    if (this.mood === "gentle") ms *= 1.3;
    // Lyrics on: stay with the leader while their verse runs.
    if (this.s.lyrics && this.d.lyric?.()?.kind === "verse") ms *= 1.5;
    return ms;
  }

  /** The next non-PTZ camera: not the one on air, not the previous one, weighted by how often
   *  the operator has let each one stay (weights shrink when they cut away quickly). */
  pickOther() {
    const st = this.s;
    const others = st.inputs.filter((i) => i !== st.ptz);
    const cur = this.d.atem().programInput;
    const pool0 = others.filter((i) => i !== cur && i !== this.lastOther);
    const pool = pool0.length ? pool0 : others.filter((i) => i !== cur);
    if (!pool.length) return null;
    const w = this.s.weights ?? {};
    const total = pool.reduce((t, i) => t + (w[String(i)] ?? 1), 0);
    let roll = this.rnd() * total;
    for (const i of pool) { roll -= w[String(i)] ?? 1; if (roll <= 0) return i; }
    return pool[pool.length - 1];
  }
}
