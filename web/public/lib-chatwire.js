// Production chat wire logic, shared with the page: who a message is for, and the stations to
// offer while someone types an @mention. Matches Backstage's server/chat.js parseMention, and
// the reference Swift port (Sources/ControlEngine/BackstageChat.swift) it was tested against.

/** "@FOH drums up?" → "FOH"; "@everyone …" / "@all …" → "all"; no @ at the start → "all";
 *  null while it starts with @ but no station matches yet. */
export function recipient(text, stations) {
  const t = String(text ?? "").replace(/^ +/, "");
  if (t[0] !== "@") return "all";
  const rest = t.slice(1);
  for (const name of [...stations, "everyone", "all"].sort((a, b) => b.length - a.length)) {
    if (rest.length < name.length || rest.slice(0, name.length).toLowerCase() !== name.toLowerCase()) continue;
    const after = rest[name.length];
    if (after != null && !" ,:.-–—".includes(after)) continue;
    return name === "everyone" || name === "all" ? "all" : name;
  }
  return null;
}

/** While typing an @mention at the start: the stations to offer ("@Ca" → Cameras), "everyone"
 *  first. Empty when the text doesn't start with @. */
export function suggestions(text, stations, me) {
  const t = String(text ?? "");
  if (t[0] !== "@") return [];
  const q = t.slice(1).toLowerCase();
  return ["everyone", ...stations.filter((s) => s !== me)].filter((s) => s.toLowerCase().startsWith(q));
}

/** Sent to this station (or to everyone) by someone else. */
export const isFor = (m, station) => m.from !== station && (m.to === "all" || m.to === station);
/** For this station and it hasn't said "Got it" yet. */
export const needsAnswer = (m, station) => isFor(m, station) && !(m.acks ?? {})[station];
/** Between two other stations: shown dimmed. */
export const isBetweenOthers = (m, station) => m.from !== station && m.to !== "all" && m.to !== station;
