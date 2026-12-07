# ServiceLoader provider used by Ktor ContentNegotiation + kotlinx.serialization JSON
-keep class io.ktor.serialization.kotlinx.json.KotlinxSerializationJsonExtensionProvider {
    <init>();
}

# Preserve @Serializable protocol DTOs, enums, and generated serializers
-keepattributes RuntimeVisibleAnnotations,AnnotationDefault,Signature,InnerClasses,EnclosingMethod
-keep class dev.tea.androidhelper.helper.protocol.** { *; }

# Desktop JVM / optional runtime classes referenced by Ktor, SLF4J, or Typesafe Config (not present on Android)
-dontwarn java.lang.management.**
-dontwarn javax.management.**
-dontwarn javax.naming.**
-dontwarn java.beans.**
-dontwarn sun.misc.**
-dontwarn org.slf4j.**
-dontwarn com.typesafe.config.**
-dontwarn io.ktor.**
-dontwarn kotlin.reflect.**
-dontwarn kotlinx.serialization.**
-dontwarn kotlinx.coroutines.**
