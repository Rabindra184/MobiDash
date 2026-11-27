# ADR-0042: A live inspector on the Remote control page (XEN-186)

Status: accepted, 2026-11-27

## Context

Appium Inspector starts an Appium session and shows a screenshot beside the page source as a tree.
A click on the screenshot selects the element under it, which shows its attributes and suggested
locators and takes actions (tap, type, clear). The Xenon plugin had an inspector page too, built on
`verify-locator`.

The dashboard's Remote control page streams the device live with touch input under a lease, but it
runs no Appium, so it has no element tree.

**Decided with the user, 2026-11-27:**

- the inspector starts its own Appium session on a device the viewer controls;
- it does not attach to a running test.

## Decision

### Where it lives

- **An "Inspect" button** on Remote control, for anyone who may take control.
  - It ends the plain control lease.
  - It starts an Appium session on that device through `/wd/hub`, with the viewer's sign-in
    (cookie plus CSRF, or their key).
- **Capabilities:** the device's udid, `appium:noReset: true`, and
  `xenon:name: "Inspector"`. With no app, the inspector inspects whatever is on screen.
- **The live stream stays.** Its input is sent under the Appium session's Xenon session id
  (`X-Xenon-Session-Id` from the create), so touch and keys still work.
- **Lifetime:**
  - A light command every 30 seconds keeps the session alive while the page is open.
  - Leaving the page, or "Stop inspecting", deletes the session.
  - The device then goes through cleanup as after any session.
- **Recording:** every command the inspector sends is on that session's timeline, as for a test.

### What it shows

- **The element tree**, from the page source:
  - read when inspection starts, after every action, and on "Refresh";
  - parsed in the browser (`web/src/inspector/source.ts`).
- **Overlays on the live screen**, in the driver's units mapped through the window rect:
  - hovering a node outlines it;
  - in Select mode, a click picks the smallest element under the pointer instead of tapping.
- **The selected element:**
  - its attributes;
  - suggested locators: accessibility id, id, `-ios predicate string`,
    `-android uiautomator`, and an XPath by attribute, falling back to the absolute path.
- **Live locator checks:** each locator is checked against the device with `verify-locator`, and
  shows Unique, Matches N, or No match, as a word beside a state dot.

### Live actions on the selected element

- **Through the chosen locator, unique matches only** (`verify-locator`): tap, clear, and type
  text. A locator that matches several elements is never acted on.
- **Through W3C pointer actions at the element's centre:** long press, and swipe up, down, left
  or right from it.
- **On the device:** Back, which is `POST /back`, and Home and the app switcher, which the
  stream's keys already provide.
- **After each action:** the tree is read again. So is it after touches or keys sent through
  the live stream, once the screen has settled.
- **Copy as code:** each locator as a line of Java (`driver.findElement(AppiumBy...)`).
- **Recorder:** while it runs, each action in the panel that succeeds becomes a step, written as
  Java for the Appium client (`web/src/inspector/recorder.ts`).
  - Element steps go through the locator the action used, which matched that element alone.
  - Long press and swipe call small W3C `PointerInput` helpers, added once each.
  - Their coordinates are in the driver's units (points on iOS).
  - Touches on the live screen are not recorded: they name no element.

### Not built

- Attaching to a running test. It was decided against, because the test owns the device.
- Starting an app from the library: launch it before inspecting, or use the Apps page.
- Recording touches made on the live screen, or other languages than Java.
- OCR or AI finds from the inspector.
- Webviews: the tree shows the native context only.

## Consequences

- Inspecting is a real Appium session: it takes 10 to 90 seconds to start, as a test's first
  session does, and the device is cleaned after it.
- Nothing new on the Hub or the Node: `/wd/hub`, `verify-locator` (ADR-0041) and the stream already
  carry everything. The work is in the dashboard.
- **Ending on unload:** the session's DELETE is sent with `keepalive`. A plain fetch from
  `pagehide` is cancelled with the page, and the device stayed leased.
- **Checked** in the browser against a Samsung (Android 10) through a local Hub:
  - the tree loaded;
  - a click on the screen picked the Play Store icon and outlined it;
  - its locators were checked live (accessibility id Unique, resource id Matches 4);
  - Read text answered "Play Store", and Tap opened Play Store;
  - the stream's Back worked under the inspector's session;
  - leaving the page ended the session.
- **Checked on an iPhone** too, with the capture helper configured:
  - a click on a home-screen icon picked the named icon, not the anonymous wrapper inside it;
  - all its locators were Unique on the device, the absolute XPath included;
  - Read text answered "Docs";
  - swipes in points moved between home-screen pages.
- **Found on the iPhone, and fixed:**
  - WebDriverAgent's XPath does not see the source's `AppiumAUT` wrapper, so iOS absolute paths
    start at `/XCUIElementTypeApplication[1]`;
  - a swipe that held still first pressed the icon instead of flicking, so swipes move at once.
- **Speed:** on the iOS home screen a page-source read takes several seconds, so actions there
  take as long to settle in the panel.
