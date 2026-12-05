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

// ---------- access password (easier than the access key to type on an iPad) ----------
// Stored only as a salted scrypt hash in web/.access-password (readable only by this user).
// Signing in gives the browser a random sign-in token; only its SHA-256 is kept, in
// web/.access-sessions, so a restart doesn't sign everyone out.

const SCRYPT = { N: 16384, r: 8, p: 1 };

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(pw).normalize("NFC"), salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${salt.toString("base64")}$${h.toString("base64")}`;
}

export function checkPassword(pw, stored) {
  const [kind, n, salt, hash] = String(stored || "").split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const want = Buffer.from(hash, "base64");
  const got = crypto.scryptSync(String(pw ?? "").normalize("NFC"), Buffer.from(salt, "base64"), want.length, { ...SCRYPT, N: Number(n) });
  return crypto.timingSafeEqual(got, want);
}

export class Access {
  constructor(dir) {
    this.pwFile = `${dir}/.access-password`;
    this.sessFile = `${dir}/.access-sessions`;
    this.sessions = new Set();
    try { for (const h of JSON.parse(fs.readFileSync(this.sessFile, "utf8"))) this.sessions.add(h); } catch {}
    this.fails = new Map(); // address -> [times]
  }
  stored() { try { return fs.readFileSync(this.pwFile, "utf8").trim(); } catch { return ""; } }
  hasPassword() { return !!this.stored(); }
  setPassword(pw) {
    fs.writeFileSync(this.pwFile, hashPassword(pw) + "\n", { mode: 0o600 });
    this.sessions.clear(); // a new password signs out every browser
    this.save();
  }
  /** Too many wrong passwords from this address in the last 5 minutes. */
  limited(addr) {
    const now = Date.now(), t = (this.fails.get(addr) || []).filter((x) => now - x < 5 * 60_000);
    this.fails.set(addr, t);
    return t.length >= 8;
  }
  /** A sign-in token for the right password, or null. */
  signIn(pw, addr) {
    if (this.limited(addr) || !checkPassword(pw, this.stored())) { this.fails.get(addr)?.push(Date.now()); return null; }
    this.fails.delete(addr);
    const token = crypto.randomBytes(24).toString("base64url");
    this.sessions.add(this.digest(token));
    this.save();
    return token;
  }
  /** The right password? (counts wrong tries like signIn, but makes no sign-in token) */
  check(pw, addr) {
    if (this.limited(addr) || !checkPassword(pw, this.stored())) { this.fails.get(addr)?.push(Date.now()); return false; }
    this.fails.delete(addr);
    return true;
  }
  signOut(token) { if (this.sessions.delete(this.digest(token))) this.save(); }
  valid(token) { return !!token && this.sessions.has(this.digest(token)); }
  digest(t) { return crypto.createHash("sha256").update(String(t)).digest("base64url"); }
  save() {
    const list = [...this.sessions].slice(-200);
    fs.writeFileSync(this.sessFile, JSON.stringify(list), { mode: 0o600 });
  }
}
