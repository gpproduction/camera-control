// Small HTTP client for the camera's own web commands, with Basic and Digest login.
// The camera's username and password come from the config file on the production Mac.

import http from "node:http";
import crypto from "node:crypto";

const hash = (alg, s) => crypto.createHash(alg).update(s).digest("hex");

function once(host, port, path, headers, timeout) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path, method: "GET", headers, timeout }, (res) => {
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
    req.end();
  });
}

function digestHeader(challenge, { user, pass }, path) {
  const f = {};
  for (const m of challenge.matchAll(/(\w+)="?([^",]*)"?/g)) f[m[1].toLowerCase()] = m[2];
  // PTZOptics G3 firmware asks for SHA-256; older cameras use MD5 (RFC 7616).
  const name = (f.algorithm || "MD5").toUpperCase();
  const sess = name.endsWith("-SESS");
  const alg = name.startsWith("SHA-256") ? "sha256" : "md5";
  const H = (x) => hash(alg, x);
  const cnonce = crypto.randomBytes(8).toString("hex");
  const nc = "00000001";
  let ha1 = H(`${user}:${f.realm}:${pass}`);
  if (sess) ha1 = H(`${ha1}:${f.nonce}:${cnonce}`);
  const ha2 = H(`GET:${path}`);
  const qop = f.qop ? f.qop.split(",")[0].trim() : null;
  const response = qop ? H(`${ha1}:${f.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : H(`${ha1}:${f.nonce}:${ha2}`);
  let h = `Digest username="${user}", realm="${f.realm}", nonce="${f.nonce}", uri="${path}", algorithm=${f.algorithm || "MD5"}, response="${response}"`;
  if (qop) h += `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"`;
  if (f.opaque) h += `, opaque="${f.opaque}"`;
  return h;
}

/** GET a path on the camera, logging in with Basic or Digest if it asks. */
export async function cameraGet(host, path, login, timeout = 4000, port = 80) {
  const basic = login?.user ? { Authorization: "Basic " + Buffer.from(`${login.user}:${login.pass ?? ""}`).toString("base64") } : {};
  let r = await once(host, port, path, basic, timeout);
  const challenge = r.headers["www-authenticate"];
  if (r.status === 401 && login?.user && challenge && /digest/i.test(challenge)) {
    r = await once(host, port, path, { Authorization: digestHeader(challenge, login, path) }, timeout);
  }
  return r;
}
