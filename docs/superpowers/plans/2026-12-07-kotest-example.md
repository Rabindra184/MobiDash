# Kotest Example Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A copyable Gradle example, `examples/kotest-appium/`, whose Kotest tests appear on a Xenon Hub as test cases with verdicts.

**Architecture:** A listener turns Kotest events into `xenon: startTest` / `xenon: endTest` scripts through a small function, so it is tested without a driver. A thin setup file builds an `AndroidDriver` for the Hub. Three source sets: `main` (what a team copies), `test` (no Hub or phone), `deviceTest` (the sample, needs both).

**Tech Stack:** Kotlin 2.3.10, JDK 17, Gradle 8.14 (local, no wrapper committed), Kotest 6.1.4, Appium java-client 11.0.0, Selenium 4.50.0.

**Spec:** `docs/superpowers/specs/2026-12-07-kotest-example-design.md`

## Global Constraints

- All new files are under `examples/kotest-appium/`, except one row in `AGENTS.md` and the two documents above. No Hub, Node or protocol change.
- Package `dev.xenon.example.kotest`.
- Pin versions exactly as above. Force every `org.seleniumhq.selenium` artifact to 4.50.0 (java-client declares a range).
- Commit no `gradle.lockfile` (`supply-chain.yml` would start scanning it) and no Gradle wrapper.
- `XENON_HUB_URL`, `XENON_API_KEY`, `XENON_BUILD` come from the environment only, never `-D` system properties (JUnit XML prints those).
- The API key never appears in a URL, log line, exception message or `toString()`.
- Reporting never changes a test's result.
- Test id at most 512 characters, suite at most 200, message at most 4000; never split a surrogate pair.
- One session per spec. Concurrent tests inside one spec are not supported.
- Commit messages `type(scope): summary`, no attribution lines.
- All Gradle commands run from the repository root.

## Review Focus

1. A test name with newlines, tabs or NUL: still reported (the Hub refuses NUL). Task 2.
2. `XENON_BUILD` unset with several specs: one build, not one per spec. Task 3.
3. `XENON_HUB_URL` with a trailing slash works; with a user, password, path or query it is refused without echoing the value. Task 3.
4. A session that died mid-spec: each report warns in one line and the tests keep their own results. Task 2.
5. A failed `startTest` followed by `endTest`: no verdict lands on another test. Task 2.

---

### Task 1: Project skeleton and facts to settle

**Files:**

- Create: `examples/kotest-appium/{settings.gradle.kts,build.gradle.kts,.gitignore}`
- Create (throwaway, not committed): `examples/kotest-appium/src/test/kotlin/ProbeSpec.kt`

**Interfaces:**

- Produces: tasks `test` and `deviceTest`; `deviceTest` is not part of `check`.

- [ ] **Step 1: Branch in a worktree**

Use superpowers:using-git-worktrees to make branch `rb/kotest-example` from `origin/main`. Move the untracked design and plan documents into it.

- [ ] **Step 2: Write the build**

`rootProject.name = "xenon-kotest-example"`. Plugin `kotlin("jvm") version "2.3.10"`, `jvmToolchain(17)`, `mavenCentral()` only, JUnit Platform for both test tasks. `main` depends on `io.appium:java-client:11.0.0`, `io.kotest:kotest-framework-engine:6.1.4`; `test` and `deviceTest` on `io.kotest:kotest-runner-junit5:6.1.4`, `io.kotest:kotest-assertions-core:6.1.4`. `.gitignore`: `build/`, `.gradle/`, `.kotlin/`.

- [ ] **Step 3: Probe Kotest**

`ProbeSpec`: a `BehaviorSpec` with an extension printing, for every `beforeEach`, `afterEach`, `afterContainer` and `ignoredTest`, the event, `testCase.type`, each ancestor's `name.prefix` and `name.name`, and the result's `name`. Cases: a passing `Then`; a failing `Then`; `Then("!skipped")`; a `Given` whose body throws.

Run: `gradle -p examples/kotest-appium test -i`
Expected: FAIL (two cases fail on purpose). Record in the commit message:

- the `Then` prefix (Tasks 2 assumes `"Then: "`);
- whether a container whose only failure is a leaf reports `Success` (Task 2 assumes yes);
- whether `afterContainer` fires for the throwing `Given`, and `ignoredTest` fires.

If any assumption is wrong, correct Task 2's expectations before going on; if a hook does not fire at all, stop and report it.

- [ ] **Step 4: Delete the probe, check the build, commit**

Run: `gradle -p examples/kotest-appium test` → BUILD SUCCESSFUL.
Commit: `chore(examples): kotest example skeleton`

---

### Task 2: Names and reporting

**Files:**

- Create: `examples/kotest-appium/src/main/kotlin/dev/xenon/example/kotest/{TestNames.kt,XenonReporter.kt}`
- Test: `examples/kotest-appium/src/test/kotlin/dev/xenon/example/kotest/{TestNamesTest.kt,XenonReporterTest.kt,ReporterWiringTest.kt}`

**Interfaces:**

