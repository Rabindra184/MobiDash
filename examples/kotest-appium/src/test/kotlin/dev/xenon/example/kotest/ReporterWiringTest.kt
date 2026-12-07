// The launcher is Kotest's own, not a public API: an upgrade of Kotest may need a change here.
@file:OptIn(io.kotest.common.KotestInternal::class)

package dev.xenon.example.kotest

import io.kotest.core.Tag
import io.kotest.core.spec.Spec
import io.kotest.core.spec.SpecRef
import io.kotest.core.spec.style.BehaviorSpec
import io.kotest.core.spec.style.FunSpec
import io.kotest.core.test.Enabled
import io.kotest.datatest.withData
import io.kotest.engine.TestEngineLauncher
import io.kotest.engine.tags.TagExpression
import io.kotest.matchers.shouldBe

private object Slow : Tag()

/** What the Hub was told, as `path of the test` to `verdict`. */
private class Hub {
    val verdicts = mutableListOf<Pair<String, String>>()
    private var open = ""
    val reporter = XenonReporter({
        ScriptSender { script, args ->
            if (script == "xenon: startTest") open = args.getValue("testCase").substringAfter('#')
            else verdicts += open to args.getValue("status")
        }
    })
}

/** Runs a spec of its own through the real engine, so that its failures do not fail this build. */
private suspend fun run(spec: Spec, tags: String? = null) {
    var launcher = TestEngineLauncher().withSpecRefs(SpecRef.Function({ spec }, spec::class))
    if (tags != null) launcher = launcher.withTagExpression(TagExpression(tags))
    launcher.execute()
}

/** Fails if Kotest stops calling what the reporter relies on. */
class ReporterWiringTest : FunSpec({
    test("each test is reported under its full path, skipped ones too") {
        val hub = Hub()
        run(object : BehaviorSpec({
            extension(hub.reporter)
            Given("first search") {
                When("run") {
                    Then("lists results") {}
                    Then("!not yet") {}
                    xThen("later") {}
                    Then("off").config(enabled = false) {}
                }
            }
            Given("second search") {
                When("run") { Then("lists results") { throw AssertionError("none") } }
            }
        }) {})

        hub.verdicts shouldBe listOf(
            "Given: first search When: run Then: lists results" to "passed",
            "Given: first search When: run Then: not yet" to "skipped",
            "Given: first search When: run Then: later" to "skipped",
            "Given: first search When: run Then: off" to "skipped",
            "Given: second search When: run Then: lists results" to "failed",
        )
    }

    test("a hook of the suite that throws after the test makes the verdict failed") {
        val hub = Hub()
        run(object : BehaviorSpec({
            extension(hub.reporter)
            afterEach { error("crash dialog") }
            Given("g") { Then("t") {} }
        }) {})

        hub.verdicts shouldBe listOf("Given: g Then: t" to "failed")
    }

    test("a block that throws is a failed test under its own path, and only that block") {
        val hub = Hub()
        run(object : BehaviorSpec({
            extension(hub.reporter)
            Given("g") { When("setup breaks") { error("boom") } }
        }) {})

        hub.verdicts shouldBe listOf("Given: g When: setup breaks" to "failed")
    }

    test("each row of a data test is a test of its own, passed or failed") {
        val hub = Hub()
        run(object : FunSpec({
            extension(hub.reporter)
            context("sums") {
                withData("one", "two") { if (it == "two") throw AssertionError("wrong") }
            }
        }) {})

        hub.verdicts.map { (id, status) -> id.substringAfter("sums ") to status } shouldBe
            listOf("one" to "passed", "two" to "failed")
    }

    test("a skip decided by the spec's config is reported") {
        val hub = Hub()
        run(object : BehaviorSpec({
            extension(hub.reporter)
            Given("g") {
                Then("if").config(enabledIf = { false }) {}
                Then("why").config(enabledOrReasonIf = { Enabled.disabled("not today") }) {}
            }
        }) {})

        hub.verdicts shouldBe listOf(
            "Given: g Then: if" to "skipped",
            "Given: g Then: why" to "skipped",
        )
    }

    test("a test left out by focus is not reported, whatever words its name holds") {
        val hub = Hub()
        run(object : FunSpec({
            extension(hub.reporter)
            test("f:focused") {}
            test("value saved in config") {}
        }) {})

        hub.verdicts.map { it.second } shouldBe listOf("passed")
    }

    test("a test left out by a tag filter is not reported, so it cannot hide an earlier verdict") {
        val hub = Hub()
        run(
            object : BehaviorSpec({
                extension(hub.reporter)
                Given("g") {
                    Then("slow").config(tags = setOf(Slow)) {}
                    Then("quick") {}
                }
            }) {},
            tags = "!Slow",
        )

        hub.verdicts shouldBe listOf("Given: g Then: quick" to "passed")
    }
})
