// Talking to the Camera Control server. Shared by the main page (app.js) and the Stage Scan
// window (scan.html).

// Access key: needed when the server is open to other devices. It arrives once in the link
// (#key=…), then stays in this browser.
let key = null;
try { key = localStorage.getItem("key"); } catch {}
const fromLink = new URLSearchParams(location.hash.slice(1)).get("key");
if (fromLink) { key = fromLink; try { localStorage.setItem("key", key); } catch {} history.replaceState(null, "", location.pathname + location.search); }
export const getKey = () => key;

export async function api(path, body) {
  const headers = { "Content-Type": "application/json", ...(key ? { "X-Access-Key": key } : {}) };
  const r = await fetch(path, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) });
  if (r.status === 401) {
    const k = prompt("Enter the access key for Camera Control (shown on the production Mac when it starts).");
    if (k) { key = k.trim(); try { localStorage.setItem("key", key); } catch {} return api(path, body); }
  }
  return r.json();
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
