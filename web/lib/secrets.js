// Camera logins and the page's access key. On a Mac the camera password lives in the
// login Keychain (SECURITY.md: never in the settings file). Elsewhere (tests, CI) it falls
// back to memory only, so it's never written to disk in the clear.

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";

const SERVICE = "Camera Control (web)";
const onMac = process.platform === "darwin" && !process.env.CAMERA_CONTROL_NO_KEYCHAIN;
const memory = new Map();

const run = (args, input) => new Promise((resolve) => {
  execFile("/usr/bin/security", args, { timeout: 5000 }, (err, stdout) => resolve(err ? null : stdout.replace(/\n$/, "")));
});

export async function getPassword(account) {
  if (!onMac) return memory.get(account) ?? null;
  return run(["find-generic-password", "-s", SERVICE, "-a", account, "-w"]);
}

export async function setPassword(account, password) {
  if (!onMac) { memory.set(account, password); return true; }
  // -U updates an existing item. The password goes as an argument to Apple's own tool,
  // which runs only on this Mac and isn't logged.
  return (await run(["add-generic-password", "-U", "-s", SERVICE, "-a", account, "-w", password])) !== null;
}

export async function deletePassword(account) {
  if (!onMac) { memory.delete(account); return; }
  await run(["delete-generic-password", "-s", SERVICE, "-a", account]);
}

/** The key every page request must carry when the app is opened to other devices. Made
 *  once, kept in a file only this Mac's user can read. */
export function accessKey(file) {
  try { const k = fs.readFileSync(file, "utf8").trim(); if (k.length >= 20) return k; } catch {}
  const k = crypto.randomBytes(18).toString("base64url");
  fs.writeFileSync(file, k + "\n", { mode: 0o600 });
  return k;
}

export function sameKey(a, b) {
  const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
