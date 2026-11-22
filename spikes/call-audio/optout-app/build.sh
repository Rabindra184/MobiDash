#!/usr/bin/env bash
# Build two APKs of the opt-out probe with the bare SDK (javac + d8 + aapt2 + apksigner):
#   dev.xenon.spike.optout        android:allowAudioPlaybackCapture="true"
#   dev.xenon.spike.optout.nocap  android:allowAudioPlaybackCapture="false"
# Separate packages, so separate uids, neither of them shell. Signed with the debug keystore.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
bt="$(ls -d "$sdk"/build-tools/* | sort -V | tail -1)"
jar="$sdk/platforms/android-36/android.jar"
b="$here/build"
rm -rf "$b" && mkdir -p "$b/classes" "$b/assets"
ffmpeg -loglevel error -y -i "$here/../web/stimulus.wav" -f s16le -ac 1 -ar 48000 "$b/assets/stimulus.pcm"
javac --release 11 -cp "$jar" -d "$b/classes" $(find "$here/src" -name '*.java')
"$bt/d8" --min-api 30 --lib "$jar" --output "$b" $(find "$b/classes" -name '*.class')
for v in "dev.xenon.spike.optout:true" "dev.xenon.spike.optout.nocap:false"; do
  pkg=${v%%:*} allow=${v##*:}
  sed -e "s/@PKG@/$pkg/" -e "s/@ALLOW@/$allow/" "$here/AndroidManifest.xml.in" > "$b/AndroidManifest-$pkg.xml"
  "$bt/aapt2" link -I "$jar" --manifest "$b/AndroidManifest-$pkg.xml" -A "$b/assets" \
    -o "$b/$pkg.unsigned.apk"
  (cd "$b" && zip -q "$pkg.unsigned.apk" classes.dex)
  "$bt/zipalign" -f -p 4 "$b/$pkg.unsigned.apk" "$b/$pkg.aligned.apk"
  "$bt/apksigner" sign --ks "$HOME/.android/debug.keystore" --ks-pass pass:android \
    --out "$b/$pkg.apk" "$b/$pkg.aligned.apk"
  echo "$b/$pkg.apk"
done
