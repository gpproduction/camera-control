// Camera Control Server: runs Camera Control (web/server.js) on the production Mac from the
// menu bar, so nobody needs a Terminal window. JavaScript for Automation with the Objective-C
// bridge, compiled on the Mac into a stay-open applet by build-menubar.sh (which the
// "Install Camera Control Server" app runs) into ~/Applications/Camera Control Server.app.
// (A launcher that execs osascript can't show a menu-bar item on macOS 26: Apple FB21015611.)
//
// - Starts the server (HOST=0.0.0.0, so iPads and phones can reach it) and restarts it if it
//   stops unexpectedly. Its output goes to web/camera-control.log.
// - A camera icon with a coloured dot: green all answering, amber a camera or the ATEM not
//   answering, red not running. The menu says what's wrong.
// - Open, copy the address for iPads, Restart, Stop/Start, Update (git pull + restart),
//   View log, Start at login, Quit.
// - If Camera Control is already running from a Terminal window, it shows that and offers to
//   take over (stops the Terminal one and runs it itself).

ObjC.import("Cocoa");
ObjC.import("stdlib");

const app = Application.currentApplication();
app.includeStandardAdditions = true;

const HOME = ObjC.unwrap($.NSHomeDirectory());
const PORT = 8080;
const LABEL = "com.gpproduction.camera-control-server";
const AGENT = `${HOME}/Library/LaunchAgents/${LABEL}.plist`;
const fm = $.NSFileManager.defaultManager;
const exists = (p) => fm.fileExistsAtPath(p);
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const sh = (cmd) => { try { return app.doShellScript(cmd); } catch (e) { return null; } };

let REPO = null, WEB = null, LOG = null, APP = null;
let task = null;            // the server we started (NSTask)
let wanted = true;          // should it be running?
let restarts = [];          // times of unexpected restarts (to back off)
let status = { level: "red", line: "Starting…", detail: [] };
let item = null, menu = null, items = {};

function say(msg) {
  const line = `${new Date().toLocaleString()}  [menu bar] ${msg}\n`;
  try {
    const h = $.NSFileHandle.fileHandleForWritingAtPath(LOG);
    if (h.isNil()) $(line).writeToFileAtomicallyEncodingError(LOG, true, $.NSUTF8StringEncoding, null);
    else { h.seekToEndOfFile; h.writeData($(line).dataUsingEncoding($.NSUTF8StringEncoding)); h.closeFile; }
  } catch (e) {}
}

// ---------- the server ----------

function accessKey() {
  const k = $.NSString.stringWithContentsOfFileEncodingError(`${WEB}/.access-key`, $.NSUTF8StringEncoding, null);
  return k.isNil() ? "" : ObjC.unwrap(k).trim();
}

/** Process id listening on the port (ours or someone else's), or null. */
function listener() {
  const out = sh(`/usr/sbin/lsof -nP -t -iTCP:${PORT} -sTCP:LISTEN 2>/dev/null | head -1`);
  return out && /^\d+$/.test(out.trim()) ? Number(out.trim()) : null;
}
const ours = () => task && task.isRunning;

/** Where node is: the usual places, else whatever Terminal's shell finds (nvm and so on). */
let NODE = null;
function nodePath() {
  if (NODE && exists(NODE)) return NODE;
  for (const p of ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]) if (exists(p)) return (NODE = p);
  const found = (sh("/bin/zsh -lic 'command -v node' 2>/dev/null | tail -1") || "").trim();
  return (NODE = found.startsWith("/") && exists(found) ? found : null);
}

