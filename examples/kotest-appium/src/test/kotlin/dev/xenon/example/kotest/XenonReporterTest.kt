package dev.xenon.example.kotest

import io.kotest.assertions.throwables.shouldNotThrowAny
import io.kotest.core.spec.style.FunSpec
import io.kotest.engine.test.TestResult
import io.kotest.matchers.collections.shouldBeEmpty
import io.kotest.matchers.shouldBe
import kotlin.time.Duration

private class Recorder(private val failure: Exception? = null) : ScriptSender {
    val sent = mutableListOf<Pair<String, Map<String, String>>>()

    override fun send(script: String, args: Map<String, String>) {
        sent += script to args
        failure?.let { throw it }
    }
}

class XenonReporterTest : FunSpec({
    test("a result becomes the Hub's verdict and message") {
        verdictOf(TestResult.Success(Duration.ZERO)) shouldBe ("passed" to null)
        verdictOf(TestResult.Failure(Duration.ZERO, AssertionError("no"))) shouldBe ("failed" to "no")
        verdictOf(TestResult.Error(Duration.ZERO, IllegalStateException())) shouldBe
            ("failed" to "java.lang.IllegalStateException")
        verdictOf(TestResult.Ignored("later")) shouldBe ("skipped" to "later")
    }

    test("a test is started and ended with the Hub's scripts, the message cut to 4000") {
        val recorder = Recorder()
        val reporter = XenonReporter({ recorder })
        val key = Any()

        reporter.start(key, "id", "S")
        reporter.end(key, "failed", "m".repeat(5000))

        recorder.sent[0] shouldBe ("xenon: startTest" to mapOf("testCase" to "id", "suite" to "S"))
        recorder.sent[1].first shouldBe "xenon: endTest"
        recorder.sent[1].second["status"] shouldBe "failed"
        recorder.sent[1].second["message"]!!.length shouldBe 4000
    }

    test("a verdict without a message sends only the status") {
        val recorder = Recorder()
        val reporter = XenonReporter({ recorder })
        val key = Any()

        reporter.start(key, "id", "S")
        reporter.end(key, "passed", null)

        recorder.sent[1].second shouldBe mapOf("status" to "passed")
    }

    test("a dead session warns once without the key, and no verdict follows a failed start") {
        val recorder = Recorder(RuntimeException("session gone key-123\nstack"))
        val warnings = mutableListOf<String>()
        val reporter = XenonReporter({ recorder }, secret = "key-123", warn = { warnings += it })
        val key = Any()

        shouldNotThrowAny {
            reporter.start(key, "id", "S")
            reporter.end(key, "passed", null)
        }

        warnings shouldBe listOf("xenon: startTest was not recorded: session gone ***")
        recorder.sent.size shouldBe 1
    }

    test("a failed end warns and does not throw") {
        var calls = 0
        val sender = ScriptSender { _, _ -> if (++calls == 2) throw RuntimeException("timed out") }
        val warnings = mutableListOf<String>()
        val reporter = XenonReporter({ sender }, warn = { warnings += it })
        val key = Any()

        reporter.start(key, "id", "S")
        shouldNotThrowAny { reporter.end(key, "passed", null) }

        warnings shouldBe listOf("xenon: endTest was not recorded: timed out")
    }

    test("an end for another test than the one started sends nothing") {
        val recorder = Recorder()
        val reporter = XenonReporter({ recorder })

        reporter.start(Any(), "id", "S")
        reporter.end(Any(), "passed", null)

        recorder.sent.size shouldBe 1
    }

    test("with no session nothing is sent and nothing is warned") {
        val warnings = mutableListOf<String>()
        val reporter = XenonReporter({ null }, warn = { warnings += it })
        val key = Any()

        reporter.start(key, "id", "S")
        reporter.end(key, "passed", null)

        warnings.shouldBeEmpty()
    }
})
