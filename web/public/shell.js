// The bar across the top of every page, after Churchfront Video's: the page tabs (Operate,
// Stage Scan, Match Color, Setup), whether the server, ATEM and cameras are up, and each
// camera's tally (LIVE / NEXT from the ATEM). Each page calls topBar("operate" | …).

import { api, esc, getKey } from "./client.js";
import { recipient, suggestions, isBetweenOthers, isFor, needsAnswer } from "./lib-chatwire.js";
import { mountFlow, renderFlow } from "./flow.js";

let page = null;

const PAGES = [
  { id: "operate", title: "Camera Control", href: "index.html", icon: "M3 6h18M3 12h18M3 18h18", help: "Move, frame and follow" },
  { id: "scan", title: "Stage Scan", href: "scan.html", icon: "M4 4h16v12H4zM8 20h8M12 16v4", help: "Find everyone on stage and save a shot of each" },
  { id: "switcher", title: "Switcher", href: "switcher.html", icon: "M3 7h18v10H3zM7 11h2M11 11h2M15 11h2M7 14h10", help: "Switch the ATEM: program, preview, cut, auto" },
  { id: "match", title: "Match Color", href: "match.html", icon: "M12 3a9 9 0 1 0 0 18 4 4 0 0 1 0-8 4 4 0 0 0 0-8", help: "Make the PTZ look like the Canon cameras" },
  { id: "setup", title: "Setup", href: "setup.html", icon: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19 12l2-1-1-3-2 .5-1.5-1.5.5-2-3-1-1 2h-2l-1-2-3 1 .5 2L5 7.5 3 7l-1 3 2 1v2l-2 1 1 3 2-.5L6.5 17 6 19l3 1 1-2h2l1 2 3-1-.5-2 1.5-1.5 2 .5 1-3-2-1z", help: "Cameras, ATEM, Planning Center, OBS, access and status" },
];

export function topBar(current) {
  page = current;
  const camParam = new URLSearchParams(location.search).get("cam");
  const q = camParam ? `?cam=${encodeURIComponent(camParam)}` : "";
  const bar = document.createElement("header");
  bar.className = "topbar";
  bar.innerHTML = `
    <button id="flowToggle" class="brand sqbtn" title="Service order (from Backstage): show or hide" aria-label="Service order" aria-pressed="false"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/></svg></button>
    <nav class="tabs">${PAGES.map((p) => `
      <a href="${p.href}${q}" class="${p.id === current ? "on" : ""}" title="${esc(p.help)}" ${p.id === current ? 'aria-current="page"' : ""}>${esc(p.title)}</a>`).join("")}
    </nav>
    <span id="linkPill" class="linkpill">…</span><span id="mediaPills" class="mediapills" aria-live="polite"></span>
    <span class="grow"></span>
    <button id="chatBtn" class="chatbtn" hidden aria-haspopup="dialog" title="Production chat with Front of House, ProPresenter and the stage (through Backstage)">CHAT<b id="chatBadge" class="chatbadge" hidden></b></button>
    <div id="upNext" class="upnext" hidden title="From Backstage (ProPresenter and the Planning Center plan)"></div>
    <div id="onAir" class="onairbox" hidden title="From the ATEM: what's on program and preview"></div>
    <div id="camTally" class="camtally"></div>`;
  document.body.prepend(bar);
  // Production chat, laid out like Backstage's chat screens (and Messages): the panel the CHAT
  // button opens, and a pop-up under the button for a few seconds when a message comes in.
  // The typing box only exists inside the panel.
  const toast = document.createElement("button");
  toast.id = "chatToast"; toast.className = "chattoast"; toast.hidden = true; toast.type = "button";
  document.body.append(toast);
  const panel = document.createElement("div");
  panel.id = "chatPanel"; panel.className = "chatpanel"; panel.hidden = true;
  panel.setAttribute("role", "dialog"); panel.setAttribute("aria-label", "Production chat");
  panel.innerHTML = `
    <div class="chathead"><b>Production chat</b><span id="chatAs" class="sub"></span><span class="grow"></span><button id="chatClose" class="pillbtn" aria-label="Close">✕</button></div>
    <div id="chatMsgs" class="chatmsgs" aria-live="polite"></div>
    <div id="chatSugg" class="chatsugg" hidden></div>
    <p id="chatTo" class="chatto sub"></p>
    <div class="chatrow">
      <input id="chatText" maxlength="320" placeholder="Message" aria-label="Message everyone, or type @ to pick a station" autocomplete="off">
      <button id="chatSend" class="chatsend" aria-label="Send" title="Send"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5.5 11.5 12 5l6.5 6.5"/></svg></button>
    </div>`;
  document.body.append(panel);
  wireChat();
  if (current !== "phone") mountFlow();
  return bar;
}

// ---------- production chat (Dec 21; Backstage keeps the messages) ----------
// Dec 24 (user): the same look as Backstage's chat on the phone, Front of House and /chat:
// oldest at the top, this station's messages as bubbles on the right, others on the left with
// the sender's name, the box at the bottom. A new message pops up under CHAT for a few seconds
// and fades away; the count stays on the button until the panel is opened (Got it isn't needed
// for that). The list follows new messages only when you're already at the bottom; clicking
// into the box or sending goes back down. Got it sits beside the bubble, no yellow ring.
let chatState = null; // the chat part of /api/state
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
let chatKnown = null; // message ids already seen arriving (null until the first state)
let chatLastId = null; // the newest message in the panel, to spot a new one
let chatStick = false; // the next new message scrolls into view whatever: you just sent one
let toastTimer = null;

// Messages this browser has had on screen, per station, remembered across reloads.
const seenKey = () => `cc.chat.seen.${chatState?.station ?? ""}`;
function seenSet() { try { return new Set(JSON.parse(localStorage.getItem(seenKey()) || "[]")); } catch { return new Set(); } }
function markSeen() {
  const seen = seenSet();
  for (const m of chatState?.messages ?? []) seen.add(m.id);
  try { localStorage.setItem(seenKey(), JSON.stringify([...seen].slice(-300))); } catch { /* storage off */ }
  renderBadge();
}
function unreadCount() {
  const c = chatState ?? {}, seen = seenSet();
  return (c.messages ?? []).filter((m) => needsAnswer(m, c.station) && !seen.has(m.id)).length;
}
function renderBadge() {
  const n = chatState?.enabled ? unreadCount() : 0;
  const badge = document.querySelector("#chatBadge"), btn = document.querySelector("#chatBtn");
  if (!badge) return;
  badge.hidden = !n;
  badge.textContent = n || "";
  btn.setAttribute("aria-label", n ? `Chat, ${n} new` : "Chat");
}

const chatEnd = () => { const box = document.querySelector("#chatMsgs"); if (box) box.scrollTop = box.scrollHeight; };

function wireChat() {
  const panel = document.querySelector("#chatPanel"), text = document.querySelector("#chatText");
  const open = () => { panel.hidden = false; hideToast(true); chatLastId = null; renderChatPanel(); markSeen(); chatEnd(); text.focus(); };
  document.querySelector("#chatBtn").onclick = () => { if (panel.hidden) open(); else panel.hidden = true; };
  document.querySelector("#chatClose").onclick = () => { panel.hidden = true; };
  document.querySelector("#chatToast").onclick = open;
  const send = async () => {
    const t = text.value.trim();
    if (!t || recipient(t, chatState?.stations ?? []) == null) return;
    const r = await api("/api/chat", { text: t });
    if (r.ok) { text.value = ""; chatStick = true; chatEnd(); renderChatInput(); } else if (r.error) document.querySelector("#chatTo").textContent = r.error;
  };
  document.querySelector("#chatSend").onclick = send;
  text.addEventListener("focus", chatEnd); // going to write: back to the newest message
  text.addEventListener("keydown", (e) => {
    e.stopPropagation(); // the panel's typing never reaches page shortcuts
    if (e.key === "Enter") {
      const sg = suggestions(text.value, chatState?.stations ?? [], chatState?.station);
      if (sg.length) { text.value = `@${sg[0]} `; renderChatInput(); } else send();
    }
  });
  text.addEventListener("input", renderChatInput);
  // Got it, beside a bubble: tells the sender you've seen it.
  document.querySelector("#chatMsgs").addEventListener("click", async (e) => {
    const g = e.target.closest(".gotit");
    if (!g) return;
    g.disabled = true;
    await api("/api/chat/ack", { id: g.dataset.id });
  });
}

function renderChatInput() {
  const c = chatState ?? {}, text = document.querySelector("#chatText");
  const sg = suggestions(text.value, c.stations ?? [], c.station);
  const box = document.querySelector("#chatSugg");
  box.hidden = !sg.length;
  if (sg.length) {
    box.innerHTML = sg.map((n) => `<button data-n="${esc(n)}"><i>@</i>${esc(n)}${n === "everyone" ? '<span class="sub">all stations</span>' : ""}</button>`).join("");
    for (const b of box.querySelectorAll("button")) b.onclick = () => { text.value = `@${b.dataset.n} `; renderChatInput(); text.focus(); };
  }
  const to = recipient(text.value, c.stations ?? []);
  const el = document.querySelector("#chatTo");
  el.hidden = sg.length > 0; // the @ list takes its place
  el.textContent = c.problem ? c.problem : !c.keySet ? "Read only: paste the chat key in Setup → Backstage to send." : to == null ? "Keep typing a station name." : to === "all" ? "To everyone" : `To ${to} only`;
  el.classList.toggle("strong", to != null && to !== "all");
  document.querySelector("#chatSend").disabled = !text.value.trim() || to == null || !c.keySet;
}

/** The conversation, oldest first: a time over a message more than 10 minutes after the one
 *  before it, and no name over a quick follow-up from the same sender to the same place. */
function threadHtml(c) {
  const msgs = [...(c.messages ?? [])].sort((a, b) => a.at - b.at);
  let prev = null;
  const out = [];
  for (const m of msgs) {
    const mine = m.from === c.station;
    const stamp = !prev || m.at - prev.at > 10 * 60000;
    const run = !stamp && prev.from === m.from && prev.to === m.to && m.at - prev.at < 3 * 60000;
    const who = mine ? (m.to === "all" ? "" : `To ${m.to}`) : m.to === "all" ? m.from : m.to === c.station ? `${m.from} to you` : `${m.from} to ${m.to}`;
    const acked = Object.keys(m.acks ?? {}).filter((s) => s !== m.from);
    const waiting = needsAnswer(m, c.station) && c.keySet;
    if (stamp) out.push(`<div class="cstamp">${clock(m.at)}</div>`);
    out.push(`<div class="cmsg ${mine ? "mine" : "theirs"}${isBetweenOthers(m, c.station) ? " dim" : ""}${run ? " run" : ""}">
      ${who && !run ? `<div class="cwho">${esc(who)}</div>` : ""}
      <div class="line"><div class="bubble${m.cue ? " cue" : ""}" title="${clock(m.at)}">${esc(m.text)}</div>${waiting ? `<button class="gotit" data-id="${esc(m.id)}" title="Let ${esc(m.from)} know you've seen it">✓ Got it</button>` : ""}</div>
      ${m.item && !run ? `<div class="csub">During ${esc(m.item)}</div>` : ""}
      ${mine && acked.length ? `<div class="csub">Got it: ${esc(acked.join(", "))}</div>` : ""}
    </div>`);
    prev = m;
  }
  return { html: out.join(""), last: msgs.at(-1)?.id ?? null };
}

function renderChatPanel() {
  const c = chatState ?? {};
  document.querySelector("#chatAs").textContent = c.station ? `as ${c.station}` : "";
  const t = threadHtml(c);
  const html = !c.enabled && c.online ? `<p class="sub">Chat is turned off in Backstage (Admin → Production chat).</p>`
    : !c.online ? `<p class="sub">Backstage isn't answering. Messages show again when it's back.</p>`
    : t.html || `<p class="sub empty">No messages yet. Write one below to send it to every station.</p>`;
  const box = document.querySelector("#chatMsgs");
  if (box.dataset.html !== html) {
    // Follow a new message only when the bottom was showing (or you just sent one).
    const atEnd = chatLastId == null || box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    const grew = t.last !== chatLastId;
    box.innerHTML = html; box.dataset.html = html;
    if (grew && (atEnd || chatStick)) { chatStick = false; chatEnd(); }
    chatLastId = t.last;
  }
  renderChatInput();
}

// The pop-up under CHAT: the newest message for this station, for six seconds.
function showToast(m) {
  const t = document.querySelector("#chatToast"), btn = document.querySelector("#chatBtn");
  if (!t || !btn || btn.hidden) return;
  const r = btn.getBoundingClientRect();
  t.style.top = `${Math.round(r.bottom + 8)}px`;
  t.style.right = `${Math.max(8, Math.round(innerWidth - r.right))}px`;
  t.innerHTML = `<span class="cwho">${esc(m.to === "all" ? m.from : `${m.from} to you`)}</span><span class="txt">${esc(m.text)}</span>`;
  t.setAttribute("aria-label", `New message from ${m.from}: ${m.text}. Open the chat.`);
  t.hidden = false;
  t.classList.remove("leaving");
  requestAnimationFrame(() => t.classList.add("in"));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => hideToast(), 6000);
}
function hideToast(now = false) {
  const t = document.querySelector("#chatToast");
  clearTimeout(toastTimer);
  if (!t || t.hidden) return;
  if (now) { t.hidden = true; t.classList.remove("in", "leaving"); return; }
  t.classList.add("leaving"); // fades away upward, into the button
  t.classList.remove("in");
  toastTimer = setTimeout(() => { t.hidden = true; t.classList.remove("leaving"); }, 350);
}

