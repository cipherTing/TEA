package dev.tea.androidhelper.helper

import android.graphics.Rect
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo

/** Pure-Kotlin screen rectangle shared by tree dumping, occlusion checks, and viewport clipping. */
data class BoundsBox(val left: Int, val top: Int, val right: Int, val bottom: Int) {
    val width: Int get() = (right - left).coerceAtLeast(0)
    val height: Int get() = (bottom - top).coerceAtLeast(0)
    val isEmpty: Boolean get() = width <= 0 || height <= 0

    fun intersects(other: BoundsBox): Boolean =
        !isEmpty && !other.isEmpty &&
            maxOf(left, other.left) < minOf(right, other.right) &&
            maxOf(top, other.top) < minOf(bottom, other.bottom)

    override fun toString(): String = "[$left,$top][$right,$bottom]"

    companion object {
        val EMPTY = BoundsBox(0, 0, 0, 0)

        fun fromRect(rect: Rect): BoundsBox =
            if (rect.right < rect.left || rect.bottom < rect.top) EMPTY else BoundsBox(rect.left, rect.top, rect.right, rect.bottom)
    }
}

/**
 * Identity key for identical-bounds ghost nodes within a single window.
 * Two nodes collapse ONLY when they are in the same window, have the same widget class,
 * share the same `visibleToUser` visibility state, carry at least one non-empty semantic
 * attribute (`text`, `label`, or `resourceId`), match on all semantic attributes, and share
 * the exact same non-empty pixel bounds.
 */
internal data class GhostNodeKey(
    val windowId: Int?,
    val className: String,
    val text: String,
    val label: String,
    val resourceId: String,
    val left: Int,
    val top: Int,
    val right: Int,
    val bottom: Int,
    val visibleToUser: Boolean = true,
) {
    companion object {
        fun from(
            windowId: Int?,
            className: CharSequence?,
            text: CharSequence?,
            label: CharSequence?,
            resourceId: CharSequence?,
            left: Int,
            top: Int,
            right: Int,
            bottom: Int,
            visibleToUser: Boolean = true,
        ): GhostNodeKey? {
            if (left >= right || top >= bottom) return null
            val normText = text?.toString()?.trim().orEmpty()
            val normLabel = label?.toString()?.trim().orEmpty()
            val normId = resourceId?.toString()?.trim().orEmpty()
            if (normText.isEmpty() && normLabel.isEmpty() && normId.isEmpty()) return null
            return GhostNodeKey(
                windowId = windowId,
                className = className?.toString()?.trim().orEmpty().ifEmpty { "android.view.View" },
                text = normText,
                label = normLabel,
                resourceId = normId,
                left = left,
                top = top,
                right = right,
                bottom = bottom,
                visibleToUser = visibleToUser,
            )
        }
    }
}

/** Geometry shared by the compact tree and live node actions. */
internal class NodeViewport(
    node: AccessibilityNodeInfo,
    clip: Rect,
    inheritedOffscreen: Boolean = false,
    inheritedOffscreenDirection: String? = null,
) {
    val rawBounds = Rect().also(node::getBoundsInScreen)
    val bounds = Rect(rawBounds)
    val clippedEdges: List<String>
    val offscreen: Boolean
    val offscreenDirection: String?
    val clipped: Boolean
    val childInheritedOffscreen: Boolean
    val childInheritedOffscreenDirection: String?
    val childClip: Rect

    init {
        if (inheritedOffscreen) {
            bounds.setEmpty()
            clippedEdges = emptyList()
            offscreen = true
            offscreenDirection = inheritedOffscreenDirection
            clipped = false
        } else if (rawBounds.isEmpty) {
            // Keep measured zero-size origins. A zero-size wrapper may still have visible children.
            clippedEdges = emptyList()
            offscreen = false
            offscreenDirection = null
            clipped = false
        } else {
            val intersects = bounds.intersect(clip)
            val (edges, offDir) = computeClippedEdges(BoundsBox.fromRect(rawBounds), BoundsBox.fromRect(clip))
            if (!intersects) {
                bounds.setEmpty()
                clippedEdges = emptyList()
                offscreen = true
                offscreenDirection = offDir
                clipped = false
            } else {
                clippedEdges = edges
                offscreen = false
                offscreenDirection = null
                clipped = edges.isNotEmpty()
            }
        }

        val isOffscreenScrollableContainer = node.isScrollable && !rawBounds.isEmpty && bounds.isEmpty
        childInheritedOffscreen = inheritedOffscreen || isOffscreenScrollableContainer
        childInheritedOffscreenDirection = if (childInheritedOffscreen) {
            inheritedOffscreenDirection ?: offscreenDirection
        } else {
            null
        }
        childClip = when {
            childInheritedOffscreen -> Rect()
            node.isScrollable && !bounds.isEmpty -> bounds
            else -> clip
        }
    }

    fun hasMatchableGeometry(): Boolean = !bounds.isEmpty && !offscreen
}

