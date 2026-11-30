// No dependencies on purpose: the question is what the platform alone can do.
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "dev.xenon.spike.vpnshaping"
    compileSdk = 34

    defaultConfig {
        applicationId = "dev.xenon.spike.vpnshaping"
        minSdk = 26
        // 33: no foreground-service type needed; enough for Android 10 and 13.
        targetSdk = 33
        versionCode = 1
        versionName = "0.0.1"
    }
    // A second package, installed only on the emulator, plays "another VPN app".
    flavorDimensions += "role"
    productFlavors {
        create("spike") { dimension = "role" }
        create("other") {
            dimension = "role"
            applicationIdSuffix = ".other"
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}
