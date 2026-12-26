import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Ключ подписи берётся из секретов GitHub (см. README). Без него сборка подписывается
// временным отладочным ключом — такой APK ставится, но не обновляется поверх прошлой версии.
val keystorePath: String? = System.getenv("LOCALVPN_KEYSTORE_FILE")
val hasReleaseKey = keystorePath != null && file(keystorePath).exists()
val buildNumber = System.getenv("GITHUB_RUN_NUMBER")?.toIntOrNull() ?: 1
// ID рекламного блока Яндекса: переменная YANDEX_AD_UNIT_ID в настройках GitHub (Variables).
// Без неё — тестовый блок Яндекса: реклама видна, но денег не приносит.
val yandexAdUnitId = System.getenv("YANDEX_AD_UNIT_ID")?.takeIf { it.isNotBlank() } ?: "demo-interstitial-yandex"

android {
    namespace = "app.localvpn"
    compileSdk = 36 // нужно библиотеке AmneziaWG

    defaultConfig {
        applicationId = "app.localvpn"
        minSdk = 26
        targetSdk = 36 // Android 16: Google Play Protect меньше настораживают приложения под свежий Android
        versionCode = buildNumber
        versionName = "1.0.$buildNumber"
        buildConfigField("String", "YANDEX_AD_UNIT_ID", "\"$yandexAdUnitId\"")
        // Xray-ядро содержит крупные .so; для APK оставляем 64-битный ARM (Redmi Note 13 и большинство современных телефонов)
        ndk {
            abiFilters += listOf("arm64-v8a")
        }
    }

    signingConfigs {
        create("release") {
            if (hasReleaseKey) {
                storeFile = file(keystorePath!!)
                storePassword = System.getenv("LOCALVPN_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("LOCALVPN_KEY_ALIAS") ?: "localvpn"
                keyPassword = System.getenv("LOCALVPN_KEY_PASSWORD") ?: System.getenv("LOCALVPN_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if (hasReleaseKey) signingConfigs.getByName("release") else signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
        isCoreLibraryDesugaringEnabled = true
    }
    buildFeatures {
        buildConfig = true
    }
    lint {
        checkReleaseBuilds = false
        abortOnError = false
    }
    packaging {
        jniLibs {
            // Сжимаем .so в APK: файл становится в разы меньше и реже повреждается при скачивании
            useLegacyPackaging = true
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    // AmneziaWG: WireGuard с маскировкой трафика. Обычные WireGuard-конфиги тоже работают.
    implementation("com.zaneschepke:amneziawg-android:2.3.7")
    // Движок hev-socks5-tunnel (входит в AmneziaWG): прокси-туннели на весь телефон
    implementation("com.zaneschepke:hevtunnel:1.0.1")
    // Xray-ядро для серверов из подписки INCY (VLESS/Reality и др.)
    implementation(files("libs/libv2ray.aar"))
    // SSH-прокси (тип SSH в LocalProxy): вход по паролю или ключу, каналы до сайтов
    implementation("com.github.mwiede:jsch:2.28.9")
    implementation("androidx.activity:activity-ktx:1.9.1")
    implementation("androidx.webkit:webkit:1.11.0")
    implementation("androidx.work:work-runtime:2.9.1") // фоновая проверка обновлений
    implementation("androidx.documentfile:documentfile:1.0.1") // резервная копия в папке пользователя
    implementation("com.yandex.android:mobileads:8.6.0") // реклама Рекламной сети Яндекса
    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.5")
}
