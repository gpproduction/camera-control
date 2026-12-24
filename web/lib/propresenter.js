// Which part of the song is on the screens (Verse 2, Chorus 1, Bridge…), read from
// ProPresenter 7's open HTTP API (no login; the same one Backstage uses), so auto switch can
// cut like an operator who knows the song. Polls /v1/presentation/slide_index every second
// and re-reads /v1/presentation/active when the presentation changes; the flat slide index
// is walked through the arrangement in play to find the group's name. Verified against the
// real booth Dec 24 (ProPresenter 21.4, "O Come All Ye Faithful": groups Verse 1 / Pre-Chorus
// / Chorus 1 / Bridge / Tag; arrangements "Normal", "Christmas Eve" repeat groups by uuid;
// current_arrangement came back "", so the arrangement is found by its cue count).

/** The group play order of the arrangement in use: [{uuid, name, n}] or null when unknown. */
export function arrangeOrder(p) {
  if (!p) return null;
  const groups = (p.groups ?? []).map((g) => ({ uuid: g.uuid, name: g.name ?? "", n: (g.slides ?? []).length }));
  const byId = new Map(groups.map((g) => [g.uuid, g]));
  const arrs = p.arrangements ?? [];
  const named = p.current_arrangement ? arrs.find((a) => a.id?.uuid === p.current_arrangement) : null;
  const cur = named ?? arrs.find((a) => a.total_cues === p.total_cues);
  const order = cur ? (cur.groups ?? []).map((u) => byId.get(u)).filter(Boolean) : groups;
  // If the expansion doesn't add up to the cue count, the mapping would lie: give nothing.
  const total = order.reduce((t, g) => t + g.n, 0);
  return total === p.total_cues ? order : null;
}

/** The group name at a flat slide index, or null. */
export function groupAt(order, index) {
  if (!order || !(index >= 0)) return null;
  let at = 0;
  for (const g of order) { at += g.n; if (index < at) return g.name; }
  return null;
}

/** verse → the leader sings; chorus (and bridge, vamp) → everyone does, go wide; else null. */
export function lyricKind(group) {
  const g = String(group ?? "").toLowerCase();
  if (/verse/.test(g)) return "verse";
  if (/chorus|bridge|vamp/.test(g)) return "chorus"; // "Pre-Chorus" builds like one
  return null;
}

export class ProPresenter {
  /** deps: where() → {host, port}; wanted() → poll at all?; note(text, opts) optional. */
  constructor(d) {
    this.d = d;
    this.online = false;
    this.pres = null;      // { uuid, name, order }
    this.group = null;     // the group name on screen
    this.changedAt = 0;    // when the group last changed
    this.checkedAt = 0;
    this.timer = null;
  }
  start() { if (!this.timer) { this.timer = setInterval(() => this.poll().catch(() => {}), 1000); this.timer.unref?.(); } }
  stop() { clearInterval(this.timer); this.timer = null; }
  base() { const w = this.d.where() ?? {}; return w.host ? `http://${w.host}:${w.port || 1025}` : null; }

  async get(p) {
    const r = await fetch(this.base() + p, { signal: AbortSignal.timeout(2500) });
    if (!r.ok) throw new Error(`ProPresenter answered ${r.status}`);
    return r.json();
  }

  async poll() {
    if (!this.base() || !this.d.wanted()) { this.online = false; this.setGroup(null); return; }
    try {
      const si = (await this.get("/v1/presentation/slide_index"))?.presentation_index;
      const was = this.online;
      this.online = true; this.checkedAt = Date.now();
      if (!was) this.d.note?.(`ProPresenter at ${this.base().slice(7)}: connected`, { link: "ProPresenter", up: true });
      const uuid = si?.presentation_id?.uuid;
      if (!uuid || si.index == null) { this.setGroup(null); return; }
      if (!this.pres || this.pres.uuid !== uuid) {
        const p = (await this.get("/v1/presentation/active"))?.presentation;
        this.pres = p?.id?.uuid === uuid ? { uuid, name: p.id?.name ?? "", order: arrangeOrder(p) } : null;
      }
      this.setGroup(groupAt(this.pres?.order, si.index));
    } catch {
      if (this.online) this.d.note?.("ProPresenter stopped answering", { link: "ProPresenter" });
      this.online = false; this.pres = null; this.setGroup(null);
    }
  }

  setGroup(name) { if (name !== this.group) { this.group = name; this.changedAt = Date.now(); } }

  /** For auto switch: what the room is singing right now, or null when unknown/stale. */
  lyric() {
    if (!this.online || !this.group || Date.now() - this.checkedAt > 6000) return null;
    return { group: this.group, kind: lyricKind(this.group), changedAt: this.changedAt };
  }

  summary() {
    const w = this.d.where() ?? {};
    return { host: w.host ?? "", port: w.port ?? 1025, on: !!this.d.wanted(), online: this.online, presentation: this.pres?.name ?? null, group: this.online ? this.group : null };
  }
}
