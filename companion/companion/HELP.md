## Camera Control (GrowPoint Production)

Buttons for the PTZ cameras run by **Camera Control** (the web app on the production Mac).
Companion only talks to Camera Control; Camera Control talks to the cameras and keeps its rules.

### Connection

- **Address**: the Mac running Camera Control (`127.0.0.1` if Companion runs on that Mac).
- **Port**: `8080`.
- **Access password or key**: the password from Camera Control → Setup → Access (or the access key).
  Leave it empty if Camera Control only allows its own Mac.

### Ready-made buttons (Presets)

- **People**: one per person saved by Stage Scan. Press to follow them. If they've moved, an open
  Operate page finds them by their clothes (with no Operate page open it goes to their shot and tracks).
  Lights dark green while that person is being followed.
- **Shots**: one per place shot. Press to go there. Lights blue for the last shot used.
- **Tracking**: Track / Stop tracking (red while tracking, shows who), Close / Medium / Full / Keep zoom, Tilt Lock.
- **Move**: hold an arrow to move, release to stop; Zoom +/−; Home; Focus.
- **Status**: camera tally (red Live, green Next) and the ATEM's Live / Next input names.
- **Looks**: colour Looks saved in Match Color.

The lists update by themselves when you add shots or Looks in Camera Control.

### Live

Camera Control asks before moving a camera that's on Live. From Companion there's no one to ask, so
the move is refused (see the log) unless the action has **Move even if Live** ticked, or the Live
warning is off for that camera.

### Variables

`atem_live`, `atem_next`, and per camera (`c1_…`, `c2_…`): `name`, `tracking`, `following`, `shot`,
`tally` (LIVE / NEXT), `size`.
