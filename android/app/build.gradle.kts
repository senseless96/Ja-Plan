plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val keystore = System.getenv("KEYSTORE_FILE")
val build = System.getenv("BUILD_NUMBER")?.toIntOrNull() ?: 1

android {
    namespace = "de.senseless96.japlan"
    compileSdk = 35
    defaultConfig {
        applicationId = "de.senseless96.japlan"
        minSdk = 26
        targetSdk = 34
        versionCode = build
        versionName = "1.$build"
    }
    signingConfigs {
        if (keystore != null) create("release") {
            storeFile = file(keystore)
            storePassword = System.getenv("KEYSTORE_PASSWORD")
            keyAlias = "japlan"
            keyPassword = System.getenv("KEYSTORE_PASSWORD")
        }
    }
    buildTypes {
        release { signingConfig = signingConfigs.findByName("release") }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}
