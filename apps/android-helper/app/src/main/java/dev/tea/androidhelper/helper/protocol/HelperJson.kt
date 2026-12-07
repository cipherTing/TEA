@file:OptIn(ExperimentalSerializationApi::class)

package dev.tea.androidhelper.helper.protocol

import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.json.Json

/**
 * The single JSON instance for the helper wire contract.
 *
 * - [Json.Builder.encodeDefaults] keeps default values on the wire (e.g. `"ok":true`),
 *   which the response shapes rely on.
 * - [Json.Builder.explicitNulls] off: null optionals stay absent
 *   (e.g. the screenshot error body keeps `{"ok":false,"error":{"code":"screenshot_failed"}}`).
 * - [Json.Builder.decodeEnumsCaseInsensitive] keeps the previously lenient decoding of
 *   key and match-mode names (`"BACK"` == `"back"`).
 * - [Json.Builder.ignoreUnknownKeys] on: a newer caller that adds an optional field must not
 *   break an older helper; the command is still understood, the extra key is dropped.
 */
val HelperJson: Json = Json {
    encodeDefaults = true
    explicitNulls = false
    classDiscriminator = "type"
    decodeEnumsCaseInsensitive = true
    ignoreUnknownKeys = true
}
