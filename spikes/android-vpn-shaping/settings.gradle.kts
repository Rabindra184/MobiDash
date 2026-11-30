// Spike S8 (XEN-133): standalone, not part of native/android-agent. Build offline:
// `gradle -p spikes/android-vpn-shaping --offline assembleDebug` (needs ANDROID_HOME).
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "xenon-vpn-shaping-spike"
include(":app")