function start() {
  if (ours()) return;
  if (listener()) { say("not starting: something else is already using port " + PORT); return; }
  const node = nodePath();
  if (!node) { say("can't find node"); alert("Node.js not found", "Camera Control needs Node.js 22 or newer. Install it (e.g. from nodejs.org), then choose Start in the menu."); wanted = false; return; }
  if (!exists(LOG)) $("").writeToFileAtomicallyEncodingError(LOG, true, $.NSUTF8StringEncoding, null);
  const out = $.NSFileHandle.fileHandleForWritingAtPath(LOG);
  out.seekToEndOfFile;
  const env = $.NSProcessInfo.processInfo.environment.mutableCopy;
  env.setObjectForKey($("0.0.0.0"), $("HOST"));
  env.setObjectForKey($(String(PORT)), $("PORT"));
  // Apps opened from Finder get a bare PATH: add Homebrew's (for ffmpeg) and node's own folder.
  env.setObjectForKey($(`${node.replace(/\/[^/]+$/, "")}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`), $("PATH"));
  const t = $.NSTask.alloc.init;
  t.launchPath = node;
  t.arguments = $(["server.js"]);
  t.currentDirectoryPath = WEB;
  t.environment = env;
  t.standardOutput = out;
  t.standardError = out;
  t.launch;
  task = t;
  wanted = true;
  say(`started Camera Control (${node})`);
}

function stop() {
  wanted = false;
  if (ours()) { task.terminate; say("stopped Camera Control"); }
  for (let i = 0; i < 20 && ours(); i++) delay(0.1);
  task = null;
}

function restart() { stop(); delay(0.5); start(); check(); }

/** Stops a Camera Control started from Terminal, then runs it here. */
function takeOver() {
  const pid = listener();
  if (!pid) return start();
  const cmd = sh(`/bin/ps -o command= -p ${pid}`) || "";
  if (!/server\.js/.test(cmd)) { alert("Something else is using port " + PORT, `It isn't Camera Control (${cmd.slice(0, 80)}), so it was left alone.`); return; }
  sh(`/bin/kill -TERM ${pid}`);
  for (let i = 0; i < 30 && listener(); i++) delay(0.1);
  say(`took over from the Camera Control started in Terminal (pid ${pid})`);
  start(); check();
}

// ---------- status ----------

function check() {
  // Restart ours if it stopped by itself (at most 5 times in 2 minutes).
  if (wanted && task && !task.isRunning) {
    const now = Date.now();
    restarts = restarts.filter((t) => now - t < 120000);
    if (restarts.length < 5) { restarts.push(now); say("Camera Control stopped by itself: starting it again"); task = null; start(); }
    else { task = null; wanted = false; say("Camera Control keeps stopping: not restarting. See the log."); }
  }
  const key = accessKey();
  const out = sh(`/usr/bin/curl -s -m 1.5 ${key ? `-H ${q("X-Access-Key: " + key)} ` : ""}http://127.0.0.1:${PORT}/api/state`);
  let s = null;
  try { s = out ? JSON.parse(out) : null; } catch (e) { s = null; }
  const external = !ours() && listener();
  if (!s) {
    status = external
      ? { level: "amber", line: "Running in Terminal (not answering here)", detail: [] }
      : { level: "red", line: wanted ? "Not running (starting…)" : "Stopped", detail: [] };
  } else {
    const down = (s.cameras || []).filter((c) => !c.online).map((c) => c.name);
    const atemDown = s.atem && !s.atem.online;
    const detail = (s.cameras || []).map((c) => `${c.name}: ${c.online ? "answering" : "not answering"}${c.live ? " · on Program" : ""}${c.tracking ? " · tracking" : ""}`);
    if (s.atem) detail.push(`ATEM: ${s.atem.online ? "connected" : "not answering"}`);
    if (s.service) detail.push(`Backstage: ${s.service.state === "connected" ? (s.service.next ? `up next ${s.service.next.title}` : "connected") : s.service.state}`);
    status = {
      level: down.length || atemDown ? "amber" : "green",
      line: (external ? "Running in Terminal" : "Running") + (down.length ? ` · ${down.join(", ")} not answering` : atemDown ? " · ATEM not answering" : ""),
      detail,
    };
  }
  if (status.line !== lastLine) { say(`status: ${status.line}`); lastLine = status.line; }
  draw();
}
let lastLine = "", shownLevel = null;

