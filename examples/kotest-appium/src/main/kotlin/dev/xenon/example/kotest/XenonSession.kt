package dev.xenon.example.kotest

import io.appium.java_client.AppiumClientConfig
import io.appium.java_client.AppiumDriver
import io.appium.java_client.android.AndroidDriver
import io.appium.java_client.android.options.UiAutomator2Options
import io.appium.java_client.http.Filter
import io.appium.java_client.http.HttpHandler
import java.net.URI
import java.time.Duration
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter

/** One name for the whole run, so every spec's sessions land in the same build. */
private val localBuild: String by lazy {
    "local-" + LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss"))
}

/** Where the Hub is, who is calling, and which build the sessions belong to. */
class XenonConfig(val webDriverUrl: URI, val apiKey: String, val build: String) {
    override fun toString() = "XenonConfig(webDriverUrl=$webDriverUrl, build=$build)"

    companion object {
        /**
         * Reads `XENON_HUB_URL`, `XENON_API_KEY` and `XENON_BUILD`. The key comes from the
         * environment only: a `-D` system property would be printed into the XML report.
         */
        fun fromEnv(env: Map<String, String> = System.getenv()): XenonConfig {
            fun required(name: String): String =
                env[name]?.trim()?.takeIf { it.isNotEmpty() } ?: error("Set $name")
            val url = webDriverUrl(required("XENON_HUB_URL"))
            val key = required("XENON_API_KEY")
            // The key goes into a header, and the JDK quotes a value it cannot send in its error.
            check(key.all { it in '!'..'~' }) {
                "XENON_API_KEY holds a space, a line break or another character a key never has"
            }
            return XenonConfig(
                url,
                key,
                env["XENON_BUILD"]?.trim()?.takeIf { it.isNotEmpty() } ?: localBuild,
            )
        }

        /** The value is never put into a message: someone may have pasted a key into it. */
        private fun webDriverUrl(hub: String): URI {
            val url = runCatching { URI(hub) }.getOrNull()
            check(
                url != null &&
                    url.scheme in setOf("http", "https") &&
                    url.host != null &&
                    url.rawUserInfo == null &&
                    url.rawQuery == null &&
                    url.rawFragment == null &&
                    url.rawPath in setOf("", "/"),
            ) { "XENON_HUB_URL must be http(s)://host[:port], with no user, path or query" }
            return URI(url.scheme, null, url.host, url.port, "/wd/hub", null, null)
        }
    }
}

/**
 * An Android session on the lab. The key is sent in a header, never in the address. (The client's
 * own `authenticateAs` sends nothing until it is challenged.)
 * Quit the driver when the spec ends, or the phone stays held until the lease runs out.
 */
fun androidSession(config: XenonConfig, options: UiAutomator2Options): AndroidDriver {
    options.setCapability("xenon:build", config.build)
    val client = AppiumClientConfig.defaultConfig()
        .baseUri(config.webDriverUrl)
        .withFilter(apiKeyHeader(config.apiKey))
        // The Hub holds the request while it waits for a free phone.
        .readTimeout(Duration.ofMinutes(10))
    return AndroidDriver(client, options)
}

private fun apiKeyHeader(key: String) = Filter { next ->
    HttpHandler { request -> next.execute(request.setHeader("X-Xenon-API-Key", key)) }
}

/** Reports on this session. */
fun AppiumDriver.scriptSender() = ScriptSender { script, args -> executeScript(script, args) }
