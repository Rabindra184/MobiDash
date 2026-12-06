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

## iPhone: iPhone 14 Plus (iPhone14,8, iOS 27.2.1), 2026-12-06

Input runner started as the Node starts it (`xcodebuild test-without-building` with the input
runner's xctestrun, device port 8200, `iproxy`). The iPhone 17 Pro Max was not attached.

Routes: `GET /orientation` answers without a session and `GET`/`POST
/session/<id>/orientation` with one (the runner's session, as the Node's `session_call` opens).
Values `PORTRAIT`, `LANDSCAPE`.

| In front | `POST LANDSCAPE` answers | `GET` after | `window/size` after |
| --- | --- | --- | --- |
| Home screen | `value: null` | `LANDSCAPE` | 926×428 (this Plus model's home screen turns) |
| Settings (portrait only) | error `unknown error`, message `Unable To Rotate Device` | `PORTRAIT` | 428×926 |
| Safari | `value: null` | `LANDSCAPE` | 926×428 |

So an app that does not follow is an error reply with message `Unable To Rotate Device`; the
read-back (`GET`) then says what is shown.

**Persistence:** Safari set to landscape, then xcodebuild and iproxy stopped. A runner started
again found `LANDSCAPE`, Safari still 926×428. Home kept the home screen landscape; Notes then
opened portrait. Setting `PORTRAIT` through the runner put the home screen back. The phone lay
flat on a desk throughout (no sensor input). Appium's WebDriverAgent sets orientation through
the same XCUIDevice call, so an Appium rotation is expected to persist the same way; not run
separately.

**Consequences:** plan Task 5 is built (every iPhone cleanup puts the phone back to portrait),
and ADR-0013's "Home leaves the phone in portrait" is wrong for this model.
