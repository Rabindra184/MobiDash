# ADR-0042: A live inspector on the Remote control page (XEN-186)

Status: accepted, 2026-11-27; amended 2026-11-29 (attaching to a running test, read only)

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
- **Code language:** the panel's "Code" select chooses Java (java-client), Python
  (Appium-Python-Client) or WebdriverIO for both copy and the recorder. The choice is kept in this
  browser (`xenon.inspector.language`); anything unreadable there means Java.
- **Copy as code:** each locator as a find in the chosen client (`locatorCode` in
  `web/src/inspector/source.ts`, shared with Selector Health).
- **Recorder:** while it runs, each action in the panel that succeeds becomes a step, written in
  the chosen language (`web/src/inspector/recorder.ts`, `codeFor`). Switching the language
  rewrites the steps already recorded.
  - Element steps go through the locator the action used, which matched that element alone.
    WebdriverIO uses its `$` selector prefixes; a strategy with none (class name, name) goes
    through the protocol find, whose reference `$` takes.
  - Typing is `sendKeys` / `send_keys` / `addValue`: keys sent as the inspector sent them, without
    clearing first.
  - Long press and swipe call small W3C pointer-action helpers, added once each: `PointerInput`
    in Java, Selenium's `ActionBuilder` in Python (its pause is in seconds), `driver.action` in
    WebdriverIO (8 or later). A swipe moves as soon as the finger is down, in every language.
  - Their coordinates are in the driver's units (points on iOS).
  - Touches on the live screen are not recorded: they name no element.

### Find by text or description (OCR and AI, ADR-0041)

- **A field above the tree**, beside "Text" or "Description":
  - Text is `-custom:ai-text`, OCR on the Hub; it never needs an AI provider.
  - Description is `-custom:ai-icon`: the organisation's AI provider locates it in a screenshot.
- **Sent only on Find**, never as the person types: a description find sends a screenshot to the
  provider and is audited (`session.ai_vision`).
- **Through the plugin's `test-locator`** (`POST /wd/hub/session/:id/xenon/test-locator`), which
  answers each match's rect in the driver's units, so it is drawn like the tree's rects.
- **The matches** are listed and outlined on the live screen, each with its number in both
  places. A Tap on one is a short W3C pointer tap at its centre, through the inspector's session.
  Matches are dropped whenever the tree is read again, since the screen may have moved.
- **Refusals:** the Hub's own message is shown as it is, for example no AI provider, or the
  organisation (or the session) withholding screenshots. No match is a plain "nothing matches".
- **Words on screen** (Text only) asks `xe:uiInventory` for the words OCR reads; a click on one
  finds it.
- **Not recorded:** a tap on a match is a tap at a point, like a touch on the live screen. A Java
  client has no `By` for `-custom:*`, so a step through it would be a comment.

### Starting an app from the library

- **Apps** in the inspector's header opens the same dialog as Remote control's Apps, under the
  inspector's own Xenon session (`X-Xenon-Session-Id` from the create): install, open, close or
  remove a library build with `POST /xenon/api/v1/apps/:appId/{action}` `{sessionId}`.
- The tree is read again once the screen settles after each.

### Not built

- Attaching to a running test. It was decided against, because the test owns the device.
  (Reversed on 2026-11-29, read only: see "Amended" below.)
- Recording touches made on the live screen, or taps on OCR and AI matches.
- Webviews: the tree shows the native context only.

## Consequences

- Inspecting is a real Appium session: it takes 10 to 90 seconds to start, as a test's first
  session does, and the device is cleaned after it.
- Nothing new on the Hub or the Node: `/wd/hub`, `verify-locator`, `test-locator` and
  `ui-inventory` (ADR-0041), the app library's actions and the stream already carry everything.
  The work is in the dashboard.
- **Tested without a device:** the WebDriver calls for finds go through
  `web/src/inspector/wire.ts`, with the transport passed in, so the request shape and the Hub's
  refusals are tested in Node; the recorder's three languages are tested as text.
- **Not checked on a device or against the real clients:** finds by text and description, Tap on
  a match, Apps under the inspector's session, and the Python and WebdriverIO output (not run
  against Appium-Python-Client or WebdriverIO).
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

## Amended 2026-11-29: attaching to a running test, read only

**Approved by the product owner on 2026-11-29.** The original text above stands; this section
says what changed and why.

### What changed

The decision that the inspector "does not attach to a running test" is reversed for reading only.
People debugging a flaky test want to see the element tree the test is looking at while it runs,
without stopping it and starting an inspector session of their own (10 to 90 seconds, and the
screen has moved on by then). The reason for the original decision, that the test owns the device,
still holds for everything that acts: an attached inspector never acts.

### Decision

- **Three read routes**, not a loosening of `/wd/hub` ownership:
  `GET /xenon/api/v1/sessions/:sessionId/inspect/source`, `GET .../inspect/window` and
  `POST .../inspect/find {strategy, selector}`. `/wd/hub` stays bound to the session's creator as
  before (`auth/sessionOwnership.ts`).
- **Through the test's own tunnel** (`AutomationService.inspectTarget`, like the Hub's own healing
  and vision requests): `evidence: false`, so the Node takes no failure screenshot, and a timeout of
  20 s of its own. It bypasses everything a test's command does: no lease renewal (a read is not the
  test's activity, and cannot keep a finished test's device), no timeline entry, no
  network-profile delay, no healing, no step screenshot.
- **Find is find only.** `POST /elements`, then `GET /element/:id/rect` when exactly one matches;
  the answer has the shape of `verify-locator` with `actionPerformed: "none"`. Anything else in the
  body (`action`, `text`) is ignored. The Hub's `-custom:ai-text` / `-custom:ai-icon` locators are
  refused (400): they keep virtual elements with the test's session and may send a screenshot to a
  model.
