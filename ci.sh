#!/bin/zsh
# Build and test the way CI would: swift build, swift test, then the app bundle.
set -e
cd "$(dirname "$0")"
SV=(-Xswiftc -swift-version -Xswiftc 5)
# The macOS 27 SDK's SwiftUI implements @State as a compiler macro; plain SPM under the
# Command Line Tools doesn't pass the SDK's macro-plugin folder, so point at it ourselves.
for d in /Library/Developer/CommandLineTools/SDKs/MacOSX*.sdk/usr/lib/swift/host/plugins(N) \
         /Library/Developer/CommandLineTools/usr/lib/swift/host/plugins(N); do
  if ls $d/libSwiftUIMacros* >/dev/null 2>&1; then SV+=(-Xswiftc -plugin-path -Xswiftc $d); break; fi
done

echo "— SDKs: $(ls /Library/Developer/CommandLineTools/SDKs/ 2>/dev/null | tr '\n' ' ')"
echo "— toolchain plugins: $(ls /Library/Developer/CommandLineTools/usr/lib/swift/host/plugins 2>/dev/null | tr '\n' ' ')"
for sdk in /Library/Developer/CommandLineTools/SDKs/MacOSX*.sdk(N); do
  echo "— $sdk plugins: $(ls $sdk/usr/lib/swift/host/plugins 2>/dev/null | tr '\n' ' ')"
done
echo "— swift flags: $SV"
swift build $SV
swift test $SV
./build.sh
