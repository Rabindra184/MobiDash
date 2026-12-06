# Test results on the History page: design

Date: 2026-12-07. Status: approved by the user (scope below), details decided here. Catalogue:
INT-016. Delivery step 2 of `docs/superpowers/specs/2026-12-06-test-case-results-design.md`
(the Hub and CLI, step 1, are merged; ADR-0061). Binding for the UI: `docs/spec/design-system.md`.

## Intent

After a red CI run an engineer opens the build on the dashboard and sees what the Hub already
knows: where the build came from (branch, commit, pull request, CI run), which tests failed or were
flaky, and, one click further, the session or sessions each test used, opened at the moment the
test began. A build with no test cases looks exactly as it does today.

## Goals

- **Build header** on the build view (`BuildView`, `web/src/screens/History.tsx`): branch, short
  commit, pull request number, repository and a link to the CI run, each only when the build said
  it; and the test counts (failed, flaky, passed, skipped, not run, running, no verdict).
- **Tests list** above the build's sessions: one row per test id, a verdict per variant (word
  beside its colour), the newest attempt's duration, the attempt count, a `Flaky` mark and the
  suite as secondary text; failed first in the Hub's order; a verdict filter and a test id search;
  paged by the Hub's cursor ("Show more").
- **Expanded row**: the newest attempt's sessions side by side by role (device name and platform),
  each opening the session's evidence at the test's window; earlier attempts collapsed with their
  verdict and failure message.
- **Hub**: `GET /xenon/api/v1/builds` also lists builds that have only test cases or build
  information (status `other`, zero sessions), with the visibility `by-name` already applies.
- **Timeline**: a `test` entry reads as a test's start (its id) or end (its verdict), never as a
  command; a `note` never reads as a verdict.

## Non-goals

- Live refresh of the Tests list while a build runs (the build view does not poll today).
- History across builds, a flaky filter, run comparison, quarantine (later catalogue items).
- An address (hash) for a build or for "session at a moment": the build view has none today.
- Changing what the Hub stores or how it orders, filters or pages tests.

## Approach

- **Data**: the build view already reads `GET /builds/by-name`, whose answer carries `info` and
  `tests` (counts, `null` when the caller may see no test case). The Tests list reads
  `GET /builds/test-cases?name=&status=&q=&cursor=` and mounts only when `tests` is non-null (an
  older Hub's missing key counts as null), so a build without tests makes no extra request.
- **Pure view-model modules**, tested with the Hub's mocha like `runModel.ts`:
  `web/src/testResultsModel.ts` (verdict words and tones, count parts, run URL safety, short
  commit, page merging, attempt helpers) and `web/src/timelineModel.ts` (timeline entry labels,
  the entry a moment points at).
- **Components** in two new files so each task stays small: `screens/BuildSource.tsx` (the header
  line) and `screens/BuildTests.tsx` (the Tests list). `History.tsx` only places them.
- **Opening a session at a moment**: no screen does this today. `#/sessions/<id>` opens by id
  only and the recording player's `seek(at)` is internal to it. The build view therefore opens the
  session in its own evidence panel through `SessionTable`'s existing linked mode (`openId`,
  `onOpenChange`, and `useLinkedRun`, which finds a session that is not on the loaded page with the
  caller's visibility), extended with `openAt`. `SessionEvidence` gains `at`: it opens on the
  Timeline tab and marks (and scrolls to, once) the first entry at or after `at`. `Player` gains
  `startAt`: once its parts are known it seeks there through its own `seek`. A whole-session link
  (`from` null) opens the session plainly.
- **Hub list**: `RunHistory.builds` adds a second branch, joined with `UNION ALL` under one
  `ORDER BY` and `LIMIT`: `Build` rows with no test session under any row of that name (checked
  unscoped, as `sessionless()` does) and with a test case or information. Their sort key is their
  newest test case's start, else the row's creation; `since`, `before`/`beforeName` and
  `nextBefore` compare against that key. A build whose sessions are all hidden from the caller
  stays out, whatever its reports say.

## Decisions (beyond the approved scope)

- **Test start or end**: a `test` entry carries only a name (the test id at a start, the verdict
  at an end). Reading the timeline in order, an entry is an end when a test is open and its name
  is `passed`, `failed` or `skipped`; otherwise a start. So a test id literally named `failed`
  that starts with nothing open still reads as a start. An end names the open test's id. (An end
  whose start came over REST, which writes no entry, reads as a start named by the verdict: a
  cosmetic misreading, never a false failure of a start.)
- **Notes**: no current screen reads a `note` as a verdict (`SideBySide` takes only `step`,
  `status` and failed commands; `SessionEvidence` labels notes "Note"). The label function pins
  that with a test rather than changing behaviour.
- **Verdict filter** is a select over the Hub's verdicts (`failed`, `unknown` as "No verdict",
  `not_run`, `running`, `skipped`, `passed`), with no counts: the Hub's counts are per test and
  variant, rows are per test id. There is no flaky filter (the Hub has none); flaky is never summed
  with the verdicts.
- **Verdict tones**: passed ok, failed error, running busy, not run warn, skipped and no verdict
  off; flaky warn. Always a dot beside the word.
- **Attempts without a session** read "From the report only" (source `report`) or "Never got a
  device" (`not_run`), so a hook and report that disagree on a test id are visible (the Hub
  design's open risk).
- **Earlier attempts** also list their session links: a flaky test's failed try is the one worth
  opening.
- **Pages merge by test id**: a test whose verdict changed between two pages could come back on
  the next one; the first copy is kept.
- **Run URL**: rendered as a link only when it is `https:`, parses and carries no user or
  password (the Hub's rule, checked again); otherwise left out. Link text is "CI run", or
  "`<provider>` run" when the provider is known; `target="_blank" rel="noopener noreferrer"`.
- **Header counts** name only the non-zero verdicts, after the total ("12 test results": counts
  are per test and variant).
- **Overview**: a build with zero sessions shows "—" for its pass rate and an empty bar, not 0%.
- **Scrolling to the marked row**: one instant jump in the evidence panel, answering the engineer's
  click (as the panel already does for "Open crash report"); not the auto-scrolling the design
  system's Motion section rules out.
- **First-load seek**: the player's `seek` cannot place a moment before the video's metadata
  loads, so the start offset goes through its existing `resumeAt` path; the part-and-offset choice
  is a pure function (`partAt`) with its own test.
- **Seed**: a dev script under `packages/hub/test/support/` (FakeNode plus the public API) is
  committed, so the verification can be repeated.

## Left to the builder

- Exact spacing, the tile layout of side-by-side sessions within the grid steps named in the plan.
- Whether the header sits in the page's subtitle area or directly under the back button, as long
  as it is one line that wraps and holds no card.

## Open risks

- **Recording seek is not exercised by seed data**: fake sessions have no recordings. The seek
  reuses the player's own `seek`, so the risk is limited to the first-load timing.
- **The start/end reading** can mislabel a `startTest` whose id is exactly a verdict word, sent
  while another test is open. Rare; the test's row in the Tests list stays correct.
- **No real-device run** in this step; the `xenon-acceptance` run (step 3) is the acceptance
  check.
- A 512-character test id or a 4000-character message must never widen the page at 375 px; the
  verification pass checks it with seeded data.
