package dev.xenon.example.kotest

import io.kotest.core.descriptors.Descriptor
import io.kotest.core.extensions.TestCaseExtension
import io.kotest.core.listeners.IgnoredTestListener
import io.kotest.core.test.TestCase
import io.kotest.core.test.TestType
import io.kotest.engine.test.TestResult

private const val MESSAGE_MAX = 4000
private const val WARNING_MAX = 200

private val DECLARED_REASONS = setOf(
    "Disabled by bang",
    "Disabled by xmethod",
    "Disabled by enabled flag in config",
    "Disabled by enabledIf flag in config",
)

/** Runs one of the Hub's own scripts on a session. */
fun interface ScriptSender {
    fun send(script: String, args: Map<String, String>)
}

/** A Kotest result as the Hub's verdict and message. */
internal fun verdictOf(result: TestResult): Pair<String, String?> = when (result) {
    is TestResult.Success -> "passed" to null
    is TestResult.Ignored -> "skipped" to result.reason
    is TestResult.Failure -> "failed" to messageOf(result.cause)
    is TestResult.Error -> "failed" to messageOf(result.cause)
}

private fun messageOf(error: Throwable): String = error.message ?: error.toString()

/**
 * Tells the Hub where each test of a spec starts and how it ended. Register one per spec, with the
 * spec's own session: `extension(XenonReporter({ driver?.scriptSender() }, config.apiKey))`.
 * Tests of one spec must not run at the same time.
 *
 * Reporting never changes a test's result: whatever goes wrong is a one-line warning.
 *
 * @param sender the session to report on, or null while there is none.
 * @param secret removed from warnings.
 */
class XenonReporter(
    private val sender: () -> ScriptSender?,
    private val secret: String? = null,
    private val warn: (String) -> Unit = System.err::println,
) : TestCaseExtension, IgnoredTestListener {

    /** The test the Hub has open. A verdict is only ever sent for this one. */
    private var open: Any? = null

    /** Running blocks that have been seen to hold something. */
    private val blocksWithChildren = mutableSetOf<Descriptor>()

    /**
     * Wraps a test, because only here is the result final: a hook of the suite that throws after
     * the test still turns it into a failure, which `afterEach` would not see.
     *
     * A block is reported only when it is a test itself: when it threw, so that none of its tests
     * ran and the Hub would otherwise show nothing wrong; or when it held no test, which is how
     * Kotest runs a row of `withData`. Which of the two a block is shows only after it ran, so its
     * time on the Hub is not the time it ran.
     */
    override suspend fun intercept(
        testCase: TestCase,
        execute: suspend (TestCase) -> TestResult,
    ): TestResult {
        noteChild(testCase)
        val leaf = testCase.type == TestType.Test
        if (leaf) start(testCase)
        val result = execute(testCase)
        if (leaf) {
            end(testCase, result)
        } else {
            val empty = !blocksWithChildren.remove(testCase.descriptor)
            if (empty || result is TestResult.Failure || result is TestResult.Error) {
                start(testCase)
                end(testCase, result)
            }
        }
        return result
    }

    /** A skipped test is never run, so it is opened and closed here. */
    override suspend fun ignoredTest(testCase: TestCase, reason: String?) {
        noteChild(testCase)
        if (testCase.type != TestType.Test || !skippedBySpec(testCase, reason)) return
        start(testCase)
        end(testCase, "skipped", reason)
    }

    private fun noteChild(testCase: TestCase) {
        testCase.parent?.let { blocksWithChildren += it.descriptor }
    }

    /**
     * True for a test the spec itself turns off (`!`, `xThen`, `enabled`, `enabledIf`,
     * `enabledOrReasonIf`). One left out of this run by a tag, focus or name filter is not
     * reported: in a rerun of the same build, "skipped" would replace the verdict it already has.
     *
     * Kotest's own reasons are matched whole, because other reasons quote the test's name. A reason
     * the spec wrote can say anything, so the test's own condition is asked whether it gave it.
     */
    private fun skippedBySpec(testCase: TestCase, reason: String?): Boolean {
        if (reason in DECLARED_REASONS) return true
        val condition = testCase.config?.enabledOrReasonIf ?: return false
        val own = runCatching { condition(testCase) }.getOrNull() ?: return false
        return own.isDisabled && own.reason == reason
    }

    private fun start(testCase: TestCase) {
        val path = generateSequence(testCase) { it.parent }
            .map { (it.name.prefix ?: "") + it.name.name }
            .toList()
            .asReversed()
        val spec = testCase.spec::class
        start(
            testCase,
            testId(spec.qualifiedName ?: spec.java.name, path),
            suiteName(spec.simpleName ?: spec.java.simpleName),
        )
    }

    private fun end(testCase: TestCase, result: TestResult) {
        val (status, message) = verdictOf(result)
        end(testCase, status, message)
    }

    internal fun start(key: Any, testCase: String, suite: String) {
        open = null
        if (send("startTest", mapOf("testCase" to testCase, "suite" to suite))) open = key
    }

    internal fun end(key: Any, status: String, message: String?) {
        if (open !== key) return
        open = null
        val args = mutableMapOf("status" to status)
        if (message != null) args["message"] = cut(message, MESSAGE_MAX)
        send("endTest", args)
    }

    /** True when the Hub was told. */
    private fun send(name: String, args: Map<String, String>): Boolean = try {
        val session = sender()
        session?.send("xenon: $name", args)
        session != null
    } catch (e: Exception) {
        var reason = messageOf(e).lineSequence().first()
        if (!secret.isNullOrEmpty()) reason = reason.replace(secret, "***")
        warn("xenon: $name was not recorded: ${cut(reason, WARNING_MAX)}")
        false
    }
}
