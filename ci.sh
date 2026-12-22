#!/bin/zsh
# Build and test the way CI would: swift build, swift test, then the app bundle.
set -e
cd "$(dirname "$0")"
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

swift build $SV
swift test $SV
./build.sh