- Produces:
  - `fun testId(specClass: String, path: List<String>): String`
  - `fun suiteName(simpleName: String): String`
  - `fun cut(text: String, max: Int): String`
  - `fun interface ScriptSender { fun send(script: String, args: Map<String, String>) }`
  - `class XenonReporter(sender: () -> ScriptSender?, secret: String? = null, warn: (String) -> Unit = System.err::println) : BeforeEachListener, AfterEachListener, AfterContainerListener, IgnoredTestListener`
  - inside it, `internal fun start(key: Any, testCase: String, suite: String)` and `internal fun end(key: Any, status: String, message: String?)`
  - `internal fun verdictOf(result: TestResult): Pair<String, String?>` (`TestResult` is `io.kotest.engine.test.TestResult`)

Behaviour:

- `path` is each ancestor from the root to the test as `(name.prefix ?: "") + name.name`, found by walking `testCase.parent` (do not use `descriptor`).
- Id is `<specClass>#<path joined by one space>`; whitespace runs become one space, control characters go, then trim and cut to 512.
- Message is the error's `message`, else its `toString()`, cut to 4000; for a skipped test, the reason.
- `beforeEach`/`afterEach` start and end a leaf. `ignoredTest` on a `TestType.Test` starts it and ends it `skipped`. `afterContainer` with an error or failure starts and ends the container's path as `failed`.
- A `null` sender (no session yet) does nothing, silently.
- `end` does nothing unless `start` for the same key succeeded.
- A sender's exception is caught. The warning is `xenon: <startTest|endTest> was not recorded: <first line, at most 200 characters>`, with `secret` replaced by `***`.
- Scripts and arguments: `"xenon: startTest"` with `testCase`, `suite`; `"xenon: endTest"` with `status` and, when present, `message`.

- [ ] **Step 1: Write the failing tests**

```kotlin
// TestNamesTest
testId("a.BSpec", listOf("Given: a user", "When: they search", "Then: it lists")) shouldBe
    "a.BSpec#Given: a user When: they search Then: it lists"
testId("a.BSpec", listOf("Given: two\n\tlines\u0000")) shouldBe "a.BSpec#Given: two lines"
testId("a.BSpec", listOf("x".repeat(600))).length shouldBe 512
cut("ab😀", 3) shouldBe "ab"
suiteName("S".repeat(250)).length shouldBe 200

// XenonReporterTest: `sent` records (script, args); `warnings` records warn lines
verdictOf(TestResult.Success(Duration.ZERO)) shouldBe ("passed" to null)
verdictOf(TestResult.Failure(Duration.ZERO, AssertionError("no"))) shouldBe ("failed" to "no")
verdictOf(TestResult.Error(Duration.ZERO, IllegalStateException())) shouldBe
    ("failed" to "java.lang.IllegalStateException")
verdictOf(TestResult.Ignored("later")) shouldBe ("skipped" to "later")

reporter.start(k, "id", "S"); reporter.end(k, "failed", "m".repeat(5000))
sent[0] shouldBe ("xenon: startTest" to mapOf("testCase" to "id", "suite" to "S"))
sent[1].second["message"]!!.length shouldBe 4000

// sender throws RuntimeException("session gone key-123\nstack"), secret = "key-123"
shouldNotThrowAny { reporter.start(k, "id", "S"); reporter.end(k, "passed", null) }
warnings shouldBe listOf("xenon: startTest was not recorded: session gone ***")
// and the sender was called once: no endTest after a failed startTest

// null sender: nothing sent, no warnings
```

- [ ] **Step 2: Run them**

Run: `gradle -p examples/kotest-appium test` → FAIL, unresolved references.

- [ ] **Step 3: Implement the interfaces above**

- [ ] **Step 4: Write the wiring test**

`ReporterWiringTest : BehaviorSpec`, registering the reporter with `extension(...)` and a recording sender. Two `Given`s, each with `When("run")` and `Then("lists results")`; the first `When` then also has `Then("!not yet")`. In `afterSpec` assert that the started ids are exactly, in this order, `dev.xenon.example.kotest.ReporterWiringTest#` followed by `Given: first search When: run Then: lists results`, `Given: first search When: run Then: not yet`, `Given: second search When: run Then: lists results`; that the end statuses are `passed`, `skipped`, `passed`; and so that nothing was reported for a container.

- [ ] **Step 5: Prove the assertion can fail**

Change one expected id, run, expect BUILD FAILED; put it back, run, expect BUILD SUCCESSFUL. A failure in `afterSpec` that does not fail the build means the test is worthless: stop and report.

- [ ] **Step 6: Commit** `feat(examples): report kotest results to xenon`

---

### Task 3: Settings and session

**Files:**

- Create: `examples/kotest-appium/src/main/kotlin/dev/xenon/example/kotest/XenonSession.kt`
- Test: `examples/kotest-appium/src/test/kotlin/dev/xenon/example/kotest/XenonSessionTest.kt`

**Interfaces:**

