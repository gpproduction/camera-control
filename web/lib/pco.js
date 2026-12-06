// Read-only link to Planning Center Services, for Stage Scan: who is serving on the next plan
// (name, position, photo), so the operator can tap a vocalist's photo to name their shot.
// Uses a Personal Access Token (app ID + secret, kept in the Keychain). Only GET requests, only
// to api.planningcenteronline.com (or CAMERA_CONTROL_PCO_URL in tests).

const BASE = process.env.CAMERA_CONTROL_PCO_URL || "https://api.planningcenteronline.com";
const PHOTO = /^https:\/\/avatars\.planningcenteronline\.com\//;

export class Pco {
  constructor(appId, secret) {
    this.auth = "Basic " + Buffer.from(`${appId}:${secret}`).toString("base64");
  }

  async get(path) {
    const r = await fetch(BASE + path, { headers: { Authorization: this.auth, Accept: "application/json" }, signal: AbortSignal.timeout(10000) });
    if (r.status === 401) throw new Error("Planning Center didn't accept the token. Check the app ID and secret.");
    if (r.status === 403) throw new Error("This Planning Center token can't see Services.");
    if (!r.ok) throw new Error(`Planning Center answered ${r.status}.`);
    return r.json();
  }

  async serviceTypes() {
    const j = await this.get("/services/v2/service_types?per_page=100&order=sequence");
    return j.data.map((d) => ({ id: d.id, name: d.attributes.name }));
  }

  /** The next plan (today's counts as next until it's over), or the latest one if none is ahead. */
  async nextPlan(serviceTypeId) {
    const st = encodeURIComponent(serviceTypeId);
    // "future" includes today's plan all day (seen Dec 6: still today's people that afternoon),
    // so skip a plan whose service started more than 4 hours ago when there's a later one.
    let j = await this.get(`/services/v2/service_types/${st}/plans?filter=future&order=sort_date&per_page=2`);
    if (!j.data.length) j = await this.get(`/services/v2/service_types/${st}/plans?filter=past&order=-sort_date&per_page=1`);
    const started = (x) => Date.parse(x?.attributes?.sort_date || "") || Infinity;
    const p = j.data.length > 1 && Date.now() - started(j.data[0]) > 4 * 3600_000 ? j.data[1] : j.data[0];
    return p ? { id: p.id, title: p.attributes.title || "", dates: p.attributes.dates || "", sortDate: p.attributes.sort_date } : null;
  }

  /** One plan by id (Backstage's plan, so both agree on which Sunday it is), or null. */
  async plan(serviceTypeId, planId) {
    try {
      const j = await this.get(`/services/v2/service_types/${encodeURIComponent(serviceTypeId)}/plans/${encodeURIComponent(planId)}`);
      const p = j.data; return p ? { id: p.id, title: p.attributes.title || "", dates: p.attributes.dates || "", sortDate: p.attributes.sort_date } : null;
    } catch { return null; }
  }

  /** People on a plan, one entry per person (positions joined), without those who declined. */
  async people(serviceTypeId, planId) {
    const st = encodeURIComponent(serviceTypeId), pl = encodeURIComponent(planId);
    const out = new Map();
    let path = `/services/v2/service_types/${st}/plans/${pl}/team_members?include=team&per_page=100`;
    for (let page = 0; path && page < 5; page++) {
      const j = await this.get(path);
      const teams = new Map((j.included || []).filter((x) => x.type === "Team").map((t) => [t.id, t.attributes.name]));
      for (const d of j.data) {
        const a = d.attributes;
        if (a.status === "D" || a.status === "declined") continue;
        const personId = d.relationships?.person?.data?.id ?? d.id;
        const team = teams.get(d.relationships?.team?.data?.id) ?? "";
        const e = out.get(personId) ?? { personId, name: a.name, photo: PHOTO.test(a.photo_thumbnail || "") ? a.photo_thumbnail : null, positions: [], teams: [], confirmed: false };
        if (a.team_position_name && !e.positions.includes(a.team_position_name)) e.positions.push(a.team_position_name);
        if (team && !e.teams.includes(team)) e.teams.push(team);
        e.confirmed ||= a.status === "C" || a.status === "confirmed";
        out.set(personId, e);
      }
      const next = j.links?.next;
      path = next ? next.replace(BASE, "") : null;
    }
    return [...out.values()];
  }
}

// Name prefixes ("Pastor") live on the Services Person, not on the plan's team members (as in
// Backstage's pco.js). Looked up a few at a time and kept for 6 hours.
const prefixCache = new Map(); // personId -> { at, prefix }
Pco.prototype.prefixes = async function (ids) {
  const want = [...new Set(ids.filter(Boolean).map(String))].filter((id) => !(prefixCache.get(id)?.at > Date.now() - 6 * 3600_000));
  for (let i = 0; i < want.length; i += 5) {
    await Promise.all(want.slice(i, i + 5).map(async (id) => {
      try {
        const j = await this.get(`/services/v2/people/${encodeURIComponent(id)}?fields[Person]=name_prefix`);
        prefixCache.set(id, { at: Date.now(), prefix: String(j.data?.attributes?.name_prefix || "").trim() || null });
      } catch { prefixCache.set(id, { at: Date.now() - 6 * 3600_000 + 600_000, prefix: null }); } // try again in 10 minutes
    }));
  }
  return new Map(ids.filter(Boolean).map((id) => [String(id), prefixCache.get(String(id))?.prefix || null]));
};

/** Only Planning Center's own avatar addresses are kept on a shot (the page shows them). */
export const okPhoto = (u) => typeof u === "string" && PHOTO.test(u) && u.length < 500;
