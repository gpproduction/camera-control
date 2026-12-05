// Where we are in the service, from GrowPoint Backstage (github.com/gpproduction/backstage).
// Backstage already pulls the Planning Center plan (each item with its leader) and follows
// ProPresenter (which item is on screen). Camera Control reads its public dashboard state
// (GET /api/dashboard, no login), so it knows the item on now and the item up next, and who
// leads each. Read-only: nothing is ever sent to Backstage.

import { EventEmitter } from "node:events";

export const normalise = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** The plan item matching ProPresenter's live presentation (exact first, then containment),
 *  as Backstage's live.js matchItem does. */
export function matchItem(items, presentation) {
  const active = normalise(presentation);
  if (!active) return null;
  const c = (items || []).filter((i) => i.type !== "header").map((i) => ({ id: i.id, t: normalise(i.title) })).filter((i) => i.t);
  return c.find((i) => i.t === active)?.id
    ?? c.find((i) => Math.min(i.t.length, active.length) >= 4 && (active.includes(i.t) || i.t.includes(active)))?.id ?? null;
}

/** Who leads an item: Planning Center's Leader column (people), else Backstage's text column. */
export function leadersOf(item) {
  if (!item) return [];
  if (item.leaders?.length) return item.leaders.map((l) => ({ name: l.name, short: l.short || String(l.name || "").split(" ")[0], personId: l.personId ? String(l.personId) : null, photo: l.photo || null, prefix: l.prefix || null }));
  return item.leader ? String(item.leader).split(/\s*,\s*/).filter(Boolean).map((name) => ({ name, short: name.split(" ")[0], personId: null, photo: null })) : [];
}

const brief = (i) => (i ? { id: i.id, title: i.title, type: i.type, leaders: leadersOf(i) } : null);

/** The item on now (ProPresenter / Backstage's live timing) and the next real item after it. */
export function whereWeAre(dash) {
  const real = (dash?.plan?.items || []).filter((i) => i.type !== "header");
  const nowId = dash?.live?.currentItemId || matchItem(real, dash?.propresenter?.activePresentation);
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
      this.dash = dash;
      if (this.state !== "connected") this.note(`Backstage at ${url}: connected`);
      this.state = "connected";
      const was = this.where;
      this.where = whereWeAre(dash);
      if (was.now?.id !== this.where.now?.id || was.next?.id !== this.where.next?.id) this.emit("change", this.where, was);
    } catch (e) {
      if (url !== this.url) return;
      if (this.state === "connected") this.note(`Backstage at ${url}: ${e.message}`);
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
      now: this.where.now, next: this.where.next,
      // Everyone leading an item on this plan (a speaking pastor may lead the sermon without being
      // on a team), for "this week's people".
      leaders: [...new Map((p?.items || []).flatMap((i) => leadersOf(i)).filter((l) => l.personId).map((l) => [l.personId, l])).values()],
    };
  }

  close() { clearTimeout(this.timer); this.url = null; }
}
