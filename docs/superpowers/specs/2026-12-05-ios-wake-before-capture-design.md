# Wake a sleeping iPhone before capturing its screen

## Why

An iPhone whose screen is off lets a capture start and then sends no frame, so opening its screen
fails after 20 s (measured 2026-12-05). A dimmed always-on display (`inactiveOn`) counts as off.

## What

Before a capture of a real iPhone starts, the Node reads the display's `backlightState`
(CoreDevice `getdisplayinfo`). Only when it is off (`off`, or begins with `inactive`) it presses
Home twice through the CoreDevice HID service, then starts the capture. Any other state, and any
failure to ask, leaves the phone alone and the capture starts as before. `XENON_IOS_WAKE=0` turns
it off. Needs Developer Mode.

Reaching the phone is tried three times: for some seconds after a capture closes it leaves
usbmuxd for a moment, twice. The whole attempt has 4 s.

## Approaches

1. **Home press through CoreDevice (chosen).** No app and no signing profile; measured to work.
2. WebDriverAgent `/wda/unlock`: needs it built and running first, on a 7-day profile.
3. The Node's input runner: same, and not configured on every Node.

One press only lights the lock screen, which dims again within seconds and takes the picture with
it. Two kept the phone awake.

## Accepted limits

- Anyone who may view an iPhone wakes it, and unlocks one with no passcode. A passcode phone shows
  its passcode screen at most.
- Every capture that starts can wake, also one that joins a lease already running: if the screen
  went off during a session, a viewer (a view-only link too) or a mid-lease recording presses Home
  on the leased phone, which may leave the app under test (in the one
  measured wake it did not: the phone came back to the app in front).
- Waking happens only as a capture starts, not when the screen dims later. Set Auto-Lock to Never
  on lab phones.
- A phone in a call held to the ear has its screen off and would get the presses; not tested.
- Measured on one iPhone (iOS 27.2.1, no passcode).

## Measured with the Node (2026-12-05)

Locked with its display dimmed (`inactiveOn`) and Settings in front: woken about 2 s after a
viewer opened, the stream ran 80 s (longest gap 61 ms), the screen stayed `activeOn` and showed
Settings. No display media stream was needed for the presses.
