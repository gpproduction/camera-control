// Moving shots: a slow, steady move from one position to another (a pan across the stage, a
// push in), taking as long as the operator says.
//
// VISCA's "go to position" moves at one fixed speed, and zoom has no speed at all, so each
// axis is moved one of two ways, chosen from how fast it has to go:
//  - fast enough for the camera's speed steps: driven (pan/tilt drive, zoom in/out) at the step
//    that keeps it on a straight-line schedule, checked ~6 times a second. The speed each step
//    really gives is learnt as it goes (kept per camera), so later moves start right.
//  - slower than the camera's slowest step (most slow pans, and most zooms: the slowest zoom
//    step is fast): sent to where it should be a moment from now, again and again, so it
//    creeps along at the scheduled pace instead of finishing early.
// The duration can change while it runs: the rest of the move speeds up or slows down.
// Every run's samples are handed to onDone so the server can keep the last one for tuning.

export const RATES_VERSION = 2; // speeds kept by an older version are thrown away
const PAN_STEPS = 0x18, TILT_STEPS = 0x14, ZOOM_STEPS = 7;

/** First guesses at counts per second for each speed step, before any are measured.
 *  (Measured on the real Move 4K, Dec 4: pan step 1 ≈ 22.5 counts/s, step 3 ≈ 37; tilt step 1
 *  ≈ 21; zoom step 0 ≈ 815. Right raises pan, up raises tilt.) */
export function defaultRates() {
  const curve = (low, top, n, first = 1) => Object.fromEntries(Array.from({ length: n - first + 1 }, (_, i) => {
    const s = i + first; return [s, +(low * (top / low) ** (i / (n - first))).toFixed(2)];
  }));
  // flip: whether "right" / "up" lowers this camera's counts (found on the first move).
  return { pan: curve(22, 860, PAN_STEPS), tilt: curve(21, 420, TILT_STEPS), zoom: curve(800, 5000, ZOOM_STEPS, 0), flip: { pan: false, tilt: false }, v: RATES_VERSION };
}

const stepsOf = (r) => Object.keys(r).map(Number).sort((a, b) => a - b);

/** The speed step whose (learnt) rate is closest to `want` counts/s. */
export function pickStep(rates, want) {
  const a = Math.max(1e-6, Math.abs(want));
  let best = null;
  for (const s of stepsOf(rates)) if (best == null || Math.abs(Math.log(rates[s] / a)) < Math.abs(Math.log(rates[best] / a))) best = s;
  return best;
}

/** Keeps faster steps faster (a noisy reading mustn't make step 3 slower than step 2). */
function keepOrder(r) {
  const s = stepsOf(r);
  for (let i = 1; i < s.length; i++) if (r[s[i]] <= r[s[i - 1]]) r[s[i]] = +(r[s[i - 1]] * 1.05).toFixed(2);
}

/**
 * Moves from `from` to `to` over `seconds()` seconds (read every tick, so it can change
 * mid-move). The camera should already be at `from`. Resolves { ok, stopped, took }.
 */
