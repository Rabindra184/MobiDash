package dev.xenon.example.kotest

import io.kotest.core.spec.style.FunSpec
import io.kotest.matchers.shouldBe

class TestNamesTest : FunSpec({
    test("an id is the spec class, then the full path of the test") {
        testId("a.BSpec", listOf("Given: a user", "When: they search", "Then: it lists")) shouldBe
            "a.BSpec#Given: a user When: they search Then: it lists"
    }

    test("newlines, tabs and NUL do not reach the Hub") {
        testId("a.BSpec", listOf("Given: two\n\tlines\u0000")) shouldBe "a.BSpec#Given: two lines"
    }

    test("a long id is cut to 512 characters") {
        testId("a.BSpec", listOf("x".repeat(600))).length shouldBe 512
    }

    test("a cut never splits a surrogate pair") {
        cut("ab😀", 3) shouldBe "ab"
        cut("ab😀", 4) shouldBe "ab😀"
    }

    test("a long suite name is cut to 200 characters") {
        suiteName("S".repeat(250)).length shouldBe 200
    }
})
