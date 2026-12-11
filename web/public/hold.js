// Hold inside the lines (Dec 6, user: "I want tracking to start at the inmost bounding lines").
// The camera's own tracking corrects every few steps ("robotic"), and it has no dead-zone
// setting (checked every option on its web page). So this mode turns the camera's tracking off
// and watches the picture itself: while the person's eyes stay between the inner safety lines
// (the 4:3 lines inside the 90% box, 16.25% and 83.75% across) the camera holds still; once they
// cross one, it pans with an eased start and stop (lib/ease.js) to put them back in the middle,
// then holds again. Pan only: the height and zoom stay as the operator set them. Runs in the browser that started it.

import * as M from "./shotmath.js";
import { api } from "./client.js";
import { findPeople, grab, sleep, NEAR_CROPS } from "./finder.js";

export const INNER = { left: 0.1625, right: 0.8375 };
const EVERY = 350;     // ms between looks
const JUMP = 0.3;      // a person further than this from the last place isn't the same person

/** Starts holding; returns a function that stops it. status(text) reports what it's doing. */
export function startHold({ cam, status = () => {}, allowLive = true, target = 0.5 }) {
  const camId = cam.id, cal = cam.calibration;
  let stopped = false, lastX = null, missing = 0;
  (async () => {
    status("Holding: moves when he crosses a line");
    while (!stopped) {
      const t0 = Date.now();
      try {
        const bmp = await grab(camId);
        const people = await findPeople(bmp, NEAR_CROPS);
        bmp.close?.();
        if (stopped) break;
        const from = lastX ?? 0.5;
        const near = people.map((q) => ({ q, d: Math.abs(q.eye.x - from) })).sort((a, b) => a.d - b.d)[0];
        if (!near || (lastX != null && near.d > JUMP)) {
          if (++missing === 6) status("Holding: can't see him; staying put");
        } else {
          missing = 0;
          lastX = near.q.eye.x;
          if (lastX < INNER.left || lastX > INNER.right) {
            const at = (await api(`/api/cam/${camId}/position`))?.position;
            if (at && !stopped) {
              const v = M.viewOf(cal, at);
              const right = M.angles({ x: lastX, y: 0.5 }, v.fov).right - M.angles({ x: target, y: 0.5 }, v.fov).right;
              const pan = Math.round((v.pan + right) * cal.panCpd);
              status("Re-centring…");
              // Eased (lib/ease.js): starts slow, speeds up, slows into the middle; ~2 s.
              const r = await api(`/api/cam/${camId}/ease-pan`, { pan, seconds: 2, allowLive });
              if (!r?.ok) { status(r?.error || "The camera didn't move."); if (r?.live) break; }
              lastX = target;
              await sleep(300); // let the picture catch up before looking again
              if (!stopped) status("Holding: moves when he crosses a line");
            }
          }
        }
      } catch (e) { status(e.message || "Can't see the picture."); await sleep(1500); }
      await sleep(Math.max(0, EVERY - (Date.now() - t0)));
    }
  })();
  return () => { stopped = true; };
}