function renderChat(c, op) {
  chatState = c;
  const deny = !!op?.on && op.allow?.chat === false;
  const btn = document.querySelector("#chatBtn");
  if (!btn) return;
  btn.hidden = !c?.setup || deny;
  btn.classList.toggle("off", c?.setup && !c.online);
  const panel = document.querySelector("#chatPanel");
  if ((!c?.setup || deny) && panel) panel.hidden = true;
  // New messages for this station since the last state: the newest pops up (not the ones
  // already there when the page loaded).
  const msgs = c?.messages ?? [];
  const fresh = chatKnown ? msgs.filter((m) => !chatKnown.has(m.id) && isFor(m, c.station)) : [];
  chatKnown = new Set(msgs.map((m) => m.id));
  if (panel && !panel.hidden) { renderChatPanel(); markSeen(); return; }
  renderBadge();
  if (!deny && c?.setup && c.enabled && fresh.length) showToast(fresh.sort((a, b) => b.at - a.at)[0]);
}

/** Updates the bar from /api/state (pages that already poll it pass theirs in). */
// After an Update the server restarts with a new boot id: every open page reloads itself to get
// the new version (waiting while someone is typing in a box, up to 30 s).
let boot = null, reloading = false;
function reloadWhenIdle(since = Date.now()) {
  const typing = document.activeElement?.matches?.("input:not([type=checkbox]):not([type=range]), textarea, select");
  if (typing && Date.now() - since < 30000) return setTimeout(() => reloadWhenIdle(since), 1000);
  location.reload();
}
export function checkBoot(state) {
  if (!state?.boot || reloading) return;
  if (boot && state.boot !== boot) { reloading = true; setTimeout(reloadWhenIdle, 1500); }
  boot = state.boot;
}

