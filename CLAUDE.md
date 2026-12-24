# Camera Control

Camera tools for our church production booth. Two parts live in this repo:

- `web/` — **the web app (active work).** A small Node.js server that runs on the
  production Mac and talks to the cameras; operators open its page in any browser on
  the network. Tracking-focused: live preview, the camera's own auto tracking on/off,
  shot size, Tilt Lock, saved shots, Stage Scan and Follow by name.
- `Sources/`, `Package.swift`, `build.sh` — the Swift macOS app, a fork of
  [Churchfront Video](https://github.com/Churchfront/churchfront-video) (Apache 2.0, see
  `NOTICE`). Kept as reference: its VISCA code (`Sources/ControlEngine/PTZ.swift`),
  tracker (`Sources/CameraControl/Tracker.swift`) and Stage Scan framing math
  (`Sources/CameraControl/StageScan.swift`, `ShotMath`). Don't delete it.

Switching is normally done by a separate ATEM app. Camera Control listens to the ATEM
(`web/lib/atem.js`) to light the camera's tally and to refuse moving a camera that's on program
(unless the operator confirms). Since Dec 4 (user's request) it also has a **Switcher tab**
(`public/switcher.html`, ported from Churchfront's SurfaceView/ATEM.swift): program/preview, cut,
auto, FTB, T-bar, style, rate, keys, DSKs, macros, aux. Allowed in Setup → ATEM (`atem.control`,
on by default); commands are only sent from the Switcher tab (`POST /api/switcher`).

**Switcher additions (Dec 5):** Program/Preview laid out as ATEM Software Control (10 inputs over 10
blanks, BLK/BARS, COL1 COL2 / MP1 MP2, square buttons); **PREV TRANS** (`CTPr` / state `TrPr`,
verified on the real ATEM: on then off). **HyperDeck panel** (`web/lib/hyperdeck.js`, `GET/POST
/api/hyperdeck`, Setup → ATEM → HyperDeck, Find scans port 9993): record (stop asks first), prev /
play / next clip, loop (sent with the next Play), clip list. Reading verified on the real deck
(model, 3 clips, recording time); transport commands **not tried** on it (it records services).
Operator switches `allow.macros / aux / hyperdeck`.
**Dec 10: the deck's Ethernet control hung**: ping fine, TCP 9993 still accepts, but no banner and no
answers for anyone (Camera Control, Backstage "HyperDeck stopped responding", a test client), even with
Camera Control disconnected. Camera Control had kept showing its last state as live (Node's socket timeout
counts our own writes, so a deaf deck never timed out). Now `online` = it answered: after TCP connects it
must answer the first refresh within 3.5 s, and 6 s without any reply closes and retries ("stopped
answering"). Polls every 1 s (was 0.7 s). Fix for a hung deck: power-cycle it (check the front panel first:
it may be recording).

**Auto switch (Dec 13, user)**: `web/lib/autoswitch.js` (server-side loop, 400 ms), card at the top of the
Switcher page (two taps to start; Settings: cameras 1–4 as ATEM inputs — 1 is the PTZ — wide camera, Cut /
Auto (the ATEM's own transition), pace Slow/Medium/Fast, hold after a hand switch), AUTO pill in the top bar
of every page, `GET/POST /api/autoswitch` (settings in `config.autoSwitch`, operator switch `allow.autoswitch`).
Rules: off at every restart; the section = Backstage's item on now (`serviceSummary().now`, with withSpeaker),
its leaders mapped to PTZ person shots by PCO person id (else a shot with their name); **auto never touches tracking** (Dec 24, user mid Christmas Eve prep: tracking "not staying on the shots correctly", "i will handle turning on/off tracking" — goFollow recalls with follow = `l.followWanted` — the Track switch is the operator's word: tracking turned ON by hand means leader moves follow again, OFF means they only park; set in POST tracking and follow-here, never by auto); new section with the
PTZ on program → take the wide camera first, then move (shot/recall follow:true, `fromAuto`), wait 1.2 s,
take the PTZ; dwell on the PTZ, cut to another of cameras 2–4, next leader while off air. Never moves the PTZ
on program; only switches when program is one of its cameras (ProPresenter etc. → waits); a program change it
didn't make or a hand move of the PTZ (MOVES wrapper, not `fromAuto`) → holds `holdSeconds` (default 20);
stops if the ATEM drops; waits while faded to black. Unit tests with a pretend ATEM (test/autoswitch.test.js)
and a service test. **Not yet run on the real ATEM.**
**v2 (Dec 21, user brainstorm → "build it")**: `settings.mode` **Full Auto | Assist** (picker on
the card). Full Auto parks each pick on Preview for ~2.5 s (VETO_MS) first — touching Preview or
Program in that window counts as a hand switch and holds; Assist never cuts: it parks the
suggestion on Preview with its reasoning and the operator cuts (a program change to the suggested
input is an acceptance, not a hold). **Live reasoning feed** on the card while on (`say()` →
`feed`, newest first, 10 shown). **Message pacing** (section.kind from the SERMON regex): stay on
the speaker ~2.5–4 min, a 10–16 s breath of wide, gentle mixes, only speaker+wide. **Pre-position
during videos**: while program isn't one of its cameras it still reads the section and frames the
PTZ for the next leader. **Escape cut (Dec 24, user, pre service)**: during the Message, when the
Mac tracker reports the speaker left the hold zone (`ptzEscaped` dep = l.hold.state "following"),
auto cuts to the wide full-body shot at once (mix, pre-empts the dwell, breath-guarded) instead of
showing the pan, and won't return to the speaker while he's still on the move; needs Mac Vision
tracking on — with tracking off there's no signal. Unit test with a fake escape flag. **Two leaders = hands off camera 1 (Dec 24, "The Gift" ran during Christmas Eve prep: "it kept
adjusting cam 1 … when there are two leaders i will setup the shot")**: with 2+ leaders auto
never calls framePtz and never rotates leaders; the operator frames the two-shot and a hand
switch TO the PTZ sets `ptzHandSet` ("Camera 1 set by hand — keeping this framing for this
item"), after which it joins the rotation untouched ("back to the shot you framed") until the
next item resets it; the new-section wide-first dance also only runs with exactly one leader.
Leader rotation is gone entirely (it only ever applied to multi-leader items). **ptzHealthy** dep: never takes a PTZ whose Mac tracker says lost/no
pictures. **Wide holds ~1.35×**; mood toggle on the card (Upbeat=cut / Gentle=mix + 1.3× dwell,
runtime only). **Override memory**: a hand switch within 5 s of an auto take drops that camera's
weight ×0.85 (floor 0.4, `settings.weights`, saved; shown in Settings with a reset button);
pickOther is weight-random. 11 unit tests, checked visually in the harness.
**Camera chips (Dec 24, user: six cameras, "turn on/off which inputs i want it to use")**: the
card's Settings replace the four fixed input selects with one on/off chip per ATEM input
(`#autoInputs`, seg style, tap toggles membership, at least 2 stay on; works while auto is on)
plus explicit **PTZ** and **Wide** selects over the chosen set. `cleanAutoSettings` now keeps the
trio coherent: 2–8 inputs; a PTZ or wide that's turned off falls to the first (non-PTZ) camera;
wide can never equal the PTZ (that broke a service-test expectation that had been silently
relying on wide=PTZ). Engine was already length-agnostic. Unit test "camera list: six inputs
stick"; harness screenshot. Real inputs (Dec 13): 1–5 Camera 1–5, 6 LOWER 1/3,
7 ProPresenter, 8/9 Camera 6/7, 10 FOH. Dec 13 plan: song leaders Nathan Hammond, Marisa Mize, Roslyn
Nicoloff had no PTZ shots (worship → other cameras only); Sumer Smith and Josh Smith have shots.

**Other links (Dec 4):**
- **GrowPoint Backstage** (`web/lib/backstage.js`, github.com/gpproduction/backstage, runs at
  http://192.168.1.100:8080 on the NAS): Camera Control reads its public `GET /api/dashboard`
  (plan items with Planning Center leaders, ProPresenter's active presentation, live timing) to
  know the item **on now** and **up next** (same matching as Backstage's `live.js matchItem`).
  Shown as "UP NEXT: item – leader" in the top bar and as ON NOW / UP NEXT tags on people's shots.
- **This week's people**: Planning Center's next plan, people in the on-stage positions (Setup →
  Planning Center, default Vocals) plus item leaders from Backstage (the speaking pastor).
  Only their person shots show on Operate; others stay saved but hidden. **Same Sunday as Backstage**
  (Dec 6 fix): PCO's `filter=future` keeps today's plan all day while Backstage moves on after the
  service, so the list mixed today's vocalists with next week's leaders (and Stage Scan's roster stayed
  on today). Now both `refreshWeek` and `GET /api/pco` use Backstage's plan id when it has one
  (`pco.plan`), else `nextPlan` skips a plan that started >4 h ago; a Backstage plan change refetches.
  **Sermon leader** (Dec 6): in PCO only the songs have item assignments; the Message item has none, so
  Backstage gives it no leader and the Service Order showed no pastor. `withSpeaker` in server.js fills a
  leaderless item titled Message / Sermon / Teaching / Preaching from the plan's people in a speaking
  position (`/speak|preach|teach/`, e.g. "Speaking Pastor") for the Service Order, Up Next and tiles.
  A leader **typed as text** in Backstage (Dec 6: Message item `leader: "Ps. Josh"`, no personId/photo)
  is matched by `resolveLeader` to the plan's person (prefix stripped; full name, or a unique first name,
  speakers first). Confirmation doesn't matter: only declined people are left out. Scheduled people with no
  shot show as flagged tiles. Someone not at soundcheck gets a **stand-in spot** (`shot/standin`,
  e.g. Podium); the first Follow there learns their look (`shot/look`).
- **People's shots last one plan** (Dec 16, user: "I don't want to remember people week-to-week since it
  tracks based on clothing"): a person shot (`s.person`, from Stage Scan / soundcheck / stand-in) is stamped
  with the plan it was saved for (`s.plan` = `currentPlanId()`: Backstage's plan id, or PCO's next plan when
  Backstage isn't set up; never guessed before Backstage answers). `checkPlanPeople` (every 15 s and after each
  week refresh) removes person shots of any other plan, look included; place shots stay. An unstamped person
  shot (saved while the plan wasn't known yet, e.g. right after a restart with PCO still answering) is
  **adopted** into the current plan at the next check, not deleted (Dec 16 fix: it used to be cleared). Logged "This week: new plan, so last plan's people were cleared".
- **Production chat (Dec 21 night, user: the chat built that afternoon in the Swift fork was "the
  wrong camera control software" — rebuilt in the web app; the Swift branch `claude/backstage-chat`
  stays as reference and compiles via its ci.sh)**: short messages between FOH, ProPresenter, the
  stage and the booth, kept by Backstage. `web/lib/chat.js` polls `GET <backstage>/api/chat` every
  1.5 s (online = it answered, the HyperDeck lesson), sends `POST /api/chat {from,text}` and
  `POST /api/chat/<id>/ack {from}` with the key in `x-chat-key`; key + station live in
  `config.backstage {url, station ("Cameras"), chatKey}` — the key is written in Setup and never
  returned by any GET (`chatKeySet` only). `public/lib-chatwire.js` (shared server+page) ports
  Backstage's parseMention: leading `@FOH …` → FOH, `@everyone/@all` → all, no @ → all, half a
  name → nobody yet. UI in shell.js on every page: CHAT pill with unread badge; panel (messages
  with from → to, Got-it list, between-others dimmed; input with @ suggestions — Return picks the
  first — and a "To everyone / To FOH only" line; its keydown stopPropagation keeps typing out of
  page shortcuts); amber banner strip under the top bar with GOT IT for the newest message to this
  station. Setup → Backstage gains station picker + key field; operator `allow.chat` (Operate
  section). Tests: chatwire unit tests; service test (fake Backstage chat: banner, ack lands,
  @FOH routing, wrong key = plain words, key never leaves the server); harness `chat` mode
  screenshots + Got-it clears the strip. **Verified live Dec 22 morning** against the real
  Backstage (v0.34.1): deployed eefaa3f, online at once with the real station list (FOH,
  Cameras, ProPresenter, Stage, Director — Director is the phone app, always a station); key
  set over `POST /api/backstage/setup`; send Cameras→"@FOH …" stored by Backstage with the
  mention parsed (Backstage strips the leading @FOH from the stored text); inbound
  Director→"@Cameras …" showed unread 1 + banner; Got it (`POST /api/chat/ack`) recorded
  `acks: {Cameras}` in Backstage and cleared the banner; no GET on the real server returns the
  key. The desktop app's browser pane refuses pages on its own machine (192.168.1.27), so the
  key couldn't be pasted browser-side; it passed through Claude's context from the admin page —
  if that matters, Backstage Admin → Production chat → **New key**, then re-enter it in
  Camera Control's Setup → Backstage. The Swift Camera Control app is quit; only the web app
  talks to the ATEM. **Per-browser station (Dec 22, user: "one person running the switcher and
  another running cameras … It should follow the Browser Name from the Operator Mode")**:
  `chatStationFor(req)` in server.js — a locked browser whose Operator-mode device name matches
  a Backstage station (case ignored, Backstage's casing wins) sends, acks, banners and counts
  unread as that station; every other browser uses the default from Setup → Backstage (picker
  relabelled "Browsers send as"). Rides through `chat.send/ack(…, from)` and `chat.summary(station)`;
  the chat panel header already showed "as <station>" so it reflects it per browser. The name has
  to BE a station (add e.g. "Switcher" to Backstage Admin → Production chat → Stations first);
  an unmatched name falls back to the default. Service test locks a browser named "stage".
  **Messages layout (Dec 24, user: "give them all the same look" as Backstage's phone, FOH and
  /chat; "remove the gold ring"; count should clear when opened)**, all in shell.js + style.css,
  server unchanged: the amber banner strip is gone. Panel = thread, oldest at the top (time
  between messages >10 min apart, no name on a quick follow-up), this station's messages as blue
  bubbles on the right (#2f6be0, the colour Backstage's chat uses, so the windows match), others
  on the left with "FOH" / "FOH to you"; "✓ Got it" text button beside a waiting bubble (no
  ring); box at the bottom with a round send button. Scrolling: follows a new message only when
  the bottom was showing; focus in the box or a send goes back down. A new message for this
  station pops up under CHAT for 6 s (`#chatToast`, click opens the panel) and fades upward. The
  badge counts waiting messages this browser hasn't had on screen (`localStorage
  cc.chat.seen.<station>`), so opening the panel clears it; Got it only tells the sender.
  `chat.summary().unread/banner` are still sent (tests use them) but the page no longer shows them.
- **Soundcheck page** (`public/phone.html`): Stage Scan on a phone: this week's people, scan once,
  tap Find + tap the person, the shot is framed close (frameOn) and saved with photo and look.
- **Look (Dec 5, "Studio")**: the user chose a neutral MxU-like style over an Apple/blue one (mockups:
  the "Camera Control – design mockups" design canvas). Floating charcoal panels, grey controls, an
  off-white button for the main action, checkboxes drawn as switches, colour only for meaning (red
  Program, green Preview/on, amber Up next/missing). No blue. Every button brightens on hover and
  shrinks a touch on press. Optional **Service Order** drawer on every page (`public/flow.js`; the top-left button opens it, per
  browser, `localStorage.flow`, width dragged, `flowW`), people tiles as before (box, cue over the photo, Follow/Find pills), Shots as
  picture tiles under a veil that lifts on hover, Camera Controls column, Backstage item timer.
- **Design review fixes (Dec 10, user: "review using both my Apple Design skills… Fix it all")**: greys
  `--muted` .64 / `--subtle` .55 (≥4.5:1 on panels and controls; was .55/.4, 3.4:1), `--faint` only for dots;
  no text under 10 px; idle media pills hidden under 1600 px (offline stays), Up Next drops the leader name
  first (hidden under 1500 px); problem dots are rings (not colour alone) with role=img + aria-label; lit
  switcher buttons get weight 800 + an inner edge + aria-pressed; camera switches one per row; brightness
  shows "—" dimmed with no reading; move speed = slider + value (the −/+ stepper removed); long Setup help
  folds under "How this works"; `@media (pointer: coarse)` raises buttons/inputs to 40 px for iPads. Kept on
  purpose: dark only, no blue accent (booth), amber = selected on the switcher (as ATEM Software Control).
- **Extra camera controls (Dec 5)**, each switchable for locked browsers in Setup → Operator mode
  (`allow.nudge / goSpeed / manualFocus / brightness / framing`; Switcher `allow.macros / aux`): nudge (`POST nudge`, relative VISCA
  move `81 01 06 03`, ~2.5% of the picture from the lens calibration; zoom ±3%), Go speed (`go-speed`,
  per camera; smooth = pan/tilt speed 4/3), manual focus (`focus-mode`, `focus-move` near/far 0.25 s at
  speed 2), brightness = exposure compensation (`exposure`, `04 4E`, 0..14 shown as −7..+7; this camera
  sat at −3) plus backlight (`04 33`), tracking framing (horizontalComposition via the track API).
  **All verified on the real camera Dec 5** (nudge 20 pan / 19 tilt counts zoomed out, zoom 494,
  exposure steps, backlight on/off, focus near/far moved the lens, smooth go ~3 s for 160 counts).
- **Prefixes**: names show their PCO prefix ("Pastor Josh"); where that would be cut off, "Pastor" becomes "Ps." (`fitPrefixes` in client.js, Dec 5).
- **https (Dec 5, user's request: Chrome's "Not Secure" in the installed app's title bar)**: the server
  also listens on **8443** (`HTTPS_PORT`) with a certificate from its own small authority made by
  openssl on first start (`web/lib/tls.js`, `web/certs/`, gitignored): CA 10 years, the Mac's cert
  800 days (Apple's 825-day limit), remade when an address is missing or it nears expiry; the CA
  stays, so each booth computer trusts it only once (`/camera-control-ca.crt`, steps in Setup →
  Access). Plain http on 8080 keeps working. localStorage is per address, so on https browsers sign in
  again and lock operator mode again. Tested here (curl trusting the CA; untrusted refused); not yet
  on the Mac's own openssl (LibreSSL) — if it fails, Setup → Access shows why and http still works.
  **Works on the Mac** (Dec 5: certs made, 8443 answers). Chrome blocks the .crt download from the http
  page, and Keychain double-click import failed (-25294), so Setup → Access gives a Terminal one-liner
  (`curl … && security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db`).
- **Pages reload themselves after an Update** (user, Dec 5): `/api/state` carries `boot` (new at every
  server start); `checkBoot` in shell.js reloads when it changes (waits while typing; Stage Scan and the
  phone page don't poll while busy).
- **Mac Vision tracking (Dec 20, user: use Apple's detection like Churchfront, operator easing, a movable
  deadzone with a faint teal outline, a Setup toggle back to PTZ tracking "if the mac is not holding up")**:
  per camera `cam.tracker` "camera" (default) | "mac", picked in Setup → Cameras or the "Mac Vision tracking"
  switch on Operate (replaces the per-browser Hold inside lines; `public/hold.js` removed; ease-pan route
  stays). Parts: `native/person-detect.m` (VNDetectHumanRectanglesRequest, upperBodyOnly; stdin 4-byte-BE-len
  + JPEG → one JSON line {boxes:[{x,y,w,h,c}] top-left fractions, ms}; built on first use by `lib/vision.js`
  with /usr/bin/cc like ndi-tally; one detection in flight, 6 s watchdog, CAMERA_CONTROL_VISION_HELPER=stub
  for tests + CAMERA_CONTROL_FAKE_FRAME). `lib/tracker.js` HoldTracker: frames from l.video.latest; holds
  STILL inside the zone; outside it follows pan-only at speed steps ramped ±1 per 200 ms (STEP_CPS measured
  1:22.5 2:30 3:37.5 6:110; 4:55 5:78 interpolated — measure sometime), aiming just inside the zone, trailing
  the walk using **world** velocity (cx + own panning integrated from commanded steps — picture velocity alone
  made it chase its own reflection and hunt, caught in the unit test); person lost → freeze, never search;
  nearest-to-last box wins. `setTracking` routes by engine and falls back to camera tracking with a note if
  Vision can't run; manual moves (drive/goto/nudge/recall/move-go/home/follow-here/ease-pan via MOVES wrapper)
  stop it. Zone `cam.holdZone {center,width}` (clamped 0.12–0.8), `POST hold-zone` / `POST tracker` (allow.hold),
  `GET /api/vision?thumb=` = helper state + bench on a saved thumb. Teal dashed `#deadzone` overlay on the
  preview (drag middle = slide, edges = widen; solid while following, amber when lost; hidden under deny-hold).
  GET api routes now receive query params as `b`. Tests: tracker unit sim (closed loop), service test with
  `test/fake-vision.js` (box from CC_FAKE_BOX_FILE), zone screenshot. **On the real Mac Dec 20**: the helper
  built itself on first use and detects people in saved thumbs in **6–29 ms** warm (907 ms first call, model
  load); user ran it on stage the same evening — hold zone "working well".
- **Keep following a walker (Dec 20 evening, user tested on stage)**: the tracker let go of a still-moving
  person the moment it caught up (stop–start). Cause: "still moving" was judged in picture fractions, so a
  normal walk at a wide zoom read as standing. Now `walking = |vx|·cpp > 12 counts/s (~0.8°/s)`; once
  following it stays with them while they walk (equilibrium rides just inside the zone edge) and only lets
  go after 600 ms of real stillness with them back inside (`stillAt`). Unit test asserts no zero-step while
  the walker keeps going.
- **Hotter pursuit (Dec 20 ~7:15 pm, user's screen recording: a quick exit reached the picture's edge
  before the camera got going)**: the tracker now engages when the person APPROACHES the zone edge with
  speed (`soon = err + vx·0.5 s` past the edge while walking outward), gap gain 0.9 → 1.3, vx 0.85 → 0.95,
  ramp 200 → 150 ms, and far outside the zone (>0.8·width from centre) steps change at 0.55×ramp. **Dec 20 ~7:28 pm ("Not good", recording: the camera
  swung PAST him and hunted side to side — the hotter gains exposed that the loop steered on raw
  stale pictures)**: the video runs ~0.5 s behind the lens, so while panning the error read far too
  big (kept panning till old frames caught up) and a standing person seemed to walk in the pan
  direction (stale cx + current panEst), feeding vx forward. Now the tracker keeps a 3 s history of
  its own panning (`panHist`/`panAt`), pairs each detection with the pan total AS OF that frame
  (`videoLag` opt, default 600 ms), and projects the person into the CURRENT picture (shift clamped
  ±0.5). Unit test with a 500 ms-lagged world: no reversal, at rest inside the zone; the same test
  with the correction off fails. If it still trails/overshoots on stage, measure the real pipeline
  lag and set videoLag to it. **~7:56 pm ("working better" but the stop-then-trim to centre "looks
  unnatural")**: disengage was latched to the aim point (inner), so after braking it trimmed the last
  bit. Now it lets go anywhere inside the zone (≤ 0.9·edge) once they're truly still; the brake's
  carry-through does the rest. Unit test: one 0→moving episode, never two. **~8:13 pm (one 3 s "lost sight" amber
  flash while he looked down at his phone)**: `pick` now keeps a person it already has at
  confidence ≥ 0.15 (0.3 is only to acquire, or after 4 s without them).
  `.ctlcol max-width` lifted under 920 px (user: "still not full width" — Plus/Max phones got main 410 but
  the controls column capped at 390).
- **Phone pass (Dec 20, user's screenshots)**: html/body `overflow-x: clip`; the tab bar scrolls inside
  itself (`flex: 0 1 auto; min-width: 0` beats the Dec 8 flex-shrink: 0); under 760 px media pills + Up Next
  hidden, #ctlCam hidden (the picture's caption already names the camera), This week people render as
  compact ROWS (av 42 px, tags inline via order, del static), Shots two columns, the save row wraps (input
  full width, Save shot + Moving shot equal halves). **This week and Shots fold** (`.secbtn` chevron on the
  divider, per browser `sec-week`/`sec-shots`, `.folded`; #shotsHead.closed hides the save form). Plan
  title/date removed from the Operate header (user: belongs on the order of service only) — #flowPlan now
  shows "title · dates".
- **Safety marks** (Dec 6, user): faint **Safe** button over the Camera Control picture toggles
  marks measured from the user's photo of the ATEM multiview: 90% box (5% inset), 4:3 of that box (lines at 16.25/83.75%, box top to bottom), ticks ~9% in from the middle of each edge crossing the box; no centre cross, per browser
  (`localStorage.safeMarks`). The SVG is shown with `toggleAttribute("hidden")`: SVG has no `.hidden`.
  Tracking sensitivity was set to **low** on the real camera Dec 6 (was medium; "robotic" adjustments
  during the sermon). **Sensitivity control** on the panel (Dec 6: Low / Medium / High → `trackingSensitivity`, read back by
  `pollTracking`; operator switch `allow.sensitivity`, on by default). **Hold inside lines** (Dec 6, user: "tracking to start at
  the inmost bounding lines"; `public/hold.js`, switch under Camera Controls, per browser `localStorage.holdLines`,
  operator switch `allow.hold`): the camera has no dead-zone setting (every track option checked in its
  webware JS), so Track with Hold on turns the camera's tracking off and runs our loop in that browser:
  every ~350 ms grab a frame, detect (NEAR_CROPS), follow the person nearest the last place; when the
  eyes cross 16.25 % / 83.75 %, an **eased pan** re-centres it, pan only (`POST ease-pan`, `lib/ease.js`,
  Dec 6, user: small moves "not fluid"): drive at speed steps, +1 step every 220 ms up to a top step for
  ~2 s, brake from the remaining distance, stop, land with a speed-1 absolute move; any other move
  cancels it. **Trail-off (Dec 20, user: "mimicking a camera operator that would trail off slowing down
  on a fluid head"; built but NOT yet installed on the Mac — user said not to update right now)**: easePan's
  braking window is now `trail` seconds of travel (default 1.2, was a fixed 0.6; ease-pan accepts `trail`
  0.4–3). The slow-down starts earlier, walks down one step at a time and ends in a ~1 s glide at step 1
  (160 counts: 1>2>3>4>5>6>5>4>3>2>1, ~4.8 s; 80 counts becomes 1>2>3>2>1). The camera's OWN tracking
  motion can't be shaped (firmware; sensitivity only). Also Dec 20: a preset recall's bookkeeping chain is
  cancelled by any later move (`my = l.easeId`; colour still put back, nothing kept) — two quick recalls
  could cross chains on the VISCA socket and keep nothing or the wrong spot; that was the flaky preset
  test. npm test runs files one at a time (--test-concurrency=1) for this 2-core box.
  **Ease verified on the real camera Dec 6** (160 counts zoomed out: steps 1→6→1, landed
  within 2 counts, ~3 s; camera was in standby — woken for the test and put back). The full Hold loop
  (detection → ease) **not yet tried with a person on stage**. Camera in standby answers pan/tilt
  inquiries with `90 61 41 FF` (not executable). Also fixed: the live-guard wrapper
  dropped `req`, so per-browser operator checks inside camera MOVE routes never saw the browser.
- **USB joystick** (Dec 8, user plugged in a Thrustmaster T.16000M FCS; `public/gamepad.js`): Chrome's
  Gamepad API (no driver; a stick shows up only after one of its buttons is pressed), polled every 33 ms
  with setInterval (a hidden tab releases). Roles per axis — pan / tilt / zoom / speed (throttle = top
  speed, 0.15–1) / none — and an action per button (Track, Stop, Safe marks, Shot 1–8), per stick in
  **Saved on the server per stick model** (`config.joysticks[id]`, `POST /api/joysticks`, cleaned; a Setup
  route, so locked browsers can't change it; old localStorage settings still read as a fallback). Defaults: axis 1 pan, 2 tilt (reversed: forward = up), twist = axis 6 and
  throttle = axis 7 when the stick has that many (else 3 and 4) — **a guess, not yet seen on the real
  stick**; button 1 Track, 2 Stop, 3–6 Shots 1–4. Dead zone 6 % (stick) / 18 % (twist), curve ^1.8.
  **Zoom speeds** (Dec 8, user: "zoom much slower"): VISCA variable zoom has 8 speeds (0–7); `visca.zoom(v)`
  now maps |v| ≤ 1/8 → 0, … 1 → 7 (before, rounding never sent 0, the slowest), and the twist/rocker use
  **Creep below speed 0** (Dec 8; later turned OFF as too choppy, see Log red dots): speed 0 measured ≈675
  counts/s at zoom 13008; creeping with a zoom-to target +15 counts every 100 ms ran an even ~110
  counts/s and autofocus followed without hunting. `POST zoom`: |v| < 0.2 creeps (60–500 counts/s),
  0.2–1 maps to the camera's speeds 0–7; the twist/rocker use fine steps so the creep range is reachable.
  Stops 0.6 s after the page stops sending, on v = 0, on Stop, and at the zoom ends.
  Uses the pad's `driver`/`zoomer` (server stops the camera 0.6 s after commands stop), asks Lock when
  live once per move, stops Hold/tracking when moved. **Joystick** chip in the Camera Controls header
  opens a dialog with live axis bars, roles, Reverse and button actions; the camera doesn't move while any
  dialog is open. Operator switch `allow.joystick` (client-side only: the server can't tell stick from pad).
  Tested with a simulated T.16000M in Playwright (8 axes, 16 buttons): drive, zoom, centre-stop, Stop button.
  **Setup → Joystick** (Dec 8, user: "assign button controls with a diagram"; `public/joysetup.js`, also
  the chip's dialog, read-only on locked browsers): an original top-view drawing of the T.16000M (grip:
  trigger 1, head 2–4, hat; base: 5–10 left, 11–16 right — Thrustmaster's numbering as best known, the
  real check is that a pressed button lights up), other sticks get a numbered grid. Click or press a
  button → choose its action; axes listed with live bars, role, Reverse. **Hat**: an axis with role `hat`
  (Chrome: -1 up … 1 in 2/7 steps, ~1.29 centred; default axis 10 when the stick has ≥10 axes) → one
  action per new direction (defaults: nudge up/down/left/right via `POST nudge`, which needs
  `allow.nudge`). A direction held while paused doesn't fire again on resume. **Hold the hat** (Dec 8,
  user): after 350 ms a direction set to a nudge keeps moving (pan/tilt 0.45 × throttle, diagonals too)
  until let go; the stick wins if both. **Readings outside -1..1 are ignored** for pan/tilt/zoom/speed:
  the user set the hat's axis to Tilt and its rest value (~1.29) tilted the camera by itself. Setup marks
  an axis resting outside -1..1 "looks like the hat switch".
  **Shot numbers** (Dec 8, user): each Shots thumbnail has a numbered circle top-left (same look as the
  diagram's buttons) = the joystick's Shot N. **Drag a thumbnail to reorder** (HTML5 drag and drop;
  `POST /api/cam/:id/shot/order {names}` reorders only the named shots within their own slots, so person
  shots stay put; needs `allow.saveShots`).
- **Log red dots** (Dec 8, user: "a red dot when something disconnects and reconnects that doesn't have to do
  with the app updating"): Setup → Status → Log entries are `{t, s, drop, start}`, kept in `log.json` beside
  config.json (300 entries, survives restarts). `note(text, {link, up})`: a link's first connect after start
  isn't marked; losing it after that, and getting it back, are (`drop`, red dot). Links: each camera's VISCA,
  ATEM, HyperDeck, Backstage; video "no pictures"/ffmpeg stopped are always marked. Not marked: anything
  while Camera Control is stopping (`quitting`), "closed by app", an ATEM settings change. Each start is a
  line: "restarted for an update" (marker file `.restarting` written by `POST /api/update`), "started", or
  "stopped by itself and was started again" (keeper passes `CC_START=crash`; red dot).
  **Older** button (Dec 8, user couldn't see past the restart): `GET /api/log/older` = the end (4 MB) of the
  menu-bar app's output file `web/camera-control.log`, without menu-bar status and ffmpeg noise, no times except
  keeper/menu-bar lines. **ATEM**: silence allowed 5 s (was 3 s; atem-connection uses 5 s) and the reason is
  logged ("nothing heard for 5 s" / "didn't acknowledge a command"), reconnect says "back after N s". Real ATEM
  drops so far: Dec 7 11:23 and Dec 8 4:18:16 PM (5 s, nothing else happening). **Video** logs once when
  pictures stop and once when back (a sleeping camera had written "ffmpeg stopped" every 3 s: the output
  file was ~140 MB).
  **Zoom creep turned off** (Dec 8): at 100 ms and then 40 ms ticks the user found it "way too choppy"
  on camera, so `ZOOM_CREEP = 0`: the gentlest zoom is the camera's own speed 0 (~675 counts/s), smooth.
  The creep code stays (set 0.2 to try again).
- **Green box on SDI** (Dec 6): the camera's Presenter Lock mode `boundingBoxes: "select-target"`
  ("momentarily displays a green bounding box around a newly acquired target" on the output). Set to
  **off** on the real camera Dec 6 (only hides the box; options off / select-target / multi-target / debug).
- **HyperDeck / OBS pills** (Dec 8, user: "like the bottom of Backstage"): beside Online in the top bar,
  from Backstage's dashboard `media` (`{hyperdeck:{enabled,connected,status,timecode}, obs:{stream,
  record}}`, passed through `backstage.summary().media` with `mediaAge`), same states/colours as
  Backstage's footer (`public/dashboard/dashboard.js renderMedia`): HD REC/PLAY, Stream LIVE /
  RECONNECTING, OBS REC/PAUSED; idle ones are just a dimmed name (hidden under 1300 px). Running times
  tick locally between polls. Tabs, pills and Program/Preview don't shrink; Up Next gives way.
  **ATEM "dropping"** reported the same day = Camera Control restarts from updates (each restart
  reconnects the ATEM; the log shows one real drop, Dec 7 11:23).
- **Shot clock (Dec 21, user: like Stream Deck timers "to help keep the live video fresh")**: a pill
  beside PROGRAM on the Switcher tab, time since the ATEM's program last changed (atem.js stamps
  `programSince[me]` on PrgI change; panel() carries it; the page ticks it every poll). Green →
  amber ("think about the next shot") → red ("gone long"), pace picked by Backstage's on-now item:
  the Message (SERMON regex) gets amber 2:30 / red 4:00 (long holds are right; switch for a reason),
  everything else worship pace amber 10 s / red 20 s (cut on musical phrases). Overridable:
  `config.atem.shotClock = { worship: {amber,red}, message: {amber,red} }` seconds (no Setup UI yet).
  Tooltip explains the pace. Checked in the harness (chip sits in the PROGRAM label, ticks, compact).
- **Companion buttons (Dec 24, user: turn auto switch on/off from Bitfocus Companion)**:
  `GET|POST /api/companion/autoswitch` (`companionAuto` in server.js) — made for Companion's
  Generic HTTP module: one URL per button, the key in the query (`?key=` already opens every
  /api route), no body. `set=on|off|toggle`, `mode=full|assist`, `mood=upbeat|gentle` (mode and
  mood also work alone); answers `{ok,on,mode,mood,status}` for HTTP feedback; without `set` it
  only reports. Starts as from "Companion"; respects atem.control. Setup → Access gains a
  "Button boxes (Bitfocus Companion)" panel with click-to-copy ready URLs (`companionList` in
  setup.js; `/api/setup` returns `companionKey`, null to locked browsers, so they never see the
  key). Covered in the auto-switch service test. Not yet pressed from a real Companion.
- **OBS chapter markers**: at each new Backstage item while OBS records (`CreateRecordChapter`,
  OBS 30.2+, Hybrid MP4). The only change Camera Control makes in OBS.
- **Operator mode** (Setup → Operator mode): **per browser** (user, Dec 5). The page sends a
  random device id (`X-Device`, localStorage); locking stores it (and the browser's sign-in, so
  clearing storage means signing in with the password) in `config.operator.devices`. Server-enforced
  for those requests (`operatorBlocks` in server.js): Setup locked, the rest as that browser allows.
  **Each locked browser has its own settings** (`devices[id].allow`, user Dec 5: one computer runs the
  switcher, another the camera), edited per browser in Setup → Operator mode, by section (Operate,
  Stage Scan + phone page, Switcher + macros/aux/HyperDeck, Match Color). `config.operator.allow` is
  what a newly locked browser starts with. Operate off and no camera page allowed = no camera POSTs. Off with the access password there, or from an unlocked browser's Setup.
  Companion and other browsers are unaffected.

## Hardware

| Device | Address | Notes |
| --- | --- | --- |
| PTZOptics Move 4K (SKU PT20X-4K-WH-G3) | 192.168.1.190 | VISCA over TCP port 5678. Web UI needs a login. Built-in AI auto tracking. |
| Blackmagic ATEM 1 M/E Production Studio 4K | 192.168.1.15 | Cam 1 on input 1. Switcher tab controls it. |
| Blackmagic HyperDeck Studio Mini | 192.168.1.10 | HyperDeck Ethernet protocol 1.9, TCP 9993 (no login). Records the service (GP_AUTO_… clips). |

One camera today; more may be added, so keep camera config a list.

### Move 4K details learned so far

- **NDI:** Discovery Server must be **Off** or Macs won't find the camera.
  Stream 1 is 1920x1080/60; stream 2 was changed from 720x480 to 720x408.
- **Built-in tracking** (web UI: Dashboard → Control → Automation): mode
  Off / AutoTracking / AutoFraming, Presenter Lock (Select Target), horizontal and
  vertical composition (Left/Center/Right, Top/Center/Bottom), sensitivity, zoom level
  (Dynamic / Medium Close Up / Medium Shot / Long Shot), Tilt Lock, start/stop
  location, target-loss timeout and preset.
  - Documented HTTP (Move 4K manual, "Starter HTTP Commands"):
    tracking on `/cgi-bin/ptzctrl.cgi?post_image_value&autotrack&2`,
    off `/cgi-bin/ptzctrl.cgi?post_image_value&autotrack&3`; home
    `/cgi-bin/ptzctrl.cgi?ptzcmd&home`; still picture `/snapshot.jpg`.
    PTZOptics' joystick guide uses `/cgi-bin/param.cgi?set_overlay&autotracking&on|off`.
    **Verified on this camera** (Dec 3): its HTTP wants Digest login with SHA-256
    (realm "ignored-for-authn-tkt"). `autotrack&2`/`&3` work, **but open the camera's OSD
    menu on the SDI output** — so the app turns tracking on/off with `/api/v1/control/track`
    (trackMode) instead, and only falls back to the CGI followed by VISCA menu-off
    (`81 01 06 06 03 FF`).
  - RTSP has no login: `rtsp://192.168.1.190:554/1` (H.264 1080p59.94) and `/2`
    (720x408 29.97). The web app's live video runs ffmpeg on `/1` and serves MJPEG.
  - The camera's own web UI (firmware webware 1.5.5) uses a REST API, e.g.
    `GET/POST /api/v1/control/track` returning JSON like
    `{"trackMode":"tracking","boundingBoxes":"select-target","verticalComposition":"top",
    "trackingZoomLevel":"mediumshot","tiltLock":"off","lossPosition":"home","lossTime":6,...}`.
    It isn't publicly documented. **Verified Dec 3:** it accepts the same SHA-256 Digest
    login, GET and POST (full JSON object back). The web app uses it for on/off and shot size.
  - Any tracking on/off (even via the API) shows a "Start Tracking / IP:…" text box on the
    video output. That's the camera's **Display Info** setting (Dashboard → Control → Mode
    → Display Info: Off), which "enables or disables text box overlays in the video stream".
    Keep it Off on cameras that feed the switcher.
  - No VISCA command for tracking is documented. IR remote: F3 tracking on, F4 off.
  - **The camera resets verticalComposition to "center" whenever trackingZoomLevel changes**
    (verified Dec 3). The app remembers the operator's composition/tilt lock
    (`trackPrefs` in config) and puts it back after each size change.
  - Tally: the front has only **Standby** and **Power** lights. VISCA `81 0A 02 02 02 FF` / `…03 FF`
    lights Standby green while on (user confirmed Dec 3: green whenever Cam 1 goes live). No VISCA
    red. Red/green tally goes over **NDI** (`web/native/ndi-tally.c`, metadata-only receiver +
    NDIlib_recv_set_tally) — **verified Dec 3**: works on the real camera (helper loaded libndi from
    NDI Scan Converter, found "PTZOPTICS (Chan 1, 192.168.1.190)"). The blue Power light has no
    off setting (OSD Setup → Other → Tally Mode only enables tally commands). The app uses NDI once the helper
    finds the camera, VISCA green until then. Resending VISCA tally often blinks Standby: send on change only.
  - Picture settings over VISCA (PTZOptics list), **all answered by the real camera Dec 4**:
    WB mode `81 09 04 35` (it was 03 One Push), colour temp `04 20` (0x31 = 7400 K; 0..0x37 =
    2500..8000 K), R/B tuning `04 12`/`04 13` (set with `81 0A 01 12/13 pq`), saturation `04 49`,
    hue `04 4F`, brightness `04 A1`, AE mode `04 39` (full auto), ExpComp on. Setting them is
    not yet tried on the real camera. Match Color (`web/public/match.js`) uses them with stills
    from OBS (read-only obs-websocket, `web/lib/obs.js`); OBS's WebSocket is on (port 4455) on
    the production Mac. **Close (`closeup`) ignores verticalComposition "top"** (verified Dec 4:
    POST answers "top", GET shows "center"); Medium and Full keep it.
  - **Presets carry picture settings:** saving a preset stores the image settings too, and
    recalling it puts them back (PTZOptics docs; user saw Go reset colour/exposure, Dec 4). No
    setting turns that off. So shots go by their saved position (absolute pan/tilt/zoom); a shot
    with only a preset is recalled once, its colour settings are put back, and its position kept
    (`s.at`) — **only if the camera really moved** (Dec 8: an ignored preset left "Full Stage" with
    Podium's position. Real cause: `settle` returned before the camera started moving (a preset recall starts ~0.5 s later), so `at` was where it already was. Now: wait up to 2.5 s for it to leave, then settle; keep only if it moved; tracking off first).
    `POST shot/relearn {name}` forgets `at` so the next Go uses the preset again.
    Tracking's `lossPosition` (target lost → go to a preset) may do the same.
    **Dec 13: lossPosition was "0" (preset 0)**: when Pastor Josh walked off after the Message the camera
    lost him for 6 s (lossTime) and turned to preset 0, away from the stage ("like it was going to sleep").
    Now set to **"now"** (stay where it is; same value startPosition/stopPosition use), and setTrackSettings
    puts it back whenever tracking starts (`cam.lossPosition` in config overrides). `track-settings` accepts
    `lossPosition` now / home / a preset number.
  - **Follow keeps the shot's framing** with trackingZoomLevel **dynamic** (PTZOptics: "tracking
    while allowing manual zoom control") + composition top. **Tilt Lock only when needed**
    (`followKeeping` in finder.js, Dec 4 per user): follow without it, look after 2.5 s, and if the
    eyes are >8 % below the shot's eye line (headroom grew) or the head is cut, re-frame and lock
    tilt. **Close is ours** (`closeUp`): frame shoulders-up on the person nearest the middle, then
    follow the same way (the camera's own closeup ignores Top). From the booth, Close at the
    podium hits the 20x zoom limit (chest-up). Earlier (Dec 4), with tiltLock on, verified on
    the real camera: after tracking on, zoom 14950 and tilt held, waist-up shot kept. Without it,
    tracking reframed to its own size (Medium, and composition had been set to Bottom).
  - **One-push focus leaves the lens holding** (Dec 22, user: "autofocus is not working"): a
    one-push trigger (the panel's **Once** button, the IR remote) puts the lens in focus-mode **4**
    — focused once, then held; continuous AF never resumes. The camera sat soft while the panel
    read Auto, because `GET focus-mode` mapped anything ≠3 to "auto". Found with a raw VISCA
    inquiry (`81 09 04 38 FF` → `90 50 04 FF`). Fix: `POST /focus` restores auto ~1.5 s after the
    push when the lens reports 4, and `GET focus-mode` repairs a stray hold (from the remote or a
    preset) and logs "autofocus was holding after a one-push". Fake camera's lens does the same
    hold; service test covers Once, a stray hold, and that real Manual stays manual.
  - Vertical composition **Top** gives the least headroom; it still leaves a lot.
    **Tilt Lock On** (pan only, height set by hand) framed best in testing.
  - Its motion is much smoother than Churchfront's tracker on this camera.
  - **Restart button** (Setup → Cameras, Dec 23, user): `POST /api/cam/:id/restart` = tracking
    off, remember position, standby, wait for it, on, wait up to 45 s for "on", then `moveTo`
    the remembered spot (a wake reboot ends at home). Live guard with confirm, a Setup route
    (beside Measure in the tune row). For a camera gone odd — deaf tracking, stuck lens.
    Service test with the fake camera. Not yet tried on the real camera.
  - **Sleep / wake** (Setup → Cameras, Dec 5): VISCA standby `81 01 04 00 03 FF`, on `…02 FF`, inquiry
    `81 09 04 00 FF` → `90 50 02/03 FF`. **Verified on the real camera:** standby answers in ~2 s and
    keeps VISCA up; on wake the camera restarts (drops the TCP connection, back in ~5–30 s) and ends at
    home (pan/tilt 0). Schedule `config.powerSchedule` (default wake Sundays 07:00, Mac's clock;
    never sleeps a camera on Program). Not on Operate (user's request).
- **Moving shots, 2nd try (Dec 16, user: "build back in the shot … go from one position to another. use
  the camera's slowest speed option so it's not jittery")**: unlike Dec 4's glide.js (schedule + creep,
  jittery), the camera makes the move itself: one absolute pan/tilt move at speed step 1–3 (`MOVE_RATE`
  22/29/37 counts/s, Dec 4 measurements) and the zoom at its slowest variable speed (step 0), stopped ~70
  counts short by a 100 ms watch loop. Saved as `kind:"move"` shots (`from`, `to`, `speed`; shown with
  "Slowest · about N s"). Builder: **Moving shot** button beside Save shot → dialog, each end = "Use where
  it is now". The tile is one button: tap → go to the start (normal speed; do it off air), tap at the start
  → the slow move, tap while moving → stop; any other camera move also cancels it (MOVES wrapper clears
  `l.moving`). `POST move/save` (needs `allow.saveShots`) / `move/go` (in MOVES: live guard, auto-switch
  hold) / `move/stop`. Fake camera gained `cam.goal` (absolute moves at the commanded step speed when
  `cam.motion`). **Verified on the real camera Dec 16** (~9:13 pm, off Program; an operator was in the
  booth — their Podium recall cancelled the first try exactly as designed, logged "stopped by hand"):
  cue landed exactly on `from`; the run panned 250 counts in ~9.5 s at a steady ~27 counts/s (so speed 1
  is ~27/s at zoom ~14000, vs 22.5 zoomed out Dec 4; estimates run ~15% long), tilt held, landed on the
  pan target exactly and the zoom 38 counts past its target (within the 300-count nearPos band). The Dec 4 work stays on `moving-shots` for reference: The work is
  on the `moving-shots` branch (`web/lib/glide.js`). Findings worth keeping, measured on the real
  camera: pan step 1 ≈ 22.5 counts/s (≈1.6°/s), step 3 ≈ 37; tilt step 1 ≈ 21; zoom step 0 ≈ 815
  counts/s; right/up raise pan/tilt, so slow pans/zooms need "creeping" (absolute moves to a point
  just ahead, every ~150 ms). The camera's focus lags a zoom (~50–90 counts soft) and autofocus
  waits till the zoom stops; zoom and focus share the lens command buffer (a focus command right
  after a zoom command cancels the zoom). Focus mode inquiry answers 2 auto, 3 manual, 4 after a
  one-push.
- After a camera reboot, the Swift app lost control until restarted. The web app's
  VISCA connection must reconnect on its own.

### Upstream check (Dec 21): Churchfront v0.1.3

Fetched `churchfront/main` (remote added in the cloud checkout). Since our fork: native RTSP
camera pictures in their Swift app (`RTSPFeed.swift`, stream logins in Keychain, reply-size caps);
**VISCA drives never wait on inquiries** (their 749c58a: with TCP Nagle on, a drive queued ~0.4 s
behind a position inquiry a moving PTZOptics holds back; with it off, command → first moving
picture ≈ 0.18 s) — our `web/lib/visca.js` already had `setNoDelay(true)` and fire-and-forget
drives, so nothing to copy; decoder-held pictures released at once — our ffmpeg already runs
`-fflags nobuffer -flags low_delay`. Copied one idea: a camera with both VISCA command sockets
busy (Companion driving too) can REFUSE a command (`60 03`), and a refused stop would leave the
camera panning — HoldTracker now sends every stop twice (200 ms apart). Their 0.18 s
command→picture figure suggests our `videoLag` 600 ms default is mostly pipeline + camera encode;
a LAGTEST-style auto-measure is now built (user: "build what you think would be helpful"):
`web/lib/lagtest.js` (GrayPipe: one ffmpeg turns JPEGs into 64×36 grey thumbs; 1.2 s noise floor,
three short pans — stop sent twice — motion onset timed, median, camera returned to its exact
start), `POST /api/cam/:id/measure-lag` (in MOVES: live guard; allow.hold), saved as
`cam.videoLag` (survives camera saves via {...prev}), fed to HoldTracker (holdOf), shown as a
"Video delay" Measure button per camera in Setup → Cameras. Unit test with a 400 ms-lagged fake
pipeline measures within ±120 ms and asserts the camera is left at rest. **Real-camera runs Dec 21
evening**: three GrayPipe bugs found and fixed only by running it (default 5 MB probe decoded
nothing in time; probesize must cover whole JPEGs, 32 KB → 262144; `-fps_mode` is an output
option — stderr now kept and quoted in the error); final run decoded fine but "never moved":
the sanctuary was dark (mean 17/255, 5.6 KB JPEGs), so a flat/dark picture (sd < 6) now gets a
plain "turn the stage lights on" error. **Still to do: measure with lights on** (soundcheck, or
the Setup → Cameras button) — until then videoLag stays the 600 ms default.

### Why Churchfront's tracker struggled on this camera

Its tracker was built for Canon cameras, which report exact angles. For VISCA it
estimates: fixed 14.4 counts/degree, a guessed field of view, and a linear map from
speed to VISCA speed steps (`VISCALink.drive`/`driveRaw`). Its learned speed gain is
clamped to 1.5x. Default latency 0.45 s was tuned for Canon; 0.2 s was far better here.
Symptoms seen: hunting side to side, tilt running away when zoomed in, lag while
walking, coasting after the person stops. Its Stage Scan only runs on Canon cameras
(`StageScan.swift`: "only Canon cameras report where they point").

## Stage Scan on VISCA cameras

Churchfront's ShotMath needs angles. `web/public/shotmath.js` ports it and adds a one-time
**calibration** (browser-driven): pan a known number of counts, measure how far the picture
moves (edge-map block matching), at 7 zoom steps; assumes 14.4 pan counts/degree and
measures tilt counts/degree and both directions. Stored per camera in `config.json`.
Person detection: MediaPipe pose (`lib/vendor.js` downloads pinned files once, checks
SHA-256, serves them). Scan runs on the full picture plus 6 large and 24 small overlapping
crops (`CROPS` in `stagescan.js`), drops shapes wider than tall (`plausible`) and merges
outlines that mostly overlap (`dedupe`). **Dec 4, real camera:** fully zoomed out it sees the
whole room (person ~110 px tall in 1280x720); the 6 large crops found no one, the small ones
found the one person on stage (plus a legs-only duplicate and a wall arch, now filtered).
The scan grabs a full 1080p frame from RTSP `/1` with ffmpeg (`/frame?full=1`; the camera's
`/snapshot.jpg` is only 720x408) and starts from the "Stage" shot (button in step 2).
Shots from the wide view alone were badly aimed (Dec 4: waist-up shot with the eyes above the
frame; the person was ~110 px tall, so a few pixels or a little tilt backlash is a big error
zoomed in). So each person is then **refined** (`refine` in `stagescan.js`): look from a view
2.5x wider than the shot centred on their eyes, detect again, go to the shot, check once more;
each step re-runs ShotMath from the current view, which also cancels most lens-calibration error.
**Follow someone who moved** (`findAndFollow` in `web/public/finder.js`): Stage Scan stores a
`look` per person shot (16-bin colour histograms of their top and hair, measured from eyes and
eyes-to-shoulders distance in the close-up). Follow: go to the shot, detect, compare (Bhattacharyya,
0.75 top + 0.25 hair); ≥0.72 → follow there. Otherwise go to the Stage shot, detect everyone,
pick the most alike if ≥0.65 and ≥0.07 ahead of the next; else the operator taps them. Then
`frameOn` (close-up framing, shared with the scan) and `follow-here` (Keep zoom + Tilt Lock).
No face recognition (deliberately: no biometric data stored).
The camera **ignores the first move just after tracking stops**: `setTracking(off)` waits for
the camera to report off, and `moveTo` checks arrival and resends once.

## Plan for the web app

1. Server (`web/server.js`): Node.js, no npm dependencies. VISCA over TCP with
   auto-reconnect, camera CGI calls, snapshot proxy for preview, JSON config file.
2. Page (`web/public/`): plain HTML/JS. Person detection runs in the browser.
3. Follow by name = recall the person's saved preset, then turn on the camera's own
   tracking (Presenter Lock picks the person nearest center). Needs testing.
4. Our own tracker only if the camera's tracking falls short.

## Working here

- Camera tools refuse to move a camera that's on Live unless told to; keep that rule. The
  operator can turn the warning off per camera (checkbox under the joystick, `liveGuard` in
  config); it's on by default.
- Test against the real camera before calling something done. Note what you verified.
- Branches: work on a branch, open a pull request into `main`.
- **Updating the Mac yourself** (Dec 8, user: "a way for you to auto update from Claude"): `node server.js`
  first becomes a **keeper** (`web/lib/keeper.js`) that runs the real server as a child (`CC_CHILD=1`)
  and restarts it when it exits with 75. `POST /api/update` = git fetch + pull --ff-only, then exit 75
  (`{check:true}` lists what's new; refused while a camera is on Program unless `{force:true}`; a Setup
  route). `GET /api/version` says `kept: true` once the keeper runs it. Setup → Status → Updates has the
  same as buttons. From the device bridge (the Mac's repo is mounted at `~/mnt/Documents/camera-control`):
  `cd ~/mnt/Documents/camera-control/web && curl -s -H "X-Access-Key: $(cat .access-key)" -H 'Content-Type: application/json' -d '{}' http://192.168.1.27:8080/api/update`
  Check `live` first and don't update during a service without asking. Only a server started before the
  keeper existed (before Dec 8's restart) needs the manual restart below.
- **Whenever you ask the user to restart Camera Control, give them the exact steps to paste**
  (they asked for this, Dec 4). It runs in a Terminal window on the production Mac:

  ```sh
  # In the Terminal window running Camera Control, press Control-C, then:
  cd ~/Documents/camera-control/web && HOST=0.0.0.0 npm start
  ```

  If it was set up to start at login instead (launch agent), restart it with:
  `launchctl kickstart -k gui/$(id -u)/com.gpproduction.camera-control`
  If it runs from the **menu-bar app** (Dec 5): menu-bar camera icon → **Restart Camera Control**
  (or **Update**, which pulls and restarts). The app is JXA (`mac/menubar.js`) compiled on the Mac
  into a stay-open applet by `mac/build-menubar.sh` (run by `mac/Install Camera Control Server.app`)
  at `~/Applications/Camera Control Server.app`. Not a bash launcher that execs osascript: on macOS
  26 a status item doesn't show from an exec trampoline (Apple FB21015611; seen Dec 5). Its log:
  `web/camera-control.log`.
