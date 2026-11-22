# Vendored scrcpy server

`scrcpy-server-5.0.1.jar` is the device-side server of [scrcpy](https://github.com/Genymobile/scrcpy)
v5.0.1, unmodified, licensed under the Apache License 2.0 (copyright Genymobile and Romain Vimont).
The Node embeds it and pushes it to Android devices to capture the screen, inject input and, for
call-audio checks (ADR-0017), capture audio.

- Source: https://github.com/Genymobile/scrcpy/releases/download/v5.0.1/scrcpy-server-v5.0.1
- SHA-256: 764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536 (the release asset's
  published digest)

Why 5.0.1: scrcpy 3.2+ has the `voice-call*` audio sources that hear a call's downlink, and 5.0.1
is the version spike S4 measured. 2.7 offered only `output` and `mic`. The earlier pin to 2.7
("3.x aborts on some devices, seen on a Galaxy S9+") did not reproduce with 5.0.1: video and input
were checked on the Galaxy S9+ (Android 10) and the Pixel 9 Pro XL (Android 17), on 2026-11-22.

The Node speaks the 3.x+ socket protocol (`src/scrcpy.rs`): the video stream starts with the codec
id and a session packet carrying the frame size (sent again after a rotation), and the packet
flags are session = bit 63, config = bit 62, keyframe = bit 61. Bumping the version means
re-checking that protocol (`Streamer.java`, `DesktopConnection.java`, `ControlMessageReader.java`
in the server source) and the option names the Node passes.
