# Security

Camera Control runs on the production Mac in a church's booth, on the same network as its
switcher and cameras. This page says what the app exposes, how changes are checked before they
ship, and how to tell us about a problem.

## Reporting a problem

Please don't open a public issue for a security problem. Use **Report a vulnerability** on this
repository's **Security** tab, which reaches the maintainers privately. Tell us what you found, how to
reproduce it, and which version you were running. We'll reply, fix it, and credit you in the
release notes if you'd like.

## What the app exposes

- **Nothing to the internet.** The app opens no ports a church's router would forward, and
  nothing it runs can be found by internet scanners such as Shodan unless the church itself has
  exposed the Mac.
- **One local control port.** `127.0.0.1:9911` lets the Claude connector (`camera-control-mcp`) drive
  the app. It accepts connections from this Mac only, and every request must carry a random key
  stored in `~/Library/Application Support/CameraControl/control-token`, readable only by the signed-in
  user.
- **Outbound only to your gear.** The app connects out to the ATEM switcher, the PTZ cameras
  (Canon HTTP, VISCA over IP) and NDI sources on the local network. It never accepts connections
  from them.
- **The web app (`web/`) stays on this Mac unless opened on purpose.** By default it listens on
  `127.0.0.1:8080` only. Started with `HOST=0.0.0.0` so an iPad or the booth laptop can use it,
  every request must carry an access key, made once and kept in `web/.access-key` (readable only
  by the signed-in user; git ignores it). Instead of the key, operators can sign in with an
  **access password** set in Setup (or `npm run password`). Only a salted scrypt hash of it is kept,
  in `web/.access-password`; signing in gives that browser a random token, and only the token's
  SHA-256 is kept (`web/.access-sessions`). Both files are readable only by the signed-in user and
  ignored by git. After 8 wrong passwords from one address in 5 minutes, sign-in is refused for a
  while. A new password signs out every other browser. Anyone with the key, the password or a
  signed-in browser can move the cameras, so share them only with operators, and keep the Mac on the production network, never forwarded from
  the internet. The page and API are plain HTTP on the local network.
- **OBS link is read-only.** Match Color connects to OBS's own WebSocket server (obs-websocket,
  `127.0.0.1:4455` by default) to list its sources and take stills (`GetSourceScreenshot`).
  `web/lib/obs.js` sends only GetVersion, GetInputList, GetSceneList and GetSourceScreenshot and
  refuses anything else, so it can't switch scenes or touch the stream. The OBS password is kept
  in the Keychain ("Camera Control (web)", account `obs`), never in `config.json` or the page.
- **Planning Center is read-only.** Stage Scan reads who is scheduled on the next plan from
  `api.planningcenteronline.com` (`web/lib/pco.js`): GET requests only, with a Personal Access
  Token kept in the Keychain (accounts `pco-app-id`, `pco-secret`), never in `config.json` or the
  page. This is the web app's one connection to the internet. Shots keep a person's photo
  address only if it's on `avatars.planningcenteronline.com`; browsers load those photos from there.
- **ATEM link is listen-only.** The web app connects to the switcher (UDP 9910) only to read
  tally; it sends the protocol's hello and acknowledgements, never a switcher command. A test
  checks this.
- **NDI tally helper** (`web/native/ndi-tally.c`): our own C source, built on the Mac with
  Apple's compiler; it loads the NDI runtime from NDI Tools, opens metadata-only receivers
  (no video) and only sets tally. Commands from the server are checked to be an address and
  two numbers.
- **Outside code the web app uses** (no npm packages): **ffmpeg**, if installed on the Mac,
  for live video (run with fixed arguments, no shell; the camera address is checked first).
  **MediaPipe pose** (Google, Apache 2.0) for Stage Scan: `web/lib/vendor.js` downloads pinned
  versions once from jsDelivr and Google, and serves a file only if its SHA-256 matches the
  one in the code. It runs in the operator's browser.
- **The camera password is only sent as a Digest answer**, never as Basic (plain text).
- **Camera admin login in the Keychain.** The web app keeps each camera's web login password in
  the login Keychain too ("Camera Control (web)"); `web/config.json` holds only the username.
- **Camera admin login (Swift app) in the Keychain.** The optional Canon admin login is kept in the macOS
  Keychain, never in the app's settings file. Canon's control protocol is plain HTTP, so keep the
  cameras on a production network or VLAN that guests can't join.

## How changes are checked

Every pull request into `main` must pass these checks before it can merge:

| Check | What it does |
| --- | --- |
| **Code** | Builds the app and runs the tests on macOS. |
| **Security** | Scans the PR's commits for passwords and keys (gitleaks); fails if anything new listens on the network outside the reviewed control server, or if that server stops binding to 127.0.0.1; fails if any outside Swift package is added. |
| **Security section** | The PR description's Security checklist is filled in, every line ticked or marked n/a with a reason. |

Some of this code is written with AI assistance. AI-written code gets the same checks and a
person reads the whole diff before it merges; the checklist says so.

Turn on GitHub's secret scanning (with push protection), Dependabot alerts and private
vulnerability reporting in this repository's settings, and add a ruleset on `main` that requires the
**Code**, **Security** and **Security section** checks.
