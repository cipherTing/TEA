package dev.tea.androidhelper.helper

import android.accessibilityservice.AccessibilityService
import android.os.Build
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import dev.tea.androidhelper.helper.protocol.ErrorCode
import dev.tea.androidhelper.helper.protocol.HelperCommand
import dev.tea.androidhelper.helper.protocol.HelperCommandException
import dev.tea.androidhelper.helper.protocol.HelperEventDto
import dev.tea.androidhelper.helper.protocol.MatchMode
import dev.tea.androidhelper.helper.protocol.SimpleResponse
import dev.tea.androidhelper.helper.protocol.TransientWaitResponse
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class HelperCommandExecutorTest {

    private class FakeSetTextTarget(
        override val isEditable: Boolean,
        initialText: String,
        private val setTextResult: Boolean = true,
    ) : HelperCommandExecutor.SetTextTarget {
        var currentText: String = initialText
        var setTextCalls = mutableListOf<String>()

        override val text: String get() = currentText

        override fun setText(next: String): Boolean {
            setTextCalls += next
            if (setTextResult) currentText = next
            return setTextResult
        }
    }

    private fun expectError(expected: ErrorCode, block: () -> Unit): HelperCommandException {
        try {
            block()
            fail("Expected HelperCommandException($expected)")
        } catch (ex: HelperCommandException) {
            assertEquals(expected, ex.code)
            return ex
        }
        throw AssertionError("unreachable")
    }

    // ----- single-route applySetText & executeSetText -----

    @Test
    fun `applySetText rejects missing focus, non-editable nodes, and ACTION_SET_TEXT rejection without fallback`() {
        val noFocus = expectError(ErrorCode.NO_FOCUS) {
            HelperCommandExecutor.applySetText(focused = null, text = "abc", append = false)
        }
        assertEquals("No input field currently has focus.", noFocus.message)

        val nonEditable = FakeSetTextTarget(isEditable = false, initialText = "old")
        val notEditable = expectError(ErrorCode.NOT_EDITABLE) {
            HelperCommandExecutor.applySetText(focused = nonEditable, text = "abc", append = false)
        }
        assertEquals("Focused control is not editable.", notEditable.message)
        assertTrue(nonEditable.setTextCalls.isEmpty())

        val rejected = FakeSetTextTarget(isEditable = true, initialText = "old", setTextResult = false)
        val rejectedEx = expectError(ErrorCode.SET_TEXT_REJECTED) {
            HelperCommandExecutor.applySetText(focused = rejected, text = "abc", append = false)
        }
        assertEquals("Focused control rejected ACTION_SET_TEXT.", rejectedEx.message)
        assertEquals(listOf("abc"), rejected.setTextCalls)
    }

    @Test
    fun `applySetText replaces, appends, and clears atomically via ACTION_SET_TEXT`() {
        val node = FakeSetTextTarget(isEditable = true, initialText = "old")
        assertEquals(
            SimpleResponse(detail = "set (5 chars)"),
            HelperCommandExecutor.applySetText(focused = node, text = "hello", append = false),
        )
        assertEquals("hello", node.currentText)

        assertEquals(
            SimpleResponse(detail = "appended (6 chars)"),
            HelperCommandExecutor.applySetText(focused = node, text = " world", append = true),
        )
        assertEquals("hello world", node.currentText)

        assertEquals(
            SimpleResponse(detail = "set (0 chars)"),
            HelperCommandExecutor.applySetText(focused = node, text = "", append = false),
        )
        assertEquals("", node.currentText)
    }

    @Test
    fun `executeSetText performs a single immediate probe with zero polling and always disposes focused node`() {
        // 1. Missing focus -> immediate NO_FOCUS after exactly 1 probe, zero dispose calls.
        var nullProbes = 0
        var nullDisposes = 0
        val noFocus = expectError(ErrorCode.NO_FOCUS) {
            HelperCommandExecutor.executeSetText<FakeSetTextTarget>(
                command = HelperCommand.SetText(text = "hello"),
                probe = {
                    nullProbes += 1
                    null
                },
                wrap = { it },
                dispose = { nullDisposes += 1 },
            )
        }
        assertEquals("No input field currently has focus.", noFocus.message)
        assertEquals(1, nullProbes)
        assertEquals(0, nullDisposes)

        // 2. Non-editable focused node -> immediate NOT_EDITABLE after 1 probe, node disposed in finally.
        val nonEditable = FakeSetTextTarget(isEditable = false, initialText = "old")
        var nonEditableProbes = 0
        val disposedNonEditable = mutableListOf<FakeSetTextTarget>()
        val notEditable = expectError(ErrorCode.NOT_EDITABLE) {
            HelperCommandExecutor.executeSetText(
                command = HelperCommand.SetText(text = "hello"),
                probe = {
                    nonEditableProbes += 1
                    nonEditable
                },
                wrap = { it },
                dispose = { disposedNonEditable += it },
            )
        }
        assertEquals("Focused control is not editable.", notEditable.message)
        assertEquals(1, nonEditableProbes)
        assertEquals(listOf(nonEditable), disposedNonEditable)
        assertTrue(nonEditable.setTextCalls.isEmpty())

        // 3. Rejected ACTION_SET_TEXT -> immediate SET_TEXT_REJECTED, node disposed in finally.
        val rejected = FakeSetTextTarget(isEditable = true, initialText = "old", setTextResult = false)
        val disposedRejected = mutableListOf<FakeSetTextTarget>()
        expectError(ErrorCode.SET_TEXT_REJECTED) {
            HelperCommandExecutor.executeSetText(
                command = HelperCommand.SetText(text = "hello"),
                probe = { rejected },
                wrap = { it },
                dispose = { disposedRejected += it },
            )
        }
        assertEquals(listOf(rejected), disposedRejected)
        assertEquals(listOf("hello"), rejected.setTextCalls)

        // 4. Replace, append, and empty-string clear all succeed on single probe and dispose focused node.
        val editable = FakeSetTextTarget(isEditable = true, initialText = "stale")
        var editableProbes = 0
        var editableDisposes = 0
        val replaced = HelperCommandExecutor.executeSetText(
            command = HelperCommand.SetText(text = "hello"),
            probe = {
                editableProbes += 1
                editable
            },
            wrap = { it },
            dispose = { editableDisposes += 1 },
        )
        assertEquals(SimpleResponse(detail = "set (5 chars)"), replaced)
        assertEquals("hello", editable.currentText)
        assertEquals(1, editableProbes)
        assertEquals(1, editableDisposes)

        val appended = HelperCommandExecutor.executeSetText(
            command = HelperCommand.SetText(text = "!", append = true),
            probe = { editable },
            wrap = { it },
            dispose = { editableDisposes += 1 },
        )
        assertEquals(SimpleResponse(detail = "appended (1 chars)"), appended)
        assertEquals("hello!", editable.currentText)
        assertEquals(2, editableDisposes)

        val cleared = HelperCommandExecutor.executeSetText(
            command = HelperCommand.SetText(text = "", append = false),
            probe = { editable },
            wrap = { it },
            dispose = { editableDisposes += 1 },
        )
        assertEquals(SimpleResponse(detail = "set (0 chars)"), cleared)
        assertEquals("", editable.currentText)
        assertEquals(3, editableDisposes)
    }

    @Test
    fun `findFocusedInput queries service findFocus with FOCUS_INPUT across windows without reading rootInActiveWindow`() {
        val dialogInputNode = AccessibilityNodeInfo()
        val queriedFocusTypes = mutableListOf<Int>()
        var rootInActiveWindowCalls = 0
        var returnNode: AccessibilityNodeInfo? = dialogInputNode

        val fakeService = object : AccessibilityService() {
            override fun onAccessibilityEvent(event: AccessibilityEvent?) {}
            override fun onInterrupt() {}

            override fun getRootInActiveWindow(): AccessibilityNodeInfo? {
                rootInActiveWindowCalls += 1
                throw AssertionError("findFocusedInput must use service.findFocus(FOCUS_INPUT), not rootInActiveWindow")
            }

            override fun findFocus(focus: Int): AccessibilityNodeInfo? {
                queriedFocusTypes += focus
                return if (focus == AccessibilityNodeInfo.FOCUS_INPUT) returnNode else null
            }
        }

        val found = HelperCommandExecutor.findFocusedInput(fakeService)
        assertSame(dialogInputNode, found)
        assertEquals(listOf(AccessibilityNodeInfo.FOCUS_INPUT), queriedFocusTypes)
        assertEquals(0, rootInActiveWindowCalls)

        // End-to-end with executeSetText: dialog focused node is updated and disposed once.
        val fakeTarget = FakeSetTextTarget(isEditable = true, initialText = "")
        val disposed = mutableListOf<AccessibilityNodeInfo>()
        val result = HelperCommandExecutor.executeSetText(
            command = HelperCommand.SetText(text = "dialog text"),
            probe = { HelperCommandExecutor.findFocusedInput(fakeService) },
            wrap = { node ->
                assertSame(dialogInputNode, node)
                fakeTarget
            },
            dispose = { disposed += it },
        )
        assertEquals(SimpleResponse(detail = "set (11 chars)"), result)
        assertEquals("dialog text", fakeTarget.currentText)
        assertEquals(1, disposed.size)
        assertSame(dialogInputNode, disposed.single())

        // When no window holds input focus, returns null cleanly without touching rootInActiveWindow.
        returnNode = null
        assertNull(HelperCommandExecutor.findFocusedInput(fakeService))
        assertEquals(0, rootInActiveWindowCalls)
    }

    @Test
    fun `resolveClickTimeoutMs defaults to 0ms and clamps to 0 to 500ms`() {
        assertEquals(0L, HelperCommandExecutor.resolveClickTimeoutMs(null))
        assertEquals(0L, HelperCommandExecutor.resolveClickTimeoutMs(-100L))
        assertEquals(0L, HelperCommandExecutor.resolveClickTimeoutMs(0L))
        assertEquals(150L, HelperCommandExecutor.resolveClickTimeoutMs(150L))
        assertEquals(500L, HelperCommandExecutor.resolveClickTimeoutMs(500L))
        assertEquals(500L, HelperCommandExecutor.resolveClickTimeoutMs(1500L))
        assertEquals(500L, HelperCommandExecutor.resolveClickTimeoutMs(3000L))
    }

    @Test
    fun `executeClickElement validates duration_ms up front, formats tap vs timed detail, and always disposes`() = runBlocking {
        // 1. Out-of-range durationMs rejects before resolving target, clicking, or disposing.
        for (invalid in listOf(-1L, 0L, 39L, 10_001L)) {
            var resolves = 0
            var clicks = 0
            var disposes = 0
            try {
                HelperCommandExecutor.executeClickElement(
                    command = HelperCommand.ClickElement(ref = "@abc123", durationMs = invalid),
                    resolveTarget = { _, _ ->
                        resolves += 1
                        "node" to "@abc123 Button"
                    },
                    performClick = { _, _, _, _ ->
                        clicks += 1
                        10f to 20f
                    },
                    dispose = { disposes += 1 },
                )
                fail("Expected INVALID_ARGUMENT for duration_ms=$invalid")
            } catch (ex: HelperCommandException) {
                assertEquals("duration_ms=$invalid", ErrorCode.INVALID_ARGUMENT, ex.code)
            }
            assertEquals("duration_ms=$invalid resolves", 0, resolves)
            assertEquals("duration_ms=$invalid clicks", 0, clicks)
            assertEquals("duration_ms=$invalid disposes", 0, disposes)
        }

        // 2. Timed press preserves exact duration, emits "pressed ... for Xms", and disposes once.
        for (validDuration in listOf(40L, 800L, 10_000L)) {
            val passedDurations = mutableListOf<Long?>()
            var disposes = 0
            val res = HelperCommandExecutor.executeClickElement(
                command = HelperCommand.ClickElement(ref = "@abc123", durationMs = validDuration, offsetX = 5f, offsetY = -3f),
                resolveTarget = { ref, _ -> "sel-$validDuration" to "$ref Button" },
                performClick = { _, durationMs, ox, oy ->
                    passedDurations += durationMs
                    assertEquals(5f, ox, 0.001f)
                    assertEquals(-3f, oy, 0.001f)
                    123.4f to 456.8f
                },
                dispose = { disposes += 1 },
            )
            assertEquals(listOf<Long?>(validDuration), passedDurations)
            assertEquals(SimpleResponse(detail = "pressed @abc123 Button at 123,456 for ${validDuration}ms"), res)
            assertEquals(1, disposes)
        }

        // 3. Omitted durationMs passes null (default 60ms tap), emits "clicked ...", and disposes once.
        val tapDurations = mutableListOf<Long?>()
        var tapDisposes = 0
        val tapRes = HelperCommandExecutor.executeClickElement(
            command = HelperCommand.ClickElement(ref = "@abc123"),
            resolveTarget = { ref, _ -> "tap-node" to "$ref Button" },
            performClick = { _, durationMs, _, _ ->
                tapDurations += durationMs
                50f to 60f
            },
            dispose = { tapDisposes += 1 },
        )
        assertEquals(listOf<Long?>(null), tapDurations)
        assertEquals(SimpleResponse(detail = "clicked @abc123 Button at 50,60"), tapRes)
        assertEquals(1, tapDisposes)

        // 4. Exception during performClick propagates and still calls dispose once.
        for (errCode in listOf(ErrorCode.INVALID_ARGUMENT, ErrorCode.TARGET_OCCLUDED)) {
            val disposed = mutableListOf<String>()
            try {
                HelperCommandExecutor.executeClickElement(
                    command = HelperCommand.ClickElement(ref = "@abc123", durationMs = 800L),
                    resolveTarget = { ref, _ -> "err-node-$errCode" to "$ref Button" },
                    performClick = { _, _, _, _ -> throw HelperCommandException(errCode, "boom") },
                    dispose = { disposed += it },
                )
                fail("Expected $errCode")
            } catch (ex: HelperCommandException) {
                assertEquals(errCode, ex.code)
            }
            assertEquals(listOf("err-node-$errCode"), disposed)
        }

        // 5. Direct executor entry rejects invalid durationMs for both ClickElement and ClickScreen.
        val executor = HelperCommandExecutor(HelperAccessibilityService())
        for (invalid in listOf(39L, 10_001L)) {
            try {
                executor.execute(HelperCommand.ClickElement(ref = "@abc123", durationMs = invalid))
                fail("Expected INVALID_ARGUMENT for ClickElement duration_ms=$invalid")
            } catch (ex: HelperCommandException) {
                assertEquals(ErrorCode.INVALID_ARGUMENT, ex.code)
            }
            try {
                executor.execute(HelperCommand.ClickScreen(x = 10f, y = 20f, description = "Save", durationMs = invalid))
                fail("Expected INVALID_ARGUMENT for ClickScreen duration_ms=$invalid")
            } catch (ex: HelperCommandException) {
                assertEquals(ErrorCode.INVALID_ARGUMENT, ex.code)
            }
        }
    }

    // ----- API < 30 screenshot -----

    @Test
    fun `screenshotImage rejects pre-R devices with SCREENSHOT_UNSUPPORTED`() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            val ex = expectError(ErrorCode.SCREENSHOT_UNSUPPORTED) {
                TreeDumper.screenshotImage(HelperAccessibilityService())
            }
            assertEquals("Accessibility screenshot requires Android 11 (API 30)+.", ex.message)
        }
    }

    // ----- event-driven executeWaitTransient -----

    @Test
    fun `executeWaitTransient supports contains, exact, regex, timeout flag and validation`() {
        runBlocking {
            var clock = 1_000L
            val matched = HelperCommandExecutor.executeWaitTransient(
                command = HelperCommand.WaitTransient(text = "保存成功|已保存", matchMode = MatchMode.REGEX, timeoutMs = 2_000L),
                awaitEvent = { timeout, predicate ->
                    assertEquals(2_000L, timeout)
                    clock += 75L
                    val ev = HelperEventDto(kind = "toast", epochMs = 1_700_000_000_000L, pkg = "com.demo", text = "草稿已保存")
                    if (predicate(ev)) ev else null
                },
                nowMs = { clock },
            )
            assertEquals(
                TransientWaitResponse(
                    matched = true,
                    timedOut = false,
                    kind = "toast",
                    text = "草稿已保存",
                    elapsedMs = 75L,
                ),
                matched,
            )

            val timedOut = HelperCommandExecutor.executeWaitTransient(
                command = HelperCommand.WaitTransient(text = "已保存", matchMode = MatchMode.EXACT, timeoutMs = 500L),
                awaitEvent = { timeout, predicate ->
                    assertEquals(500L, timeout)
                    clock += 500L
                    val partial = HelperEventDto(kind = "toast", epochMs = 1_700_000_000_000L, text = "草稿已保存")
                    assertFalse(predicate(partial))
                    null
                },
                nowMs = { clock },
            )
            assertFalse(timedOut.matched)
            assertTrue(timedOut.timedOut)
            assertNull(timedOut.kind)
            assertNull(timedOut.text)
            assertEquals(500L, timedOut.elapsedMs)

            // Default match_mode = CONTAINS and default timeout_ms = 3_000L.
            val defaultMatched = HelperCommandExecutor.executeWaitTransient(
                command = HelperCommand.WaitTransient(text = "保存"),
                awaitEvent = { timeout, predicate ->
                    assertEquals(3_000L, timeout)
                    clock += 30L
                    val unrelated = HelperEventDto(kind = "toast", epochMs = 1_700_000_000_010L, text = "其他提示")
                    assertFalse(predicate(unrelated))
                    val ev = HelperEventDto(kind = "toast", epochMs = 1_700_000_000_030L, pkg = "com.demo", text = "草稿已保存成功")
                    if (predicate(ev)) ev else null
                },
                nowMs = { clock },
            )
            assertEquals(
                TransientWaitResponse(
                    matched = true,
                    timedOut = false,
                    kind = "toast",
                    text = "草稿已保存成功",
                    elapsedMs = 30L,
                ),
                defaultMatched,
            )

            expectError(ErrorCode.INVALID_SELECTOR) {
                runBlocking {
                    HelperCommandExecutor.executeWaitTransient(
                        command = HelperCommand.WaitTransient(text = "   "),
                        awaitEvent = { _, _ -> null },
                        nowMs = { clock },
                    )
                }
            }
            expectError(ErrorCode.INVALID_SELECTOR) {
                runBlocking {
                    HelperCommandExecutor.executeWaitTransient(
                        command = HelperCommand.WaitTransient(text = "[unclosed", matchMode = MatchMode.REGEX),
                        awaitEvent = { _, _ -> null },
                        nowMs = { clock },
                    )
                }
            }
            expectError(ErrorCode.BAD_REQUEST) {
                runBlocking {
                    HelperCommandExecutor.executeWaitTransient(
                        command = HelperCommand.WaitTransient(text = "ok", timeoutMs = 99L),
                        awaitEvent = { _, _ -> null },
                        nowMs = { clock },
                    )
                }
            }
            expectError(ErrorCode.BAD_REQUEST) {
                runBlocking {
                    HelperCommandExecutor.executeWaitTransient(
                        command = HelperCommand.WaitTransient(text = "ok", timeoutMs = 0L),
                        awaitEvent = { _, _ -> null },
                        nowMs = { clock },
                    )
                }
            }
            expectError(ErrorCode.BAD_REQUEST) {
                runBlocking {
                    HelperCommandExecutor.executeWaitTransient(
                        command = HelperCommand.WaitTransient(text = "ok", timeoutMs = 6_000L),
                        awaitEvent = { _, _ -> null },
                        nowMs = { clock },
                    )
                }
            }
        }
    }

    @Test
    fun `scroll end-hold and drag duration bounds distinguish scroll from swipe`() {
        assertEquals(250L, HelperCommandExecutor.SCROLL_END_HOLD_MS)
        assertEquals(250L, HelperCommandExecutor.resolveDragDurationMs(null, holdEnd = false))
        assertEquals(1_000L, HelperCommandExecutor.resolveDragDurationMs(5_000L, holdEnd = false))
        assertEquals(50L, HelperCommandExecutor.resolveDragDurationMs(10L, holdEnd = false))
        assertEquals(400L, HelperCommandExecutor.resolveDragDurationMs(null, holdEnd = true))
        assertEquals(2_000L, HelperCommandExecutor.resolveDragDurationMs(5_000L, holdEnd = true))
        assertEquals(1_200L, HelperCommandExecutor.resolveDragDurationMs(1_200L, holdEnd = true))

        assertNull(HelperCommandExecutor.computeScrollHoldEndPoint(500f, 1200f, 500f, 1200f))

        // Vertical upward scroll (y1=1998 -> y2=758): nudges +1px back toward y1 -> (761, 759).
        val upHold = HelperCommandExecutor.computeScrollHoldEndPoint(761f, 1998f, 761f, 758f)!!
        assertEquals(761f, upHold.first, 0.001f)
        assertEquals(759f, upHold.second, 0.001f)

        // Sub-pixel scroll (0.5px): clamps step to distance so endpoint never overshoots start.
        val tinyHold = HelperCommandExecutor.computeScrollHoldEndPoint(200f, 800f, 200.5f, 800f)!!
        assertEquals(200f, tinyHold.first, 0.001f)
        assertEquals(800f, tinyHold.second, 0.001f)

        // Non-finite inputs return null safely; validateSwipeCoordinates rejects negative and non-finite coords.
        assertNull(HelperCommandExecutor.computeScrollHoldEndPoint(Float.NaN, 0f, 100f, 100f))
        assertNull(HelperCommandExecutor.computeScrollHoldEndPoint(0f, 0f, Float.POSITIVE_INFINITY, 100f))
        HelperCommandExecutor.validateSwipeCoordinates(0f, 0f, 100f, 200f)
        expectError(ErrorCode.BAD_REQUEST) {
            HelperCommandExecutor.validateSwipeCoordinates(-1f, 0f, 100f, 200f)
        }
        expectError(ErrorCode.BAD_REQUEST) {
            HelperCommandExecutor.validateSwipeCoordinates(0f, 0f, 100f, Float.NaN)
        }
    }
}
