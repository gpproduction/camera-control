// An eased pan (Dec 6, user: small moves look robotic "because it's not fluid"). An absolute VISCA
// move starts and stops at one fixed speed. This drives the pan at the camera's own speed steps
// instead: it starts at the slowest step, adds a step every RAMP ms, slows down as it nears the
// target (from how far each step really goes per second), stops, then lands exactly with a tiny
// absolute move at the slowest speed. Tilt and zoom stay where they are. Used by Hold inside lines.
//
// **Trail-off (Dec 20, user: panning should mimic "a camera operator that would trail off slowing
// down on a fluid head")**: `trail` is how many seconds of travel the slow-down is spread over
// (was a fixed 0.6, a brisk stop). At 1.2 the braking starts earlier and the distance-based step-down
// naturally spends longest at the slowest steps, so the pan dies into the stop the way a weighted
// fluid head does: for a 160-count re-centre the tail is ~2 s of visible easing ending in a ~1 s
// glide at step 1. The start still ramps a step every `ramp` ms.
//
// Measured on the Move 4K (moving-shots work, Dec 4): pan step 1 ≈ 22.5 counts/s, step 3 ≈ 37;
// 15 + 7.5 × step fits the low steps (the ones braking uses). Higher steps run faster than that
// (Dec 6: step 6 ≈ 110 counts/s), so the top speed is a little quicker than asked; harmless.
// **Tried on the real camera Dec 6** (zoomed out, 160 counts each way): steps 1,2,3,4,5,6,4,2,1,
// 22 → 114 → 21 counts/s, ~3 s, landed within 1–2 counts.

export const countsPerSec = (step) => 15 + 7.5 * step;

/** The fastest step that can still slow to a stop within `remaining` counts, given ~`brake` s of travel. */
export function brakeStep(remaining, brake = 0.6) {
  return Math.max(1, Math.floor((Math.abs(remaining) / brake - 15) / 7.5));
}

/** The top step for this distance: about `seconds` for the whole move, between 1 and `cap`. */
export function topStep(distance, seconds = 2, cap = 6) {
  return Math.max(1, Math.min(cap, Math.round((Math.abs(distance) / seconds - 15) / 7.5)));
}

/**
 * Pans to `target` (camera counts) with an eased start and stop. `visca` needs position(),
 * driveSteps(pan, tilt) and goTo(). Resolves { arrived, position, steps } (steps: speeds used).
 */
export async function easePan(visca, target, { seconds = 2, cap = 6, tick = 100, ramp = 220, trail = 1.2, timeout = 15000, tolerance = 4, cancelled = () => false } = {}) {
  const start = await visca.position();
  if (!start) return { arrived: false, position: null, steps: [] };
  const dir = Math.sign(target - start.pan);
  if (!dir || Math.abs(target - start.pan) <= tolerance) return { arrived: true, position: start, steps: [] };
  const top = topStep(target - start.pan, seconds, cap);
  const t0 = Date.now(), steps = [];
  let here = start, last = 0;
  try {
    while (Date.now() - t0 < timeout && !cancelled()) {
      const remaining = (target - here.pan) * dir; // counts still to go, in the direction of travel
      if (remaining <= tolerance) break;
      const step = Math.min(top, 1 + Math.floor((Date.now() - t0) / ramp), brakeStep(remaining, trail));
      if (step !== last) { visca.driveSteps(dir * step, 0); last = step; steps.push(step); }
      await new Promise((r) => setTimeout(r, tick));
      const p = await visca.position();
      if (!p) break;
      here = p;
    }
  } finally {
    visca.driveSteps(0, 0);
  }
  // Land exactly: a tiny move at the slowest speed (the stop leaves it a few counts short or over).
  await new Promise((r) => setTimeout(r, 150));
  const after = (await visca.position()) ?? here;
  if (Math.abs(after.pan - target) > 2) {
    visca.goTo({ pan: target, tilt: after.tilt }, { pan: 0x01, tilt: 0x01 });
    await new Promise((r) => setTimeout(r, 400));
  }
  const end = (await visca.position()) ?? after;
  return { arrived: Math.abs(end.pan - target) <= 6, position: end, steps };
}
