package dev.xenon.example.kotest

/** The Hub's limits on what `xenon: startTest` and `xenon: endTest` carry. */
private const val TEST_ID_MAX = 512
private const val SUITE_MAX = 200

private val WHITESPACE = Regex("\\s+")
private val CONTROL = Regex("\\p{Cntrl}")

/** One line without control characters: the Hub refuses a name holding NUL. */
private fun label(text: String): String =
    text.replace(WHITESPACE, " ").replace(CONTROL, "").trim()

/** The first [max] characters of [text], never splitting a surrogate pair. */
fun cut(text: String, max: Int): String {
    if (text.length <= max) return text
    return text.substring(0, if (text[max - 1].isHighSurrogate()) max - 1 else max)
}

/**
 * The id a test has on the Hub: the spec class and the full [path] from the outermost block to the
 * test, so that two `Then`s with the same words under different `Given`s stay two tests.
 */
fun testId(specClass: String, path: List<String>): String =
    cut(label("$specClass#${path.joinToString(" ")}"), TEST_ID_MAX)

/** The suite a test is shown under. */
fun suiteName(simpleName: String): String = cut(label(simpleName), SUITE_MAX)
