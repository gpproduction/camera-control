#!/bin/zsh
# Builds "Camera Control.app" (release) next to this script.
set -e
cd "$(dirname "$0")"
MODE=${1:-release}
# Swift 5 language mode by flag: this Mac's Command Line Tools can't link a manifest that pins it.
SV=(-Xswiftc -swift-version -Xswiftc 5)
# The macOS 27 SDK turns SwiftUI's @State into a compiler macro whose plugin the Command
# Line Tools don't ship, so no SwiftUI package builds against it. The macOS 26 SDKs are
# still installed — build against the newest of those.
for v in 26.5 26; do
  if [ -d /Library/Developer/CommandLineTools/SDKs/MacOSX$v.sdk ]; then
    export SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX$v.sdk; break
  fi
done
echo "building with SDK: ${SDKROOT:-the default}"
swift build -c $MODE $SV
BIN="$(swift build -c $MODE $SV --show-bin-path)/CameraControl"
APP="Camera Control.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/CameraControl"
cp "$(dirname "$BIN")/camera-control-mcp" "$APP/Contents/MacOS/camera-control-mcp"
cp Resources/Figtree-VariableFont_wght.ttf "$APP/Contents/Resources/"
[ -f Resources/AppIcon.icns ] && cp Resources/AppIcon.icns "$APP/Contents/Resources/"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Camera Control</string>
  <key>CFBundleDisplayName</key><string>Camera Control</string>
  <key>CFBundleIdentifier</key><string>com.gpproduction.cameracontrol</string>
  <key>CFBundleExecutable</key><string>CameraControl</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.3</string>
  <key>CFBundleVersion</key><string>4</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSLocalNetworkUsageDescription</key><string>Camera Control controls your ATEM switcher and PTZ cameras and shows NDI video from your network.</string>
  <key>NSBonjourServices</key><array><string>_ndi._tcp</string><string>_blackmagic._tcp</string><string>_http._tcp</string></array>
</dict>
</plist>
PLIST
codesign --force --deep --sign - "$APP"
# Tell Finder and the Dock the bundle changed, so they drop the icon they remembered.
touch "$APP"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP" 2>/dev/null || true
echo "Built $(pwd)/$APP"
