plugins {
    id("com.android.application")
}

android {
    namespace = "com.pharmacy.poc.scanner"
    compileSdk = 35
    buildToolsVersion = "36.0.0"

    defaultConfig {
        applicationId = "com.pharmacy.poc.scanner"
        minSdk = 24
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
        buildConfigField("String", "BUILD_LABEL", "\"P0 PUR-10/PUR-11 companion\"")
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        unitTests.all {
            it.testLogging {
                events("passed", "skipped", "failed")
            }
        }
    }
}

tasks.withType<JavaCompile>().configureEach {
    options.encoding = "UTF-8"
}

dependencies {
    // Bundled Latin text recognizer: model lives inside the APK, no Play Services,
    // no model download, works in airplane mode. Do not replace with the unbundled
    // play-services-mlkit-text-recognition artifact (that one downloads a model).
    implementation("com.google.mlkit:text-recognition:16.0.1")
    // Only used for FileProvider (camera capture output URI). No AppCompat/Compose.
    implementation("androidx.core:core:1.13.1")
    // ML Kit 16.0.1 pulls kotlin-stdlib-jdk7/jdk8 1.6.21 while androidx.core pulls
    // kotlin-stdlib 1.8.22, which produces duplicate class errors. Align them via BOM.
    implementation(platform("org.jetbrains.kotlin:kotlin-bom:1.8.22"))
    // JVM unit tests for the plain-language state/copy logic (ScannerStatesTest).
    testImplementation("junit:junit:4.13.2")
}
