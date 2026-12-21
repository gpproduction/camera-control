// The optional Service Order column (Camera Control and Switcher): the plan from Backstage, with the item
// on now and next, who leads each, and song notes. Shown per browser (localStorage "flow"), its
// width dragged at its right edge ("flowW"). Each page has #flowToggle, #flowCol, #flowPlan,
// #flowList and #flowGrip, and calls renderFlow(state) whenever it has a new /api/state.
import { esc, $ } from "./client.js";

let last = null;
const flowOn = () => { try { return localStorage.getItem("flow") === "1"; } catch { return false; } };
document.addEventListener("click", (e) => { if (!e.target.closest?.("#flowToggle")) return; try { localStorage.setItem("flow", flowOn() ? "0" : "1"); } catch {} applyOpen(); renderFlow(); });
export function renderFlow(state = last) {
  last = state; if (!state || !$("#flowCol")) return;
  applyOpen();
  const sv = state.service?.state === "connected" ? state.service : null;
  if (!flowOn() || !sv) return;
  $("#flowPlan").textContent = [sv.plan?.title, sv.plan?.dates].filter(Boolean).join(" · ");
  const who = (it) => (it.leaders ?? []).map((l) => (l.prefix ? `${l.prefix} ${l.short}` : l.short)).join(", ");
  const html = (sv.items ?? []).map((it) => it.type === "header"
    ? `<div class="fhead"><i></i><span>${esc(it.title)}</span><i></i></div>`
    : `<div class="fitem ${it.id === sv.now?.id ? "now" : ""}"><div class="fmain"><span class="ft">${esc(it.title)}</span><span class="grow"></span>${avatars(it)}<span class="fw">${esc(shortList(who(it)))}</span>${it.id === sv.now?.id ? '<b class="ftag now">ON NOW</b>' : it.id === sv.next?.id ? '<b class="ftag next">NEXT</b>' : ""}</div>${it.note ? `<div class="fnote"><b>NOTE</b>${esc(it.note)}</div>` : ""}</div>`).join("")
    || '<p class="sub">No plan items.</p>';
  if ($("#flowList").dataset.html !== html) { $("#flowList").innerHTML = html; $("#flowList").dataset.html = html; }
}
/** As Backstage: only a song's note (its item description) shows, with a yellow NOTE tag. */
export const itemNote = (it) => (it?.type === "song" ? it.note || "" : "");
/** Leaders' photos, overlapping; shown only when the column is wide enough (CSS container query). */
const avatars = (it) => {
  const ls = (it.leaders ?? []).slice(0, 3);
  return ls.length ? `<span class="favs">${ls.map((l) => l.photo ? `<img src="${esc(l.photo)}" alt="" title="${esc(l.name)}" referrerpolicy="no-referrer">` : `<span title="${esc(l.name)}">${esc((l.short || l.name || "?").slice(0, 2).toUpperCase())}</span>`).join("")}</span>` : "";
};
const shortList = (t) => (t.length > 22 ? t.slice(0, 21) + "…" : t);


// The column itself (made by the top bar on every page) and its width: drag its right edge;
// remembered in this browser.
export function mountFlow() {
  if ($("#flowCol")) return;
  const col = document.createElement("aside");
  col.id = "flowCol"; col.className = "panel flowcol drawer"; col.hidden = true; col.setAttribute("aria-label", "Service order");
  col.innerHTML = `<div class="phead"><b>Service Order</b><span id="flowPlan" class="sub"></span></div><div id="flowList" class="flowlist"><p class="sub" style="padding:0 14px">Connect Backstage in Setup to see the service order.</p></div>
    <div id="flowGrip" class="flowgrip" role="separator" aria-orientation="vertical" aria-label="Drag to make the service order wider or narrower" title="Drag to resize. Double-click to reset."></div>`;
  document.body.append(col);
  const grip = $("#flowGrip"), root = document.documentElement;
  const set = (w) => {
    if (w == null) { root.style.removeProperty("--flowW"); try { localStorage.removeItem("flowW"); } catch {} return; }
    w = Math.round(Math.max(200, Math.min(520, w)));
    root.style.setProperty("--flowW", `${w}px`);
    try { localStorage.setItem("flowW", String(w)); } catch {}
  };
  try { const w = Number(localStorage.getItem("flowW")); if (w) set(w); } catch {}
  let start = null;
  grip.addEventListener("pointerdown", (e) => { e.preventDefault(); grip.setPointerCapture(e.pointerId); start = { x: e.clientX, w: col.getBoundingClientRect().width }; grip.classList.add("dragging"); document.body.style.cursor = "col-resize"; });
  grip.addEventListener("pointermove", (e) => { if (start) set(start.w + e.clientX - start.x); });
  const end = () => { start = null; grip.classList.remove("dragging"); document.body.style.cursor = ""; };
  grip.addEventListener("pointerup", end); grip.addEventListener("pointercancel", end);
  grip.addEventListener("dblclick", () => set(null));
  applyOpen();
}
function applyOpen() { const on = flowOn(); document.body.classList.toggle("flow-open", on); const c = $("#flowCol"); if (c) c.hidden = !on; const t = $("#flowToggle"); if (t) { t.classList.toggle("on", on); t.setAttribute("aria-pressed", String(on)); } }