/** The camera symbol drawn in a colour (green / orange / red), or null if it can't be made. */
const images = {};
function cameraImage(level) {
  if (images[level]) return images[level];
  try {
    const colour = { green: $.NSColor.systemGreenColor, amber: $.NSColor.systemOrangeColor, red: $.NSColor.systemRedColor }[level];
    const base = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription("video.fill", "Camera Control");
    if (base.isNil()) return null;
    const cfg = $.NSImageSymbolConfiguration.configurationWithPaletteColors($([colour]))
      .configurationByApplyingConfiguration($.NSImageSymbolConfiguration.configurationWithPointSizeWeight(15, 0));
    const img = base.imageWithSymbolConfiguration(cfg);
    if (img.isNil()) return null;
    img.template = false;
    images[level] = img;
    keep.push(img);
    return img;
  } catch (e) { say(`couldn't colour the camera: ${e.message}`); return null; }
}

// ---------- menu bar ----------

function draw() {
  if (!item) return;
  // The camera itself in the status colour.
  if (status.level !== shownLevel) {
    const img = cameraImage(status.level);
    if (img) { item.button.image = img; item.button.title = ""; }
    else item.button.title = { green: " 🟢", amber: " 🟠", red: " 🔴" }[status.level];
    shownLevel = status.level;
  }
  item.button.toolTip = `Camera Control: ${status.line}`;
  items.status.title = status.line;
  for (const it of items.detail) menu.removeItem(it);
  items.detail = status.detail.map((t, i) => {
    const m = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(t, null, "");
    m.enabled = false; m.indentationLevel = 1;
    menu.insertItemAtIndex(m, 1 + i);
    return m;
  });
  const external = !ours() && !!listener();
  items.takeOver.hidden = !external;
  items.restart.hidden = external;
  items.startStop.hidden = external;
  items.startStop.title = ours() ? "Stop Camera Control" : "Start Camera Control";
  items.login.state = exists(AGENT) ? 1 : 0;
}

function ipAddress() {
  return (sh("/usr/sbin/ipconfig getifaddr en0 || /usr/sbin/ipconfig getifaddr en1") || "").trim() || "this-mac";
}

function alert(title, text) {
  try { app.activate(); app.displayDialog(text, { withTitle: title, buttons: ["OK"], defaultButton: "OK" }); } catch (e) {}
}