export async function glide(visca, { from, to, seconds, signal, rates = defaultRates(), onProgress = () => {}, onDone = () => {}, tick = 150, focusAt = null, readFocus = false }) {
  // focusAt(f, here) → focus position: the camera's own focus lags behind a zoom (Dec 4, real
  // camera: ~50–90 counts soft the whole way, and AF doesn't act until the zoom stops), so the
  // server can steer focus itself (manual focus). Zoom and focus share the lens's command
  // buffer (a focus command right after a zoom command cancels the zoom), so they take turns.
  // readFocus: record the camera's own focus each tick (to learn its zoom→focus curve).
  const axes = ["pan", "tilt", "zoom"];
  const end = { pan: to.pan ?? from.pan, tilt: to.tilt ?? from.tilt, zoom: to.zoom ?? from.zoom };
  const span = Object.fromEntries(axes.map((k) => [k, end[k] - from[k]]));
  const step = { pan: null, tilt: null, zoom: null }, dir = { pan: 0, tilt: 0, zoom: 0 };
  const held = { pan: 0, tilt: 0, zoom: 0 }; // ticks the step has been held (to learn its rate)
  const wasMoving = { pan: false, tilt: false, zoom: false };
  const creep = { pt: false, zoom: false }; // slower than the slowest step: creeping by position
  const sent = { pt: null, zoom: null, focus: null, lensTurn: null };
  const samples = [];
  rates.flip ??= { pan: false, tilt: false };
  for (const k of axes) keepOrder(rates[k]);
  let f = 0, last = await visca.position(), lastT = Date.now();
  const started = lastT;
  if (!last) return { ok: false, error: "The camera didn't say where it is." };
  const sgn = (k) => (rates.flip[k] ? -1 : 1);
  const drive = () => visca.driveSteps(step.pan == null ? 0 : sgn("pan") * dir.pan * step.pan, step.tilt == null ? 0 : sgn("tilt") * dir.tilt * step.tilt);
  const zoom = () => visca.zoomStep(step.zoom == null ? 0 : dir.zoom, step.zoom ?? 0);
  const at = (k, g) => Math.round(from[k] + span[k] * Math.min(1, Math.max(0, g)));
  let flipped = false;
  try {
    while (!signal?.aborted) {
      await new Promise((r) => setTimeout(r, tick));
      const now = Date.now(), dt = (now - lastT) / 1000;
      const T = Math.max(1, Number(seconds()) || 10);
      f = Math.min(1, f + dt / T);
      const here = await visca.position();
      if (!here) continue;
      if (readFocus) here.focus = await visca.focusPos();
      let lensBusy = false; // a zoom command went out this tick: focus waits for the next
      // Learn how fast each driven axis moved at the step it held for the whole last interval.
      for (const k of axes) {
        if (step[k] == null || (k === "zoom" ? creep.zoom : creep.pt)) continue;
        const moved = here[k] - last[k];
        if (k !== "zoom" && wasMoving[k] && Math.sign(moved) === -dir[k] && Math.abs(moved) > 4) {
          rates.flip[k] = !rates.flip[k]; held[k] = 0; flipped = true; continue; // it counts the other way round
        }
        if (held[k] >= 1 && dt > 0.05 && moved) {
          const v = Math.abs(moved) / dt;
          const seen = ((rates.seen ??= {})[k] ??= []);
          if (!seen.includes(step[k])) {
            const factor = v / rates[k][step[k]];
            for (const st of stepsOf(rates[k])) if (!seen.includes(st)) rates[k][st] = +(rates[k][st] * factor).toFixed(2);
            seen.push(step[k]);
          } else rates[k][step[k]] = +(rates[k][step[k]] * 0.7 + v * 0.3).toFixed(2);
          keepOrder(rates[k]);
        }
      }
      if (flipped) { flipped = false; drive(); }
      for (const k of axes) wasMoving[k] = step[k] != null;
      samples.push({ t: +((now - started) / 1000).toFixed(2), f: +f.toFixed(3), T, pan: here.pan, tilt: here.tilt, zoom: here.zoom, ...(here.focus != null ? { focus: here.focus } : {}), steps: [step.pan, step.tilt, step.zoom], creep: [creep.pt, creep.zoom] });
      last = here; lastT = now;
      onProgress(f);
      if (f >= 1) break;

      const ahead = Math.min(1, f + 0.4 / T); // where it should be a moment from now
      const need = (k) => Math.abs(span[k]) / T; // counts/s the schedule asks for
      const slowest = (k) => rates[k][stepsOf(rates[k])[0]];

      // Pan and tilt share one command when creeping, so they creep together.
      const ptCreep = ["pan", "tilt"].some((k) => span[k] && need(k) < slowest(k) * 0.8);
      if (ptCreep) {
        if (!creep.pt) { step.pan = step.tilt = null; drive(); creep.pt = true; }
        const p = at("pan", ahead), t = at("tilt", ahead);
        // Each axis at a speed step a bit faster than it needs (step 1 for the creeping one), so
        // neither falls behind the point it's sent to.
        const sp = { pan: span.pan ? pickStep(rates.pan, need("pan") * 1.3) : 1, tilt: span.tilt ? pickStep(rates.tilt, need("tilt") * 1.3) : 1 };
        if (!sent.pt || sent.pt[0] !== p || sent.pt[1] !== t) { visca.goTo({ pan: p, tilt: t, zoom: null }, sp); sent.pt = [p, t]; }
      } else {
        if (creep.pt) { creep.pt = false; sent.pt = null; }
        let changed = false;
        for (const k of ["pan", "tilt"]) changed = steer(k) || changed;
        if (changed) drive();
      }
      const zCreep = span.zoom && need("zoom") < slowest("zoom") * 0.8;
      if (zCreep) {
        if (!creep.zoom) { step.zoom = null; zoom(); creep.zoom = true; }
        const z = at("zoom", ahead);
        // With focus steered, zoom goes every other tick (focus the other).
        if ((sent.zoom == null || Math.abs(sent.zoom - z) >= 4) && !(focusAt && sent.lensTurn === "zoom")) { visca.zoomTo(z); sent.zoom = z; lensBusy = true; }
      } else {
        if (creep.zoom) { creep.zoom = false; sent.zoom = null; }
        if (steer("zoom")) { zoom(); lensBusy = true; }
      }
      if (focusAt && !lensBusy) {
        const fz = Math.round(focusAt(ahead, { ...here, zoom: span.zoom ? at("zoom", ahead) : here.zoom }));
        if (Number.isFinite(fz) && fz !== sent.focus) { visca.focusTo(fz); sent.focus = fz; }
      }
      sent.lensTurn = lensBusy ? "zoom" : "focus";

      // Picks a driven axis's step: the schedule's speed plus a gentle catch-up, with a little
      // hysteresis so it doesn't flicker between two steps.
      function steer(k) {
        if (!span[k]) return false;
        const want = at(k, ahead), left = end[k] - here[k];
        const done = Math.sign(left) !== Math.sign(span[k]) || Math.abs(left) < (k === "zoom" ? 40 : 2);
        const v = Math.max(0, Math.sign(span[k]) * (span[k] / T + (want - here[k]) * 0.6));
        let s = done ? null : pickStep(rates[k], Math.max(v, slowest(k)));
        if (s != null && step[k] != null && s !== step[k]) {
          const cur = rates[k][step[k]], err = Math.abs(Math.log(cur / Math.max(v, 1e-6)));
          if (err < 0.18) s = step[k]; // current step is close enough: keep it
        }
        const d = Math.sign(span[k]);
        if (s !== step[k] || (s != null && d !== dir[k])) { step[k] = s; dir[k] = d; held[k] = 0; return true; }
        held[k]++;
        return false;
      }
    }
  } finally {
    step.pan = step.tilt = step.zoom = null;
    drive(); zoom();
  }
  const took = (Date.now() - started) / 1000;
  onDone({ at: new Date().toISOString(), from, to: end, took, stopped: !!signal?.aborted, samples });
  if (signal?.aborted) return { ok: false, stopped: true, took };
  // Land exactly on position 2, gently.
  visca.goTo({ pan: end.pan, tilt: end.tilt, zoom: end.zoom }, { pan: 1, tilt: 1 });
  return { ok: true, took };
}
