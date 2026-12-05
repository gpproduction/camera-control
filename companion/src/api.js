// Talking to the Camera Control server: sign in (access password or key), read the state,
// send commands. Plain fetch (Node 22).

export class CameraControl {
  constructor({ host, port, secret, log = () => {} }) {
    this.base = `http://${host}:${port}`;
    this.secret = secret || "";
    this.token = null; // what goes in X-Access-Key: the key itself, or a sign-in token
    this.log = log;
  }

  headers() {
    return { "Content-Type": "application/json", ...(this.token ? { "X-Access-Key": this.token } : {}) };
  }

  /** Works out how to get in: no key needed (server only open to this machine), the access
   *  key itself, or the access password (signs in for a token). */
  async connect() {
    const open = await fetch(`${this.base}/api/state`, { signal: AbortSignal.timeout(4000) });
    if (open.ok) { this.token = null; return; }
    if (open.status !== 401) throw new Error(`Camera Control answered ${open.status}`);
    if (!this.secret) throw new Error("Camera Control wants the access password (enter it in this connection's settings)");
    const asKey = await fetch(`${this.base}/api/state`, { headers: { "X-Access-Key": this.secret }, signal: AbortSignal.timeout(4000) });
    if (asKey.ok) { this.token = this.secret; return; }
    const r = await fetch(`${this.base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: this.secret }), signal: AbortSignal.timeout(6000) });
    const j = await r.json().catch(() => ({}));
    if (!j.ok || !j.token) throw new Error(j.error || "Wrong access password");
    this.token = j.token;
  }

  async get(path) {
    const r = await fetch(this.base + path, { headers: this.headers(), signal: AbortSignal.timeout(5000) });
    if (r.status === 401) { this.token = null; throw Object.assign(new Error("Not signed in"), { auth: true }); }
    return r.json();
  }

  async post(path, body = {}) {
    const r = await fetch(this.base + path, { method: "POST", headers: this.headers(), body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    if (r.status === 401) { this.token = null; throw Object.assign(new Error("Not signed in"), { auth: true }); }
    const j = await r.json().catch(() => ({}));
    if (j.live) this.log("warn", `${j.error} Tick "Move even if Live" on the button to allow it.`);
    else if (j.ok === false && j.error) this.log("warn", j.error);
    return j;
  }
}
