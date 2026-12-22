// Production chat with Backstage, the production dashboard on the NAS. Backstage keeps the
// messages; Camera Control polls GET /api/chat (the same every-second pattern as the HyperDeck,
// and online means IT ANSWERED, learned the hard way Dec 10) and sends with POST /api/chat and
// POST /api/chat/<id>/ack, carrying the chat key in an "x-chat-key" header. The key comes from
// Backstage (Admin → Production chat) and lives in config.json, which is gitignored.

import { needsAnswer } from "../public/lib-chatwire.js";

const POLL_MS = 1500;

export class Chat {
  /** deps: url() the Backstage address ("http://192.168.1.100:8080" or ""), key() the chat key,
   *  station() this computer's station name, note(text, {link, up}) for the log. */
  constructor(deps) {
    this.d = deps;
    this.state = null;      // { enabled, stations, messages } as Backstage sent it, or null
    this.online = false;
    this.problem = null;    // last send/ack error, shown until the next try works
    this.wasUp = false;
  }
  start() {
    clearInterval(this.timer);
    this.timer = setInterval(() => this.poll().catch(() => {}), POLL_MS);
    this.timer.unref?.();
    this.poll().catch(() => {});
  }
  stop() { clearInterval(this.timer); }

  base() {
    let u = String(this.d.url() ?? "").trim();
    if (!u) return null;
    if (!u.includes("://")) u = `http://${u}`;
    try { const p = new URL(u); return `${p.protocol}//${p.host}`; } catch { return null; }
  }

  async poll() {
    const base = this.base();
    if (!base) { this.state = null; this.online = false; return; }
    try {
      const r = await fetch(`${base}/api/chat`, { signal: AbortSignal.timeout(3000) });
      if (!r.ok) throw new Error(`answered ${r.status}`);
      const s = await r.json();
      this.state = {
        enabled: !!s.enabled,
        stations: Array.isArray(s.stations) ? s.stations.map(String) : [],
        // One message in a shape we don't know is skipped, not the lot.
        messages: (Array.isArray(s.messages) ? s.messages : []).filter((m) => m && typeof m.id === "string").map((m) => ({
          id: m.id, at: Number(m.at) || 0, from: String(m.from ?? ""), to: String(m.to ?? "all"),
          text: String(m.text ?? "").slice(0, 320), cue: !!m.cue, item: m.item ?? null, acks: m.acks && typeof m.acks === "object" ? m.acks : {},
        })).slice(0, 60),
      };
      if (!this.online) { this.online = true; this.d.note("Backstage chat: connected", { link: "Backstage chat", up: true }); this.wasUp = true; }
    } catch (e) {
      if (this.online) this.d.note(`Backstage chat: ${e?.name === "TimeoutError" ? "not answering" : "fetch failed"}`, { link: "Backstage chat" });
      this.online = false;
    }
  }

  async request(path, body) {
    const base = this.base();
    if (!base) return { ok: false, error: "Add Backstage's address in Setup → Backstage." };
    const key = String(this.d.key() ?? "");
    if (!key) return { ok: false, error: "Paste the chat key from Backstage (Admin → Production chat) in Setup → Backstage." };
    try {
      const r = await fetch(`${base}${path}`, {
        method: "POST", signal: AbortSignal.timeout(4000),
        headers: { "Content-Type": "application/json", "x-chat-key": key },
        body: JSON.stringify(body),
      });
      if (!r.ok) {
        let e = null;
        try { e = (await r.json())?.error; } catch {}
        this.problem = e || (r.status === 401
          ? "Backstage didn't accept the chat key. Copy it again from Backstage (Admin → Production chat) into Setup → Backstage."
          : r.status === 404
            ? "That isn't Backstage, or it's too old for chat. Check the address in Setup → Backstage."
            : `Backstage answered with an error (${r.status}).`);
        return { ok: false, error: this.problem };
      }
      this.problem = null;
      this.poll().catch(() => {}); // show the new message or ack right away
      return { ok: true };
    } catch {
      this.problem = "Backstage isn't answering.";
      return { ok: false, error: this.problem };
    }
  }

  /** Sends a message: to everyone, or to one station when it starts with @ and its name.
   *  `from` is the asking browser's station (its Operator-mode name when that names a
   *  station, Dec 22); without one it's this computer's default. */
  send(text, from) {
    const t = String(text ?? "").trim().slice(0, 320);
    if (!t) return Promise.resolve({ ok: false, error: "Nothing to send." });
    return this.request("/api/chat", { from: from || this.d.station(), text: t });
  }
  /** "Got it" for a message. */
  ack(id, from) { return this.request(`/api/chat/${encodeURIComponent(String(id))}/ack`, { from: from || this.d.station() }); }

  /** What the pages need, small enough to ride along in /api/state; unread and the banner
   *  are counted for the asking browser's station. */
  summary(station = this.d.station()) {
    if (!this.base()) return { setup: false };
    const s = this.state;
    const msgs = s?.messages ?? [];
    const waiting = msgs.filter((m) => needsAnswer(m, station));
    return {
      setup: true, online: this.online, enabled: !!s?.enabled, station,
      stations: s?.stations ?? [], keySet: !!String(this.d.key() ?? ""),
      unread: waiting.length, banner: waiting[0] ?? null,
      messages: msgs.slice(0, 20), problem: this.problem,
    };
  }
}
