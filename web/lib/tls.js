// https for the booth (Dec 5): Chrome marks plain-http pages "Not Secure", and an installed
// Chrome app shows that in its title bar. So Camera Control also serves https (port 8443) with a
// certificate from its own small certificate authority, made on this Mac with openssl:
//
//   certs/ca.pem, ca-key.pem   the authority (10 years). Each booth computer trusts ca.pem once.
//   certs/cert.pem, key.pem    this Mac's certificate, signed by it, for every address the Mac
//                              has now (plus localhost and <name>.local). 800 days: Apple refuses
//                              server certificates longer than 825 days.
//
// The Mac's certificate is made again when an address is missing or it's within 30 days of
// expiring; the authority is kept, so the booth computers never have to trust it again.
// Works with macOS's own openssl (LibreSSL) and OpenSSL 3: config files only, no -addext.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const DAY = 86400_000;

export function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === "IPv4" && !a.internal).map((a) => a.address);
}

function openssl(args, cwd) {
  const r = spawnSync("openssl", args, { cwd, encoding: "utf8" });
  if (r.error) throw new Error("openssl isn't available");
  if (r.status !== 0) throw new Error(`openssl ${args[0]}: ${(r.stderr || "").trim().split("\n").pop()}`);
  return r.stdout;
}

/** Makes or refreshes the certificates; returns { key, cert, ca, names, ips, until, fingerprint } or throws. */
export function ensureCerts(dir, now = Date.now()) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = (f) => path.join(dir, f);
  const host = os.hostname().replace(/\.local$/i, "").replace(/[^A-Za-z0-9-]/g, "") || "mac";
  const ips = [...new Set(["127.0.0.1", ...lanAddresses()])];
  const names = [...new Set(["localhost", host, `${host}.local`])];
  // The certificate's name (CN) holds at most 64 characters, and some Macs' names are longer
  // (GitHub's test Macs are): the CA's name keeps the first 40; the full name stays in the SAN.

  if (!fs.existsSync(p("ca.pem")) || !fs.existsSync(p("ca-key.pem"))) {
    fs.writeFileSync(p("ca.cnf"), `[req]
distinguished_name = dn
prompt = no
x509_extensions = v3_ca
[dn]
CN = Camera Control (${host.slice(0, 40)})
O = Camera Control
[v3_ca]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
`);
    openssl(["genrsa", "-out", "ca-key.pem", "2048"], dir);
    openssl(["req", "-new", "-x509", "-days", "3650", "-sha256", "-key", "ca-key.pem", "-out", "ca.pem", "-config", "ca.cnf"], dir);
    fs.chmodSync(p("ca-key.pem"), 0o600);
    fs.rmSync(p("cert.json"), { force: true });
  }

  let meta = null;
  try { meta = JSON.parse(fs.readFileSync(p("cert.json"), "utf8")); } catch {}
  const fresh = meta && fs.existsSync(p("cert.pem")) && fs.existsSync(p("key.pem"))
    && ips.every((i) => meta.ips?.includes(i)) && names.every((n) => meta.names?.includes(n)) && meta.until - now > 30 * DAY;
  if (!fresh) {
    // Keep addresses the Mac had before too (it may be on Wi-Fi and Ethernet at different times).
    const allIps = [...new Set([...ips, ...(meta?.ips ?? [])])].slice(0, 20);
    const san = [...names.map((n, i) => `DNS.${i + 1} = ${n}`), ...allIps.map((a, i) => `IP.${i + 1} = ${a}`)].join("\n");
    fs.writeFileSync(p("cert.cnf"), `[req]
distinguished_name = dn
prompt = no
[dn]
CN = ${allIps.find((a) => a !== "127.0.0.1") ?? "localhost"}
O = Camera Control
[ext]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = @san
[san]
${san}
`);
    openssl(["genrsa", "-out", "key.pem", "2048"], dir);
    openssl(["req", "-new", "-key", "key.pem", "-out", "cert.csr", "-config", "cert.cnf"], dir);
    openssl(["x509", "-req", "-in", "cert.csr", "-CA", "ca.pem", "-CAkey", "ca-key.pem", "-set_serial", "0x" + crypto.randomBytes(12).toString("hex"),
      "-days", "800", "-sha256", "-out", "cert.pem", "-extfile", "cert.cnf", "-extensions", "ext"], dir);
    fs.chmodSync(p("key.pem"), 0o600);
    fs.rmSync(p("cert.csr"), { force: true });
    meta = { ips: allIps, names, until: now + 800 * DAY, at: new Date(now).toISOString() };
    fs.writeFileSync(p("cert.json"), JSON.stringify(meta, null, 2));
  }
  const ca = fs.readFileSync(p("ca.pem"));
  return { key: fs.readFileSync(p("key.pem")), cert: fs.readFileSync(p("cert.pem")), ca, ...meta, fingerprint: new crypto.X509Certificate(ca).fingerprint256 };
}
