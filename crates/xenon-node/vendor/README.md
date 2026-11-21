# Vendored scrcpy server

`scrcpy-server-2.7.jar` is the device-side server of [scrcpy](https://github.com/Genymobile/scrcpy)
v2.7, unmodified, licensed under the Apache License 2.0 (copyright Genymobile and Romain Vimont).
The Node embeds it and pushes it to Android devices to capture the screen and inject input.

- Source: https://github.com/Genymobile/scrcpy/releases/download/v2.7/scrcpy-server-v2.7
- SHA-256: a23c5659f36c260f105c022d27bcb3eafffa26070e7baa9eda66d01377a1adba

Pinned to 2.7 because 3.x aborts on some devices (seen on a Galaxy S9+); the legacy plugin
documents the same finding. The Node speaks the 2.7 socket protocol (`src/scrcpy.rs`); bumping the
version means re-checking that protocol.
