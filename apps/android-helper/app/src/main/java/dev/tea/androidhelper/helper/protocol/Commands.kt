package dev.tea.androidhelper.helper.protocol

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class ElementSelector(
    val id: String? = null,
    val text: String? = null,
    val label: String? = null,
    @SerialName("element_type") val elementType: String? = null,
    @SerialName("anchor_text") val anchorText: String? = null,
    val index: Int? = null,
    @SerialName("match_mode") val matchMode: MatchMode? = null,
    @SerialName("include_system_ui") val includeSystemUi: Boolean = false,
)

/** How selector values are compared against node attributes. */
@Serializable
enum class MatchMode {
    @SerialName("exact")
    EXACT,

    @SerialName("contains")
    CONTAINS,

    @SerialName("regex")
    REGEX,
}

/** The closed set of commands the helper accepts; execution dispatch happens in [HelperCommandExecutor]. */
sealed interface HelperCommand {

    data object Landing : HelperCommand

    /** Resolve a selector or component ref in the live accessibility hierarchy, then tap its center. */
    @Serializable
    data class ClickElement(
        val selector: ElementSelector? = null,
        val ref: String? = null,
        @SerialName("include_system_ui") val includeSystemUi: Boolean? = null,
        @SerialName("timeout_ms") val timeoutMs: Long? = null,
        @SerialName("offset_x") val offsetX: Float? = null,
        @SerialName("offset_y") val offsetY: Float? = null,
    ) : HelperCommand

    /** Explicit whole-screen coordinate click or long press. */
    @Serializable
    data class ClickScreen(
        val x: Float,
        val y: Float,
        val unit: String? = null,
        val description: String,
        @SerialName("duration_ms") val durationMs: Long? = null,
        @SerialName("expected_width") val expectedWidth: Int? = null,
        @SerialName("expected_height") val expectedHeight: Int? = null,
    ) : HelperCommand

    /** Selector- or ref-based long press. */
    @Serializable
    data class LongPressElement(
        val selector: ElementSelector? = null,
        val ref: String? = null,
        @SerialName("include_system_ui") val includeSystemUi: Boolean? = null,
        @SerialName("duration_ms") val durationMs: Long? = null,
        @SerialName("timeout_ms") val timeoutMs: Long? = null,
        @SerialName("offset_x") val offsetX: Float? = null,
        @SerialName("offset_y") val offsetY: Float? = null,
    ) : HelperCommand

    /** Resolve a component ref or selector into live clipped physical pixel bounds. */
    @Serializable
    data class ResolveTarget(
        val ref: String? = null,
        val selector: ElementSelector? = null,
        @SerialName("include_system_ui") val includeSystemUi: Boolean? = null,
    ) : HelperCommand

    /** Explicit two-point swipe, zero-inertia scroll (`hold_end=true`), or hold-and-drag (`hold_start_ms > 0`) in physical pixels. */
    @Serializable
    data class Swipe(
        val x1: Float,
        val y1: Float,
        val x2: Float,
        val y2: Float,
        val duration: Long? = null,
        @SerialName("hold_end") val holdEnd: Boolean = false,
        @SerialName("hold_start_ms") val holdStartMs: Long? = null,
        @SerialName("hold_end_ms") val holdEndMs: Long? = null,
    ) : HelperCommand

    /** Set (or append) text on the currently focused editable field. */
    @Serializable
    data class SetText(
        val text: String,
        val append: Boolean = false,
    ) : HelperCommand

    @Serializable
    data class KeyPress(
        val key: KeyName,
        val count: Int = 1,
    ) : HelperCommand

    /** Stage [text] on the device clipboard without invoking paste or UI fallback actions. */
    @Serializable
    data class SetClipboard(val text: String) : HelperCommand

    data class DumpTree(
        val includeSystem: Boolean = false,
        val includeInvisible: Boolean = false,
        val windowFilter: Set<String>? = null,
    ) : HelperCommand

    data class Screenshot(val quality: Int = 82) : HelperCommand

    /** Read-only: all installed applications, with display labels when available. */
    data object ListApps : HelperCommand

    /** Read keyboard visibility and drain newly arrived transient messages. */
    data object PollState : HelperCommand

    /** Event-driven wait for a matching transient feedback event (toast or notification). */
    @Serializable
    data class WaitTransient(
        val text: String,
        @SerialName("match_mode") val matchMode: MatchMode? = null,
        @SerialName("timeout_ms") val timeoutMs: Long? = null,
    ) : HelperCommand

    /** Mark a host-dispatched action boundary so subsequent wait_transient ignores older events. */
    data object MarkActionBoundary : HelperCommand
}

/** Keys the helper can press; wire values are lowercase. */
@Serializable
enum class KeyName {
    @SerialName("home")
    HOME,

    @SerialName("back")
    BACK,

    @SerialName("recents")
    RECENTS,

    @SerialName("notifications")
    NOTIFICATIONS,
}
