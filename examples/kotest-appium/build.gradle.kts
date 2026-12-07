plugins {
    kotlin("jvm") version "2.3.10"
}

repositories {
    mavenCentral()
}

kotlin {
    jvmToolchain(17)
}

val kotestVersion = "6.1.4"

// The sample that needs a Hub and a phone. Not part of `check` or `build`.
val deviceTest: SourceSet by sourceSets.creating {
    compileClasspath += sourceSets.main.get().output
    runtimeClasspath += sourceSets.main.get().output
}

configurations[deviceTest.implementationConfigurationName]
    .extendsFrom(configurations.testImplementation.get())
configurations[deviceTest.runtimeOnlyConfigurationName]
    .extendsFrom(configurations.testRuntimeOnly.get())

dependencies {
    implementation("io.appium:java-client:11.0.0")
    implementation("io.kotest:kotest-framework-engine:$kotestVersion")
    testImplementation("io.kotest:kotest-runner-junit5:$kotestVersion")
    testImplementation("io.kotest:kotest-assertions-core:$kotestVersion")
}

// java-client declares a range of Selenium versions; one fixed version keeps builds repeatable.
configurations.all {
    resolutionStrategy.eachDependency {
        if (requested.group == "org.seleniumhq.selenium" && requested.name.startsWith("selenium-")) {
            useVersion("4.50.0")
        }
    }
}

tasks.withType<Test>().configureEach {
    useJUnitPlatform()
}

tasks.register<Test>("deviceTest") {
    description = "Runs the sample against a Hub and an Android phone."
    group = "verification"
    testClassesDirs = deviceTest.output.classesDirs
    classpath = deviceTest.runtimeClasspath
    // The Hub and the phone are not inputs Gradle can see: always run.
    outputs.upToDateWhen { false }
}
