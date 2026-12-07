package dev.xenon.example.kotest

import io.kotest.core.listeners.AfterContainerListener
import io.kotest.core.listeners.AfterEachListener
import io.kotest.core.listeners.BeforeEachListener
import io.kotest.core.listeners.IgnoredTestListener
import io.kotest.core.test.TestCase
import io.kotest.core.test.TestType
import io.kotest.engine.test.TestResult

private const val MESSAGE_MAX = 4000
private const val WARNING_MAX = 200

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
) : BeforeEachListener, AfterEachListener, AfterContainerListener, IgnoredTestListener {

    /** The test the Hub has open. A verdict is only ever sent for this one. */
    private var open: Any? = null

    override suspend fun beforeEach(testCase: TestCase) = start(testCase)

    override suspend fun afterEach(testCase: TestCase, result: TestResult) = end(testCase, result)

    /** A skipped test gets no `beforeEach`, so it is opened and closed here. */
    override suspend fun ignoredTest(testCase: TestCase, reason: String?) {
        if (testCase.type != TestType.Test) return
        start(testCase)
        end(testCase, "skipped", reason)
    }

    /**
     * A `Given` or `When` that threw ran none of its tests. It is reported as a failed test of its
     * own, or the Hub would show nothing wrong.
     */
    override suspend fun afterContainer(testCase: TestCase, result: TestResult) {
        if (result !is TestResult.Failure && result !is TestResult.Error) return
        start(testCase)
        end(testCase, result)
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
