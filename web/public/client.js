// Talking to the Camera Control server. Shared by the main page (app.js) and the Stage Scan
// window (scan.html).

// Access key: needed when the server is open to other devices. It arrives once in the link
// (#key=…), then stays in this browser.
let key = null;
try { key = localStorage.getItem("key"); } catch {}
const fromLink = new URLSearchParams(location.hash.slice(1)).get("key");
if (fromLink) { key = fromLink; try { localStorage.setItem("key", key); } catch {} history.replaceState(null, "", location.pathname + location.search); }
export const getKey = () => key;

// This browser's own id, so operator mode can lock one device (the operator's iPad) and not others.
// crypto.randomUUID only exists on https / localhost, and the booth opens the page over plain
// http (192.168.1.27), so the id is made from getRandomValues, which works everywhere.
const newId = () => {
  const b = new Uint8Array(16);
  try { crypto.getRandomValues(b); } catch { for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256); }
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
};
let device = null;
try { device = localStorage.getItem("device"); } catch {}
if (!device) { device = newId(); try { localStorage.setItem("device", device); } catch {} }
export const getDevice = () => device;

export function setKey(k) { key = k; try { k ? localStorage.setItem("key", k) : localStorage.removeItem("key"); } catch {} }

export async function api(path, body) {
  const headers = { "Content-Type": "application/json", ...(key ? { "X-Access-Key": key } : {}), ...(device ? { "X-Device": device } : {}) };
  const r = await fetch(path, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) });
  if (r.status === 401 && path !== "/api/login") {
    const j = await r.json().catch(() => ({}));
    if (await signIn(j.password)) return api(path, body);
    return { ok: false, error: "Not signed in." };
  }
  return r.json();
}

// Sign-in screen: the access password (or the long access key, which also works). One at a
// time, however many calls are waiting.
let signing = null;
function signIn(hasPassword) {
  signing ??= new Promise((resolve) => {
    const d = document.createElement("dialog");
    d.className = "signin";
    d.innerHTML = `
      <form method="dialog">
        <h2>Camera Control</h2>
        <p class="muted">${hasPassword ? "Enter the access password." : "No password is set yet. Enter the access key (in Terminal on the production Mac when Camera Control starts), then set a password in Setup."}</p>
        <input name="pw" type="password" autocomplete="current-password" placeholder="${hasPassword ? "Password" : "Access key"}" required>
        <p class="err" hidden></p>
        <div class="row end"><button class="go" value="ok">Sign in</button></div>
      </form>`;
    document.body.append(d);
    const f = d.querySelector("form"), err = d.querySelector(".err"), input = d.querySelector("input");
    d.addEventListener("cancel", (e) => e.preventDefault()); // can't be dismissed: nothing works without it
    f.onsubmit = async (e) => {
      e.preventDefault();
      const pw = input.value; err.hidden = true;
      // The long access key works here too.
      const tryKey = async (k) => (await fetch("/api/state", { headers: { "X-Access-Key": k } })).ok;
      let ok = false;
      if (await tryKey(pw.trim())) { setKey(pw.trim()); ok = true; }
      else {
        const r = await fetch("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: pw }) });
        const j = await r.json().catch(() => ({}));
        if (j.ok && j.token) { setKey(j.token); ok = true; }
        else { err.textContent = j.error || "That didn't work."; err.hidden = false; input.select(); }
      }
      // Reload so the live picture and everything else picks up the sign-in.
      if (ok) { d.close(); location.reload(); resolve(false); }
    };
    d.showModal(); input.focus();
  });
  return signing;
}

export async function signOut() {
  await api("/api/logout", {}).catch(() => {});
  setKey(null);
  location.reload();
}

/** Calls for one camera. Moves on a camera that's on Live (ATEM program) are refused by the
 *  server unless the operator agrees here. */
export function camCaller(getCam) {
  return async function camApi(p, body) {
    const c = getCam();
    if (!c) return { ok: false, error: "No camera." };
    const r = await api(`/api/cam/${c.id}/${p}`, body);
    if (r?.live && body && !body.allowLive) {
      if (!confirm(`${r.error}\n\nMove it anyway? This will show on the program output.`)) return { ok: false, cancelled: true };
      return api(`/api/cam/${c.id}/${p}`, { ...body, allowLive: true });
    }
    return r;
  };
}

export const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
export const $ = (s) => document.querySelector(s);

/** What to call someone on a button: "Pastor Josh" (their Planning Center prefix and first
 *  name, or the nickname in quotes), from this week's people in the server's state. */
export function shortName(state, name, personId) {
  const p = state?.week?.people?.find((x) => personId != null && x.personId === String(personId)) ?? state?.week?.people?.find((x) => x.name === name);
  const nick = /["\u201c\u201d]([^"\u201c\u201d]+)["\u201c\u201d]/.exec(String(name || ""))?.[1];
  const first = nick ? nick.trim() : String(name || "").trim().split(/\s+/)[0];
  return p?.prefix ? `${p.prefix} ${first}` : first;
}
/** Full name with the prefix: "Pastor Josh Smith". */
export function fullName(state, name, personId) {
  const p = state?.week?.people?.find((x) => personId != null && x.personId === String(personId)) ?? state?.week?.people?.find((x) => x.name === name);
  return p?.prefix && !String(name).startsWith(p.prefix) ? `${p.prefix} ${name}` : String(name);
}

// "Pastor" → "Ps." wherever a name would otherwise be cut off (tiles, the top bar, lists).
// Runs after each change to the page, before it's drawn, so there's no flicker.
const PREFIX = /\bPastor(?= \S)/g;
function cutOff(el) {
  for (let e = el, n = 0; e && n < 4; e = e.parentElement, n++) {
    if (e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX !== "visible") return true;
  }
  return false;
}
function fitPrefixes() {
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, { acceptNode: (t) => (PREFIX.lastIndex = 0, PREFIX.test(t.data)) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT });
  const hits = [];
  for (let t; (t = walk.nextNode());) if (t.parentElement && !t.parentElement.closest("input, textarea, select, option, script, style, [data-nofit]") && cutOff(t.parentElement)) hits.push(t);
  for (const t of hits) t.data = t.data.replace(PREFIX, "Ps.");
}
if (typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
  let queued = false;
  const queue = () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; fitPrefixes(); }); } };
  const start = () => { new MutationObserver(queue).observe(document.body, { childList: true, subtree: true, characterData: true }); addEventListener("resize", queue); queue(); };
  if (document.body) start(); else addEventListener("DOMContentLoaded", start);
}
