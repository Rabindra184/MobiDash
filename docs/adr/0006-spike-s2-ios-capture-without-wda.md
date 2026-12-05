# ADR-0006: Spike S2 result — iOS screen capture through CoreMediaIO, without WDA

Status: proposed, 2026-11-21. Capture works and coexists with an XCTest session; multi-device,
replug and background-service checks are still open (see "Not tested").

## Question

Can a USB-connected iPhone's screen be captured at the phase 0 bar (30 FPS) with no
WebDriverAgent involvement?

## Method

`spikes/ios-capture` (Swift, about 350 lines). It sets
`kCMIOHardwarePropertyAllowScreenCaptureDevices`, finds the iPhone as an external muxed
`AVCaptureDevice` (the route QuickTime uses), reads frames through `AVCaptureVideoDataOutput`,
and encodes H.264 with VideoToolbox to Annex B on stdout. Device: iPhone 17 Pro Max, iOS 27.2,
USB. Host: this Mac, macOS 26, Xcode 26.6. No WDA or XCTest process was running on the phone.

## Measurements

|                                                  | Result                                                             |
| ------------------------------------------------ | ------------------------------------------------------------------ |
| Captured size                                    | 1320×2868 (native), H.264 Main                                     |
| FPS once running                                 | 50–61 with the screen changing; about 41 on the first, quieter run |
| Frame interval p50 / p95                         | 16.6 / 46 ms                                                       |
| Time from session start to first frame           | about 1 s on one run, about 4.5 s on two runs                      |
| Encode time at native size, p50 / p95            | 37 / 51 ms                                                         |
| Capture timestamp to delivery on host, p50 / p95 | 46 / 81 ms                                                         |
| CPU of the helper, capture plus encode           | 13–16 % of one core                                                |
| Dropped frames, runtime errors                   | 0, 0                                                               |
| Bitrate                                          | 2.4–5 Mbps average, peaks near 16 Mbps                             |

Three runs of 9 to 15 seconds. Whole-run averages (33–38 FPS) are lower than the running rate
because they include the start-up seconds with no frames. Device-to-glass latency was not
measured; the two lag figures are host-side only.

## Findings

- **It works with no WDA.** Frame rate once running exceeds the 30 FPS bar.
- **USB is required.** The same phone paired over Wi-Fi did not appear as a capture device.
- **macOS camera permission decides deployment.** Run as a bare command-line tool under another
  app, the helper got no prompt and was refused. Wrapped in an app bundle with
  `NSCameraUsageDescription`, ad-hoc signed and started through LaunchServices (`open`), it got
  its own permission entry and worked. The Node must ship the capture helper as a signed app
  bundle and start it that way, and an operator must approve the camera prompt once per host.
- **The capture device id is not the UDID.** The device reported
  `CEDD27BC-D32F-4DDE-A42E-19827B26F0E9`, while the UDID is `00008150-…`. With several iPhones
  attached the Node needs a way to map one to the other; not solved here.
- **Start-up is slow and variable** (1 to 4.5 s). Sessions should be kept warm per device rather
  than started per viewer.
- **Encoding at native size costs about 37 ms.** Downscaling before encode (as Android does at
  1280 px) should cut both latency and CPU; not tried.

## Coexistence with an XCTest session

WebDriverAgent 11.4.1 was started on the same phone with `xcodebuild test`, and a WDA session
ran drags, screenshots and page-source calls while capture was running.

|                                    | WDA alone                | WDA during capture       |
| ---------------------------------- | ------------------------ | ------------------------ |
| Drag (0.1 s gesture), median / max | 1203 / 1269 ms (7 calls) | 1085 / 1888 ms (5 calls) |
| Screenshot, median                 | 685 ms (2 calls)         | 763 ms (2 calls)         |
| WDA errors                         | 0                        | 0                        |

|                                            | Capture during WDA activity                          |
| ------------------------------------------ | ---------------------------------------------------- |
| FPS, run 1 (24 s, drags and screenshots)   | 50–60 in most seconds; three seconds dipped to 24–35 |
| FPS, run 2 (26 s, WDA busy on page source) | 55–61 every second after start-up                    |
| Dropped frames, runtime errors             | 0, 0                                                 |

- Capture and the XCTest session ran together without either failing.
- Samples are small (2 to 7 calls each); this shows no obvious interference, not the absence of
  a small one.
- Page-source timing is unusable as a comparison: on the home screen one call took 7.7 s during
  capture, and a later call timed out after 30 s with capture **off**, with WDA logging
  accessibility errors. That is a WDA problem on this screen, independent of capture.

### Why WDA did not start at first

