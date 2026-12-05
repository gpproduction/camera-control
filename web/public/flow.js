// The optional Service Flow column (Operate and Switcher): the plan from Backstage, with the item
// on now and next, who leads each, and song notes. Shown per browser (localStorage "flow"), its
// width dragged at its right edge ("flowW"). Each page has #flowToggle, #flowCol, #flowPlan,
// #flowList and #flowGrip, and calls renderFlow(state) whenever it has a new /api/state.
import { esc, $ } from "./client.js";

let last = null;
const flowOn = () => { try { return localStorage.getItem("flow") === "1"; } catch { return false; } };
if ($("#flowToggle")) $("#flowToggle").onclick = () => { try { localStorage.setItem("flow", flowOn() ? "0" : "1"); } catch {} renderFlow(); };
export function renderFlow(state = last) {
  last = state; if (!state) return;
  const on = flowOn(), sv = state.service?.state === "connected" ? state.service : null;
  $("#flowToggle").setAttribute("aria-pressed", String(on));
  $("#flowToggle").classList.toggle("on", on);
  $("#flowToggle").hidden = !sv;
  $("#flowCol").hidden = !on || !sv;
  if ($("#flowCol").hidden) return;
  $("#flowPlan").textContent = sv.plan?.dates ?? "";
  const who = (it) => (it.leaders ?? []).map((l) => (l.prefix ? `${l.prefix} ${l.short}` : l.short)).join(", ");
  const html = (sv.items ?? []).map((it) => it.type === "header"
    ? `<div class="fhead"><i></i><span>${esc(it.title)}</span><i></i></div>`
    : `<div class="fitem ${it.id === sv.now?.id ? "now" : ""}"><div class="fmain"><span class="ft">${esc(it.title)}</span><span class="grow"></span><span class="fw">${esc(shortList(who(it)))}</span>${it.id === sv.now?.id ? '<b class="ftag now">ON NOW</b>' : it.id === sv.next?.id ? '<b class="ftag next">NEXT</b>' : ""}</div>${it.note ? `<div class="fnote"><b>NOTE</b>${esc(it.note)}</div>` : ""}</div>`).join("")
    || '<p class="sub">No plan items.</p>';
  if ($("#flowList").dataset.html !== html) { $("#flowList").innerHTML = html; $("#flowList").dataset.html = html; }
}
/** As Backstage: only a song's note (its item description) shows, with a yellow NOTE tag. */
export const itemNote = (it) => (it?.type === "song" ? it.note || "" : "");
const shortList = (t) => (t.length > 22 ? t.slice(0, 21) + "…" : t);


// The service flow column's width: drag its right edge; remembered in this browser.
{
  const col = $("#flowCol"), grip = $("#flowGrip");
  const set = (w) => {
    if (w == null) { col.style.flexBasis = ""; col.style.width = ""; try { localStorage.removeItem("flowW"); } catch {} return; }
    w = Math.round(Math.max(200, Math.min(520, w)));
    col.style.flex = `0 0 ${w}px`;
    try { localStorage.setItem("flowW", String(w)); } catch {}
  };
  try { const w = Number(localStorage.getItem("flowW")); if (w) set(w); } catch {}
  let start = null;
  grip.addEventListener("pointerdown", (e) => { e.preventDefault(); grip.setPointerCapture(e.pointerId); start = { x: e.clientX, w: col.getBoundingClientRect().width }; grip.classList.add("dragging"); document.body.style.cursor = "col-resize"; });
  grip.addEventListener("pointermove", (e) => { if (start) set(start.w + e.clientX - start.x); });
  const end = () => { start = null; grip.classList.remove("dragging"); document.body.style.cursor = ""; };
  grip.addEventListener("pointerup", end); grip.addEventListener("pointercancel", end);
  grip.addEventListener("dblclick", () => { col.style.flex = ""; set(null); });
}
