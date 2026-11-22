#!/usr/bin/env bash
# Build voip-player.jar (dex) with the Android SDK; needs javac 11+ and build-tools.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
bt="$(ls -d "$sdk"/build-tools/* | sort -V | tail -1)"
jar="$(ls -d "$sdk"/platforms/android-3[3-9]* | sort -V | tail -1)/android.jar"
rm -rf "$here/build" && mkdir -p "$here/build/classes"
javac --release 11 -cp "$jar" -d "$here/build/classes" "$here/src/VoipPlayer.java"
"$bt/d8" --min-api 30 --output "$here/build" "$here"/build/classes/*.class
(cd "$here/build" && zip -q voip-player.jar classes.dex)
echo "$here/build/voip-player.jar"