// HyperDeck / OBS pills (Dec 8, user: like the bottom of Backstage): "on" = recording or live (red),
// "warn" = paused or reconnecting, "idle" = connected but not running, "offline" = can't reach it.
// Running times keep ticking between polls.
let media = null;
const tcSecs = (tc) => { const m = /^(\d+):(\d+):(\d+)/.exec(String(tc || "")); return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : null; };
const fmt = (s) => { const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = Math.floor(s % 60); return h ? `${h}:${String(m).padStart(2, "0")}:${String(x).padStart(2, "0")}` : `${m}:${String(x).padStart(2, "0")}`; };
function mpill(label, state, word, tc, ticking) {
  let t = tcSecs(tc);
  if (t != null && ticking && media) t += (Date.now() - media.at) / 1000;
  const time = t != null && (ticking || t > 0) ? fmt(t) : "";
  const short = { HyperDeck: "HD", "OBS Record": "OBS", Stream: "Stream", OBS: "OBS" }[label] ?? label;
  const quiet = state === "idle" && word !== "PLAY"; // not running: just the name and a dot
  return `<span class="mpill ${state}" title="${esc(label)}: ${esc(word)}${time ? ` ${time}` : ""}"><i></i><span class="ml">${esc(short)}</span>${quiet ? "" : `<b>${esc(word)}</b>`}${time ? `<span class="tc">${time}</span>` : ""}</span>`;
}
let autoOn = null;
function renderMedia() {
  const box = document.querySelector("#mediaPills"); if (!box) return;
  const m = media?.m, out = [];
  if (autoOn) out.push(`<a class="mpill auto" href="switcher.html" title="Auto switch is running: ${esc(autoOn.status || "")}"><i></i><b>AUTO</b></a>`);
  const h = m?.hyperdeck;
  if (h?.enabled) {
    if (!h.connected) out.push(mpill("HyperDeck", "offline", "Offline"));
    else if (h.status === "record") out.push(mpill("HyperDeck", "on", "REC", h.timecode, true));
    else if (h.status === "play") out.push(mpill("HyperDeck", "idle", "PLAY", h.timecode, true));
    else out.push(mpill("HyperDeck", "idle", "Stopped"));
  }
  const o = m?.obs;
  if (o?.enabled) {
    if (!o.connected) out.push(mpill("OBS", "offline", "Offline"));
    else {
      const st = o.stream, rc = o.record;
      out.push(st?.reconnecting ? mpill("Stream", "warn", "RECONNECTING", st.timecode) : st?.active ? mpill("Stream", "on", "LIVE", st.timecode, true) : mpill("Stream", "idle", "Off"));
      out.push(rc?.paused ? mpill("OBS Record", "warn", "PAUSED", rc.timecode) : rc?.active ? mpill("OBS Record", "on", "REC", rc.timecode, true) : mpill("OBS Record", "idle", "Off"));
    }
  }
  const html = out.join("");
  if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }
}
setInterval(renderMedia, 1000);