- Consumes: `ScriptSender`.
- Produces:
  - `class XenonConfig(val webDriverUrl: URI, val apiKey: String, val build: String)`, with `toString()` that omits the key
  - `XenonConfig.fromEnv(env: Map<String, String> = System.getenv()): XenonConfig`
  - `fun androidSession(config: XenonConfig, options: UiAutomator2Options): AndroidDriver`
  - `fun AppiumDriver.scriptSender(): ScriptSender` (calls `executeScript(script, args)`)

Behaviour: `webDriverUrl` is the Hub's scheme, host and port plus `/wd/hub`. Missing `XENON_HUB_URL` or `XENON_API_KEY` throws `IllegalStateException` naming the variable. A blank or unset `XENON_BUILD` is `local-yyyyMMdd-HHmmss`, computed once per JVM. `androidSession` uses `AppiumClientConfig` with `authenticateAs(UsernameAndPassword("xenon", apiKey))`, a 10 minute read timeout (the create may queue), and sets `xenon:build`.

- [ ] **Step 1: Write the failing tests**

```kotlin
val env = mapOf("XENON_HUB_URL" to "http://hub:4723/", "XENON_API_KEY" to "key-123")
XenonConfig.fromEnv(env).webDriverUrl shouldBe URI("http://hub:4723/wd/hub")
XenonConfig.fromEnv(env).build shouldBe XenonConfig.fromEnv(env).build
XenonConfig.fromEnv(env).toString() shouldNotContain "key-123"
shouldThrow<IllegalStateException> { XenonConfig.fromEnv(emptyMap()) }.message shouldContain "XENON_HUB_URL"
for (bad in listOf("http://u:key-123@hub", "http://hub/x", "http://hub?k=key-123", "hub:4723"))
    shouldThrow<IllegalStateException> { XenonConfig.fromEnv(env + ("XENON_HUB_URL" to bad)) }
        .message shouldNotContain "key-123"
```

Header test: a JDK `com.sun.net.httpserver.HttpServer` on `127.0.0.1:0` records each request and answers 500 with a WebDriver error body. `androidSession` must throw; the first request's path is `/wd/hub/session`, its `Authorization` is `Basic ` + base64 of `xenon:key-123`, its URI and the exception's `stackTraceToString()` do not contain `key-123`, and the body contains `"xenon:build"`.

- [ ] **Step 2: Run** → FAIL, unresolved references.

- [ ] **Step 3: Implement**

If the first request carries no `Authorization` header, send `X-Xenon-API-Key` through an HTTP filter on the client config instead, change the header assertion to match, and change the design's "Basic password" line.

- [ ] **Step 4: Run** → BUILD SUCCESSFUL.

- [ ] **Step 5: Commit** `feat(examples): xenon session setup for the kotest example`

---

### Task 4: Sample, docs, real run

**Files:**

- Create: `examples/kotest-appium/src/deviceTest/kotlin/dev/xenon/example/kotest/SettingsSpec.kt`
- Create: `examples/kotest-appium/README.md`
- Modify: `AGENTS.md` (path table, after `examples/xenon-tests`)

**Interfaces:**

- Consumes: `XenonConfig.fromEnv()`, `androidSession`, `scriptSender`, `XenonReporter`.

- [ ] **Step 1: Write the sample**

`SettingsSpec : BehaviorSpec`: driver created in `beforeSpec`, `quit()` in `afterSpec` (it must run when tests fail, or the lease is held until it expires). Reporter built with `{ driver?.scriptSender() }` and `secret = config.apiKey`. `appPackage` `com.android.settings`, `appActivity` `.Settings`. Two `Given`s with passing `Then`s (the current package is `com.android.settings`) and one `Then("!…")`.

- [ ] **Step 2: Write the README and the AGENTS.md row**

README: the three variables, `gradle -p examples/kotest-appium test`, `gradle -p examples/kotest-appium deviceTest`, what to copy, and the design's known limits. AGENTS.md row: `examples/kotest-appium` — "Kotest example that reports test cases to the Hub (Kotlin); `gradle -p examples/kotest-appium test`".

- [ ] **Step 3: Compile**

Run: `gradle -p examples/kotest-appium test compileDeviceTestKotlin` → BUILD SUCCESSFUL.

- [ ] **Step 4: Run on a real phone**

Needs a running Hub and Node, an Android phone (a Galaxy S9+ was attached on 2026-12-07) and an API key the user puts in the environment. **Ask before running:** ending a lease clears third-party apps' data unless the Node runs with `XENON_CLEANUP_KEEP='*'`; confirm that setting on this Node. Use the Hub's plain-HTTP port if Java does not trust the local certificate.

Run: `XENON_BUILD=kotest-example-1 gradle -p examples/kotest-appium deviceTest`
Expected: BUILD SUCCESSFUL, and `GET /xenon/api/v1/builds/test-cases?name=kotest-example-1` lists the tests by full path with `passed`, `passed`, `skipped`.

Then make one `Then` fail, run under `kotest-example-2`, and check that test is `failed` and its session ended failed; put it back.

If it cannot be run, say so in the PR.

- [ ] **Step 5: Commit** `docs(examples): kotest example sample and readme`

- [ ] **Step 6: Review and pull request**

Run `/code-review`, fix what it finds, push `rb/kotest-example` and open a PR against `main`.
