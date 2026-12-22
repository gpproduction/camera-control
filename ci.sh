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
# The Command Line Tools don't ship XCTest (it comes with Xcode), so on a Mac without Xcode
# the tests can't run here — they run on Linux where this branch was written. Say so and move on.
if ! swift test $SV 2>&1 | tee .swift-test.log; then
  if grep -q "unable to resolve module dependency: 'XCTest'" .swift-test.log; then
    echo "swift test skipped: the Command Line Tools don't include XCTest (needs Xcode)."
  else
    exit 1
  fi
fi
./build.sh
