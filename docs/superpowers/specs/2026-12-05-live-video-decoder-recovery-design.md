# Recover the live screen when the browser's video decoder fails

## Why

When WebCodecs' decoder reports an error it is closed for good. The dashboard only writes a console
warning, so the picture stays frozen (until the stream's size changes or someone reopens it), and
each later frame throws into the closed decoder.

## What

`decodeScreen` (`web/src/screenStream.ts`) treats a failed `configure`, `decode` or decoder error
once: it tells the screen ("The video could not be decoded"), stops decoding and closes the socket.
Remote control, the share-link page and Live devices already reopen a closed screen after a
back-off, and the Hub hands a joining viewer the cached configuration and keyframe, so the picture
returns without a Hub or protocol change. Remote control lifts a finger still down when told, before
the socket closes, or the phone would keep it down.

A `NotSupportedError` is not a passing failure: the screen says "This browser cannot decode this
video" and does not reopen the stream by itself. "Reconnect now" tries again; a Live devices tile
tries again when it is removed and added.

So that a picture that never decodes does not reopen every second, the share-link page and Live
devices reset their back-off only once a stream has stayed up (`STREAM_STABLE_MS`), as Remote
control does.

## Approaches

1. **Close and reopen (chosen).** One place decides; uses the reconnect each screen has.
2. Rebuild the decoder in place and wait for a keyframe: a still Android screen may send none.
3. A viewer message asking the Node for a keyframe: a Hub change, and it resets every viewer.

## Not covered

- A decoder that stops giving frames without an error.
- A bad frame the Hub still caches. Nothing asks for a fresh frame, and the Hub keeps a stream for
  10 s after its last viewer leaves, so until the next keyframe (a still screen may send none) a
  reopened screen is given the same frame again. A lone viewer gets a new stream once the back-off
  passes 10 s (its fifth try, about 30 s in); while others keep the stream open it retries until
  the screen changes. This is read from `StreamRelay.ts`, not tested.
