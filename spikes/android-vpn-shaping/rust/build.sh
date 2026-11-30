#!/bin/bash
# build.sh: libsmolterm.so for arm64-v8a into app/src/main/jniLibs (gitignored).
# Needs cargo-ndk, the aarch64-linux-android target and NDK 27.1.
set -euo pipefail
cd "$(dirname "$0")"
export ANDROID_NDK_HOME=${ANDROID_NDK_HOME:-$HOME/Library/Android/sdk/ndk/27.1.12297006}
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$PWD/target} CARGO_INCREMENTAL=0
cargo fmt --check
cargo ndk -t arm64-v8a clippy --release -- -D warnings
cargo ndk -t arm64-v8a -o ../app/src/main/jniLibs build --release
ls -l ../app/src/main/jniLibs/arm64-v8a/libsmolterm.so
