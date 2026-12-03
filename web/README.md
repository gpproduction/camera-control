# Camera Control (web app)

Runs on the production Mac. Open its page from any browser on the church network
(booth laptop, iPad, phone) to run the PTZ camera: live picture, the camera's own auto
tracking on/off, joystick and zoom, and saved shots with **Follow** (go to the shot, then
track whoever it frames). Switching stays in the ATEM app.

No npm packages: just Node.js.

## Install on the production Mac

1. Install Node.js LTS (20 or newer) from <https://nodejs.org>.
2. Get this repository onto the Mac (GitHub Desktop, or `git clone`), then in Terminal:

   ```sh
   cd camera-control/web
   npm start
   ```

3. Open <http://localhost:8080> on that Mac.
4. Click **Setup**, add the camera (address `192.168.1.190`, VISCA port `5678`) and the
   login for the camera's web page. The password goes in this Mac's Keychain, never in a
   file, and is never sent to the page.

### Use it from other devices (iPad, booth laptop)

By default only the production Mac can open the page (see `../SECURITY.md`). To allow other
devices on the church network, start it with:

```sh
HOST=0.0.0.0 npm start
```

The first time, it makes an access key and prints a link with it,
`http://<this Mac's address>:8080/#key=…`. Open that link once on each device; the browser
remembers the key. Anyone with the key can move the cameras, so share it only with operators.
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

## Using it

- **Track / Stop tracking** turns the camera's own auto tracking on or off. Set how it
  frames people (shot size, vertical composition, Tilt Lock) in the camera's web page under
  Dashboard → Control → Automation.
- **Shots:** aim the camera, type a name, **Save where it is**. Shots are stored in the
  camera's own presets (slot 10 and up), so recalls are exact.
- **Go** moves to a shot (tracking off). **Follow** turns tracking off, moves to the shot,
  waits for the camera to stop, then turns tracking on.
- Moving the joystick turns tracking off. If the page loses contact while the joystick is
  held, the camera stops on its own within 0.6 s. Stopping the server stops the camera.
- **Status → Check camera** shows which camera commands answer.

## Development

- `npm test` runs the server against a pretend camera (`test/fake-camera.js`).
- `server.js` routes; `lib/visca.js` VISCA over TCP (reconnects by itself);
  `lib/http.js` the camera's HTTP commands with Basic/Digest login; `public/` the page.
- See `../CLAUDE.md` for what we learned about the Move 4K and the plan.
