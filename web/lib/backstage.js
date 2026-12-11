// Where we are in the service, from GrowPoint Backstage (github.com/gpproduction/backstage).
// Backstage already pulls the Planning Center plan (each item with its leader) and follows
// ProPresenter (which item is on screen). Camera Control reads its public dashboard state
// (GET /api/dashboard, no login), so it knows the item on now and the item up next, and who
// leads each. Read-only: nothing is ever sent to Backstage.

import { EventEmitter } from "node:events";

export const normalise = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** The plan item matching ProPresenter's live presentation (exact first, then containment),
 *  as Backstage's live.js matchItem does. A title can be on a plan twice (Dec 4: "Communion" at
 *  the top and in the service): then the first one after the item that was on (`afterId`), or
 *  else the last one, wins. */
export function matchItem(items, presentation, afterId = null) {
  const active = normalise(presentation);
  if (!active) return null;
  const c = (items || []).filter((i) => i.type !== "header").map((i) => ({ id: i.id, t: normalise(i.title) })).filter((i) => i.t);
  const pick = (list) => {
    if (list.length <= 1) return list[0]?.id ?? null;
    const at = c.findIndex((i) => i.id === afterId);
    return (at >= 0 ? list.find((x) => c.indexOf(x) > at) : null)?.id ?? list.at(-1).id;
  };
  return pick(c.filter((i) => i.t === active))
    ?? pick(c.filter((i) => Math.min(i.t.length, active.length) >= 4 && (active.includes(i.t) || i.t.includes(active))));
}

/** Who leads an item: Planning Center's Leader column (people), else Backstage's text column. */
export function leadersOf(item) {
  if (!item) return [];
  if (item.leaders?.length) return item.leaders.map((l) => ({ name: l.name, short: l.short || String(l.name || "").split(" ")[0], personId: l.personId ? String(l.personId) : null, photo: l.photo || null, prefix: l.prefix || null }));
  return item.leader ? String(item.leader).split(/\s*,\s*/).filter(Boolean).map((name) => ({ name, short: name.split(" ")[0], personId: null, photo: null })) : [];
}

const brief = (i) => (i ? { id: i.id, title: i.title, type: i.type, length: Number(i.length) || 0, leaders: leadersOf(i),
  note: i.type === "song" ? String(i.description || i.songNote || "").trim().slice(0, 300) || null : null } : null);

/** The item on now (ProPresenter / Backstage's live timing) and the next real item after it. */
export function whereWeAre(dash, previousId = null) {
  const real = (dash?.plan?.items || []).filter((i) => i.type !== "header");
  const nowId = dash?.live?.currentItemId || matchItem(real, dash?.propresenter?.activePresentation, previousId);
  const at = real.findIndex((i) => i.id === nowId);
  const now = at >= 0 ? real[at] : null;
  const next = at >= 0 ? real[at + 1] ?? null : null;
  return { now: brief(now), next: brief(next) };
}

export class Backstage extends EventEmitter {
  constructor(note = () => {}) {
    super();
    this.note = note;
    this.url = null;
    this.state = "not set up";
    this.dash = null;
    this.where = { now: null, next: null };
    this.timer = null;
  }

  set(url) {
    const u = String(url || "").trim().replace(/\/+$/, "");
    if (u === this.url) return;
    this.url = u || null;
    this.dash = null; this.where = { now: null, next: null };
    this.state = this.url ? "connecting" : "not set up";
    clearTimeout(this.timer);
    if (this.url) this.poll();
  }

  async poll() {
    clearTimeout(this.timer);
    if (!this.url) return;
    const url = this.url;
    try {
      const r = await fetch(`${url}/api/dashboard`, { signal: AbortSignal.timeout(4000) });
      if (!r.ok) throw new Error(`answered ${r.status}`);
      const dash = await r.json();
      if (url !== this.url) return;
      if (!dash || !("plan" in dash)) throw new Error("that isn't Backstage");
      this.dash = dash; this.dashAt = Date.now();
      if (this.state !== "connected") this.note(`Backstage at ${url}: connected`, { link: "backstage", up: true });
      this.state = "connected";
      const was = this.where;
      this.where = whereWeAre(dash, was.now?.id ?? this.lastNow ?? null);
      if (this.where.now) this.lastNow = this.where.now.id;
      if (was.now?.id !== this.where.now?.id) this.nowSince = Date.now();
      if (was.now?.id !== this.where.now?.id || was.next?.id !== this.where.next?.id) this.emit("change", this.where, was);
    } catch (e) {
      if (url !== this.url) return;
      if (this.state === "connected") this.note(`Backstage at ${url}: ${e.name === "TimeoutError" ? "no answer" : e.message}`, { link: "backstage", up: false });
      this.state = `can't reach Backstage (${e.name === "TimeoutError" ? "no answer" : e.message})`;
    }
    this.timer = setTimeout(() => this.poll(), this.state === "connected" ? 2000 : 8000);
  }

  /** For the pages: the plan, what's on now and next, and whether ProPresenter is followed. */
  summary() {
    if (!this.url) return null;
    const p = this.dash?.plan;
    return {
      url: this.url, state: this.state,
      plan: p ? { id: p.id, title: p.title || "", dates: p.dates || "", serviceTypeName: p.serviceTypeName || "" } : null,
      propresenter: !!this.dash?.propresenter?.connected,
      // HyperDeck / OBS status as Backstage's footer shows it (Dec 8, user), with how old it is so
      // the page can keep the running times ticking between polls.
      media: this.dash?.media ?? null, mediaAge: this.dashAt ? Date.now() - this.dashAt : null,
      now: this.where.now, next: this.where.next,
      // Everyone leading an item on this plan (a speaking pastor may lead the sermon without being
      // on a team), for "this week's people".
      leaders: [...new Map((p?.items || []).flatMap((i) => leadersOf(i)).filter((l) => l.personId).map((l) => [l.personId, l])).values()],
      // The order of service (headers and items), for the optional Service Flow column on Operate.
      items: (p?.items || []).map(brief),
      // How long the item on now has been going: Backstage's live timing when it runs, else since
      // Camera Control saw it change. ms since the epoch; length is the plan's, in seconds.
      timing: this.where.now ? { since: this.nowStartedAt() ?? this.nowSince ?? null, length: this.where.now.length || 0, nextLength: this.where.next?.length || 0 } : null,
    };
  }

  nowStartedAt() {
    const lv = this.dash?.live;
    if (!lv?.currentStartedAt || lv.currentItemId !== this.where.now?.id) return null;
    const t = typeof lv.currentStartedAt === "number" ? lv.currentStartedAt : Date.parse(lv.currentStartedAt);
    if (!Number.isFinite(t)) return null;
    const skew = this.dash.serverTime ? Date.now() - (typeof this.dash.serverTime === "number" ? this.dash.serverTime : Date.parse(this.dash.serverTime)) : 0;
    return t + (Number.isFinite(skew) ? skew : 0);
  }

  close() { clearTimeout(this.timer); this.url = null; }
}
