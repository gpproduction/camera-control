// Link to OBS (obs-websocket 5, built into OBS 28+). For Match Color it lists OBS's sources and
// takes stills of one (GetSourceScreenshot). The one change it makes: a chapter marker in the
// recording at each new service item (CreateRecordChapter, OBS 30.2+, Hybrid MP4), and only
// while OBS is recording. No scene switching, no streaming or recording start/stop. Only the
// requests listed in ALLOWED are ever sent.
//
// Uses Node's built-in WebSocket (Node 22+). The OBS password lives in the Keychain.

import crypto from "node:crypto";

const ALLOWED = new Set(["GetVersion", "GetInputList", "GetSceneList", "GetSourceScreenshot", "GetRecordStatus", "CreateRecordChapter"]);
const sha = (s) => crypto.createHash("sha256").update(s).digest("base64");

export class Obs {
  constructor(note = () => {}) {
    this.note = note;
    this.ws = null;
    this.ready = null;     // promise while connecting / connected
    this.pending = new Map();
    this.state = "not set up";
    this.version = "";
  }

  /** Connects (or reuses the connection). Resolves true when identified. */
  connect(host, port, password) {
    const target = `${host}:${port}`;
    if (this.ready && this.target === target && this.password === password) return this.ready;
    this.close();
    this.target = target; this.password = password;
    if (typeof WebSocket !== "function") { this.state = "needs Node.js 22 or newer"; return Promise.resolve(false); }
    this.state = "connecting";
    this.ready = new Promise((resolve) => {
      let ws;
      try { ws = new WebSocket(`ws://${target}`); } catch (e) { this.state = `can't connect (${e.message})`; this.ready = null; return resolve(false); }
      this.ws = ws;
      const fail = (why) => {
        if (this.ws !== ws) return;
        this.state = why; this.ws = null; this.ready = null;
        for (const p of this.pending.values()) p.reject(new Error(why));
        this.pending.clear();
        resolve(false);
      };
      const timer = setTimeout(() => { fail("OBS didn't answer"); try { ws.close(); } catch {} }, 5000);
      ws.onerror = () => fail(`can't reach OBS at ${target} (is OBS open, with Tools → WebSocket Server Settings → Enable on?)`);
      ws.onclose = (e) => fail(e.code === 4009 ? "wrong OBS password" : this.state === "connected" ? "OBS closed the connection" : `OBS closed the connection (${e.code})`);
      ws.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.op === 0) { // Hello
          const id = { rpcVersion: 1, eventSubscriptions: 0 };
          const auth = m.d.authentication;
          if (auth) {
            if (!password) { clearTimeout(timer); fail("OBS wants a password: enter it in Match Color → OBS"); try { ws.close(); } catch {} return; }
            id.authentication = sha(sha(password + auth.salt) + auth.challenge);
          }
          this.version = m.d.obsWebSocketVersion || "";
          ws.send(JSON.stringify({ op: 1, d: id }));
        } else if (m.op === 2) { clearTimeout(timer); this.state = "connected"; resolve(true); }
        else if (m.op === 7) {
          const p = this.pending.get(m.d.requestId); if (!p) return;
          this.pending.delete(m.d.requestId);
          if (m.d.requestStatus?.result) p.resolve(m.d.responseData ?? {});
          else p.reject(new Error(m.d.requestStatus?.comment || `OBS refused (${m.d.requestStatus?.code})`));
        }
      };
    });
    return this.ready;
  }

  request(type, data = {}) {
    if (!ALLOWED.has(type)) return Promise.reject(new Error(`${type} isn't allowed: the OBS link only reads, and adds chapter markers.`));
    if (!this.ws || this.state !== "connected") return Promise.reject(new Error(`OBS: ${this.state}`));
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error("OBS took too long")); }, 6000);
      this.pending.set(requestId, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.ws.send(JSON.stringify({ op: 6, d: { requestType: type, requestId, requestData: data } }));
    });
  }

  /** Names of OBS's inputs (cameras, capture cards…) and scenes. */
  async sources() {
    const [inputs, scenes] = await Promise.all([this.request("GetInputList"), this.request("GetSceneList")]);
    return {
      inputs: (inputs.inputs || []).map((i) => ({ name: i.inputName, kind: i.inputKind || i.unversionedInputKind || "" })),
      scenes: (scenes.scenes || []).map((s) => s.sceneName),
    };
  }

  /** A JPEG still of one source, as a Buffer. */
  async still(source, width = 1920) {
    const r = await this.request("GetSourceScreenshot", { sourceName: source, imageFormat: "jpg", imageWidth: width, imageCompressionQuality: 95 });
    const b64 = String(r.imageData || "").replace(/^data:image\/\w+;base64,/, "");
    if (!b64) throw new Error("OBS sent no picture");
    return Buffer.from(b64, "base64");
  }

  close() {
    const ws = this.ws; this.ws = null; this.ready = null;
    if (ws) { ws.onclose = null; ws.onerror = null; try { ws.close(); } catch {} }
    for (const p of this.pending.values()) p.reject(new Error("closed"));
    this.pending.clear();
    if (this.state === "connected") this.state = "closed";
  }
}
