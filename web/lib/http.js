// Small HTTP client for the camera's own web commands, with Digest login (MD5 or SHA-256).
// The camera's username and password come from the Keychain on the production Mac.
//
// Speed: the preview asks for a picture several times a second, so connections are kept
// open, and the camera's Digest challenge is remembered and reused (counting requests,
// as RFC 7616 allows). Most requests then take one round trip instead of two.

import http from "node:http";
import crypto from "node:crypto";

const hash = (alg, s) => crypto.createHash(alg).update(s).digest("hex");
const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
const challenges = new Map(); // "host:port" -> { fields, nc }

function once(host, port, path, headers, timeout, method = "GET", body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path, method, headers: body ? { ...headers, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : headers, timeout, agent }, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > 8 * 1024 * 1024) { req.destroy(new Error("camera answer too large")); return; } // a picture is well under this
        chunks.push(c);
      });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("timeout", () => req.destroy(new Error(`no answer from ${host} within ${timeout} ms`)));
    req.on("error", reject);
    req.end(body ?? undefined);
  });
}

function parseChallenge(challenge) {
  const f = {};
  for (const m of challenge.matchAll(/(\w+)="?([^",]*)"?/g)) f[m[1].toLowerCase()] = m[2];
  return f;
}

function digestHeader(state, { user, pass }, path, method = "GET") {
  const f = state.fields;
  // PTZOptics G3 firmware asks for SHA-256; older cameras use MD5 (RFC 7616).
  const name = (f.algorithm || "MD5").toUpperCase();
  const sess = name.endsWith("-SESS");
  const alg = name.startsWith("SHA-256") ? "sha256" : "md5";
  const H = (x) => hash(alg, x);
  const cnonce = crypto.randomBytes(8).toString("hex");
  state.nc += 1;
  const nc = state.nc.toString(16).padStart(8, "0");
  let ha1 = H(`${user}:${f.realm}:${pass}`);
  if (sess) ha1 = H(`${ha1}:${f.nonce}:${cnonce}`);
  const ha2 = H(`${method}:${path}`);
  const qop = f.qop ? f.qop.split(",")[0].trim() : null;
  const response = qop ? H(`${ha1}:${f.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : H(`${ha1}:${f.nonce}:${ha2}`);
  let h = `Digest username="${user}", realm="${f.realm}", nonce="${f.nonce}", uri="${path}", algorithm=${f.algorithm || "MD5"}, response="${response}"`;
  if (qop) h += `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"`;
  if (f.opaque) h += `, opaque="${f.opaque}"`;
  return h;
}

/** GET a path on the camera, logging in with Basic or Digest if it asks. */
export function cameraGet(host, path, login, timeout = 4000, port = 80) {
  return cameraRequest(host, path, login, { timeout, port });
}

/** Any request to the camera (method, JSON body), with the same login handling. */
export async function cameraRequest(host, path, login, { timeout = 4000, port = 80, method = "GET", json = null } = {}) {
  const body = json == null ? null : JSON.stringify(json);
  const key = `${host}:${port}`;
  const known = challenges.get(key);
  // The first request goes without a login so the camera says how it wants one; the
  // password is only ever sent as a Digest answer, never in the clear (Basic).
  const headers = login?.user && known ? { Authorization: digestHeader(known, login, path, method) } : {};
  let r = await once(host, port, path, headers, timeout, method, body);
  const challenge = r.headers["www-authenticate"];
  if (r.status === 401 && login?.user && challenge && /digest/i.test(challenge)) {
    // New or expired nonce: remember the fresh challenge and answer it once.
    const state = { fields: parseChallenge(challenge), nc: 0 };
    challenges.set(key, state);
    r = await once(host, port, path, { Authorization: digestHeader(state, login, path, method) }, timeout, method, body);
    if (r.status === 401) challenges.delete(key);
  }
  return r;
}
