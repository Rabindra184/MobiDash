package dev.xenon.example.kotest

import io.appium.java_client.android.AndroidDriver
import io.appium.java_client.android.options.UiAutomator2Options
import io.kotest.core.spec.style.BehaviorSpec
import io.kotest.matchers.shouldBe

private const val SETTINGS = "com.android.settings"

/** The sample: opens the Android Settings app on a phone of the lab. */
class SettingsSpec : BehaviorSpec({
    val config = XenonConfig.fromEnv()
    var driver: AndroidDriver? = null

    // One reporter per spec, on the spec's own session.
    extension(XenonReporter({ driver?.scriptSender() }, config.apiKey))

    beforeSpec {
        driver = androidSession(
            config,
            UiAutomator2Options().setAppPackage(SETTINGS).setAppActivity(".Settings"),
        )
    }

    // Runs when tests fail too: the phone is released at once.
    afterSpec {
        driver?.quit()
        driver = null
    }

    Given("the Settings app") {
        When("it has opened") {
            Then("it is in front") {
                driver!!.currentPackage shouldBe SETTINGS
            }
            Then("!it can be searched") {
                // Skipped on purpose, to show how a skipped test is reported.
            }
        }
        When("the screen is read") {
            Then("it shows the app's own views") {
                driver!!.pageSource!!.contains("package=\"$SETTINGS\"") shouldBe true
            }
        }
    }
})
