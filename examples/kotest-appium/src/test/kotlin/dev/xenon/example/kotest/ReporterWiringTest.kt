package dev.xenon.example.kotest

import io.kotest.core.spec.style.BehaviorSpec
import io.kotest.core.test.TestCase
import io.kotest.engine.test.TestResult
import io.kotest.matchers.shouldBe
import kotlin.time.Duration

private const val SPEC = "dev.xenon.example.kotest.ReporterWiringTest"

/** Runs under the real engine, so it fails if Kotest stops calling a hook the reporter needs. */
class ReporterWiringTest : BehaviorSpec({
    val started = mutableListOf<String>()
    val statuses = mutableListOf<String>()
    val reporter = XenonReporter({
        ScriptSender { script, args ->
            if (script == "xenon: startTest") started += args.getValue("testCase")
            else statuses += args.getValue("status")
        }
    })
    extension(reporter)
    var block: TestCase? = null

    Given("first search") {
        When("run") {
            block = testCase
            Then("lists results") {}
            Then("!not yet") {}
        }
    }

    Given("second search") {
        When("run") {
            Then("lists results") {}
        }
    }

    afterSpec {
        started shouldBe listOf(
            "$SPEC#Given: first search When: run Then: lists results",
            "$SPEC#Given: first search When: run Then: not yet",
            "$SPEC#Given: second search When: run Then: lists results",
        )
        statuses shouldBe listOf("passed", "skipped", "passed")

        // A block that threw cannot be run here without failing the build, so the hook is called
        // with the result Kotest gives it.
        reporter.afterContainer(block!!, TestResult.Error(Duration.ZERO, IllegalStateException("boom")))
        started.last() shouldBe "$SPEC#Given: first search When: run"
        statuses.last() shouldBe "failed"
    }
})
