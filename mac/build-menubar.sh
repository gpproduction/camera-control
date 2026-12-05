#!/bin/bash
# Builds the Camera Control Server menu-bar app from menubar.js into
# ~/Applications/Camera Control Server.app: a stay-open JavaScript applet (osacompile), menu bar
# only (LSUIElement), signed for this Mac only. The "Install Camera Control Server" app runs this;
# the menu-bar app's Update runs it again when it changes.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$HOME/Applications/Camera Control Server.app"
PB=/usr/libexec/PlistBuddy
mkdir -p "$HOME/Applications"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
# The camera-control folder's path goes at the top, so the app knows where Camera Control is.
ESC="$(printf '%s' "$REPO" | sed 's/\\/\\\\/g; s/"/\\"/g')"
{ printf 'const REPO_HINT = "%s";\n' "$ESC"; cat "$REPO/mac/menubar.js"; } > "$TMP/menubar.js"
rm -rf "$OUT"
/usr/bin/osacompile -l JavaScript -s -o "$OUT" "$TMP/menubar.js"
INFO="$OUT/Contents/Info.plist"
set_key() { "$PB" -c "Set :$1 $3" "$INFO" 2>/dev/null || "$PB" -c "Add :$1 $2 $3" "$INFO"; }
set_key LSUIElement bool true
set_key CFBundleIdentifier string com.gpproduction.camera-control-menubar
set_key CFBundleName string "Camera Control Server"
/usr/bin/codesign --force --deep --sign - "$OUT" >/dev/null 2>&1 || true
echo "Built $OUT"
