package dev.tea.androidhelper.helper

import android.graphics.Rect
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo

/** Geometry shared by the compact tree dump, selector matches, and tree gestures. */
internal class NodeViewport(node: AccessibilityNodeInfo, clip: Rect) {
    val rawBounds = Rect().also(node::getBoundsInScreen)
    val bounds = Rect(rawBounds)
    val clippedEdges: List<String>
    val offscreenDirection: String?
    val clipped: Boolean

    init {
        val intersects = !rawBounds.isEmpty && bounds.intersect(clip)
        val (edges, offscreen) = computeClippedEdges(NodeBounds.fromRect(rawBounds), NodeBounds.fromRect(clip))
        if (!intersects) {
            bounds.setEmpty()
            clippedEdges = emptyList()
            offscreenDirection = offscreen
            clipped = true
        } else {
            clippedEdges = edges
            offscreenDirection = null
            clipped = edges.isNotEmpty()
        }
    }

    val childClip = if (node.isScrollable && !bounds.isEmpty) bounds else clip
}

internal fun computeClippedEdges(raw: NodeBounds, clip: NodeBounds): Pair<List<String>, String?> {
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

internal fun windowClip(screen: Rect, window: AccessibilityWindowInfo): Rect {
    val bounds = Rect().also(window::getBoundsInScreen)
    return if (bounds.isEmpty || !bounds.intersect(screen)) screen else bounds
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

internal inline fun <T> selectWithFallback(items: List<T>, fallback: () -> T?): List<T> =
    if (items.isNotEmpty()) items else listOfNotNull(fallback())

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

internal inline fun AccessibilityNodeInfo.forEachVisibleChild(visit: (AccessibilityNodeInfo) -> Unit) {
    for (index in 0 until childCount) {
        val child = runCatching { getChild(index) }.getOrNull() ?: continue
        try {
            if (child.isVisibleToUser) visit(child)
        } finally {
            child.recycleCompat()
        }
    }
}