internal fun computeClippedEdges(raw: BoundsBox, clip: BoundsBox): Pair<List<String>, String?> {
    if (raw.isEmpty || clip.isEmpty) return emptyList<String>() to null
    val l = maxOf(raw.left, clip.left)
    val t = maxOf(raw.top, clip.top)
    val r = minOf(raw.right, clip.right)
    val b = minOf(raw.bottom, clip.bottom)
    if (l >= r || t >= b) {
        val side = when {
            raw.top >= clip.bottom -> "below"
            raw.bottom <= clip.top -> "above"
            raw.left >= clip.right -> "right"
            raw.right <= clip.left -> "left"
            else -> null
        }
        return emptyList<String>() to side
    }
    val edges = mutableListOf<String>()
    if (raw.top < clip.top) edges.add("top")
    if (raw.bottom > clip.bottom) edges.add("bottom")
    if (raw.left < clip.left) edges.add("left")
    if (raw.right > clip.right) edges.add("right")
    return edges to null
}

/** A traversal clip may cover the screen even when the window itself has no usable area. */
internal fun measuredWindowBounds(raw: BoundsBox?, screen: BoundsBox): BoundsBox? {
    if (raw == null || raw.left > raw.right || raw.top > raw.bottom) return null
    if (raw.isEmpty) return raw
    val clipped = BoundsBox(
        maxOf(raw.left, screen.left), maxOf(raw.top, screen.top),
        minOf(raw.right, screen.right), minOf(raw.bottom, screen.bottom),
    )
    return if (clipped.isEmpty) BoundsBox.EMPTY else clipped
}

internal fun shouldIncludeWindowForInspection(
    type: Int,
    isFocused: Boolean,
    isActive: Boolean,
    includeSystem: Boolean,
): Boolean {
    if (type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY) return false
    if (includeSystem) return true
    if (type == AccessibilityWindowInfo.TYPE_SYSTEM && !isFocused && !isActive) return false
    return true
}

internal fun <T> selectAndSortWindowsForInspection(
    windows: List<T>,
    includeSystem: Boolean,
    typeOf: (T) -> Int,
    isFocusedOf: (T) -> Boolean,
    isActiveOf: (T) -> Boolean,
    layerOf: (T) -> Int,
): List<T> = windows
    .filter { win ->
        shouldIncludeWindowForInspection(
            type = typeOf(win),
            isFocused = isFocusedOf(win),
            isActive = isActiveOf(win),
            includeSystem = includeSystem,
        )
    }
    .sortedByDescending(layerOf)

/**
 * Selects inspectable windows in descending Z-layer order.
 * Always excludes accessibility overlays; when [includeSystem] is false, excludes unfocused/inactive
 * system windows while keeping app windows, dialogs, IME, and focused/active system windows.
 */
internal fun selectWindowsForInspection(
    windows: List<AccessibilityWindowInfo>,
    includeSystem: Boolean,
): List<AccessibilityWindowInfo> = selectAndSortWindowsForInspection(
    windows = windows,
    includeSystem = includeSystem,
    typeOf = { it.type },
    isFocusedOf = { it.isFocused },
    isActiveOf = { it.isActive },
    layerOf = { it.layer },
)

@Suppress("DEPRECATION")
internal fun AccessibilityNodeInfo.recycleCompat() {
    runCatching { recycle() }
}

@Suppress("DEPRECATION")
internal fun AccessibilityWindowInfo.recycleCompat() {
    runCatching { recycle() }
}

@Suppress("DEPRECATION")
internal fun AccessibilityNodeInfo.copyCompat(): AccessibilityNodeInfo =
    AccessibilityNodeInfo.obtain(this)

@Suppress("DEPRECATION")
internal fun AccessibilityNodeInfo.isCheckedCompat(): Boolean = isChecked

internal inline fun AccessibilityNodeInfo.forEachChild(
    includeInvisible: Boolean,
    visit: (AccessibilityNodeInfo) -> Unit,
) {
    for (index in 0 until childCount) {
        val child = runCatching { getChild(index) }.getOrNull() ?: continue
        try {
            if (includeInvisible || child.isVisibleToUser) visit(child)
        } finally {
            child.recycleCompat()
        }
    }
}

internal inline fun AccessibilityNodeInfo.forEachVisibleChild(visit: (AccessibilityNodeInfo) -> Unit) =
    forEachChild(includeInvisible = false, visit = visit)
