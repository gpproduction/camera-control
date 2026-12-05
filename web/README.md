# Camera Control (web app)

Runs on the production Mac. Open its page from any browser on the church network
(booth laptop, iPad, phone) to run the PTZ camera: live picture, the camera's own auto
tracking on/off, joystick and zoom, and saved shots with **Follow** (go to the shot, then
track whoever it frames). Switching stays in the ATEM app.

No npm packages: just Node.js.

## Install on the production Mac

1. Install Node.js LTS (22 or newer) from <https://nodejs.org>.
2. Get this repository onto the Mac (GitHub Desktop, or `git clone`), then in Terminal:

   ```sh
   cd camera-control/web
   npm start
   ```

3. Open <http://localhost:8080> on that Mac.
4. Open **Setup → Cameras**, add the camera (address `192.168.1.190`, VISCA port `5678`) and the
   login for the camera's web page. The password goes in this Mac's Keychain, never in a
   file, and is never sent to the page.

### Use it from other devices (iPad, booth laptop)

By default only the production Mac can open the page (see `../SECURITY.md`). To allow other
devices on the church network, start it with:

```sh
HOST=0.0.0.0 npm start
```

The first time, it makes an access key and prints a link with it,
`http://<this Mac's address>:8080/#key=…`. Open that link once, then set an **access
password** in **Setup → Access**. After that, other devices just open `http://<this Mac's address>:8080`
and sign in with the password; each browser stays signed in. Setting a new password signs
out every other browser; **Setup → Access → Sign out of this browser** signs out one. If nobody can get
in, run `npm run password` in Terminal on the production Mac. The key link keeps working.
Anyone with the key or the password can move the cameras, so share them only with operators.
To change the key, delete `web/.access-key` and restart.

### Start it automatically at login (optional)

```sh
sed "s#__WEB_DIR__#$PWD#; s#__NODE__#$(command -v node)#; s#__HOST__#127.0.0.1#" macos/com.gpproduction.camera-control.plist \
  > ~/Library/LaunchAgents/com.gpproduction.camera-control.plist
launchctl load ~/Library/LaunchAgents/com.gpproduction.camera-control.plist
```

Change `127.0.0.1` to `0.0.0.0` in that command to allow other devices. The access-key
link is in the log, `/tmp/camera-control.log`. To stop it:
`launchctl unload ~/Library/LaunchAgents/com.gpproduction.camera-control.plist`.

### Live video (recommended)

Install ffmpeg on the production Mac so the page shows smooth live video instead of still
pictures: install Homebrew from <https://brew.sh>, then `brew install ffmpeg`, then restart
Camera Control. It reads the camera's RTSP stream (`rtsp://<camera>:554/1`, no login).

### Secure address (https)

Camera Control also serves **https://<this Mac's address>:8443** with a certificate it makes for
itself on first start (in `web/certs/`). That removes Chrome's "Not Secure" label, including in the
installed Chrome app. Each computer, iPad or phone trusts the certificate **once**: Setup → Access →
Download Camera Control's certificate, and follow the steps there. The plain http address keeps
working. Use another port with `HTTPS_PORT=…`, or turn https off with `CAMERA_CONTROL_NO_HTTPS=1`.

## Using it