function setLogin(on) {
  if (on) {
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>/usr/bin/open</string><string>-a</string><string>${APP}</string></array>
  <key>RunAtLoad</key><true/>
</dict></plist>
`;
    sh(`/bin/mkdir -p ${q(HOME + "/Library/LaunchAgents")}`);
    $(plist).writeToFileAtomicallyEncodingError(AGENT, true, $.NSUTF8StringEncoding, null);
    say("will start at login");
  } else {
    fm.removeItemAtPathError(AGENT, null);
    say("won't start at login");
  }
  draw();
}

function update() {
  const before = (sh(`cd ${q(REPO)} && /usr/bin/git rev-parse HEAD`) || "").trim();
  const out = sh(`cd ${q(REPO)} && /usr/bin/git pull --ff-only 2>&1`);
  if (out == null) { alert("Update didn't work", "git pull failed. Check the log, or update from Terminal."); return; }
  say(`update: ${out.split("\n").slice(-1)[0]}`);
  if (/Already up to date/i.test(out)) { alert("Camera Control is up to date", "Nothing new to install."); return; }
  const changed = sh(`cd ${q(REPO)} && /usr/bin/git diff --name-only ${q(before)} HEAD`) || "";
  if (/^mac\//m.test(changed)) {
    // This app changed too: rebuild it, and the new one starts Camera Control.
    say("update: the menu-bar app changed, rebuilding it");
    stop();
    sh(`(${q(REPO + "/mac/build-menubar.sh")} && sleep 1 && /usr/bin/open ${q(APP)}) >> ${q(LOG)} 2>&1 &`);
    $.NSApplication.sharedApplication.terminate(null);
    return;
  }
  restart();
  alert("Camera Control updated", "The update is installed and Camera Control has restarted.");
}

ObjC.registerSubclass({
  name: "CCMenuTarget",
  superclass: "NSObject",
  methods: {
    "tick:": { types: ["void", ["id"]], implementation: function () { try { check(); } catch (e) { say(`check failed: ${e.message}`); } } },
    "open:": { types: ["void", ["id"]], implementation: function () { const k = accessKey(); sh(`/usr/bin/open ${q(`http://localhost:${PORT}/${k ? `#key=${k}` : ""}`)}`); } },
    "copyLink:": { types: ["void", ["id"]], implementation: function () {
      const url = `http://${ipAddress()}:${PORT}`;
      const pb = $.NSPasteboard.generalPasteboard; pb.clearContents; pb.setStringForType($(url), $.NSPasteboardTypeString);
      alert("Address copied", `${url}\n\nOpen it on an iPad or phone on the church network and sign in with the access password.`);
    } },
    "restart:": { types: ["void", ["id"]], implementation: function () { restart(); } },
    "startStop:": { types: ["void", ["id"]], implementation: function () { if (ours()) stop(); else start(); check(); } },
    "takeOver:": { types: ["void", ["id"]], implementation: function () { takeOver(); } },
    "update:": { types: ["void", ["id"]], implementation: function () { update(); } },
    "log:": { types: ["void", ["id"]], implementation: function () { sh(`/usr/bin/open -a Console ${q(LOG)} || /usr/bin/open -e ${q(LOG)}`); } },
    "login:": { types: ["void", ["id"]], implementation: function () { setLogin(!exists(AGENT)); } },
    "quit:": { types: ["void", ["id"]], implementation: function () { stop(); $.NSApplication.sharedApplication.terminate(null); } },
  },
});

function run() {
  try { main(); }
  catch (e) { say(`menu-bar app failed: ${e && e.message ? e.message : e} ${e && e.line ? `(line ${e.line})` : ""}`); alert("Camera Control Server stopped", String(e && e.message ? e.message : e)); }
}

function main() {
  // build-menubar.sh puts the camera-control folder's path at the top of the compiled script.
  REPO = typeof REPO_HINT === "string" && exists(`${REPO_HINT}/web/server.js`) ? REPO_HINT : `${HOME}/Documents/camera-control`;
  WEB = `${REPO}/web`;
  LOG = `${WEB}/camera-control.log`;
  APP = ObjC.unwrap($.NSBundle.mainBundle.bundlePath);
  if (!exists(`${WEB}/server.js`)) { alert("Camera Control not found", `Expected it at ${WEB}. Run "Install Camera Control Server" from the camera-control folder's "mac" folder again.`); return; }

  const nsapp = $.NSApplication.sharedApplication;
  nsapp.setActivationPolicy(1); // accessory: menu bar only
  const target = $.CCMenuTarget.alloc.init;

  item = $.NSStatusBar.systemStatusBar.statusItemWithLength(-1) /* variable length */;
  const img = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription("video.fill", "Camera Control");
  if (!img.isNil()) { img.template = true; item.button.image = img; item.button.imagePosition = 1; /* image only */ }
  else item.button.title = "CC";

  menu = $.NSMenu.alloc.init;
  menu.autoenablesItems = false;
  const add = (title, action, key = "") => {
    const m = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(title, action, key);
    if (action) m.target = target; else m.enabled = false;
    menu.addItem(m);
    return m;
  };
  items.status = add("Starting…", null);
  items.detail = [];
  menu.addItem($.NSMenuItem.separatorItem);
  add("Open Camera Control", "open:", "o");
  add("Copy address for iPads and phones", "copyLink:", "");
  menu.addItem($.NSMenuItem.separatorItem);
  items.takeOver = add("Take over from Terminal", "takeOver:", "");
  items.restart = add("Restart Camera Control", "restart:", "r");
  items.startStop = add("Stop Camera Control", "startStop:", "");
  add("Update (get the latest version)", "update:", "");
  add("View log", "log:", "l");
  menu.addItem($.NSMenuItem.separatorItem);
  items.login = add("Start at login", "login:", "");
  add("Quit (stops Camera Control)", "quit:", "q");
  item.menu = menu;

  say(`menu-bar app started (${REPO})`);
  // Started here unless it's already running (then it offers to take over).
  if (!listener()) start();
  check();
  $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(4, target, "tick:", $(), true);
  keep.push(target, item, menu);
  // A stay-open applet keeps running after run() returns; its run loop drives the timer and menu.
}
const keep = []; // objects that must live as long as the app
