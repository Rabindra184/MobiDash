// Xenon Android agent (ADR-0009): an instrumentation APK whose single long-running test serves the
// Xenon agent protocol on a device port. Build: `gradle -p native/android-agent assembleDebug
// assembleDebugAndroidTest`; the Node installs both APKs and starts it with `am instrument`.
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "dev.xenon.agent"
    compileSdk = 34

    defaultConfig {
        applicationId = "dev.xenon.agent"
        minSdk = 26
        targetSdk = 34
        versionCode = 1
        versionName = "0.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test.uiautomator:uiautomator:2.3.0")
}
