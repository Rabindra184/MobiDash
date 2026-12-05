# iPhone capture helper: exit when its stream is over, and end a stalled stream

## Why

On 2026-12-05 the single-Mac deployment had eight `xenon-ios-capture` helpers running, the
oldest for over an hour, each with its connection to the Node already closed. The helper learnt
that its stream was over only by failing to write a frame. A capture that delivers no frames
(macOS stops one without disconnecting the phone, ADR-0006) never writes, so its helper never
exited. A viewer of such a stream kept a frozen picture, since nothing ended it.

## Goals

- A helper exits when the Node closes its connection, whether or not it has frames to write.
- The Node stops the helper it launched itself, including one that never connected.
- An iPhone stream whose frames stop is ended, and its viewers are told why.

## Not goals

- Clearing the "phone delivers no picture" state without a replug. Not understood yet; this
  change only makes it visible (the stall warning and the helper's interruption log lines).
- Stall detection for Android (scrcpy sends nothing while the screen is still) or for the
  capture held for a lease (`ios_hold.rs`).

## Approaches

1. **Watchdog in the helper** that exits after N seconds without a frame. Dropped: the helper
   cannot tell a stopped capture from one it should keep, and the Node already decides when a
   stream ends.
2. **Node only**: kill the helper by its launch token. Leaves helpers behind when the Node itself
   is killed.
3. **Chosen: both ends, each doing what it can see.** The helper watches its socket for the Node's
   end closing. The Node stops the helper by token when a capture is dropped or fails to start,
   and ends an iPhone stream after 20 s without a frame.

## Design

- `main.swift`: a read source on the socket; the Node never sends, so readable means closed.
  Capture interruptions and the first encoder failure are logged, not acted on.
- `ios.rs`: `HelperStop` runs `pkill -TERM -f` for the launch's own token on drop.
- `stream.rs`: `StallClock`, iPhone only, 20 s (as long as a start waits for the first frame). The
  Node closes the media channel with code 4001.
- `StreamRelay.ts`: a 4001 close tells viewers "the device stopped sending its picture". An older
  Hub treats it as any close. Documented in `docs/spec/node-protocol.md`.

## Measured

A steady iPhone screen sent about 60 frames a second for two minutes with no gap. A locked phone
with its display off was not measured.
