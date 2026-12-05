// Moving shots: a slow, steady move from one position to another (a pan across the stage, a
// push in), taking as long as the operator says.
//
// VISCA's "go to position" moves at one fixed speed and doesn't say how long it'll take, and
// zoom has no speed at all. So this drives the camera instead (pan, tilt and zoom at the
// camera's own speed steps), reads where it is ~6 times a second, and picks each axis's speed
// step to stay on a straight-line schedule from start to end. The speed each step really gives
// is learnt as it goes (and kept per camera), so later moves are smoother from the start.
// The duration can change while it runs: the rest of the move speeds up or slows down.
//
// The slowest the camera can go is its speed step 1 (zoom: 0). A move asked to be slower than
// that runs at step 1 and simply arrives early.

const PAN_STEPS = 0x18, TILT_STEPS = 0x14, ZOOM_STEPS = 7;

/** First guesses at counts per second for each speed step, before any are measured. */
export function defaultRates() {
  const curve = (max, top, n, first = 1) => Object.fromEntries(Array.from({ length: n - first + 1 }, (_, i) => {
    const s = i + first; return [s, +(top * ((s - first + 1) / (n - first + 1)) ** 2).toFixed(2)];
  }));
  // flip: whether "right" / "up" lowers this camera's counts (found on the first move).
  return { pan: curve(0x18, 860, PAN_STEPS), tilt: curve(0x14, 420, TILT_STEPS), zoom: curve(7, 5000, ZOOM_STEPS, 0), flip: { pan: false, tilt: false } };
}

/** The speed step whose (learnt) rate is closest to `want` counts/s; null to stop. */
export function pickStep(rates, want) {
  const a = Math.abs(want);
  const steps = Object.keys(rates).map(Number).sort((x, y) => x - y);
  if (a < rates[steps[0]] * 0.35) return null;
  let best = steps[0];
  for (const s of steps) if (Math.abs(Math.log(rates[s] / a)) < Math.abs(Math.log(rates[best] / a))) best = s;
  return best;
}

/**
 * Moves from where the camera is to `to` over `seconds()` seconds (read every tick, so it can
 * change mid-move). `from` is where the schedule starts (normally the shot's position 1).
 * Resolves { ok, stopped, took } once it's there or `signal` aborts.
 */
export async function glide(visca, { from, to, seconds, signal, rates = defaultRates(), onProgress = () => {}, tick = 160 }) {
  const axes = ["pan", "tilt", "zoom"];
  const span = Object.fromEntries(axes.map((k) => [k, (to[k] ?? from[k]) - from[k]]));
  const step = { pan: null, tilt: null, zoom: null }, dir = { pan: 0, tilt: 0, zoom: 0 };
  const held = { pan: 0, tilt: 0, zoom: 0 }; // ticks the current step has been held (to learn its rate)
  const wasMoving = { pan: false, tilt: false, zoom: false };
  let flipped = false;
  let f = 0, last = await visca.position(), lastT = Date.now();
  const started = lastT;
  if (!last) return { ok: false, error: "The camera didn't say where it is." };
  rates.flip ??= { pan: false, tilt: false };
  const sgn = (k) => (rates.flip[k] ? -1 : 1);
  const send = () => {
    visca.driveSteps(step.pan == null ? 0 : sgn("pan") * dir.pan * step.pan, step.tilt == null ? 0 : sgn("tilt") * dir.tilt * step.tilt);
    visca.zoomStep(step.zoom == null ? 0 : dir.zoom, step.zoom ?? 0);
  };
  try {
    while (!signal?.aborted) {
      await new Promise((r) => setTimeout(r, tick));
      const now = Date.now(), dt = (now - lastT) / 1000;
      const T = Math.max(1, Number(seconds()) || 10);
      f = Math.min(1, f + dt / T);
      const here = await visca.position();
      if (!here) continue;
      // Learn: how fast did each axis move at the step it was held at?
      for (const k of axes) {
        const moved = here[k] - last[k];
        // Going the wrong way: this camera counts the other way round. Turn round. (Checked
        // whenever the axis was moving, whatever its speed.)
        if (k !== "zoom" && step[k] != null && wasMoving[k] && Math.sign(moved) === -dir[k] && Math.abs(moved) > 4) {
          rates.flip[k] = !rates.flip[k]; held[k] = 0; flipped = true; continue;
        }
        if (step[k] != null && held[k] >= 2 && dt > 0.05) {
          const v = Math.abs(moved) / dt;
          if (v > 0) {
            const seen = ((rates.seen ??= {})[k] ??= []);
            if (!seen.includes(step[k])) {
              // First measurement of this step: trust it, and rescale the steps not measured
              // yet by the same factor (the curve's shape is a fair guess, its size isn't).
              const factor = v / rates[k][step[k]];
              for (const st of Object.keys(rates[k])) if (!seen.includes(Number(st))) rates[k][st] = +(rates[k][st] * factor).toFixed(2);
              seen.push(step[k]);
            } else rates[k][step[k]] = +(rates[k][step[k]] * 0.6 + v * 0.4).toFixed(2);
          }
        }
      }
      if (flipped) { flipped = false; send(); }
      for (const k of axes) wasMoving[k] = step[k] != null;
      last = here; lastT = now;
      onProgress(f);
      if (f >= 1) break;
      // Where it should be a moment from now, and the speed that gets it there.
      const ahead = Math.min(1, f + 0.5 / T);
      let changed = false;
      for (const k of axes) {
        if (!span[k]) continue;
        const want = from[k] + span[k] * ahead;
        const left = (to[k] ?? from[k]) - here[k];
        const v = span[k] / T + (want - here[k]) * 0.8; // schedule speed plus catch-up
        // Don't run past the end of this axis.
        const past = Math.sign(left) !== Math.sign(span[k]) || Math.abs(left) < (k === "zoom" ? 40 : 2);
        // Never slower than the slowest step until the axis is done: stopping and starting to
        // wait for the schedule would look jerky, so a very slow axis just finishes early.
        const minStep = Math.min(...Object.keys(rates[k]).map(Number));
        const s = past ? null : Math.sign(v) !== Math.sign(span[k]) ? minStep : (pickStep(rates[k], v) ?? minStep);
        const d = Math.sign(span[k]);
        if (s !== step[k] || (s != null && d !== dir[k])) { step[k] = s; dir[k] = d; held[k] = 0; changed = true; }
        else held[k]++;
      }
      if (changed) send();
    }
  } finally {
    step.pan = step.tilt = step.zoom = null;
    send();
  }
  if (signal?.aborted) return { ok: false, stopped: true, took: (Date.now() - started) / 1000 };
  // Land exactly on position 2, gently.
  visca.goTo({ pan: to.pan, tilt: to.tilt, zoom: to.zoom }, { pan: 1, tilt: 1 });
  return { ok: true, took: (Date.now() - started) / 1000 };
}
