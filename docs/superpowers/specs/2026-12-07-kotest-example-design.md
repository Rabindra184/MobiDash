# Kotest example for Xenon (short design)

2026-12-07. Status: waiting for approval.

## Intent

Teams mostly write Java and expect to use Kotlin with Kotest. This is early preparation: no team
runs such a suite on Xenon yet. We want a working example a team can copy, which shows each test
of a build on the Hub with its verdict, with no change to the tests themselves.

## Goals

- A small Gradle project in `examples/kotest-appium/`: a listener, the driver setup and one sample
  `BehaviorSpec`.
- Tests keep using the standard Appium Java client.
- Each leaf test is one test case on the Hub, named by its full path, so two `Then` blocks with the
  same words under different `Given`s stay apart.

## Not goals

- A published library or a stable API.
- XML report upload, build information, app upload, device booking or a REST client.
- Kotest 5, TestNG, JUnit 5.
- Any change to the Hub, the Node or the protocol.

It has failed if reporting can fail a test, if the API key can reach a log or a URL, or if a team
has to edit each test to be reported.

## Approaches

| Approach                                          | Trade-off                                                       |
| ------------------------------------------------- | --------------------------------------------------------------- |
| **A. Tested example in this repository** (chosen) | Cheapest; fixes do not reach copies                             |
| B. Published library, live reporting              | Needs publishing and a stable API before any user               |
| C. B plus an XML report                           | Most work; report and live test ids must match for nested specs |

A was chosen because with no users the right API is not known yet.

## Behaviour

- **Connection:** `XENON_HUB_URL` and `XENON_API_KEY` from the environment. The key is sent in the
  `X-Xenon-API-Key` header, never in the URL (the client sends no Basic credentials unchallenged). A missing value stops the run, naming the variable.
- **Build:** `XENON_BUILD` becomes `xenon:build` on every session.
- **Reporting:** before each leaf test `xenon: startTest {testCase, suite}`; after it
  `xenon: endTest {status, message?}`.
- **Test id:** `<spec class name>#<full path of the test>`, cut to 512 characters without splitting
  a surrogate pair. `suite` is the spec's simple name, cut to 200.
- **Verdict:** `passed`, `failed` or `skipped`; the message is the failure's, at most 4000
  characters. The Hub then ends a session with a failed test as failed (ADR-0061).
- **Reporting errors:** caught and logged as one line. They never change a test's result.
- **Driver:** one session per spec, never shared between specs running at once.

## Known limits

- With no report upload, a test that never ran on a session (no device granted, or setup failed
  first) does not appear in the build. The test runner's own result is the one to trust.
- Tests under a skipped or failed `Given`/`When` are never discovered, so they do not appear.

## Amended while planning (2026-12-07)

- Kotest 6 does not call the before and after hooks for a disabled test. A skipped test is reported
  through its ignored-test hook instead.
- A `Given` or `When` body that throws reaches no test. It is reported as a failed test case under
  that block's path, so the Hub does not look clean when setup failed.

## Amended after review (2026-12-08)

- Results are reported from a test interceptor, not from before and after hooks: only it sees the
  final result when a hook of the suite throws after the test.
- Only skips the spec itself declares are reported. A test left out by a tag, focus or name filter
  keeps the verdict it had in the build.
- A key holding anything but visible ASCII is refused before it is sent.
- A block that held no test is reported as a test: Kotest 6 runs each `withData` row that way.
- Known and documented, not fixed: the Hub's 200 tests per session, and the client keeping the key
  header across a redirect.

## My calls (change any)

- Kotest 6 and JDK 17.
- Android only; the sample drives the Settings app, so it needs no app build.
- `XENON_BUILD` unset: the example makes a name with a timestamp.
- Unit tests for names, verdicts and error handling, with a fake in place of the driver; they need
  no Hub or phone. Not added to CI, so the example can fall behind.
- Done means the unit tests pass and the sample has run once on a real Android phone through a
  Hub, with its tests visible on the build's page.

## Left to the builder

File layout inside the example, dependency versions and the sample's assertions.