- **Not on the timeline.** The reads are not the test's commands, so they are not written to its
  timeline, not even with a marker: a new timeline kind would need a schema change, and the
  audit row already says who attached and when. A test made slower by an inspector shows that in
  its command durations only.
- **Who may attach** (`mayInspectSession`): the session's creator, with what `/wd/hub` already
  asks of them (`sessions:create`); otherwise an org admin, platform admin or the bootstrap key
  holding `devices:control` in its scopes. That is the allow-list of roles that act on others'
  sessions, but with `devices:control` rather than `devices:maintain`: reading the screen of
  someone else's test is watching with an element tree, not acting on their session, and
  `devices:control` is what the dashboard already asks for anything beyond watching. An engineer
  who did not start the test is refused 403; team pools apply (`TeamVisibility`, through the
  session router's `router.param`), so a session on a device hidden from the caller, and another
  organisation's, is 404.
- **Audited** in the service, not the router: `session.inspector_attach`, once per viewer and
  session at the first read allowed, with the device and whether the viewer is the creator; never
  a locator, a selector or capabilities. Refusals (403) are audited too. The reads themselves are
  not, or a viewer would write one row a second.
- **Bounded, so a viewer cannot slow the test much.** Appium runs one session's commands one at a
  time, so every read makes the test's next command wait behind it. One read of a session runs at
  a time, whoever asks (a second is refused 429 `inspector_busy`, not queued); each viewer may make
  1 source, 1 window and 4 finds a second per session (429 `rate_limited`, `Retry-After`); and each
  read waits at most 20 s. All of it is in the Hub's memory, as the Appium session itself is.
- **When the test ends** the reads answer 409 `session_not_running`; the same for a session that
  is not an Appium session on this Hub (a plain control session).
- **No new Node protocol message**: the tunnel's `http.request` already carries `evidence`.

- **`-android uiautomator` is limited to plain `new UiSelector()` chains** (`plainUiSelector`):
  UiAutomator2 evaluates the selector as code, and `UiScrollable` (`scrollIntoView`,
  `flingToEnd`, ...) scrolls the screen while it "finds". A strict parse accepts only
  `new UiSelector()` followed by UiSelector's own methods with a string, number, boolean or
  nested UiSelector argument; anything else is 400 `invalid_selector` and nothing is sent. The
  other strategies cannot act: XPath runs against a page-source snapshot, `-ios predicate string`
  is an NSPredicate over attributes and `-ios class chain` a path of types and predicates.
- **A read the Hub stopped waiting for still holds the session.** At its 20 s timeout the viewer
  is answered 504, but Appium is still running it; the session stays busy until the tunnel's late
  reply for that request arrives (or 3 minutes, `LATE_REPLY_CEILING_MS`), so reads cannot pile up
  inside Appium.
- **The lease decides, not the sweep.** Each read checks the session still holds its device in
  Postgres (`LeasedSessionService.get` is `ALLOCATED`) before forwarding, so a session ended
  through `DELETE /xenon/api/v1/sessions/:id` or a lapsed lease answers 409 at once, not after the
  Hub's 15 s sweep ends the Appium session.
- **Refusals are audited once in a while**: one `session.inspector_attach` failure row per viewer
  and session in 10 minutes, so a page polling a refused read does not flood the audit log.

### In the dashboard

- **"Inspect (read only)"** on a running session's evidence panel (Sessions page) opens Remote
  control on the test's device, attached. It is shown as the Hub decides: to the session's
  creator (the listing's `mine`, from `session_requests`) holding `sessions:create`, or to an org
  admin, platform admin or the bootstrap key holding `devices:control`. The stream is view only: no input session, no keys, no
  text.
- **The panel says so in words**: a status dot and "Attached to a running test — read only". The
  tree, the picked element's attributes and its locators (checked with `inspect/find`) and Copy
  as code work. Actions and the recorder (tabs disabled), Find by text or description, words on
  screen, Apps, Touch device and Control or Inspect are off. "Detach" (or Watch) leaves; it sends
  nothing to the test's session.
- **Refresh only**: the tree is read when attaching and on Refresh, never after the test's own
  touches. Reads go one at a time and are tried again a few times on 429.
- **Whether the test still runs** is asked every 30 s of `GET /xenon/api/v1/sessions/:id`, not of
  Appium; a 409 on any read or an ended session detaches with "The test has ended".
- `web/src/inspector/client.ts` holds every inspector call with the transports passed in; each
  call that would act throws `ReadOnlyError` for an attached session before anything is sent.

### Consequences

- A source read on an iPhone home screen takes several seconds, and the test's next command
  waits that long. The rate and the single read per session bound this; they do not remove it.
- A find with no match waits for the test's implicit wait, if it set one, with the test queued
  behind it.
- `GET /xenon/api/v1/sessions` rows carry `mine` (the caller started it) for that entry.
- Reads count as commands for Appium's own `newCommandTimeout`, so an attached inspector can keep
  an idle Appium session from timing out on the Node while its lease lasts.
- The source is of whatever context the test is in, which may be a webview.
- One Hub only: the rate limits, the single read and the audit-once memory are in-process, like
  the Appium session they read from.
- **Tested** with a fake Node (`test/integration/inspector-attach.pg.spec.ts`): creator and admin
  read, an engineer who did not start the test 403, another organisation 404, a hidden team 404,
  every read with `evidence: false` and only source, window, `/elements` and rect reaching the
  device, the timeline and the lease's expiry unchanged, the rate limit, the audit row, 409 after
  the test ends. **Not checked** on a real device, against real Appium, or in a browser.
