# ADR-0009: Xenon owns its automation engine; Appium becomes a compatibility adapter

Status: accepted (direction), 2026-11-21. Design: `docs/spec/automation-runtime.md`.

## Context

The feature catalogue (`docs/spec/feature-catalogue.md`, area 6) makes a native automation runtime
P0 and the core differentiator: Xenon must define its own automation model, commands, locators,
waits, assertions and reporting, with Appium, Maestro and similar frameworks never required.

Today automation runs through Appium (ADR-0008): the Hub leases a device and the Node runs Appium
for it. That works and stays useful for customers with existing WebDriver suites, but it makes
Appium the engine, its drivers the device-control layer, and WebDriver the public model.

We already own pieces of a native stack: an XCTest runner on iOS that synthesizes input (ADR-0007),
scrcpy-based input on Android, our own capture paths, a fenced command protocol and an outbound
tunnel pattern.

## Decision

1. **Xenon defines the public automation model**: tests, steps, locators, actions, waits,
   assertions, app lifecycle, and step-level events. It is independent of WebDriver and of how a
   platform implements it.
2. **A versioned Xenon Command Protocol** carries those commands from the Hub to the Node runtime,
   and on to platform agents, over connections the Node opens.
3. **Xenon builds its own platform agents**, using OS facilities as building blocks:
   - **iOS:** a Xenon XCTest agent (Swift), our own runner app. It grows out of the input runner
     and replaces the third-party WebDriverAgent fork.
   - **Android:** a Xenon instrumentation agent (Kotlin APK started with `am instrument`), built on
     UiAutomator and accessibility APIs.
4. **The Node hosts the runtime** (waits, retries, step timing, evidence capture) close to the
   device, so a command round trip never crosses the WAN.
5. **Appium stays as a compatibility adapter** at `/wd/hub`. Later, WebDriver commands can be
   translated onto the native runtime so existing suites run without Appium installed.
6. **The first proof** is one test on a real iPhone and a real Android phone, run without Appium:
   launch an app, find an element by accessibility id and resource id, tap, type, assert a text,
   take a screenshot, and produce a step timeline.

## Consequences

- Swift and Kotlin agents join the repository, with their own builds, signing (iOS team profile,
  Android APK signing) and compatibility matrix per OS version.
- Element inspection, waits and assertions become ours to make reliable. That is real work, and it
  is where the product earns its keep.
- Feature parity with Appium's breadth is not a goal; the public model grows by need.
- Phase order changes (`docs/spec/tasks.md`): the native engine proof moves ahead of enterprise
  features, right after evidence capture.
- The WebDriverAgent fork and Appium remain in use until the native agents cover the same ground.