Launching the runner app directly (`devicectl device process launch`, which is also what
Appium's `usePreinstalledWDA` does) crashes on this phone (iOS 27.2) with "Failed to initiate
daemon session … com.apple.testmanagerd … No such process". The developer disk image was
mounted and `testmanagerd` was running. Starting it through `xcodebuild test`, which opens the
test session from the host, works. Not checked: whether this is specific to iOS 27, or to
Xcode 26.6 whose newest SDK is iOS 26.5. The Node cannot rely on launching a preinstalled runner
by bundle id; it needs a host-initiated XCTest session (xcodebuild, or go-ios `runwda` if it
supports this iOS version — not tried).

## Not tested

- Several iPhones on one Mac at once.
- Recovery after unplugging and replugging USB.
- Running from a background service (launchd) with no logged-in GUI session.
- Older iOS versions and Lightning devices.

## Decision (provisional)

CoreMediaIO capture in a Swift helper is the iOS streaming path for the Rust Node, replacing
WDA's MJPEG server. Confirm once multi-device capture and replug recovery are measured.

## Implementation (2026-11-21)

The capture path is now part of the Node: `native/ios-capture` builds `XenonCapture.app`, which the
Rust Node launches per stream through `open` and reads over a localhost socket (`crates/xenon-node/
src/ios.rs`). Verified in the dashboard on the iPhone 17 Pro Max: 588×1280 (downscaled in the
capture output before encoding), up to 60 fps.

Findings from building it:

- **Polling `xcrun devicectl list devices` breaks capture.** With the Node polling it every 3 s,
  macOS dropped the iPhone's screen-capture device about 10 s into each capture. iOS discovery uses
  usbmuxd instead: `idevice_id -l` every 3 s, which leaves capture undisturbed (57 fps measured while
  polling).
- **`ideviceinfo` blocks while a capture runs.** Device details are read once, when a device first
  appears, and cached.
- **The capture device is briefly unavailable right after another process enumerates it.** The
  helper therefore picks the device itself (by name, or the only one) instead of the Node listing
  devices in a separate process first.
- **Camera permission follows the code signature.** Rebuilding the ad-hoc signed helper made macOS
  ask again; someone at the Mac must click Allow. A real deployment needs a stably signed helper
  (done in ADR-0022: an Apple Development certificate is enough).
- Starting a stream takes several seconds on iOS; the Hub's stream start timeout is 45 s.
- Device ↔ capture-device mapping is by device name, so iPhones on one Mac need unique names.

## Capture re-enumerates the iPhone on usbmuxd (2026-12-04)

Found by a real-iPhone acceptance run (iPhone18,2, iOS 27.2.1): opening the capture device switches
the phone's USB configuration, so macOS drops it and lists it again under a new usbmuxd device id.
usbmuxd's own log over five recorded sessions shows one id change about a second before the
capture's first frame (`USBDeviceOpen ... kIOReturnExclusiveAccess`), and after the helper exits
two more, the first 0.3 to 4.5 s and the second 5 to 9.5 s after the Node dropped the capture. Each
change cuts every connection to the old id and refuses new ones ("no such device"): WebDriverAgent's
xcodebuild, sysmontap, `installation_proxy` (`app.install`: "Mux error") and the crash report
service ("bad device") all failed in that gap, and the next session's XCUITest could not find the
device. A long capture is undisturbed between its start and its end. The two changes after a stop
happen without the Node doing anything: in one run no lease followed, and between them only the
Node's crash report read (refused) and macOS's own `AMPDeviceDiscoveryAgent` and `remotepairingd`
touched the phone.

The Node therefore waits it out (`crates/xenon-node/src/ios_usb.rs`). For a real iPhone the recorder
holds a per-device gate from the moment it launches a capture until usbmuxd lists the phone under a
new id that then stays put for 1.5 s and lockdown answers (10 s at most after the first frame), and
again from just before the capture's source is dropped until two id changes and the same quiet spell
(15 s at most). `automation.start`, the `app.*` commands, `device.configure`, `device.cleanup`, the
grant's app baseline and the crash report read wait for the gate (40 s at most, then go ahead with a
warning). A crash report read that was already under way when the phone dropped is read once more
after the gate frees. Nothing else holds it, so an Android device, a simulator or an unrecorded
iPhone never waits.

