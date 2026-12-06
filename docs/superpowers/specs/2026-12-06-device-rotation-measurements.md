# Device rotation: measurements

Measured for `2026-12-06-device-rotation-design.md` (plan Task 1).

## Android: Galaxy S9+ (SM-G965F, Android 10 / API 29), 2026-12-06

Natural display: `wm size` prints `Physical size: 1440x2960` and `Override size: 1080x2220`
(the override is what apps get; the physical size gives the natural shape).

Rotating Chrome (follows rotation) with `settings put system accelerometer_rotation 0;
settings put system user_rotation <n>`:

| Read | After 0.5 s | After 1 s |
| --- | --- | --- |
| `dumpsys window` `mCurrentRotation` | already `ROTATION_90` | `ROTATION_90` |
| `dumpsys input` `SurfaceOrientation` | still `0` | `1` |
| `dumpsys window displays` `cur=WxH` | — | `cur=2220x1080` |

Back to 0: the same order, all settled within 1 s.

On the launcher (portrait only, `mCurrentAppOrientation=SCREEN_ORIENTATION_NOSENSOR`) with
`user_rotation 1`: `SurfaceOrientation: 0`, `mCurrentRotation=ROTATION_0`, `cur=1080x2220`. All
three reads report what is shown, not what was asked.

Restoring `accelerometer_rotation 1` and `user_rotation 0` returned the phone to sensor rotation.

**Chosen read:** `dumpsys window displays`, the first `cur=<w>x<h>`: width greater than height
is landscape. It is the shape actually shown, so it needs no rotation-index mapping and is right
on a natural-landscape tablet too. **Settle:** poll up to 2 s (every 200 ms) until the shape is
the one asked for; otherwise answer the last shape read. No `cur=` found: `unknown`.

Emulator (API 33): not measured yet; done in the final device runs (plan Task 9).

## iPhone

Pending (plan Task 1 Steps 2 and 3).
