# Wake a sleeping iPhone before capturing its screen

## Why

An iPhone whose screen is off lets a capture start and then sends no frame, so opening its screen
fails after 20 s (measured 2026-12-05). A dimmed always-on display (`inactiveOn`) counts as off.

## What

When a lease on a real iPhone is granted, before the capture held for the lease opens
(`ios_hold.rs`) and after any previous capture's re-enumeration, the Node reads the display's
`backlightState` (CoreDevice `getdisplayinfo`). Only when it is off (`off`, or begins with
`inactive`) it presses Home twice through the CoreDevice HID service. Any other state, and any
failure to ask, leaves the phone alone and the capture starts as before. `XENON_IOS_WAKE=0` turns
it off. Needs Developer Mode.

Only the lease's grant-time capture wakes (decided 2026-12-05). Viewers' streams and recordings
press nothing: one Node stream serves everyone watching, view-only share links included, and a
view-only viewer never causes input (ADR-0015).

Reaching the phone, tried again only when connecting fails, and getting ready to press have 4 s;
after the first press both are made.

## Approaches

1. **Home press through CoreDevice (chosen).** No app and no signing profile; measured to work.
2. WebDriverAgent `/wda/unlock`: needs it built and running first, on a 7-day profile.
3. The Node's input runner: same, and not configured on every Node.

One press only lights the lock screen, which dims again within seconds and takes the picture with
it. Two kept the phone awake.

## Accepted limits

- A phone with no passcode is unlocked by whoever is granted it. A passcode phone shows its
  passcode screen at most.
- A screen that goes off during a lease stays off, also for the lease's holder: the Node cannot
  tell the holder's stream from a view-only one without a Hub and protocol change. Set Auto-Lock
  to Never on lab phones.
- No lease, no wake: watching a free, sleeping iPhone still fails with the "locked or off" error.
- With `XENON_IOS_HOLD_CAPTURE=0` nothing wakes.
- A phone in a call held to the ear has its screen off and would get the presses; not tested.
- Measured on one iPhone (iOS 27.2.1, no passcode).

## Measured with the Node (2026-12-05)

Measured on an earlier version of this change, where a viewer woke the phone. Locked with its
display dimmed (`inactiveOn`) and Settings in front: woken about 2 s after a viewer opened, the stream ran 80 s (longest gap 61 ms), the screen stayed `activeOn` and showed
Settings. No display media stream was needed for the presses.
