package dev.tea.androidhelper.helper.protocol

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** Fixed error-code set; wire values keep the current spelling. */
@Serializable
enum class ErrorCode {
    @SerialName("bad_request")
    BAD_REQUEST,

    @SerialName("invalid_argument")
    INVALID_ARGUMENT,

    @SerialName("stale_element")
    STALE_ELEMENT,

    @SerialName("no_focus")
    NO_FOCUS,

    @SerialName("not_editable")
    NOT_EDITABLE,

    @SerialName("set_text_rejected")
    SET_TEXT_REJECTED,

    @SerialName("clipboard_failed")
    CLIPBOARD_FAILED,

    @SerialName("key_failed")
    KEY_FAILED,

    @SerialName("interrupted")
    INTERRUPTED,

    @SerialName("screenshot_failed")
    SCREENSHOT_FAILED,

    @SerialName("screenshot_unsupported")
    SCREENSHOT_UNSUPPORTED,

    @SerialName("display_metrics_unavailable")
    DISPLAY_METRICS_UNAVAILABLE,

    @SerialName("no_token_set")
    NO_TOKEN_SET,

    @SerialName("unauthorized")
    UNAUTHORIZED,

    @SerialName("internal")
    INTERNAL,

    @SerialName("invalid_selector")
    INVALID_SELECTOR,

    @SerialName("element_not_found")
    ELEMENT_NOT_FOUND,

    @SerialName("element_index_out_of_range")
    ELEMENT_INDEX_OUT_OF_RANGE,

    @SerialName("target_occluded")
    TARGET_OCCLUDED,

    @SerialName("screen_geometry_changed")
    SCREEN_GEOMETRY_CHANGED,
}

@Serializable
data class ErrorInfo(val code: ErrorCode, val message: String? = null)

/** Wire error body: `{"ok":false,"error":{"code":"...","message":"..."}}`. */
@Serializable
data class ErrorResponse(val ok: Boolean = false, val error: ErrorInfo)

/** Thrown by command implementations; the server maps it to an error response in one place. */
class HelperCommandException(
    val code: ErrorCode,
    override val message: String? = null,
    cause: Throwable? = null,
) : RuntimeException(message, cause)
