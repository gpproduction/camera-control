// The keeper (Dec 8, user: "a way for you to auto update from Claude"). `node server.js` — however it's
// started: Terminal (npm start), the login item, or the menu-bar app — first becomes this small
// keeper, which runs the real server as a child (CC_CHILD=1) and starts it again when it exits with
// RESTART (75): that's how POST /api/update restarts into the new version. If the server stops by
// itself, the keeper starts it again too (at most 5 times in 2 minutes). Ctrl-C / quit / Stop reach
// both. The keeper itself only changes when Camera Control is restarted by hand.

import { spawn } from "node:child_process";

export const RESTART = 75;
const stamp = () => new Date().toLocaleString();

export function keep() {
  return new Promise(() => {
    let child = null, stopping = false, crashes = [];
    const start = (why = "start") => {
      child = spawn(process.execPath, process.argv.slice(1), { stdio: "inherit", env: { ...process.env, CC_CHILD: "1", CC_START: why } });
      child.on("exit", (code, signal) => {
        if (stopping) return process.exit(0);
        if (code === RESTART) { console.log(`${stamp()}  [keeper] restarting Camera Control (update)`); return setTimeout(() => start("update"), 300); }
        const now = Date.now();
        crashes = crashes.filter((t) => now - t < 120000); crashes.push(now);
        if (crashes.length > 5) { console.log(`${stamp()}  [keeper] Camera Control keeps stopping; not starting it again`); return process.exit(code ?? 1); }
        console.log(`${stamp()}  [keeper] Camera Control stopped by itself (${signal ?? code}); starting it again`);
        setTimeout(() => start("crash"), 2000);
      });
    };
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => {
      if (stopping) return;
      stopping = true;
      if (child && child.exitCode === null) child.kill(sig === "SIGHUP" ? "SIGTERM" : sig); else process.exit(0);
      setTimeout(() => process.exit(0), 4000).unref();
    });
    start();
  });
}