export function showStatus(state) {
  checkBoot(state);
  autoOn = state?.autoSwitch?.on ? state.autoSwitch : null;
  const pill = document.querySelector("#linkPill");
  if (!pill) return;
  if (state) { operatorTabs(state); renderFlow(state); renderChat(state.chat, state.operator); }
  if (!state) { pill.textContent = "Offline"; pill.className = "linkpill bad"; return; }
  const down = state.cameras.filter((c) => !c.online).map((c) => c.name);
  const atemDown = state.atem && !state.atem.online;
  pill.textContent = down.length ? `${down.join(", ")} not answering` : atemDown ? "ATEM not answering" : "Online";
  pill.className = "linkpill " + (down.length || atemDown ? "warn" : "ok");
  media = { m: state.service?.state === "connected" ? state.service.media : null, at: Date.now() - (state.service?.mediaAge ?? 0) };
  renderMedia();
  // What the ATEM has on program and preview, by its input names (it only listens).
  const a = state.atem, air = document.querySelector("#onAir");
  const airHtml = a?.online && a.program ? `<b class="k live">PROGRAM</b><span class="v">${esc(a.program.name)}</span>${a.preview ? `<b class="k pv">PREVIEW</b><span class="v dim">${esc(a.preview.name)}</span>` : ""}` : "";
  if (air.dataset.html !== airHtml) { air.innerHTML = airHtml; air.dataset.html = airHtml; }
  air.hidden = !airHtml;
  // Up next in the service (Backstage): "Up Next: Sermon – Pastor Josh".
  const sv = state.service, nx = sv?.state === "connected" ? sv.next : null;
  const who = (it) => it?.leaders?.length ? it.leaders.map((l) => (l.prefix ? `${l.prefix} ${l.short}` : l.name)).join(", ") : "";
  // Everyone leading it, photos overlapping a little.
  const face = (it) => { const ls = (it?.leaders ?? []).slice(0, 4); return ls.length ? `<span class="upavs">${ls.map((l) => l.photo ? `<img class="upav" src="${esc(l.photo)}" alt="" title="${esc(l.name)}" referrerpolicy="no-referrer">` : `<span class="upav" title="${esc(l.name)}">${esc((l.short || l.name || "?").slice(0, 2).toUpperCase())}</span>`).join("")}</span>` : ""; };
  const upHtml = nx ? `${face(nx)}<b class="k">UP NEXT</b><span class="t">${esc(nx.title)}</span>${who(nx) ? `<span class="w">${esc(who(nx))}</span>` : ""}` : "";
  const up = document.querySelector("#upNext");
  if (up.dataset.html !== upHtml) { up.innerHTML = upHtml; up.dataset.html = upHtml; up.title = sv?.now ? `On now: ${sv.now.title}${who(sv.now) ? ` – ${who(sv.now)}` : ""}` : "From Backstage"; }
  up.hidden = !upHtml;
  // Small live pictures of each camera, top right, with LIVE / NEXT (as in Churchfront). Operate
  // has the big picture, so there it's just the tally. Click one to go to Operate.
  const box = document.querySelector("#camTally");
  const html = state.cameras.map((c) => `
    <a class="mon ${c.live ? "live" : c.preview ? "pv" : ""}" href="index.html?cam=${encodeURIComponent(c.id)}" title="${esc(c.name)}: go to Camera Control">
      <img data-cam="${esc(c.id)}" alt="">
      ${c.live ? '<b class="tag">PROGRAM</b>' : c.preview ? '<b class="tag">PREVIEW</b>' : ""}${c.tracking ? '<i class="lamp"></i>' : ""}
      <span>${esc(c.name)}</span></a>`).join("");
  if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; refreshMonitors(); }
}

