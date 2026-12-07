package dev.tea.androidhelper.helper

internal data class BoundsBox(val left: Int, val top: Int, val right: Int, val bottom: Int) {
    val width: Int get() = (right - left).coerceAtLeast(0)
    val height: Int get() = (bottom - top).coerceAtLeast(0)
    val isEmpty: Boolean get() = width <= 0 || height <= 0
    val area: Long get() = width.toLong() * height.toLong()

    fun contains(other: BoundsBox): Boolean =
        !isEmpty &&
            !other.isEmpty &&
            left <= other.left &&
            top <= other.top &&
            right >= other.right &&
            bottom >= other.bottom

    fun intersectionArea(other: BoundsBox): Long {
        if (isEmpty || other.isEmpty) return 0L
        val iw = (minOf(right, other.right) - maxOf(left, other.left)).coerceAtLeast(0)
        val ih = (minOf(bottom, other.bottom) - maxOf(top, other.top)).coerceAtLeast(0)
        return iw.toLong() * ih.toLong()
    }

    fun matchesTarget(target: BoundsBox): Boolean {
        if (isEmpty || target.isEmpty) return false
        if (this == target || target.contains(this) || this.contains(target)) return true
        val minArea = minOf(area, target.area)
        return minArea > 0L && intersectionArea(target) * 2L >= minArea
    }
}

internal enum class FocusWaitState {
    MATCHED,
    WAITING,
}

internal object FocusTargetMatcher {
    fun evaluateFocusWait(
        focusedBox: BoundsBox?,
        targetBox: BoundsBox,
    ): FocusWaitState {
        if (focusedBox != null && !focusedBox.isEmpty && focusedBox.matchesTarget(targetBox)) {
            return FocusWaitState.MATCHED
        }
        return FocusWaitState.WAITING
    }

    fun isWrongFieldFocused(focusedBox: BoundsBox?, targetBox: BoundsBox): Boolean =
        focusedBox != null && !focusedBox.isEmpty && !targetBox.isEmpty && !focusedBox.matchesTarget(targetBox)
}