- **Track / Stop tracking** turns the camera's own auto tracking on or off.
  **Close / Medium / Full** sets how tight it frames. (Other framing settings are in the
  camera's web page under Dashboard → Control → Automation.)
- **Shots:** aim the camera, type a name, **Save where it is**. Shots are stored in the
  camera's own presets (slot 10 and up), so recalls are exact.
- **Go** moves to a shot (tracking off). **Follow** turns tracking off, moves to the shot,
  waits for the camera to stop, then turns tracking on.
- **Tracking light:** while the camera's own tracking is on, a green light flashes on the
  picture, in the top bar and on the Track button. The app reads the camera every 3 s, so it's
  right even when tracking was turned on with the IR remote or the camera's own page.
- **Move:** drag anywhere in the circle (farther from the middle is faster; let go to stop),
  push the zoom rocker up or down, or use the arrow keys and + / −. The speed dial
  (🐢 to 🐇, 0.25× to 2×) slows everything for fine framing; it's saved for every browser.
- **Planning Center**: connect once in **Setup → Planning Center** with a Personal Access Token
  (api.planningcenteronline.com/oauth/applications → Personal Access Tokens; kept in the
  Keychain). After a scan, the next plan's people in the chosen positions (Vocals by default)
  appear as photos: tap a person the camera found, then their photo, and it moves on to the
  next. **Save shots and names** gives each shot the person's name and photo. On the main page
  their photos sit at the top of Shots: **tap a photo to send the camera there**, or Follow.
- **Resize:** drag the bar between the picture and the controls up or down (double-click it to
  reset). Each browser remembers its own size.
- **Shots panel:** people (from Stage Scan) are tiles with their Planning Center photo or a
  silhouette: tap to go there, **Follow** under it; a blinking green light marks who's being
  followed. Places are picture tiles (the camera's view there, taken when saved or first
  visited): tap to go. Hover a tile for its × to delete it.
- **Track** is one button: Track / Stop tracking. **Close** is framed by Camera Control
  (shoulders up, proper headroom), since the camera's own Close leaves a lot of headroom;
  Medium and Full are the camera's own; Keep zoom tracks at the current zoom. Follow and Close
  lock tilt only if the camera let the headroom grow.
- **Follow someone who moved:** shots from Stage Scan remember what each person looks like (the
  colours of their top and hair, from the scan's close-up). **Follow** first looks at their
  spot; if they aren't there, it looks over the stage view, finds the person who looks most
  like them, frames them like their shot and follows. If two people look alike, or no one
  looks clearly like them, it shows the stage with a box on each person: tap the right one.
  Searching takes a few seconds of the camera going wide, so do it on Preview, not Live.
  Same clothes as at the scan is the assumption: scan on Sunday morning.
- **Two people** (in the Stage Scan window): pick two people's shots and name it. The camera frames both; **Follow**
  turns on the camera's AutoFraming, which keeps everyone it sees in frame.
- **Pages:** the bar at the top (as in Churchfront) has **Operate** (picture, shots, joystick,
  tracking), **Stage Scan**, **Match Color** and **Setup**. Setup has a sidebar: Cameras, ATEM
  switcher, Planning Center, OBS, Access and Status (Check camera, Test tally, the log).
- **Stage Scan** (tab at the top) is laid out like Churchfront's: 1 Camera, 2 Scan, 3 Name people and save. Press **Calibrate camera** once (about a minute, stage lit, camera not on
  Live). Then before a service, with everyone in place, **Scan stage**: the camera goes wide
  (to a shot named "Stage" or "Wide" if you saved one), finds everyone, and you type names.
  **Save shots and names** makes a shot per person (replacing the last scan's shots; shots you
  made yourself are kept). **Try the shot** sends the camera there to check it. The first scan downloads the
  person-detection model (~19 MB) onto the production Mac.
- **Match Color** (tab at the top) makes the PTZ look like the Canon cameras. It
  takes stills from OBS (which already has the ATEM's feed), so connect it once in
  **Setup → OBS** (in OBS: Tools → WebSocket Server Settings → Enable; the password is in
  "Show Connect Info"; it's kept in the Keychain) and pick the source with the ATEM feed. Put a
  gray card or white paper where both cameras see it, **Grab picture**, drag a box on the card
  in the Canon's picture and in the PTZ's, and press **Match**: it sets the PTZ to Kelvin white
  balance and adjusts Kelvin, red/blue fine tuning and brightness, checking a new still after
  each change (about a minute). The ATEM multiview shows every camera at once; with only the
  program feed, grab the Canon, tick **Hold the Canon numbers**, then put the PTZ on program.
  Sliders adjust each setting by hand; **Looks** saves the settings to put back later.
- **Tally and Live:** in **Setup → Cameras** and **Setup → ATEM switcher**, enter the ATEM's address and each camera's ATEM input.
  The camera's tally light then shows red when that input is on program and green on
  preview (sent over NDI: needs NDI Tools on the production Mac; the helper in `native/` is
  built the first time with Apple's compiler). Without NDI Tools, the camera's Standby light
  goes green while it's on program instead. **Setup → Status → Test tally** tries it.
  The picture shows LIVE/PREVIEW, and the app asks before moving a camera that's on Live (untick **Ask before moving the
  camera while it's Live**, under the joystick, to turn that off; it's saved per camera). It only listens to
  the ATEM; switching stays in your ATEM app.
- Moving the joystick turns tracking off. If the page loses contact while the joystick is
  held, the camera stops on its own within 0.6 s. Stopping the server stops the camera.
- **Setup → Status → Check camera** shows which camera commands answer.

## Camera Control Server (menu-bar app)

The Camera Control Server menu-bar app runs Camera Control without a Terminal window. To install
it, open `mac/Install Camera Control Server` (right-click → Open the first time if macOS asks): it
builds the app on this Mac into `~/Applications/Camera Control Server.app` and opens it. Then tick
**Start at login** in its menu.
A camera icon with a dot sits in the menu bar: green all answering, amber a camera or the ATEM
not answering, red not running. Its menu: Open Camera Control, Copy address for iPads and
phones, Restart, Stop/Start, Update (git pull + restart), View log, Start at login, Quit.
It restarts Camera Control by itself if it stops. If Camera Control is already running in
Terminal it offers **Take over from Terminal**. Output goes to `web/camera-control.log`.

## Following the service (Backstage), this week's people, Soundcheck page

- **Setup → Backstage**: the address of GrowPoint Backstage (Find it, or e.g. `http://192.168.1.100:8080`).
  The top bar then shows **UP NEXT: item – leader**, and that person's shot gets an UP NEXT tag
  (the item on now: ON NOW).
- **This week's people**: only people on this week's Planning Center plan (on-stage positions, set
  in Setup → Planning Center, plus anyone leading an item) show on the Operate page. People with
  no shot yet are flagged; tap one to give them a spot (e.g. Podium) until they're scanned.
- **Soundcheck page** (`/phone.html`, also linked from Stage Scan): on a phone, scan the stage and
  tap each person to save their shot before the operators arrive.
- **OBS chapters**: a chapter at each new service item while OBS records (OBS 30.2+, Hybrid MP4).

## Camera controls on Operate

Beside the picture: Track (the camera's own tracking), shot size and framing (Left / Center / Right),
the joystick with **nudge** arrows (one small step, the same size on screen zoomed in or out) and the
zoom rocker with a zoom nudge, **Focus** (Auto / Manual, Near and Far, Once), **Brightness** (the
camera's exposure compensation, −7…+7, and backlight), Move speed, **Go speed** (Fast, or Smooth for
going to a shot while it's on Program), Tilt Lock and the Live warning. Under it, the item on now from
Backstage with the time left. The sidebar button at the top left shows the service flow (this browser).

## Switcher tab and operator mode

- **Switcher**: program, preview, cut, auto, fade to black, T-bar, transition style and rate, keys,
  downstream keys, macros and aux outputs. Space = CUT, Enter = AUTO, 1–9 = preview (Shift = program).
  Turn it off in Setup → ATEM.
- **Operator mode** (Setup → Operator mode): turned on per browser (e.g. the operator's iPad). That
  browser can't change Setup and shows only what you allow (tabs, saving and deleting shots, and each of
  the extra camera controls: nudge, go speed, manual focus, brightness, framing); other browsers keep everything. It's
  turned off there with the access password (set one first in Setup → Access), or from Setup in
  another browser.

## Bitfocus Companion

`../companion/` is a Companion module (Companion 4.0 or newer). Build it with
`cd companion && npm install && npm run package`, which makes `gpproduction-cameracontrol-1.0.0.tgz`.
In Companion: **Modules → Import module package**, pick the .tgz, then **Connections → Add**
"Camera Control" with the Mac's address, port 8080 and the access password. Ready-made buttons are
under the connection's **Presets**: People (Follow), Shots (Go), Tracking, Move, Status, Looks.
Follow-someone-who-moved and Close need an Operate page open somewhere (it does the person finding);
without one, Follow goes to the saved shot and tracks, and Close uses the camera's own close-up.

## Development

- `npm test` runs the server against a pretend camera (`test/fake-camera.js`).
- `server.js` routes; `lib/visca.js` VISCA over TCP (reconnects by itself);
  `lib/http.js` the camera's HTTP commands with Basic/Digest login; `public/` the page.
- See `../CLAUDE.md` for what we learned about the Move 4K and the plan.
