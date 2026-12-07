package dev.tea.androidhelper.helper

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FocusTargetMatcherTest {

    private val oldField = BoundsBox(152, 803, 591, 887)
    private val targetField = BoundsBox(152, 1008, 910, 1092)

    @Test
    fun `keeps waiting when old field holds focus`() {
        val state = FocusTargetMatcher.evaluateFocusWait(
            focusedBox = oldField,
            targetBox = targetField,
        )
        assertEquals(FocusWaitState.WAITING, state)
    }

    @Test
    fun `matches when focus moves to exact target bounds`() {
        val state = FocusTargetMatcher.evaluateFocusWait(
            focusedBox = targetField,
            targetBox = targetField,
        )
        assertEquals(FocusWaitState.MATCHED, state)
    }

    @Test
    fun `matches when focus is on inner child edit text or enclosing wrapper`() {
        val wrapperTarget = BoundsBox(100, 990, 960, 1110)
        val innerEdit = BoundsBox(152, 1008, 910, 1092)
        assertTrue(innerEdit.matchesTarget(wrapperTarget))
        assertTrue(wrapperTarget.matchesTarget(innerEdit))

        val shiftedOverlap = BoundsBox(160, 1008, 900, 1092)
        assertTrue(shiftedOverlap.matchesTarget(innerEdit))
    }

    @Test
    fun `keeps waiting when focused box is null or empty without keyboard fallback`() {
        val noFocus = FocusTargetMatcher.evaluateFocusWait(
            focusedBox = null,
            targetBox = targetField,
        )
        assertEquals(FocusWaitState.WAITING, noFocus)

        val emptyFocus = FocusTargetMatcher.evaluateFocusWait(
            focusedBox = BoundsBox(0, 0, 0, 0),
            targetBox = targetField,
        )
        assertEquals(FocusWaitState.WAITING, emptyFocus)
    }

    @Test
    fun `flags wrong focused field and leaves matching or missing focus unflagged`() {
        assertTrue(FocusTargetMatcher.isWrongFieldFocused(oldField, targetField))
        assertFalse(FocusTargetMatcher.isWrongFieldFocused(targetField, targetField))
        assertFalse(FocusTargetMatcher.isWrongFieldFocused(null, targetField))
    }
}
