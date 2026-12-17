import org.gradle.api.GradleException

plugins {
  alias(libs.plugins.android.application)
  alias(libs.plugins.kotlin.serialization)
}

fun computeVersionCodeFromSemver(semver: String): Int {
    val match = Regex("""^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$""").matchEntire(semver.trim())
        ?: throw GradleException("Invalid TEA version '$semver': expected MAJOR.MINOR.PATCH.")
    val major = match.groupValues[1].toInt()
    val minor = match.groupValues[2].toInt()
    val patch = match.groupValues[3].toInt()
    if (minor > 99 || patch > 99) {
        throw GradleException("TEA version '$semver' out of range for Android versionCode (minor/patch must be 0..99).")
    }
    val code = major * 10_000 + minor * 100 + patch
    if (code <= 0 || code > 2_100_000_000) {
        throw GradleException("Computed Android versionCode $code for '$semver' must be a positive 32-bit int.")
    }
    return code
}

val teaVersionNameRaw = providers.gradleProperty("teaVersionName").orNull?.trim()
val teaVersionName = if (!teaVersionNameRaw.isNullOrEmpty()) {
    teaVersionNameRaw
} else {
    val mcpPackageJsonText = providers.fileContents(
        layout.projectDirectory.file("../../../mcp_server/package.json"),
    ).asText.orNull
    mcpPackageJsonText
        ?.let { Regex(""""version"\s*:\s*"([^"]+)"""").find(it)?.groupValues?.get(1)?.trim() }
        ?.takeIf { it.isNotEmpty() }
        ?: throw GradleException(
            "Unable to read default version from mcp_server/package.json; pass -PteaVersionName and -PteaVersionCode explicitly.",
        )
}

val teaVersionCodeRaw = providers.gradleProperty("teaVersionCode").orNull?.trim()
val teaVersionCode = if (teaVersionCodeRaw.isNullOrEmpty()) {
    computeVersionCodeFromSemver(teaVersionName)
} else {
    teaVersionCodeRaw.toIntOrNull()?.takeIf { it > 0 }
        ?: throw GradleException("Invalid -PteaVersionCode='$teaVersionCodeRaw': expected positive integer.")
}

val requireReleaseSigning =
    providers.environmentVariable("TEA_REQUIRE_RELEASE_SIGNING").orNull?.trim().equals("true", ignoreCase = true)
val keystorePath = providers.environmentVariable("ANDROID_KEYSTORE_PATH").orNull?.trim().orEmpty()
val keystorePassword = providers.environmentVariable("ANDROID_KEYSTORE_PASSWORD").orNull?.trim().orEmpty()
val keyAliasValue = providers.environmentVariable("ANDROID_KEY_ALIAS").orNull?.trim().orEmpty()
val keyPasswordValue = providers.environmentVariable("ANDROID_KEY_PASSWORD").orNull?.trim().orEmpty()

val signingEnvEntries = mapOf(
    "ANDROID_KEYSTORE_PATH" to keystorePath,
    "ANDROID_KEYSTORE_PASSWORD" to keystorePassword,
    "ANDROID_KEY_ALIAS" to keyAliasValue,
    "ANDROID_KEY_PASSWORD" to keyPasswordValue,
)
val presentSigningVars = signingEnvEntries.filterValues { it.isNotEmpty() }.keys
val missingSigningVars = signingEnvEntries.filterValues { it.isEmpty() }.keys
val hasReleaseSigning = missingSigningVars.isEmpty()

if ((requireReleaseSigning || presentSigningVars.isNotEmpty()) && !hasReleaseSigning) {
    throw GradleException(
        "Incomplete Android release signing configuration. Missing environment variable(s): " +
            missingSigningVars.joinToString(", "),
    )
}
if (hasReleaseSigning && !file(keystorePath).isFile) {
    throw GradleException("ANDROID_KEYSTORE_PATH does not point to an existing file: $keystorePath")
}

android {
    namespace = "dev.tea.androidhelper"
    compileSdk = 36
    defaultConfig {
        applicationId = "dev.tea.androidhelper"
        minSdk = 26
        targetSdk = 36
        versionCode = teaVersionCode
        versionName = teaVersionName
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(keystorePath)
                storePassword = keystorePassword
                keyAlias = keyAliasValue
                keyPassword = keyPasswordValue
            }
        }
    }

    dependenciesInfo {
        includeInApk = false
        includeInBundle = false
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            vcsInfo.include = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            // Local dev defaults to the debug keystore so `assembleRelease` stays installable;
            // CI releases set TEA_REQUIRE_RELEASE_SIGNING=true + ANDROID_KEYSTORE_* to enforce release signing.
            signingConfig = if (hasReleaseSigning) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures {
      aidl = false
      buildConfig = false
      shaders = false
    }

    packaging {
      resources {
        excludes += setOf(
          "/META-INF/{AL2.0,LGPL2.1}",
          "/META-INF/*.version",
          "/META-INF/LICENSE*",
          "/META-INF/NOTICE*",
          "DebugProbesKt.bin",
          "/kotlin/*.kotlin_builtins",
          "/kotlin/**/*.kotlin_builtins",
        )
      }
    }

    testOptions {
      unitTests.isReturnDefaultValues = true
    }
}

kotlin {
    jvmToolchain(17)
}

dependencies {
  // Helper command server (loopback only)
  implementation(libs.ktor.server.core)
  implementation(libs.ktor.server.cio)
  implementation(libs.ktor.server.content.negotiation)
  implementation(libs.ktor.server.status.pages)
  implementation(libs.ktor.serialization.kotlinx.json)
  implementation(libs.kotlinx.serialization.json)

  // Local tests: JUnit + Ktor test host
  testImplementation(libs.junit)
  testImplementation(libs.ktor.server.test.host)
}