Only the first capture of a phone to open and the last to close re-enumerate it, so the recorder
takes no hold when another capture (a viewer's) is already running at its start, or still running
at its end (`ios::captures_open`; a viewer capture still opening is not counted yet). A take
abandoned by a timeout drops its hold with its task while the helper may still be opening or
exiting, so the recorder then holds the gate again as after a stop (15 s at most). If the id from
before a transition cannot be read, the phone counts as settled once it is listed, steady and
answering.

### A capture held for the lease (2026-12-04)

Measured on the same iPhone, outside any session: a second capture opened 15 s after a first and
closed 15 s later changed nothing on usbmuxd; only the first to open (one change) and the last to
close (two) did. Under a running Appium session (`/wd/hub`, the window size asked every second), a
lone capture opened mid-session failed the command in flight with "socket hang up" as the phone
re-enumerated; the session itself recovered. With a capture already open from before the session,
the same open and close mid-session changed nothing and no command failed.

The Node therefore holds a capture for every lease of a real iPhone
(`crates/xenon-node/src/ios_hold.rs`): opened at `lease.grant`, before the grant is answered and
so before the session's WebDriverAgent starts, under the gate like a recording's start; closed
by `device.cleanup` once Appium and WebDriverAgent have stopped, and the cleanup waits out the two
re-enumerations before touching the phone. A newer grant that finds an earlier lease's capture
(no cleanup came between) takes it over rather than reopening it: the Hub gives a grant 10 s. It is a 320-pixel picture
whose frames are read and dropped. Viewer streams and recordings of the lease wait for it to be up
and then open theirs beside it, changing nothing. One that cannot open (no helper, camera
permission refused) is logged and the lease goes on as before; one that ends during the lease is
not reopened, since opening it would be the re-enumeration it avoids. `XENON_IOS_HOLD_CAPTURE=0`
turns it off.

Viewer streams outside a lease now take the gate too when theirs is the phone's first capture or
its last to close (`ios::Capture::guard_last_close`), so a viewer that stops watching an idle
phone does not cut the cleanup or grant that follows.

Verified on the iPhone with the Node built from this change: one Appium session; a capture opened
and closed mid-session, then a recording started and stopped mid-session (`xenon: startRecording` /
`stopRecording`); 80 commands, none failed; usbmuxd changed the phone's id once, at the grant, and
twice at cleanup, which waited for both (7.5 s) before cleaning.

Cost: every real-iPhone lease pays what only recorded ones paid before: a settle of about 1.5 to
5 s at the grant, about 10 s more at cleanup, and the helper encoding for the whole lease.

Cleanup lets the ended session's crash-report read finish (30 s at most) before it closes the held
capture. Found by the iPhone acceptance runs right after the change: the read, a few seconds after
the session, overlapped the next lease's open and close and was cut ("bad device"), and its retry
overlapped that session's WebDriverAgent start, which failed three times in two runs. With the
wait, the next run passed 8 of 8 with neither.

A recording joining the held capture still holds the gate until its own capture runs, so a
recording at the grant begins before the session as before.

Still open: a held capture that dies mid-lease leaves the lease as it was before this change (it
is not reopened, even for a grant of the same lease sent again); a Node restarted mid-lease holds
none for that lease.

Through the cleanup (2026-12-05). The held capture first closed right after Appium stopped, before
the cleanup's work, so a viewer that stayed through the cleanup and closed during it was the last
capture and re-enumerated the phone under that work. The capture now stays held through the work
(network restore, settings, apps) and closes after it; the session's crash reports are still read
before the work, which terminates and uninstalls apps. The phone settles before the cleanup is
answered (`Holder::clean_while_held`). A viewer closing meanwhile is not the last capture and
changes nothing. The phone still re-enumerates once per cleanup, at that close. The cleanup takes
about as long as before: the same read, work, close and settle, in a different order (measured on
one short cleanup only, whose work took about 1 s).

Moving the close to the end exposed discovery to it: its 3 s `idevice_id` poll could catch the
phone mid re-enumeration and report it unplugged, and the cleanup was then answered while the Hub
still showed it disconnected (iPhone run, 2026-12-05: 4 of 11 cleanups, and a booking posted in
that moment was refused `busy`; before the change this happened in 1 of 4 runs). Discovery now
keeps a phone listed while its USB gate is held (`ios::listed`), so a re-enumeration the Node
expects is not reported; a phone really unplugged is dropped once the hold ends.

A stop that re-enumerates nothing (2026-12-05). Once in 43 capture stops checked across five
acceptance runs, the Node warned "iPhone did not settle" after a cleanup's close (no change, two
expected) and again after the next lease's open (none, one expected). macOS's log shows its
`iOSScreenCaptureAssistant` stopped discovery for that capture without the `usb_setDisconnected`
that follows every other stop, so the phone stayed in its capture configuration: the close changed
nothing, and the next open found it already there. Why the assistant skips it is not known. The
Node's behaviour is right as it is: it waits its limits (15 s, then 10 s), warns and goes on, and
the capture and the session that followed worked. It costs that one cleanup and grant about 25 s.
