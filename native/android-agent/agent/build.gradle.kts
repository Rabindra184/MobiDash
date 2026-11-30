// Xenon Android agent (ADR-0009): an instrumentation APK whose single long-running test serves the
// Xenon agent protocol on a device port. Build: `gradle -p native/android-agent assembleDebug
// assembleDebugAndroidTest`; the Node installs both APKs and starts it with `am instrument`.
//
// The main APK also carries on-phone network shaping (ADR-0049): a VpnService whose engine is the
// Rust crate `crates/xenon-shaper`, built here by `cargo ndk` into libxenon_shaper.so. That needs
// cargo-ndk, NDK 27.1.12297006 and the Rust targets aarch64-linux-android and
// x86_64-linux-android (`-PxenonShaperAbis=arm64-v8a` builds one). `-PxenonShaper=none` builds an
// APK without it; the Node then advertises no shaping for real phones.
//
// Node releases carry both APKs (ADR-0021): release.yml builds them once, signed with the key in
// XENON_AGENT_KEYSTORE when the release has one.
import org.gradle.api.GradleException

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val shaperOff = providers.gradleProperty("xenonShaper").orNull == "none"
val shaperAbis = providers.gradleProperty("xenonShaperAbis").orNull?.split(',')?.map { it.trim() }
    ?: listOf("arm64-v8a", "x86_64")
val shaperOut = layout.buildDirectory.dir("shaper/jniLibs")
val repoRoot = rootDir.parentFile.parentFile

android {
    namespace = "dev.xenon.agent"
    compileSdk = 34
    ndkVersion = "27.1.12297006"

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
    // Releases sign with one stable key (XENON_AGENT_KEYSTORE and its passwords, from a CI
    // secret), so an upgraded agent installs over the old one. Still the debug build type: the
    // Node looks for agent-debug*.apk, and the androidTest APK is built against debug only.
    // Without the key each machine signs with its own debug key, and the Node uninstalls an
    // agent signed differently before installing its own (android_agent.rs).
    // An unset CI secret arrives as an empty string, not as a missing variable.
    fun env(name: String) = System.getenv(name)?.takeIf { it.isNotEmpty() }
    val keystore = env("XENON_AGENT_KEYSTORE")?.takeIf { it.isNotBlank() }
    if (keystore != null) {
        val stable = signingConfigs.create("xenonStable") {
            storeFile = file(keystore)
            storePassword = env("XENON_AGENT_KEYSTORE_PASSWORD")
            keyAlias = env("XENON_AGENT_KEY_ALIAS")
            keyPassword = env("XENON_AGENT_KEY_PASSWORD") ?: env("XENON_AGENT_KEYSTORE_PASSWORD")
        }
        buildTypes.getByName("debug").signingConfig = stable
    }
    // Only with the shaper on: a .so left from an earlier build must not ship without it.
    if (!shaperOff) sourceSets["main"].jniLibs.srcDir(shaperOut)
    // Stored uncompressed and page-aligned (minSdk 26): the .so is mapped from the APK.
    packaging {
        jniLibs.useLegacyPackaging = false
    }
}

val buildShaper by tasks.registering(Exec::class) {
    description = "Builds libxenon_shaper.so for the agent with cargo ndk (ADR-0049)."
    onlyIf { !shaperOff }
    val ndk = android.ndkDirectory
    val out = shaperOut.get().asFile
    workingDir = repoRoot
    environment("ANDROID_NDK_HOME", ndk.absolutePath)
    val args = mutableListOf("cargo", "ndk")
    shaperAbis.forEach { args += listOf("-t", it) }
    args += listOf("-o", out.absolutePath, "build", "--locked", "-p", "xenon-shaper", "--profile", "android-shaper")
    commandLine(args)
    inputs.dir(repoRoot.resolve("crates/xenon-shaper/src"))
    inputs.file(repoRoot.resolve("crates/xenon-shaper/Cargo.toml"))
    inputs.file(repoRoot.resolve("Cargo.lock"))
    outputs.dir(out)
    doFirst {
        // Fail loudly, never quietly build an APK without shaping.
        val probe = ProcessBuilder("cargo", "ndk", "--version").redirectErrorStream(true)
        val ok = try {
            probe.start().waitFor() == 0
        } catch (_: Exception) {
            false
        }
        if (!ok) {
            throw GradleException(
                "On-phone shaping needs cargo-ndk (cargo install cargo-ndk), NDK 27.1.12297006 and " +
                    "the Rust Android targets; or build without it: -PxenonShaper=none",
            )
        }
        out.deleteRecursively()
    }
}

tasks.configureEach {
    if (name.startsWith("merge") && name.endsWith("JniLibFolders")) dependsOn(buildShaper)
}

dependencies {
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test.uiautomator:uiautomator:2.3.0")
}
