package dev.tea.androidhelper.helper

internal data class WindowSnapshot(
    val id: Int,
    val layer: Int,
    val bounds: BoundsBox,
    val isInputMethod: Boolean = false,
    val isSystemWindow: Boolean = false,
    val isAccessibilityOverlay: Boolean = false,
    val isFocusedOrActive: Boolean = false,
    val title: String? = null,
    val packageName: String? = null,
)

internal data class OcclusionFinding(
    val isKeyboard: Boolean,
    val occluderLabel: String,
    val occluderBounds: BoundsBox,
)

internal sealed interface TargetTapResolution {
    data class TapPoint(val x: Float, val y: Float) : TargetTapResolution
    data class Occluded(val finding: OcclusionFinding) : TargetTapResolution
    data class InvalidPoint(val reason: String) : TargetTapResolution
    data class DisplayMetricsUnavailable(val reason: String) : TargetTapResolution
}

/**
 * Pure cross-window occlusion detector evaluated at the target's center (plus optional pixel offset)
 * before dispatching taps. Ignores unfocused/inactive system windows, accessibility overlays,
 * helper windows, and unfocused fullscreen overlays, while rejecting targets covered by a
 * higher-layer soft keyboard, higher-layer app overlays, or higher-layer focused/active system
 * windows (e.g. expanded notification shade or system dialogs).
 */
internal object ClickOcclusionGuard {
    fun resolveTapTarget(
        targetBounds: BoundsBox,
        targetWindowId: Int?,
        targetWindowLayer: Int?,
        targetIsInputMethod: Boolean,
        windows: List<WindowSnapshot>,
        helperPackage: String,
        screenWidth: Int,
        screenHeight: Int,
        offsetX: Float = 0f,
        offsetY: Float = 0f,
    ): TargetTapResolution {
        if (!offsetX.isFinite() || !offsetY.isFinite()) {
            return TargetTapResolution.InvalidPoint("offset_x and offset_y must be finite numbers.")
        }
        val baseX: Float
        val baseY: Float
        if (targetBounds.isEmpty) {
            baseX = targetBounds.left.toFloat()
            baseY = targetBounds.top.toFloat()
        } else {
            baseX = ((targetBounds.left + targetBounds.right) / 2f)
                .coerceIn(targetBounds.left.toFloat(), (targetBounds.right - 1).toFloat())
            baseY = ((targetBounds.top + targetBounds.bottom) / 2f)
                .coerceIn(targetBounds.top.toFloat(), (targetBounds.bottom - 1).toFloat())
        }
        val tapX = baseX + offsetX
        val tapY = baseY + offsetY
        if (offsetX != 0f || offsetY != 0f) {
            if (screenWidth <= 0 || screenHeight <= 0) {
                return TargetTapResolution.DisplayMetricsUnavailable("Physical display dimensions unavailable for click offset.")
            }
            if (tapX < 0f || tapY < 0f || tapX >= screenWidth || tapY >= screenHeight) {
                val px = kotlin.math.floor(tapX.toDouble()).toInt()
                val py = kotlin.math.floor(tapY.toDouble()).toInt()
                return TargetTapResolution.InvalidPoint(
                    "Offset click point ($px,$py) is outside ${screenWidth}x${screenHeight} pixels.",
                )
            }
        }
        if (targetBounds.isEmpty) {
            return TargetTapResolution.TapPoint(tapX, tapY)
        }

        val activeUpperWindows = collectActiveUpperWindows(
            targetWindowId = targetWindowId,
            targetWindowLayer = targetWindowLayer,
            windows = windows,
            helperPackage = helperPackage,
            screenWidth = screenWidth,
            screenHeight = screenHeight,
        )

        val finding = findOccluderInSorted(
            tapX = tapX.toInt(),
            tapY = tapY.toInt(),
            targetIsInputMethod = targetIsInputMethod,
            sortedUpperWindows = activeUpperWindows,
        )
        return if (finding != null) {
            TargetTapResolution.Occluded(finding)
        } else {
            TargetTapResolution.TapPoint(tapX, tapY)
        }
    }

    private fun collectActiveUpperWindows(
        targetWindowId: Int?,
        targetWindowLayer: Int?,
        windows: List<WindowSnapshot>,
        helperPackage: String,
        screenWidth: Int,
        screenHeight: Int,
    ): List<WindowSnapshot> {
        if (windows.isEmpty()) return emptyList()
        return windows
            .asSequence()
            .filter { win ->
                if (targetWindowId != null && win.id == targetWindowId) return@filter false
                if (win.packageName == helperPackage) return@filter false
                if (win.isAccessibilityOverlay) return@filter false
                if (win.bounds.isEmpty) return@filter false
                if (targetWindowLayer == null || win.layer <= targetWindowLayer) return@filter false
                if (win.isInputMethod) return@filter true
                if (win.isSystemWindow && !win.isFocusedOrActive) return@filter false
                val w = win.bounds.width
                val h = win.bounds.height
                val isFullScreen = screenWidth > 0 && screenHeight > 0 &&
                    w >= screenWidth * 0.95 && h >= screenHeight * 0.95
                !(isFullScreen && !win.isFocusedOrActive)
            }
            .sortedByDescending { it.layer }
            .toList()
    }

    private fun findOccluderInSorted(
        tapX: Int,
        tapY: Int,
        targetIsInputMethod: Boolean,
        sortedUpperWindows: List<WindowSnapshot>,
    ): OcclusionFinding? {
        for (win in sortedUpperWindows) {
            if (!containsPoint(win.bounds, tapX, tapY)) continue
            if (win.isInputMethod) {
                if (!targetIsInputMethod) {
                    return OcclusionFinding(
                        isKeyboard = true,
                        occluderLabel = "soft keyboard",
                        occluderBounds = win.bounds,
                    )
                }
                continue
            }
            return toFinding(win)
        }
        return null
    }

    private fun toFinding(win: WindowSnapshot): OcclusionFinding {
        val cleanTitle = win.title?.trim()?.takeIf { it.isNotEmpty() }
        val cleanPkg = win.packageName?.trim()?.takeIf { it.isNotEmpty() }
        val label = when {
            cleanTitle != null && cleanPkg != null -> "$cleanTitle ($cleanPkg)"
            cleanTitle != null -> cleanTitle
            cleanPkg != null -> "upper window ($cleanPkg)"
            else -> "upper overlay window"
        }
        return OcclusionFinding(
            isKeyboard = false,
            occluderLabel = label,
            occluderBounds = win.bounds,
        )
    }

    private fun containsPoint(bounds: BoundsBox, x: Int, y: Int): Boolean =
        !bounds.isEmpty && x in bounds.left until bounds.right && y in bounds.top until bounds.bottom
}
