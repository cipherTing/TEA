package dev.tea.androidhelper.helper

import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.MatchMode
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class AccessibilityActionsTest {

    @Test
    fun `click duration defaults to 60ms tap, preserves 40 to 10000ms, and rejects out-of-range without clamping`() {
        assertEquals(60L, AccessibilityActions.validateClickDurationMs(null))
        assertEquals(40L, AccessibilityActions.validateClickDurationMs(40L))
        assertEquals(800L, AccessibilityActions.validateClickDurationMs(800L))
        assertEquals(10_000L, AccessibilityActions.validateClickDurationMs(10_000L))

        for (invalid in listOf(Long.MIN_VALUE, -1L, 0L, 39L, 10_001L, 60_000L, Long.MAX_VALUE)) {
            try {
                AccessibilityActions.validateClickDurationMs(invalid)
                fail("Expected INVALID_ARGUMENT for duration_ms=$invalid")
            } catch (ex: HelperCommandException) {
                assertEquals("duration_ms=$invalid", ErrorCode.INVALID_ARGUMENT, ex.code)
            }
        }
    }

    @Test
    fun `clickScreen validates duration_ms before display lookup or dispatch`() = runBlocking {
        var dispatched = 0
        for (invalid in listOf(-1L, 0L, 39L, 10_001L)) {
            try {
                AccessibilityActions.clickScreen(
                    service = HelperAccessibilityService(),
                    x = 100f,
                    y = 200f,
                    unit = "px",
                    description = "Save",
                    durationMs = invalid,
                    onBeforeDispatch = { dispatched += 1 },
                )
                fail("Expected INVALID_ARGUMENT for duration_ms=$invalid")
            } catch (ex: HelperCommandException) {
                assertEquals("duration_ms=$invalid", ErrorCode.INVALID_ARGUMENT, ex.code)
            }
        }
        assertEquals(0, dispatched)
    }

    @Test
    fun `unwrapTapResolution maps DisplayMetricsUnavailable to DISPLAY_METRICS_UNAVAILABLE and InvalidPoint to INVALID_ARGUMENT`() {
        try {
            AccessibilityActions.unwrapTapResolution(
                match = null,
                res = TargetTapResolution.DisplayMetricsUnavailable(
                    "Physical display dimensions unavailable for click offset.",
                ),
            )
            fail("Expected DISPLAY_METRICS_UNAVAILABLE")
        } catch (ex: HelperCommandException) {
            assertEquals(ErrorCode.DISPLAY_METRICS_UNAVAILABLE, ex.code)
        }

        try {
            AccessibilityActions.unwrapTapResolution(
                match = null,
                res = TargetTapResolution.InvalidPoint(
                    "Offset click point (-1,120) is outside 1080x2400 pixels.",
                ),
            )
            fail("Expected INVALID_ARGUMENT")
        } catch (ex: HelperCommandException) {
            assertEquals(ErrorCode.INVALID_ARGUMENT, ex.code)
        }
    }

    @Test
    fun `ref retry caps sleep and never probes after the deadline`() = runBlocking {
        var time = 0L
        val delays = mutableListOf<Long>()
        suspend fun wait(deadline: Long) = AccessibilityActions.awaitRefRetry(deadline, { time }) {
            delays.add(it)
            time += it * 1_000_000L
        }
        assertTrue(wait(125_000_000L))
        assertFalse(wait(125_000_000L))
        assertFalse(wait(125_000_000L))
        assertEquals(listOf(100L, 25L), delays)
        assertFalse(AccessibilityActions.awaitRefRetry(time + 200_000_000L, { time }) { time += 300_000_000L })
    }

    private fun expectInvalidSelector(block: () -> Unit): HelperCommandException {
        try {
            block()
            fail("Expected HelperCommandException(INVALID_SELECTOR)")
        } catch (ex: HelperCommandException) {
            assertEquals(ErrorCode.INVALID_SELECTOR, ex.code)
            return ex
        }
        throw AssertionError("unreachable")
    }

    @Test
    fun `FieldMatcher handles blank, exact, contains, regex, and invalid regex`() {
        // Blank or null query acts as a wildcard (matches even null actual).
        val blankMatcher = FieldMatcher("   ", MatchMode.EXACT, "text")
        assertTrue(blankMatcher.matches(null))
        assertTrue(blankMatcher.matches("anything"))

        // Exact: trims both sides, case-insensitive, rejects partial matches.
        val exact = FieldMatcher("  Save  ", MatchMode.EXACT, "text")
        assertTrue(exact.matches("save"))
        assertTrue(exact.matches("  SAVE\n"))
        assertFalse(exact.matches("Save Draft"))
        assertFalse(exact.matches(null))

        // Contains: trims query, case-insensitive substring match.
        val contains = FieldMatcher("Draft", MatchMode.CONTAINS, "text")
        assertTrue(contains.matches("Save draft now"))
        assertTrue(contains.matches("DRAFT"))
        assertFalse(contains.matches("Publish"))
        assertFalse(contains.matches(null))

        // Regex: case-insensitive + DOT_MATCHES_ALL crosses line breaks.
        val regex = FieldMatcher("apply.*now", MatchMode.REGEX, "label")
        assertTrue(regex.matches("APPLY\nNOW"))
        assertTrue(regex.matches("Prefix apply later\nnow suffix"))
        assertFalse(regex.matches("Cancel"))
        assertFalse(regex.matches(null))

        // Invalid regex throws INVALID_SELECTOR naming the field.
        val invalidEx = expectInvalidSelector {
            FieldMatcher("[unclosed", MatchMode.REGEX, "label")
        }
        assertTrue(invalidEx.message.orEmpty().contains("label=\"[unclosed\""))
        assertTrue(invalidEx.message.orEmpty().contains("not a valid regular expression"))
    }

    @Test
    fun `resolveNodeText prioritizes rangeInfo current and aligns with FieldMatcher`() {
        assertEquals("50.0", TreeDumper.resolveNodeText(rawText = "Volume", rangeCurrent = 50f))
        assertEquals("50.0", TreeDumper.resolveNodeText(rawText = null, rangeCurrent = 50f))
        assertEquals("0.0", TreeDumper.resolveNodeText(rawText = "", rangeCurrent = 0f))
        assertEquals("Save", TreeDumper.resolveNodeText(rawText = "Save", rangeCurrent = null))
        assertNull(TreeDumper.resolveNodeText(rawText = "", rangeCurrent = null))
        assertNull(TreeDumper.resolveNodeText(rawText = null, rangeCurrent = null))

        val sliderText = TreeDumper.resolveNodeText(rawText = null, rangeCurrent = 50f)
        assertTrue(FieldMatcher("50.0", MatchMode.EXACT, "text").matches(sliderText))
        assertTrue(FieldMatcher("50", MatchMode.CONTAINS, "text").matches(sliderText))
        assertTrue(FieldMatcher("^50\\.0$", MatchMode.REGEX, "text").matches(sliderText))

        // Empty rawText resolves to null so regex "^$" does not falsely match an empty text node.
        val emptyText = TreeDumper.resolveNodeText(rawText = "", rangeCurrent = null)
        assertFalse(FieldMatcher("^$", MatchMode.REGEX, "text").matches(emptyText))
    }

    @Test
    fun `GhostNodeKey requires at least one non-empty semantic attribute`() {
        val exact = BoundsBox(100, 500, 200, 600)
        assertNull(
            GhostNodeKey.from(
                windowId = 1,
                className = "android.widget.ImageView",
                text = null,
                label = null,
                resourceId = null,
                left = exact.left,
                top = exact.top,
                right = exact.right,
                bottom = exact.bottom,
            ),
        )
        assertNull(
            GhostNodeKey.from(
                windowId = 1,
                className = "android.view.View",
                text = "   ",
                label = "\t",
                resourceId = "",
                left = exact.left,
                top = exact.top,
                right = exact.right,
                bottom = exact.bottom,
            ),
        )

    }

    @Test
    fun `formatOccludedDetail emits pure factual description without duplicated recovery instructions`() {
        val kbDetail = AccessibilityActions.formatOccludedDetail(
            targetDesc = """text="确定" bounds=[100,2000][300,2100]""",
            finding = OcclusionFinding(
                isKeyboard = true,
                occluderLabel = "soft keyboard",
                occluderBounds = BoundsBox(0, 1500, 1080, 2400),
            ),
        )
        assertEquals(
            """Target [text="确定" bounds=[100,2000][300,2100]] is covered by the active soft keyboard ([0,1500][1080,2400]).""",
            kbDetail,
        )
        assertFalse(kbDetail.contains("Dismiss"))
        assertFalse(kbDetail.contains("scroll"))

        val overlayDetail = AccessibilityActions.formatOccludedDetail(
            targetDesc = """text="取消" bounds=[100,900][300,1000]""",
            finding = OcclusionFinding(
                isKeyboard = false,
                occluderLabel = "PopupWindow (com.demo)",
                occluderBounds = BoundsBox(50, 700, 1030, 1400),
            ),
        )
        assertEquals(
            """Target [text="取消" bounds=[100,900][300,1000]] is covered by upper window PopupWindow (com.demo) ([50,700][1030,1400]).""",
            overlayDetail,
        )
        assertFalse(overlayDetail.contains("Handle"))
        assertFalse(overlayDetail.contains("dismiss"))
        assertFalse(overlayDetail.contains("scroll"))
    }
}