// Operator mode: only the tabs that are allowed (Setup stays, to turn it off). A page that isn't
// allowed goes back to Operate.
const TAB_ALLOW = { operate: "operate", scan: "scan", match: "match", switcher: "switcher" };
function operatorTabs(state) {
  const o = state.operator;
  const allowed = (id) => !o?.on || !TAB_ALLOW[id] || o.allow[TAB_ALLOW[id]];
  for (const a of document.querySelectorAll(".topbar .tabs a")) {
    const id = PAGES.find((p) => a.getAttribute("href").startsWith(p.href))?.id;
    a.hidden = !allowed(id) || (id === "switcher" && !state.switcher);
  }
  document.body.classList.toggle("operator", !!o?.on);
  if (!allowed(page)) { const go = PAGES.find((p) => p.id !== "setup" && allowed(p.id) && (p.id !== "switcher" || state.switcher)); location.replace(go ? go.href : "setup.html#operator"); }
}

// Refresh the small pictures about once a second while the page is showing.
let monTimer = null;
function refreshMonitors() {
  const k = getKey();
  for (const img of document.querySelectorAll(".mon img")) {
    const next = new Image();
    next.onload = () => { img.src = next.src; };
    next.src = `/api/cam/${encodeURIComponent(img.dataset.cam)}/frame?after=1${k ? `&key=${encodeURIComponent(k)}` : ""}&t=${Date.now()}`;
  }
  clearTimeout(monTimer);
  monTimer = setTimeout(() => { if (!document.hidden) refreshMonitors(); else monTimer = setTimeout(refreshMonitors, 3000); }, 1200);
}

/** For pages that don't poll the state themselves. */
export function pollStatus(ms = 2000) {
  const tick = async () => { try { showStatus(await api("/api/state")); } catch { showStatus(null); } };
  tick(); return setInterval(tick, ms);
}
